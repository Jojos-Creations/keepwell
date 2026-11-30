/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** The vault key: one random key per account that opens every locked space, held by a device only while unlocked. */
import { aesKey, b64url, fromB64url, hex, hkdf, utf8 } from './bytes.js';

const SALT = 16;
// A reader refuses work factors outside these, so a hostile file can neither stall it nor downgrade a PIN's cost.
const LIMITS = { memoryKiB: [19_456, 262_144], iterations: [2, 10], parallelism: [1, 4] } as const;

/**
 * Argon2id, which WebCrypto lacks, supplied by the host (for example `hash-wasm`'s `argon2id`). It must return the
 * 32-byte raw hash for exactly these inputs.
 * @public
 */
export type SyncArgon2id = (input: {
  readonly password: Uint8Array;
  readonly salt: Uint8Array;
  readonly memoryKiB: number;
  readonly iterations: number;
  readonly parallelism: number;
}) => Promise<Uint8Array>;

/**
 * Argon2id work factors for the vault PIN. They are stored with the PIN's wrap, so a later PIN can use others.
 * @public
 */
export interface SyncPinParams {
  /** Memory in KiB, 19456 to 262144. */
  readonly memoryKiB: number;
  /** Passes, 2 to 10. */
  readonly iterations: number;
  /** Lanes, 1 to 4. */
  readonly parallelism: number;
}

/**
 * The default work factors: 64 MiB, 3 passes, 1 lane.
 * @public
 */
export const SYNC_PIN_PARAMS: SyncPinParams = { memoryKiB: 65_536, iterations: 3, parallelism: 1 };

export interface PinWrap {
  kdf: { alg: 'argon2id'; salt: string } & SyncPinParams;
  nonce: string;
  sealed: string;
}



/** The vault key's public name, so a vault key that does not match the account's is refused. */
export async function vaultIdOf(vaultKey: Uint8Array): Promise<string> {
  return hex((await hkdf(vaultKey, 'keepwell vault v1 id')).slice(0, 16));
}

export const inRange = (p: SyncPinParams): boolean =>
  (Object.keys(LIMITS) as (keyof SyncPinParams)[]).every((k) => Number.isInteger(p[k]) && p[k] >= LIMITS[k][0] && p[k] <= LIMITS[k][1]);

const pinAad = (keyId: string, vaultId: string) => utf8(`keepwell vault v1 pin\n${keyId}\n${vaultId}`);
// The PIN alone is guessable; mixed with the account key, guessing needs a paired device's key store too.
async function pinKey(argon2id: SyncArgon2id, pin: string, kdf: PinWrap['kdf'], accountKey: Uint8Array) {
  const stretched = await argon2id({ password: utf8(pin.normalize('NFC')), salt: fromB64url(kdf.salt), memoryKiB: kdf.memoryKiB, iterations: kdf.iterations, parallelism: kdf.parallelism });
  return aesKey(await hkdf(stretched, 'keepwell vault v1 pin', accountKey));
}

/** Wraps the vault key under a PIN and the account key. */
export async function sealPin(options: { vaultKey: Uint8Array; accountKey: Uint8Array; keyId: string; pin: string; argon2id: SyncArgon2id; params: SyncPinParams; salt: Uint8Array; nonce: Uint8Array<ArrayBuffer> }): Promise<PinWrap> {
  const { vaultKey, accountKey, keyId, pin, argon2id, params, salt, nonce } = options;
  const kdf = { alg: 'argon2id' as const, ...params, salt: b64url(salt) };
  const key = await pinKey(argon2id, pin, kdf, accountKey);
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: pinAad(keyId, await vaultIdOf(vaultKey)) }, key, new Uint8Array(vaultKey));
  return { kdf, nonce: b64url(nonce), sealed: b64url(new Uint8Array(sealed)) };
}

/** The vault key from a PIN wrap, or null for a wrong PIN. Throws for work factors outside the limits. */
export async function openPin(wrap: PinWrap, options: { accountKey: Uint8Array; keyId: string; vaultId: string; pin: string; argon2id: SyncArgon2id }): Promise<Uint8Array | null> {
  const { kdf } = wrap;
  if (kdf?.alg !== 'argon2id' || !inRange(kdf) || fromB64url(kdf.salt).length !== SALT) throw new RangeError('PIN work factors outside what this version accepts');
  const key = await pinKey(options.argon2id, options.pin, kdf, options.accountKey);
  try {
    const raw = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(wrap.nonce), additionalData: pinAad(options.keyId, options.vaultId) }, key, fromB64url(wrap.sealed)));
    return raw.length === 32 && (await vaultIdOf(raw)) === options.vaultId ? raw : null;
  } catch {
    return null;
  }
}

export const newSalt = () => crypto.getRandomValues(new Uint8Array(SALT));
