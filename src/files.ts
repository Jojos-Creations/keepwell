/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Files: large content cut into chunks sealed under one file key, written one at a time and indexed when complete. */
import { fields, fromUtf8, hex, randomBytes, utf8 } from './bytes.js';
import { isNewer, updateNeeded } from './formats.js';
import { SyncError, type SyncProvider } from './types.js';

const FILES = 'files/';
const ID = /^[0-9a-f]{32}$/;
const ENVELOPE = 1;
const NONCE = 12;
const TAG_BYTES = 16;
const INDEX = 'index';
// Chunks in flight at once; each holds one chunk of plaintext and one of ciphertext in memory.
const IN_FLIGHT = 3;

/**
 * The chunk size {@link Sync.uploadFileVersion} uses unless told otherwise: 4 MiB, which stays within every store's
 * single-request limit (the home relay's 8 MB after base64 included).
 * @public
 */
export const SYNC_FILE_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * A source read a range at a time, such as another file version: `read(start, end)` resolves bytes `start` up to but
 * not including `end`, exactly `end - start` of them.
 * @public
 */
export interface SyncFileRangeSource {
  /** The size in bytes. */
  readonly size: number;
  /** Bytes `start` up to but not including `end`. */
  read(start: number, end: number): Promise<Uint8Array>;
}

/**
 * What a file version is read from: a whole byte array, a `Blob` (a browser `File` is one) or a
 * {@link SyncFileRangeSource}; the last two are read one chunk at a time, so the file is never held in memory whole.
 * @public
 */
export type SyncFileSource = Uint8Array | Blob | SyncFileRangeSource;

/**
 * How far an upload has got. `doneBytes` counts chunks already in the store, those a resumed upload found there
 * included.
 * @public
 */
export interface SyncFileProgress {
  /** Plaintext bytes stored so far. */
  readonly doneBytes: number;
  /** The source's size in bytes. */
  readonly totalBytes: number;
  /** Chunks stored so far, in no particular order. */
  readonly doneChunks: number;
  /** How many chunks the version will have. */
  readonly totalChunks: number;
}

/**
 * Options for {@link Sync.uploadFileVersion}.
 * @public
 */
export interface SyncFileUploadOptions {
  /**
   * The version to write, 32 lowercase hex digits. Pass the version an interrupted upload resolved or reported to
   * resume it: chunks already stored with the same content are not sent again. Absent starts a new random version.
   */
  readonly version?: string;
  /** Plaintext bytes per chunk, at least 64 KiB; {@link SYNC_FILE_CHUNK_BYTES} when absent. Ignored when resuming a version whose index exists. */
  readonly chunkBytes?: number;
  /** Called with the version as soon as it is chosen, before any chunk is sent, so the app can save it for a resume. */
  readonly onVersion?: (version: string) => void;
  /** Called after each chunk is stored or found stored. */
  readonly onProgress?: (progress: SyncFileProgress) => void;
  /** Stops between chunks, rejecting with the signal's reason; what is stored stays for a resume. */
  readonly signal?: AbortSignal;
}

/**
 * One complete file version, as its index describes it.
 * @public
 */
export interface SyncFileVersion {
  /** The file's id, 32 lowercase hex digits. */
  readonly fileId: string;
  /** The version's id, 32 lowercase hex digits. */
  readonly version: string;
  /** The plaintext size in bytes. */
  readonly size: number;
  /** Plaintext bytes in every chunk but the last. */
  readonly chunkBytes: number;
  /** How many chunks the version has. */
  readonly chunks: number;
}

/**
 * A version folder found in the store. `complete` is false for an upload that has not written its index yet, such as
 * one interrupted or still running on another device.
 * @public
 */
export interface SyncFileVersionEntry {
  /** The version's id, 32 lowercase hex digits. */
  readonly version: string;
  /** True once its index is stored. */
  readonly complete: boolean;
}

/**
 * Where a file version is read from: a function that resolves a file's bytes by its name relative to
 * `files/<fileId>/`, such as `<version>/index`, or null when it is not there. {@link Sync.readFileVersion} reads the
 * account's own store; a reader backed by a share lets someone the file is shared with use {@link readFileVersion}.
 * @public
 */
