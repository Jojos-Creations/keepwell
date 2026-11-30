/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Biometric unlock: the vault key sealed on this device by a key that only a fingerprint or face can use. */
import { b64url, fromB64url, utf8 } from './bytes.js';

/**
 * A hardware-bound key the host made for biometric unlock, biometric-only with no device passcode fallback where the
 * platform allows it. SPEC.md lists what each platform uses. keepwell passes it only the 32-byte vault key. `open`
 * shows the platform's prompt; its errors (canceled, enrollment changed, key gone) reach the caller unchanged.
 * @public
 */
export interface SyncBiometricKey {
  /** Seals `plain` so that only `open`, after a biometric match on this device, returns it. */
  seal(plain: Uint8Array): Promise<Uint8Array>;
  /** Returns what `seal` sealed, after a biometric match. */
  open(sealed: Uint8Array): Promise<Uint8Array>;
}


async function prfKey(secret: Uint8Array, info: string): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new Uint8Array(secret), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: utf8(info) }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** Seals and opens as a 12-byte random nonce then AES-256-GCM under HKDF(PRF output, `info`). */
export function prfSealer(prf: () => Promise<Uint8Array>, info: string): SyncBiometricKey {
  const key = async () => {
    const secret = await prf();
    if (secret.length !== 32) throw new TypeError(`a PRF output is 32 bytes, not ${secret.length}`);
    return prfKey(secret, info);
  };
  return {
    seal: async (plain) => {
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, await key(), new Uint8Array(plain)));
      const out = new Uint8Array(12 + sealed.length);
      out.set(nonce);
      out.set(sealed, 12);
      return out;
    },
    open: async (sealed) => new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.slice(0, 12) }, await key(), sealed.slice(12))),
  };
}

/**
 * A biometric key for the web from a WebAuthn passkey's PRF output: `prf` runs `navigator.credentials.get` with the
 * PRF extension and user verification required, and resolves its 32-byte first result. The same passkey and salt
 * must give the same output on every call.
 * @public
 */
export function prfBiometricKey(prf: () => Promise<Uint8Array>): SyncBiometricKey {
  return prfSealer(prf, 'keepwell biometric v1 prf');
}

export interface BiometricEntry {
  format: 1;
  vaultId: string;
  sealed: string;
}

export const entryOf = (vaultId: string, sealed: Uint8Array): string => JSON.stringify({ format: 1, vaultId, sealed: b64url(sealed) } satisfies BiometricEntry);

export function readEntry(text: string | undefined): { vaultId: string; sealed: Uint8Array } | null {
  if (!text) return null;
  try {
    const e = JSON.parse(text) as Partial<BiometricEntry>;
    if (e.format !== 1 || typeof e.vaultId !== 'string' || typeof e.sealed !== 'string') return null;
    return { vaultId: e.vaultId, sealed: fromB64url(e.sealed) };
  } catch {
    return null;
  }
}
