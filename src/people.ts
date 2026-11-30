/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * People: which person carries a member device, as statements signed by a member above that device. Roles stay on
 * devices; a person's role is read from the devices linked to them.
 */
import { b64url, fields, fromB64url, fromUtf8 } from './bytes.js';
import { verifyDeviceSignature } from './deviceSign.js';
import { type MemberView, type SyncRole, rankOf } from './members.js';
import { SyncError } from './types.js';

/**
 * A person, as a sign-in names them.
 * @public
 */
export interface SyncPerson {
  /**
   * Who issued the identity, as {@link SyncIdentity.provider} gives it: `google`, `microsoft`, `dropbox`, `tiamat`,
   * or a name of the app's own for another source, in lowercase letters, digits and dashes.
   */
  readonly provider: string;
  /** The provider's id for the person, as {@link SyncIdentity.subject} gives it. Two links are one person when both this and `provider` are equal. */
  readonly subject: string;
  /** What to show for the person, such as an email address or a name. It is whatever the signer typed or was told: show it, never match on it. */
  readonly label: string;
}

/**
 * One device's link to a person.
 * @public
 */
export interface SyncPersonLink {
  /** The member device. */
  readonly deviceId: string;
  readonly person: SyncPerson;
  /** The device id of the member that signed the statement. */
  readonly statedBy: string;
  /** The device's role now. */
  readonly role: SyncRole;
  /** True when the device's membership has lapsed. */
  readonly expired: boolean;
}

/**
 * The people of an account as this device reads them, from {@link Sync.people}.
 * @public
 */
export interface SyncPeople {
  /**
   * The links that stand: each signed by a member above the device it names, or by the founder for itself. At most
   * one for a device.
   */
  readonly links: readonly SyncPersonLink[];
  /**
   * What member devices say of themselves and no member above them has signed: a device's own word, to show as
   * unconfirmed and to pass to {@link Sync.linkPerson} once someone has checked it.
   */
  readonly claims: readonly SyncPersonLink[];
  /**
   * Each linked person once, with the devices linked to them and the highest role among those whose membership is
   * current; `role` is undefined when all of them have lapsed.
   */
  readonly people: readonly { readonly person: SyncPerson; readonly role: SyncRole | undefined; readonly deviceIds: readonly string[] }[];
}

const DEVICE = '[a-z0-9_-]{1,64}';
const PERSON_FILE = new RegExp(`^members/person-(${DEVICE})\\.(${DEVICE})\\.json$`);
const personPath = (deviceId: string, by: string) => `members/person-${deviceId}.${by}.json`;
const DEVICE_ID = new RegExp(`^${DEVICE}$`);
const PROVIDER = /^[a-z][a-z0-9-]{0,31}$/;
const AHEAD = 366 * 86_400_000;
const LIMIT = Number.MAX_SAFE_INTEGER;
const MAX_SUBJECT = 255;
const MAX_LABEL = 128;
const KEYS = ['format', 'group', 'deviceId', 'sig', 'by', 'version', 'provider', 'subject', 'label', 'signature'];

/** What people need of the account and the membership they live in. */
export interface PeopleDeps {
  readonly list: () => Promise<readonly { name: string }[]>;
  readonly read: (name: string) => Promise<{ bytes: Uint8Array; rev: string } | null>;
  readonly write: (name: string, text: string, ifRev: string | null) => Promise<void>;
  /** This device's own storage for the links it last accepted. */
  readonly load: () => Promise<string | undefined>;
  readonly save: (text: string) => Promise<void>;
  readonly now: () => number;
  readonly deviceId: string;
  readonly sign: (data: Uint8Array) => Promise<Uint8Array>;
  readonly view: () => Promise<MemberView>;
}

/**
 * A statement as its file holds it: `by` says that the device `deviceId`, signing with `sig`, is carried by the
 * person. An empty `provider` says it is carried by nobody the signer names, which is how a link is taken back.
 */
interface Statement {
  readonly group: string;
  readonly deviceId: string;
  readonly sig: string;
  readonly by: string;
  readonly version: number;
  readonly provider: string;
  readonly subject: string;
  readonly label: string;
  readonly signature: string;
}
const signedBytes = (s: Omit<Statement, 'signature'>) => fields('member person', 1, s.group, s.deviceId, s.sig, s.by, s.version, s.provider, s.subject, s.label);
const fileOf = (s: Statement): string => JSON.stringify({ format: 1, ...s });

// Printable, and not so long that a list of members cannot show it. Control characters could hide what a label says.
const control = (code: number) => code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029;
const plain = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max && ![...v].some((ch) => control(ch.codePointAt(0) as number));
const personIn = (provider: unknown, subject: unknown, label: unknown): SyncPerson | null => {
  if (typeof provider !== 'string' || !plain(subject, MAX_SUBJECT) || !plain(label, MAX_LABEL)) return null;
  if (provider === '') return subject === '' && label === '' ? { provider, subject, label } : null;
  return PROVIDER.test(provider) && subject !== '' ? { provider, subject, label } : null;
};

