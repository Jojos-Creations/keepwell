/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * The Files list: one sealed record per listed file or folder, under the account's Files key, at `files-list/<id>`.
 * The names, folders, per-file keys, sizes and the bin live here and nowhere else. SPEC.md "Files list" holds the
 * format; DESIGN.md "Files list" the reasons.
 */
import { aesKey, b64url, fields, fromB64url, fromUtf8, hex, hkdf, randomBytes, utf8 } from './bytes.js';
import { isNewer, updateNeeded } from './formats.js';
import type { SyncFilesKey } from './filesKey.js';
import { type FilesFloors, rolledBack } from './filesFloors.js';
import { SyncError, type SyncProvider } from './types.js';

const PREFIX = 'files-list/';
const ID = /^[0-9a-f]{32}$/;
const PATH = /^files-list\/([0-9a-f]{32})$/;
const FORMAT = 1;
// A record that carries `important` is written as format 2, so a release that reads only format 1 refuses it instead of
// sealing it again without the flag.
const FORMAT_IMPORTANT = 2;
const NONCE = 12;
const HEADER = 1 + 4 + NONCE;
const TAG = 16;
const MAX_BYTES = 16 * 1024;
const MAX_NAME = 255;
const TRIES = 6;
const DAY = 86_400_000;

/**
 * How many days an entry stays in the bin, counted from when it was trashed. After that it cannot be restored and a
 * sweep may remove it.
 * @public
 */
export const SYNC_FILES_BIN_DAYS = 30;

/**
 * One file or folder in the Files list.
 * @public
 */
export interface SyncFilesEntry {
  /** 32 lowercase hex digits. For a file this is its `fileId`, the one its chunks are stored under. */
  readonly id: string;
  readonly kind: 'file' | 'folder';
  /** What the user sees: 1 to 255 characters, with no `/` and no control character. Two entries may share a name. */
  readonly name: string;
  /** The id of the folder it sits in, or null for the top level. */
  readonly parent: string | null;
  /** The file's own key, 32 bytes, for a file; null for a folder. */
  readonly fileKey: Uint8Array | null;
  /** The current version's size in bytes, 0 for a folder. */
  readonly size: number;
  /** When the content last changed, in ms since 1970, as the app stated it. */
  readonly modifiedAt: number;
  /** When it was added, in ms since 1970, by the adding device's clock. */
  readonly createdAt: number;
  /** When it was trashed, in ms since 1970, or null while it is listed. */
  readonly deletedAt: number | null;
  /** Higher on every change to this entry. */
  readonly counter: number;
  /** True when the user marked the file to be kept in more copies. Always false for a folder. */
  readonly important: boolean;
}

/**
 * What {@link SyncFilesList.list} found.
 * @public
 */
export interface SyncFilesListing {
  /** The entries that are not trashed, folders first, then by name. A trashed folder hides what is in it. */
  readonly entries: readonly SyncFilesEntry[];
  /**
   * How many records were left out because they are in a later format or do not open under this Files key (one a
   * device wrote under a Files key this one does not hold). Listing never fails for them.
   */
  readonly skipped: number;
  /**
   * How many records were left out because the store handed back an older copy than this device has already seen.
   * Counted across the whole list, the bin included, since the older copy's folder and bin time are not trusted. An
   * app shows a notice while it is above 0. Listing again reads each of them from the store again, so it is how an app
   * tries again: once the store sends the newest copy, the entry is back and the count drops.
   */
  readonly rolledBack: number;
}

/**
 * What {@link SyncFilesList.reseal} did.
 * @public
 */
export interface SyncFilesReseal {
  /** Records that were under an earlier Files key and are now under the current one. */
  readonly resealed: number;
  /** Records left alone because they are in a later format or do not open under any key this device holds. */
  readonly skipped: number;
}

/**
 * The Files list of one account: names, folders and each file's key, for the apps that show Files. It holds no file
 * content and is independent of {@link Sync.saveFileVersion}: adding an entry does not store a file, and trashing one
 * does not remove its versions. Two devices may call it at once; no call loses another's entry or change.
 * @public
 */
