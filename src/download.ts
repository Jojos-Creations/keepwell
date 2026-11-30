/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Downloading a file version through several routes at once, such as the sender's device on the local network and
 * the account server. Every object is checked under the file key before it counts, so a route is trusted for nothing:
 * the first one that hands over a good object wins, and a download that started on one route finishes on another.
 */
import { openFileVersion, type SyncFileVersion } from './files.js';
import { openHead, type SyncFileHead } from './shares.js';
import { SyncError } from './types.js';

const ID = /^[0-9a-f]{32}$/;
const IN_FLIGHT = 3;
const POLL_MS = 2000;
/** A route that keeps failing is left alone for longer each time, up to this many times `retryMs`. */
const MAX_BACKOFF = 8;

/**
 * One place a file's objects can be read from.
 * @public
 */
export interface SyncFileRoute {
  /** A short name the app chooses, such as `nearby` or `web`, reported with progress. */
  readonly name: string;
  /**
   * Reads one object by its name relative to `files/<fileId>/`: its bytes, null when the route can be reached and
   * the object is not there, and a rejection when the route cannot be reached. `signal` aborts when the download no
   * longer wants the answer, so a route that can stop a transfer should. A {@link SyncFileReader} fits as it is.
   */
  readonly read: (object: string, options?: { readonly signal?: AbortSignal }) => Promise<Uint8Array | null>;
}

/**
 * How far a download has got. `doneBytes` and `doneChunks` count chunks written, those a resumed download was told
 * are done included.
 * @public
 */
export interface SyncDownloadProgress {
  /** Plaintext bytes written so far. */
  readonly doneBytes: number;
  /** The version's size in bytes. */
  readonly totalBytes: number;
  /** Chunks written so far, in no particular order. */
  readonly doneChunks: number;
  /** How many chunks the version has. */
  readonly totalChunks: number;
  /** The name of the route the latest chunk came through. */
  readonly route: string;
}

/**
 * Options for {@link downloadFile}.
 * @public
 */
export interface SyncDownloadOptions {
  /**
   * Stores `bytes` at `offset` of the file. Chunks arrive in no particular order, each exactly once, and only after
   * it opened under the file key. Up to three calls run at once, each for a different chunk, and the download waits
   * for every returned promise.
   */
  readonly write: (offset: number, bytes: Uint8Array) => Promise<void>;
  /** The version to download, 32 lowercase hex digits. Absent reads the file's head and takes the version it names. */
  readonly version?: string;
  /**
   * The chunks an earlier, interrupted download of the same `version` already wrote, as it reported them to
   * `onChunk`. They are not fetched again. Needs `version`, since a head may have moved to other content.
   */
  readonly done?: Iterable<number>;
  /**
   * The lowest head counter to accept when the head is read. A route that hands over an older head is treated as
   * one that failed, so a route cannot pass off an earlier version of the file as the current one. Default 0.
   */
  readonly minCounter?: number;
  /** Called with the head that was accepted, when one was read, so the app can keep its counter as a later `minCounter`. */
  readonly onHead?: (head: SyncFileHead) => void;
  /** Called with the version as soon as it is known, before any chunk, so the app can save it for a resume. */
  readonly onVersion?: (version: SyncFileVersion) => void;
  /** Called after chunk `n` is written, so the app can record it for a resume. */
  readonly onChunk?: (n: number) => void;
  /** Called after each chunk is written. */
  readonly onProgress?: (progress: SyncDownloadProgress) => void;
  /**
   * Called each time the download starts waiting for an object that a route says is not there yet, such as a chunk
   * the sender is still uploading: at most once for the head, once for the index and once for each chunk.
   */
  readonly onWaiting?: () => void;
  /** Stops the download, reads in progress included, rejecting with the signal's reason; what was written stays for a resume. */
  readonly signal?: AbortSignal;
  /** How long a route other than the last has to answer its first small request before the next route is used. Default 1500 ms. */
  readonly probeMs?: number;
  /** How long any route other than the last has to hand over one object. Default 30000 ms. */
  readonly readMs?: number;
  /** How long a route that failed is left alone before it is tried again; it grows up to eightfold while the route keeps failing. Default 15000 ms. */
  readonly retryMs?: number;
  /**
   * How long to keep asking for an object that no route hands over, whether the routes say it is not there or cannot
   * be reached, before giving up. Default 120000 ms; 0 gives up after asking every route once.
   */
  readonly waitMs?: number;
}

