/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * The safety code two people compare to check that each device holds the other's real sharing key. SPEC.md "Safety
 * codes"; DESIGN.md "Safety codes" says why it has this shape.
 */
import { sha512 } from '@noble/hashes/sha2.js';
import { concat, fromB64url, utf8 } from './bytes.js';

const LABEL = utf8('keepwell safety code v1');
export const SAFETY_ITERATIONS = 5200;
const GROUPS_PER_HALF = 6;
const KEY = /^[A-Za-z0-9_-]{43}$/;

/** One person's 30 digits, from their sharing public key alone, so a server choosing the other key cannot move them. */
export function safetyHalf(publicKey: string): string {
  if (!KEY.test(publicKey)) throw new TypeError('a sharing key is 43 characters of base64url');
  const key = fromB64url(publicKey);
  let h = sha512(concat(LABEL, key));
  // One buffer for every round: a fresh one each time makes the 5200 rounds several times slower.
  const round = new Uint8Array(h.length + key.length);
  round.set(key, h.length);
  for (let i = 0; i < SAFETY_ITERATIONS; i++) {
    round.set(h, 0);
    h = sha512(round);
  }
  let out = '';
  for (let g = 0; g < GROUPS_PER_HALF; g++) {
    let n = 0;
    // 40 bits per group: past 2^32, so plain multiplication rather than bit shifts.
    for (let b = 0; b < 5; b++) n = n * 256 + (h[g * 5 + b] as number);
    out += String(n % 100000).padStart(5, '0');
  }
  return out;
}

/**
 * The safety code of two sharing public keys: 60 digits in 12 groups of five, separated by single spaces. The two
 * keys may be given in either order; both people's devices show the same code.
 * @public
 */
export function sharingSafetyCode(publicKey: string, otherPublicKey: string): string {
  const digits = [safetyHalf(publicKey), safetyHalf(otherPublicKey)].sort().join('');
  return (digits.match(/\d{5}/g) as string[]).join(' ');
}
