/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Membership: who is in an account and in what role, as records each signed by the device that admitted the member. */
import { aesKey, b64url, fields, fromB64url, fromUtf8, hex, hkdf, utf8 } from './bytes.js';
import { importSigningKey, newSigningKey, signAsDevice, verifyDeviceSignature } from './deviceSign.js';
import { SyncError } from './types.js';

/**
 * A member's role. A member admits, renews and changes only members of a lower role, so no two members can act on
 * each other: `founder` over everyone, `admin` over `sub-admin` and `basic`, `sub-admin` over `basic`.
 * @public
 */
export type SyncRole = 'founder' | 'admin' | 'sub-admin' | 'basic';

/**
 * One member of the account, from a record whose signatures lead back to the founder this device trusts.
 * @public
 */
export interface SyncMember {
  /** The member's device id, as on the roster. */
  readonly deviceId: string;
  /** The device's name when it was admitted or last renewed, signed by whoever did that. */
  readonly name: string;
  /** The member's role. */
  readonly role: SyncRole;
  /** The device id of the member that signed this record; the founder's own id for the founder. */
  readonly admittedBy: string;
  /** Epoch ms of the first admission, by the admitting device's clock. */
  readonly joinedAt: number;
  /** Epoch ms after which the membership has lapsed unless it is renewed. */
  readonly validUntil: number;
  /** True once `validUntil` has passed by this device's clock. A lapsed member is admitted again, not renewed. */
  readonly expired: boolean;
  /** True for the device this `Sync` runs on. */
  readonly thisDevice: boolean;
}

/**
 * The account's membership as this device reads it, from {@link Sync.members}.
 * @public
 */
export interface SyncMembership {
  /** False for an account no device has founded a membership in: every paired device is then equal, as before. */
  readonly founded: boolean;
  /** This device's role while its membership is current; undefined when it is not a member or has lapsed. */
  readonly role: SyncRole | undefined;
  /** Every member whose record checks, founder first, then by when they joined. */
  readonly members: readonly SyncMember[];
}

/**
 * What {@link Sync.foundMembership} resolves.
 * @public
 */
export interface SyncFounding {
  /**
   * The founder code, 26 characters of Crockford base32 in groups of four. Show it once for the user to write down:
   * it is kept nowhere, and it is the only way to replace the founder if this device is lost.
   */
  readonly founderCode: string;
}

/**
 * What a paired device may add when it lets a new device in, with {@link Sync.approvePairing} or
 * {@link Sync.startInvite}.
 * @public
 */
export interface SyncPairingOptions {
  /**
   * The role the new device is admitted in, below this device's own. The admission is signed on this device's next
   * {@link Sync.renewMembers} after the new device has finished pairing, within seven days. A locked store serves the
   * new device for one day on its join pass, so on a locked store it is refused from then until that renewal. Omitted,
   * the new device is paired but no member.
   */
  readonly admit?: Exclude<SyncRole, 'founder'>;
  /** Days until that membership lapses, from 1 to 366. When omitted, the policy's `memberDays` (see {@link Sync.policy}), which is 90 unless set. */
  readonly validDays?: number;
}

/**
 * How long an admission or renewal lasts.
 * @public
 */
export interface SyncMemberOptions {
  /** Days until the membership lapses, from 1 to 366. When omitted, the policy's `memberDays` (see {@link Sync.policy}), which is 90 unless set; {@link Sync.foundMembership} uses 90. */
  readonly validDays?: number;
}

const RANK: Record<SyncRole, number> = { founder: 3, admin: 2, 'sub-admin': 1, basic: 0 };
const DAY = 86_400_000;
const DEFAULT_DAYS = 90;
// No record may stand for longer than this from its signing, so "never lapses" cannot be written.
const MAX_DAYS = 366;
// The largest number a file may carry. A removal at it bars a device id for good, since no record can be numbered at it.
const LIMIT = Number.MAX_SAFE_INTEGER;
const FOUNDER = 'members/founder.json';
// One file per signer, so no member can write over what another signed for the same device. A device id has no dot.
const memberPath = (id: string, by: string) => `members/device-${id}.${by}.json`;
const askPath = (id: string) => `members/ask-${id}.json`;
const removalPath = (by: string, n: number) => `members/removed-${by}-${n}.json`;
const DEVICE_ID = /^[a-z0-9_-]{1,64}$/;
const MEMBER_FILE = /^members\/device-([a-z0-9_-]{1,64})\.([a-z0-9_-]{1,64})\.json$/;
const REMOVAL_FILE = /^members\/removed-([a-z0-9_-]{1,64})-([1-9]\d{0,14})\.json$/;
const MAX_N = 999_999_999_999_999;

/** A membership record as its file holds it. */
export interface MemberRecord {
  /** The membership's id, random at founding, so a record never reads as another account's. */
  readonly group: string;
  readonly deviceId: string;
  /** The member's public signing key. */
  readonly sig: string;
  readonly name: string;
  readonly role: SyncRole;
  /** The device id of the signer. */
  readonly by: string;
  /** What a removal is measured against: a removal voids the records numbered under it. */
  readonly version: number;
  readonly joinedAt: number;
  readonly issuedAt: number;
  readonly validUntil: number;
  /** On the founder's record, and only there. */
  readonly founding?: Founding;
  readonly signature: string;
}
type Unsigned = Omit<MemberRecord, 'signature'>;

/**
 * What lets the founder be replaced: the public half of the founder code's signing key, its private half sealed
 * under the code, how many times the founder has changed, and the code key's signature naming the present founder.
 */
export interface Founding {
  readonly code: string;
  readonly nonce: string;
  readonly sealed: string;
  readonly n: number;
  /** Empty for the device that founded the membership. */
  readonly handover: string;
}

/**
 * A removal: its signer's statement that no record for `deviceId` numbered under `below` stands, in any role under
 * `under`. It is never withdrawn.
 */
export interface Removal {
  readonly group: string;
  readonly deviceId: string;
  readonly below: number;
  /** The role the removal reaches up to, not including it; never above its signer's own. */
  readonly under: SyncRole;
  /** The device id of the signer, and the statement's number among those it has signed. */
  readonly by: string;
  readonly n: number;
  readonly signature: string;
}

