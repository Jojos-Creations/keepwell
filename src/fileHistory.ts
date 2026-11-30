/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Older versions and deleted files, kept for a while. A history record beside each file lists its versions with the
 * time each stops being kept; a deleted file carries a mark and a time. Nothing is removed until a sweep finds the
 * time passed, so kept copies count toward the user's space until then.
 */
import { fields, fromUtf8, hkdf, utf8 } from './bytes.js';
import { type FilesFloors, rolledBack } from './filesFloors.js';
import { fileKeyId } from './files.js';
import type { SyncFileHead } from './shares.js';
import { isNewer, updateNeeded } from './formats.js';
import { SyncError, type SyncProvider } from './types.js';
import type { SyncFileSource, SyncFileUploadOptions, SyncFileVersion } from './files.js';

const FILE_ID = /^[0-9a-f]{32}$/;
const VERSION_ID = /^[0-9a-f]{32}$/;
const FORMAT = 1;
const NONCE = 12;
const DAY = 86_400_000;
const MAX_VERSIONS = 256;
// A version with no index whose newest object is this old is a save that stopped for good, not one in progress.
const ABANDONED_MS = DAY;
const MAX_BYTES = 128 * 1024;
const TRIES = 6;
const DEVICE_MAX = 64;

/**
 * How long, in days, a replaced version or a deleted file is kept unless the app says otherwise.
 * @public
 */
export const SYNC_FILE_KEEP_DAYS = 30;

/**
 * The lengths of time an app offers for keeping older versions and deleted files: 7, 30 and 90 days, or `null` for
 * as long as the user does not remove them.
 * @public
 */
export const SYNC_FILE_KEEP_OPTIONS: readonly (number | null)[] = Object.freeze([7, 30, 90, null]);

/**
 * How long to keep what a call puts aside: one of {@link SYNC_FILE_KEEP_OPTIONS}. `null` keeps it until the user
 * removes it; absent means {@link SYNC_FILE_KEEP_DAYS}.
 * @public
 */
export interface SyncFileKeepOptions {
  readonly keepDays?: number | null;
}

/**
 * One version of a file as its history lists it.
 * @public
 */
export interface SyncFileHistoryVersion {
  /** The version's id, 32 lowercase hex. */
  readonly version: string;
  /** When it was saved, in ms since 1970, by the writing device's clock. */
  readonly at: number;
  /** The plaintext size in bytes. */
  readonly size: number;
  /** The writing device's name, or null when the app gave none. */
  readonly device: string | null;
  /** True when the user chose to keep it for good: a sweep never removes it. */
  readonly kept: boolean;
  /** When a sweep may remove it, in ms since 1970; null for the current version, one kept for good and one kept without a limit. */
  readonly expires: number | null;
}

/**
 * A file's history: its versions, newest first, and whether it is deleted.
 * @public
 */
export interface SyncFileHistory {
  /** Higher on every change. */
  readonly counter: number;
  /** Every version the history knows, newest first. A version in the store that is not listed here is left alone by a sweep, except one this history dropped whose
   * removal failed, which goes with its deleted file. */
  readonly versions: readonly SyncFileHistoryVersion[];
  /** Set while the file is in Recently deleted: when it was deleted, and when a sweep may remove it (null when kept without a limit). */
  readonly deleted: { readonly at: number; readonly expires: number | null } | null;
}

/**
 * What a sweep did.
 * @public
 */
export interface SyncFileSweepResult {
  /** Versions removed from files that stay. */
  readonly removedVersions: number;
  /** Deleted files removed for good. */
  readonly purgedFiles: number;
  /** Plaintext bytes those held, so the app can say how much space came back. */
  readonly freedBytes: number;
  /** Ids of files the sweep could not finish; the next sweep tries them again. */
  readonly failed: readonly string[];
}

interface Record_ {
  /** Versions this change drops from the record; their files go once the record is stored. Never stored. */
  gone: string[];
  /** Versions the record dropped whose files may not have gone yet; a purge removes these even though nothing lists them. */
  pending: string[];
  /** The version the record last saw as current, so a save knows which copy to start the clock on. */
  current: string | null;
  counter: number;
  versions: SyncFileHistoryVersion[];
  deleted: { at: number; expires: number | null } | null;
}

