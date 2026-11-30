/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Per-device streams: append-only chunks and snapshots that only their writer creates, optionally encrypted. */
import { hex, utf8 } from './bytes.js';
import { isNewer, updateNeeded } from './formats.js';
import { SyncError, type SyncProvider, type SyncRemoteEntry } from './types.js';

const STREAMS = 'streams/';
// Reads in flight at once, as in a pull.
const READS = 4;
const HASH = /^[0-9a-f]{64}$/;
// "KWS" and the envelope version: 2 binds the writer's device folder, 1 does not and is only read.
const MAGIC = new Uint8Array([0x4b, 0x57, 0x53]);
const BOUND = 2;
const UNBOUND = 1;
const NONCE = 12;

/**
 * The longest folder name a stream may take, in characters after percent-encoding as a document name is, so that a
 * chunk's whole path stays within OneDrive's 400 characters.
 * @public
 */
export const SYNC_MAX_STREAM_NAME = 128;

/**
 * Which part of a stream a chunk is: an `incremental` change, or a `snapshot` that holds the chunks it replaced.
 * @public
 */
export type SyncChunkKind = 'incremental' | 'snapshot';

/**
 * One file of a stream. Its `hash` names its content, so the same content written twice is one chunk.
 * @public
 */
export interface SyncChunk {
  /** The stream the chunk belongs to. */
  readonly stream: string;
  /** The device folder the chunk is in: the writer's device id, lowercased. */
  readonly device: string;
  /** Whether it is a change or a snapshot. */
  readonly kind: SyncChunkKind;
  /** 64 lowercase hex digits: SHA-256 of the content, or HMAC-SHA-256 of it under the stream key when encrypted. */
  readonly hash: string;
  /** Epoch ms the chunk was written, by its writer's clock. */
  readonly modifiedAt: number;
}

/**
 * How a stream's chunks are stored. With a `key`, every chunk is encrypted with AES-256-GCM and named by an HMAC, so
 * the folder shows neither content nor content hashes; chunks of one stream must all use the same key.
 * @public
 */
export interface SyncStreamOptions {
  /** 32 random bytes, the same on every device that reads the stream. */
  readonly key?: Uint8Array;
}

export interface StreamDeps {
  readonly provider: SyncProvider;
  readonly withToken: <T>(task: (token: string) => Promise<T>) => Promise<T>;
  readonly serial: <T>(task: () => Promise<T>) => Promise<T>;
  readonly deviceId: () => Promise<string>;
  readonly fileOf: (name: string) => string;
  readonly now: () => number;
  /** Rejects with `moved` when the storage was moved away from; asked before anything is written. */
  readonly refuseIfMoved: () => Promise<void>;
}

type Keys = { seal: CryptoKey; name: CryptoKey };


/** The stream key's two subkeys, by HKDF-SHA-256 with an empty salt, so encryption and naming never share a key. */
export async function streamKeys(key: Uint8Array): Promise<Keys> {
  if (key.length !== 32) throw new TypeError(`a stream key is 32 bytes, not ${key.length}`);
  const ikm = await crypto.subtle.importKey('raw', new Uint8Array(key), 'HKDF', false, ['deriveKey']);
  const derive = (info: string, algorithm: AesKeyGenParams | HmacKeyGenParams, usages: KeyUsage[]) =>
    crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: utf8(info) }, ikm, algorithm, false, usages);
  return {
    seal: await derive('keepwell stream v1 seal', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']),
    name: await derive('keepwell stream v1 name', { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign']),
  };
}

async function chunkHash(bytes: Uint8Array, keys?: Keys): Promise<string> {
  const data = new Uint8Array(bytes);
  return hex(keys ? await crypto.subtle.sign('HMAC', keys.name, data) : await crypto.subtle.digest('SHA-256', data));
}

// The stream, kind and writer's device are bound as associated data, so a chunk copied into another stream, kind or
// device folder fails to open.
const aad = (stream: string, kind: SyncChunkKind, device: string | undefined): Uint8Array<ArrayBuffer> => utf8(device === undefined ? `${stream}\n${kind}` : `${stream}\n${kind}\n${device}`);
const HEADER = MAGIC.length + 1;

/** Seals a chunk for `device`'s folder; without a device, the version 1 envelope that older writers made. */
export async function seal(keys: Keys, stream: string, kind: SyncChunkKind, bytes: Uint8Array, nonce: Uint8Array, device?: string): Promise<Uint8Array<ArrayBuffer>> {
  const iv = new Uint8Array(nonce);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(stream, kind, device) }, keys.seal, new Uint8Array(bytes)));
  const out = new Uint8Array(HEADER + NONCE + body.length);
  out.set(MAGIC);
  out[MAGIC.length] = device === undefined ? UNBOUND : BOUND;
  out.set(iv, HEADER);
  out.set(body, HEADER + NONCE);
  return out;
}

