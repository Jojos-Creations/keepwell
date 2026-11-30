/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Pooled storage: one sealed account spread over several drives, each with a space limit, kept to a number of copies. */
import { b64url, sha256 } from './bytes.js';
import { checkFolder } from './folder.js';
import { SETTINGS_FILE, openSettings, sealSettings } from './poolSeal.js';
import type { SyncPoolSettings } from './poolSettings.js';
import { SyncError, type SyncProvider, type SyncRemoteEntry, type SyncRemoteFile, type SyncTokens } from './types.js';

/**
 * One drive in a pool: a signed-in storage and how much of it the pool may use.
 * @public
 */
export interface SyncPoolDrive {
  /** The drive's provider. The pool uses its account folder (`provider.account` where it has one). */
  readonly provider: SyncProvider;
  /** A current access token for the drive, such as `() => driveSync.accessToken()` from the drive's own sign-in. */
  readonly token: () => Promise<string>;
  /** Names the drive in revisions and in {@link SyncPoolStatus}; default `provider.id`. Lowercase letters, digits and dashes, unique in the pool. */
  readonly id?: string;
  /**
   * The most bytes the pool may keep on this drive. A drive above it takes no new files and gives files up when the pool
   * is balanced. An edit to a file already here stays here even when it grows past the limit, until that balance.
   */
  readonly limitBytes: number;
  /** False keeps what the drive holds but places no new files or copies on it. Default true. */
  readonly balancing?: boolean;
  /** True while the drive is being taken out of the pool: it takes nothing new and {@link SyncPool.balance} moves everything off it. */
  readonly removing?: boolean;
  /** The largest single file the drive takes, such as the Tiamat Drive's 25 MB; larger files go to other drives. */
  readonly maxFileBytes?: number;
}

/**
 * Copies by file size: `smallCopies` of each file under `largeFromBytes`, `largeCopies` of each file of that size or more,
 * as when big files are kept fewer times to save room. A file whose size the pool does not know gets the larger count.
 * The size is the file as stored, sealed, which is slightly more than the app's own bytes.
 * @public
 */
export interface SyncPoolCopies {
  /** Copies of a file under `largeFromBytes`. */
  readonly smallCopies: number;
  /** Copies of a file of `largeFromBytes` or more. */
  readonly largeCopies: number;
  /** The size, in bytes, from which a file counts as large. */
  readonly largeFromBytes: number;
}

/**
 * What {@link pool} takes.
 * @public
 */
export interface SyncPoolOptions {
  /** The drives, the home drive first. The home drive holds small files and is tried first for every read. */
  readonly drives: readonly SyncPoolDrive[];
  /**
   * How many copies of each file the pool keeps, each on a different drive: one number for every file, or a
   * {@link SyncPoolCopies} rule by file size. Every count is 1 up to the number of drives. Default 1.
   */
  readonly copies?: number | SyncPoolCopies;
  /** The app's own folder, with the same rules as a drive provider's `folder`. */
  readonly folder?: string;
  /** Files up to this size go to the home drive first, where it has room. Default 256 KiB. */
  readonly smallFileBytes?: number;
  /** How many copies a file marked with {@link SyncPool.important} keeps, at most the number of drives. Default 3. */
  readonly importantCopies?: number;
  /** Epoch ms now; for tests. */
  readonly now?: () => number;
}

/**
 * One drive as the pool last saw it.
 * @public
 */
export interface SyncPoolDriveStatus {
  /** The drive's id in the pool. */
  readonly id: string;
  /**
   * Which service the drive is, as its provider names itself, for its label: `google-drive`, `dropbox`, `onedrive`,
   * `tiamat`, `home`, or `sharepoint:` and a library id for a OneDrive library. Treat an id not listed as an unknown service.
   */
  readonly provider: string;
  /** False when the drive's last listing failed: its files stay listed as they were and nothing new goes to it. */
  readonly online: boolean;
  /** Bytes of pool files on the drive, as far as the drive reports sizes. */
  readonly usedBytes: number;
  /** The limit the pool was given for this drive. */
  readonly limitBytes: number;
  /** The drive's own free space, where it reports it ({@link SyncProvider.space}). */
  readonly freeBytes: number | undefined;
  /** How many more bytes the pool may place here: the limit less what is used, and never more than the drive has free. */
  readonly roomBytes: number;
  /** How many of the account's files the drive holds. */
  readonly files: number;
  /** True while the drive is being taken out of the pool. */
  readonly removing: boolean;
  /**
   * For a drive being removed or over its limit: the bytes on it that the other drives lack room for, so a removal
   * waits until there is room. 0 when everything fits elsewhere.
   */
  readonly shortBytes: number;
  /** The last failure reading or writing this drive, if the last attempt failed. */
  readonly error: unknown;
}

/**
 * The whole pool as last seen: no network call.
 * @public
 */
export interface SyncPoolStatus {
  /** Each drive, in the order the pool was given them. */
  readonly drives: readonly SyncPoolDriveStatus[];
  /** The most copies the pool keeps of any file: the copies asked for, or the larger count of a rule. */
  readonly copies: number;
  /** The rule by file size, when the pool was given one rather than a single number. */
  readonly copiesBySize?: SyncPoolCopies;
  /**
   * How big the pool is set to be: the limits of every drive not being removed, offline and not-balancing ones included,
   * divided by `copies`. It is the limits as set, not the space the services report, so it may be more than the pool
   * can reach, and below `usedBytes` while a drive is over its limit. Use `roomBytes` for what the pool can still take.
   */
  readonly capacityBytes: number;
  /** Bytes of the account's files, each counted once. */
  readonly usedBytes: number;
  /** About how much more the pool can take: the room left on every drive that takes new files, divided by `copies`. */
  readonly roomBytes: number;
  /** Files with fewer copies than asked for, counting copies on drives that are offline. */
  readonly underCopied: number;
  /** True when no drive has room for even a small new file: everything stays readable, and new writes fail with `quota`. */
  readonly full: boolean;
}

/**
 * What one {@link SyncPool.balance} did.
 * @public
 */
