/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * The store lock: what a store that can run code, the Tiamat account server or a home computer, keeps and checks so
 * that it serves only current members of an account. It holds a clear copy of the membership's signed files, reads
 * them by the walk every device uses, and asks each sign-in to prove with its member signing key which member it is.
 * Nothing here reads the account's data or needs its key.
 */
import { b64url, fields, fromB64url, hex, hkdf, sha256, utf8 } from './bytes.js';
import { verifyDeviceSignature } from './deviceSign.js';
import { type OfferedFile, type SyncRole, checkedFiles, rankOf } from './members.js';

/**
 * Where a store keeps one account's copy of the membership: the files, and one text of its own that holds the
 * founder it first read and the removals it has seen.
 * @public
 */
export interface LockShelf {
  /** The names of the files kept. */
  list(): Promise<readonly { readonly name: string }[]>;
  /** One file's text, or null when there is none of that name. */
  read(name: string): Promise<string | null>;
  /** Keeps `text` under `name`, over whatever was there. */
  put(name: string, text: string): Promise<void>;
  /** Forgets the file of that name. */
  drop(name: string): Promise<void>;
  /** The text last given to `save`, or undefined. It must outlive the files: it is what stops a removal being undone. */
  load(): Promise<string | undefined>;
  /** Keeps the text `load` returns. */
  save(text: string): Promise<void>;
  /** The store's clock, in epoch ms, which decides when a membership has run out. */
  now(): number;
}

/**
 * One member as a store knows it.
 * @public
 */
export interface LockMember {
  /** The member's role. */
  readonly role: SyncRole;
  /** The member's public signing key, which its proofs are checked against. */
  readonly sig: string;
  /** Epoch ms after which the store refuses the member until its record is renewed. */
  readonly validUntil: number;
}

/**
 * The membership as a store last read it. It is plain JSON, so a store can keep it between calls and check a proof
 * without reading the files again.
 * @public
 */
export interface LockState {
  /** The membership's id; null while the store has been given no founder, which means the account is not locked. */
  readonly group: string | null;
  /** The members by device id. */
  readonly members: Readonly<Record<string, LockMember>>;
}

/**
 * A file of the membership, offered to a store for its copy.
 * @public
 */
export interface LockFile {
  /** The file's path in the account folder: `members/founder.json`, `members/device-…` or `members/removed-…`. */
  readonly name: string;
  /** The file's text, unchanged. */
  readonly text: string;
}

/**
 * The most files one {@link lockOffer} takes.
 * @public
 */
export const LOCK_OFFER_FILES = 256;
/**
 * The longest text, in UTF-8 bytes, of a file a copy keeps. A record is a few hundred bytes.
 * @public
 */
export const LOCK_FILE_BYTES = 4096;
/**
 * The most files a copy holds. A membership has two or three files per member.
 * @public
 */
export const LOCK_SHELF_FILES = 8192;
/**
 * The furthest ahead, in ms, a store takes a join pass as signed. Passes signed up to this far ahead are taken, but
 * none serves longer than {@link LOCK_JOIN_SERVES_MS}.
 * @public
 */
export const LOCK_JOIN_MS = 7 * 86_400_000;
/**
 * How long, in ms, a join pass lets a newly paired device in, from when the store takes it, before it must be a member.
 * @public
 */
export const LOCK_JOIN_SERVES_MS = 86_400_000;

const COPIED = /^members\/(founder|device-[a-z0-9_-]{1,64}\.[a-z0-9_-]{1,64}|removed-[a-z0-9_-]{1,64}-[1-9]\d{0,14})\.json$/;
const reader = (shelf: LockShelf) => ({
  list: () => shelf.list(),
  read: async (name: string) => {
    const text = await shelf.read(name);
    return text === null ? null : { bytes: utf8(text), rev: '' };
  },
  load: () => shelf.load(),
  save: (text: string) => shelf.save(text),
  now: () => shelf.now(),
});
const stateOf = (c: Awaited<ReturnType<typeof checkedFiles>>): LockState => ({ group: c.group, members: Object.fromEntries(c.members) });

/**
 * The membership as the store's copy has it now.
 * @public
 */
export async function lockState(shelf: LockShelf): Promise<LockState> {
  return stateOf(await checkedFiles(reader(shelf)));
}

const filesOf = (files: unknown): OfferedFile[] =>
  (Array.isArray(files) ? (files as (Partial<LockFile> | null)[]) : []).filter((f): f is LockFile => typeof f?.name === 'string' && typeof f.text === 'string' && COPIED.test(f.name) && utf8(f.text).length <= LOCK_FILE_BYTES).map((f) => ({ name: f.name, text: f.text }));

