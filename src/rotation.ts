/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Rotation's files: the new keys sealed to one device, and the retired keys sealed under the new ones. */
import { aesKey, b64url, fields, fromB64url, fromHex, fromUtf8, hex, hkdf, utf8 } from './bytes.js';
import { openFrom, sealTo } from './hpke.js';
import { vaultIdOf } from './vault.js';


const keyIdOf = async (key: Uint8Array) => hex((await hkdf(key, 'keepwell account v1 id')).slice(0, 16));

/** A device's X25519 private key from its stored scalar and public key, as WebCrypto imports it. */
export const importDeviceKey = (d: Uint8Array, pub: string): Promise<CryptoKey> =>
  crypto.subtle.importKey('jwk', { kty: 'OKP', crv: 'X25519', d: b64url(d), x: pub }, { name: 'X25519' }, false, ['deriveBits']);

/** A new device key pair: the scalar for the key store, and the public key for the roster. */
export async function newDeviceKey(pair?: CryptoKeyPair): Promise<{ d: Uint8Array; pub: string; privateKey: CryptoKey }> {
  const keys = pair ?? ((await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair);
  const jwk = await crypto.subtle.exportKey('jwk', keys.privateKey);
  if (typeof jwk.d !== 'string' || typeof jwk.x !== 'string') throw new TypeError('the device key did not export');
  return { d: fromB64url(jwk.d), pub: jwk.x, privateKey: await importDeviceKey(fromB64url(jwk.d), jwk.x) };
}

interface Handover {
  deviceId: string;
  from: string;
  revoked: string[];
  /** The roster ids the sender could not seal to: the only pins a receiver leaves open to move under the new key. */
  unreached: string[];
  keyId: string;
  vaultId: string;
  ephemeral: string;
  sealed: string;
}
const HANDOVER_FORMAT = 2;
const HANDOVER_INFO = utf8('keepwell handover v2');
const handoverAad = (h: Omit<Handover, 'sealed'>) => fields('handover', HANDOVER_FORMAT, h.deviceId, h.from, h.keyId, h.vaultId, h.ephemeral, h.revoked.length, ...h.revoked, h.unreached.length, ...h.unreached);
const vaultBoxAad = (keyId: string, vaultId: string) => fields('handover vault', keyId, vaultId);

/**
 * Seals the new account key, and the new vault key under the old vault key, to one device's public key in HPKE's
 * auth mode: the sender's device key is what tells the receiver which device made it, since the old account key no
 * longer can. `ephemeral` and `vaultNonce` are fixed only for the spec vectors.
 */
export async function sealHandover(o: {
  deviceId: string;
  from: string;
  revoked: readonly string[];
  unreached: readonly string[];
  key: Uint8Array;
  vaultKey: Uint8Array;
  oldVaultKey: Uint8Array;
  devicePub: string;
  sender: CryptoKey;
  ephemeral?: CryptoKeyPair;
  vaultNonce?: Uint8Array<ArrayBuffer>;
}): Promise<string> {
  const keyId = await keyIdOf(o.key);
  const vaultId = await vaultIdOf(o.vaultKey);
  const vaultNonce = o.vaultNonce ?? crypto.getRandomValues(new Uint8Array(12));
  const vaultBox = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: vaultNonce, additionalData: vaultBoxAad(keyId, vaultId) }, await aesKey(await hkdf(o.oldVaultKey, 'keepwell handover v1 vault', o.key)), new Uint8Array(o.vaultKey)));
  const plain = new Uint8Array(32 + 12 + vaultBox.length);
  plain.set(o.key);
  plain.set(vaultNonce, 32);
  plain.set(vaultBox, 44);
  const sender = await sealTo({ to: fromB64url(o.devicePub), info: HANDOVER_INFO, from: o.sender, ...(o.ephemeral ? { ephemeral: o.ephemeral } : {}) });
  const head = { deviceId: o.deviceId, from: o.from, revoked: [...o.revoked], unreached: [...o.unreached], keyId, vaultId, ephemeral: b64url(sender.enc) };
  const sealed = await sender.seal(plain, handoverAad(head));
  return JSON.stringify({ format: HANDOVER_FORMAT, ...head, sealed: b64url(sealed) });
}

/** The sender a handover names, read before anything in it is trusted, so the receiver can look up its pin. */
export function handoverSender(text: string): string | null {
  try {
    const h = JSON.parse(text) as { from?: unknown };
    return typeof h.from === 'string' ? h.from : null;
  } catch {
    return null;
  }
}

/**
 * The keys in a handover, or null when it was not sealed to this device by the pinned sender. `vaultKey` is null when
 * `oldVaultKey` is absent or is not the vault key the sender sealed under.
 */