export interface SyncPoolBalanceResult {
  /** Files moved from one drive to another. */
  readonly moved: number;
  /** Copies added so a file has as many as asked for. */
  readonly copied: number;
  /** Copies removed beyond the number asked for. */
  readonly trimmed: number;
  /** Copies brought up to date with a newer copy of the same file. */
  readonly repaired: number;
  /** Files that still have fewer copies than asked for, for lack of drives with room. */
  readonly underCopied: number;
  /** Files still on a drive being removed or over its limit, for lack of room elsewhere. */
  readonly stranded: number;
}

/**
 * What {@link SyncPool.balance} takes.
 * @public
 */
export interface SyncPoolBalanceOptions {
  /** Names this device in the pool's lease, so only one device moves files at a time. */
  readonly device: string;
  /** Also even out how full the drives are, as a "Balance now" asks; without it files move only when they must. */
  readonly spread?: boolean;
  /** Called after each file is handled. */
  readonly onProgress?: (done: number, total: number) => void;
  /** Stops between files; a file being moved is finished or left in two copies, never none. */
  readonly signal?: AbortSignal;
}

/**
 * A {@link SyncProvider} that spreads one account over several drives, made by {@link pool}.
 * @public
 */
export interface SyncPool extends SyncProvider {
  /** The pool as last seen, with no network call. */
  status(): SyncPoolStatus;
  /**
   * Moves files so every drive is within its limit, a drive being removed is emptied, and every file has as many copies
   * as asked for; with `spread`, also evens out the drives. A move copies the file, reads the copy back and compares it,
   * and only then removes the old copy, so a move cut off halfway leaves two copies and the next balance finishes it.
   * Rejects with `conflict` while another device holds the lease.
   */
  balance(options: SyncPoolBalanceOptions): Promise<SyncPoolBalanceResult>;
  /**
   * Keeps `settings` on every drive this device reaches, sealed under the account key (`sync.accountKey()`), so a device
   * signed in to any one drive reads them with {@link readPoolSettings}. Resolves how many drives took them. Rejects
   * with `conflict` when a drive holds settings changed later than these, and with `unreadable` when it holds settings
   * sealed under another key; a drive refused that way keeps what it had. Drives earlier in the pool may have taken the
   * settings before one refused them, so after a rejection the drives can differ until a later save; the reader takes
   * the latest copy, so a device sees these settings as soon as it reaches a drive that took them.
   */
  saveSettings(accountKey: Uint8Array, settings: SyncPoolSettings): Promise<number>;
  /**
   * Tells the pool which files (by file id, 32 lowercase hex digits) are kept in `importantCopies` copies instead of
   * the copies its rule gives them. It replaces the earlier set, lives in memory only, and changes nothing by itself:
   * the next {@link SyncPool.balance} or {@link SyncPool.keep} adds or trims the copies. Until it has been called, a
   * balance trims no copy of a file under `files/`, since a pool that was never told would otherwise take every marked
   * file for an ordinary one; an app that marks nothing calls it once with an empty list. `status().underCopied` counts
   * against it at once. The Files list holds the mark; {@link box} gives the pool the set on every call.
   */
  important(fileIds: Iterable<string>): void;
  /**
   * Adds copies of one file on drives with room until it has the copies it wants, without balancing the rest of the
   * pool and without the balance lease, so it never removes a copy: extras are left for {@link SyncPool.balance}.
   * Resolves how many copies the file has and wants, counting only copies holding its latest edit, and null when no
   * drive lists it. Lists every drive first.
   */
  keep(fileId: string): Promise<{ readonly have: number; readonly wanted: number } | null>;
  /** The same as {@link SyncPool.keep} resolves, from what the pool last listed and with no network call. */
  copiesOf(fileId: string): { readonly have: number; readonly wanted: number } | null;
}

// The pool's own files, on the home drive, outside the account's namespace: no app folder is named `pool`.
const LEASE = 'pool/lease.json';
const POOL_FILE = /^pool\//;
const LEASE_MS = 2 * 60_000;
const SPACE_EVERY_MS = 5 * 60_000;
const DRIVE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
// What is clear before the account key is held: the key itself is kept on two drives where there are two.
const KEY_FILE = /^keys\//;
// A file's chunks, index and head, whose paths stay clear on a sealed store and carry the file's id.
const FILE_OF = /^files\/([0-9a-f]{32})\//;
const SEP = '|';

interface Held {
  rev: string;
  modifiedAt: number;
  size: number | undefined;
}

interface Drive {
  readonly id: string;
  readonly index: number;
  readonly conf: SyncPoolDrive;
  readonly raw: SyncProvider;
  files: Map<string, Held>;
  online: boolean;
  listed: boolean;
  free: number | undefined;
  spaceAt: number;
  error: unknown;
}

const sizeOf = (h: Held | undefined) => h?.size ?? 0;