export interface SyncFilesList {
  /**
   * The entries that are not trashed, or only those in folder `parent` (null for the top level). An entry the store
   * handed back older than this device has seen is left out and counted in `rolledBack`.
   */
  list(options?: { readonly parent?: string | null }): Promise<SyncFilesListing>;
  /**
   * One entry by id, trashed or not; null when there is none. Rejects with `update-needed` for a later format,
   * `unreadable` when it does not open, and `rolled-back` when the store handed back an older copy than this device
   * has seen. Every call that changes an entry rejects `rolled-back` the same way and writes nothing.
   */
  get(id: string): Promise<SyncFilesEntry | null>;
  /**
   * Lists a file already stored under `fileId` and `fileKey`. Idempotent for the same `fileId` and `fileKey`; rejects
   * with `conflict` when `fileId` is listed with another key or as a folder, and `not-stored` when `parent` is not a folder.
   */
  addFile(input: { readonly fileId: string; readonly fileKey: Uint8Array; readonly name: string; readonly parent?: string | null; readonly size: number; readonly modifiedAt?: number }): Promise<SyncFilesEntry>;
  /** Adds a folder, and resolves it. `id` is chosen when absent. Rejects with `not-stored` when `parent` is not a folder. */
  addFolder(input: { readonly name: string; readonly parent?: string | null; readonly id?: string }): Promise<SyncFilesEntry>;
  /** Changes the name of an entry, trashed or not. */
  rename(id: string, name: string): Promise<SyncFilesEntry>;
  /** Puts an entry in folder `parent`, or at the top level for null. Rejects with `conflict` when that would put a folder inside itself. */
  move(id: string, parent: string | null): Promise<SyncFilesEntry>;
  /**
   * Marks a file to be kept in more copies, or clears the mark. Rejects with `conflict` for a folder and `not-stored`
   * when the id is not listed. A marked entry is a later format of the list, which a release that reads only format 1
   * refuses with `update-needed`, so marking waits until every device of the account reads it: it rejects with
   * `update-needed` (`outdated` is `other-device`) while one does not, and writes nothing. Clearing a mark is always allowed.
   */
  setImportant(id: string, important: boolean): Promise<SyncFilesEntry>;
  /** Records a new size and content time for a file after a new version is saved. */
  update(id: string, change: { readonly size?: number; readonly modifiedAt?: number }): Promise<SyncFilesEntry>;
  /**
   * Replaces a file's key in its entry, for use as `onNewKey` of {@link SyncFileShares.moveToNewKey} once the file has
   * been moved to that key. Rejects with `conflict` for a folder.
   */
  setFileKey(id: string, fileKey: Uint8Array): Promise<SyncFilesEntry>;
  /**
   * Moves an entry to the bin by setting its `deletedAt`. A folder takes what is in it along, each with the same
   * time, so restoring the folder brings those back and not what was trashed on its own earlier. Trashing what is
   * trashed already changes nothing.
   */
  trash(id: string): Promise<SyncFilesEntry>;
  /**
   * Takes an entry out of the bin, with what was trashed with it. An entry whose folder is still trashed or gone
   * returns to the top level. Rejects with `not-stored` when it is not in the bin or was trashed
   * {@link SYNC_FILES_BIN_DAYS} days ago or more.
   */
  restore(id: string): Promise<SyncFilesEntry>;
  /** What is in the bin: entries trashed within {@link SYNC_FILES_BIN_DAYS} days, newest first. Leaves out what {@link SyncFilesList.list} counts in `rolledBack`. */
  listBin(): Promise<readonly SyncFilesEntry[]>;
  /**
   * Removes an entry from the bin for good, with what was trashed with it, and resolves what it removed so the app
   * can purge those files with {@link Sync.purgeFile}. Rejects with `conflict` for an entry that is not trashed. Each
   * entry is read again just before it is removed and kept if it was restored or trashed again meanwhile; the store
   * has no conditional delete, so a restore that lands after that read is lost with the entry.
   */
  purge(id: string): Promise<readonly SyncFilesEntry[]>;
  /**
   * Removes every entry trashed {@link SYNC_FILES_BIN_DAYS} days ago or more, and resolves them as
   * {@link SyncFilesList.purge} does, with the same race: a restore that lands after the read just before the remove
   * is lost. An entry the store handed back older than this device has seen is left alone.
   *
   * `before` is called with each entry just before its record is removed, after that last read, for what has to be
   * done with the entry's file key while a record still holds it, such as {@link Sync.purgeFile}. When it rejects
   * the record stays in the bin to be swept again, the sweep goes on with the other entries, and the call rejects
   * with the first such error once it has gone through all of them.
   */
  sweepBin(options?: { readonly before?: (entry: SyncFilesEntry) => Promise<void> }): Promise<readonly SyncFilesEntry[]>;
  /**
   * Seals again under the current Files key every record still under an earlier one, then, on a device that holds the
   * account key, drops the earlier keys from the key file. A rekey does it; call it to finish one that stopped. Needs
   * the earlier keys, so only a session from {@link Sync.filesKey} can. A record older than this device has seen is
   * not sealed again.
   */
  reseal(): Promise<SyncFilesReseal>;
}

