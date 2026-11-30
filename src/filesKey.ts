/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * The Files key: one random key per account that seals the Files list. Devices that hold the account key reach it
 * through `keys/files-key.json`, where it sits under the account key; a session that holds only the Files key needs no
 * such file. SPEC.md "Files list" holds the format.
 */
import { aesKey, b64url, fields, fromB64url, fromUtf8, hex, hkdf, randomBytes, utf8 } from './bytes.js';
import { isNewer, updateNeeded } from './formats.js';
import { type FilesFloors, rolledBack } from './filesFloors.js';
import { resealList } from './filesList.js';
import { SyncError, type SyncProvider } from './types.js';

/** Where the Files key sits under the account key. */
export const FILES_KEY_PATH = 'keys/files-key.json';
const FORMAT = 1;
const TRIES = 6;
// Earlier keys stay beside the current one until the list is sealed again under it; this many generations back.
const MAX_EARLIER = 16;
const KEY = /^[A-Za-z0-9_-]{43}$/;

/**
 * An account's Files key, with the keys it replaced. Seal with `key`; open with `key` or the one in `earlier` whose
 * generation a record names.
 * @public
 */
export interface SyncFilesKey {
  /** Counts up by one on every rekey, from 1. */
  readonly generation: number;
  /** The key's public name: 32 lowercase hex digits that reveal nothing of it. */
  readonly keyId: string;
  /** The key itself, 32 bytes. Hand it only to code that is to read the Files list, and never store it beside the account key. */
  readonly key: Uint8Array;
  /** The keys this one replaced, newest first. Empty for a session that holds only the Files key. */
  readonly earlier: readonly { readonly generation: number; readonly keyId: string; readonly key: Uint8Array }[];
}

export interface FilesKeyStore {
  readonly provider: SyncProvider;
  readonly withToken: <T>(task: (token: string) => Promise<T>) => Promise<T>;
  readonly now: () => number;
  /** What this device has seen of the key file; absent where nothing is remembered. */
  readonly floors?: FilesFloors;
}

/** The id a Files key goes by in the list and in the file that holds it. */
export const filesKeyIdOf = async (key: Uint8Array): Promise<string> => hex((await hkdf(key, 'keepwell files-key v1 id')).slice(0, 16));
const accountIdOf = async (accountKey: Uint8Array) => hex((await hkdf(accountKey, 'keepwell account v1 id')).slice(0, 16));
const wrapKey = async (accountKey: Uint8Array) => aesKey(await hkdf(accountKey, 'keepwell files-key v1 wrap'));
const aad = (accountId: string, generation: number, keyId: string) => fields('files-key', FORMAT, accountId, generation, keyId);

const named = async (generation: number, key: Uint8Array) => ({ generation, keyId: await filesKeyIdOf(key), key });

async function sealWrapper(accountKey: Uint8Array, keys: SyncFilesKey): Promise<Uint8Array<ArrayBuffer>> {
  const accountId = await accountIdOf(accountKey);
  const nonce = randomBytes(12);
  const all = [keys, ...keys.earlier];
  const plain = utf8(JSON.stringify({ keys: all.map((k) => ({ generation: k.generation, key: b64url(k.key) })) }));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad(accountId, keys.generation, keys.keyId) }, await wrapKey(accountKey), plain));
  return utf8(JSON.stringify({ format: FORMAT, keyId: accountId, generation: keys.generation, filesKeyId: keys.keyId, nonce: b64url(nonce), sealed: b64url(sealed) }));
}

type Read = { readonly rev: string; readonly record: Record<string, unknown> };

async function readWrapper(store: FilesKeyStore): Promise<Read | null> {
  const file = await store.withToken((token) => store.provider.read(token, FILES_KEY_PATH));
  if (!file) return null;
  let record: unknown;
  try {
    record = JSON.parse(fromUtf8(file.bytes));
  } catch {
    throw new SyncError('unreadable', `${FILES_KEY_PATH} is damaged`);
  }
  if (record === null || typeof record !== 'object' || Array.isArray(record)) throw new SyncError('unreadable', `${FILES_KEY_PATH} is damaged`);
  const found = (record as { format?: unknown }).format;
  // Strict: carrying on as if there were no Files key would make a second one over the first.
  if (isNewer('files-key', found)) throw updateNeeded('files-key', found, FILES_KEY_PATH);
  if (found !== FORMAT) throw new SyncError('unreadable', `${FILES_KEY_PATH} is damaged`);
  return { rev: file.rev, record: record as Record<string, unknown> };
}

