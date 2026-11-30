/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Emptying the storage an account moved away from, once the person no longer wants the old copy as a backup. */
import { fromUtf8, same } from './bytes.js';
import { type Sync, MOVED_NOTE, internalsOf, isWithdrawnNote } from './engine.js';
import { CHUNK, LOG, isNote, keyIdOf, unionOfLogs } from './move.js';
import { SyncError, type SyncRemoteEntry, type SyncRemoteFile } from './types.js';

// Kept so a device still signed in there is told where the account went: the notes say it, and a sealed store needs
// the account file to open the notes' sealed names.
const ACCOUNT = 'keys/account.json';
const keeps = (name: string) => isNote(name) || name === ACCOUNT;
const seconds = (ms: number) => Math.floor(ms / 1000);
const linesOf = (bytes: Uint8Array) => fromUtf8(bytes).split('\n').filter((l) => l !== '');
const parseDelete = (line: string): { name: string; deletedAt: number } | null => {
  try {
    const d = JSON.parse(line) as { name?: unknown; deletedAt?: unknown };
    return typeof d.name === 'string' && typeof d.deletedAt === 'number' ? { name: d.name, deletedAt: d.deletedAt } : null;
  } catch {
    return null;
  }
};
const nameOf = (file: string): string | null => {
  try {
    return decodeURIComponent(file);
  } catch {
    return null;
  }
};

/**
 * What {@link removeOldCopy} did.
 * @public
 */
export interface SyncRemoveOldCopyResult {
  /** Files removed from the old storage. */
  readonly removed: number;
}

/**
 * Deletes the old copy an account left behind when {@link moveAccount} moved it from `from` to `to`: every app's
 * documents, Files, delete logs, streams, devices and pairing files. It keeps the move's notes and the account file, so
 * a device still signed in to `from` keeps getting the `moved` error rather than an empty account.
 *
 * It removes nothing and rejects with `conflict` unless all of these hold: `from` holds a move's note; both storages
 * hold an account key and it is the same one; and the new storage holds every file it would remove: under the same name
 * with the same content or an edit no earlier, or, for a document, a delete there no earlier than the old copy's edit.
 * Stream chunks and delete logs the new storage lacks are copied there first, a log joined with the one there, so a
 * snapshot or a delete made on `to` after the move does not block removal. A device that went on writing documents to
 * `from` during or after the move keeps the old copy in place until what it wrote reaches `to`, as does a file that
 * changes in `from` while the check runs. An account without an account key cannot be checked this way, so its old copy
 * is never removed; set up a key first. It rejects with a `TypeError` when `from` and `to` are the same storage.
 *
 * A device on a keepwell older than 0.6 does not read the note: it would go on syncing to `from` and put its own
 * documents back there. Every device of the account should be on 0.6 or later before the old copy is removed.
 * @public
 */