const signedBytes = (r: Unsigned) => {
  const f = r.founding;
  const common = ['member', 1, r.group, r.deviceId, r.sig, r.name, r.role, r.by, r.version, r.joinedAt, r.issuedAt, r.validUntil] as const;
  return f ? fields(...common, f.code, f.nonce, f.sealed, f.n, f.handover) : fields(...common);
};
const vouchBytes = (group: string, by: string, floors: string) => fields('member vouch', 1, group, by, floors);
const handoverBytes = (group: string, n: number, deviceId: string, sig: string) => fields('member founder', 1, group, n, deviceId, sig);
const codeKey = async (code: Uint8Array) => aesKey(await hkdf(code, 'keepwell founder code v1'));
// Bound to the membership and to the public half, so a sealed key moved to another record does not open.
const codeAad = (group: string, pub: string) => utf8(`keepwell founder code v1\n${group}\n${pub}`);
const boundBytes = (keyId: string, r: MemberRecord & { founding: Founding }) => fields('member founder bound', 1, keyId, r.group, r.deviceId, r.sig, r.founding.code, r.founding.n);
const removalBytes = (r: Omit<Removal, 'signature'>) => fields('member removed', 1, r.group, r.deviceId, r.below, r.under, r.by, r.n);
const askBytes = (group: string, deviceId: string, version: number) => fields('member ask', 1, group, deviceId, version);
const whole = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const isRole = (r: unknown): r is SyncRole => typeof r === 'string' && Object.hasOwn(RANK, r);
const objectIn = (bytes: Uint8Array): Record<string, unknown> => {
  try {
    const parsed: unknown = JSON.parse(fromUtf8(bytes));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {}
  return {};
};

/** A record's file text. `bound` goes after the signature, which does not cover it. */
export const memberFileOf = (r: MemberRecord, bound?: { readonly boundKey: string; readonly bound: string }): string => {
  const { founding: f, signature, ...rest } = r;
  return JSON.stringify({ format: 1, ...rest, ...(f ? { code: f.code, codeNonce: f.nonce, codeSealed: f.sealed, n: f.n, handover: f.handover } : {}), signature, ...(f && bound ? bound : {}) });
};

/** The HMAC key from the account key that binds a founder's record to the account; see {@link MemberDeps.bound}. */
export const boundKeyOf = async (accountKey: Uint8Array): Promise<CryptoKey> => crypto.subtle.importKey('raw', await hkdf(accountKey, 'keepwell founder bound v1'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const fileOf = async (d: MemberDeps, r: MemberRecord): Promise<string> => {
  const f = r.founding;
  if (!f || !d.bound) return memberFileOf(r);
  const tag = await crypto.subtle.sign('HMAC', d.bound.key, boundBytes(d.bound.keyId, { ...r, founding: f }));
  return memberFileOf(r, { boundKey: d.bound.keyId, bound: b64url(new Uint8Array(tag)) });
};
/**
 * Whether the founder's record in `bytes` is bound under the reader's account key: undefined when that cannot be
 * told, for a reader without the key, a file without the binding, or one bound under another account key.
 */
const boundUnder = async (d: MemberDeps, bytes: Uint8Array, r: MemberRecord): Promise<boolean | undefined> => {
  const f = r.founding;
  if (!d.bound || !f) return undefined;
  const { boundKey, bound } = objectIn(bytes);
  if (boundKey !== d.bound.keyId) return undefined;
  try {
    return typeof bound === 'string' && (await crypto.subtle.verify('HMAC', d.bound.key, fromB64url(bound), boundBytes(boundKey, { ...r, founding: f })));
  } catch {
    return false;
  }
};

/** The record in a file's bytes, or null for anything that is not a well-formed one. Nothing in it is trusted yet. */
export function readMemberRecord(bytes: Uint8Array): MemberRecord | null {
  const d = objectIn(bytes);
  const { group, deviceId, sig, name, role, by, version, joinedAt, issuedAt, validUntil, signature } = d;
  if (d.format !== 1 || typeof group !== 'string' || typeof deviceId !== 'string' || !DEVICE_ID.test(deviceId) || typeof sig !== 'string' || typeof name !== 'string') return null;
  if (!isRole(role) || typeof by !== 'string' || !DEVICE_ID.test(by) || !whole(version) || version >= LIMIT || !whole(joinedAt) || !whole(issuedAt) || !whole(validUntil) || typeof signature !== 'string') return null;
  if (issuedAt > validUntil || validUntil - issuedAt > MAX_DAYS * DAY) return null;
  const record = { group, deviceId, sig, name, role, by, version, joinedAt, issuedAt, validUntil, signature };
  if (role !== 'founder') return record;
  const { code, codeNonce, codeSealed, n, handover } = d;
  if (typeof code !== 'string' || typeof codeNonce !== 'string' || typeof codeSealed !== 'string' || !whole(n) || n > MAX_N || typeof handover !== 'string') return null;
  return { ...record, founding: { code, nonce: codeNonce, sealed: codeSealed, n, handover } };
}

/** The removal in a file's bytes, or null for anything that is not a well-formed one. Nothing in it is trusted yet. */
export function readRemoval(bytes: Uint8Array): Removal | null {
  const d = objectIn(bytes);
  const { group, deviceId, below, under, by, n, signature } = d;
  if (d.format !== 1 || typeof group !== 'string' || typeof deviceId !== 'string' || !DEVICE_ID.test(deviceId) || !whole(below) || !isRole(under) || typeof by !== 'string' || !whole(n) || n < 1 || n > MAX_N || typeof signature !== 'string') return null;
  return { group, deviceId, below, under, by, n, signature };
}

const verifies = async (r: MemberRecord, signerKey: string): Promise<boolean> => {
  try {
    return await verifyDeviceSignature(signerKey, fromB64url(r.signature), signedBytes(r));
  } catch {
    return false;
  }
};
const removalVerifies = async (r: Removal, signerKey: string): Promise<boolean> => {
  try {
    return await verifyDeviceSignature(signerKey, fromB64url(r.signature), removalBytes(r));
  } catch {
    return false;
  }
};

/**
 * Whether a founder's record stands by itself: signed by the device it names, and, once the founder has changed,
 * carrying the founder code's word for that device and signing key. The first founder's record carries no such
 * word, so for it this says only that the record is whole.
 */
export async function founderRecordStands(bytes: Uint8Array): Promise<boolean> {
  const r = readMemberRecord(bytes);
  const f = r?.founding;
  if (!r || !f || r.role !== 'founder' || r.by !== r.deviceId || !(await verifies(r, r.sig))) return false;
  return f.n === 0 || handedOver(r, f, f.code);
}

/**
 * What a device trusts without checking: the membership's id, its founder's signing key, and the founder code's
 * key with how far it has moved the founder on. The rest of the founder's record is kept so the founder can write
 * that record again from nothing.
 */
export interface MemberAnchor extends Founding {
  readonly group: string;
  readonly founder: string;
}
const anchorOf = (r: MemberRecord & { founding: Founding }): MemberAnchor => ({ group: r.group, founder: r.sig, ...r.founding });

/**
 * The lowest version this device takes for a member, per role from `basic` up to `admin`: what the removals it has
 * read left behind, kept after their files or their signers are gone.
 */
export type Floors = Record<string, number[]>;
// Keyed by device ids, which other devices choose: with no prototype, an id such as `__proto__` or `constructor` is
// a key like any other, read and written as the map's own and saved with the rest.
const noFloors = (): Floors => Object.create(null) as Floors;
const raise = (floors: Floors, id: string, under: SyncRole, below: number) => {
  const levels = floors[id] ?? [0, 0, 0];
  for (let rank = 0; rank < RANK[under]; rank++) levels[rank] = Math.max(levels[rank] ?? 0, below);
  floors[id] = levels;
};

/**
 * The members, by device id, each with the record that makes it one: the founder's, signed by the anchored key,
 * then for every other device the record of the highest role that checks. A record checks when a member of a higher
 * role signed it and no removal reaches it. `floors` is raised by every removal whose signer is a member of at least
 * the role the removal claims to reach under; `applied` is those removals. `checked` is every record
 * that checks, including those a higher role or a later record of the same role passed over.
 */
export async function checkMembers(founder: MemberRecord | null, others: readonly MemberRecord[], removals: readonly Removal[], anchor: MemberAnchor, floors: Floors): Promise<{ valid: Map<string, MemberRecord>; applied: Removal[]; checked: MemberRecord[] }> {
  const out = new Map<string, MemberRecord>();
  const applied: Removal[] = [];
  const checked: MemberRecord[] = [];
  if (!founder) return { valid: out, applied, checked };
  if (founder.role !== 'founder' || founder.by !== founder.deviceId || founder.group !== anchor.group || founder.sig !== anchor.founder || founder.founding?.code !== anchor.code || founder.founding.n !== anchor.n || !(await verifies(founder, founder.sig))) return { valid: out, applied, checked };
  out.set(founder.deviceId, founder);
  checked.push(founder);
  const pending = removals.filter((r) => r.group === anchor.group);
  const settle = async (signer: MemberRecord) => {
    for (const r of pending) {
      if (r.by !== signer.deviceId || RANK[r.under] > RANK[signer.role] || !(await removalVerifies(r, signer.sig))) continue;
      applied.push(r);
      raise(floors, r.deviceId, r.under, r.below);
    }
  };
  await settle(founder);
  // Highest role first. A signer outranks what it signs and a removal reaches only under its signer, so by the time
  // a role is looked at, every signer and every removal that bears on it is settled. A device already a member in a
  // higher role stays there: a record of a lower role for it, whoever signed it, changes nothing.
  for (const role of ['admin', 'sub-admin', 'basic'] as const) {
    const settled = new Map<string, MemberRecord>();
    for (const r of others) {
      if (r.role !== role || r.group !== anchor.group || r.version < (floors[r.deviceId]?.[RANK[role]] ?? 0)) continue;
      const signer = out.get(r.by);
      // A lapsed signer's earlier records stand, so one absence does not put out everyone it admitted; nothing it
      // dates after its own lapse does.
      if (!signer || RANK[signer.role] <= RANK[r.role] || r.issuedAt > signer.validUntil || !(await verifies(r, signer.sig))) continue;
      checked.push(r);
      const before = settled.get(r.deviceId);
      if (out.has(r.deviceId) || (before && (before.version > r.version || (before.version === r.version && before.validUntil >= r.validUntil)))) continue;
      settled.set(r.deviceId, r);
    }
    for (const r of settled.values()) out.set(r.deviceId, r);
    for (const r of settled.values()) await settle(r);
  }
  return { valid: out, applied, checked };
}

/** What membership needs of the account it lives in. */
export interface MemberDeps {
  readonly list: () => Promise<readonly { name: string }[]>;
  readonly read: (name: string) => Promise<{ bytes: Uint8Array; rev: string } | null>;
  readonly write: (name: string, text: string, ifRev: string | null) => Promise<void>;
  readonly remove: (name: string) => Promise<void>;
  /** This device's own storage for the anchor and the floors it has read. */
  readonly load: () => Promise<string | undefined>;
  readonly save: (text: string) => Promise<void>;
  readonly now: () => number;
  readonly deviceId: string;
  /** This device's name on the roster. */
  readonly deviceName: string;
  readonly signingKey: string;
  readonly sign: (data: Uint8Array) => Promise<Uint8Array>;
  /** The signing key this device has pinned for another device, and that device's roster name. */
  readonly pinned: (deviceId: string) => Promise<{ signingKey: string; name: string } | undefined>;
  /** The device id and signing key a newly paired device left under the pairing code's secret, if it has. */
  readonly joined: (slot: string, key: string) => Promise<{ deviceId: string; sig: string } | undefined>;
  /** Deletes what {@link MemberDeps.joined} reads. */
  readonly clearJoined: (slot: string) => Promise<void>;
  /**
   * The account key's id and the key {@link boundKeyOf} makes from it. Every founder's record written carries its
   * binding, which nobody without the account key can make. `required` is set for the account folder: there a device
   * with no anchor takes only a founder's record bound under the key, and one with an anchor binds the folder's
   * record when it is not. Absent for a reader that holds no account key.
   */
  readonly bound?: { readonly keyId: string; readonly key: CryptoKey; readonly required: boolean };
  /**
   * Whether the account vouches for `sig` as the signing key of device `deviceId`: its roster entry carries that key
   * under the account key, or this device pinned that key for it. Absent for a reader that cannot read the roster.
   */
  readonly vouches?: (deviceId: string, sig: string) => Promise<boolean>;
}

const handedOver = async (r: MemberRecord, f: Founding, code: string): Promise<boolean> => {
  try {
    return await verifyDeviceSignature(code, fromB64url(f.handover), handoverBytes(r.group, f.n, r.deviceId, r.sig));
  } catch {
    return false;
  }
};

interface Memory {
  anchor: MemberAnchor | null;
  floors: Floors;
  /** The number of the last removal this device signed. */
  n: number;
  /** The text of the latest founder's record this device has checked, for when the folder's is gone or older. */
  record?: string;
  /** Floors the device that paired this one passed on, held apart until that device's role is known. */
  vouch?: { by: string; floors: string; signature: string };
  /** Devices this one approved at pairing to be admitted in a role once they are on the roster. */
  admit?: Admission[];
}
interface Admission {
  /** Where in the folder the new device says who it is, and the key, from the pairing code's secret, it says it under. */
  slot: string;
  key: string;
  role: SyncRole;
  days: number;
  /** Epoch ms after which the admission is dropped unmade. */
  until: number;
}
// Long enough for the new device to finish pairing and for this one to run again; short enough that a role is not
// handed out long after the person approving has stopped thinking about it.
const ADMIT_MS = 7 * DAY;
const floorsIn = (v: unknown): Floors => {
  const out = noFloors();
  if (v === null || typeof v !== 'object') return out;
  for (const [id, levels] of Object.entries(v)) if (DEVICE_ID.test(id) && Array.isArray(levels) && levels.length === 3 && levels.every(whole)) out[id] = [...levels];
  return out;
};
const remembered = async (d: MemberDeps): Promise<Memory> => {
  try {
    const m = JSON.parse((await d.load()) || '{}') as Partial<Memory>;
    const a = m.anchor;
    const anchor = a && [a.group, a.founder, a.code, a.nonce, a.sealed, a.handover].every((x) => typeof x === 'string') && whole(a.n) ? { group: a.group, founder: a.founder, code: a.code, nonce: a.nonce, sealed: a.sealed, n: a.n, handover: a.handover } : null;
    const vouch = m.vouch && typeof m.vouch.by === 'string' && typeof m.vouch.floors === 'string' && typeof m.vouch.signature === 'string' ? { vouch: { by: m.vouch.by, floors: m.vouch.floors, signature: m.vouch.signature } } : {};
    const admit = Array.isArray(m.admit) ? m.admit.filter((x) => typeof x?.slot === 'string' && typeof x.key === 'string' && isRole(x.role) && whole(x.days) && whole(x.until)) : [];
    return { anchor, floors: floorsIn(m.floors), n: whole(m.n) ? m.n : 0, ...(typeof m.record === 'string' ? { record: m.record } : {}), ...vouch, ...(admit.length > 0 ? { admit } : {}) };
  } catch {
    return { anchor: null, floors: noFloors(), n: 0 };
  }
};

interface State {
  memory: Memory;
  /** The members, by device id. Empty when no membership is founded or the founder's record does not check. */
  valid: Map<string, MemberRecord>;
  /** Every member file's path for a device, so a removal can delete them. */
  paths: Map<string, string[]>;
  /** The removals whose signers check. */
  applied: Removal[];
  /** Every record that checks, whichever of them makes its device a member. */
  checked: MemberRecord[];
  /** The folder's founder's record when its own key signed it and it is not shown to be made without the account key. */
  founderThere: MemberRecord | null;
  /** Whether the folder's founder's record is bound under the account key, as {@link boundUnder} tells. */
  founderBound: boolean | undefined;
  /** True when the founder's record that checks is the one in the folder, not one this device remembered. */
  founderInFolder: boolean;
  /** The revision of the founder's file as this call read it; null when there is none. */
  founderRev: string | null;
  /** The removal numbers of this device whose paths hold a file, whatever is in it. */
  taken: Set<number>;
  /** The file each record and removal was read from: a folder path, or the offered file itself. */
  from: Map<MemberRecord | Removal, string | OfferedFile>;
  /** The founder's record the membership was read against; null when none checked. */
  founder: MemberRecord | null;
}

/** A membership file handed over beside the folder's own, for {@link checkedFiles}. */
export interface OfferedFile {
  /** The path the file would have in the folder. */
  readonly name: string;
  readonly text: string;
}

// `offered` is read beside the folder: a file of a path the folder also holds is one more candidate, not a
// replacement, so nothing offered can hide what the folder has.
const stateOf = async (d: MemberDeps, offered: readonly OfferedFile[] = []): Promise<State> => {
  const memory = await remembered(d);
  const before = JSON.stringify(memory);
  const paths = new Map<string, string[]>();
  const others: MemberRecord[] = [];
  const removals: Removal[] = [];
  const taken = new Set<number>();
  const from = new Map<MemberRecord | Removal, string | OfferedFile>();
  let founder: MemberRecord | null = null;
  let founderRev: string | null = null;
  let founderText = '';
  let founderBound: boolean | undefined;
  const founders: MemberRecord[] = [];
  const entries: (string | OfferedFile)[] = [...(await d.list()).map((e) => e.name), ...offered];
  for (const e of entries) {
    const name = typeof e === 'string' ? e : e.name;
    const removed = REMOVAL_FILE.exec(name);
    const member = MEMBER_FILE.exec(name);
    if (!removed && !member && name !== FOUNDER) continue;
    const file = typeof e === 'string' ? await d.read(name) : { bytes: utf8(e.text), rev: '' };
    if (!file) continue;
    if (removed) {
      if (typeof e === 'string' && removed[1] === d.deviceId) taken.add(Number(removed[2]));
      const r = readRemoval(file.bytes);
      // The path names the signer and the number, so a removal copied to another path is not that one.
      if (r && r.by === removed[1] && r.n === Number(removed[2])) {
        removals.push(r);
        from.set(r, e);
      }
      // Only this device's own signature moves its count on: a file anyone could plant does not.
      if (r && r.by === d.deviceId && r.n === Number(removed[2]) && (await removalVerifies(r, d.signingKey))) memory.n = Math.max(memory.n, r.n);
      continue;
    }
    const r = readMemberRecord(file.bytes);
    if (member) {
      const id = member[1] as string;
      if (typeof e === 'string') paths.set(id, [...(paths.get(id) ?? []), name]);
      // The path names the member and the signer, so a record copied to another path is not that one.
      if (r && r.role !== 'founder' && r.deviceId === id && r.by === member[2]) {
        others.push(r);
        from.set(r, e);
      }
    } else if (typeof e === 'string') {
      founderRev = file.rev;
      founderText = fromUtf8(file.bytes);
      if (r?.role === 'founder') {
        founder = r;
        founderBound = await boundUnder(d, file.bytes, r);
      }
    } else if (r?.role === 'founder') {
      founders.push(r);
      from.set(r, e);
    }
  }
  const signedByItself = async (r: MemberRecord | null): Promise<boolean> => r !== null && r.by === r.deviceId && (await verifies(r, r.sig));
  const signedThere = await signedByItself(founder);
  // A founding whose binding names this account key and fails was made without the key, so it is nobody's.
  const founderThere = signedThere && founderBound !== false ? founder : null;
  // The folder's founder first, then each offered one, so an offered record never comes before the folder's own.
  const there: MemberRecord[] = [];
  for (const r of [founder, ...founders]) if (r && (r === founder ? signedThere : await signedByItself(r))) there.push(r);
  for (const r of there) {
    const f = r.founding;
    if (!f) continue;
    // First sight: a device that has no anchor takes the founder's record it finds, and never another afterwards.
    // Where the folder is anyone's to write, only a record bound under the account key counts as found.
    if (!memory.anchor && (!d.bound?.required || (r === founder && founderBound === true))) memory.anchor = anchorOf({ ...r, founding: f });
    // Afterwards it moves to another founder only on the word of the founder code's key, and only forward.
    const a = memory.anchor;
    if (a && r.group === a.group && f.code === a.code && f.n > a.n && (await handedOver(r, f, a.code))) memory.anchor = { ...a, founder: r.sig, n: f.n, handover: f.handover };
  }
  // The folder's record of the founder, or the one this device last checked when that is newer or the folder's
  // does not check: deleting the file or putting an earlier one back then changes nothing here.
  const kept = memory.record === undefined ? null : readMemberRecord(utf8(memory.record));
  // Highest version first; of two with one version, the folder's, then an offered one, then the one remembered.
  const candidates = [founder, ...founders, kept].filter((r): r is MemberRecord => r !== null);
  candidates.sort((x, y) => y.version - x.version);
  let result = { valid: new Map<string, MemberRecord>(), applied: [] as Removal[], checked: [] as MemberRecord[] };
  let chosen: MemberRecord | null = null;
  for (const candidate of candidates) {
    if (!memory.anchor || result.valid.size > 0) continue;
    result = await checkMembers(candidate, others, removals, memory.anchor, memory.floors);
    if (result.valid.size > 0) chosen = candidate;
  }
  const founderInFolder = chosen !== null && chosen === founder;
  if (founderInFolder) memory.record = founderText;
  // What the pairing device passed on counts as far as that device could have signed it as removals: in the roles
  // under its own, once its record checks here and its signature on the floors with it. It signs them so that it
  // cannot pass them on in the name of a member above it.
  const voucher = memory.vouch ? result.valid.get(memory.vouch.by) : undefined;
  if (memory.vouch && voucher && memory.anchor) {
    let signed = false;
    try {
      signed = await verifyDeviceSignature(voucher.sig, fromB64url(memory.vouch.signature), vouchBytes(memory.anchor.group, voucher.deviceId, memory.vouch.floors));
    } catch {}
    const passed = signed ? floorsIn(objectIn(utf8(memory.vouch.floors))) : noFloors();
    for (const [id, levels] of Object.entries(passed)) {
      const mine = memory.floors[id] ?? [0, 0, 0];
      for (let rank = 0; rank < RANK[voucher.role]; rank++) mine[rank] = Math.max(mine[rank] ?? 0, levels[rank] ?? 0);
      memory.floors[id] = mine;
    }
    delete memory.vouch;
    result = await checkMembers(chosen, others, removals, memory.anchor, memory.floors);
  }
  if (JSON.stringify(memory) !== before) await d.save(JSON.stringify(memory));
  return { memory, ...result, paths, founderThere, founderBound, founderInFolder, founderRev, taken, from, founder: chosen };
};

const daysOf = (options: SyncMemberOptions | undefined): number => {
  const days = options?.validDays ?? DEFAULT_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new TypeError(`validDays is from 1 to ${MAX_DAYS}`);
  return days;
};
const topOf = (s: State, deviceId: string, counts: (r: MemberRecord) => boolean = () => true): number => Math.max(-1, ...s.checked.filter((r) => r.deviceId === deviceId && counts(r)).map((r) => r.version));
// A record's number: the clock, but never under the removals that reach the role it gives, nor under this device's
// own earlier record for the member. It also passes the other records that check for the member, whose signers'
// clocks may run ahead, so that lowering a member can remove them; but not one numbered further ahead than a record
// can last, which no clock explains. Following those would let a member spend the numbers of anyone it may sign a
// record for, its equals and the founder included.
const versionFor = (d: MemberDeps, s: State, deviceId: string, role: SyncRole): number => {
  const now = d.now();
  const floor = role === 'founder' ? 0 : (s.memory.floors[deviceId]?.[RANK[role]] ?? 0);
  const own = topOf(s, deviceId, (r) => r.by === d.deviceId);
  const others = role === 'founder' ? -1 : topOf(s, deviceId, (r) => r.by !== d.deviceId && r.version <= now + MAX_DAYS * DAY);
  const version = Math.max(now, floor, own + 1, others + 1);
  if (version >= LIMIT) throw new SyncError('not-member', 'that device id was removed for good: the device needs a new one');
  return version;
};
const issue = async (d: MemberDeps, s: State, r: Omit<Unsigned, 'version' | 'issuedAt' | 'by'>, path: string): Promise<MemberRecord> => {
  // The founder's file is written over the revision this call read at its start, so of two devices changing the
  // founder at once the second is refused, however long each took in between.
  const unsigned: Unsigned = { ...r, by: d.deviceId, version: versionFor(d, s, r.deviceId, r.role), issuedAt: d.now() };
  const record: MemberRecord = { ...unsigned, signature: b64url(await d.sign(signedBytes(unsigned))) };
  const text = await fileOf(d, record);
  await d.write(path, text, path === FOUNDER ? s.founderRev : ((await d.read(path))?.rev ?? null));
  if (path === FOUNDER) {
    // Kept at once: the founder's own device must not read an earlier record put back in the folder as its latest.
    s.memory.record = text;
    await d.save(JSON.stringify(s.memory));
  }
  s.checked.push(record);
  return record;
};
const selfOf = (d: MemberDeps, s: State): MemberRecord => {
  const self = s.valid.get(d.deviceId);
  if (!self || self.sig !== d.signingKey) throw new SyncError('not-member', s.memory.anchor ? 'this device is not a member of this account' : 'no membership is founded in this account');
  if (d.now() > self.validUntil) throw new SyncError('not-member', "this device's membership has lapsed: a member above it admits it again");
  return self;
};

// Signs a removal under this device's next free number. Create-only, so no removal is ever written over. A number
// whose path any file sits at is passed by, however many there are: the paths are anyone's to fill.
const remove = async (d: MemberDeps, s: State, group: string, deviceId: string, below: number, under: SyncRole): Promise<void> => {
  for (;;) {
    let n = s.memory.n + 1;
    while (s.taken.has(n)) n++;
    if (n > MAX_N) throw new SyncError('conflict', 'this device has signed as many removals as it can');
    const unsigned = { group, deviceId, below, under, by: d.deviceId, n };
    s.memory.n = n;
    try {
      await d.write(removalPath(d.deviceId, n), JSON.stringify({ format: 1, ...unsigned, signature: b64url(await d.sign(removalBytes(unsigned))) }), null);
      break;
    } catch (e) {
      if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
    }
  }
  raise(s.memory.floors, deviceId, under, below);
  await d.save(JSON.stringify(s.memory));
};
// What a member signed stops checking when its own record is lowered, replaced or removed. The member doing that
// outranks everything it could sign, so it signs again in its own name: each removal with the reach it had, and each
// member whose device and signing key it can itself vouch for from the roster, as if admitting it. A record for a
// device it cannot vouch for is left to fall.
const takeOver = async (d: MemberDeps, s: State, from: MemberRecord): Promise<void> => {
  const now = d.now();
  for (const r of s.applied) if (r.by === from.deviceId) await remove(d, s, r.group, r.deviceId, r.below, r.under);
  for (const r of [...s.valid.values()]) {
    if (r.by !== from.deviceId || r.deviceId === from.deviceId || r.deviceId === d.deviceId || now > r.validUntil) continue;
    if ((await d.pinned(r.deviceId))?.signingKey !== r.sig) continue;
    const again = await issue(d, s, { group: r.group, deviceId: r.deviceId, sig: r.sig, name: r.name, role: r.role, joinedAt: r.joinedAt, validUntil: Math.min(r.validUntil, now + DEFAULT_DAYS * DAY) }, memberPath(r.deviceId, d.deviceId));
    s.valid.set(r.deviceId, again);
  }
};

// A founder's record that checks here but is not bound under the account key, written by an older version or under
// a key since replaced, is bound again by a device holding the key, so a device reading it first can take it. The
// binding is outside the signature, so the record itself is unchanged.
const rebind = async (d: MemberDeps, s: State): Promise<boolean> => {
  if (!d.bound?.required || !s.founderInFolder || !s.founder || s.founderBound === true) return false;
  try {
    await d.write(FOUNDER, await fileOf(d, s.founder), s.founderRev);
  } catch (e) {
    if (e instanceof SyncError && e.code === 'conflict') return false;
    throw e;
  }
  return true;
};

/** Binds the folder's founder's record under the account key when it checks here and is not bound under it yet. */
export async function bindFounder(d: MemberDeps): Promise<void> {
  await rebind(d, await stateOf(d));
}

export async function membership(d: MemberDeps): Promise<SyncMembership> {
  const s = await stateOf(d);
  const now = d.now();
  const members = [...s.valid.values()].map((r): SyncMember => ({ deviceId: r.deviceId, name: r.name, role: r.role, admittedBy: r.by, joinedAt: r.joinedAt, validUntil: r.validUntil, expired: now > r.validUntil, thisDevice: r.deviceId === d.deviceId && r.sig === d.signingKey }));
  members.sort((a, b) => RANK[b.role] - RANK[a.role] || a.joinedAt - b.joinedAt || (a.deviceId < b.deviceId ? -1 : 1));
  const self = members.find((m) => m.thisDevice);
  return { founded: s.memory.anchor !== null, role: self && !self.expired ? self.role : undefined, members };
}

/** Founds the membership. `code` is the founder code's bytes: whoever holds them can later become the founder. */
export async function foundMembership(d: MemberDeps, code: Uint8Array, options: SyncMemberOptions | undefined): Promise<void> {
  const days = daysOf(options);
  const s = await stateOf(d);
  // A file at the founder's path that no key signed is nobody's founding, and does not stand in the way of one. Nor
  // does an unbound one whose founder no device entry vouches for: a founding is made by a device of the account,
  // whose entry carries its signing key under the account key, and an unbound record may be an earlier version's.
  const there = s.founderThere;
  if (s.memory.anchor || (there && (s.founderBound === true || !d.vouches || (await d.vouches(there.deviceId, there.sig))))) throw new SyncError('already-set-up', 'this account already has a founder');
  const group = hex(crypto.getRandomValues(new Uint8Array(16)));
  const now = d.now();
  const key = await newSigningKey();
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: codeAad(group, key.sig) }, await codeKey(code), new Uint8Array(key.d)));
  const founding: Founding = { code: key.sig, nonce: b64url(nonce), sealed: b64url(sealed), n: 0, handover: '' };
  try {
    await issue(d, s, { group, deviceId: d.deviceId, sig: d.signingKey, name: d.deviceName, role: 'founder', joinedAt: now, validUntil: now + days * DAY, founding }, FOUNDER);
  } catch (e) {
    if (e instanceof SyncError && e.code === 'conflict') throw new SyncError('already-set-up', 'another device founded the membership at the same moment');
    throw e;
  }
  s.memory.anchor = { group, founder: d.signingKey, ...founding };
  await d.save(JSON.stringify(s.memory));
}

