/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * The box: save a file under a name, open it by that name. A thin layer over Files and the Files list; it keeps no
 * index of its own. DESIGN.md "The box" holds the reasons.
 */
import { hex, randomBytes, utf8, fromUtf8 } from './bytes.js';
import type { Sync } from './engine.js';
import type { SyncFileProgress, SyncFileUploadOptions } from './files.js';
import { type SyncFilesEntry, type SyncFilesList, validName } from './filesList.js';
import { readersBehind } from './formats.js';
import type { SyncPool } from './pool.js';
import type { SyncPinVault, SyncRecoveryCopyStatus } from './recoveryCopy.js';
import { SyncError } from './types.js';

/**
 * What {@link Box.setup} takes.
 * @public
 */
export interface BoxSetupOptions {
  /** The name this device shows in the account's list of devices. */
  readonly deviceName: string;
  /**
   * The recovery PIN, typed twice by the user (the `pin-screen` import does it). With it, the recovery copy on the
   * account server is locked with it. Without it the account is set up and the recovery code is all there is.
   */
  readonly pin?: string;
  /** The PIN vault that keeps the lock's key. Required with `pin`. */
  readonly vault?: SyncPinVault;
}

/**
 * What {@link Box.setup} resolves.
 * @public
 */
export interface BoxSetupResult {
  /** The recovery code. Show it once; the user keeps it, and it is the way back if the PIN lock is not set. */
  readonly recoveryCode: string;
  /** The recovery copy's status after locking it with the PIN, or null when none was made. */
  readonly recoveryCopy: SyncRecoveryCopyStatus | null;
  /**
   * Why no recovery copy was made when a PIN was given, such as a vault that could not be reached. The account is set
   * up either way, so the app shows the recovery code and offers to try again with {@link Sync.recoveryCopy}. On a
   * storage that keeps no recovery copy (anything but Tiamat Drive) a PIN is never used, and this is a `SyncError`
   * with code `not-stored`: tell the user the recovery code is their only way back. Absent when no PIN was given.
   */
  readonly recoveryCopyError?: unknown;
}

/**
 * What a box holds, saved, or listed.
 * @public
 */
export interface BoxFile {
  /** The name the file was saved under, with `/` between folders. */
  readonly name: string;
  /** The current content's size in bytes. */
  readonly size: number;
  /** When the content last changed, in ms since 1970. */
  readonly modifiedAt: number;
  /** True when the file is marked to be kept in more copies. */
  readonly important: boolean;
  /**
   * How many copies of the file the pool holds now, and how many it wants. Absent when the box has no pool, which
   * keeps one copy as the storage does.
   */
  readonly copies?: { readonly have: number; readonly wanted: number };
}

/**
 * What {@link Box.save} takes beside the name and the data.
 * @public
 */
export interface BoxSaveOptions {
  /** Marks the file to be kept in more copies, or clears the mark. Absent leaves a saved file as it is and a new file unmarked. */
  readonly important?: boolean;
  /** Called after each chunk is stored. */
  readonly onProgress?: (progress: SyncFileProgress) => void;
  /** Stops between chunks; what is stored stays, and saving again resumes nothing but is safe. */
  readonly signal?: AbortSignal;
}

/**
 * How {@link Box.open} hands the content back.
 * @public
 */
export type BoxOpenAs = 'bytes' | 'text' | 'blob' | 'stream';

/**
 * What {@link Box.open} takes beside the name.
 * @public
 */
export interface BoxOpenOptions<As extends BoxOpenAs = 'bytes'> {
  /** `bytes` (the default), `text` (UTF-8), `blob`, or `stream`, which reads one chunk at a time. */
  readonly as?: As;
}

/**
 * What {@link Box.status} counts.
 * @public
 */
export interface BoxStatus {
  /** Files in the box, not counting the bin. */
  readonly files: number;
  /** Files marked important. */
  readonly important: number;
  /** Important files holding fewer copies than they want, which means the box needs another storage or more room. Always 0 with no pool. */
  readonly short: number;
}

/**
 * What {@link box} takes.
 * @public
 */
export interface BoxOptions {
  /** The pool the account is stored in, so `important` files get their extra copies and `list` can say how many there are. */
  readonly pool?: SyncPool;
}

/**
 * The box over one account.
 * @public
 */
