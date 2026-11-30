/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Handoff: each device's current state for the others to offer, and items sent to one device, under the account key. */
import { b64url, fromB64url, fromUtf8, hex, randomBytes, utf8 } from './bytes.js';
import { internalsOf, type Sync } from './engine.js';
import type { SyncFileReadOptions, SyncFileSource, SyncFileUploadOptions } from './files.js';
import type { SyncChunk, SyncStreamOptions } from './streams.js';
import { isNewer, updateNeeded } from './formats.js';
import { SyncError, type SyncKv } from './types.js';

const NAME = /^[a-z0-9-]{1,32}$/;
const DEVICE = /^[a-z0-9_-]{1,64}$/;
const DAY = 86_400_000;
// A writer's clock more than this far ahead counts as now, as in conflicts, so a wrong clock cannot pin a state first.
const SKEW = 5 * 60_000;
const ID = /^[0-9a-f]{32}$/;
const MAX_ATTACHMENTS = 16;
const MAX_ATTACHMENT_NAME = 256;
const HANDLED_VERSION = 1;
// Per name. Past it the oldest are let go first, which only reopens those to a replay by the folder holder.
const MAX_HANDLED = 2048;

/**
 * Options for {@link handoff}.
 * @public
 */
export interface SyncHandoffOptions {
  /** Names this kind of state within the app, such as `tabs` or `playing`: 1 to 32 of `a-z`, `0-9` and `-`. */
  readonly name: string;
  /**
   * How long a state or a sent item counts, in ms; older ones are left out and removed by `prune`. Default 7 days.
   * This device remembers the items it handled for as long, so give one `name` the same value everywhere in the app.
   */
  readonly maxAgeMs?: number;
  /** The clock, in epoch ms. Default `Date.now`. */
  readonly now?: () => number;
  /**
   * Called with a state or item that could not be read, such as a damaged file, which is then left out so the rest
   * still shows. Errors reaching the folder reject the call instead.
   */
  readonly onError?: (error: unknown) => void;
}

/**
 * A file version to carry with a state or an item: it is stored with Files (see {@link Sync.uploadFileVersion}) and
 * the handoff carries only where it is and the key it opens with, inside the encrypted handoff.
 * @public
 */
export interface SyncHandoffAttachment {
  /** The file's id, 32 lowercase hex digits. */
  readonly fileId: string;
  /** The complete version to carry, 32 lowercase hex digits. */
  readonly version: string;
  /** The file key the version is sealed under, 32 bytes. It reaches the receiver only inside the encrypted handoff. */
  readonly fileKey: Uint8Array;
  /** A label for the receiver, up to 256 characters, such as the file's name. */
  readonly name?: string;
  /** The file's size in bytes, when the sender knows it, so the receiver can show it before reading. */
  readonly size?: number;
}

/**
 * A file that came with a state or an item, which this device can read although it never stored it.
 * @public
 */
export interface SyncHandoffFile extends SyncHandoffAttachment {
  /**
   * The file's bytes, all of them or `options.start` up to `options.end`, fetching only the chunks the range covers;
   * null when the version is no longer in the account's storage. Rejects with `unreadable` when it is damaged.
   */
  read(options?: SyncFileReadOptions): Promise<Uint8Array | null>;
}

/**
 * What to carry with a published state or a sent item.
 * @public
 */
export interface SyncHandoffPutOptions {
  /** Files to carry, at most 16, each stored first with {@link SyncHandoff.attach} or `uploadFileVersion`. */
  readonly attachments?: readonly SyncHandoffAttachment[];
}

/**
 * Another device's latest state.
 * @public
 */
export interface SyncHandoffState {
  /** The writer's device id, lowercased; match it to {@link SyncDevice.deviceId} without case for the device's name. */
  readonly deviceId: string;
  /** Epoch ms the writer published it, by its clock, never later than this device's clock plus five minutes. */
  readonly at: number;
  /** The bytes the writer published, unchanged. */
  readonly state: Uint8Array;
  /** The files the writer attached, in the order it gave them; empty when it attached none. */
  readonly attachments: readonly SyncHandoffFile[];
}

