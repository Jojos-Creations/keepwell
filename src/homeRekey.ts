/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * A home computer's change of key, made when a partner computer is removed so the removed one no longer holds the key
 * the group answers with. The computer the group started on signs each change with a key it never hands to a partner,
 * and devices check that signature before they follow. Format: SPEC.md "Changing the key".
 */
import { b64url, fromB64url, utf8 } from './bytes.js';
import { newSigningKey, importSigningKey, signAsDevice, verifyDeviceSignature } from './deviceSign.js';

const PURPOSE = 'keepwell home rekey v1';

/** A signed statement that the home computer's key is now `home`. */
export interface Rekey {
  readonly v: 1;
  /** Counts the group's key changes from 1; a device follows only a count above the one it last followed. */
  readonly n: number;
  /** The new public key, in base64 as an invite's `home`. */
  readonly home: string;
  /** Epoch ms of the change. */
  readonly at: number;
  /** The signature, base64url. */
  readonly sig: string;
}

/** The private scalar and public key of the key that signs changes, as a home computer stores them. */
export interface RotationKey {
  readonly d: string;
  readonly pub: string;
}

const signed = (n: number, home: string, at: number) => utf8(`${PURPOSE}\n${n}\n${home}\n${at}`);

export async function newRotationKey(): Promise<RotationKey> {
  const { d, sig } = await newSigningKey();
  return { d: b64url(d), pub: sig };
}

export async function signRekey(key: RotationKey, n: number, home: string, at: number): Promise<Rekey> {
  const privateKey = await importSigningKey(fromB64url(key.d), key.pub);
  return { v: 1, n, home, at, sig: b64url(await signAsDevice(privateKey, signed(n, home, at))) };
}

/** The statement in `value` when `rot` signed it, else null: malformed, another version, or signed by anyone else. */
export async function verifyRekey(rot: string, value: unknown): Promise<Rekey | null> {
  if (value === null || typeof value !== 'object') return null;
  const { v, n, home, at, sig } = value as Partial<Record<keyof Rekey, unknown>>;
  if (v !== 1 || typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1 || typeof home !== 'string' || typeof at !== 'number' || !Number.isSafeInteger(at) || typeof sig !== 'string') return null;
  let signature: Uint8Array;
  try {
    signature = fromB64url(sig);
  } catch {
    return null;
  }
  return (await verifyDeviceSignature(rot, signature, signed(n, home, at))) ? { v: 1, n, home, at, sig } : null;
}