/** The founder code's signing key, opened from the key sealed in `founding`, or null when `code` does not open it. */
const founderKeyOf = async (founding: Founding, group: string, code: Uint8Array): Promise<CryptoKey | null> => {
  try {
    return await importSigningKey(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(founding.nonce), additionalData: codeAad(group, founding.code) }, await codeKey(code), fromB64url(founding.sealed))), founding.code);
  } catch {
    return null;
  }
};

/**
 * Makes this device the founder in place of the one the membership has, on the word of the founder code. What the
 * earlier founder had signed is taken over first, as when a member is lowered, so it all checks the moment the new
 * founder's record is written. The earlier founder's device is left out.
 */
export async function becomeFounder(d: MemberDeps, code: Uint8Array | null, options: SyncMemberOptions | undefined): Promise<void> {
  const days = daysOf(options);
  let s = await stateOf(d);
  // A founder's record an earlier version wrote carries no binding, so a device with no anchor passes it over. The
  // founder code opening that record's sealed key is the proof such a record is the account's founder, which nobody
  // else can make.
  const there = s.founderThere;
  if (!s.memory.anchor && code && there?.founding && (await founderKeyOf(there.founding, there.group, code)) && (there.founding.n === 0 || (await handedOver(there, there.founding, there.founding.code)))) {
    s.memory.anchor = anchorOf({ ...there, founding: there.founding });
    await d.save(JSON.stringify(s.memory));
    s = await stateOf(d);
  }
  const anchor = s.memory.anchor;
  if (!anchor) throw new SyncError('not-member', 'no membership is founded in this account');
  if (anchor.founder === d.signingKey) throw new SyncError('already-set-up', 'this device is the founder');
  if (anchor.n >= MAX_N) throw new SyncError('conflict', 'the founder has changed as often as it can');
  const key = code ? await founderKeyOf(anchor, anchor.group, code) : null;
  if (!key) throw new SyncError('wrong-code', 'the founder code does not match this membership');
  const now = d.now();
  const n = anchor.n + 1;
  const founding: Founding = { code: anchor.code, nonce: anchor.nonce, sealed: anchor.sealed, n, handover: b64url(await signAsDevice(key, handoverBytes(anchor.group, n, d.deviceId, d.signingKey))) };
  const before = [...s.valid.values()].find((r) => r.role === 'founder');
  if (before) await takeOver(d, s, before);
  await issue(d, s, { group: anchor.group, deviceId: d.deviceId, sig: d.signingKey, name: d.deviceName, role: 'founder', joinedAt: now, validUntil: now + days * DAY, founding }, FOUNDER);
  s.memory.anchor = { ...anchor, founder: d.signingKey, n, handover: founding.handover };
  await d.save(JSON.stringify(s.memory));
}