/** Takes what checks of `files` into the shelf, an empty one included: the first founder it is shown becomes its founder. */
async function take(shelf: LockShelf, files: unknown): Promise<{ readonly kept: string[]; readonly state: LockState }> {
  if (Array.isArray(files) && files.length > LOCK_OFFER_FILES) throw new RangeError(`an offer holds at most ${LOCK_OFFER_FILES} files`);
  const offered = filesOf(files);
  const first = await checkedFiles(reader(shelf), offered);
  const names = (await shelf.list()).map((e) => e.name);
  const kept: string[] = [];
  let room = LOCK_SHELF_FILES - names.length;
  for (const [at, file] of offered.entries()) {
    if (!first.offered[at]) continue;
    const replaces = names.includes(file.name);
    if (!replaces && room <= 0) continue;
    if (!replaces) room--;
    await shelf.put(file.name, file.text);
    kept.push(file.name);
  }
  // Read again from the copy alone: what the store serves by is only ever what it holds.
  const after = await checkedFiles(reader(shelf));
  for (const { name } of await shelf.list()) if (!after.folder.has(name)) await shelf.drop(name);
  return { kept, state: stateOf(after) };
}

/**
 * Takes membership files into the copy of a store that is locked. A file is kept only when it checks against the
 * store's founder: a record signed by a member of a higher role, a removal signed by a member it may come from, or
 * the founder's own record. Anyone may offer, since nothing that does not check is kept and nothing kept is replaced
 * by an earlier version. Files of the copy that have stopped checking are dropped. Resolves the names kept from this
 * offer and the membership afterwards. A shelf that is not locked keeps nothing and resolves a membership with no
 * group: only {@link lockOn} gives a shelf its founder. Anything that is not a list of files counts as an empty offer.
 * @public
 */
export async function lockOffer(shelf: LockShelf, files: readonly LockFile[]): Promise<{ readonly kept: string[]; readonly state: LockState }> {
  const now = await lockState(shelf);
  return now.group === null ? { kept: [], state: now } : take(shelf, files);
}

const memoryShelf = (now: () => number) => {
  const files = new Map<string, string>();
  let kept: string | undefined;
  const shelf: LockShelf = {
    list: async () => [...files.keys()].map((name) => ({ name })),
    read: async (name) => files.get(name) ?? null,
    put: async (name, text) => void files.set(name, text),
    drop: async (name) => void files.delete(name),
    load: async () => kept,
    save: async (text) => {
      kept = text;
    },
    now,
  };
  return { shelf, files, kept: () => kept };
};

/**
 * Locks an account: takes the first offer into an empty `shelf`, when `proof` is the proof, for `token`, of the
 * founder that offer makes. Resolves the membership, `'locked'` when the shelf already holds one, and
 * `'not-founder'`, with nothing kept, for any other proof or an offer with no founder in it.
 * @public
 */
export async function lockOn(shelf: LockShelf, files: readonly LockFile[], proof: unknown, token: string): Promise<LockState | 'locked' | 'not-founder'> {
  return lockOnIf(shelf, files, async (state) => (await checkLockProof(state, proof, token, shelf.now()))?.role === 'founder');
}

/**
 * The membership an offer of `files` would give an empty shelf, read apart from any shelf.
 * @public
 */
export async function lockTrial(files: readonly LockFile[], now: number): Promise<LockState> {
  return (await take(memoryShelf(() => now).shelf, files)).state;
}

/**
 * Locks as {@link lockOn} does, but on whatever `allowed` says of the membership the offer would give the shelf, read
 * apart from the shelf: for a store that is handed a lock by another store that took the founder's word for it.
 * @public
 */
export async function lockOnIf(shelf: LockShelf, files: readonly LockFile[], allowed: (state: LockState) => Promise<boolean>): Promise<LockState | 'locked' | 'not-founder'> {
  if ((await lockState(shelf)).group !== null) return 'locked';
  // Read apart first: a shelf that has taken an anchor is locked, and only the founder may bring that about.
  const trial = memoryShelf(() => shelf.now());
  const { state } = await take(trial.shelf, files);
  if (state.group === null || !(await allowed(state))) return 'not-founder';
  for (const [name, text] of trial.files) await shelf.put(name, text);
  await shelf.save(trial.kept() ?? '');
  return state;
}

const tokenHash = async (token: string): Promise<string> => hex(await sha256(utf8(token)));
const proofBytes = (group: string, deviceId: string, tokenHashed: string) => fields('store lock', 1, group, deviceId, tokenHashed);

/**
 * A device's proof that the sign-in it sends this with is a member's: its signature over the membership's id, its
 * device id and the hash of the access token, so the proof is good for that token alone.
 * @public
 */
export interface LockProof {
  /** The member's device id. */
  readonly deviceId: string;
  /** The device signature, base64url. */
  readonly signature: string;
}

