/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * The account's policy: one statement, signed by an admin or the founder, of how long a membership lasts and where
 * each part of the data is kept. Every device checks the signature, so only they can change it.
 */
import { b64url, fields, fromB64url, fromUtf8 } from './bytes.js';
import { verifyDeviceSignature } from './deviceSign.js';
import { type MemberView, rankOf } from './members.js';
import { SyncError } from './types.js';

/**
 * Where a part of the account's data is kept: a copy on every device, or spread over the devices with room so
 * that `copies` of them hold each piece.
 * @public
 */
export type SyncPlacement = { readonly on: 'every-device' } | { readonly on: 'spread'; readonly copies: number };

/**
 * The account's policy as this device reads it, from {@link Sync.policy}.
 * @public
 */
export interface SyncPolicy {
  /** How many days a membership lasts when whoever signs it names no other time. 90 until a policy says otherwise. */
  readonly memberDays: number;
  /** Where data is kept when its area has no placement of its own, and data outside any area. Every device until a policy says otherwise. */
  readonly placement: SyncPlacement;
  /** Placements by area name, for the areas that have their own. Ask with `Object.hasOwn`: an area may be named `constructor`. */
  readonly areas: Readonly<Record<string, SyncPlacement>>;
  /** The policy's number; 0 when the account has none and the values above are the defaults. */
  readonly version: number;
  /** The device id of the admin or founder that signed it; undefined when the account has none. */
  readonly setBy: string | undefined;
}

/**
 * What {@link Sync.setPolicy} changes. A part left out stays as it is.
 * @public
 */
export interface SyncPolicyChange {
  /** From 1 to 366. */
  readonly memberDays?: number;
  readonly placement?: SyncPlacement;
  /** Replaces every area's placement; an area left out of it follows `placement`. */
  readonly areas?: Readonly<Record<string, SyncPlacement>>;
}

const DEVICE = '[a-z0-9_-]{1,64}';
const POLICY_FILE = new RegExp(`^members/policy\\.(${DEVICE})\\.json$`);
const policyPath = (by: string) => `members/policy.${by}.json`;
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const AHEAD = 366 * 86_400_000;
const LIMIT = Number.MAX_SAFE_INTEGER;
const ADMIN = rankOf('admin');
const MAX_COPIES = 16;
const DEFAULTS = { memberDays: 90, placement: { on: 'every-device' } as SyncPlacement, areas: {} as Record<string, SyncPlacement> };

/** What the policy needs of the account and the membership it lives in. */
export interface PolicyDeps {
  readonly list: () => Promise<readonly { name: string }[]>;
  readonly read: (name: string) => Promise<{ bytes: Uint8Array; rev: string } | null>;
  readonly write: (name: string, text: string, ifRev: string | null) => Promise<void>;
  /** This device's own storage for the policy it last accepted. */
  readonly load: () => Promise<string | undefined>;
  readonly save: (text: string) => Promise<void>;
  readonly now: () => number;
  readonly deviceId: string;
  readonly sign: (data: Uint8Array) => Promise<Uint8Array>;
  readonly view: () => Promise<MemberView>;
}

/** A policy as its file holds it. `policy` is JSON kept as a string, so the signature is over its exact bytes. */
interface Signed {
  readonly group: string;
  readonly version: number;
  readonly by: string;
  readonly policy: string;
  readonly signature: string;
}
type Body = Pick<SyncPolicy, 'memberDays' | 'placement' | 'areas'>;
const signedBytes = (p: Omit<Signed, 'signature'>) => fields('policy', 1, p.group, p.version, p.by, p.policy);

const only = (v: unknown, keys: readonly string[]): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every((k) => Object.hasOwn(v, k));
const placementIn = (v: unknown): SyncPlacement | null => {
  if (only(v, ['on'])) return v.on === 'every-device' ? { on: 'every-device' } : null;
  if (!only(v, ['on', 'copies']) || v.on !== 'spread') return null;
  return Number.isInteger(v.copies) && (v.copies as number) >= 1 && (v.copies as number) <= MAX_COPIES ? { on: 'spread', copies: v.copies as number } : null;
};
// A reader that does not know a placement or a field cannot follow the policy, so it takes none of it: a field a
// later version adds may be one that changes what the others mean.
const bodyIn = (text: string): Body | null => {
  try {
    const v: unknown = JSON.parse(text);
    if (!only(v, ['memberDays', 'placement', 'areas'])) return null;
    const placement = placementIn(v.placement);
    if (!Number.isInteger(v.memberDays) || (v.memberDays as number) < 1 || (v.memberDays as number) > 366 || !placement) return null;
    if (typeof v.areas !== 'object' || v.areas === null || Array.isArray(v.areas)) return null;
    const areas: Record<string, SyncPlacement> = {};
    for (const [name, p] of Object.entries(v.areas)) {
      const placed = placementIn(p);
      if (!NAME.test(name) || !placed) return null;
      areas[name] = placed;
    }
    return { memberDays: v.memberDays as number, placement, areas };
  } catch {
    return null;
  }
};
const placementText = (p: SyncPlacement): string => (p.on === 'spread' ? `{"on":"spread","copies":${p.copies}}` : '{"on":"every-device"}');
// Written out by hand: an object would put names that are numbers first, whatever order they were given in.
const bodyText = (b: Body): string => {
  const areas = Object.entries(b.areas)
    .sort(([x], [y]) => (x < y ? -1 : 1))
    .map(([name, p]) => `${JSON.stringify(name)}:${placementText(p)}`);
  return `{"memberDays":${b.memberDays},"placement":${placementText(b.placement)},"areas":{${areas.join(',')}}}`;
};
// One spelling for one policy: a body that says the same in other bytes, or a key twice, is refused, so no two
// readers can take different values from one signed string.
const exactBody = (text: string): Body | null => {
  const body = bodyIn(text);
  return body && bodyText(body) === text ? body : null;
};
const readSigned = (bytes: Uint8Array): Signed | null => {
  try {
    const v = JSON.parse(fromUtf8(bytes)) as Record<string, unknown>;
    const { format, group, version, by, policy, signature } = v;
    if (format !== 1 || typeof group !== 'string' || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1 || version >= LIMIT || typeof by !== 'string' || typeof policy !== 'string' || typeof signature !== 'string') return null;
    return { group, version, by, policy, signature };
  } catch {
    return null;
  }
};

