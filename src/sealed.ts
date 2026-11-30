/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Sealing for a store that holds the account but must never read it: every name and body under the account key. */
import { gcmsiv } from '@noble/ciphers/aes.js';
import { b64url, fields, fromB64url, hkdf, utf8 } from './bytes.js';
import { isNewer, updateNeeded } from './formats.js';
import { SyncError, type SyncProvider, type SyncRemoteEntry } from './types.js';

// What a device reads before it holds the key stays clear; each is already built to be safe in the open. Files are
// sealed under their own file key and stay clear so the server can serve one file's folder to whoever it is shared with.
// The Files list is sealed under the Files key, and its path stays clear so a session that holds that key and not the
// account key can reach it.
const CLEAR = /^(keys\/account\.json|keys\/recovery\.sealed|keys\/retired\/[0-9a-f]{32}\.json|keys\/handover\/[0-9a-f]{32}\/[a-z0-9_-]{1,64}\.json|pairing\/(invite-)?[0-9a-f]{16}\.(req|grant)|keys\/files-key\.json|files-list\/[0-9a-f]{32}|files\/[0-9a-f]{32}\/(head|[0-9a-f]{32}\/(index|\d{1,9}\.[0-9a-f]{32})))$/;
const FILES = /^(files\/[0-9a-f]{32}\/|files-list\/[0-9a-f]{32}$)/;

/** True for a path a sealed store keeps under its own name with its body unchanged. */
export const isClearPath = (name: string): boolean => CLEAR.test(name);

/**
 * True for a Files path. Files are sealed under their own keys, not the account key, so a rotation neither moves nor
 * removes them.
 */
export const isFilesPath = (name: string): boolean => FILES.test(name) && CLEAR.test(name);
// Names are padded to a multiple of this, so a sealed name shows its length only roughly.
const NAME_BLOCK = 32;
const NAME_VERSION = 2;
// AES-GCM-SIV is deterministic under one nonce, which is what lets equal paths share a name.
const NAME_NONCE = new Uint8Array(12);
// Decoded name lengths: a padded path plus the tag is 16 more than a multiple of 32; a 0.4 name adds a 12-byte IV.
const LEGACY_NAME_REMAINDER = 28;
const VERSION = 1;
// A body with a counter. Byte 2 is the marker a rotation leaves under a retired key's name.
const COUNTED = 3;
const COUNTED_HEADER = 1 + 8 + 12;
const MARK = 2;
// A document under a 0.4 name in each app folder, whose body is the marker, so a 0.4 client fails closed with
// `unreadable` instead of reading the account as empty. No document name encodes to it, since spaces always encode.
const UPGRADE_MARK = 'UPGRADE KEEPWELL';

/**
 * What a device remembers of each sealed path: the highest counter it has read or written there, kept with the
 * sign-in, so a store that hands back an older body is caught.
 */
export interface SealMemory {
  seen(path: string): Promise<number | undefined>;
  note(path: string, counter: number): Promise<void>;
  readonly now: () => number;
  /** How long a delete stays known; a counter older than this may belong to a file whose delete was pruned unread. */
  readonly forgetAfterMs: number;
}

interface SealKeys {
  readonly name: Uint8Array;
  readonly body: CryptoKey;
  /** The 0.4 name keys, kept only to find and rename files a 0.4 client wrote. */
  readonly legacy: { readonly iv: CryptoKey; readonly name: CryptoKey };
}