/**
 * An item another device sent to this one.
 * @public
 */
export interface SyncHandoffItem {
  /** The sender's device id, lowercased. */
  readonly from: string;
  /** Epoch ms the sender sent it, by its clock, never later than this device's clock plus five minutes. */
  readonly at: number;
  /** The bytes the sender sent, unchanged. */
  readonly item: Uint8Array;
  /** The files the sender attached, in the order it gave them; empty when it attached none. */
  readonly attachments: readonly SyncHandoffFile[];
  /** Where it is in the folder; pass the item to {@link SyncHandoff.done}. */
  readonly chunk: SyncChunk;
}

/**
 * Continuity between one account's devices. Everything is encrypted under a key from the account key, so only
 * paired devices read it, on every provider. Each call rejects with `not-paired` on a device without the key.
 * @public
 */
export interface SyncHandoff {
  /**
   * Replaces this device's state, such as its open tabs or what it is playing, which other devices then offer. With
   * `options.attachments` the other devices can read those files too; a device on an older keepwell leaves such a
   * state out and reports it as unreadable. Rejects with `invalid-name` for a malformed attachment.
   */
  publish(state: Uint8Array, options?: SyncHandoffPutOptions): Promise<void>;
  /**
   * Stores `source` as a new file, with a random id and key, for carrying in a state or an item, and resolves the
   * reference to pass as an attachment. keepwell removes the file nowhere: once the handoff is done, call
   * {@link Sync.removeFileVersion} with its id and version.
   */
  attach(source: SyncFileSource, options?: SyncFileUploadOptions & { readonly name?: string }): Promise<SyncHandoffAttachment>;
  /** Removes this device's state, so other devices stop offering it. */
  clear(): Promise<void>;
  /** Every other device's latest state that has not expired, newest first. */
  states(): Promise<SyncHandoffState[]>;
  /**
   * Sends an item, such as one tab, to one device by its id, with the files `options.attachments` names. Rejects with
   * `invalid-name` for a malformed id or attachment.
   */
  send(deviceId: string, item: Uint8Array, options?: SyncHandoffPutOptions): Promise<void>;
  /**
   * Items sent to this device that have not expired and are not done, oldest first. Rejects with `update-needed` when
   * a newer keepwell on this device wrote its record of handled items.
   */
  inbox(): Promise<SyncHandoffItem[]>;
  /**
   * Marks items as handled and removes them, so the inbox stops returning them. This device remembers each one, in
   * its own storage, until it expires, so the same item put back in the folder stays out of the inbox; signing out
   * forgets them. Rejects with `update-needed` as {@link SyncHandoff.inbox} does.
   */
  done(items: readonly SyncHandoffItem[]): Promise<void>;
  /** Removes expired states and items from every device, so the folder stays small. Call it now and then. */
  prune(): Promise<void>;
}

type Body = { at: number; payload: Uint8Array; files: SyncHandoffAttachment[] };

interface WireFile {
  f: string;
  v: string;
  k: string;
  n?: string;
  s?: number;
}

function checkAttachment(a: SyncHandoffAttachment): void {
  if (!ID.test(a.fileId) || !ID.test(a.version)) throw new SyncError('invalid-name', 'an attachment needs a file id and a version of 32 lowercase hex digits');
  if (a.fileKey.length !== 32) throw new SyncError('invalid-name', `an attachment's file key is 32 bytes, not ${a.fileKey.length}`);
  if (a.name !== undefined && (typeof a.name !== 'string' || a.name.length > MAX_ATTACHMENT_NAME)) throw new SyncError('invalid-name', `an attachment's name is a string of at most ${MAX_ATTACHMENT_NAME} characters`);
  if (a.size !== undefined && !(Number.isSafeInteger(a.size) && a.size >= 0)) throw new SyncError('invalid-name', 'an attachment size is a whole number of bytes');
}