export interface HistoryDeps {
  readonly provider: SyncProvider;
  readonly withToken: <T>(task: (token: string) => Promise<T>) => Promise<T>;
  readonly now: () => number;
  readonly refuseIfMoved: () => Promise<void>;
  /** What this device has seen of each history. */
  readonly floors: FilesFloors;
  readonly files: {
    uploadFileVersion(fileId: string, fileKey: Uint8Array, source: SyncFileSource, options?: SyncFileUploadOptions): Promise<SyncFileVersion>;
    fileVersionInfo(fileId: string, fileKey: Uint8Array, version: string): Promise<SyncFileVersion | null>;
    listFileVersions(fileId: string): Promise<{ version: string; complete: boolean }[]>;
    removeFileVersion(fileId: string, version: string): Promise<void>;
  };
  readonly heads: {
    fileHead(fileId: string, fileKey: Uint8Array): Promise<SyncFileHead | null>;
    setFileHead(fileId: string, fileKey: Uint8Array, version: string): Promise<SyncFileHead>;
  };
}

const checkId = (what: string, id: string) => {
  if (!FILE_ID.test(id)) throw new SyncError('invalid-name', `a ${what} is 32 lowercase hex digits, not ${JSON.stringify(id.slice(0, 40))}`);
};
const checkKey = (fileKey: Uint8Array) => {
  if (fileKey.length !== 32) throw new TypeError(`a file key is 32 bytes, not ${fileKey.length}`);
};

function keepMs(options: SyncFileKeepOptions | undefined): number | null {
  const days = options && 'keepDays' in options ? options.keepDays : SYNC_FILE_KEEP_DAYS;
  if (days === undefined) return SYNC_FILE_KEEP_DAYS * DAY;
  if (days === null) return null;
  if (!SYNC_FILE_KEEP_OPTIONS.includes(days)) throw new TypeError(`keepDays is one of 7, 30, 90 or null, not ${days}`);
  return days * DAY;
}

const aad = (fileId: string, keyId: string) => fields('history', FORMAT, fileId, keyId);
const aes = async (fileKey: Uint8Array) => crypto.subtle.importKey('raw', await hkdf(fileKey, 'keepwell file v1 history'), 'AES-GCM', false, ['encrypt', 'decrypt']);

const num = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

async function sealRecord(fileId: string, fileKey: Uint8Array, r: Record_): Promise<Uint8Array<ArrayBuffer>> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
  const body = utf8(JSON.stringify({ counter: r.counter, current: r.current, pending: r.pending, versions: r.versions, deleted: r.deleted }));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad(fileId, await fileKeyId(fileKey)) }, await aes(fileKey), new Uint8Array(body)));
  const out = new Uint8Array(1 + NONCE + sealed.length);
  if (out.length > MAX_BYTES) throw new SyncError('quota', `the history of ${fileId} would pass ${MAX_BYTES} bytes`);
  out[0] = FORMAT;
  out.set(nonce, 1);
  out.set(sealed, 1 + NONCE);
  return out;
}