function same(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

interface Lease {
  rev: string;
  id: string;
  device: string;
  at: number;
  renewing: Promise<void> | null;
  lost: unknown;
}

/** What every part of one pool shares. */
interface Pool {
  readonly drives: readonly Drive[];
  readonly home: Drive;
  readonly byId: ReadonlyMap<string, Drive>;
  readonly copies: SyncPoolCopies;
  /** The larger count of the rule, for a file of unknown size and for room shown as one figure. */
  readonly most: number;
  readonly smallFileBytes: number;
  readonly now: () => number;
  /** Sizes this device wrote or read, for drives whose listing gives none, such as the Tiamat Drive. */
  readonly knownSize: Map<string, number>;
  readonly lease: Lease;
  /** The ids of the files kept in `importantCopies` copies, as the app last told this pool. */
  important: ReadonlySet<string>;
  /** False until the app has said which files are important, since until then an empty set would read as none. */
  importantGiven: boolean;
  readonly importantCopies: number;
}

type Tally = { -readonly [K in keyof SyncPoolBalanceResult]: SyncPoolBalanceResult[K] };

const sec = (ms: number) => Math.floor(ms / 1000);
const atOf = (d: Drive, name: string) => d.files.get(name)?.modifiedAt ?? 0;
const changedError = (name: string) => new SyncError('conflict', `${name} was changed on another drive of the pool`);

/**
 * A time for a write that a copy it cannot replace must not outrank, or tie with in whole seconds, as some drives keep
 * only those.
 */
const past = (other: number, t: number) => (other >= t || sec(other) >= sec(t) ? (sec(other) + 1) * 1000 : t);

function driveOf(conf: SyncPoolDrive, index: number): Drive {
  const id = conf.id ?? conf.provider.id;
  if (!DRIVE_ID.test(id)) throw new TypeError(`drive id ${JSON.stringify(id)} must be lowercase letters, digits and dashes`);
  if (!(conf.limitBytes >= 0)) throw new TypeError(`drive ${id} needs a limit of 0 bytes or more`);
  return { id, index, conf, raw: conf.provider.account ?? conf.provider, files: new Map(), online: true, listed: false, free: undefined, spaceAt: -Infinity, error: undefined };
}

async function call<T>(d: Drive, task: (token: string) => Promise<T>): Promise<T> {
  try {
    const out = await task(await d.conf.token());
    d.error = undefined;
    return out;
  } catch (e) {
    d.error = e;
    throw e;
  }
}

function used(d: Drive): number {
  let n = 0;
  for (const h of d.files.values()) n += sizeOf(h);
  return n;
}

function room(d: Drive): number {
  const left = d.conf.limitBytes - used(d);
  return Math.max(0, d.free === undefined ? left : Math.min(left, d.free));
}

const takesNew = (d: Drive) => d.online && !d.conf.removing && d.conf.balancing !== false;
const holders = (p: Pool, name: string) => p.drives.filter((d) => d.files.has(name));

/** The copies holding the latest edit: one that missed an update, or sat on a drive that was offline, is not one. */
function current(p: Pool, name: string): Drive[] {
  const on = holders(p, name);
  const latest = Math.max(...on.map((d) => d.files.get(name)?.modifiedAt ?? 0));
  return on.filter((d) => (d.files.get(name)?.modifiedAt ?? 0) === latest);
}

/**
 * The copies a file wants by its size. Its copies can differ in size, as when one on a drive that was offline missed an
 * edit across the line, so each size known for it counts and the most copies any of them asks for wins: a copy is never
 * trimmed on the strength of a stale one.
 */
function wanted(p: Pool, name: string, size?: number): number {
  const { smallCopies, largeCopies, largeFromBytes } = p.copies;
  const listed = p.drives.map((d) => d.files.get(name)?.size).filter((n): n is number => n !== undefined);
  const own = p.knownSize.get(name);
  const sizes = size !== undefined ? [size] : listed.length ? listed : own === undefined ? [] : [own];
  const n = sizes.length === 0 ? p.most : Math.max(...sizes.map((b) => (b >= largeFromBytes ? largeCopies : smallCopies)));
  const marked = p.important.has(FILE_OF.exec(name)?.[1] ?? '');
  const base = marked ? Math.max(n, Math.min(p.importantCopies, p.drives.length)) : n;
  return KEY_FILE.test(name) ? Math.max(base, Math.min(2, p.drives.length)) : base;
}

/** The drives a new copy of `size` bytes may go to, best first: the home drive for a small file, then most room left. */
function candidates(p: Pool, size: number, exclude: ReadonlySet<Drive>): Drive[] {
  const fit = p.drives.filter((d) => takesNew(d) && !exclude.has(d) && room(d) >= size && (d.conf.maxFileBytes === undefined || size <= d.conf.maxFileBytes));
  fit.sort((a, b) => room(b) - room(a) || a.index - b.index);
  if (size <= p.smallFileBytes && fit.includes(p.home)) return [p.home, ...fit.filter((d) => d !== p.home)];
  return fit;
}

async function refreshSpace(p: Pool, d: Drive): Promise<void> {
  if (!d.raw.space || p.now() - d.spaceAt < SPACE_EVERY_MS) return;
  d.spaceAt = p.now();
  const space = await call(d, (t) => (d.raw.space as NonNullable<SyncProvider['space']>)(t)).catch(() => undefined);
  if (space) d.free = space.freeBytes;
}

async function listDrive(p: Pool, d: Drive): Promise<void> {
  try {
    const entries = await call(d, (t) => d.raw.list(t));
    const files = new Map<string, Held>();
    for (const e of entries) {
      if (POOL_FILE.test(e.name)) continue;
      files.set(e.name, { rev: e.rev, modifiedAt: e.modifiedAt, size: e.size ?? p.knownSize.get(e.name) });
    }
    d.files = files;
    d.online = true;
    d.listed = true;
    await refreshSpace(p, d);
  } catch (e) {
    d.online = false;
    throw e;
  }
}

/** The copy a file's revision is read from: the latest edit among reachable drives, the first in drive order on a tie. */
function primary(p: Pool, name: string): Drive | undefined {
  const all = holders(p, name);
  const pick = all.some((d) => d.online) ? all.filter((d) => d.online) : all;
  const at = (d: Drive) => d.files.get(name)?.modifiedAt ?? 0;
  return pick.reduce<Drive | undefined>((best, d) => (best === undefined || at(d) > at(best) ? d : best), undefined);
}

function entryOf(p: Pool, name: string): SyncRemoteEntry | null {
  const d = primary(p, name);
  const h = d?.files.get(name);
  if (!d || !h) return null;
  return { name, rev: `${d.id}${SEP}${h.rev}`, modifiedAt: h.modifiedAt, ...(h.size === undefined ? {} : { size: h.size }) };
}

function parseRev(p: Pool, rev: string): { drive: Drive; rev: string } {
  const at = rev.indexOf(SEP);
  const drive = at > 0 ? p.byId.get(rev.slice(0, at)) : undefined;
  if (!drive) throw new SyncError('conflict', 'that revision is from a drive no longer in the pool');
  return { drive, rev: rev.slice(at + 1) };
}

function note(p: Pool, d: Drive, name: string, rev: string, modifiedAt: number, size: number): void {
  // The drive's reported free space is read only now and then, so it is counted down as files land.
  if (d.free !== undefined) d.free = Math.max(0, d.free - (size - (d.files.get(name)?.size ?? 0)));
  d.files.set(name, { rev, modifiedAt, size });
  p.knownSize.set(name, size);
}

async function listAll(p: Pool): Promise<SyncRemoteEntry[]> {
  const results = await Promise.allSettled(p.drives.map((d) => listDrive(p, d)));
  // A drive this device has never listed holds files it cannot vouch for, so with none listed the pool is unreachable.
  if (results.every((r) => r.status === 'rejected')) throw (results[0] as PromiseRejectedResult).reason;
  const names = new Set<string>();
  for (const d of p.drives) for (const name of d.files.keys()) names.add(name);
  return [...names].map((n) => entryOf(p, n) as SyncRemoteEntry);
}

async function readFrom(p: Pool, d: Drive, name: string): Promise<SyncRemoteFile | null> {
  const f = await call(d, (t) => d.raw.read(t, name));
  if (f) note(p, d, name, f.rev, f.modifiedAt, f.bytes.length);
  else d.files.delete(name);
  return f;
}

async function read(p: Pool, name: string): Promise<SyncRemoteFile | null> {
  const known = holders(p, name);
  // A file this device has not listed yet, such as the account key before the first pull: ask every drive, home first.
  const first = primary(p, name);
  const order = known.length ? [...(first ? [first] : []), ...known.filter((d) => d !== first && d.online), ...known.filter((d) => d !== first && !d.online)] : p.drives;
  let failure: unknown;
  for (const d of order) {
    try {
      const f = await readFrom(p, d, name);
      if (f) return { ...f, rev: `${d.id}${SEP}${f.rev}` };
    } catch (e) {
      if (e instanceof SyncError && e.code === 'conflict') throw e;
      // A drive whose listing never showed the file does not hold it; one never listed might.
      if (known.includes(d) || !d.listed) failure ??= e;
    }
  }
  if (failure !== undefined) throw failure;
  return null;
}

/** Writes a copy to `d` over whatever copy it holds; resolves false when the drive refused it. */
async function putCopy(p: Pool, d: Drive, name: string, bytes: Uint8Array<ArrayBuffer>, modifiedAt: number): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const rev = await call(d, (t) => d.raw.write(t, name, bytes, d.files.get(name)?.rev ?? null, modifiedAt));
      note(p, d, name, rev, modifiedAt, bytes.length);
      return true;
    } catch (e) {
      if (!(e instanceof SyncError && e.code === 'conflict')) return false;
      // The copy changed under us: take its current revision and write once more.
      const there = await readFrom(p, d, name).catch(() => null);
      if (!there) d.files.delete(name);
    }
  }
  return false;
}