export async function sealKeysOf(accountKey: Uint8Array): Promise<SealKeys> {
  const aes = async (info: string) => crypto.subtle.importKey('raw', await hkdf(accountKey, info), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return {
    name: await hkdf(accountKey, 'keepwell sealed v2 name'),
    body: await aes('keepwell sealed v1 body'),
    legacy: {
      iv: await crypto.subtle.importKey('raw', await hkdf(accountKey, 'keepwell sealed v1 name iv'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
      name: await aes('keepwell sealed v1 name'),
    },
  };
}


function padPath(path: string): Uint8Array<ArrayBuffer> {
  const raw = utf8(path);
  const padded = new Uint8Array(Math.ceil((raw.length + 1) / NAME_BLOCK) * NAME_BLOCK);
  padded.set(raw);
  padded[raw.length] = 0x80;
  return padded;
}

function unpadPath(padded: Uint8Array): string | null {
  const end = padded.lastIndexOf(0x80);
  if (end < 0 || padded.subarray(end + 1).some((b) => b !== 0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(padded.subarray(0, end));
  } catch {
    return null;
  }
}

/**
 * The store's name for a path: AES-GCM-SIV under one fixed nonce, so it is deterministic and a read or write finds
 * the file without a listing, and opened again by `openName`.
 */
export async function sealName(keys: SealKeys, path: string): Promise<string> {
  return b64url(gcmsiv(keys.name, NAME_NONCE, fields('name', NAME_VERSION)).encrypt(padPath(path)));
}

/** The name a 0.4 client gave a path: an IV that is a MAC of the padded path, then AES-GCM under it. */
export async function legacySealName(keys: SealKeys, path: string): Promise<string> {
  const padded = padPath(path);
  const iv = new Uint8Array(await crypto.subtle.sign('HMAC', keys.legacy.iv, padded)).slice(0, 12);
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: fields('name', 1) }, keys.legacy.name, padded));
  const out = new Uint8Array(iv.length + box.length);
  out.set(iv);
  out.set(box, iv.length);
  return b64url(out);
}

/** The path a sealed name stands for and whether a 0.4 client named it, or null for a name this key did not seal. */
export async function openName(keys: SealKeys, sealed: string): Promise<{ path: string; legacy: boolean } | null> {
  try {
    const bytes = fromB64url(sealed);
    if (bytes.length % NAME_BLOCK === LEGACY_NAME_REMAINDER) {
      const padded = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: fields('name', 1) }, keys.legacy.name, bytes.slice(12)));
      const path = unpadPath(padded);
      return path === null ? null : { path, legacy: true };
    }
    const path = unpadPath(gcmsiv(keys.name, NAME_NONCE, fields('name', NAME_VERSION)).decrypt(bytes));
    return path === null ? null : { path, legacy: false };
  } catch {
    return null;
  }
}

// The path, edit time and counter are bound to the body, so the store cannot move a body to another name, restamp
// it, or give it a higher counter than it was written with.
const bodyAad = (path: string, modifiedAt: number, counter?: number) => (counter === undefined ? fields('body', VERSION, path, modifiedAt) : fields('body', COUNTED, path, modifiedAt, counter));

/** Seals a body for `path`. `fixedNonce` is only for the spec vectors; a fresh nonce is made otherwise. */
export async function sealBody(keys: SealKeys, path: string, bytes: Uint8Array, modifiedAt: number, counter = 0, fixedNonce?: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isSafeInteger(counter) || counter < 0) throw new TypeError(`a sealed body's counter is a whole number, not ${counter}`);
  const nonce = fixedNonce ? new Uint8Array(fixedNonce) : crypto.getRandomValues(new Uint8Array(12));
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: bodyAad(path, modifiedAt, counter) }, keys.body, new Uint8Array(bytes)));
  const out = new Uint8Array(COUNTED_HEADER + box.length);
  out[0] = COUNTED;
  new DataView(out.buffer).setBigUint64(1, BigInt(counter));
  out.set(nonce, 9);
  out.set(box, COUNTED_HEADER);
  return out;
}

/** The body's bytes and its counter, which is undefined for a body sealed before counters; null when it does not open. */
export async function openBody(keys: SealKeys, path: string, bytes: Uint8Array, modifiedAt: number): Promise<{ bytes: Uint8Array; counter: number | undefined } | null> {
  const hasCounter = bytes[0] === COUNTED;
  if (!hasCounter && bytes[0] !== VERSION) return null;
  const header = hasCounter ? COUNTED_HEADER : 13;
  if (bytes.length < header + 16) return null;
  const counter = hasCounter ? Number(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(1)) : undefined;
  if (counter !== undefined && !Number.isSafeInteger(counter)) return null;
  try {
    const opened = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(bytes.subarray(header - 12, header)), additionalData: bodyAad(path, modifiedAt, counter) }, keys.body, new Uint8Array(bytes.subarray(header)));
    return { bytes: new Uint8Array(opened), counter };
  } catch {
    return null;
  }
}

// A stream chunk is named by its content and written once, so an older copy of it is the same bytes.
const CHUNK = /^([^/]+\/)?streams\/[^/]+\/[^/]+\/(incremental|snapshot)\/[0-9a-f]{64}$/;
const counted = (path: string) => !CHUNK.test(path);

/**
 * A provider that seals what it passes to `raw`, which holds one flat namespace for the whole account: the app
 * folder becomes part of each sealed path, so the store learns neither which apps there are nor any file's name.
 * `accountKey` rejects with `not-paired` on a device without the key.
 */