/** What opening one stored record found: `older` when it opened but is below this device's floor for it. */
type Opened = { readonly entry: Entry; readonly generation: number } | { readonly newer: number } | { readonly older: number } | null;
type Entry = SyncFilesEntry;

export interface FilesListDeps {
  readonly provider: SyncProvider;
  readonly withToken: <T>(task: (token: string) => Promise<T>) => Promise<T>;
  readonly now: () => number;
  readonly refuseIfMoved: () => Promise<void>;
  /** The Files key to seal under and open with. */
  readonly key: () => Promise<SyncFilesKey>;
  /** What this device has seen of each record. */
  readonly floors: FilesFloors;
  /**
   * Drops the earlier keys from the key file after a finished reseal under `key`. Present only where the session
   * reaches the key file through the account key, which is also what lets an adder see that a rekey overtook it.
   */
  readonly trim?: (key: SyncFilesKey) => Promise<unknown>;
  /**
   * Rejects when a device of the account does not read `files-list` version 2, which is what a marked entry is written
   * in. Present only where the session reaches the account's device list.
   */
  readonly readersOfMark?: () => Promise<void>;
}

const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const nameOf = (id: string) => `${PREFIX}${id}`;
const checkId = (what: string, id: unknown): string => {
  if (typeof id !== 'string' || !ID.test(id)) throw new SyncError('invalid-name', `a ${what} is 32 lowercase hex digits`);
  return id;
};
export const validName = (name: string): boolean => name !== '' && name !== '.' && name !== '..' && [...name].length <= MAX_NAME && !/[/\p{Cc}\p{Cs}]/u.test(name);
const checkName = (name: unknown): string => {
  if (typeof name !== 'string' || !validName(name)) {
    throw new SyncError('invalid-name', `a name is 1 to ${MAX_NAME} characters with no "/", control character or lone surrogate, and not "." or ".."`);
  }
  return name;
};
const checkSize = (what: string, v: unknown): number => {
  if (!whole(v)) throw new TypeError(`${what} is a whole number of at least 0`);
  return v;
};
const checkKey = (fileKey: Uint8Array) => {
  if (fileKey.length !== 32) throw new TypeError(`a file key is 32 bytes, not ${fileKey.length}`);
};

const entryKey = async (key: Uint8Array) => aesKey(await hkdf(key, 'keepwell files-list v1 entry'));
const aad = (format: number, id: string, generation: number, keyId: string) => fields('files-list', format, id, generation, keyId);

async function seal(entry: Entry, key: SyncFilesKey): Promise<Uint8Array<ArrayBuffer>> {
  const nonce = randomBytes(NONCE);
  const format = entry.important ? FORMAT_IMPORTANT : FORMAT;
  const body = utf8(
    JSON.stringify({ id: entry.id, kind: entry.kind, name: entry.name, parent: entry.parent, fileKey: entry.fileKey && b64url(entry.fileKey), size: entry.size, modifiedAt: entry.modifiedAt, createdAt: entry.createdAt, deletedAt: entry.deletedAt, counter: entry.counter, ...(entry.important ? { important: true } : {}) }),
  );
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad(format, entry.id, key.generation, key.keyId) }, await entryKey(key.key), body));
  const out = new Uint8Array(HEADER + sealed.length);
  if (out.length > MAX_BYTES) throw new SyncError('quota', `the record of ${entry.id} would pass ${MAX_BYTES} bytes`);
  out[0] = format;
  new DataView(out.buffer).setUint32(1, key.generation);
  out.set(nonce, 5);
  out.set(sealed, HEADER);
  return out;
}