export async function admitMember(d: MemberDeps, deviceId: string, role: SyncRole, options: SyncMemberOptions | undefined): Promise<void> {
  const days = daysOf(options);
  if (!DEVICE_ID.test(deviceId)) throw new SyncError('invalid-name', `${JSON.stringify(deviceId)} is not a device id`);
  if (!isRole(role)) throw new TypeError(`${JSON.stringify(role)} is not a role`);
  const s = await stateOf(d);
  const self = selfOf(d, s);
  const anchor = s.memory.anchor as MemberAnchor;
  if (deviceId === d.deviceId) throw new SyncError('not-member', 'a member cannot change its own membership');
  if (RANK[self.role] <= RANK[role]) throw new SyncError('not-member', `a ${self.role} cannot admit a ${role}`);
  const before = s.valid.get(deviceId);
  if (before && RANK[self.role] <= RANK[before.role]) throw new SyncError('not-member', `a ${self.role} cannot change a ${before.role}`);
  const target = await d.pinned(deviceId);
  if (!target) throw new SyncError('not-paired', 'that device is not on the roster with a signing key this device has pinned');
  const now = d.now();
  // The same device keeps the day it joined; a new signing key under the same id is a new member.
  const joinedAt = before && before.sig === target.signingKey ? before.joinedAt : now;
  const lowered = before !== undefined && (RANK[role] < RANK[before.role] || before.sig !== target.signingKey);
  // Refused here, before anything is signed, when the device can no longer be given this role.
  const version = versionFor(d, s, deviceId, role);
  // Before the member's own record changes: what it signed is read against the record it has now.
  if (before && lowered) await takeOver(d, s, before);
  // The record this one follows would still win, being of a higher role or under another key, so it is removed:
  // every record for the device numbered under the new one, in every role this device can reach. The removal is
  // signed first, so a call that stops halfway leaves the device put out, never back in its earlier role.
  if (lowered) await remove(d, s, anchor.group, deviceId, version, self.role);
  await issue(d, s, { group: anchor.group, deviceId, sig: target.signingKey, name: target.name, role, joinedAt, validUntil: now + days * DAY }, memberPath(deviceId, d.deviceId));
}