/**
 * Writes a copy over `d`'s if it still holds the copy this device knew. Resolves null once written, when the drive
 * refused it, or when the drive already holds these bytes; resolves the copy there when it changed to other bytes.
 */
async function replaceCopy(p: Pool, d: Drive, name: string, bytes: Uint8Array<ArrayBuffer>, at: number): Promise<SyncRemoteFile | null> {
  try {
    note(p, d, name, await call(d, (t) => d.raw.write(t, name, bytes, d.files.get(name)?.rev ?? null, at)), at, bytes.length);
    return null;
  } catch (e) {
    if (!(e instanceof SyncError && e.code === 'conflict')) return null;
    const there = await readFrom(p, d, name).catch(() => null);
    return there && !same(there.bytes, bytes) ? there : null;
  }
}

/** Adds copies of a file on new drives until it has `wanted` of them; resolves how many it added. */
async function addCopies(p: Pool, name: string, bytes: Uint8Array<ArrayBuffer>, modifiedAt: number): Promise<number> {
  let added = 0;
  const tried = new Set(holders(p, name));
  while (holders(p, name).length < wanted(p, name)) {
    const next = candidates(p, bytes.length, tried)[0];
    if (!next) break;
    tried.add(next);
    try {
      await call(next, (t) => next.raw.write(t, name, bytes, null, modifiedAt)).then((rev) => note(p, next, name, rev, modifiedAt, bytes.length));
      added++;
    } catch (e) {
      // A copy is already there under that name: take what the drive holds as one of the copies.
      if (e instanceof SyncError && e.code === 'conflict') await readFrom(p, next, name).catch(() => null);
    }
  }
  return added;
}

function write(p: Pool, name: string, bytes: Uint8Array<ArrayBuffer>, ifRev: string | null, modifiedAt: number): Promise<string> {
  return ifRev === null ? writeFirst(p, name, bytes, modifiedAt) : writeOver(p, name, bytes, ifRev, modifiedAt);
}

/** Refuses an update when a copy on another drive holds an edit later than the one the update replaces. */
async function refuseLaterEdits(p: Pool, name: string, drive: Drive, rev: string): Promise<void> {
  const named = drive.files.get(name);
  // The edit this write replaces; a copy elsewhere edited later than it is another device's edit, not a stale copy.
  const basis = named?.rev === rev ? named.modifiedAt : undefined;
  if (basis === undefined) return;
  for (const d of holders(p, name)) {
    if (d === drive || atOf(d, name) <= basis) continue;
    // A drive that keeps whole seconds may have cut the basis down, so within its second only the content can tell
    // the same edit from a later one; a copy that cannot be read then is left to the next balance.
    if (sec(atOf(d, name)) > sec(basis) || basis % 1000 !== 0) throw changedError(name);
    if (!d.online) continue;
    const [mine, theirs] = await Promise.all([readFrom(p, drive, name).catch(() => null), readFrom(p, d, name).catch(() => null)]);
    if (mine && theirs && !same(mine.bytes, theirs.bytes)) throw changedError(name);
  }
}