export type SyncFileReader = (name: string) => Promise<Uint8Array | null>;

/**
 * Options for reading a file version: which bytes, `start` up to but not including `end`. Only the chunks that hold
 * them are fetched.
 * @public
 */
export interface SyncFileReadOptions {
  /** The first byte, 0 when absent. */
  readonly start?: number;
  /** One past the last byte, the size when absent. */
  readonly end?: number;
}

type Keys = { seal: CryptoKey; tag: CryptoKey; keyId: string };
interface Index {
  v: 1;
  size: number;
  chunkSize: number;
  chunks: string[];
}


async function hkdfKey(fileKey: Uint8Array): Promise<CryptoKey> {
  if (fileKey.length !== 32) throw new TypeError(`a file key is 32 bytes, not ${fileKey.length}`);
  return crypto.subtle.importKey('raw', new Uint8Array(fileKey), 'HKDF', false, ['deriveKey', 'deriveBits']);
}
const info = (s: string) => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: utf8(s) });

/**
 * A file key's public id: 32 lowercase hex digits, the first 16 bytes of HKDF-SHA-256 of the key (empty salt, info
 * `keepwell file v1 id`). It names which key a file version is sealed under without revealing it.
 * @public
 */
export async function fileKeyId(fileKey: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.deriveBits(info('keepwell file v1 id'), await hkdfKey(fileKey), TAG_BYTES * 8));
}

async function keysOf(fileKey: Uint8Array): Promise<Keys> {
  const ikm = await hkdfKey(fileKey);
  return {
    seal: await crypto.subtle.deriveKey(info('keepwell file v1 chunk'), ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
    tag: await crypto.subtle.deriveKey(info('keepwell file v1 tag'), ikm, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']),
    keyId: await fileKeyId(fileKey),
  };
}

const checkId = (what: string, id: string) => {
  if (!ID.test(id)) throw new SyncError('invalid-name', `a ${what} is 32 lowercase hex digits, not ${JSON.stringify(id.slice(0, 40))}`);
};

// The chunk's position and plaintext, so a resumed upload knows a stored chunk holds exactly what it would send.
async function tagOf(keys: Keys, n: number, plain: Uint8Array): Promise<string> {
  const head = fields(n);
  const data = new Uint8Array(head.length + plain.length);
  data.set(head);
  data.set(plain, head.length);
  return hex((await crypto.subtle.sign('HMAC', keys.tag, data)).slice(0, TAG_BYTES));
}

async function sealWith(keys: Keys, plain: Uint8Array, aad: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const iv = randomBytes(NONCE);
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, keys.seal, new Uint8Array(plain)));
  const out = new Uint8Array(1 + NONCE + box.length);
  out[0] = ENVELOPE;
  out.set(iv, 1);
  out.set(box, 1 + NONCE);
  return out;
}

async function openWith(keys: Keys, bytes: Uint8Array, aad: Uint8Array<ArrayBuffer>): Promise<Uint8Array | null> {
  if (bytes.length < 1 + NONCE + 16 || bytes[0] !== ENVELOPE) return null;
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(bytes.subarray(1, 1 + NONCE)), additionalData: aad }, keys.seal, new Uint8Array(bytes.subarray(1 + NONCE))));
  } catch {
    return null;
  }
}

// Bound to the file, key, version, position and whether it ends the file, so the store cannot swap, reorder or cut chunks.
const chunkAad = (fileId: string, keys: Keys, version: string, n: number, last: boolean) => fields('chunk', fileId, keys.keyId, version, n, last ? 1 : 0);
const indexAad = (fileId: string, keys: Keys, version: string) => fields('index', fileId, keys.keyId, version);
const chunkName = (version: string, n: number, tag: string) => `${version}/${n}.${tag}`;

function parseIndex(bytes: Uint8Array): Index | null {
  try {
    const x = JSON.parse(fromUtf8(bytes)) as Index;
    const ok =
      x.v === 1 &&
      Number.isSafeInteger(x.size) &&
      x.size >= 0 &&
      Number.isSafeInteger(x.chunkSize) &&
      x.chunkSize > 0 &&
      Array.isArray(x.chunks) &&
      x.chunks.length === Math.ceil(x.size / x.chunkSize) &&
      x.chunks.every((t) => typeof t === 'string' && /^[0-9a-f]{32}$/.test(t));
    return ok ? x : null;
  } catch {
    return null;
  }
}