interface State {
  view: MemberView;
  group: string;
  /** The policy in force, or null when the account has none this device accepts. */
  signed: Signed | null;
  /** True when it is the one this device remembers and the folder no longer shows it. */
  lost: boolean;
  /** True when this device remembers a policy whose signer can no longer sign one, and nothing later is in force. */
  fallen: Signed | null;
  top: number;
}
const stateOf = async (d: PolicyDeps): Promise<State | null> => {
  const view = await d.view();
  if (view.group === null) return null;
  const group = view.group;
  const now = d.now();
  let seen: Signed | null = null;
  try {
    seen = readSigned(new TextEncoder().encode((await d.load()) || ''));
  } catch {}
  if (seen && (seen.group !== group || !exactBody(seen.policy))) seen = null;
  let best: Signed | null = null;
  for (const e of await d.list()) {
    const m = POLICY_FILE.exec(e.name);
    if (!m) continue;
    const file = await d.read(e.name);
    const p = file ? readSigned(file.bytes) : null;
    const signer = p ? view.members.get(p.by) : undefined;
    // The path names the signer, so a policy copied to another path is not that one.
    if (!p || p.by !== m[1] || !signer || p.group !== group || rankOf(signer.role) < ADMIN || p.version > now + AHEAD || !exactBody(p.policy)) continue;
    let ok = false;
    try {
      ok = await verifyDeviceSignature(signer.sig, fromB64url(p.signature), signedBytes(p));
    } catch {}
    // The highest number is the policy; of two with one number, the lower signer id.
    if (ok && (!best || p.version > best.version || (p.version === best.version && p.by < best.by))) best = p;
  }
  const top = Math.max(best?.version ?? 0, seen?.version ?? 0);
  // A device that took one of two with the same number moves to the other when its signer id is lower, so that
  // every device ends on the same one whichever it read first.
  if (best && (!seen || best.version > seen.version || (best.version === seen.version && (best.signature === seen.signature || best.by < seen.by)))) {
    if (!seen || best.signature !== seen.signature) await d.save(JSON.stringify({ format: 1, ...best }));
    return { view, group, signed: best, lost: false, fallen: null, top };
  }
  // The policy this device last accepted stands while its signer could still sign it, though its file is gone or an
  // earlier one is back. Once the signer could not, no earlier policy is taken in its place.
  const signer = seen ? view.members.get(seen.by) : undefined;
  if (seen && signer && rankOf(signer.role) >= ADMIN) return { view, group, signed: seen, lost: true, fallen: null, top };
  return { view, group, signed: null, lost: false, fallen: seen, top };
};

const shown = (signed: Signed | null): SyncPolicy => {
  const body = signed ? bodyIn(signed.policy) : null;
  return { ...(body ?? DEFAULTS), version: signed && body ? signed.version : 0, setBy: signed && body ? signed.by : undefined };
};

const write = async (d: PolicyDeps, s: State, body: Body): Promise<SyncPolicy> => {
  const version = Math.max(d.now(), s.top + 1);
  if (version >= LIMIT) throw new SyncError('not-member', 'the policy has no number left');
  const unsigned = { group: s.group, version, by: d.deviceId, policy: bodyText(body) };
  const signed: Signed = { ...unsigned, signature: b64url(await d.sign(signedBytes(unsigned))) };
  const path = policyPath(d.deviceId);
  await d.write(path, JSON.stringify({ format: 1, ...signed }), (await d.read(path))?.rev ?? null);
  await d.save(JSON.stringify({ format: 1, ...signed }));
  return shown(signed);
};

/** The policy in force, or the defaults in an account with none or with no membership. Writes nothing to the folder. */
export async function policy(d: PolicyDeps): Promise<SyncPolicy> {
  return shown((await stateOf(d))?.signed ?? null);
}

/** Changes the policy. Only an admin or the founder may. */
export async function setPolicy(d: PolicyDeps, change: SyncPolicyChange): Promise<SyncPolicy> {
  const s = await stateOf(d);
  if (!s) throw new SyncError('not-member', 'no membership is founded in this account: a policy needs one');
  if (s.view.self === undefined || rankOf(s.view.self) < ADMIN) throw new SyncError('not-member', 'only an admin or the founder sets the policy');
  const was = shown(s.signed ?? s.fallen);
  const body = bodyIn(JSON.stringify({ memberDays: change.memberDays ?? was.memberDays, placement: change.placement ?? was.placement, areas: change.areas ?? was.areas }));
  if (!body) throw new TypeError(`a policy has memberDays from 1 to 366, and placements on every-device or spread with 1 to ${MAX_COPIES} copies, by area name`);
  return write(d, s, body);
}

/**
 * Signs again, as this device, a policy it remembers that the folder has lost or whose signer can no longer sign
 * one, so that a device reading for the first time finds it. Only an admin or the founder does.
 */
export async function keepPolicy(d: PolicyDeps): Promise<void> {
  const s = await stateOf(d);
  if (!s || s.view.self === undefined || rankOf(s.view.self) < ADMIN) return;
  const body = bodyIn((s.lost ? s.signed : s.fallen)?.policy ?? '');
  if (body) await write(d, s, body);
}