// A 4-byte big-endian header length, the header as JSON, then the app's bytes. Without attachments the header is the
// original `v: 1`, so every older device still reads it; with them it is `v: 2`, which an older device refuses whole
// rather than showing a state whose files it cannot offer.
function encode(at: number, payload: Uint8Array, files: readonly SyncHandoffAttachment[] = []): Uint8Array {
  if (files.length > MAX_ATTACHMENTS) throw new SyncError('invalid-name', `a handoff carries at most ${MAX_ATTACHMENTS} attachments`);
  for (const f of files) checkAttachment(f);
  const wire: WireFile[] = files.map((f) => ({ f: f.fileId, v: f.version, k: b64url(f.fileKey), ...(f.name === undefined ? {} : { n: f.name }), ...(f.size === undefined ? {} : { s: f.size }) }));
  const header = utf8(JSON.stringify(files.length === 0 ? { v: 1, at } : { v: 2, at, att: wire }));
  const out = new Uint8Array(4 + header.length + payload.length);
  new DataView(out.buffer).setUint32(0, header.length);
  out.set(header, 4);
  out.set(payload, 4 + header.length);
  return out;
}

function decodeFiles(att: unknown): SyncHandoffAttachment[] | null {
  if (!Array.isArray(att) || att.length > MAX_ATTACHMENTS) return null;
  const out: SyncHandoffAttachment[] = [];
  for (const w of att as Partial<WireFile>[]) {
    if (typeof w?.f !== 'string' || typeof w.v !== 'string' || typeof w.k !== 'string') return null;
    try {
      const file: SyncHandoffAttachment = { fileId: w.f, version: w.v, fileKey: fromB64url(w.k), ...(w.n === undefined ? {} : { name: w.n }), ...(w.s === undefined ? {} : { size: w.s }) };
      checkAttachment(file);
      out.push(file);
    } catch {
      return null;
    }
  }
  return out;
}

/** The `v` a record that did not decode states, for telling a newer format from damage. */
export function statedVersion(bytes: Uint8Array): unknown {
  if (bytes.length < 4) return undefined;
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (4 + length > bytes.length) return undefined;
  try {
    const header: unknown = JSON.parse(fromUtf8(bytes.subarray(4, 4 + length)));
    return header !== null && typeof header === 'object' ? (header as { v?: unknown }).v : undefined;
  } catch {
    return undefined;
  }
}

export function decode(bytes: Uint8Array): Body | null {
  if (bytes.length < 4) return null;
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (4 + length > bytes.length) return null;
  try {
    const header = JSON.parse(fromUtf8(bytes.subarray(4, 4 + length))) as { v?: unknown; at?: unknown; att?: unknown };
    if ((header.v !== 1 && header.v !== 2) || typeof header.at !== 'number' || !Number.isFinite(header.at)) return null;
    const files = header.v === 2 ? decodeFiles(header.att) : [];
    if (!files) return null;
    return { at: header.at, payload: bytes.slice(4 + length), files };
  } catch {
    return null;
  }
}

// What this device handled, per handoff name: `<sender>/<chunk hash>` to the item's own `at`, so an entry is let go
// exactly when the item would expire. It is in the device's storage, beyond the folder holder's reach.
type Handled = Record<string, Record<string, number>>;

const handledQueues = new WeakMap<SyncKv, Promise<unknown>>();
const handledKey = (chunk: SyncChunk) => `${chunk.device}/${chunk.hash}`;
// The item's `at` as written, which `done` keeps: the one the inbox shows stops at the reader's clock plus five minutes.
const writtenAt = new WeakMap<SyncHandoffItem, number>();