/** The `v` an index that did not parse states, for telling a newer format from damage. */
function indexVersion(bytes: Uint8Array): unknown {
  try {
    const x: unknown = JSON.parse(fromUtf8(bytes));
    return x !== null && typeof x === 'object' ? (x as { v?: unknown }).v : undefined;
  } catch {
    return undefined;
  }
}

async function openIndex(read: SyncFileReader, fileId: string, keys: Keys, version: string): Promise<Index | null> {
  const bytes = await read(`${version}/${INDEX}`);
  if (!bytes) return null;
  const plain = await openWith(keys, bytes, indexAad(fileId, keys, version));
  const index = plain && parseIndex(plain);
  if (!plain && isNewer('file', bytes[0])) throw updateNeeded('file', bytes[0], `${FILES}${fileId}/${version}/${INDEX}`);
  const stated = plain && !index ? indexVersion(plain) : undefined;
  if (isNewer('file', stated)) throw updateNeeded('file', stated, `${FILES}${fileId}/${version}/${INDEX}`);
  if (!index) throw new SyncError('unreadable', `${FILES}${fileId}/${version}/${INDEX} does not open under this file key`);
  return index;
}

const describe = (fileId: string, version: string, index: Index): SyncFileVersion => ({ fileId, version, size: index.size, chunkBytes: index.chunkSize, chunks: index.chunks.length });

/**
 * A complete file version's size and chunking, read through `read`; null when its index is not there (the version
 * does not exist or its upload has not finished). Rejects with `unreadable` when the index does not open under
 * `fileKey`.
 * @public
 */
export async function fileVersionInfo(read: SyncFileReader, fileId: string, fileKey: Uint8Array, version: string): Promise<SyncFileVersion | null> {
  checkId('file id', fileId);
  checkId('version', version);
  const index = await openIndex(read, fileId, await keysOf(fileKey), version);
  return index && describe(fileId, version, index);
}

/** One version's index, opened once, for a caller that fetches the chunks itself. */
export interface OpenedFileVersion {
  readonly info: SyncFileVersion;
  /** The name of chunk `n`, relative to `files/<fileId>/`. */
  nameOf(n: number): string;
  /** Chunk `n`'s plaintext, or null when `bytes` are not the chunk the index names. */
  open(n: number, bytes: Uint8Array): Promise<Uint8Array | null>;
}

/**
 * Opens a version's sealed index; rejects with `unreadable` when it does not open under `fileKey` for this file and
 * version. Each chunk is then checked against it without opening the index again.
 */
export async function openFileVersion(indexBytes: Uint8Array, fileId: string, fileKey: Uint8Array, version: string): Promise<OpenedFileVersion> {
  checkId('file id', fileId);
  checkId('version', version);
  const keys = await keysOf(fileKey);
  const index = (await openIndex(async () => indexBytes, fileId, keys, version)) as Index;
  const count = index.chunks.length;
  return {
    info: describe(fileId, version, index),
    nameOf: (n) => chunkName(version, n, index.chunks[n] as string),
    async open(n, bytes) {
      const plain = await openWith(keys, bytes, chunkAad(fileId, keys, version, n, n === count - 1));
      const expected = n === count - 1 ? index.size - n * index.chunkSize : index.chunkSize;
      return plain && plain.length === expected && (await tagOf(keys, n, plain)) === index.chunks[n] ? plain : null;
    },
  };
}

/**
 * Reads bytes of a complete file version through `read`, fetching only the chunks the range covers; null when the
 * version's index is not there. A range past the end is cut at the end. Rejects with `unreadable` when the index or a
 * chunk is missing, damaged, or not sealed under `fileKey` for this file and version.
 * @public
 */