export interface Box {
  /**
   * Saves `data` under `name` (a `/` makes folders) as a sealed file, or replaces the file of that name. Resolves the
   * file as listed. The bytes are stored before the name is listed, so a listed name always has content. Rejects with
   * `invalid-name` for a name with an empty or invalid part (checked before anything is stored), `conflict` when the
   * name is a folder or inside a file, or when another device replaced the same file at the same moment, `quota` when
   * the storage is full, and the errors of {@link Sync.saveFileVersion}. A save that rejects removes the chunks it
   * stored when it can. One that resolves is listed: if another device removed the name meanwhile, the save brings it back.
   */
  save(name: string, data: string | Uint8Array | Blob, options?: BoxSaveOptions): Promise<BoxFile>;
  /** Opens the current content of `name`. Rejects with `not-stored` when there is no such name. */
  open(name: string): Promise<Uint8Array>;
  open(name: string, options: BoxOpenOptions<'bytes'>): Promise<Uint8Array>;
  open(name: string, options: BoxOpenOptions<'text'>): Promise<string>;
  open(name: string, options: BoxOpenOptions<'blob'>): Promise<Blob>;
  open(name: string, options: BoxOpenOptions<'stream'>): Promise<ReadableStream<Uint8Array>>;
  /**
   * Every file in the box, by name. Two files saved under one name at once show as the newer one and a renamed copy;
   * the first call to see them makes that rename, so `list`, `open` and `save` can each write it.
   */
  list(): Promise<BoxFile[]>;
  /**
   * Moves `name` to the bin, where it stays 30 days, or removes it and its bytes at once with
   * `forever`. Rejects with `not-stored` when there is no such name. With `forever` the bytes go first, so a call that
   * rejects leaves the name to be removed again; it rejects with `conflict` while a save into the file by another
   * device may still be running, which is a day at most.
   */
  remove(name: string, options?: { readonly forever?: boolean }): Promise<void>;
  /** Counts the files, the important ones, and those still short of copies. */
  status(): Promise<BoxStatus>;
  /**
   * Removes what has stayed in the bin past its time, bytes included. Resolves how many files it removed. A file whose
   * bytes cannot be removed yet keeps its place in the bin and is tried again by the next call; the others are removed
   * first, and the call then rejects with the first such error.
   */
  tidy(): Promise<number>;
  /**
   * Sets the account up on this device in one call: makes the account key and the recovery code, and, with a `pin`
   * and its `vault`, locks the recovery copy kept by the account server. Rejects with `already-set-up` when the
   * account has a key, as {@link Sync.setUpAccountKey} does, and with a `TypeError` for a `pin` without a `vault`.
   * A failure to lock the copy does not undo the setup: see {@link BoxSetupResult.recoveryCopyError}. When the call
   * rejects for another reason, or its answer is lost, call it again: it finishes the setup this device began and
   * resolves a recovery code that opens the account, so no failure leaves an account with no way back.
   */
  setup(options: BoxSetupOptions): Promise<BoxSetupResult>;
}

const OTHER = (id: string) => ` (other device ${id.slice(0, 4)})`;
const bad = (name: string) => new SyncError('invalid-name', `a name is parts joined by "/", none of them empty: ${JSON.stringify(name)}`);

/**
 * Makes a {@link Box} over `sync`, which must be signed in and hold the account key. Give the pool when the account
 * lives in one.
 * @public
 */