// The share is gone for everyone, so no other route should keep serving it.
const isFinal = (e: unknown) => e instanceof SyncError && (e.code === 'not-shared' || e.code === 'taken-down');
// Bytes that did not pass their check: asking the same route again would get the same bytes.
const isBad = (e: unknown) => e instanceof SyncError && e.code === 'unreadable';
const bad = (what: string) => new SyncError('unreadable', what);

const ABSENT = Symbol('absent');
type Read = (object: string) => Promise<Uint8Array | null>;
/** One try at an object on one route: its checked value, {@link ABSENT} when the route does not have it, or a rejection. */
type Attempt<T> = (read: Read) => Promise<T | typeof ABSENT>;
type Tried<T> = { value: T } | 'absent' | { error: unknown };

/**
 * Downloads one version of a file through `routes`, tried in the order given: put the fastest first, such as the
 * sender's device nearby, and the one that always works last, such as {@link SyncSharedFile.read}. Each chunk comes
 * from the first route that has it and is written once. A route that does not answer, fails or hands over bytes that
 * do not open under `fileKey` is left alone for a while and the next one used, so a download that began nearby
 * finishes over the web. An object no route has yet is waited for, since the sender may still be uploading it.
 *
 * Resolves the version once every chunk is written. Rejects with `unreadable` when an object stays missing past
 * `waitMs`, or as soon as every route has handed over bytes for it that do not pass; with `not-shared` or
 * `taken-down` as soon as a route reports the share is gone; and with whatever the last route rejected with when no
 * route can be reached. After the first failure nothing more is fetched or written.
 * @public
 */