export async function openHandover(text: string, o: { deviceId: string; own: CryptoKey; senderPub: string; oldVaultKey?: Uint8Array | undefined }): Promise<{ key: Uint8Array; keyId: string; vaultId: string; vaultKey: Uint8Array | null; revoked: string[]; unreached: string[] } | null> {
  try {
    const h = JSON.parse(text) as Partial<Record<keyof Handover | 'format', unknown>>;
    const { deviceId, from, revoked, unreached, keyId, vaultId, ephemeral, sealed } = h;
    if (h.format !== HANDOVER_FORMAT || deviceId !== o.deviceId || typeof from !== 'string' || typeof keyId !== 'string' || typeof vaultId !== 'string' || typeof ephemeral !== 'string' || typeof sealed !== 'string') return null;
    if (!Array.isArray(revoked) || !revoked.every((r) => typeof r === 'string')) return null;
    if (!Array.isArray(unreached) || !unreached.every((r) => typeof r === 'string')) return null;
    const receiver = await openFrom({ own: o.own, enc: fromB64url(ephemeral), info: HANDOVER_INFO, from: fromB64url(o.senderPub) });
    const plain = await receiver?.open(fromB64url(sealed), handoverAad({ deviceId, from, revoked, unreached, keyId, vaultId, ephemeral }));
    if (!plain) return null;
    const key = plain.slice(0, 32);
    if (plain.length !== 32 + 12 + 48 || (await keyIdOf(key)) !== keyId) return null;
    let vaultKey: Uint8Array | null = null;
    if (o.oldVaultKey) {
      try {
        const opened = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: plain.slice(32, 44), additionalData: vaultBoxAad(keyId, vaultId) }, await aesKey(await hkdf(o.oldVaultKey, 'keepwell handover v1 vault', key)), plain.slice(44)));
        vaultKey = (await vaultIdOf(opened)) === vaultId ? opened : null;
      } catch {}
    }
    return { key, keyId, vaultId, vaultKey, revoked, unreached };
  } catch {
    return null;
  }
}

/** The earlier keys, as `keys/retired/<keyId>.json` holds them, and the locked files in the folder when they retired. */
export interface RetiredKeys {
  readonly ids: readonly string[];
  readonly accounts: readonly Uint8Array[];
  readonly vaults: readonly Uint8Array[];
  /** SHA-256, in lowercase hex, of every locked space file in the folder at the rotation. */
  readonly files: readonly string[];
}

const concat = (keys: readonly Uint8Array[]) => {
  const out = new Uint8Array(keys.length * 32);
  for (const [i, k] of keys.entries()) out.set(k, i * 32);
  return out;
};
const split = (bytes: Uint8Array) => Array.from({ length: bytes.length / 32 }, (_, i) => bytes.slice(i * 32, i * 32 + 32));
const retiredAccountsKey = (key: Uint8Array) => hkdf(key, 'keepwell retired v1 accounts');
const retiredFilesKey = (key: Uint8Array) => hkdf(key, 'keepwell retired v1 files');
// The vault keys need the current vault key, so the account key alone opens the names, never the content.
const retiredVaultsKey = (key: Uint8Array, vaultKey: Uint8Array) => hkdf(vaultKey, 'keepwell retired v1 vaults', key);

/** Seals the retired keys, oldest first, under the current account key and vault key. */
export async function sealRetired(key: Uint8Array, vaultKey: Uint8Array, retired: RetiredKeys, nonces: [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>]): Promise<string> {
  const keyId = await keyIdOf(key);
  const vaultId = await vaultIdOf(vaultKey);
  const ids = [...retired.ids];
  const accounts = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonces[0], additionalData: fields('retired accounts', keyId, ...ids) }, await aesKey(await retiredAccountsKey(key)), concat(retired.accounts)));
  const vaults = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonces[1], additionalData: fields('retired vaults', keyId, vaultId, ...ids) }, await aesKey(await retiredVaultsKey(key, vaultKey)), concat(retired.vaults)));
  const files = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonces[2], additionalData: fields('retired files', keyId) }, await aesKey(await retiredFilesKey(key)), concat(retired.files.map(fromHex))));
  return JSON.stringify({ format: 1, keyId, vaultId, retired: ids, accounts: { nonce: b64url(nonces[0]), sealed: b64url(accounts) }, vaults: { nonce: b64url(nonces[1]), sealed: b64url(vaults) }, files: { nonce: b64url(nonces[2]), sealed: b64url(files) } });
}

/**
 * The retired keys from the file, or null when it does not open under this key or names other ids. `vaults` is empty
 * without the current vault key.
 */
export async function openRetired(bytes: Uint8Array, key: Uint8Array, vaultKey: Uint8Array | undefined): Promise<RetiredKeys | null> {
  try {
    type Box = { nonce?: unknown; sealed?: unknown };
    const r = JSON.parse(fromUtf8(bytes)) as { format?: unknown; keyId?: unknown; vaultId?: unknown; retired?: unknown; accounts?: Box; vaults?: Box; files?: Box };
    const keyId = await keyIdOf(key);
    const ids = r.retired;
    if (r.format !== 1 || r.keyId !== keyId || typeof r.vaultId !== 'string' || !Array.isArray(ids) || !ids.every((i) => typeof i === 'string')) return null;
    const { accounts, vaults, files } = r;
    if (typeof accounts?.nonce !== 'string' || typeof accounts.sealed !== 'string' || typeof vaults?.nonce !== 'string' || typeof vaults.sealed !== 'string' || typeof files?.nonce !== 'string' || typeof files.sealed !== 'string') return null;
    const opened = split(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(accounts.nonce), additionalData: fields('retired accounts', keyId, ...ids) }, await aesKey(await retiredAccountsKey(key)), fromB64url(accounts.sealed))));
    if (opened.length !== ids.length) return null;
    for (const [i, k] of opened.entries()) if ((await keyIdOf(k)) !== ids[i]) return null;
    let vaultKeys: Uint8Array[] = [];
    if (vaultKey && (await vaultIdOf(vaultKey)) === r.vaultId) {
      vaultKeys = split(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(vaults.nonce), additionalData: fields('retired vaults', keyId, r.vaultId, ...ids) }, await aesKey(await retiredVaultsKey(key, vaultKey)), fromB64url(vaults.sealed))));
      if (vaultKeys.length !== ids.length) return null;
    }
    const hashes = split(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(files.nonce), additionalData: fields('retired files', keyId) }, await aesKey(await retiredFilesKey(key)), fromB64url(files.sealed)))).map(hex);
    return { ids, accounts: opened, vaults: vaultKeys, files: hashes };
  } catch {
    return null;
  }
}