/**
 * Makes a {@link LockProof} for `token`. `sign` signs as the device, with the key its member record names.
 * @public
 */
export async function lockProof(sign: (data: Uint8Array) => Promise<Uint8Array>, group: string, deviceId: string, token: string): Promise<LockProof> {
  return { deviceId, signature: b64url(await sign(proofBytes(group, deviceId, await tokenHash(token)))) };
}

const current = (state: LockState, deviceId: unknown, now: number): LockMember | undefined => {
  const member = typeof deviceId === 'string' && Object.hasOwn(state.members, deviceId) ? state.members[deviceId] : undefined;
  return member && now <= member.validUntil ? member : undefined;
};
const signed = async (sig: string, signature: unknown, data: Uint8Array): Promise<boolean> => {
  if (typeof signature !== 'string') return false;
  try {
    return await verifyDeviceSignature(sig, fromB64url(signature), data);
  } catch {
    return false;
  }
};

/**
 * True while `deviceId` is a member whose time has not run out by `now`. A store asks this on every call of a
 * sign-in that has proved itself, so a removal or a lapse refuses the device at once.
 * @public
 */
export const lockAdmits = (state: LockState, deviceId: string, now: number): boolean => current(state, deviceId, now) !== undefined;

/**
 * Checks a {@link LockProof} sent with `token`. Resolves the member's device id and role, or null when the account
 * is not locked, the device is not a current member, or the signature is not its own over this token.
 * @public
 */
export async function checkLockProof(state: LockState, proof: unknown, token: string, now: number): Promise<{ readonly deviceId: string; readonly role: SyncRole } | null> {
  const p = (proof ?? {}) as Partial<LockProof>;
  const member = current(state, p.deviceId, now);
  if (state.group === null || !member || typeof p.deviceId !== 'string') return null;
  return (await signed(member.sig, p.signature, proofBytes(state.group, p.deviceId, await tokenHash(token)))) ? { deviceId: p.deviceId, role: member.role } : null;
}

const passBytes = (group: string, by: string, hash: string, until: number) => fields('store join', 1, group, by, hash, until);
const joiningBytes = (group: string, hash: string, sig: string, tokenHashed: string) => fields('store joining', 1, group, hash, sig, tokenHashed);

/**
 * A member's word that the device holding a secret may use the store until `until`, though it is no member yet: the
 * time a newly paired device needs to list itself and be admitted.
 * @public
 */
export interface LockJoinPass {
  /** The device id of the member that signed the pass. */
  readonly by: string;
  /** SHA-256 of the secret, in lowercase hex. */
  readonly hash: string;
  /** Epoch ms the pass ends as signed, at most seven days after the store takes it; it serves one day at most. */
  readonly until: number;
  /** The signer's device signature, base64url. */
  readonly signature: string;
}

/**
 * The secret a pairing gives both devices for the store, and its hash. `joinedKey` is the key the pairing grant
 * carries for the new device alone.
 * @public
 */
export async function lockJoinSecret(joinedKey: Uint8Array): Promise<{ readonly secret: string; readonly hash: string }> {
  const secret = await hkdf(joinedKey, 'keepwell store join v1');
  return { secret: b64url(secret), hash: hex(await sha256(secret)) };
}

/**
 * Makes a {@link LockJoinPass}, signed as the device `by`.
 * @public
 */
export async function lockJoinPass(sign: (data: Uint8Array) => Promise<Uint8Array>, group: string, by: string, hash: string, until: number): Promise<LockJoinPass> {
  return { by, hash, until, signature: b64url(await sign(passBytes(group, by, hash, until))) };
}

/**
 * Checks a {@link LockJoinPass}: its signer is a current member of the role `sub-admin` or above, the role that may
 * let a device in, and it ends within seven days. Resolves the pass's hash and the end it serves to, which is
 * {@link LOCK_JOIN_SERVES_MS} after `now` at the latest, or null.
 * @public
 */
export async function checkLockJoinPass(state: LockState, pass: unknown, now: number): Promise<{ readonly hash: string; readonly until: number; readonly by: string } | null> {
  const p = (pass ?? {}) as Partial<LockJoinPass>;
  const member = current(state, p.by, now);
  if (state.group === null || !member || rankOf(member.role) < rankOf('sub-admin') || typeof p.by !== 'string') return null;
  if (typeof p.hash !== 'string' || !/^[0-9a-f]{64}$/.test(p.hash) || typeof p.until !== 'number' || !Number.isSafeInteger(p.until) || p.until <= now || p.until > now + LOCK_JOIN_MS) return null;
  return (await signed(member.sig, p.signature, passBytes(state.group, p.by, p.hash, p.until))) ? { hash: p.hash, until: Math.min(p.until, now + LOCK_JOIN_SERVES_MS), by: p.by } : null;
}