async function openRecord(fileId: string, fileKey: Uint8Array, bytes: Uint8Array): Promise<Record_ | null> {
  if (bytes[0] !== FORMAT || bytes.length <= 1 + NONCE + 16 || bytes.length > MAX_BYTES) return null;
  let plain: Uint8Array;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(bytes.subarray(1, 1 + NONCE)), additionalData: aad(fileId, await fileKeyId(fileKey)) }, await aes(fileKey), new Uint8Array(bytes.subarray(1 + NONCE))));
  } catch {
    return null;
  }
  let x: { counter?: unknown; current?: unknown; pending?: unknown; versions?: unknown; deleted?: unknown };
  try {
    x = JSON.parse(fromUtf8(plain));
  } catch {
    return null;
  }
  if (!x || !Array.isArray(x.pending) || x.pending.length > MAX_VERSIONS || !x.pending.every((v) => typeof v === 'string' && VERSION_ID.test(v))) return null;
  if (x && x.current !== null && !(typeof x.current === 'string' && VERSION_ID.test(x.current))) return null;
  if (!x || !num(x.counter) || !Array.isArray(x.versions) || x.versions.length > MAX_VERSIONS) return null;
  const versions: SyncFileHistoryVersion[] = [];
  for (const v of x.versions as Record<string, unknown>[]) {
    if (!v || typeof v.version !== 'string' || !VERSION_ID.test(v.version) || !num(v.at) || !num(v.size) || typeof v.kept !== 'boolean') return null;
    if (v.device !== null && typeof v.device !== 'string') return null;
    if (v.expires !== null && !num(v.expires)) return null;
    versions.push({ version: v.version, at: v.at, size: v.size, device: v.device as string | null, kept: v.kept, expires: v.expires as number | null });
  }
  const d = x.deleted as { at?: unknown; expires?: unknown } | null;
  if (d !== null && (typeof d !== 'object' || !num(d.at) || (d.expires !== null && !num(d.expires)))) return null;
  return { gone: [], pending: x.pending as string[], current: x.current as string | null, versions, counter: x.counter, deleted: d === null ? null : { at: d.at as number, expires: d.expires as number | null } };
}