export function box(sync: Sync, options: BoxOptions = {}): Box {
  const { pool } = options;
  const list: SyncFilesList = sync.filesList();

  const parts = (name: string): string[] => {
    const p = name.split('/');
    if (p.some((x) => x === '')) throw bad(name);
    // Before anything is stored, so a refused name leaves no bytes behind.
    const refused = p.find((x) => !validName(x));
    if (refused !== undefined) throw new SyncError('invalid-name', `${JSON.stringify(refused)} is not a name: 1 to 255 characters with no control character, and not "." or ".."`);
    return p;
  };

  /** Every listed entry with its path; the same path on two folders made at once is one path. */
  const scan = async () => {
    const { entries } = await list.list();
    const byId = new Map(entries.map((e) => [e.id, e]));
    const pathOf = (e: SyncFilesEntry): string => {
      const out = [e.name];
      for (let at = e.parent === null ? undefined : byId.get(e.parent), n = 0; at && n <= byId.size; at = at.parent === null ? undefined : byId.get(at.parent), n++) out.unshift(at.name);
      return out.join('/');
    };
    const files = new Map<string, SyncFilesEntry[]>();
    const folders = new Map<string, SyncFilesEntry>();
    for (const e of entries) {
      const path = pathOf(e);
      if (e.kind === 'folder') {
        const held = folders.get(path);
        if (!held || e.id < held.id) folders.set(path, e);
      } else files.set(path, [...(files.get(path) ?? []), e]);
    }
    // The newest edit wins a name, the lower id on a tie; the others are renamed by whichever device sees them first.
    const winners = new Map<string, SyncFilesEntry>();
    for (const [path, found] of files) {
      const [win, ...rest] = [...found].sort((a, b) => b.modifiedAt - a.modifiedAt || (a.id < b.id ? -1 : 1));
      winners.set(path, win as SyncFilesEntry);
      for (const lost of rest) {
        const renamed = await list.rename(lost.id, `${lost.name}${OTHER(lost.id)}`).catch(() => null);
        if (renamed) winners.set(`${path.slice(0, path.length - lost.name.length)}${renamed.name}`, renamed);
      }
    }
    pool?.important(entries.filter((e) => e.important).map((e) => e.id));
    return { winners, folders };
  };

  const view = (path: string, e: SyncFilesEntry): BoxFile => {
    const copies = pool?.copiesOf(e.id);
    return { name: path, size: e.size, modifiedAt: e.modifiedAt, important: e.important, ...(copies ? { copies } : {}) };
  };

  const find = async (name: string) => {
    parts(name);
    const entry = (await scan()).winners.get(name);
    if (!entry?.fileKey) throw new SyncError('not-stored', `${name} is not in the box`);
    return entry as SyncFilesEntry & { fileKey: Uint8Array };
  };

  const folderFor = async (names: string[], folders: Map<string, SyncFilesEntry>): Promise<string | null> => {
    let parent: string | null = null;
    for (let i = 0; i < names.length; i++) {
      const path = names.slice(0, i + 1).join('/');
      const held = folders.get(path);
      const folder: SyncFilesEntry = held ?? (await list.addFolder({ name: names[i] as string, parent }));
      folders.set(path, folder);
      parent = folder.id;
    }
    return parent;
  };

  // A save that fails while its upload has no index leaves chunks no record lists, which would keep the file from being removed.
  const saveBytes = async (id: string, key: Uint8Array, source: Uint8Array | Blob, options: SyncFileUploadOptions): Promise<void> => {
    let version: string | undefined;
    try {
      await sync.saveFileVersion(id, key, source, { ...options, onVersion: (v) => (version = v) });
    } catch (error) {
      if (version !== undefined && !(await sync.fileVersionInfo(id, key, version).catch(() => ({})))) await sync.removeFileVersion(id, version).catch(() => undefined);
      throw error;
    }
  };

  const save: Box['save'] = async (name, data, saveOptions = {}) => {
    const p = parts(name);
    const leaf = p.pop() as string;
    const { winners, folders } = await scan();
    const source = typeof data === 'string' ? utf8(data) : data;
    const size = source instanceof Blob ? source.size : source.length;
    const uploadOptions = { ...(saveOptions.onProgress ? { onProgress: saveOptions.onProgress } : {}), ...(saveOptions.signal ? { signal: saveOptions.signal } : {}) };
    // A name is a file or a folder, never both, or opening it would have two answers.
    if (folders.has(name)) throw new SyncError('conflict', `${name} is a folder in the box`);
    for (let i = 1; i <= p.length; i++) if (winners.has(p.slice(0, i).join('/'))) throw new SyncError('conflict', `${p.slice(0, i).join('/')} is a file in the box, not a folder`);
    const held = winners.get(name);
    // Before any byte is stored, so a refused mark leaves no unmarked file behind.
    if (saveOptions.important === true && !held?.important) {
      const behind = readersBehind(await sync.devices(), 'files-list', 2, 'marking a file important');
      if (behind) throw behind;
    }
    let entry: SyncFilesEntry;
    if (held?.fileKey) {
      await saveBytes(held.id, held.fileKey, source, uploadOptions);
      entry = await list.update(held.id, { size });
      // Another device may have removed the name while the bytes went up; the save is the later wish.
      if (entry.deletedAt !== null) entry = await list.restore(held.id);
    } else {
      const fileId = hex(randomBytes(16));
      const fileKey = randomBytes(32);
      await saveBytes(fileId, fileKey, source, uploadOptions);
      const parent = await folderFor(p, folders);
      entry = await list.addFile({ fileId, fileKey, name: leaf, parent, size });
    }
    if (saveOptions.important !== undefined && saveOptions.important !== entry.important) entry = await list.setImportant(entry.id, saveOptions.important);
    if (pool) {
      pool.important([...(await list.list()).entries.filter((e) => e.important).map((e) => e.id)]);
      await pool.keep(entry.id);
    }
    return view(name, entry);
  };

  const readStream = (entry: SyncFilesEntry & { fileKey: Uint8Array }, version: string): ReadableStream<Uint8Array> => {
    let at = 0;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const info = await sync.fileVersionInfo(entry.id, entry.fileKey, version);
        if (!info) return controller.error(new SyncError('not-stored', `${entry.name} has no content`));
        if (at >= info.size) return controller.close();
        const end = Math.min(info.size, at + info.chunkBytes);
        const bytes = await sync.readFileVersion(entry.id, entry.fileKey, version, { start: at, end });
        if (!bytes) return controller.error(new SyncError('not-stored', `${entry.name} has no content`));
        at = end;
        controller.enqueue(bytes);
        if (at >= info.size) controller.close();
      },
    });
  };

  const open = (async (name: string, openOptions: BoxOpenOptions<BoxOpenAs> = {}) => {
    const entry = await find(name);
    const head = await sync.fileHead(entry.id, entry.fileKey);
    if (!head) throw new SyncError('not-stored', `${name} has no content`);
    const as = openOptions.as ?? 'bytes';
    if (as === 'stream') return readStream(entry, head.version);
    const bytes = await sync.readFileVersion(entry.id, entry.fileKey, head.version);
    if (!bytes) throw new SyncError('not-stored', `${name} has no content`);
    return as === 'text' ? fromUtf8(bytes) : as === 'blob' ? new Blob([new Uint8Array(bytes)]) : bytes;
  }) as Box['open'];

  // Idempotent, so a call that stopped after the bytes went can be made again.
  const dropBytes = async (e: SyncFilesEntry): Promise<void> => {
    if (e.kind !== 'file' || !e.fileKey) return;
    if (!(await sync.fileHead(e.id, e.fileKey)) && !(await sync.fileHistory(e.id, e.fileKey))) return;
    // A file never replaced has no history to put in Recently deleted; trashing it makes one so it can be purged.
    await sync.trashFile(e.id, e.fileKey).catch((x: unknown) => (x instanceof SyncError && x.code === 'conflict' ? undefined : Promise.reject(x)));
    await sync.purgeFile(e.id, e.fileKey);
  };

  return {
    save,
    open,
    async list() {
      const { winners } = await scan();
      return [...winners].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([path, e]) => view(path, e));
    },
    async remove(name, removeOptions = {}) {
      const entry = await find(name);
      // The bytes go before the record, which holds the only copy of their key: a failure leaves the name to ask again.
      if (removeOptions.forever) await dropBytes(entry);
      await list.trash(entry.id);
      if (removeOptions.forever) await list.purge(entry.id);
    },
    async status() {
      const files = await this.list();
      return { files: files.length, important: files.filter((f) => f.important).length, short: files.filter((f) => f.important && f.copies !== undefined && f.copies.have < f.copies.wanted).length };
    },
    async tidy() {
      let n = 0;
      await list.sweepBin({
        before: async (e) => {
          await dropBytes(e);
          if (e.kind === 'file') n++;
        },
      });
      return n;
    },
    async setup(setupOptions) {
      if (setupOptions.pin !== undefined && !setupOptions.vault) throw new TypeError('a PIN needs the PIN vault that keeps its key');
      const recoveryCode = await sync.setUpAccountKey(setupOptions.deviceName);
      const copy = sync.recoveryCopy;
      if (setupOptions.pin === undefined || !setupOptions.vault) return { recoveryCode, recoveryCopy: null };
      // Only the Tiamat account server keeps a recovery copy; on any other storage the PIN has nothing to lock, and the app must hear that.
      if (!copy) return { recoveryCode, recoveryCopy: null, recoveryCopyError: new SyncError('not-stored', 'this storage keeps no recovery copy, so the PIN was not used: the recovery code is the only way back') };
      // The account key now exists, so a failed lock must not throw away the only copy of the code.
      try {
        return { recoveryCode, recoveryCopy: await copy.lockWithPin(recoveryCode, setupOptions.pin, setupOptions.vault) };
      } catch (error) {
        return { recoveryCode, recoveryCopy: null, recoveryCopyError: error };
      }
    },
  };
}