async function open(id: string, bytes: Uint8Array, key: SyncFilesKey): Promise<Exclude<Opened, { older: number }>> {
  if (bytes.length < HEADER + TAG || bytes.length > MAX_BYTES) return null;
  if (isNewer('files-list', bytes[0])) return { newer: bytes[0] as number };
  if (bytes[0] !== FORMAT && bytes[0] !== FORMAT_IMPORTANT) return null;
  const format = bytes[0];
  const generation = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1);
  const held = generation === key.generation ? key : key.earlier.find((k) => k.generation === generation);
  if (!held) return null;
  let plain: Uint8Array;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(bytes.subarray(5, HEADER)), additionalData: aad(format, id, generation, held.keyId) }, await entryKey(held.key), new Uint8Array(bytes.subarray(HEADER))));
  } catch {
    return null;
  }
  let x: Record<string, unknown>;
  try {
    x = JSON.parse(fromUtf8(plain)) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (x === null || typeof x !== 'object' || x.id !== id || (x.kind !== 'file' && x.kind !== 'folder')) return null;
  const { name, parent, size, modifiedAt, createdAt, deletedAt, counter } = x;
  // The rules a writer holds to, held again here, since an app may use a listed name as a file name.
  if (typeof name !== 'string' || !validName(name) || (parent !== null && !(typeof parent === 'string' && ID.test(parent)))) return null;
  if (!whole(size) || !whole(modifiedAt) || !whole(createdAt) || !whole(counter) || (deletedAt !== null && !whole(deletedAt))) return null;
  let fileKey: Uint8Array | null = null;
  if (x.kind === 'file') {
    if (typeof x.fileKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(x.fileKey)) return null;
    fileKey = fromB64url(x.fileKey);
  } else if (x.fileKey !== null) return null;
  // Only a format 2 record may carry the flag, and only a file.
  if (format === FORMAT_IMPORTANT ? x.important !== true || x.kind !== 'file' : x.important !== undefined) return null;
  return { generation, entry: { id, kind: x.kind, name, parent: parent as string | null, fileKey, size, modifiedAt, createdAt, deletedAt: deletedAt as number | null, counter, important: x.important === true } };
}

const view = (e: Entry): SyncFilesEntry => ({ ...e, fileKey: e.fileKey === null ? null : e.fileKey.slice() });

/** Every id's own entry, where an entry's folder is the one it names while that folder is listed and no chain of folders loops. */
function tree(all: ReadonlyMap<string, Entry>) {
  const parentOf = (e: Entry): string | null => {
    if (e.parent === null || all.get(e.parent)?.kind !== 'folder') return null;
    // A folder on a loop that two devices made by moving folders into each other at once reads as top level.
    for (let at: string | null = e.parent, n = 0; at !== null && n <= all.size; at = all.get(at)?.parent ?? null, n++) if (at === e.id) return null;
    return e.parent;
  };
  const children = new Map<string | null, Entry[]>();
  for (const e of all.values()) {
    const p = parentOf(e);
    children.set(p, [...(children.get(p) ?? []), e]);
  }
  const below = (id: string): Entry[] => {
    const out: Entry[] = [];
    const queue = [id];
    for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
      for (const c of children.get(at) ?? []) {
        out.push(c);
        queue.push(c.id);
      }
    }
    return out;
  };
  const hidden = (e: Entry): boolean => {
    for (let at: Entry | undefined = e, n = 0; at && n <= all.size; at = at.parent === null ? undefined : all.get(at.parent), n++) if (at.deletedAt !== null) return true;
    return false;
  };
  return { parentOf, below, hidden };
}

const order = (a: Entry, b: Entry) => (a.kind === b.kind ? (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1) : a.kind === 'folder' ? -1 : 1);