/**
 * Removes a member: a signed removal no record of the member's present number or lower can get past, what the member
 * had signed taken over, and its files deleted.
 */
export async function removeMember(d: MemberDeps, deviceId: string): Promise<void> {
  if (!DEVICE_ID.test(deviceId)) throw new SyncError('invalid-name', `${JSON.stringify(deviceId)} is not a device id`);
  const s = await stateOf(d);
  const self = selfOf(d, s);
  const anchor = s.memory.anchor as MemberAnchor;
  const target = s.valid.get(deviceId);
  if (!target) throw new SyncError('not-member', 'that device is not a member of this account');
  if (RANK[self.role] <= RANK[target.role]) throw new SyncError('not-member', `a ${self.role} cannot remove a ${target.role}`);
  await takeOver(d, s, target);
  await remove(d, s, anchor.group, deviceId, topOf(s, deviceId) + 1, self.role);
  for (const path of [...(s.paths.get(deviceId) ?? []), askPath(deviceId)]) await d.remove(path).catch(() => undefined);
}

/**
 * Keeps memberships from lapsing. A member in the second half of its time asks to be renewed, in a file it signs; a
 * member above it that runs this renews each current member that asked. The founder renews itself, and writes its
 * record again when the folder's is gone or does not check. Resolves the ids this call renewed.
 */