/**
 * What a newly paired device sends in place of a {@link LockProof} until it is a member: the pass's secret, the
 * signing key it will be admitted under, and that key's signature over both and the access token.
 * @public
 */
export interface LockJoining {
  /** The secret from {@link lockJoinSecret}, base64url. */
  readonly secret: string;
  /** The device's public signing key. */
  readonly sig: string;
  /** Its device signature, base64url. */
  readonly signature: string;
}

/**
 * Makes a {@link LockJoining} for `token`.
 * @public
 */
export async function lockJoining(sign: (data: Uint8Array) => Promise<Uint8Array>, group: string, secret: string, sig: string, token: string): Promise<LockJoining> {
  const hash = hex(await sha256(fromB64url(secret)));
  return { secret, sig, signature: b64url(await sign(joiningBytes(group, hash, sig, await tokenHash(token)))) };
}

/**
 * Checks a {@link LockJoining} sent with `token`. Resolves the hash of its secret, which names the pass, and the
 * signing key; the store lets it in while it holds a pass of that hash that has not ended and that no other signing
 * key has used. Null for anything malformed or not signed by the key it names.
 * @public
 */
export async function checkLockJoining(state: LockState, joining: unknown, token: string): Promise<{ readonly hash: string; readonly sig: string } | null> {
  const j = (joining ?? {}) as Partial<LockJoining>;
  if (state.group === null || typeof j.secret !== 'string' || typeof j.sig !== 'string') return null;
  let hash: string;
  try {
    hash = hex(await sha256(fromB64url(j.secret)));
  } catch {
    return null;
  }
  return (await signed(j.sig, j.signature, joiningBytes(state.group, hash, j.sig, await tokenHash(token)))) ? { hash, sig: j.sig } : null;
}

const releaseBytes = (group: string, deviceId: string, tokenHashed: string) => fields('store unlock', 1, group, deviceId, tokenHashed);

/**
 * The founder's word that the store is to stop refusing anyone: its device id and signature, from {@link lockRelease}.
 * @public
 */
export type LockRelease = LockProof;

/**
 * Makes a {@link LockRelease} for `token`, signed as the founder's device.
 * @public
 */
export async function lockRelease(sign: (data: Uint8Array) => Promise<Uint8Array>, group: string, deviceId: string, token: string): Promise<LockRelease> {
  return { deviceId, signature: b64url(await sign(releaseBytes(group, deviceId, await tokenHash(token)))) };
}

/**
 * True when `release` is the current founder's signature over this token, so it cannot be sent again by another
 * sign-in. The store then forgets its copy and everything kept with it.
 * @public
 */
export async function checkLockRelease(state: LockState, release: unknown, token: string, now: number): Promise<boolean> {
  const r = (release ?? {}) as Partial<LockRelease>;
  const member = current(state, r.deviceId, now);
  if (state.group === null || !member || member.role !== 'founder' || typeof r.deviceId !== 'string') return false;
  return signed(member.sig, r.signature, releaseBytes(state.group, r.deviceId, await tokenHash(token)));
}

const changeBytes = (group: string, by: string, n: number, on: boolean) => fields('store lock change', 1, group, by, n, on ? 1 : 0);

/**
 * The founder's signed word that a store is to be locked or unlocked, counted so that stores that pass the lock to
 * each other apply each change once and in order, and a recorded one can never apply again.
 * @public
 */
export interface LockChange {
  /** The founder's device id. */
  readonly by: string;
  /** The count of changes, from 1, each above the last the store applied. */
  readonly n: number;
  /** True to lock, false to unlock. */
  readonly on: boolean;
  /** The founder's device signature, base64url. */
  readonly signature: string;
}

/**
 * Makes a {@link LockChange}, signed as the founder's device `by`.
 * @public
 */
export async function lockChange(sign: (data: Uint8Array) => Promise<Uint8Array>, group: string, by: string, n: number, on: boolean): Promise<LockChange> {
  return { by, n, on, signature: b64url(await sign(changeBytes(group, by, n, on))) };
}

/**
 * Checks a {@link LockChange} against the membership `state`: signed by its current founder, counted above `after`.
 * Resolves the change as read, or null.
 * @public
 */
export async function checkLockChange(state: LockState, change: unknown, after: number, now: number): Promise<LockChange | null> {
  const c = (change ?? {}) as Partial<LockChange>;
  const member = current(state, c.by, now);
  if (state.group === null || !member || member.role !== 'founder' || typeof c.by !== 'string' || typeof c.on !== 'boolean') return null;
  if (typeof c.n !== 'number' || !Number.isSafeInteger(c.n) || c.n <= after) return null;
  return (await signed(member.sig, c.signature, changeBytes(state.group, c.by, c.n, c.on))) ? { by: c.by, n: c.n, on: c.on, signature: c.signature as string } : null;
}