async function writeOver(p: Pool, name: string, bytes: Uint8Array<ArrayBuffer>, ifRev: string, modifiedAt: number): Promise<string> {
  const { drive, rev } = parseRev(p, ifRev);
  await refuseLaterEdits(p, name, drive, rev);
  // Copies this write replaces need no care over their times, so quick saves keep their own times and do not drift ahead.
  let at = modifiedAt;
  for (const d of holders(p, name)) if (d !== drive && !d.online) at = past(atOf(d, name), at);
  const written = await call(drive, (t) => drive.raw.write(t, name, bytes, rev, at));
  note(p, drive, name, written, at, bytes.length);
  const done = [drive];
  for (const other of holders(p, name)) {
    if (other === drive || !other.online) continue;
    const theirs = await replaceCopy(p, other, name, bytes, at);
    if (theirs) {
      // Another device's edit reached this copy since the write's basis: it stands everywhere this write reached, and
      // the writer gets the conflict, as it would from a single drive.
      // Put back only over this write's own copies: one edited later still, by a third device, is left as it is.
      const over = (Math.floor(Math.max(at, theirs.modifiedAt) / 1000) + 1) * 1000;
      for (const d of [...done, other]) await replaceCopy(p, d, name, new Uint8Array(theirs.bytes), over);
      throw changedError(name);
    }
    if (atOf(other, name) === at) done.push(other);
  }
  // The same for a copy the write found it could not reach, as on a drive gone offline just now.
  let moved = at;
  for (const d of holders(p, name)) if (!done.includes(d)) moved = past(atOf(d, name), moved);
  if (moved !== at) {
    at = moved;
    for (const d of done) await replaceCopy(p, d, name, bytes, at);
  }
  await addCopies(p, name, bytes, at);
  return (entryOf(p, name) as SyncRemoteEntry).rev;
}

async function writeFirst(p: Pool, name: string, bytes: Uint8Array<ArrayBuffer>, modifiedAt: number): Promise<string> {
  if (holders(p, name).length) throw new SyncError('conflict', `${name} already exists in the pool`);
  // The first copy decides whether the name is free; a drive that refuses it for any other reason is passed over.
  const tried = new Set<Drive>();
  let failure: unknown;
  for (;;) {
    const d = candidates(p, bytes.length, tried)[0];
    if (!d) break;
    tried.add(d);
    try {
      note(p, d, name, await call(d, (t) => d.raw.write(t, name, bytes, null, modifiedAt)), modifiedAt, bytes.length);
      await addCopies(p, name, bytes, modifiedAt);
      return (entryOf(p, name) as SyncRemoteEntry).rev;
    } catch (e) {
      if (e instanceof SyncError && e.code === 'conflict') {
        await readFrom(p, d, name).catch(() => null);
        throw e;
      }
      failure = e;
    }
  }
  if (failure !== undefined && !(failure instanceof SyncError && failure.code === 'quota')) throw failure;
  throw new SyncError('quota', `no drive in the pool has room for ${bytes.length} more bytes`);
}

async function remove(p: Pool, name: string): Promise<void> {
  // A copy on a drive that cannot be reached stays until it is back; the account's delete log already says it is gone.
  const on = holders(p, name).filter((d) => d.online);
  let failure: unknown;
  for (const d of on.length ? on : p.drives.filter((x) => x.online)) {
    try {
      await call(d, (t) => d.raw.remove(t, name));
      d.files.delete(name);
    } catch (e) {
      failure ??= e;
    }
  }
  if (failure !== undefined) throw failure;
}

async function writeNew(p: Pool, files: readonly { readonly name: string; readonly bytes: Uint8Array<ArrayBuffer>; readonly modifiedAt: number }[]): Promise<void> {
  const fresh = files.filter((f) => !holders(p, f.name).length);
  if (!fresh.length) return;
  // One batch stays together on the same drives, so a stream's chunks are read from one place.
  const total = fresh.reduce((n, f) => n + f.bytes.length, 0);
  const largest = Math.max(...fresh.map((f) => f.bytes.length));
  const want = Math.max(...fresh.map((f) => wanted(p, f.name, f.bytes.length)));
  const fits = (d: Drive) => room(d) >= total && (d.conf.maxFileBytes === undefined || largest <= d.conf.maxFileBytes);
  const targets: Drive[] = [];
  const tried = new Set<Drive>();
  let failure: unknown;
  while (targets.length < want) {
    const d = candidates(p, largest, tried).find(fits);
    if (!d) break;
    tried.add(d);
    try {
      if (d.raw.writeNew) await call(d, (t) => (d.raw.writeNew as NonNullable<SyncProvider['writeNew']>)(t, fresh));
      else
        for (const f of fresh)
          await call(d, (t) => d.raw.write(t, f.name, f.bytes, null, f.modifiedAt)).then(
            (rev) => note(p, d, f.name, rev, f.modifiedAt, f.bytes.length),
            (e) => {
              if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
            },
          );
      // A batch write returns no revisions: the next listing fills them in.
      for (const f of fresh) if (!d.files.has(f.name)) note(p, d, f.name, '', f.modifiedAt, f.bytes.length);
      targets.push(d);
    } catch (e) {
      failure = e;
    }
  }
  if (targets.length) return;
  if (failure !== undefined && !(failure instanceof SyncError && failure.code === 'quota')) throw failure;
  throw new SyncError('quota', `no drive in the pool has room for ${total} more bytes`);
}

function shortBytes(p: Pool, d: Drive): number {
  const leaving = d.conf.removing || used(d) > d.conf.limitBytes;
  if (!leaving) return 0;
  let need = d.conf.removing ? 0 : used(d) - d.conf.limitBytes;
  if (d.conf.removing) for (const [name, h] of d.files) if (holders(p, name).filter((x) => x !== d).length < wanted(p, name)) need += sizeOf(h);
  const elsewhere = p.drives.filter((x) => x !== d && takesNew(x)).reduce((n, x) => n + room(x), 0);
  return Math.max(0, need - elsewhere);
}

