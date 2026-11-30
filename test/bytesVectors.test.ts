import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fromBase32 } from '../src/account.js';
import { fromB64url, hex } from '../src/bytes.js';
import { SyncError } from '../src/types.js';

interface Vectors {
  base64: { text: string; hex: string | null; why: string }[];
  codeSpaces: string;
  jsonNumbers: { json: string; string: string }[];
}
const vectors = JSON.parse(readFileSync(new URL('./vectors/bytes.json', import.meta.url), 'utf8')) as Vectors;
const account = JSON.parse(readFileSync(new URL('./vectors/account.json', import.meta.url), 'utf8')) as { base32: { hex: string; code: string }[] };

test('fromB64url reads every base64 vector as the ports must', () => {
  for (const v of vectors.base64) {
    // A refusal is keepwell's own, so a damaged field read from a store fails as `unreadable` and not as a DOMException.
    if (v.hex === null) assert.throws(() => fromB64url(v.text), (e: unknown) => e instanceof SyncError && e.code === 'unreadable', v.why);
    else assert.equal(hex(fromB64url(v.text)), v.hex, v.why);
  }
});

test('codeSpaces is exactly what JavaScript\'s \\s matches, and a code keeps working with any of them pasted in', () => {
  const spaces: string[] = [];
  for (let c = 0; c < 0x10000; c++) if (/\s/.test(String.fromCharCode(c))) spaces.push(String.fromCharCode(c));
  assert.equal(vectors.codeSpaces, spaces.join(''));
  const v = account.base32.find((x) => x.code.length >= 8) as { hex: string; code: string };
  for (const space of vectors.codeSpaces) {
    const pasted = `${space}${v.code.slice(0, 4)}${space}${v.code.slice(4)}${space}`;
    assert.equal(hex(fromBase32(pasted, v.hex.length / 2) as Uint8Array), v.hex, `U+${space.charCodeAt(0).toString(16)}`);
  }
});

test('jsonNumbers are what String() writes for each parsed number', () => {
  for (const v of vectors.jsonNumbers) assert.equal(String(JSON.parse(v.json)), v.string, v.json);
});