export async function renewMembers(d: MemberDeps, options: SyncMemberOptions | undefined): Promise<string[]> {
  const days = daysOf(options);
  let s = await stateOf(d);
  if (await rebind(d, s)) s = await stateOf(d);
  const anchor = s.memory.anchor;
  if (!anchor) return [];
  const now = d.now();
  const due = (r: MemberRecord) => r.validUntil - now < (r.validUntil - r.issuedAt) / 2;
  const renewed: string[] = [];
  const again = async (r: MemberRecord, path: string) => {
    s.valid.set(r.deviceId, await issue(d, s, { group: r.group, deviceId: r.deviceId, sig: r.sig, name: r.name, role: r.role, joinedAt: r.joinedAt, validUntil: now + days * DAY, ...(r.founding ? { founding: r.founding } : {}) }, path));
    renewed.push(r.deviceId);
  };
  let self = s.valid.get(d.deviceId);
  if (d.signingKey === anchor.founder) {
    // The founder answers to no one: neither a lapse nor a folder that lost its record stops it writing the record again.
    if (self && !s.founderInFolder && !due(self)) await again(self, FOUNDER);
    else if (!self) await again({ group: anchor.group, deviceId: d.deviceId, sig: d.signingKey, name: d.deviceName, role: 'founder', by: d.deviceId, version: 0, joinedAt: now, issuedAt: now, validUntil: now, founding: { code: anchor.code, nonce: anchor.nonce, sealed: anchor.sealed, n: anchor.n, handover: anchor.handover }, signature: '' }, FOUNDER);
    else if (due(self)) await again(self, FOUNDER);
    // What the founder had signed checks again once its record does, so the rest is read from the folder anew.
    if (!self) return renewed;
    self = s.valid.get(d.deviceId);
  }
  if (!self || self.sig !== d.signingKey || now > self.validUntil) return renewed;
  if (self.role !== 'founder' && due(self)) {
    const path = askPath(d.deviceId);
    const text = JSON.stringify({ format: 1, group: anchor.group, deviceId: d.deviceId, version: self.version, signature: b64url(await d.sign(askBytes(anchor.group, d.deviceId, self.version))) });
    const there = await d.read(path);
    if (!there || fromUtf8(there.bytes) !== text) await d.write(path, text, there?.rev ?? null);
  }
  for (const r of [...s.valid.values()]) {
    if (RANK[self.role] <= RANK[r.role] || now > r.validUntil || !due(r)) continue;
    // An ask names the record's version, so it is good for one renewal: a copy of an old ask renews nothing.
    const file = await d.read(askPath(r.deviceId));
    const ask = file ? objectIn(file.bytes) : {};
    if (ask.format !== 1 || ask.group !== r.group || ask.deviceId !== r.deviceId || ask.version !== r.version || typeof ask.signature !== 'string') continue;
    let asked = false;
    try {
      asked = await verifyDeviceSignature(r.sig, fromB64url(ask.signature), askBytes(r.group, r.deviceId, r.version));
    } catch {}
    if (asked) await again(r, memberPath(r.deviceId, d.deviceId));
  }
  // The devices this one approved at pairing with a role. Each is admitted once it has said, under the pairing
  // code's secret, which device id and signing key are its own, and this device has pinned that signing key for that
  // id: a roster entry alone is anyone's to write who holds the account key. One that cannot be admitted any more
  // is dropped.
  const waiting = (await remembered(d)).admit ?? [];
  const left: Admission[] = [];
  for (const x of waiting) {
    if (now > x.until) {
      await d.clearJoined(x.slot).catch(() => undefined);
      continue;
    }
    const who = await d.joined(x.slot, x.key);
    if (!who || (await d.pinned(who.deviceId))?.signingKey !== who.sig) {
      left.push(x);
      continue;
    }
    try {
      await admitMember(d, who.deviceId, x.role, { validDays: x.days });
      renewed.push(who.deviceId);
    } catch (e) {
      if (!(e instanceof SyncError && e.code === 'not-member')) throw e;
    }
    await d.clearJoined(x.slot).catch(() => undefined);
  }
  if (waiting.length > 0) {
    const memory = await remembered(d);
    if (left.length > 0) memory.admit = left;
    else delete memory.admit;
    await d.save(JSON.stringify(memory));
  }
  return renewed;
}