function handledStore(sync: Sync): { kv: SyncKv; key: string } {
  const { kv, keys } = internalsOf(sync);
  return { kv, key: keys.handoffHandled };
}

async function readHandled(store: { kv: SyncKv; key: string }): Promise<Handled> {
  const text = await store.kv.get(store.key);
  if (!text) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {};
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const { v, names } = value as { v?: unknown; names?: unknown };
  if (isNewer('handoff-handled', v)) throw updateNeeded('handoff-handled', v, "this device's record of handled handoff items");
  if (v !== HANDLED_VERSION || !names || typeof names !== 'object' || Array.isArray(names)) return {};
  const out: Handled = {};
  for (const [name, entries] of Object.entries(names)) {
    if (!NAME.test(name) || !entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    const kept: Record<string, number> = {};
    for (const [k, at] of Object.entries(entries)) if (typeof at === 'number' && Number.isFinite(at)) kept[k] = at;
    out[name] = kept;
  }
  return out;
}

// One write at a time per storage, so two handoffs of one sync noting items at once drop neither.
function noteHandled(store: { kv: SyncKv; key: string }, name: string, items: readonly (readonly [string, number])[], cutoff: number): Promise<void> {
  const run = async () => {
    const all = await readHandled(store);
    const merged = Object.entries({ ...all[name], ...Object.fromEntries(items) })
      .filter(([, at]) => at >= cutoff)
      .sort((a, b) => b[1] - a[1])
      .slice(0, MAX_HANDLED);
    all[name] = Object.fromEntries(merged);
    await store.kv.set(store.key, JSON.stringify({ v: HANDLED_VERSION, names: all }));
  };
  const next = (handledQueues.get(store.kv) ?? Promise.resolve()).then(run, run);
  handledQueues.set(
    store.kv,
    next.catch(() => undefined),
  );
  return next;
}

async function handoffKey(accountKey: Uint8Array): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey('raw', new Uint8Array(accountKey), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: utf8('keepwell handoff v1') }, base, 256));
}

/**
 * Makes a {@link SyncHandoff} over a {@link Sync}'s streams: the stream `handoff:<name>` holds one snapshot per
 * device, and `handoff:<name>:to:<device>` holds what was sent to that device. Throws `invalid-name` at once for a
 * malformed `name`.
 * @public
 */