function status(p: Pool): SyncPoolStatus {
  const names = new Set<string>();
  let usedBytes = 0;
  let underCopied = 0;
  for (const d of p.drives)
    for (const [name, h] of d.files) {
      if (names.has(name)) continue;
      names.add(name);
      usedBytes += sizeOf(h);
      if (current(p, name).length < wanted(p, name)) underCopied++;
    }
  const open = p.drives.filter(takesNew);
  const roomBytes = Math.floor(open.reduce((n, d) => n + room(d), 0) / p.most);
  return {
    drives: p.drives.map((d) => ({ id: d.id, provider: d.conf.provider.id, online: d.online, usedBytes: used(d), limitBytes: d.conf.limitBytes, freeBytes: d.free, roomBytes: room(d), files: d.files.size, removing: d.conf.removing === true, shortBytes: shortBytes(p, d), error: d.error })),
    copies: p.most,
    ...(p.copies.smallCopies === p.copies.largeCopies ? {} : { copiesBySize: p.copies }),
    capacityBytes: Math.floor(p.drives.filter((d) => !d.conf.removing).reduce((n, d) => n + d.conf.limitBytes, 0) / p.most),
    usedBytes,
    roomBytes,
    underCopied,
    full: candidates(p, 1, new Set()).length === 0,
  };
}

/** What a lease file says, or null when it cannot be read, which counts as no lease so balancing is never stuck. */
function leaseOf(bytes: Uint8Array): { device?: string; until?: number; id?: string } | null {
  try {
    const held = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return held && typeof held === 'object' ? (held as { device?: string; until?: number; id?: string }) : null;
  } catch {
    return null;
  }
}

async function takeLease(p: Pool, device: string): Promise<void> {
  const { home, lease } = p;
  if (!home.online) throw new SyncError('http', `the home drive ${home.id} cannot be reached`);
  const f = await call(home, (t) => home.raw.read(t, LEASE));
  const held = f && leaseOf(f.bytes);
  // The home drive's lease sits outside the sealed account, so it names the device by a hash, not by its name.
  const tag = b64url(await sha256(new TextEncoder().encode(`keepwell pool lease\n${device}`))).slice(0, 22);
  if (held && held.device !== tag && typeof held.until === 'number' && held.until > p.now()) throw new SyncError('conflict', 'another device is balancing the pool');
  lease.id = crypto.randomUUID();
  lease.device = tag;
  lease.lost = undefined;
  await writeLease(p, f?.rev ?? null);
}

/** Rewrites the lease once half of it has run; one rewrite at a time, and a failed one ends the balance. */
function renewLease(p: Pool): Promise<void> {
  const { lease } = p;
  if (lease.lost !== undefined) return Promise.reject(lease.lost);
  if (p.now() - lease.at < LEASE_MS / 2) return Promise.resolve();
  lease.renewing ??= writeLease(p, lease.rev).catch((e: unknown) => {
    lease.lost = e;
    throw e;
  }).finally(() => {
    lease.renewing = null;
  });
  return lease.renewing;
}

async function writeLease(p: Pool, ifRev: string | null): Promise<void> {
  const { home, lease } = p;
  const body = new TextEncoder().encode(JSON.stringify({ device: lease.device, until: p.now() + LEASE_MS, id: lease.id }));
  lease.rev = await call(home, (t) => home.raw.write(t, LEASE, body, ifRev, p.now()));
  lease.at = p.now();
}

async function giveLease(p: Pool): Promise<void> {
  const { home, lease } = p;
  // Only a lease this run wrote: one that ran out may already be another device's. Matched by content, not revision,
  // since a drive may report a revision differently on a read than on the write.
  const f = await call(home, (t) => home.raw.read(t, LEASE)).catch(() => null);
  if (f && lease.id && leaseOf(f.bytes)?.id === lease.id) await call(home, (t) => home.raw.remove(t, LEASE)).catch(() => undefined);
  lease.id = '';
}

/** Copies a file to `to`, reads the copy back, and only when it matches removes it from `from`. */
async function move(p: Pool, name: string, from: Drive, to: Drive): Promise<boolean> {
  const f = await readFrom(p, from, name);
  if (!f) return false;
  try {
    const rev = await call(to, (t) => to.raw.write(t, name, new Uint8Array(f.bytes), to.files.get(name)?.rev ?? null, f.modifiedAt));
    note(p, to, name, rev, f.modifiedAt, f.bytes.length);
  } catch {
    return false;
  }
  const back = await readFrom(p, to, name).catch(() => null);
  if (!back || !same(back.bytes, f.bytes)) return false;
  // An edit that reached the old copy while this one was made keeps both; the next balance copies the later one over.
  // Drives have no conditional delete, so this narrows the window rather than closing it.
  const again = await readFrom(p, from, name).catch(() => null);
  if (!again || again.rev !== f.rev) return false;
  // A transfer can outlast the lease, or the device can sleep through it: never delete under a lease since lost.
  await renewLease(p);
  await call(from, (t) => from.raw.remove(t, name));
  from.files.delete(name);
  return true;
}

/**
 * Removes `d`'s copy only when enough other copies can be read right now and each is the same or a later edit, so a
 * copy on a drive that is offline, or one that fell behind, never stands in for the one removed.
 */
async function dropCopy(p: Pool, name: string, d: Drive): Promise<boolean> {
  const mine = await readFrom(p, d, name).catch(() => null);
  if (!mine) return false;
  let good = 0;
  for (const other of holders(p, name)) {
    if (other === d || !other.online) continue;
    const f = await readFrom(p, other, name).catch(() => null);
    if (f && (same(f.bytes, mine.bytes) || f.modifiedAt > mine.modifiedAt)) good++;
  }
  if (good < wanted(p, name)) return false;
  await renewLease(p);
  await call(d, (t) => d.raw.remove(t, name));
  d.files.delete(name);
  return true;
}