export function sealedProvider(raw: SyncProvider, accountKey: () => Promise<Uint8Array>, folder: string | undefined = raw.folder, memory?: SealMemory): SyncProvider {
  let cached: { key: Uint8Array; keys: Promise<SealKeys> } | null = null;
  const keys = async (): Promise<SealKeys> => {
    const key = await accountKey();
    if (!cached || cached.key.length !== key.length || cached.key.some((b, i) => b !== key[i])) cached = { key: key.slice(), keys: sealKeysOf(key) };
    return cached.keys;
  };
  const clear = (name: string) => folder === undefined && CLEAR.test(name);
  const pathOf = (name: string) => (folder === undefined ? name : `${folder}/${name}`);
  const unreadable = (name: string) => new SyncError('unreadable', `${pathOf(name)} in the store was not sealed with this account key`);
  const toRaw = async (name: string) => (clear(name) ? name : sealName(await keys(), pathOf(name)));
  // Above every counter this device has seen for the path, and above the writer's clock, so a device that never read
  // the file, or lost its memory of it, still writes above what other devices hold.
  const counterFor = async (name: string) => {
    const path = pathOf(name);
    if (!memory || !counted(path)) return 0;
    return Math.max(((await memory.seen(path)) ?? 0) + 1, Math.floor(memory.now()));
  };
  const seal = async (name: string, bytes: Uint8Array<ArrayBuffer>, modifiedAt: number, counter: number) => (clear(name) ? bytes : sealBody(await keys(), pathOf(name), bytes, modifiedAt, counter));
  const remember = async (name: string, counter: number) => {
    if (memory && counter > 0 && !clear(name)) await memory.note(pathOf(name), counter);
  };
  // Set once a listing under the key finds no 0.4 names, so reads and removes stop looking for them.
  let legacyGone = false;
  /**
   * Moves a file a 0.4 client named to its current name. The body is bound to the path, not the name, so its bytes
   * move unchanged. When the current name is already taken, the later edit stays there.
   */
  const rename = async (token: string, k: SealKeys, from: string, path: string) => {
    const file = await raw.read(token, from);
    if (!file) return;
    const to = await sealName(k, path);
    try {
      await raw.write(token, to, new Uint8Array(file.bytes), null, file.modifiedAt);
    } catch (e) {
      if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
      const there = await raw.read(token, to);
      if (!there) await raw.write(token, to, new Uint8Array(file.bytes), null, file.modifiedAt);
      else if (file.modifiedAt > there.modifiedAt) await raw.write(token, to, new Uint8Array(file.bytes), there.rev, file.modifiedAt);
    }
    await raw.remove(token, from).catch(() => undefined);
  };

  return {
    id: raw.id,
    oauth: raw.oauth,
    folder,
    sealed: true,
    // How the store signs in is the raw store's own, as for a pool that signs in to each drive itself.
    ...(raw.signInWithCode ? { signInWithCode: raw.signInWithCode.bind(raw) } : {}),
    ...(raw.refresh ? { refresh: raw.refresh.bind(raw) } : {}),
    ...(raw.signOut ? { signOut: raw.signOut.bind(raw) } : {}),
    ...(raw.credentialOnly ? { credentialOnly: true as const } : {}),
    get account() {
      return folder === undefined ? undefined : sealedProvider(raw.account ?? raw, accountKey, undefined, memory);
    },
    async list(token) {
      const out: SyncRemoteEntry[] = [];
      let entries = await raw.list(token);
      // Without the key nothing but the clear files can be listed, and a partial listing would read as deletes.
      const k = entries.some((e) => !CLEAR.test(e.name)) || folder !== undefined ? await keys() : null;
      const opened = new Map<string, { path: string; legacy: boolean }>();
      const open = async () => {
        opened.clear();
        for (const e of entries) {
          const name = !CLEAR.test(e.name) && k && (await openName(k, e.name));
          if (name) opened.set(e.name, name);
        }
      };
      await open();
      // Reserved for a later name format: its writer leaves this document under a current name, so a device that
      // would list that account as empty stops instead.
      for (const n of opened.values()) if (!n.legacy && n.path.endsWith(`/${UPGRADE_MARK}`)) throw updateNeeded('sealed-name', NAME_VERSION + 1, 'this account in the store');
      const isMark = (n: { path: string; legacy: boolean } | undefined) => n?.legacy === true && n.path.endsWith(`/${UPGRADE_MARK}`);
      const legacy = entries.filter((e) => opened.get(e.name)?.legacy && !isMark(opened.get(e.name)));
      if (k && legacy.length > 0) {
        for (const e of legacy) await rename(token, k, e.name, (opened.get(e.name) as { path: string }).path);
        entries = await raw.list(token);
        await open();
      }
      if (k) legacyGone = ![...opened.values()].some((n) => n.legacy && !isMark(n));
      if (k && folder !== undefined && ![...opened.values()].some((n) => isMark(n) && n.path === `${folder}/${UPGRADE_MARK}`)) {
        // Best effort: a full store or a lost race leaves the mark for the next listing.
        await raw.write(token, await legacySealName(k, `${folder}/${UPGRADE_MARK}`), new Uint8Array([MARK]), null, Math.floor(memory?.now() ?? Date.now())).catch(() => undefined);
      }
      for (const e of entries) {
        if (CLEAR.test(e.name)) {
          if (folder === undefined) out.push(e);
          continue;
        }
        // A name sealed under another key, such as one an account merge left behind, is not this account's.
        const name = opened.get(e.name);
        if (name === undefined || isMark(name)) continue;
        const { path } = name;
        if (folder === undefined) out.push({ ...e, name: path });
        else if (path.startsWith(`${folder}/`)) out.push({ ...e, name: path.slice(folder.length + 1) });
      }
      return out;
    },
    async read(token, name) {
      let file = await raw.read(token, await toRaw(name));
      // Before this provider has listed, a file may still sit under the name a 0.4 client gave it.
      if (!file && !clear(name) && !legacyGone) {
        const k = await keys();
        const old = await legacySealName(k, pathOf(name));
        if (await raw.read(token, old)) {
          await rename(token, k, old, pathOf(name));
          file = await raw.read(token, await toRaw(name));
        }
      }
      if (!file || clear(name)) return file && { ...file, name };
      const opened = await openBody(await keys(), pathOf(name), file.bytes, file.modifiedAt);
      if (!opened && isNewer('sealed-body', file.bytes[0])) throw updateNeeded('sealed-body', file.bytes[0], `${pathOf(name)} in the store`);
      if (!opened) throw unreadable(name);
      const path = pathOf(name);
      if (memory && counted(path)) {
        const seen = await memory.seen(path);
        // A body from before counters is older than any this device has seen with one.
        // A counter is never below its writer's clock, so one older than the delete window was written before any
        // delete this device could still learn of, and may be a document deleted and made again while it was away.
        const fresh = seen !== undefined && seen >= memory.now() - memory.forgetAfterMs;
        if (fresh && (opened.counter === undefined || opened.counter < (seen as number))) throw new SyncError('rolled-back', `${path} in the store is older than a copy this device has already seen`);
        if (opened.counter !== undefined) await memory.note(path, opened.counter);
      }
      return { name, rev: file.rev, modifiedAt: file.modifiedAt, bytes: opened.bytes };
    },
    async write(token, name, bytes, ifRev, modifiedAt) {
      // Whole ms, so the time the store hands back is the one the body was sealed with.
      const at = Math.floor(modifiedAt);
      const counter = await counterFor(name);
      const rev = await raw.write(token, await toRaw(name), await seal(name, bytes, at, counter), ifRev, at);
      await remember(name, counter);
      return rev;
    },
    async remove(token, name, ifRev) {
      await raw.remove(token, await toRaw(name), ifRev);
      if (!clear(name) && !legacyGone) await raw.remove(token, await legacySealName(await keys(), pathOf(name))).catch(() => undefined);
    },
    // The store's change signal says only that something in the account changed, which needs no key to follow.
    ...(raw.changeCursor && raw.waitForChange
      ? { changeCursor: raw.changeCursor.bind(raw), waitForChange: raw.waitForChange.bind(raw) }
      : {}),
    ...(raw.writeNew
      ? {
          async writeNew(token: string, files: readonly { readonly name: string; readonly bytes: Uint8Array<ArrayBuffer>; readonly modifiedAt: number }[]) {
            // Only stream chunks are batched, and they carry no counter.
            const sealed = await Promise.all(files.map(async (f) => ({ name: await toRaw(f.name), bytes: await seal(f.name, f.bytes, Math.floor(f.modifiedAt), 0), modifiedAt: Math.floor(f.modifiedAt) })));
            await raw.writeNew?.(token, sealed);
          },
        }
      : {}),
  };
}