export function handoff(sync: Sync, options: SyncHandoffOptions): SyncHandoff {
  const { name, onError } = options;
  if (!NAME.test(name)) throw new SyncError('invalid-name', `${JSON.stringify(name.slice(0, 40))} is not 1 to 32 of a-z, 0-9 and -`);
  const maxAge = options.maxAgeMs ?? 7 * DAY;
  const now = options.now ?? Date.now;
  const stateStream = `handoff:${name}`;
  const inboxOf = (device: string) => `${stateStream}:to:${device}`;
  const keyed = async (): Promise<SyncStreamOptions> => ({ key: await handoffKey(await sync.accountKey()) });
  const me = async () => (await sync.deviceId()).toLowerCase();
  const fresh = (at: number, t: number) => at >= t - maxAge;
  const open = (files: readonly SyncHandoffAttachment[]): SyncHandoffFile[] =>
    files.map((f) => ({ ...f, read: (range) => sync.readFileVersion(f.fileId, f.fileKey, f.version, range) }));

  // Each chunk is read alone, so one damaged file leaves the rest readable.
  const readEach = async (chunks: SyncChunk[], streamOptions: SyncStreamOptions) => {
    const out: { chunk: SyncChunk; body: Body }[] = [];
    for (const chunk of chunks) {
      try {
        const [bytes] = await sync.readChunks([chunk], streamOptions);
        if (!bytes) continue;
        const body = decode(bytes);
        const stated = body ? undefined : statedVersion(bytes);
        if (isNewer('handoff', stated)) throw updateNeeded('handoff', stated, `${chunk.stream}/${chunk.device}/${chunk.hash}`);
        if (!body) throw new SyncError('unreadable', `${chunk.stream}/${chunk.device}/${chunk.hash} is not a handoff record`);
        out.push({ chunk, body });
      } catch (error) {
        if (!(error instanceof SyncError && (error.code === 'unreadable' || error.code === 'update-needed'))) throw error;
        onError?.(error);
      }
    }
    return out;
  };

  return {
    attach: async (source, uploadOptions) => {
      const { name, ...upload } = uploadOptions ?? {};
      const fileId = hex(randomBytes(16));
      const fileKey = randomBytes(32);
      const stored = await sync.uploadFileVersion(fileId, fileKey, source, upload);
      return { fileId, version: stored.version, fileKey, size: stored.size, ...(name === undefined ? {} : { name }) };
    },
    publish: async (state, putOptions) => {
      const streamOptions = await keyed();
      const written = await sync.writeSnapshot(stateStream, encode(now(), state, putOptions?.attachments), [], streamOptions);
      // Only this device's older states, and only once the new one is saved.
      const older = (await sync.listChunks(stateStream)).filter((c) => c.device === written.device && c.hash !== written.hash);
      await sync.removeChunks(older);
    },
    clear: async () => {
      await keyed();
      const device = await me();
      await sync.removeChunks((await sync.listChunks(stateStream)).filter((c) => c.device === device));
    },
    states: async () => {
      const streamOptions = await keyed();
      const device = await me();
      const latest = new Map<string, SyncChunk>();
      for (const c of await sync.listChunks(stateStream)) {
        if (c.device === device) continue;
        const seen = latest.get(c.device);
        if (!seen || c.modifiedAt > seen.modifiedAt) latest.set(c.device, c);
      }
      const t = now();
      return (await readEach([...latest.values()], streamOptions))
        .map(({ chunk, body }) => ({ deviceId: chunk.device, at: Math.min(body.at, t + SKEW), state: body.payload, attachments: open(body.files) }))
        .filter((s) => fresh(s.at, t))
        .sort((a, b) => b.at - a.at);
    },
    send: async (deviceId, item, putOptions) => {
      const target = deviceId.toLowerCase();
      if (!DEVICE.test(target)) throw new SyncError('invalid-name', `${JSON.stringify(deviceId.slice(0, 40))} is not a device id`);
      await sync.appendChunks(inboxOf(target), [encode(now(), item, putOptions?.attachments)], await keyed());
    },
    inbox: async () => {
      const streamOptions = await keyed();
      const handled = (await readHandled(handledStore(sync)))[name] ?? {};
      const t = now();
      const listed = (await sync.listChunks(inboxOf(await me()))).filter((c) => !Object.hasOwn(handled, handledKey(c)));
      return (await readEach(listed, streamOptions))
        .filter(({ body }) => fresh(body.at, t))
        .map(({ chunk, body }) => {
          const item: SyncHandoffItem = { from: chunk.device, at: Math.min(body.at, t + SKEW), item: body.payload, attachments: open(body.files), chunk };
          writtenAt.set(item, body.at);
          return item;
        })
        .sort((a, b) => a.at - b.at);
    },
    done: async (items) => {
      if (items.length === 0) return;
      // Noted before the removal, so an item stays handled even when removing it fails or it comes back.
      await noteHandled(
        handledStore(sync),
        name,
        items.map((i) => [handledKey(i.chunk), writtenAt.get(i) ?? i.at] as const),
        now() - maxAge,
      );
      await sync.removeChunks(items.map((i) => i.chunk));
    },
    prune: async () => {
      await keyed();
      const cutoff = now() - maxAge;
      const streams = (await sync.listStreams()).filter((s) => s === stateStream || s.startsWith(`${stateStream}:to:`));
      for (const stream of streams) await sync.removeChunks((await sync.listChunks(stream)).filter((c) => c.modifiedAt < cutoff));
    },
  };
}
