/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Automerge documents in the account folder: an automerge-repo storage adapter over per-device streams. */
import type { Sync } from './engine.js';
import { SyncError } from './types.js';
import type { SyncChunk, SyncChunkKind, SyncStreamOptions } from './streams.js';

/**
 * automerge-repo's storage key: an array of strings.
 * @public
 */
export type SyncStorageKey = string[];

/**
 * automerge-repo's `StorageAdapterInterface`, restated so keepwell needs no runtime dependency. Any adapter of that
 * interface fits here, such as `IndexedDBStorageAdapter` or `NodeFSStorageAdapter`.
 * @public
 */
export interface SyncStorageAdapter {
  /** The value at `key`, or undefined. */
  load(key: SyncStorageKey): Promise<Uint8Array | undefined>;
  /** Stores `data` at `key`. */
  save(key: SyncStorageKey, data: Uint8Array): Promise<void>;
  /** Removes the value at `key`. */
  remove(key: SyncStorageKey): Promise<void>;
  /** Every value whose key starts with `keyPrefix`. */
  loadRange(keyPrefix: SyncStorageKey): Promise<{ key: SyncStorageKey; data: Uint8Array | undefined }[]>;
  /** Removes every value whose key starts with `keyPrefix`. */
  removeRange(keyPrefix: SyncStorageKey): Promise<void>;
}

/**
 * Options for {@link automergeStorage}.
 * @public
 */
export interface SyncAutomergeOptions {
  /** This device's own storage. It holds every chunk, so documents open with no network, and is the source of truth. */
  readonly local: SyncStorageAdapter;
  /** Encrypts the chunks in the folder, as {@link SyncStreamOptions.key}; the same on every device. */
  readonly key?: Uint8Array;
  /**
   * Called with a failure reaching the folder. The adapter carries on from local storage and retries what it could
   * not upload on the next save or pull, so the host only shows it.
   */
  readonly onError?: (error: unknown) => void;
}

/**
 * An automerge-repo storage adapter that keeps documents in local storage and in the account folder. Pass it as the
 * `Repo`'s `storage`. Each device writes only its own chunks, named by their content, so two devices never write one
 * file and no clock orders anything; Automerge merges the chunks.
 * @public
 */
export interface SyncAutomergeStorage extends SyncStorageAdapter {
  /**
   * Uploads this device's waiting chunks of a document, then returns other devices' chunks of it that this device has
   * not seen, already stored locally. Apply each with `handle.update((d) => Automerge.loadIncremental(d, bytes))`.
   * Rejects when the folder cannot be reached. Deleting a document through the `Repo` removes this device's copy
   * only; the folder keeps it for other devices.
   */
  pull(documentId: string): Promise<Uint8Array[]>;
  /**
   * Uploads again, as this device's own, every chunk of a document this device holds that the folder lacks, and
   * resolves how many there were. With no `documentId`, it does so for every document this device holds. Call it when
   * this device joins an account in a storage it has not used before, as after the account moved ({@link moveAccount}):
   * chunks it uploaded to the old storage are not in the new one. A chunk another device's snapshot replaced, or one
   * another device resent, comes back too; that costs space, never content. A chunk this device no longer holds is
   * left out. Rejects when the folder cannot be reached.
   */
  resend(documentId?: string): Promise<number>;
}

const KINDS: readonly SyncChunkKind[] = ['incremental', 'snapshot'];
const INDEX = 'keepwell-index';
const STREAM = 'automerge:';

type Ref = { device: string; kind: SyncChunkKind; hash: string };
// A local chunk key, as a JSON string, to where it is in the folder; null while it waits to be uploaded.
type Index = { chunks: Record<string, Ref | null>; doomed: Ref[] };

const chunkKind = (key: SyncStorageKey): SyncChunkKind | null =>
  key.length === 3 && typeof key[0] === 'string' && key[0] !== '' && KINDS.includes(key[1] as SyncChunkKind) ? (key[1] as SyncChunkKind) : null;