async function open(keys: Keys, chunk: SyncChunk, bytes: Uint8Array): Promise<Uint8Array | null> {
  const version = bytes[MAGIC.length];
  if (bytes.length < HEADER + NONCE + 16 || MAGIC.some((b, i) => bytes[i] !== b) || (version !== BOUND && version !== UNBOUND)) return null;
  const iv = bytes.slice(HEADER, HEADER + NONCE);
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad(chunk.stream, chunk.kind, version === BOUND ? chunk.device : undefined) }, keys.seal, bytes.slice(HEADER + NONCE)));
  } catch {
    return null;
  }
}

export function streamsOf({ provider, withToken, serial, deviceId, fileOf, now, refuseIfMoved }: StreamDeps) {
  const folderOf = (stream: string): string => {
    if (stream === '') throw new SyncError('invalid-name', 'a stream needs a name');
    let file: string;
    try {
      file = fileOf(stream);
    } catch {
      throw new SyncError('invalid-name', 'a stream name holds a broken character (a lone UTF-16 surrogate)');
    }
    if (file.length > SYNC_MAX_STREAM_NAME) throw new SyncError('invalid-name', `${stream.slice(0, 64)}… is ${file.length} characters as a folder name, over ${SYNC_MAX_STREAM_NAME}`);
    return `${STREAMS}${file}/`;
  };
  const pathOf = (c: SyncChunk): string => `${folderOf(c.stream)}${c.device}/${c.kind}/${c.hash}`;
  const keysOf = (options?: SyncStreamOptions): Promise<Keys | undefined> => (options?.key ? streamKeys(options.key) : Promise.resolve(undefined));
  const me = async (): Promise<string> => (await deviceId()).toLowerCase();

  /** Encodes each content once, by its name, for this device's folder. */
  const prepare = async (stream: string, kind: SyncChunkKind, contents: readonly Uint8Array[], keys: Keys | undefined) => {
    const device = await me();
    const at = now();
    const out = new Map<string, { chunk: SyncChunk; bytes: Uint8Array<ArrayBuffer> }>();
    for (const content of contents) {
      const hash = await chunkHash(content, keys);
      const chunk: SyncChunk = { stream, device, kind, hash, modifiedAt: at };
      const bytes = keys ? await seal(keys, stream, kind, content, crypto.getRandomValues(new Uint8Array(NONCE)), device) : new Uint8Array(content);
      out.set(hash, { chunk, bytes });
    }
    return [...out.values()];
  };
  // A chunk's name is its content, so a file already at that name already holds it.
  const create = async (files: { chunk: SyncChunk; bytes: Uint8Array<ArrayBuffer> }[]) => {
    const named = files.map((f) => ({ name: pathOf(f.chunk), bytes: f.bytes, modifiedAt: f.chunk.modifiedAt }));
    if (named.length === 0) return;
    if (provider.writeNew) {
      const batch = provider.writeNew;
      await withToken((token) => batch(token, named));
      return;
    }
    for (const f of named) {
      try {
        await withToken((token) => provider.write(token, f.name, f.bytes, null, f.modifiedAt));
      } catch (e) {
        if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
      }
    }
  };
  const parse = (stream: string, folder: string, entry: SyncRemoteEntry): SyncChunk | null => {
    // Dropbox lowercases folder names in a listing, and a stream folder's percent-escapes are capitals.
    if (!entry.name.toLowerCase().startsWith(folder.toLowerCase())) return null;
    const [device, kind, hash, ...rest] = entry.name.slice(folder.length).split('/');
    if (rest.length > 0 || !device || (kind !== 'incremental' && kind !== 'snapshot') || !hash || !HASH.test(hash)) return null;
    return { stream, device: device.toLowerCase(), kind, hash, modifiedAt: entry.modifiedAt };
  };

  return {
    appendChunks: (stream: string, chunks: readonly Uint8Array[], options?: SyncStreamOptions): Promise<SyncChunk[]> =>
      serial(async () => {
        folderOf(stream);
        await refuseIfMoved();
        const files = await prepare(stream, 'incremental', chunks, await keysOf(options));
        await create(files);
        return files.map((f) => f.chunk);
      }),
    listStreams: (): Promise<string[]> =>
      serial(async () => {
        const names = new Set<string>();
        for (const e of await withToken((token) => provider.list(token))) {
          if (!e.name.toLowerCase().startsWith(STREAMS)) continue;
          const [folder = '', device, kind, hash, ...rest] = e.name.slice(STREAMS.length).split('/');
          if (rest.length > 0 || !device || (kind !== 'incremental' && kind !== 'snapshot') || !hash || !HASH.test(hash)) continue;
          try {
            // Escapes decode in either case, so a folder name Dropbox lowercased gives back the stream's own name.
            if (folder !== '') names.add(decodeURIComponent(folder));
          } catch {}
        }
        return [...names];
      }),
    listChunks: (stream: string): Promise<SyncChunk[]> =>
      serial(async () => {
        const folder = folderOf(stream);
        const entries = await withToken((token) => provider.list(token));
        return entries.flatMap((e) => parse(stream, folder, e) ?? []);
      }),
    readChunks: (chunks: readonly SyncChunk[], options?: SyncStreamOptions): Promise<(Uint8Array | null)[]> =>
      serial(async () => {
        const keys = await keysOf(options);
        const paths = chunks.map(pathOf);
        const out: (Uint8Array | null)[] = new Array(chunks.length).fill(null);
        let next = 0;
        let failure: { error: unknown } | null = null;
        const worker = async () => {
          while (next < chunks.length && !failure) {
            const i = next++;
            const chunk = chunks[i] as SyncChunk;
            try {
              const file = await withToken((token) => provider.read(token, paths[i] as string));
              if (!file) continue;
              const content = keys ? await open(keys, chunk, file.bytes) : file.bytes;
              // The name is checked as well as the cipher, so a damaged or swapped file is never handed over.
              const stated = file.bytes[MAGIC.length];
              if (keys && !content && MAGIC.every((b, at) => file.bytes[at] === b) && isNewer('stream-chunk', stated)) throw updateNeeded('stream-chunk', stated, paths[i] as string);
              if (!content || (await chunkHash(content, keys)) !== chunk.hash) throw new SyncError('unreadable', `${paths[i]} does not hold the chunk its name says, or the key is wrong`);
              out[i] = content;
            } catch (error) {
              failure ??= { error };
            }
          }
        };
        await Promise.all(Array.from({ length: Math.min(READS, chunks.length) }, worker));
        if (failure) throw (failure as { error: unknown }).error;
        return out;
      }),
    removeChunks: (chunks: readonly SyncChunk[]): Promise<void> =>
      serial(async () => {
        for (const chunk of chunks) {
          const path = pathOf(chunk);
          await withToken((token) => provider.remove(token, path));
        }
      }),
    writeSnapshot: (stream: string, snapshot: Uint8Array, replaces: readonly SyncChunk[], options?: SyncStreamOptions): Promise<SyncChunk> =>
      serial(async () => {
        folderOf(stream);
        for (const old of replaces) if (old.stream !== stream) throw new SyncError('invalid-name', `${old.hash} is a chunk of ${JSON.stringify(old.stream)}, not ${JSON.stringify(stream)}`);
        await refuseIfMoved();
        const files = await prepare(stream, 'snapshot', [snapshot], await keysOf(options));
        await create(files);
        const written = (files[0] as (typeof files)[number]).chunk;
        const keep = pathOf(written);
        // Only after the snapshot is saved, and only the chunks the caller loaded into it, so a chunk appended since stays.
        for (const old of replaces) {
          const path = pathOf(old);
          if (path !== keep) await withToken((token) => provider.remove(token, path));
        }
        return written;
      }),
  };
}