export async function downloadFile(routes: readonly SyncFileRoute[], file: { readonly fileId: string; readonly fileKey: Uint8Array }, options: SyncDownloadOptions): Promise<SyncFileVersion> {
  const { fileId, fileKey } = file;
  const { write, signal, probeMs = 1500, readMs = 30_000, retryMs = 15_000, waitMs = 120_000, minCounter = 0 } = options;
  if (routes.length === 0) throw new TypeError('downloadFile needs at least one route');
  if (!ID.test(fileId)) throw new SyncError('invalid-name', 'a file id is 32 lowercase hex digits');
  if (options.version !== undefined && !ID.test(options.version)) throw new SyncError('invalid-name', 'a version is 32 lowercase hex digits');
  if (options.done !== undefined && options.version === undefined) throw new TypeError('`done` needs the `version` those chunks were written from');
  signal?.throwIfAborted();

  // Aborted by the caller's signal or by the first failure; every read and every wait ends with it.
  const stop = new AbortController();
  const onAbort = () => stop.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });

  const last = routes.length - 1;
  const state = routes.map(() => ({ downUntil: 0, fails: 0, probed: false }));
  type State = (typeof state)[number];
  const isDown = (i: number) => (state[i] as State).downUntil > Date.now();

  /** One object from one route, given up on at `ms` or when the download stops, whether or not the route heeds its signal. */
  const readVia = async (i: number, object: string, ms: number | null): Promise<Uint8Array | null> => {
    stop.signal.throwIfAborted();
    const route = routes[i] as SyncFileRoute;
    const ours = new AbortController();
    const ended = () => ours.abort(stop.signal.reason);
    stop.signal.addEventListener('abort', ended, { once: true });
    const timer = ms === null ? undefined : setTimeout(() => ours.abort(new SyncError('http', `route ${route.name} did not answer in ${ms} ms`)), ms);
    try {
      const task = route.read(object, { signal: ours.signal });
      // A read that lost the race still settles later; its rejection has been seen here.
      task.catch(() => {});
      return await Promise.race([task, new Promise<never>((_, reject) => ours.signal.addEventListener('abort', () => reject(ours.signal.reason), { once: true }))]);
    } finally {
      clearTimeout(timer);
      stop.signal.removeEventListener('abort', ended);
      // Tells a route still transferring that nobody is waiting for it.
      ours.abort();
    }
  };

  // The last route gets no deadline of its own: there is nothing to fall back to, and its reader has its own.
  const tryRoute = async <T>(i: number, attempt: Attempt<T>): Promise<Tried<T>> => {
    const s = state[i] as State;
    try {
      if (i < last && !s.probed) {
        // A whole chunk can take longer than a person should wait to learn the route is dead, so a small object goes first.
        await readVia(i, 'head', probeMs);
        s.probed = true;
      }
      const got = await attempt((object) => readVia(i, object, i < last ? readMs : null));
      s.fails = 0;
      return got === ABSENT ? 'absent' : { value: got };
    } catch (error) {
      if (stop.signal.aborted) throw stop.signal.reason;
      if (isFinal(error)) throw error;
      s.fails++;
      s.downUntil = Date.now() + retryMs * Math.min(MAX_BACKOFF, 2 ** (s.fails - 1));
      s.probed = false;
      return { error };
    }
  };

  const pause = (ms: number) =>
    new Promise<void>((resolve, reject) => {
      const stopped = () => {
        clearTimeout(timer);
        reject(stop.signal.reason);
      };
      const timer = setTimeout(() => {
        stop.signal.removeEventListener('abort', stopped);
        resolve();
      }, ms);
      stop.signal.addEventListener('abort', stopped, { once: true });
    });

  /** The object from the first route that has it, waiting while none does. */
  const fetch = async <T>(what: string, attempt: Attempt<T>): Promise<{ value: T; route: string }> => {
    const started = Date.now();
    let told = false;
    for (;;) {
      stop.signal.throwIfAborted();
      // The last pass asks every route, down or not: giving up while a route that may have the object went unasked
      // would fail a download that could finish. So does a pass with every route down, which has nothing else to try.
      const everyRoute = Date.now() - started >= waitMs || state.every((_, i) => isDown(i));
      let absent = false;
      let skipped = false;
      const failures: unknown[] = [];
      for (let i = 0; i < routes.length; i++) {
        if (!everyRoute && isDown(i)) {
          skipped = true;
          continue;
        }
        const got = await tryRoute(i, attempt);
        if (got === 'absent') absent = true;
        else if ('error' in got) failures.push(got.error);
        else return { value: got.value, route: (routes[i] as SyncFileRoute).name };
      }
      // Every route handed over bytes that do not pass, and asking again would get the same bytes.
      if (!skipped && !absent && failures.every(isBad)) throw failures.at(-1);
      if (everyRoute && Date.now() - started >= waitMs) {
        if (!absent && failures.length > 0) throw failures.at(-1);
        throw bad(`${what} of ${fileId} is on no route`);
      }
      if (absent && !told) {
        told = true;
        options.onWaiting?.();
      }
      await pause(Math.min(POLL_MS, Math.max(1, waitMs - (Date.now() - started))));
    }
  };

  try {
    let version = options.version;
    if (version === undefined) {
      const head = await fetch('the head', async (read) => {
        const bytes = await read('head');
        if (!bytes) return ABSENT;
        const opened = await openHead({ fileId, fileKey, bytes });
        if (!opened) throw bad(`the head of ${fileId} does not open under this file key`);
        if (opened.counter < minCounter) throw bad(`the head of ${fileId} is older than the one already seen`);
        return opened;
      });
      options.onHead?.(head.value);
      version = head.value.version;
    }
    const v = version;

    const { value: opened } = await fetch('the index', async (read) => {
      const bytes = await read(`${v}/index`);
      return bytes ? openFileVersion(bytes, fileId, fileKey, v) : ABSENT;
    });
    const { info } = opened;
    options.onVersion?.(info);

    const have = new Set<number>();
    for (const n of options.done ?? []) if (Number.isSafeInteger(n) && n >= 0 && n < info.chunks) have.add(n);
    const sizeOf = (n: number) => (n === info.chunks - 1 ? info.size - n * info.chunkBytes : info.chunkBytes);
    let doneBytes = 0;
    for (const n of have) doneBytes += sizeOf(n);
    let doneChunks = have.size;

    let next = 0;
    let failure: { error: unknown } | null = null;
    const worker = async () => {
      for (;;) {
        const n = next++;
        if (n >= info.chunks) return;
        if (have.has(n)) continue;
        try {
          const name = opened.nameOf(n);
          const got = await fetch(`chunk ${n}`, async (read) => {
            const bytes = await read(name);
            if (!bytes) return ABSENT;
            const plain = await opened.open(n, bytes);
            if (!plain) throw bad(`files/${fileId}/${name} does not hold the chunk the index names`);
            return plain;
          });
          stop.signal.throwIfAborted();
          await write(n * info.chunkBytes, got.value);
          have.add(n);
          doneBytes += got.value.length;
          doneChunks++;
          options.onChunk?.(n);
          options.onProgress?.({ doneBytes, totalBytes: info.size, doneChunks, totalChunks: info.chunks, route: got.route });
        } catch (error) {
          failure ??= { error };
          // The other workers stop asking and waiting at once, so the caller hears of the failure without delay.
          stop.abort(error);
          return;
        }
      }
    };
    // Every worker settles before the download rejects, so nothing is written after the caller hears it stopped.
    await Promise.all(Array.from({ length: Math.max(1, Math.min(IN_FLIGHT, info.chunks)) }, worker));
    if (failure) throw (failure as { error: unknown }).error;
    return info;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
