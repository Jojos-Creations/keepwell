import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sharingSafetyCode } from '../src/index.js';
import { SAFETY_ITERATIONS, safetyHalf } from '../src/safetyCode.js';

interface Vectors {
  iterations: number;
  vectors: { keys: [string, string]; halves: [string, string]; code: string }[];
}
const vectors = JSON.parse(readFileSync(new URL('./vectors/safetyCode.json', import.meta.url), 'utf8')) as Vectors;
const randomKey = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');

test('safety codes match the vectors the ports and other apps are held to, and SPEC.md states the same ones', () => {
  assert.equal(vectors.iterations, SAFETY_ITERATIONS);
  assert.ok(vectors.vectors.length >= 2);
  const spec = readFileSync(new URL('../SPEC.md', import.meta.url), 'utf8');
  for (const v of vectors.vectors) {
    assert.deepEqual(v.keys.map(safetyHalf), v.halves);
    assert.equal(sharingSafetyCode(v.keys[0], v.keys[1]), v.code);
    for (const text of [...v.keys, v.code]) assert.ok(spec.includes(text), `SPEC.md holds ${text}`);
  }
});

test('a safety code is the same in either order, 12 groups of five digits, and changes with either key', () => {
  const a = randomKey();
  const b = randomKey();
  const code = sharingSafetyCode(a, b);
  assert.equal(sharingSafetyCode(b, a), code);
  assert.match(code, /^\d{5}( \d{5}){11}$/);
  assert.notEqual(sharingSafetyCode(a, randomKey()), code);
  assert.notEqual(sharingSafetyCode(randomKey(), b), code);
  // Each person's half stays whole in the code, so a server that picks one key moves only that key's half.
  assert.ok(code.replace(/ /g, '').includes(safetyHalf(a)));
  assert.ok(code.replace(/ /g, '').includes(safetyHalf(b)));
});

test('a safety code refuses anything but a 32-byte key in base64url', () => {
  for (const bad of ['', 'AAAA', `${randomKey()}A`, `${randomKey().slice(0, 42)}+`]) assert.throws(() => sharingSafetyCode(bad, randomKey()), TypeError, bad);
});