/**
 * What a device approving a pairing passes to the new device, so that it does not take its founder on first sight:
 * the founder's record this device holds and the floors it has read. Undefined when this device knows no membership.
 */
export async function vouchFor(d: MemberDeps, admit: boolean): Promise<string | undefined> {
  const s = await stateOf(d);
  if (!s.memory.anchor || s.memory.record === undefined) return undefined;
  const floors = JSON.stringify(s.memory.floors);
  return JSON.stringify({ by: d.deviceId, founder: s.memory.record, floors, signature: b64url(await d.sign(vouchBytes(s.memory.anchor.group, d.deviceId, floors))), ...(admit ? { admit: true } : {}) });
}

/**
 * Takes what the approving device passed on, on a device that knows no membership yet. The founder's record must
 * be signed by the key it names; the floors wait until the approving device's own role is read from the folder.
 */
export async function adoptVouched(d: Pick<MemberDeps, 'load' | 'save'>, text: string): Promise<{ admit: boolean }> {
  const memory = await remembered(d as MemberDeps);
  const v = objectIn(utf8(text));
  const out = { admit: v.admit === true };
  if (memory.anchor) return out;
  if (typeof v.founder !== 'string' || typeof v.by !== 'string' || !DEVICE_ID.test(v.by)) return out;
  const founder = readMemberRecord(utf8(v.founder));
  if (!founder?.founding || founder.role !== 'founder' || founder.by !== founder.deviceId || !(await verifies(founder, founder.sig))) return out;
  memory.anchor = anchorOf({ ...founder, founding: founder.founding });
  memory.record = v.founder;
  if (typeof v.floors === 'string' && typeof v.signature === 'string') memory.vouch = { by: v.by, floors: v.floors, signature: v.signature };
  await d.save(JSON.stringify(memory));
  return out;
}