/** The keys in the file under `accountKey`; null when it does not open under that key. */
async function openWrapper(accountKey: Uint8Array, record: Record<string, unknown>): Promise<SyncFilesKey | null> {
  const { keyId, generation, filesKeyId, nonce, sealed } = record;
  if (typeof keyId !== 'string' || typeof filesKeyId !== 'string' || typeof nonce !== 'string' || typeof sealed !== 'string') return null;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) return null;
  if (keyId !== (await accountIdOf(accountKey))) return null;
  let plain: Uint8Array;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(nonce), additionalData: aad(keyId, generation, filesKeyId) }, await wrapKey(accountKey), fromB64url(sealed)));
  } catch {
    return null;
  }
  let body: { keys?: unknown };
  try {
    body = JSON.parse(fromUtf8(plain)) as { keys?: unknown };
  } catch {
    return null;
  }
  if (!Array.isArray(body.keys) || body.keys.length < 1 || body.keys.length > MAX_EARLIER + 1) return null;
  const keys: { generation: number; keyId: string; key: Uint8Array }[] = [];
  for (const k of body.keys as { generation?: unknown; key?: unknown }[]) {
    if (!k || typeof k.generation !== 'number' || !Number.isSafeInteger(k.generation) || typeof k.key !== 'string' || !KEY.test(k.key)) return null;
    keys.push(await named(k.generation, fromB64url(k.key)));
  }
  const [current, ...earlier] = keys as [(typeof keys)[number], ...typeof keys];
  if (current.generation !== generation || current.keyId !== filesKeyId || keys.some((k, i) => i > 0 && k.generation >= (keys[i - 1] as { generation: number }).generation)) return null;
  return { ...current, earlier };
}

const isConflict = (e: unknown) => e instanceof SyncError && e.code === 'conflict';
const unreadable = () => new SyncError('unreadable', `${FILES_KEY_PATH} does not open under this account key or any it retired`);

// The file's keys under the current account key, or under a retired one that a rotation done by a build that knew
// nothing of the Files key left it under: its holder may be a revoked device, so `rotated` says to make a new one.
async function opened(store: FilesKeyStore, accountKey: Uint8Array, retired: () => Promise<readonly Uint8Array[]>, record: Record<string, unknown>): Promise<{ keys: SyncFilesKey; rotated: boolean }> {
  let found: { keys: SyncFilesKey; rotated: boolean } | null = null;
  const now = await openWrapper(accountKey, record);
  if (now) found = { keys: now, rotated: false };
  else {
    for (const old of await retired()) {
      const keys = await openWrapper(old, record);
      if (keys) {
        found = { keys, rotated: true };
        break;
      }
    }
  }
  if (!found) throw unreadable();
  // Checked before a key file under a retired account key is replaced, so a replayed one cannot make a second Files key.
  const floor = await store.floors?.key();
  if (floor && found.keys.generation < floor.generation) throw rolledBack(FILES_KEY_PATH);
  if (!found.rotated) await noteKey(store, found.keys);
  return found;
}

const lowestOf = (keys: SyncFilesKey) => keys.earlier.at(-1)?.generation ?? keys.generation;

async function noteKey(store: FilesKeyStore, keys: SyncFilesKey): Promise<void> {
  if (!store.floors) return;
  await store.floors.noteKey(keys.generation, lowestOf(keys));
  await store.floors.save();
}

// Keys older than the lowest one the newest key file this device saw still held open nothing, even when the store
// hands back a copy of that file from before the old keys were dropped.
async function usable(store: FilesKeyStore, keys: SyncFilesKey): Promise<SyncFilesKey> {
  const lowest = (await store.floors?.key())?.lowest ?? 0;
  return keys.earlier.some((k) => k.generation < lowest) ? { ...keys, earlier: keys.earlier.filter((k) => k.generation >= lowest) } : keys;
}

async function succeed(store: FilesKeyStore, accountKey: Uint8Array, held: SyncFilesKey, rev: string): Promise<SyncFilesKey> {
  // A key this device has seen dropped is not carried into the new file, or the reseal would lift what it sealed.
  const from = await usable(store, held);
  const generation = from.generation + 1;
  const made = await named(generation, randomBytes(32));
  const next: SyncFilesKey = { ...made, earlier: [{ generation: from.generation, keyId: from.keyId, key: from.key }, ...from.earlier].slice(0, MAX_EARLIER) };
  // The key file first: once it is stored a crash leaves records under earlier keys that the new key's earlier list still opens.
  const bytes = await sealWrapper(accountKey, next);
  await store.withToken((token) => store.provider.write(token, FILES_KEY_PATH, bytes, rev, Math.floor(store.now())));
  await noteKey(store, next);
  return finishReseal(store, accountKey, next);
}

