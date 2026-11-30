import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { fields, hkdf, utf8 } from '../src/bytes.js';
import { isClearPath, openBody, openName, sealBody, sealKeysOf, sealName } from '../src/sealed.js';

const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => Number.parseInt(x, 16));
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const url = new URL('./vectors/sealed.json', import.meta.url);

const ACCOUNT_KEY = '202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f';
const NONCE = '000102030405060708090a0b';
const CHUNK = `player/streams/user-state/ab3_x-q/incremental/${'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'}`;
const NAMES = [
  'player/README - DO NOT DELETE.txt',
  'devices/ab3_x-q.json',
  'player/tombstones/Ab3_x-Q.jsonl',
  CHUNK,
  'player/%4Aazz',
  // 31 and 32 bytes: one block, then the 0x80 pushes the second into two blocks.
  'player/aaaaaaaaaaaaaaaaaaaaaaaa',
  'player/aaaaaaaaaaaaaaaaaaaaaaaaa',
  'phonux/caf%C3%A9 é',
];
const BODIES = [
  { path: 'player/%4Aazz', modifiedAt: 1767225600000, counter: 1767225600123, content: '{"tracks":[1,2,3]}' },
  { path: CHUNK, modifiedAt: 1767225600000, counter: 0, content: '' },
  { path: 'devices/ab3_x-q.json', modifiedAt: 1, counter: 9007199254740991, content: 'roster entry' },
];
const CLEAR = ['keys/account.json', 'keys/recovery.sealed', 'pairing/16786d4e5ef74411.req', 'pairing/16786d4e5ef74411.grant', 'pairing/invite-16786d4e5ef74411.req', 'pairing/invite-16786d4e5ef74411.grant', `keys/retired/${'ab'.repeat(16)}.json`, `keys/handover/${'ab'.repeat(16)}/ab3_x-q.json`, 'keys/files-key.json', `files-list/${'ab'.repeat(16)}`];
const SEALED = ['devices/ab3_x-q.json', 'player/keys/account.json', 'pairing/16786D4E5EF74411.req', 'pairing/invite-16786D4E5EF74411.req', 'pairing/invited-16786d4e5ef74411.req', 'keys/devices.json', CHUNK, 'keys/files-key.jsonx', `files-list/${'AB'.repeat(16)}`, `player/files-list/${'ab'.repeat(16)}`];

async function build() {
  const keys = await sealKeysOf(fromHex(ACCOUNT_KEY));
  const names = [];
  for (const path of NAMES) names.push({ path, sealed: await sealName(keys, path) });
  const bodies = [];
  for (const b of BODIES) bodies.push({ ...b, sealed: toHex(await sealBody(keys, b.path, utf8(b.content), b.modifiedAt, b.counter, fromHex(NONCE))) });
  // The body 0.2 wrote: byte 1, the nonce, then AES-256-GCM with no counter in the associated data.
  const v1 = BODIES[0] as (typeof BODIES)[number];
  const key = await crypto.subtle.importKey('raw', await hkdf(fromHex(ACCOUNT_KEY), 'keepwell sealed v1 body'), 'AES-GCM', false, ['encrypt']);
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: fromHex(NONCE), additionalData: fields('body', 1, v1.path, v1.modifiedAt) }, key, utf8(v1.content)));
  const unCounted = { path: v1.path, modifiedAt: v1.modifiedAt, content: v1.content, sealed: toHex(new Uint8Array([1, ...fromHex(NONCE), ...box])) };
  const first = bodies[0] as (typeof bodies)[number];
  const negative = [
    { why: 'moved to another path', path: 'player/jazz', modifiedAt: first.modifiedAt, sealed: first.sealed },
    { why: 'edit time changed', path: first.path, modifiedAt: first.modifiedAt + 1, sealed: first.sealed },
    { why: 'counter raised', path: first.path, modifiedAt: first.modifiedAt, sealed: `03${(BigInt(first.counter) + 1n).toString(16).padStart(16, '0')}${first.sealed.slice(18)}` },
    { why: 'unknown version byte', path: first.path, modifiedAt: first.modifiedAt, sealed: `04${first.sealed.slice(2)}` },
    { why: 'too short for a tag', path: first.path, modifiedAt: first.modifiedAt, sealed: first.sealed.slice(0, 2 + 16 + 24 + 30) },
  ];
  return {
    description:
      'Tiamat Drive sealed names and bodies, as SPEC.md "Tiamat Drive" defines them, under the account key of account.json. A port must produce exactly these names and, with the nonce given, these bodies; must open the uncounted body 0.2 wrote; must refuse every negative body; and must keep exactly the clear paths unsealed.',
    accountKey: ACCOUNT_KEY,
    nonce: NONCE,
    names,
    bodies,
    unCounted,
    negative,
    clear: CLEAR,
    sealed: SEALED,
  };
}

test('sealed store names and bodies match the spec vectors that ports test against', async () => {
  const built = await build();
  if (process.env.KEEPWELL_WRITE_VECTORS === '1') writeFileSync(url, `${JSON.stringify(built, null, 2)}\n`);
  const vectors = JSON.parse(readFileSync(url, 'utf8'));
  assert.deepEqual(vectors, built);
  const keys = await sealKeysOf(fromHex(ACCOUNT_KEY));
  for (const n of vectors.names) assert.deepEqual(await openName(keys, n.sealed), { path: n.path, legacy: false });
  for (const b of vectors.bodies) {
    const opened = await openBody(keys, b.path, fromHex(b.sealed), b.modifiedAt);
    assert.equal(opened && new TextDecoder().decode(opened.bytes), b.content);
    assert.equal(opened?.counter, b.counter);
  }
  const u = vectors.unCounted;
  const old = await openBody(keys, u.path, fromHex(u.sealed), u.modifiedAt);
  assert.equal(old && new TextDecoder().decode(old.bytes), u.content);
  assert.equal(old?.counter, undefined);
  for (const n of vectors.negative) assert.equal(await openBody(keys, n.path, fromHex(n.sealed), n.modifiedAt), null, n.why);
  for (const p of vectors.clear) assert.equal(isClearPath(p), true, p);
  for (const p of vectors.sealed) assert.equal(isClearPath(p), false, p);
});