export async function removeOldCopy(from: Sync, to: Sync): Promise<SyncRemoveOldCopyResult> {
  const src = internalsOf(from);
  const dst = internalsOf(to);
  if (src.kv === dst.kv && src.keys.tokens === dst.keys.tokens) throw new TypeError('removeOldCopy needs two different storages');
  return src.serial(() =>
    dst.serial(async () => {
      const entries = await src.withToken((t) => src.root.list(t));
      // A listing that names a note proves nothing: the note counts once its body has been read and opened.
      const note = entries.some((e) => e.name === MOVED_NOTE) ? await src.withToken((t) => src.root.read(t, MOVED_NOTE)) : null;
      if (!note || (await isWithdrawnNote(src, note))) throw new SyncError('conflict', 'this storage holds no note of a move away from it, so it is still in use');
      const here = entries.some((e) => e.name === ACCOUNT) ? await src.withToken((t) => src.root.read(t, ACCOUNT)) : null;
      const there = await dst.withToken((t) => dst.root.read(t, ACCOUNT));
      const id = here ? keyIdOf(here) : undefined;
      if (id === undefined || id === null) throw new SyncError('conflict', 'this account has no account key, so the new storage cannot be checked to hold it');
      if (!there || keyIdOf(there) !== id) throw new SyncError('conflict', 'the new storage does not hold this account');
      const theirs = new Map((await dst.withToken((t) => dst.root.list(t))).map((e) => [e.name, e]));
      const readBoth = (name: string) => Promise.all([src.withToken((t) => src.root.read(t, name)), dst.withToken((t) => dst.root.read(t, name))]);
      // The latest delete the new storage records for each document, by app folder and document name.
      const deletes = new Map<string, number>();
      for (const [name] of theirs) {
        const log = LOG.exec(name);
        if (!log) continue;
        const file = await dst.withToken((t) => dst.root.read(t, name));
        for (const line of file ? linesOf(file.bytes) : []) {
          const d = parseDelete(line);
          if (!d) continue;
          const key = `${log[1] ?? ''}${d.name}`;
          deletes.set(key, Math.max(d.deletedAt, deletes.get(key) ?? 0));
        }
      }
      // By content, not by time: an edit's time is when it was made, not when it reached this storage.
      const inNew = async (e: SyncRemoteEntry): Promise<boolean> => {
        if (e.name.startsWith('pairing/')) return true;
        const other = theirs.get(e.name);
        // A chunk's name is its content's hash. One the new storage lacks, appended late or since folded into a
        // snapshot there, is copied: a reader takes overlap between chunks and snapshots.
        if (CHUNK.test(e.name)) return other !== undefined || (await copy(e.name, null));
        if (!other) {
          if (LOG.test(e.name)) return copy(e.name, null);
          // The edit's time is taken from the opened file, not the listing, which a store could understate.
          const file = await src.withToken((t) => src.root.read(t, e.name));
          return !file || deletedThere(e.name, file.modifiedAt);
        }
        const [mine, theirsNow] = await readBoth(e.name);
        if (!mine) return true;
        if (!theirsNow) return deletedThere(e.name, mine.modifiedAt);
        if (same(mine.bytes, theirsNow.bytes)) return true;
        // A reader takes the latest delete per name, so a union loses none and brings back none.
        if (LOG.test(e.name)) return copy(e.name, theirsNow, unionOfLogs(theirsNow.bytes, mine.bytes), Math.max(mine.modifiedAt, theirsNow.modifiedAt));
        // As in a move, the new storage's copy wins a tie.
        return seconds(theirsNow.modifiedAt) >= seconds(mine.modifiedAt);
      };
      /** A document gone from the new storage is held there when the new storage records a delete no older than it. */
      const deletedThere = (file: string, modifiedAt: number): boolean => {
        const doc = /^(?:([^/]+)\/)?([^/]+)$/.exec(file);
        const name = doc?.[2] ? nameOf(doc[2]) : null;
        if (!doc || name === null) return false;
        const at = deletes.get(`${doc[1] ? `${doc[1]}/` : ''}${name}`);
        return at !== undefined && seconds(at) >= seconds(modifiedAt);
      };
      /** Puts a file the new storage lacks there, or the given bytes over its copy at `current`; false if it changed meanwhile. */
      const copy = async (name: string, current: SyncRemoteFile | null, bytes?: Uint8Array, at?: number): Promise<boolean> => {
        const file = bytes ? null : await src.withToken((t) => src.root.read(t, name));
        const body = bytes ?? file?.bytes;
        if (!body) return true;
        try {
          await dst.withToken((t) => dst.root.write(t, name, new Uint8Array(body), current?.rev ?? null, at ?? file?.modifiedAt ?? 0));
          return true;
        } catch (err) {
          if (err instanceof SyncError && err.code === 'conflict') return false;
          throw err;
        }
      };
      const doomed = entries.filter((e) => !keeps(e.name));
      let missing = 0;
      for (const e of doomed) if (!(await inNew(e))) missing++;
      if (missing > 0) throw new SyncError('conflict', `${missing} files in this storage are not in the new one`);
      // Anything written here while the check ran was not checked.
      const now = new Map((await src.withToken((t) => src.root.list(t))).map((e) => [e.name, e.rev]));
      const checked = new Map(doomed.map((e) => [e.name, e.rev]));
      for (const [name, rev] of now) if (!keeps(name) && checked.get(name) !== rev) throw new SyncError('conflict', 'this storage changed while it was being checked');
      let removed = 0;
      for (const e of doomed) {
        await src.withToken((t) => src.root.remove(t, e.name));
        removed++;
      }
      return { removed };
    }),
  );
}