export async function readFileVersion(read: SyncFileReader, fileId: string, fileKey: Uint8Array, version: string, options?: SyncFileReadOptions): Promise<Uint8Array | null> {
  checkId('file id', fileId);
  checkId('version', version);
  const keys = await keysOf(fileKey);
  const index = await openIndex(read, fileId, keys, version);
  if (!index) return null;
  const start = Math.max(0, Math.min(options?.start ?? 0, index.size));
  const end = Math.max(start, Math.min(options?.end ?? index.size, index.size));
  const out = new Uint8Array(end - start);
  if (end === start) return out;
  const first = Math.floor(start / index.chunkSize);
  const last = Math.floor((end - 1) / index.chunkSize);
  let next = first;
  const worker = async () => {
    while (next <= last) {
      const n = next++;
      const tag = index.chunks[n] as string;
      const name = chunkName(version, n, tag);
      const bytes = await read(name);
      const plain = bytes && (await openWith(keys, bytes, chunkAad(fileId, keys, version, n, n === index.chunks.length - 1)));
      const expected = n === index.chunks.length - 1 ? index.size - n * index.chunkSize : index.chunkSize;
      if (bytes && !plain && isNewer('file', bytes[0])) throw updateNeeded('file', bytes[0], `${FILES}${fileId}/${name}`);
      if (!plain || plain.length !== expected || (await tagOf(keys, n, plain)) !== tag) throw new SyncError('unreadable', `${FILES}${fileId}/${name} is missing or does not hold the chunk the index names`);
      const at = n * index.chunkSize;
      const from = Math.max(start, at) - at;
      const to = Math.min(end, at + plain.length) - at;
      out.set(plain.subarray(from, to), at + from - start);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, last - first + 1) }, worker));
  return out;
}

/** One version's objects, sealed from its source when asked for, as an upload of the same source would seal them. */
export interface VersionObjects {
  /** The sealed index, or null while the chunk tags are still being worked out; the first call starts that. */
  index(): Promise<Uint8Array | null>;
  /** The sealed chunk named `n.tag`, or null when there is no chunk `n` or its tag is not `tag`. */
  chunk(n: number, tag: string): Promise<Uint8Array | null>;
}

/**
 * Seals the objects of `version` from `source` on demand. A chunk's nonce differs from the uploaded copy's, which no
 * reader checks; its name and plaintext are the same, so a download can take some chunks from here and some from the store.
 */
export async function versionObjects(fileId: string, fileKey: Uint8Array, version: string, source: SyncFileSource, chunkSize: number): Promise<VersionObjects> {
  checkId('file id', fileId);
  checkId('version', version);
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 65_536) throw new TypeError(`a file chunk is at least 64 KiB, not ${chunkSize}`);
  const keys = await keysOf(fileKey);
  const size = sizeOf(source);
  const count = Math.ceil(size / chunkSize);
  const plainOf = async (n: number) => {
    const plain = await sliceOf(source, n * chunkSize, Math.min(size, (n + 1) * chunkSize));
    if (plain.length !== Math.min(chunkSize, size - n * chunkSize)) throw new SyncError('conflict', `the source of ${fileId} changed size`);
    return plain;
  };
  let tags: string[] | null = null;
  let failed: { error: unknown } | null = null;
  let started = false;
  return {
    async index() {
      // Never awaited here, so a slow source answers "not yet" rather than holding the request open.
      if (!started) {
        started = true;
        void (async () => {
        const out: string[] = [];
        for (let n = 0; n < count; n++) out.push(await tagOf(keys, n, await plainOf(n)));
          tags = out;
        })().catch((error: unknown) => {
          failed = { error };
        });
      }
      if (failed) {
        // The next ask reads the source again, since what failed may have been passing.
        const { error } = failed as { error: unknown };
        failed = null;
        started = false;
        throw error;
      }
      if (!tags) return null;
      return sealWith(keys, utf8(JSON.stringify({ v: 1, size, chunkSize, chunks: tags } satisfies Index)), indexAad(fileId, keys, version));
    },
    async chunk(n, tag) {
      if (!Number.isSafeInteger(n) || n < 0 || n >= count) return null;
      const plain = await plainOf(n);
      if ((await tagOf(keys, n, plain)) !== tag) return null;
      return sealWith(keys, plain, chunkAad(fileId, keys, version, n, n === count - 1));
    },
  };
}