/**
 * Seals the list under `key`, then drops the earlier keys from the key file, so no reader holds them any more. The
 * earlier keys stay while a record that a device could open was left under one, for the next reseal to settle.
 */
async function finishReseal(store: FilesKeyStore, accountKey: Uint8Array, key: SyncFilesKey): Promise<SyncFilesKey> {
  const { held } = await resealList(store, key);
  return held === 0 ? trimFilesKey(store, accountKey, key) : usable(store, key);
}

/**
 * Writes the key file again holding only `key`, once a reseal under it has finished: a record sealed under a key it
 * replaced then opens on no device, whoever kept that key. Leaves the file alone when another device has replaced the
 * key meanwhile, since that device's own reseal trims it. Resolves the key as the file now holds it.
 */
export async function trimFilesKey(store: FilesKeyStore, accountKey: Uint8Array, key: SyncFilesKey): Promise<SyncFilesKey> {
  for (let i = 0; ; i++) {
    const found = await readWrapper(store);
    const now = found && (await openWrapper(accountKey, found.record));
    if (!found || !now || now.generation !== key.generation || now.keyId !== key.keyId) return usable(store, key);
    const trimmed: SyncFilesKey = { ...now, earlier: [] };
    if (now.earlier.length > 0) {
      try {
        await store.withToken(async (token) => store.provider.write(token, FILES_KEY_PATH, await sealWrapper(accountKey, trimmed), found.rev, Math.floor(store.now())));
      } catch (e) {
        if (!isConflict(e) || i + 1 >= TRIES) throw e;
        continue;
      }
    }
    await noteKey(store, trimmed);
    return trimmed;
  }
}

/**
 * The account's Files key, made on first use. A key file under a retired account key is replaced by a new Files key
 * under the current one, since the holder of that retired key may be a device the account removed.
 */
export async function obtainFilesKey(store: FilesKeyStore, accountKey: Uint8Array, retired: () => Promise<readonly Uint8Array[]>): Promise<SyncFilesKey> {
  for (let i = 0; ; i++) {
    const found = await readWrapper(store);
    try {
      if (!found) {
        // Making a first key over one this device has seen would put the list under a key no other device holds.
        if (await store.floors?.key()) throw rolledBack(FILES_KEY_PATH);
        const first: SyncFilesKey = { ...(await named(1, randomBytes(32))), earlier: [] };
        await store.withToken(async (token) => store.provider.write(token, FILES_KEY_PATH, await sealWrapper(accountKey, first), null, Math.floor(store.now())));
        await noteKey(store, first);
        return first;
      }
      const { keys, rotated } = await opened(store, accountKey, retired, found.record);
      return rotated ? await succeed(store, accountKey, keys, found.rev) : await usable(store, keys);
    } catch (e) {
      if (!isConflict(e) || i + 1 >= TRIES) throw e;
    }
  }
}

/** Replaces the Files key with a new one, seals the list under it, and resolves it. Makes the first key when there is none. */
export async function rekeyFilesKey(store: FilesKeyStore, accountKey: Uint8Array, retired: () => Promise<readonly Uint8Array[]>): Promise<SyncFilesKey> {
  for (let i = 0; ; i++) {
    const found = await readWrapper(store);
    if (!found) return obtainFilesKey(store, accountKey, retired);
    try {
      return await succeed(store, accountKey, (await opened(store, accountKey, retired, found.record)).keys, found.rev);
    } catch (e) {
      if (!isConflict(e) || i + 1 >= TRIES) throw e;
    }
  }
}

/**
 * What a rotation of the account key does for the Files key: when one exists and still sits under the retired
 * account key, a new Files key goes under the new one and the list is sealed under it; when it already sits under the
 * new account key, only the list is sealed again for any record left under an earlier key. Resolves false when there
 * is no Files key, or it opens under neither key, which nothing here can mend.
 */
export async function carryFilesKey(store: FilesKeyStore, accountKey: Uint8Array, retiredKey: Uint8Array): Promise<boolean> {
  for (let i = 0; ; i++) {
    const found = await readWrapper(store);
    if (!found) return false;
    try {
      const now = await openWrapper(accountKey, found.record);
      const floor = await store.floors?.key();
      const old = now ? null : await openWrapper(retiredKey, found.record);
      if (floor && (now ?? old) && ((now ?? old) as SyncFilesKey).generation < floor.generation) throw rolledBack(FILES_KEY_PATH);
      if (now) {
        await noteKey(store, now);
        await finishReseal(store, accountKey, await usable(store, now));
        return true;
      }
      if (!old) return false;
      await succeed(store, accountKey, old, found.rev);
      return true;
    } catch (e) {
      if (!isConflict(e) || i + 1 >= TRIES) throw e;
    }
  }
}
