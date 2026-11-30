/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** A device's signing key: ECDSA P-256, the one signature every web view and every phone's secure hardware offers. */
import { b64url, concat, fromB64url, utf8 } from './bytes.js';

const ALG = { name: 'ECDSA', namedCurve: 'P-256' } as const;
const SIGN = { name: 'ECDSA', hash: 'SHA-256' } as const;
// An uncompressed P-256 point: 0x04, then x and y.
const PUBLIC_BYTES = 65;
/** The length of a signature: r then s, 32 bytes each. */
export const SIGNATURE_BYTES = 64;
// Leads every signed message, so a device signature can never be taken for a signature some other protocol asked for.
const DOMAIN = utf8('keepwell device v1 signed\n');

const jwkOf = (sig: string): { x: string; y: string } => {
  const raw = fromB64url(sig);
  if (raw.length !== PUBLIC_BYTES || raw[0] !== 4) throw new TypeError('not a P-256 public key');
  return { x: b64url(raw.slice(1, 33)), y: b64url(raw.slice(33)) };
};

/** A device's private signing key from its stored scalar and public key, as WebCrypto imports it. */
export const importSigningKey = (d: Uint8Array, sig: string): Promise<CryptoKey> => crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', d: b64url(d), ...jwkOf(sig) }, ALG, false, ['sign']);

/** A new signing key pair: the 32-byte scalar for the key store, and the public key for the roster. */
export async function newSigningKey(): Promise<{ d: Uint8Array; sig: string; privateKey: CryptoKey }> {
  const keys = await crypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', keys.privateKey);
  if (typeof jwk.d !== 'string') throw new TypeError('the signing key did not export');
  const sig = b64url(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
  return { d: fromB64url(jwk.d), sig, privateKey: await importSigningKey(fromB64url(jwk.d), sig) };
}

/** Signs `data` as a device: 64 bytes, r then s. */
export async function signAsDevice(privateKey: CryptoKey, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.sign(SIGN, privateKey, concat(DOMAIN, data)));
}

/** True when `signature` is the device key `sig`'s signature over `data`; false for anything malformed. */
export async function verifyDeviceSignature(sig: string, signature: Uint8Array, data: Uint8Array): Promise<boolean> {
  if (signature.length !== SIGNATURE_BYTES) return false;
  try {
    const key = await crypto.subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', ...jwkOf(sig) }, ALG, false, ['verify']);
    return await crypto.subtle.verify(SIGN, key, new Uint8Array(signature), concat(DOMAIN, data));
  } catch {
    return false;
  }
}