/** The Files list calls for one account folder and one way to get the Files key. */
export function filesListOf(deps: FilesListDeps): SyncFilesList {
  const { provider, withToken, now, refuseIfMoved, floors } = deps;
  // A key handed in by the app may still hold keys this device has seen the key file drop.
  const keyOf = async (): Promise<SyncFilesKey> => {
    const key = await deps.key();
    const lowest = (await floors.key())?.lowest ?? 0;
    return key.earlier.some((k) => k.generation < lowest) ? { ...key, earlier: key.earlier.filter((k) => k.generation >= lowest) } : key;
  };
  // `floor` is read before the record, so one this device raised meanwhile by a write of its own is no rollback.
  const below = (opened: Opened, floor: number | undefined): Opened => {
    if (!opened || !('entry' in opened)) return opened;
    return floor !== undefined && opened.entry.counter < floor ? { older: opened.entry.counter } : opened;
  };
  const accept = async (e: Entry) => {
    await floors.note('list', e.id, e.counter);
    await floors.noteBin(e.id, e.deletedAt);
  };
  // A record is opened again only when its revision or the keys held changed, so a listing costs one request per changed record.
  const seen = new Map<string, { rev: string; held: string; opened: Opened }>();
  const heldBy = (key: SyncFilesKey) => [key.keyId, ...key.earlier.map((k) => k.keyId)].join();

  const readOne = async (id: string, key: SyncFilesKey): Promise<{ rev: string; opened: Opened } | null> => {
    const floor = await floors.seen('list', id);
    const file = await withToken((token) => provider.read(token, nameOf(id)));
    if (!file) return null;
    return { rev: file.rev, opened: below(await open(id, file.bytes, key), floor) };
  };

  const readAll = async (key: SyncFilesKey): Promise<{ all: Map<string, Entry>; revs: Map<string, string>; skipped: number; older: Set<string> }> => {
    const listed = (await withToken((token) => provider.list(token))).filter((e) => PATH.test(e.name));
    const all = new Map<string, Entry>();
    const revs = new Map<string, string>();
    const older = new Set<string>();
    let skipped = 0;
    const names = new Set(listed.map((e) => e.name));
    for (const name of seen.keys()) if (!names.has(name)) seen.delete(name);
    for (const e of listed) {
      const id = (PATH.exec(e.name) as RegExpExecArray)[1] as string;
      const floor = await floors.seen('list', id);
      let hit = seen.get(e.name);
      if (!hit || hit.rev !== e.rev || hit.held !== heldBy(key)) {
        const file = await withToken((token) => provider.read(token, e.name));
        if (!file) continue;
        hit = { rev: file.rev, held: heldBy(key), opened: await open(id, file.bytes, key) };
        seen.set(e.name, hit);
      }
      // Checked on every listing, cached or not, since the floor may have risen since the record was opened.
      const opened = below(hit.opened, floor);
      if (opened && 'older' in opened) {
        older.add(id);
        // Read from the store again on the next listing, which is how an app tries again.
        seen.delete(e.name);
      } else if (opened && 'entry' in opened) {
        all.set(id, opened.entry);
        revs.set(id, hit.rev);
        await accept(opened.entry);
      } else skipped++;
    }
    // An id gone from the store after its bin time ran out was swept by another device; any other may be withheld.
    const at = Math.floor(now());
    for (const [id, trashedAt] of await floors.listed()) {
      if (!names.has(nameOf(id)) && trashedAt !== null && trashedAt + SYNC_FILES_BIN_DAYS * DAY <= at) await floors.forget(id);
    }
    // Once per listing, not once per record: a first listing may note thousands.
    await floors.save();
    return { all, revs, skipped, older };
  };

  const entryOrThrow = (id: string, got: { opened: Opened } | null): Entry | null => {
    if (!got) return null;
    if (got.opened && 'entry' in got.opened) return got.opened.entry;
    if (got.opened && 'older' in got.opened) throw rolledBack(nameOf(id));
    if (got.opened) throw updateNeeded('files-list', got.opened.newer, nameOf(id));
    throw new SyncError('unreadable', `${nameOf(id)} is damaged or sealed under a Files key this device does not hold`);
  };

  // Changes one record under the store's revision check, deciding again on a fresh read when another device got in
  // first, so two devices changing different fields of one entry both keep their change.
  const change = async (id: string, apply: (current: Entry | null, at: number) => Entry | null, known?: SyncFilesKey): Promise<Entry | null> => {
    await refuseIfMoved();
    for (let i = 0; ; i++) {
      const key = known ?? (await keyOf());
      const got = await readOne(id, key);
      const current = entryOrThrow(id, got);
      const at = Math.floor(now());
      const next = apply(current, at);
      if (!next) return current;
      // Above what this device has seen too, so a device whose clock is behind still writes above it.
      const stored: Entry = { ...next, counter: Math.max((current?.counter ?? 0) + 1, ((await floors.seen('list', id)) ?? -1) + 1, at) };
      const bytes = await seal(stored, key);
      let rev: string;
      try {
        rev = await withToken((token) => provider.write(token, nameOf(id), bytes, got?.rev ?? null, at));
      } catch (e) {
        if (!(e instanceof SyncError && e.code === 'conflict') || i + 1 >= TRIES) throw e;
        continue;
      }
      await accept(stored);
      await floors.save();
      if (current === null) await overtaken(stored, key, rev);
      return stored;
    }
  };
  // A rekey that listed the records before this one was stored would drop the key it is under. Reading the key file
  // after the write settles it: either the rekey's listing comes later and finds the record, or its key is here.
  const overtaken = async (stored: Entry, sealedUnder: SyncFilesKey, rev: string) => {
    if (!deps.trim) return;
    const key = await keyOf();
    if (key.generation <= sealedUnder.generation) return;
    const bytes = await seal(stored, key);
    try {
      await withToken((token) => provider.write(token, nameOf(stored.id), bytes, rev, Math.floor(now())));
    } catch (e) {
      // Changed since by a device that could read it, which wrote it under the key it held.
      if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
    }
  };
  const must = <T>(v: T | null, id: string): T => {
    if (v === null) throw new SyncError('not-stored', `${nameOf(id)} is not in the Files list`);
    return v;
  };
  const folderOrThrow = async (parent: string | null | undefined) => {
    if (parent === null || parent === undefined) return;
    checkId('folder id', parent);
    const found = entryOrThrow(parent, await readOne(parent, await keyOf()));
    if (found?.kind !== 'folder') throw new SyncError('not-stored', `${parent} is not a folder in the Files list`);
  };

  const trashed = (e: Entry, at: number) => e.deletedAt !== null && e.deletedAt + SYNC_FILES_BIN_DAYS * DAY > at;

  const removeAll = async (list: readonly Entry[], sweep: boolean, before?: (entry: SyncFilesEntry) => Promise<void>): Promise<SyncFilesEntry[]> => {
    const gone: SyncFilesEntry[] = [];
    let failure: { readonly error: unknown } | null = null;
    for (const e of list) {
      // Read again just before removing, so a restore that got in first keeps its entry.
      const got = await readOne(e.id, await keyOf());
      if (sweep && got?.opened && 'older' in got.opened) continue;
      const latest = entryOrThrow(e.id, got);
      if (!latest || latest.deletedAt === null || latest.deletedAt !== e.deletedAt) continue;
      // The record holds the file's key, so what must be done with that key is done while the record is still here.
      try {
        await before?.(view(latest));
      } catch (error) {
        failure ??= { error };
        continue;
      }
      await withToken((token) => provider.remove(token, nameOf(e.id)));
      await floors.forget(e.id);
      await floors.save();
      gone.push(view(latest));
    }
    if (failure) throw (failure as { error: unknown }).error;
    return gone;
  };
  const refuseOlder = (older: ReadonlySet<string>, id: string) => {
    if (older.has(id)) throw rolledBack(nameOf(id));
  };

  return {
    async list(options) {
      const { all, skipped, older } = await readAll(await keyOf());
      const t = tree(all);
      const wanted = options && 'parent' in options ? (options.parent ?? null) : undefined;
      const entries = [...all.values()].filter((e) => !t.hidden(e) && (wanted === undefined || t.parentOf(e) === wanted)).sort(order);
      return { entries: entries.map(view), skipped, rolledBack: older.size };
    },
    async get(id) {
      checkId('id', id);
      const e = entryOrThrow(id, await readOne(id, await keyOf()));
      if (e) {
        await accept(e);
        await floors.save();
      }
      return e && view(e);
    },
    async addFile({ fileId, fileKey, name, parent, size, modifiedAt }) {
      checkId('file id', fileId);
      checkKey(fileKey);
      checkName(name);
      checkSize('size', size);
      await folderOrThrow(parent);
      const kept = fileKey.slice();
      const entry = await change(fileId, (current, at) => {
        if (current) {
          if (current.kind === 'file' && current.fileKey && current.fileKey.every((b, i) => b === kept[i])) return null;
          throw new SyncError('conflict', `${fileId} is in the Files list already, with another key or as a folder`);
        }
        return { id: fileId, kind: 'file', name, parent: parent ?? null, fileKey: kept, size, modifiedAt: modifiedAt === undefined ? at : checkSize('modifiedAt', modifiedAt), createdAt: at, deletedAt: null, counter: 0, important: false };
      });
      return view(must(entry, fileId));
    },
    async addFolder({ name, parent, id }) {
      checkName(name);
      const folderId = id === undefined ? hex(randomBytes(16)) : checkId('folder id', id);
      await folderOrThrow(parent);
      const entry = await change(folderId, (current, at) => {
        if (current) {
          if (current.kind === 'folder' && current.name === name && current.parent === (parent ?? null)) return null;
          throw new SyncError('conflict', `${folderId} is in the Files list already`);
        }
        return { id: folderId, kind: 'folder', name, parent: parent ?? null, fileKey: null, size: 0, modifiedAt: at, createdAt: at, deletedAt: null, counter: 0, important: false };
      });
      return view(must(entry, folderId));
    },
    async rename(id, name) {
      checkId('id', id);
      checkName(name);
      return view(must(await change(id, (e) => (e === null ? null : e.name === name ? null : { ...e, name })), id));
    },
    async move(id, parent) {
      checkId('id', id);
      await folderOrThrow(parent);
      if (parent !== null) {
        const { all } = await readAll(await keyOf());
        for (let at: string | null = parent, n = 0; at !== null && n <= all.size; at = all.get(at)?.parent ?? null, n++) {
          if (at === id) throw new SyncError('conflict', 'a folder cannot be moved into itself or into a folder inside it');
        }
      }
      return view(must(await change(id, (e) => (e === null ? null : e.parent === parent ? null : { ...e, parent })), id));
    },
    async update(id, changes) {
      checkId('id', id);
      if (changes.size !== undefined) checkSize('size', changes.size);
      if (changes.modifiedAt !== undefined) checkSize('modifiedAt', changes.modifiedAt);
      return view(
        must(
          await change(id, (e, at) => {
            if (e === null) return null;
            if (e.kind === 'folder') throw new SyncError('conflict', `${id} is a folder, which has no size`);
            return { ...e, size: changes.size ?? e.size, modifiedAt: changes.modifiedAt ?? (changes.size === undefined ? e.modifiedAt : at) };
          }),
          id,
        ),
      );
    },
    async setImportant(id, important) {
      checkId('id', id);
      if (typeof important !== 'boolean') throw new TypeError('important is true or false');
      // A marked entry is a later format than 0.14 reads, which hides the file from its list: write one only once none is left.
      if (important && deps.readersOfMark && !entryOrThrow(id, await readOne(id, await keyOf()))?.important) await deps.readersOfMark();
      return view(
        must(
          await change(id, (e) => {
            if (e === null) return null;
            if (e.kind !== 'file') throw new SyncError('conflict', `${id} is a folder, which cannot be important`);
            return e.important === important ? null : { ...e, important };
          }),
          id,
        ),
      );
    },
    async setFileKey(id, fileKey) {
      checkId('id', id);
      checkKey(fileKey);
      const kept = fileKey.slice();
      return view(
        must(
          await change(id, (e) => {
            if (e === null) return null;
            if (e.kind !== 'file') throw new SyncError('conflict', `${id} is a folder, which has no file key`);
            return { ...e, fileKey: kept };
          }),
          id,
        ),
      );
    },
    async trash(id) {
      checkId('id', id);
      const at = Math.floor(now());
      const key = await keyOf();
      const first = must(await change(id, (e) => (e === null || e.deletedAt !== null ? null : { ...e, deletedAt: at }), key), id);
      if (first.kind === 'folder') {
        const { all } = await readAll(key);
        for (const e of tree(all).below(id)) await change(e.id, (c) => (c === null || c.deletedAt !== null ? null : { ...c, deletedAt: first.deletedAt }), key);
      }
      return view(first);
    },
    async restore(id) {
      checkId('id', id);
      const key = await keyOf();
      const { all, older } = await readAll(key);
      refuseOlder(older, id);
      const found = all.get(id);
      const at = Math.floor(now());
      if (!found || !trashed(found, at)) throw new SyncError('not-stored', `${id} is not in the bin, or was trashed ${SYNC_FILES_BIN_DAYS} days ago or more`);
      const t = tree(all);
      const stamp = found.deletedAt;
      const folder = found.parent === null ? undefined : all.get(found.parent);
      const home = folder?.kind === 'folder' && !t.hidden(folder) ? folder.id : null;
      const back = must(await change(id, (e) => (e === null || e.deletedAt === null ? null : { ...e, deletedAt: null, parent: home }), key), id);
      if (found.kind === 'folder') for (const e of t.below(id)) if (e.deletedAt === stamp) await change(e.id, (c) => (c === null || c.deletedAt !== stamp ? null : { ...c, deletedAt: null }), key);
      return view(back);
    },
    async listBin() {
      const { all } = await readAll(await keyOf());
      const at = Math.floor(now());
      return [...all.values()].filter((e) => trashed(e, at)).sort((a, b) => (b.deletedAt as number) - (a.deletedAt as number) || order(a, b)).map(view);
    },
    async purge(id) {
      checkId('id', id);
      await refuseIfMoved();
      const { all, older } = await readAll(await keyOf());
      refuseOlder(older, id);
      const found = all.get(id);
      if (!found) throw new SyncError('not-stored', `${nameOf(id)} is not in the Files list`);
      if (found.deletedAt === null) throw new SyncError('conflict', `${id} is not in the bin`);
      const same = found.kind === 'folder' ? tree(all).below(id).filter((e) => e.deletedAt === found.deletedAt) : [];
      return removeAll([found, ...same], false);
    },
    async sweepBin(options) {
      await refuseIfMoved();
      const { all } = await readAll(await keyOf());
      const at = Math.floor(now());
      return removeAll(
        [...all.values()].filter((e) => e.deletedAt !== null && !trashed(e, at)),
        true,
        options?.before,
      );
    },
    reseal: async () => {
      const key = await keyOf();
      const { resealed, skipped, held } = await resealList(deps, key);
      if (held === 0) await deps.trim?.(key);
      return { resealed, skipped };
    },
  };
}