const refId = (r: Ref): string => `${r.device}/${r.kind}/${r.hash}`;

/**
 * Makes an automerge-repo storage adapter over a {@link Sync}'s streams, one stream per document.
 * @public
 */
export function automergeStorage(sync: Sync, options: SyncAutomergeOptions): SyncAutomergeStorage {
  const { local, onError } = options;
  const streamOptions: SyncStreamOptions | undefined = options.key ? { key: options.key } : undefined;
  const streamOf = (documentId: string): string => `${STREAM}${documentId}`;
  const chunkOf = (documentId: string, r: Ref): SyncChunk => ({ stream: streamOf(documentId), device: r.device, kind: r.kind, hash: r.hash, modifiedAt: 0 });
  const indexKey = (documentId: string): SyncStorageKey => [INDEX, documentId];

  // One document's index is read, changed and written back by one call at a time.
  const locks = new Map<string, Promise<unknown>>();
  const locked = <T>(documentId: string, task: () => Promise<T>): Promise<T> => {
    const run = (locks.get(documentId) ?? Promise.resolve()).then(task);
    const tail = run.catch(() => undefined);
    locks.set(documentId, tail);
    void tail.then(() => {
      if (locks.get(documentId) === tail) locks.delete(documentId);
    });
    return run;
  };
  const readIndex = async (documentId: string): Promise<Index> => {
    const bytes = await local.load(indexKey(documentId));
    if (!bytes) return { chunks: {}, doomed: [] };
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<Index>;
    return { chunks: parsed.chunks ?? {}, doomed: parsed.doomed ?? [] };
  };
  const writeIndex = (documentId: string, index: Index): Promise<void> => local.save(indexKey(documentId), new TextEncoder().encode(JSON.stringify(index)));

  /**
   * Uploads the document's waiting chunks, then deletes the folder chunks its compaction replaced, once no snapshot is
   * left waiting: a chunk goes from the folder only after the snapshot that holds it is there.
   */
  const flush = async (documentId: string, index: Index): Promise<void> => {
    const stream = streamOf(documentId);
    for (const [id, ref] of Object.entries(index.chunks)) {
      if (ref !== null) continue;
      const key = JSON.parse(id) as SyncStorageKey;
      const data = await local.load(key);
      if (!data) {
        delete index.chunks[id];
        continue;
      }
      const written = chunkKind(key) === 'snapshot' ? await sync.writeSnapshot(stream, data, [], streamOptions) : (await sync.appendChunks(stream, [data], streamOptions))[0];
      if (!written) throw new SyncError('http', `${stream} took no chunk`);
      index.chunks[id] = { device: written.device, kind: written.kind, hash: written.hash };
      await writeIndex(documentId, index);
    }
    if (index.doomed.length === 0) return;
    await sync.removeChunks(index.doomed.map((r) => chunkOf(documentId, r)));
    index.doomed = [];
    await writeIndex(documentId, index);
  };
  const tryFlush = async (documentId: string, index: Index): Promise<void> => {
    try {
      await flush(documentId, index);
    } catch (error) {
      onError?.(error);
    }
  };

  /** Stores the folder chunks of a document this device has not seen, and returns their contents. */
  const fetchNew = async (documentId: string, index: Index): Promise<Uint8Array[]> => {
    const known = new Set(Object.values(index.chunks).flatMap((r) => (r ? [refId(r)] : [])));
    for (const r of index.doomed) known.add(refId(r));
    const fresh = (await sync.listChunks(streamOf(documentId))).filter((c) => !known.has(refId(c)));
    if (fresh.length === 0) return [];
    const contents = await sync.readChunks(fresh, streamOptions);
    const out: Uint8Array[] = [];
    for (const [i, chunk] of fresh.entries()) {
      const data = contents[i];
      // Deleted since the listing by a snapshot that holds it; the next pull finds that snapshot.
      if (!data) continue;
      const key = [documentId, chunk.kind, `${chunk.device}.${chunk.hash}`];
      await local.save(key, data);
      index.chunks[JSON.stringify(key)] = { device: chunk.device, kind: chunk.kind, hash: chunk.hash };
      out.push(data);
    }
    await writeIndex(documentId, index);
    return out;
  };

  const localOnly = (key: SyncStorageKey): boolean => chunkKind(key) === null;

  // Only a chunk this device still holds is queued: an empty slot would let flush remove the chunks it replaced.
  const resendOne = (documentId: string): Promise<number> =>
    locked(documentId, async () => {
      const index = await readIndex(documentId);
      const there = new Set((await sync.listChunks(streamOf(documentId))).map(refId));
      let missing = 0;
      for (const [id, ref] of Object.entries(index.chunks)) {
        if (ref === null || there.has(refId(ref)) || !(await local.load(JSON.parse(id) as SyncStorageKey))) continue;
        index.chunks[id] = null;
        missing++;
      }
      if (missing === 0) return 0;
      await writeIndex(documentId, index);
      await flush(documentId, index);
      return missing;
    });

  return {
    load: (key) => local.load(key),
    save: async (key, data) => {
      const kind = chunkKind(key);
      if (!kind) return local.save(key, data);
      const documentId = key[0] as string;
      await locked(documentId, async () => {
        await local.save(key, data);
        const index = await readIndex(documentId);
        const id = JSON.stringify(key);
        if (index.chunks[id] !== undefined) return;
        index.chunks[id] = null;
        await writeIndex(documentId, index);
        await tryFlush(documentId, index);
      });
    },
    remove: async (key) => {
      if (localOnly(key)) return local.remove(key);
      const documentId = key[0] as string;
      await locked(documentId, async () => {
        await local.remove(key);
        const index = await readIndex(documentId);
        const id = JSON.stringify(key);
        const ref = index.chunks[id];
        delete index.chunks[id];
        if (ref) index.doomed.push(ref);
        await writeIndex(documentId, index);
        // Only after the replacing snapshot is uploaded: a snapshot still waiting keeps every doomed chunk in the folder.
        if (!Object.values(index.chunks).some((r) => r === null)) await tryFlush(documentId, index);
      });
    },
    loadRange: async (prefix) => {
      const documentId = prefix[0];
      const kind = prefix[1];
      const chunks = typeof documentId === 'string' && documentId !== '' && documentId !== INDEX && (prefix.length === 1 || (prefix.length === 2 && KINDS.includes(kind as SyncChunkKind)));
      if (chunks) {
        await locked(documentId, async () => {
          const index = await readIndex(documentId);
          try {
            await fetchNew(documentId, index);
          } catch (error) {
            // Offline or signed out: the document opens from what this device holds.
            onError?.(error);
          }
        });
      }
      return local.loadRange(prefix);
    },
    // Deleting a document removes this device's copy only: other devices may still be building on the folder's chunks,
    // and a device that joins later needs them whole.
    removeRange: async (prefix) => {
      const documentId = prefix[0];
      if (typeof documentId !== 'string' || documentId === '' || documentId === INDEX) return local.removeRange(prefix);
      await locked(documentId, async () => {
        const index = await readIndex(documentId);
        for (const id of Object.keys(index.chunks)) {
          const key = JSON.parse(id) as SyncStorageKey;
          if (prefix.every((p, i) => key[i] === p)) delete index.chunks[id];
        }
        await local.removeRange(prefix);
        await writeIndex(documentId, index);
      });
    },
    pull: (documentId) =>
      locked(documentId, async () => {
        const index = await readIndex(documentId);
        await flush(documentId, index);
        return fetchNew(documentId, index);
      }),
    resend: async (documentId) => {
      if (documentId === undefined) {
        let total = 0;
        for (const { key } of await local.loadRange([INDEX])) if (typeof key[1] === 'string') total += await resendOne(key[1]);
        return total;
      }
      return resendOne(documentId);
    },
  };
}