// One spelling only: a file with a key this version does not know may mean something this version would get wrong.
const readStatement = (text: string): Statement | null => {
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v !== 'object' || v === null || Array.isArray(v) || Object.keys(v).length !== KEYS.length || !KEYS.every((k) => Object.hasOwn(v, k))) return null;
    const { format, group, deviceId, sig, by, version, provider, subject, label, signature } = v as Record<string, unknown>;
    if (format !== 1 || typeof group !== 'string' || typeof deviceId !== 'string' || !DEVICE_ID.test(deviceId) || typeof sig !== 'string' || typeof by !== 'string' || !DEVICE_ID.test(by)) return null;
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1 || version >= LIMIT || typeof signature !== 'string') return null;
    const person = personIn(provider, subject, label);
    return person ? { group, deviceId, sig, by, version, ...person, signature } : null;
  } catch {
    return null;
  }
};

interface State {
  view: MemberView;
  group: string;
  /** The statement in force for each device a member above it, or the founder for itself, has signed one for. */
  links: Map<string, Statement>;
  /** What each member device last said of itself, where that is not what makes its link. */
  claims: Map<string, Statement>;
  /** The highest number among the statements that stand for a device, and among its own claims. */
  top: Map<string, number>;
  claimed: Map<string, number>;
}

// A statement stands while its signer is a member above the device it names, and the device still signs with the
// key the statement names. The founder has nobody above it, so its word on itself stands.
const stands = (view: MemberView, s: Statement): boolean => {
  const device = view.members.get(s.deviceId);
  const signer = view.members.get(s.by);
  if (!device || !signer || device.sig !== s.sig) return false;
  return s.by === s.deviceId ? device.role === 'founder' : rankOf(signer.role) > rankOf(device.role);
};
// The later statement; of two with one number, the lower signer id, so every device ends on the same one.
const later = (a: Statement | undefined, b: Statement): Statement => (!a || b.version > a.version || (b.version === a.version && b.by < a.by) ? b : a);

const stateOf = async (d: PeopleDeps): Promise<State | null> => {
  const view = await d.view();
  if (view.group === null) return null;
  const group = view.group;
  const now = d.now();
  const links = new Map<string, Statement>();
  const claims = new Map<string, Statement>();
  const top = new Map<string, number>();
  const claimed = new Map<string, number>();
  // What this device accepted before stands though its file is gone or an earlier one is back, for as long as its
  // signer could still sign it.
  const kept = new Map<string, string>();
  try {
    const m = JSON.parse((await d.load()) || '{}') as { links?: unknown };
    for (const text of Array.isArray(m.links) ? m.links : []) {
      const s = typeof text === 'string' ? readStatement(text) : null;
      if (s && s.group === group && stands(view, s)) links.set(s.deviceId, later(links.get(s.deviceId), s));
    }
  } catch {}
  for (const s of links.values()) {
    kept.set(s.deviceId, s.signature);
    top.set(s.deviceId, s.version);
  }
  for (const e of await d.list()) {
    const m = PERSON_FILE.exec(e.name);
    if (!m) continue;
    const file = await d.read(e.name);
    const s = file ? readStatement(fromUtf8(file.bytes)) : null;
    const signer = s ? view.members.get(s.by) : undefined;
    // The path names the device and the signer, so a statement copied to another path is not that one.
    if (!s || s.deviceId !== m[1] || s.by !== m[2] || !signer || s.group !== group || s.version > now + AHEAD) continue;
    let ok = false;
    try {
      ok = await verifyDeviceSignature(signer.sig, fromB64url(s.signature), signedBytes(s));
    } catch {}
    if (!ok) continue;
    // A device's own word is numbered apart from the statements above it, so a claim dated far ahead cannot push
    // a link's number past what readers take.
    if (stands(view, s)) {
      top.set(s.deviceId, Math.max(top.get(s.deviceId) ?? 0, s.version));
      links.set(s.deviceId, later(links.get(s.deviceId), s));
    } else if (s.by === s.deviceId && view.members.get(s.deviceId)?.sig === s.sig) {
      claimed.set(s.deviceId, Math.max(claimed.get(s.deviceId) ?? 0, s.version));
      claims.set(s.deviceId, later(claims.get(s.deviceId), s));
    }
  }
  if (links.size !== kept.size || [...links.values()].some((s) => kept.get(s.deviceId) !== s.signature)) await d.save(JSON.stringify({ format: 1, links: [...links.values()].map(fileOf) }));
  return { view, group, links, claims, top, claimed };
};

const samePerson = (a: SyncPerson, b: SyncPerson) => a.provider === b.provider && a.subject === b.subject;