/** The Sync calls that keep older versions and deleted files. */
export function historyOf({ provider, withToken, now, refuseIfMoved, floors, files, heads }: HistoryDeps) {
  const nameOf = (fileId: string) => {
    checkId('file id', fileId);
    return `files/${fileId}/history`;
  };

  const read = async (fileId: string, fileKey: Uint8Array): Promise<{ record: Record_ | null; rev: string | null }> => {
    checkKey(fileKey);
    // The floor from before the read: one this device raised meanwhile, by a write of its own, is no rollback.
    const floor = await floors.seen('history', fileId);
    const file = await withToken((token) => provider.read(token, nameOf(fileId)));
    if (!file) return { record: null, rev: null };
    const record = await openRecord(fileId, fileKey, file.bytes);
    if (!record && isNewer('file-history', file.bytes[0])) throw updateNeeded('file-history', file.bytes[0], nameOf(fileId));
    if (!record) throw new SyncError('unreadable', `the history of ${fileId} is damaged or under another key`);
    // Before anything acts on it: a sweep on an older history could remove a file the user brought back.
    if (floor !== undefined && record.counter < floor) throw rolledBack(`the history of ${fileId}`);
    await floors.note('history', fileId, record.counter);
    await floors.save();
    return { record, rev: file.rev };
  };

  // Changes the record and stores it under the store's revision check, deciding again on a fresh read when another
  // device got in first. Files of versions the change dropped are removed only after the record no longer lists them.
  // The head is read again just before the record is stored and just before each file goes: a head another device set
  // onto a dropped version keeps that file, which the record then lists as pending until a purge finds it unheaded.
  // `carry` names versions to keep pending in this change, and `out.kept` returns every version this change kept instead of removing.
  const change = async <T>(fileId: string, fileKey: Uint8Array, apply: (r: Record_, at: number) => T | Promise<T>, carry: readonly string[] = [], out?: { kept: string[] }): Promise<T> => {
    await refuseIfMoved();
    for (let i = 0; ; i++) {
      const { record, rev } = await read(fileId, fileKey);
      const next: Record_ = record ? { gone: [], pending: record.pending, current: record.current, counter: record.counter, versions: [...record.versions], deleted: record.deleted } : { gone: [], pending: [], current: null, counter: 0, versions: [], deleted: null };
      const at = Math.floor(now());
      const result = await apply(next, at);
      next.counter = Math.max(next.counter + 1, ((await floors.seen('history', fileId)) ?? -1) + 1, at);
      const head = (await heads.fileHead(fileId, fileKey))?.version ?? null;
      const kept = new Set([...carry, ...next.gone.filter((v) => v === head)]);
      next.gone = next.gone.filter((v) => !kept.has(v));
      // Stored before any file goes, so a removal that fails leaves its version listed here for the next purge.
      // A leftover pushed out of the list must be gone first: removing it is idempotent, and a failure stops the change here.
      // The head is never evicted; the next oldest leftover goes in its place.
      const all = [...new Set([...next.pending, ...next.gone, ...kept])];
      const evicted = all.filter((v) => v !== head).slice(0, Math.max(0, all.length - MAX_VERSIONS));
      for (const version of evicted) await files.removeFileVersion(fileId, version);
      next.pending = all.filter((v) => !evicted.includes(v));
      const bytes = await sealRecord(fileId, fileKey, next);
      try {
        await withToken((token) => provider.write(token, nameOf(fileId), bytes, rev, at));
      } catch (e) {
        if (!(e instanceof SyncError && e.code === 'conflict') || i + 1 >= TRIES) throw e;
        continue;
      }
      const late: string[] = [];
      for (const version of next.gone) {
        if ((await heads.fileHead(fileId, fileKey))?.version === version) late.push(version);
        else await files.removeFileVersion(fileId, version);
      }
      await floors.note('history', fileId, next.counter);
      await floors.save();
      if (out) out.kept = [...kept, ...late];
      if (late.length > 0) await change<void>(fileId, fileKey, () => undefined, late);
      return result;
    }
  };

  const view = (r: Record_): SyncFileHistory => ({ counter: r.counter, versions: [...r.versions].sort((a, b) => b.at - a.at), deleted: r.deleted });

  // After the head is known: it is the current version, and the copies it replaced, the record's last current one and the
  // one the writer saw, start their clocks. Other copies with no time were kept without a limit and stay so.
  const settle = (r: Record_, head: string, before: string | null, at: number, ms: number | null) => {
    const replaced = new Set([r.current, before].filter((v): v is string => v !== null && v !== head));
    r.versions = r.versions.map((v) => {
      if (v.version === head) return { ...v, expires: null };
      if (replaced.has(v.version) && !v.kept) return { ...v, expires: ms === null ? null : at + ms };
      return v;
    });
    r.current = head;
  };

  // A file saved before histories existed has a current version no record lists; it joins the record when first touched.
  const adopt = async (fileId: string, fileKey: Uint8Array, head: SyncFileHead | null) => {
    const info = head ? await files.fileVersionInfo(fileId, fileKey, head.version) : null;
    return (r: Record_, at: number) => {
      if (info && !r.versions.some((v) => v.version === info.version)) r.versions.unshift({ version: info.version, at, size: info.size, device: null, kept: false, expires: null });
      r.current ??= info?.version ?? null;
    };
  };

  // Past the limit the oldest copy the user has not kept goes, even before its time; when every one is kept there is no room.
  const fit = (fileId: string, r: Record_, current: string | null) => {
    while (r.versions.length > MAX_VERSIONS) {
      let at = -1;
      for (let i = r.versions.length - 1; i >= 0; i--) {
        const v = r.versions[i];
        if (v && !v.kept && v.version !== current) {
          at = i;
          break;
        }
      }
      if (at < 0) throw new SyncError('quota', `${fileId} keeps ${MAX_VERSIONS} versions for good; remove one first`);
      const [gone] = r.versions.splice(at, 1);
      if (gone) r.gone.push(gone.version);
    }
  };

  const abandoned = async (fileId: string, versions: readonly { readonly version: string; readonly complete: boolean }[]): Promise<boolean> => {
    if (versions.some((v) => v.complete)) return false;
    const newest = new Map<string, number>();
    const folder = `files/${fileId}/`;
    for (const e of await withToken((token) => provider.list(token))) {
      if (!e.name.startsWith(folder)) continue;
      const version = e.name.slice(folder.length).split('/')[0] as string;
      newest.set(version, Math.max(newest.get(version) ?? 0, e.modifiedAt));
    }
    const at = now();
    return versions.every((v) => (newest.get(v.version) ?? Number.POSITIVE_INFINITY) + ABANDONED_MS <= at);
  };

  // Looks once more just before removing. A version or head that no record lists keeps the file: it may be a save in
  // progress, or a copy another build wrote. Only a version this record dropped itself (`pending`) is a leftover and
  // goes with the file; so does an unlisted version that has no index and has not been written to for a day, which is a
  // save that stopped for good. The record's own times are never read, since each device writes its own.
  const purge = async (fileId: string, fileKey: Uint8Array, dueAt: number | null): Promise<'gone' | 'kept' | 'busy'> => {
    const record = (await read(fileId, fileKey)).record;
    if (!record?.deleted || (dueAt !== null && (record.deleted.expires === null || record.deleted.expires > dueAt))) return 'kept';
    const known = new Set(record.versions.map((v) => v.version));
    const leftover = new Set(record.pending);
    const stored = await files.listFileVersions(fileId);
    const unlisted = stored.filter((v) => !known.has(v.version) && !leftover.has(v.version));
    if (unlisted.length > 0 && !(await abandoned(fileId, unlisted))) return 'busy';
    const head = await heads.fileHead(fileId, fileKey);
    if (head && !known.has(head.version)) return 'busy';
    for (const v of stored) await files.removeFileVersion(fileId, v.version);
    for (const name of ['head', 'card', 'history']) await withToken((token) => provider.remove(token, `files/${fileId}/${name}`));
    await floors.forget(fileId);
    await floors.save();
    return 'gone';
  };

  return {
    async fileHistory(fileId: string, fileKey: Uint8Array): Promise<SyncFileHistory | null> {
      const { record } = await read(fileId, fileKey);
      return record && view(record);
    },
    async saveFileVersion(fileId: string, fileKey: Uint8Array, source: SyncFileSource, options?: SyncFileUploadOptions & SyncFileKeepOptions & { readonly device?: string | null }): Promise<{ version: SyncFileVersion; head: SyncFileHead }> {
      checkId('file id', fileId);
      checkKey(fileKey);
      const ms = keepMs(options);
      const device = options?.device ?? null;
      if (device !== null && (typeof device !== 'string' || utf8(device).length > DEVICE_MAX * 2 || [...device].length > DEVICE_MAX || /[\p{Cc}\p{Cs}]/u.test(device))) throw new TypeError(`a device name is up to ${DEVICE_MAX} characters with no control character or lone surrogate`);
      // Read first, so a history this build cannot read or has no room in stops the save before anything moves.
      const { record } = await read(fileId, fileKey);
      if (record && record.versions.length >= MAX_VERSIONS && record.versions.every((v) => v.kept)) throw new SyncError('quota', `${fileId} keeps ${MAX_VERSIONS} versions for good; remove one first`);
      const before = await heads.fileHead(fileId, fileKey);
      const adoptBefore = await adopt(fileId, fileKey, before);
      const version = await files.uploadFileVersion(fileId, fileKey, source, options);
      const head = await heads.setFileHead(fileId, fileKey, version.version);
      await change(fileId, fileKey, async (r, at) => {
        adoptBefore(r, at);
        // The head as it is when the record is stored, since another device may have saved since this one moved it.
        const current = (await heads.fileHead(fileId, fileKey))?.version ?? head.version;
        // Another device may have recorded this version already, and has since decided its time.
        if (!r.versions.some((v) => v.version === version.version)) r.versions.unshift({ version: version.version, at, size: version.size, device, kept: false, expires: version.version === current || ms === null ? null : at + ms });
        // The file is back in use once someone saves into it.
        r.deleted = null;
        settle(r, current, before?.version ?? null, at, ms);
        fit(fileId, r, current);
      });
      return { version, head };
    },
    async keepFileVersion(fileId: string, fileKey: Uint8Array, version: string, keep: boolean, options?: SyncFileKeepOptions): Promise<void> {
      const ms = keepMs(options);
      await change(fileId, fileKey, async (r, at) => {
        if (!r.versions.some((v) => v.version === version)) throw new SyncError('not-stored', `${fileId} has no kept version ${version}`);
        const head = await heads.fileHead(fileId, fileKey);
        const current = head?.version === version;
        r.versions = r.versions.map((x) => (x.version === version ? { ...x, kept: keep, expires: keep || current || ms === null ? null : at + ms } : x));
      });
    },
    async deleteFileVersion(fileId: string, fileKey: Uint8Array, version: string): Promise<void> {
      await change(fileId, fileKey, async (r) => {
        const head = await heads.fileHead(fileId, fileKey);
        if (head?.version === version) throw new SyncError('conflict', 'the current version cannot be deleted; delete the file instead');
        if (!r.versions.some((v) => v.version === version)) throw new SyncError('not-stored', `${fileId} has no kept version ${version}`);
        r.versions = r.versions.filter((v) => v.version !== version);
        r.gone.push(version);
      });
    },
    async trashFile(fileId: string, fileKey: Uint8Array, options?: SyncFileKeepOptions): Promise<SyncFileHistory> {
      const ms = keepMs(options);
      const head = await heads.fileHead(fileId, fileKey);
      if (!head) throw new SyncError('conflict', `${fileId} has no current version to keep`);
      const adoptHead = await adopt(fileId, fileKey, head);
      return change(fileId, fileKey, (r, at) => {
        adoptHead(r, at);
        r.deleted = { at, expires: ms === null ? null : at + ms };
        fit(fileId, r, head.version);
        return view(r);
      });
    },
    async restoreFile(fileId: string, fileKey: Uint8Array): Promise<SyncFileHistory> {
      return change(fileId, fileKey, (r) => {
        if (!r.deleted) throw new SyncError('not-stored', `${fileId} is not in Recently deleted`);
        r.deleted = null;
        return view(r);
      });
    },
    async purgeFile(fileId: string, fileKey: Uint8Array): Promise<number> {
      // Decided on the record as it is when stored, so a save or restoreFile that got in first keeps the file.
      const size = await change(fileId, fileKey, (r) => {
        if (!r.deleted) throw new SyncError('conflict', `${fileId} is not in Recently deleted`);
        return r.versions.reduce((n, v) => n + v.size, 0);
      });
      const gone = await purge(fileId, fileKey, null);
      if (gone !== 'gone') throw new SyncError('conflict', gone === 'busy' ? `${fileId} holds a version or head its history does not list yet` : `${fileId} was brought back before it could be removed`);
      return size;
    },
    async sweepFiles(list: readonly { readonly fileId: string; readonly fileKey: Uint8Array }[]): Promise<SyncFileSweepResult> {
      let removedVersions = 0;
      let purgedFiles = 0;
      let freedBytes = 0;
      const failed: string[] = [];
      for (const { fileId, fileKey } of list) {
        try {
          if ((await read(fileId, fileKey)).record === null) continue;
          let due: SyncFileHistoryVersion[] = [];
          const out = { kept: [] as string[] };
          const result = await change(fileId, fileKey, async (r, at) => {
            // Every decision is on the record and head as they are when stored.
            if (r.deleted && r.deleted.expires !== null && r.deleted.expires <= at) {
              return { purge: true, versions: r.versions.length, bytes: r.versions.reduce((n, v) => n + v.size, 0) };
            }
            const head = await heads.fileHead(fileId, fileKey);
            due = r.versions.filter((v) => !v.kept && v.expires !== null && v.expires <= at && v.version !== head?.version);
            r.versions = r.versions.filter((v) => !due.includes(v));
            r.gone.push(...due.map((v) => v.version));
            return { purge: false, versions: due.length, bytes: due.reduce((n, v) => n + v.size, 0) };
          }, [], out);
          if (result.purge) {
            const gone = await purge(fileId, fileKey, Math.floor(now()));
            if (gone === 'busy') failed.push(fileId);
            if (gone !== 'gone') continue;
            purgedFiles++;
          } else {
            // A copy that became the head meanwhile was kept, so it is not counted as removed.
            const removed = due.filter((v) => !out.kept.includes(v.version));
            removedVersions += removed.length;
            freedBytes += removed.reduce((n, v) => n + v.size, 0);
            continue;
          }
          freedBytes += result.bytes;
        } catch (e) {
          if (e instanceof SyncError && (e.code === 'update-needed' || e.code === 'signed-out' || e.code === 'moved')) throw e;
          failed.push(fileId);
        }
      }
      return { removedVersions, purgedFiles, freedBytes, failed };
    },
  };
}