export interface FileDeps {
  /** The provider at the account folder, so Files are one tree for every app. */
  readonly provider: SyncProvider;
  readonly withToken: <T>(task: (token: string) => Promise<T>) => Promise<T>;
  readonly now: () => number;
  /** Rejects with `moved` when the storage was moved away from; asked before a version is written. */
  readonly refuseIfMoved: () => Promise<void>;
}

const sizeOf = (source: SyncFileSource) => (source instanceof Uint8Array ? source.length : source.size);
const sliceOf = async (source: SyncFileSource, start: number, end: number): Promise<Uint8Array> => {
  if (source instanceof Uint8Array) return source.subarray(start, end);
  if ('read' in source) {
    const bytes = await source.read(start, end);
    // A short read would be stored as the version's content, so it is refused here.
    if (bytes.length !== end - start) throw new SyncError('unreadable', `the source gave ${bytes.length} bytes for ${start} to ${end}`);
    return bytes;
  }
  return new Uint8Array(await source.slice(start, end).arrayBuffer());
};

export function filesOf({ provider, withToken, now, refuseIfMoved }: FileDeps) {
  const folderOf = (fileId: string) => `${FILES}${fileId}/`;
  const reader =
    (fileId: string): SyncFileReader =>
    async (name) =>
      (await withToken((token) => provider.read(token, `${folderOf(fileId)}${name}`)))?.bytes ?? null;
  // Every name under the file's folder, relative to it.
  const namesIn = async (fileId: string): Promise<string[]> => {
    const folder = folderOf(fileId);
    const entries = await withToken((token) => provider.list(token));
    return entries.flatMap((e) => (e.name.startsWith(folder) ? [e.name.slice(folder.length)] : []));
  };
  const createOnly = async (name: string, bytes: Uint8Array<ArrayBuffer>): Promise<boolean> => {
    try {
      await withToken((token) => provider.write(token, name, bytes, null, now()));
      return true;
    } catch (e) {
      if (e instanceof SyncError && e.code === 'conflict') return false;
      throw e;
    }
  };

  // Dropbox refuses many single uploads at once as too many write operations.
  const inFlight = provider.id === 'dropbox' ? 1 : IN_FLIGHT;
  // Chunks a changed source left at an old tag are no part of the version. Best effort: the version is complete and
  // reads correctly without this, and the next upload of it sweeps again.
  const sweep = async (fileId: string, version: string, tags: readonly string[]) => {
    try {
      for (const name of await namesIn(fileId)) {
        if (!name.startsWith(`${version}/`)) continue;
        const [n, tag] = name.slice(version.length + 1).split('.');
        if (n === INDEX || tag === undefined || tags[Number(n)] === tag) continue;
        await withToken((token) => provider.remove(token, `${folderOf(fileId)}${name}`));
      }
    } catch {}
  };

  return {
    async uploadFileVersion(fileId: string, fileKey: Uint8Array, source: SyncFileSource, options?: SyncFileUploadOptions): Promise<SyncFileVersion> {
      checkId('file id', fileId);
      const version = options?.version ?? hex(randomBytes(16));
      checkId('version', version);
      const keys = await keysOf(fileKey);
      const signal = options?.signal;
      signal?.throwIfAborted();
      const read = reader(fileId);
      const size = sizeOf(source);
      const chunkOf = async (n: number, chunkSize: number) => {
        const plain = await sliceOf(source, n * chunkSize, Math.min(size, (n + 1) * chunkSize));
        if (plain.length !== Math.min(chunkSize, size - n * chunkSize)) throw new SyncError('conflict', `the source of ${fileId} changed size during the upload`);
        return plain;
      };
      const done = await openIndex(read, fileId, keys, version);
      if (done) {
        let same = done.size === size;
        for (let n = 0; same && n < done.chunks.length; n++) same = (await tagOf(keys, n, await chunkOf(n, done.chunkSize))) === done.chunks[n];
        if (!same) throw new SyncError('conflict', `version ${version} of ${fileId} is complete and holds other content`);
        await sweep(fileId, version, done.chunks);
        return describe(fileId, version, done);
      }
      await refuseIfMoved();
      const chunkSize = options?.chunkBytes ?? SYNC_FILE_CHUNK_BYTES;
      if (!Number.isSafeInteger(chunkSize) || chunkSize < 65_536) throw new TypeError(`a file chunk is at least 64 KiB, not ${chunkSize}`);
      options?.onVersion?.(version);
      const count = Math.ceil(size / chunkSize);
      const stored = new Set((await namesIn(fileId)).filter((n) => n.startsWith(`${version}/`)).map((n) => n.slice(version.length + 1)));
      const tags: string[] = new Array(count);
      let doneBytes = 0;
      let doneChunks = 0;
      let next = 0;
      let failure: { error: unknown } | null = null;
      const worker = async () => {
        while (next < count && !failure && !signal?.aborted) {
          const n = next++;
          try {
            const plain = await chunkOf(n, chunkSize);
            const tag = await tagOf(keys, n, plain);
            tags[n] = tag;
            const name = chunkName(version, n, tag);
            if (!stored.has(name.slice(version.length + 1))) {
              const sealed = await sealWith(keys, plain, chunkAad(fileId, keys, version, n, n === count - 1));
              // A taken name was written by an earlier try of this same upload, so it holds the same chunk.
              await createOnly(`${folderOf(fileId)}${name}`, sealed);
            }
            if (failure || signal?.aborted) return;
            doneBytes += plain.length;
            doneChunks++;
            options?.onProgress?.({ doneBytes, totalBytes: size, doneChunks, totalChunks: count });
          } catch (error) {
            failure ??= { error };
          }
        }
      };
      // Every worker settles before the upload rejects, so nothing is written after the caller hears it stopped.
      await Promise.all(Array.from({ length: Math.max(1, Math.min(inFlight, count)) }, worker));
      if (failure) throw (failure as { error: unknown }).error;
      signal?.throwIfAborted();
      const index: Index = { v: 1, size, chunkSize, chunks: tags };
      const sealed = await sealWith(keys, utf8(JSON.stringify(index)), indexAad(fileId, keys, version));
      if (!(await createOnly(`${folderOf(fileId)}${version}/${INDEX}`, sealed))) {
        const there = await openIndex(read, fileId, keys, version);
        if (!there || there.chunks.join() !== tags.join() || there.chunkSize !== chunkSize) throw new SyncError('conflict', `version ${version} of ${fileId} was completed with other content`);
      }
      await sweep(fileId, version, tags);
      return describe(fileId, version, index);
    },
    fileVersionInfo: (fileId: string, fileKey: Uint8Array, version: string) => fileVersionInfo(reader(fileId), fileId, fileKey, version),
    readFileVersion: (fileId: string, fileKey: Uint8Array, version: string, options?: SyncFileReadOptions) => readFileVersion(reader(fileId), fileId, fileKey, version, options),
    async listFileVersions(fileId: string): Promise<SyncFileVersionEntry[]> {
      checkId('file id', fileId);
      const found = new Map<string, boolean>();
      for (const name of await namesIn(fileId)) {
        const [version, rest] = name.split('/');
        if (!version || !ID.test(version) || rest === undefined) continue;
        found.set(version, (found.get(version) ?? false) || rest === INDEX);
      }
      return [...found].map(([version, complete]) => ({ version, complete }));
    },
    async listFiles(): Promise<string[]> {
      const ids = new Set<string>();
      for (const e of await withToken((token) => provider.list(token))) {
        if (!e.name.startsWith(FILES)) continue;
        const id = e.name.slice(FILES.length).split('/')[0] ?? '';
        if (ID.test(id)) ids.add(id);
      }
      return [...ids];
    },
    async removeFileVersion(fileId: string, version: string): Promise<void> {
      checkId('file id', fileId);
      checkId('version', version);
      // The index goes first, so a version half removed reads as incomplete rather than as damaged.
      const names = (await namesIn(fileId)).filter((n) => n.startsWith(`${version}/`)).sort((a, b) => (a.endsWith(`/${INDEX}`) ? -1 : b.endsWith(`/${INDEX}`) ? 1 : 0));
      for (const name of names) await withToken((token) => provider.remove(token, `${folderOf(fileId)}${name}`));
    },
  };
}