/** The people of the account. Empty in an account with no membership. Writes nothing to the folder. */
export async function people(d: PeopleDeps): Promise<SyncPeople> {
  const s = await stateOf(d);
  if (!s) return { links: [], claims: [], people: [] };
  const shown = (x: Statement): SyncPersonLink => {
    const m = s.view.members.get(x.deviceId) as { role: SyncRole; expired: boolean };
    return { deviceId: x.deviceId, person: { provider: x.provider, subject: x.subject, label: x.label }, statedBy: x.by, role: m.role, expired: m.expired };
  };
  const byDevice = (a: SyncPersonLink, b: SyncPersonLink) => (a.deviceId < b.deviceId ? -1 : 1);
  const links = [...s.links.values()].filter((x) => x.provider !== '').map(shown).sort(byDevice);
  // A claim that says what the link already says, or that takes back a claim, asks nothing of anyone.
  const claims = [...s.claims.values()]
    .filter((x) => x.provider !== '' && !links.some((l) => l.deviceId === x.deviceId && samePerson(l.person, x)))
    .map(shown)
    .sort(byDevice);
  const grouped: { person: SyncPerson; role: SyncRole | undefined; deviceIds: string[] }[] = [];
  for (const link of links) {
    let entry = grouped.find((g) => samePerson(g.person, link.person));
    if (!entry) {
      entry = { person: link.person, role: undefined, deviceIds: [] };
      grouped.push(entry);
    }
    entry.deviceIds.push(link.deviceId);
    if (!link.expired && (entry.role === undefined || rankOf(link.role) > rankOf(entry.role))) entry.role = link.role;
  }
  grouped.sort((a, b) => (a.role === undefined ? -1 : rankOf(a.role)) - (b.role === undefined ? -1 : rankOf(b.role)) || (a.person.provider + a.person.subject < b.person.provider + b.person.subject ? -1 : 1)).reverse();
  return { links, claims, people: grouped };
}

const checked = (person: SyncPerson | null): SyncPerson => {
  if (person === null) return { provider: '', subject: '', label: '' };
  const read = personIn(person.provider, person.subject, person.label ?? '');
  if (!read || read.provider === '') throw new TypeError(`a person has a provider in lowercase letters, digits and dashes, a subject of 1 to ${MAX_SUBJECT} characters and a label of up to ${MAX_LABEL}, none with control characters`);
  return read;
};

const state = async (d: PeopleDeps, deviceId: string, person: SyncPerson, s: State, numbers: Map<string, number>): Promise<void> => {
  const device = s.view.members.get(deviceId) as { sig: string };
  const version = Math.max(d.now(), (numbers.get(deviceId) ?? 0) + 1);
  if (version >= LIMIT) throw new SyncError('not-member', 'that device has no statement number left');
  const unsigned = { group: s.group, deviceId, sig: device.sig, by: d.deviceId, version, ...person };
  const path = personPath(deviceId, d.deviceId);
  await d.write(path, fileOf({ ...unsigned, signature: b64url(await d.sign(signedBytes(unsigned))) }), (await d.read(path))?.rev ?? null);
};

/** States which person carries a member device, or with null that the signer names nobody. Only a member above the device may, or the founder for itself. */
export async function linkPerson(d: PeopleDeps, deviceId: string, person: SyncPerson | null): Promise<void> {
  if (!DEVICE_ID.test(deviceId)) throw new SyncError('invalid-name', `${JSON.stringify(deviceId)} is not a device id`);
  const read = checked(person);
  const s = await stateOf(d);
  if (!s) throw new SyncError('not-member', 'no membership is founded in this account: a person is linked to a member');
  const device = s.view.members.get(deviceId);
  if (s.view.self === undefined) throw new SyncError('not-member', 'this device is not a current member of this account');
  if (!device) throw new SyncError('not-member', 'that device is not a member of this account');
  const own = deviceId === d.deviceId;
  if (own ? s.view.self !== 'founder' : rankOf(s.view.self) <= rankOf(device.role)) throw new SyncError('not-member', own ? 'a member does not link itself: it claims, and a member above it links' : `a ${s.view.self} cannot link a ${device.role}`);
  await state(d, deviceId, read, s, s.top);
}

/** Says of this device which person carries it, for a member above it to see and link; null takes that back. The founder's claim is its link. */
export async function claimPerson(d: PeopleDeps, person: SyncPerson | null): Promise<void> {
  const read = checked(person);
  const s = await stateOf(d);
  if (!s) throw new SyncError('not-member', 'no membership is founded in this account: a person is linked to a member');
  if (s.view.self === undefined) throw new SyncError('not-member', 'this device is not a current member of this account');
  await state(d, d.deviceId, read, s, s.view.self === 'founder' ? s.top : s.claimed);
}
