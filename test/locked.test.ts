/** keepwell locked spaces: content under the vault key, names on paired devices, and files that cannot be altered unseen. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  SyncError,
  createLockedSpace,
  readLockedCard,
  rewrapLockedSpace,
  sealLockedSpace,
  unlockLockedSpace,
} from '../src/index.js';
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const bytes = (s: string) => new TextEncoder().encode(s);
const str = (b: Uint8Array) => new TextDecoder().decode(b);
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => Number.parseInt(x, 16));
const accountKey = crypto.getRandomValues(new Uint8Array(32));
const vaultKey = crypto.getRandomValues(new Uint8Array(32));
const keys = { accountKey, vaultKey };
const headerOf = (file: Uint8Array) => JSON.parse(str(file.slice(8, 8 + new DataView(file.buffer, file.byteOffset + 4, 4).getUint32(0))));

async function sealed(name = 'Taxes 2026', body = 'secret body') {
  const space = await createLockedSpace({ ...keys, spaceId: 'space-1' });
  return sealLockedSpace(space, { name, card: { panels: 3, bytes: 1234 }, body: bytes(body) });
}

test('a paired device reads the name and card with the account key, and the content only with the vault key', async () => {
  const { bytes: file } = await sealed();
  const card = await readLockedCard(file, accountKey);
  assert.deepEqual({ spaceId: card.spaceId, version: card.version, card: card.card, name: card.name, rolledBack: card.rolledBack }, { spaceId: 'space-1', version: 1, card: { panels: 3, bytes: 1234 }, name: 'Taxes 2026', rolledBack: false });
  await assert.rejects(unlockLockedSpace(file, { accountKey, vaultKey: crypto.getRandomValues(new Uint8Array(32)) }), isCode('unreadable'), 'another vault key');
  const open = await unlockLockedSpace(file, keys);
  assert.equal(str(open.body), 'secret body');
  assert.deepEqual(open.streamKey, card.streamKey);
});

test('the folder shows neither the name nor the content', async () => {
  const { bytes: file } = await sealed('Very Private Name', 'very private body');
  const text = Buffer.from(file).toString('latin1');
  assert.ok(!text.includes('Very Private') && !text.includes('very private'));
  assert.ok(!text.includes(Buffer.from('Very Private Name').toString('base64url').slice(0, 12)));
});

test('a new seal bumps the version, and an older file reads as rolled back', async () => {
  const first = await sealed();
  const second = await sealLockedSpace(first.space, { name: 'Taxes', card: { panels: 4 }, body: bytes('v2') });
  assert.equal(second.space.version, 2);
  assert.equal((await readLockedCard(second.bytes, accountKey, 2)).rolledBack, false);
  assert.equal((await readLockedCard(first.bytes, accountKey, 2)).rolledBack, true);
  assert.equal((await unlockLockedSpace(first.bytes, { ...keys, seenVersion: 2 })).rolledBack, true);
  const reopened = await unlockLockedSpace(second.bytes, keys);
  assert.equal((await sealLockedSpace(reopened.space, { name: 'x', card: {}, body: bytes('v3') })).space.version, 3);
});

test('another account key cannot read the card, and a merge rewraps under the other account', async () => {
  const { bytes: file } = await sealed();
  const other = { accountKey: crypto.getRandomValues(new Uint8Array(32)), vaultKey: crypto.getRandomValues(new Uint8Array(32)) };
  await assert.rejects(readLockedCard(file, other.accountKey), isCode('not-paired'));
  const moved = await rewrapLockedSpace(file, keys, other);
  await assert.rejects(readLockedCard(moved, accountKey), isCode('not-paired'));
  await assert.rejects(unlockLockedSpace(moved, { accountKey: other.accountKey, vaultKey }), isCode('unreadable'), 'the old vault key');
  assert.equal((await readLockedCard(moved, other.accountKey)).name, 'Taxes 2026');
  assert.equal(str((await unlockLockedSpace(moved, other)).body), 'secret body');
  await assert.rejects(rewrapLockedSpace(file, { accountKey, vaultKey: other.vaultKey }, other), isCode('unreadable'), 'a merge needs the vault key the space is under');
});

test("the folder cannot tell a name's length within a 32-byte block", async () => {
  const sizeOf = async (name: string) => headerOf((await sealed(name)).bytes).name.sealed.length;
  assert.equal(await sizeOf('Tax'), await sizeOf('Correspondence with the lawyer'));
  assert.notEqual(await sizeOf('a'.repeat(31)), await sizeOf('a'.repeat(32)), 'a name of 32 bytes or more takes the next block');
  for (const name of ['', 'a'.repeat(31), 'a'.repeat(32), 'Ünïcödé 名前']) assert.equal((await readLockedCard((await sealed(name)).bytes, accountKey)).name, name);
});

test('the folder cannot tell a small edit from a body size within a 4 KiB block', async () => {
  const bodyOf = async (body: string) => {
    const { bytes: file } = await sealed('n', body);
    return file.length - 8 - new DataView(file.buffer, file.byteOffset + 4, 4).getUint32(0);
  };
  assert.equal(await bodyOf(''), 4096 + 16);
  assert.equal(await bodyOf('a'), await bodyOf('a'.repeat(4095)));
  assert.equal(await bodyOf('a'.repeat(4096)), 8192 + 16, 'a body of 4096 bytes or more takes the next block');
  for (const body of ['', 'a'.repeat(4095), 'a'.repeat(4096), '\u0000\u0080']) assert.equal(str((await unlockLockedSpace((await sealed('n', body)).bytes, keys)).body), body);
});

test('every space gets its own space secret', async () => {
  const a = await createLockedSpace({ ...keys, spaceId: 'same' });
  const b = await createLockedSpace({ ...keys, spaceId: 'same' });
  assert.notDeepEqual(a.streamKey, b.streamKey);
});

test('every save of one space uses a fresh nonce under its one content key', async () => {
  let { space } = await sealed();
  const nonces = new Set<string>();
  for (let i = 0; i < 5; i++) {
    const next = await sealLockedSpace(space, { name: 'n', card: {}, body: bytes('same') });
    const h = headerOf(next.bytes);
    nonces.add(h.body.nonce).add(h.name.nonce);
    space = next.space;
  }
  assert.equal(nonces.size, 10, 'a repeated AES-GCM nonce under one key leaks both plaintexts');
});

test('an altered card, name or body, or a header from another space, is refused', async () => {
  const { bytes: file } = await sealed();
  const length = new DataView(file.buffer, file.byteOffset + 4, 4).getUint32(0);
  const header = headerOf(file);
  const rebuild = (h: unknown, body = file.slice(8 + length)) => {
    const hb = bytes(JSON.stringify(h));
    const out = new Uint8Array(8 + hb.length + body.length);
    out.set(file.slice(0, 4));
    new DataView(out.buffer).setUint32(4, hb.length);
    out.set(hb, 8);
    out.set(body, 8 + hb.length);
    return out;
  };
  const card = rebuild({ ...header, manifest: header.manifest.replace('"panels":3', '"panels":30') });
  await assert.rejects(readLockedCard(card, accountKey), isCode('unreadable'));
  const other = await createLockedSpace({ ...keys, spaceId: 'space-2' });
  const otherHeader = headerOf((await sealLockedSpace(other, { name: 'x', card: {}, body: bytes('x') })).bytes);
  await assert.rejects(readLockedCard(rebuild({ ...header, space: otherHeader.space }), accountKey), isCode('unreadable'), "another space's secret");
  await assert.rejects(readLockedCard(rebuild({ ...header, name: otherHeader.name }), accountKey), isCode('unreadable'), "another space's name");
  // Every header field is bound to the name, so these fail on any paired device, before the vault is asked for.
  await assert.rejects(readLockedCard(rebuild({ ...header, content: otherHeader.content }), accountKey), isCode('unreadable'), "another space's content key");
  await assert.rejects(readLockedCard(rebuild({ ...header, vaultId: '00'.repeat(16) }), accountKey), isCode('unreadable'), 'another vault id');
  await assert.rejects(readLockedCard(rebuild({ ...header, keyId: '00'.repeat(16) }), accountKey), isCode('unreadable'), 'a key id altered on a file this key opens');
  const flipped = file.slice();
  flipped[flipped.length - 1] = (flipped[flipped.length - 1] as number) ^ 1;
  await assert.rejects(unlockLockedSpace(flipped, keys), isCode('unreadable'));
  await assert.rejects(readLockedCard(file.slice(0, 20), accountKey), isCode('unreadable'), 'cut short');
  await assert.rejects(readLockedCard(bytes('not a locked file'), accountKey), isCode('unreadable'));
  await assert.rejects(readLockedCard(rebuild({ ...header, manifest: header.manifest.replace('"panels":3', '"panels":"three"') }), accountKey), isCode('unreadable'), 'a card that is not numbers');
});

test('only numbers go on the readable card, and bad inputs are refused before anything is made', async () => {
  const space = await createLockedSpace({ ...keys, spaceId: 's' });
  await assert.rejects(sealLockedSpace(space, { name: 'n', card: { title: 'Taxes' as unknown as number }, body: bytes('b') }), TypeError);
  await assert.rejects(createLockedSpace({ accountKey: new Uint8Array(16), vaultKey, spaceId: 's' }), TypeError);
  await assert.rejects(createLockedSpace({ accountKey, vaultKey: new Uint8Array(16), spaceId: 's' }), TypeError);
  await assert.rejects(createLockedSpace({ ...keys, spaceId: '' }), TypeError);
  const forged = { ...space, keyId: 'x', spaceSecret: new Uint8Array(32), contentKey: new Uint8Array(32), wrapped: {} };
  await assert.rejects(sealLockedSpace(forged, { name: 'n', card: {}, body: bytes('b') }), /not a space made by/, 'a handle not made here, however complete');
});

interface Vectors {
  accountKey: string;
  vaultKey: string;
  otherAccountKey: string;
  otherVaultKey: string;
  spaceId: string;
  name: string;
  body: string;
  version: number;
  card: Record<string, number>;
  streamKey: string;
  file: string;
  otherAccountFile: string;
  negative: { why: string; code: string; file: string; content?: boolean }[];
}
const vectors = JSON.parse(readFileSync(new URL('./vectors/locked.json', import.meta.url), 'utf8')) as Vectors;

test('locked files match the spec vectors, and every negative vector is refused for its reason', async () => {
  const key = fromHex(vectors.accountKey);
  const file = fromHex(vectors.file);
  const card = await readLockedCard(file, key);
  assert.deepEqual({ spaceId: card.spaceId, version: card.version, card: card.card, name: card.name }, { spaceId: vectors.spaceId, version: vectors.version, card: vectors.card, name: vectors.name });
  assert.deepEqual(card.streamKey, fromHex(vectors.streamKey));
  const vault = fromHex(vectors.vaultKey);
  assert.equal(str((await unlockLockedSpace(file, { accountKey: key, vaultKey: vault })).body), vectors.body);
  await assert.rejects(unlockLockedSpace(file, { accountKey: key, vaultKey: fromHex(vectors.otherVaultKey) }), isCode('unreadable'));
  await assert.rejects(readLockedCard(fromHex(vectors.otherAccountFile), key), isCode('not-paired'));
  assert.equal((await readLockedCard(fromHex(vectors.otherAccountFile), fromHex(vectors.otherAccountKey))).name, vectors.name);
  for (const v of vectors.negative) {
    const read = v.content ? unlockLockedSpace(fromHex(v.file), { accountKey: key, vaultKey: vault }) : readLockedCard(fromHex(v.file), key);
    await assert.rejects(read, isCode(v.code), v.why);
  }
  // A file this build seals opens the same way a port's does.
  const reopened = await unlockLockedSpace(file, { accountKey: key, vaultKey: vault });
  const resealed = await sealLockedSpace(reopened.space, { name: vectors.name, card: vectors.card, body: reopened.body });
  assert.equal((await readLockedCard(resealed.bytes, key)).version, vectors.version + 1);
});

test('a file whose header is not the shape a locked space has reads as unreadable, never as a crash', async () => {
  const { bytes: file } = await sealed();
  const withHeader = (header: unknown) => {
    const text = bytes(JSON.stringify(header));
    const out = new Uint8Array(8 + text.length);
    out.set(file.slice(0, 4));
    new DataView(out.buffer).setUint32(4, text.length);
    out.set(text, 8);
    return out;
  };
  const real = headerOf(file) as Record<string, unknown>;
  const { name: _name, ...noName } = real;
  const { body: _body, ...noBody } = real;
  for (const header of [null, 5, [], { ...real, manifest: 'null' }, { ...real, manifest: '5' }, noName, noBody, { ...real, space: null }, { ...real, content: 'x' }, { ...real, keyId: 7 }]) {
    await assert.rejects(readLockedCard(withHeader(header), accountKey), isCode('unreadable'), JSON.stringify(header));
    await assert.rejects(unlockLockedSpace(withHeader(header), keys), isCode('unreadable'), JSON.stringify(header));
  }
});