/** Copies that fell behind, as when a device stopped between writing one copy and the next. */
async function repairStale(p: Pool, names: readonly string[], out: Tally): Promise<void> {
  for (const name of names) {
    const on = holders(p, name).filter((d) => d.online);
    if (on.length < 2) continue;
    const newest = on.reduce((a, b) => ((b.files.get(name)?.modifiedAt ?? 0) > (a.files.get(name)?.modifiedAt ?? 0) ? b : a));
    const at = newest.files.get(name)?.modifiedAt ?? 0;
    const stale = on.filter((d) => (d.files.get(name)?.modifiedAt ?? 0) < at);
    if (!stale.length) continue;
    const f = await readFrom(p, newest, name).catch(() => null);
    if (!f) continue;
    for (const d of stale) if (await putCopy(p, d, name, new Uint8Array(f.bytes), f.modifiedAt)) out.repaired++;
  }
}

/** Drives being removed or over their limit give files up, largest first so the fewest move. */
async function drainDrives(p: Pool, step: () => Promise<void>, out: Tally): Promise<void> {
  for (const from of p.drives) {
    if (!from.online || !(from.conf.removing || used(from) > from.conf.limitBytes)) continue;
    const files = [...from.files].sort((a, b) => sizeOf(b[1]) - sizeOf(a[1]));
    for (const [name, h] of files) {
      if (!from.conf.removing && used(from) <= from.conf.limitBytes) break;
      await step();
      const others = holders(p, name).filter((d) => d !== from);
      if (others.filter((d) => d.online).length >= wanted(p, name) && (await dropCopy(p, name, from))) {
        out.trimmed++;
        continue;
      }
      const to = candidates(p, sizeOf(h), new Set([from, ...others]))[0];
      if (to && (await move(p, name, from, to))) out.moved++;
      else out.stranded++;
    }
  }
}

/** Brings every file to the number of copies asked for, adding or trimming copies. */
async function fixCopies(p: Pool, names: readonly string[], step: () => Promise<void>, out: Tally, addOnly = false): Promise<void> {
  for (const name of names) {
    const on = holders(p, name);
    if (!on.length) continue;
    if (on.length < wanted(p, name)) {
      await step();
      const source = on.find((d) => d.online);
      const f = source ? await readFrom(p, source, name).catch(() => null) : null;
      if (f) out.copied += await addCopies(p, name, new Uint8Array(f.bytes), f.modifiedAt);
    } else if (!addOnly && on.length > wanted(p, name) && (p.importantGiven || !FILE_OF.test(name))) {
      // Extra copies, as after the number of copies was lowered: the oldest edit goes first, then the fullest drive.
      const at = (d: Drive) => d.files.get(name)?.modifiedAt ?? 0;
      const extra = on.filter((d) => d.online).sort((a, b) => at(a) - at(b) || room(a) - room(b) || b.index - a.index);
      let surplus = on.length - wanted(p, name);
      for (const d of extra) {
        if (surplus <= 0) break;
        await step();
        if (await dropCopy(p, name, d)) {
          out.trimmed++;
          surplus--;
        }
      }
    }
    // Counted for every file, so a copy whose repair failed above is short here as it is in status().
    if (holders(p, name).length && current(p, name).length < wanted(p, name)) out.underCopied++;
  }
}

/** Evens out how full the drives that take new files are, one move at a time from the fullest to the emptiest. */
async function spreadDrives(p: Pool, names: readonly string[], step: () => Promise<void>, out: Tally): Promise<void> {
  const fill = (d: Drive) => (d.conf.limitBytes > 0 ? used(d) / d.conf.limitBytes : Number.POSITIVE_INFINITY);
  for (let guard = 0; guard < names.length; guard++) {
    const open = p.drives.filter(takesNew).sort((a, b) => fill(b) - fill(a));
    const from = open[0];
    const to = open[open.length - 1];
    if (!from || !to || from === to) break;
    const gap = fill(from) - fill(to);
    // The largest file whose move narrows the gap and does not push the emptier drive past the fuller one.
    const pick = [...from.files]
      .filter(([name, h]) => !to.files.has(name) && sizeOf(h) > 0 && sizeOf(h) <= room(to) && (to.conf.maxFileBytes === undefined || sizeOf(h) <= to.conf.maxFileBytes))
      .filter(([, h]) => (used(from) - sizeOf(h)) / from.conf.limitBytes >= (used(to) + sizeOf(h)) / to.conf.limitBytes - gap / 2)
      .sort((a, b) => sizeOf(b[1]) - sizeOf(a[1]))[0];
    if (!pick) break;
    await step();
    if (await move(p, pick[0], from, to)) out.moved++;
    else break;
  }
}

async function balance(p: Pool, { device, spread = false, onProgress, signal }: SyncPoolBalanceOptions): Promise<SyncPoolBalanceResult> {
  await listAll(p);
  await takeLease(p, device);
  // Kept fresh while one long transfer runs; a renewal that fails ends the balance at its next step.
  const keep = setInterval(() => void renewLease(p).catch(() => undefined), LEASE_MS / 4);
  const out: Tally = { moved: 0, copied: 0, trimmed: 0, repaired: 0, underCopied: 0, stranded: 0 };
  try {
    const names = [...new Set(p.drives.flatMap((d) => [...d.files.keys()]))];
    let done = 0;
    const step = async () => {
      signal?.throwIfAborted();
      await renewLease(p);
      onProgress?.(++done, names.length);
    };
    await repairStale(p, names, out);
    await drainDrives(p, step, out);
    await fixCopies(p, names, step, out);
    if (spread) await spreadDrives(p, names, step, out);
  } finally {
    clearInterval(keep);
    await p.lease.renewing?.catch(() => undefined);
    await giveLease(p);
  }
  return out;
}

async function saveSettings(p: Pool, accountKey: Uint8Array, settings: SyncPoolSettings): Promise<number> {
  const body = await sealSettings(accountKey, settings);
  let saved = 0;
  let failure: unknown;
  for (const d of p.drives) {
    try {
      const there = await call(d, (t) => d.raw.read(t, SETTINGS_FILE));
      if (there && (await openSettings(accountKey, there.bytes)).updatedAt > settings.updatedAt) throw new SyncError('conflict', `${d.id} holds pool settings changed later`);
      await call(d, (t) => d.raw.write(t, SETTINGS_FILE, body, there?.rev ?? null, settings.updatedAt));
      saved++;
    } catch (e) {
      if (e instanceof SyncError && (e.code === 'conflict' || e.code === 'unreadable' || e.code === 'update-needed')) throw e;
      failure ??= e;
    }
  }
  if (!saved && failure !== undefined) throw failure;
  return saved;
}