/**
 * Seals under `key` every record that is under one of its earlier keys. Each record is replaced under the store's
 * revision check and read again when another device changed it first, so a change made meanwhile is kept. `held`
 * counts the records left alone that may still be under an earlier key and that a device could open: the earlier
 * keys must stay while it is above 0.
 */
export async function resealList(deps: Pick<FilesListDeps, 'provider' | 'withToken' | 'now'> & { readonly floors?: FilesFloors | undefined }, key: SyncFilesKey): Promise<SyncFilesReseal & { readonly held: number }> {
  const { provider, withToken, now, floors } = deps;
  let resealed = 0;
  let skipped = 0;
  let held = 0;
  for (const listed of (await withToken((token) => provider.list(token))).filter((e) => PATH.test(e.name))) {
    const id = (PATH.exec(listed.name) as RegExpExecArray)[1] as string;
    for (let i = 0; ; i++) {
      const file = await withToken((token) => provider.read(token, listed.name));
      if (!file) break;
      const opened = await open(id, file.bytes, key);
      // An older copy than this device has seen is not lifted under the new key.
      const floor = opened && 'entry' in opened ? await floors?.seen('list', id) : undefined;
      if (!opened || 'newer' in opened || (floor !== undefined && opened.entry.counter < floor)) {
        skipped++;
        // A record no held key opens is lost already; one a later release or a newer copy of it can open is not.
        if (opened) held++;
        break;
      }
      if (opened.generation === key.generation) break;
      try {
        await withToken(async (token) => provider.write(token, listed.name, await seal(opened.entry, key), file.rev, Math.floor(now())));
        resealed++;
        break;
      } catch (e) {
        if (!(e instanceof SyncError && e.code === 'conflict') || i + 1 >= TRIES) throw e;
      }
    }
  }
  return { resealed, skipped, held };
}