/**
 * Refuses a pairing this device may not approve: in an account with a membership, only a current sub-admin or above
 * lets a device in, and names for it only a role below its own. Resolves false in an account without one.
 */
export async function mayApprove(d: MemberDeps, role: SyncRole | undefined, options: SyncMemberOptions | undefined): Promise<boolean> {
  daysOf(options);
  if (role !== undefined && (!isRole(role) || role === 'founder')) throw new TypeError(`${JSON.stringify(role)} is not a role a device can be admitted in`);
  const s = await stateOf(d);
  if (!s.memory.anchor) {
    if (role !== undefined) throw new SyncError('not-member', 'no membership is founded in this account');
    return false;
  }
  const self = selfOf(d, s);
  if (RANK[self.role] < RANK['sub-admin']) throw new SyncError('not-member', `a ${self.role} member cannot let a device into the account`);
  if (role !== undefined && RANK[self.role] <= RANK[role]) throw new SyncError('not-member', `a ${self.role} cannot admit a ${role}`);
  return true;
}

/** Notes that the device whose pairing this one just approved is to be admitted in `role` once it is on the roster. */
export async function planAdmission(d: MemberDeps, slot: string, key: string, role: SyncRole, options: SyncMemberOptions | undefined): Promise<void> {
  const days = daysOf(options);
  const memory = await remembered(d);
  memory.admit = [...(memory.admit ?? []).filter((x) => x.slot !== slot), { slot, key, role, days, until: d.now() + ADMIT_MS }].slice(-16);
  await d.save(JSON.stringify(memory));
}

/**
 * Refuses to cut off or unlist devices this one has no say over: in an account with a membership, only a current
 * sub-admin or above does either, and never to a member of its own role or above.
 */
export async function mayRevoke(d: MemberDeps, deviceIds: readonly string[]): Promise<void> {
  const s = await stateOf(d);
  if (!s.memory.anchor) return;
  const self = selfOf(d, s);
  if (RANK[self.role] < RANK['sub-admin']) throw new SyncError('not-member', `a ${self.role} member cannot remove a device from the account`);
  for (const id of deviceIds) {
    const target = s.valid.get(id);
    if (target && RANK[self.role] <= RANK[target.role]) throw new SyncError('not-member', `a ${self.role} cannot remove a ${target.role}`);
  }
}

/** A role's place in the order: `basic` 0 up to `founder` 3. */
export const rankOf = (role: SyncRole): number => RANK[role];

/** The membership as whatever is granted by role reads it: each member's role and signing key, and this device's. */
export interface MemberView {
  /** Null in an account with no membership. */
  readonly group: string | null;
  readonly members: ReadonlyMap<string, { readonly role: SyncRole; readonly sig: string; readonly expired: boolean; readonly version: number }>;
  /** The lowest record number this device takes for a device id, per role from `basic` up: what removals left. */
  readonly floors: Readonly<Floors>;
  /** This device's role while its membership is current. */
  readonly self: SyncRole | undefined;
}

export async function memberView(d: MemberDeps): Promise<MemberView> {
  const s = await stateOf(d);
  const now = d.now();
  const members = new Map([...s.valid.values()].map((r) => [r.deviceId, { role: r.role, sig: r.sig, expired: now > r.validUntil, version: r.version }]));
  const self = members.get(d.deviceId);
  return { group: s.memory.anchor?.group ?? null, members, floors: s.memory.floors, self: self && self.sig === d.signingKey && !self.expired ? self.role : undefined };
}

/** What {@link checkedFiles} needs: the folder to read, and storage for the anchor and floors it has read. */
export type MemberReader = Pick<MemberDeps, 'list' | 'read' | 'load' | 'save' | 'now'>;

/** A reading of the membership by something that keeps a copy of it without being a device of the account. */
export interface CheckedFiles {
  /** Null while no founder's record has been read. */
  readonly group: string | null;
  /** The members, by device id, each from the record that makes it one. */
  readonly members: ReadonlyMap<string, { readonly role: SyncRole; readonly sig: string; readonly validUntil: number }>;
  /** The folder's paths whose record checks or whose removal counts; any other membership file there does neither. */
  readonly folder: ReadonlySet<string>;
  /**
   * For each offered file, whether to keep it: it checks or counts, and the folder holds nothing at its path that
   * does so with an equal or later version. A removal's path is never taken twice.
   */
  readonly offered: readonly boolean[];
}

/**
 * Reads the membership from a folder with `offered` beside it, by the same walk a device uses, and says which files
 * check. The reader's storage keeps the founder first read and the floors, so what it once refused it goes on
 * refusing after the files are gone.
 */
export async function checkedFiles(reader: MemberReader, offered: readonly OfferedFile[] = []): Promise<CheckedFiles> {
  // No device: nothing here is signed, and no removal count is this reader's own.
  const s = await stateOf({ ...reader, deviceId: '', signingKey: '' } as MemberDeps, offered);
  const good = new Set<MemberRecord | Removal>([...s.checked, ...s.applied]);
  const folder = new Set<string>();
  // The latest version that checks at each folder path, which an offered file has to pass to take the path.
  const held = new Map<string, number>();
  for (const [item, source] of s.from) {
    if (typeof source !== 'string' || !good.has(item)) continue;
    folder.add(source);
    held.set(source, 'version' in item ? item.version : LIMIT);
  }
  if (s.founderInFolder && s.founder) {
    folder.add(FOUNDER);
    held.set(FOUNDER, s.founder.version);
  }
  const best = new Map<string, { at: number; version: number }>();
  offered.forEach((file, at) => {
    const item = [...s.from].find(([, source]) => source === file)?.[0];
    if (!item || !(good.has(item) || item === s.founder)) return;
    // A removal is never rewritten, so it takes only a path nothing that counts holds.
    const version = 'version' in item ? item.version : -1;
    const before = best.get(file.name);
    if ((held.get(file.name) ?? -2) >= version || (before && before.version >= version)) return;
    best.set(file.name, { at, version });
  });
  const taken = new Set([...best.values()].map((b) => b.at));
  const members = new Map([...s.valid.values()].map((r) => [r.deviceId, { role: r.role, sig: r.sig, validUntil: r.validUntil }]));
  return { group: s.memory.anchor?.group ?? null, members, folder, offered: offered.map((_, at) => taken.has(at)) };
}