const FILE_ID = /^[0-9a-f]{32}$/;
function checkImportant(n: number | undefined, drives: number): number {
  if (n === undefined) return 3;
  if (!Number.isInteger(n) || n < 1) throw new TypeError(`importantCopies must be a whole number of at least 1, not ${n}`);
  return n > drives ? drives : n;
}

function namesOf(p: Pool, fileId: string): string[] {
  const prefix = `files/${fileId}/`;
  return [...new Set(p.drives.flatMap((d) => [...d.files.keys()]))].filter((n) => n.startsWith(prefix));
}

function copiesOf(p: Pool, fileId: string): { have: number; wanted: number } | null {
  if (!FILE_ID.test(fileId)) return null;
  const names = namesOf(p, fileId);
  if (!names.length) return null;
  return { have: Math.min(...names.map((n) => current(p, n).length)), wanted: Math.max(...names.map((n) => wanted(p, n))) };
}

async function keep(p: Pool, fileId: string): Promise<{ have: number; wanted: number } | null> {
  if (!FILE_ID.test(fileId)) throw new TypeError('a file id is 32 lowercase hex digits');
  await listAll(p);
  const tally: Tally = { moved: 0, copied: 0, trimmed: 0, repaired: 0, underCopied: 0, stranded: 0 };
  await fixCopies(p, namesOf(p, fileId), async () => undefined, tally, true);
  return copiesOf(p, fileId);
}

function copiesRule(copies: number | SyncPoolCopies, drives: number): SyncPoolCopies {
  const count = (n: unknown) => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= drives;
  if (typeof copies === 'number') {
    if (!count(copies)) throw new TypeError(`copies must be a whole number from 1 to ${drives}`);
    return { smallCopies: copies, largeCopies: copies, largeFromBytes: 0 };
  }
  const { smallCopies, largeCopies, largeFromBytes } = copies ?? ({} as Partial<SyncPoolCopies>);
  if (!count(smallCopies) || !count(largeCopies)) throw new TypeError(`smallCopies and largeCopies must be whole numbers from 1 to ${drives}`);
  if (!(typeof largeFromBytes === 'number' && Number.isFinite(largeFromBytes) && largeFromBytes >= 0)) throw new TypeError('largeFromBytes must be a size in bytes');
  return { smallCopies, largeCopies, largeFromBytes } as SyncPoolCopies;
}

/**
 * A pooled storage: one account kept across several drives as if they were one. Each new file goes to the drive with
 * the most room left under its limit (small files to the home drive first), with as many copies as asked for, each on a
 * different drive. Every file is sealed under the account key, as on the Tiamat Drive, wherever it sits, so `createSync`
 * on a pool needs a `keyStore`. Each drive keeps its own sign-in, passed as `token`; the pool itself signs in with
 * `signInWithCode` and any code. A drive that cannot be reached keeps its files listed as they were last seen, takes
 * nothing new, and its files come back when it does. When no drive has room a new file is refused with `quota`;
 * nothing already stored is ever removed for room, and a drive whose limit is lowered below what it holds keeps it until
 * {@link SyncPool.balance} moves it. Each drive's own files decide what the pool holds: there is no separate map to lose.
 * An update that finds another device's later edit on any copy is refused with `conflict` and leaves that edit in place,
 * as one drive would; the edit time it stores may be later than the one given, so it stays later than every copy it
 * replaces.
 * @public
 */
export function pool(options: SyncPoolOptions): SyncPool {
  const { folder, smallFileBytes = 256 * 1024, now = Date.now } = options;
  checkFolder(folder);
  if (options.drives.length === 0) throw new TypeError('pool needs at least one drive');
  const copies = copiesRule(options.copies ?? 1, options.drives.length);
  const drives = options.drives.map(driveOf);
  if (new Set(drives.map((d) => d.id)).size !== drives.length) throw new TypeError('each drive in a pool needs its own id');
  const p: Pool = {
    drives,
    home: drives[0] as Drive,
    byId: new Map(drives.map((d) => [d.id, d])),
    copies,
    most: Math.max(copies.smallCopies, copies.largeCopies),
    smallFileBytes,
    now,
    knownSize: new Map(),
    lease: { rev: '', id: '', device: '', at: 0, renewing: null, lost: undefined },
    important: new Set(),
    importantGiven: false,
    importantCopies: checkImportant(options.importantCopies, drives.length),
  };

  const signIn = async (): Promise<SyncTokens> => ({ access: 'pool', refresh: '', expiresAt: Number.MAX_SAFE_INTEGER });
  const core: SyncPool = {
    id: 'pool',
    sealed: true,
    credentialOnly: true,
    oauth: { authorizeUrl: 'https://pool.invalid/authorize', tokenUrl: 'https://pool.invalid/token', clientId: 'pool' },
    list: () => listAll(p),
    read: (_token, name) => read(p, name),
    write: (_token, name, bytes, ifRev, modifiedAt) => write(p, name, bytes, ifRev, modifiedAt),
    remove: (_token, name) => remove(p, name),
    writeNew: (_token, files) => writeNew(p, files),
    signInWithCode: signIn,
    refresh: signIn,
    status: () => status(p),
    balance: (balanceOptions) => balance(p, balanceOptions),
    saveSettings: (accountKey, settings) => saveSettings(p, accountKey, settings),
    important: (fileIds) => {
      p.important = new Set([...fileIds].filter((id) => FILE_ID.test(id)));
      p.importantGiven = true;
    },
    keep: (fileId) => keep(p, fileId),
    copiesOf: (fileId) => copiesOf(p, fileId),
  };
  return folder === undefined ? core : { ...core, folder, account: core };
}
