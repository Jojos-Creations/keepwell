/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Byte helpers on WebCrypto, @noble/hashes and @scure/base: UTF-8, random values, SHA-256, base64url, hex, HKDF, AES keys and MAC inputs. */
import { sha256 as nobleSha256 } from '@noble/hashes/sha2.js';
import { base64, base64urlnopad } from '@scure/base';
import { SyncError } from './types.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

export const utf8 = (s: string): Uint8Array<ArrayBuffer> => enc.encode(s);
export const fromUtf8 = (b: Uint8Array): string => dec.decode(b);
export const randomBytes = (n: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(n));

export const b64 = (bytes: Uint8Array): string => base64.encode(bytes);

export const b64url = (bytes: Uint8Array): string => base64urlnopad.encode(bytes);

export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
}

/**
 * SHA-256 without waiting, by @noble/hashes. WebCrypto's is asynchronous, and a value such as a home computer's tag is
 * needed inside calls that answer at once. For short inputs: {@link sha256} is faster for large ones.
 */
export function sha256Sync(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(nobleSha256(bytes));
}

/** MAC input: each field as a 4-byte big-endian length then its UTF-8, so no field's content can move a boundary. */
export function fields(...parts: (string | number)[]): Uint8Array<ArrayBuffer> {
  const encoded = parts.map((p) => enc.encode(String(p)));
  const out = new Uint8Array(encoded.reduce((n, b) => n + 4 + b.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const b of encoded) {
    view.setUint32(at, b.length);
    out.set(b, at + 4);
    at += 4 + b.length;
  }
  return out;
}

/**
 * Reads base64url or standard base64, padded or not; throws `unreadable` on a character of neither, since most of
 * what it reads came from a store or a peer and a damaged field must fail as damage does. Stray low bits in the last
 * character are dropped as the platform's decoder drops them, because codes and tags already in use were read that way.
 */
export function fromB64url(s: string): Uint8Array<ArrayBuffer> {
  let text: string;
  try {
    text = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    throw new SyncError('unreadable', 'a field that should be base64 is not');
  }
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}
export const hex = (bytes: ArrayBuffer | Uint8Array): string => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
export const fromHex = (h: string): Uint8Array<ArrayBuffer> => Uint8Array.from(h.match(/../g) ?? [], (x) => Number.parseInt(x, 16));
export const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

export function concat(...parts: (Uint8Array | number[])[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** HKDF-SHA-256 to 32 bytes; the salt defaults to empty. */
export async function hkdf(ikm: Uint8Array, info: string, salt: Uint8Array = new Uint8Array()): Promise<Uint8Array<ArrayBuffer>> {
  const base = await crypto.subtle.importKey('raw', new Uint8Array(ikm), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(salt), info: utf8(info) }, base, 256));
}

export const aesKey = (raw: Uint8Array): Promise<CryptoKey> => crypto.subtle.importKey('raw', new Uint8Array(raw), 'AES-GCM', false, ['encrypt', 'decrypt']);

/**
 * An object with nothing inherited, holding `from`'s own entries: for a map keyed by a name someone else chose, where
 * `constructor` must read as absent and `__proto__` must be a key like any other.
 */
export const bare = <T>(from: Readonly<Record<string, T>> = {}): Record<string, T> => Object.assign(Object.create(null) as Record<string, T>, from);
