/** The box: save and open by name over Files, the name rule for two devices, and important files on a pool. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, box, createSync, memoryKeyStore, memorySyncProvider, pool } from '../src/index.js';
import type { SyncKv, SyncPoolDrive, SyncProvider } from '../src/index.js';

const T0 = 1_800_000_000_000;
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
type Memory = ReturnType<typeof memorySyncProvider>;
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const text = (s: string) => new TextEncoder().encode(s);

/** Two devices of one account on `provider`; `clock` moves time forward for both. */
async function two(provider: SyncProvider) {
  const clock = { t: T0 };
  const make = async () => {
    const sync = createSync({ provider, kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
    const url = new URL(await sync.signInUrl());
    await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
    return sync;
  };
  const a = await make();
  await a.setUpAccountKey('Mac');
  const b = await make();
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  assert.equal(await b.checkPairing(), 'paired');
  return { clock, a, b };
}

function drive(id: string) {
  const mem = Object.assign(memorySyncProvider(), { id });
  return { provider: mem as SyncProvider, files: mem.files as Memory['files'], id };
}
const member = (d: ReturnType<typeof drive>, limitBytes: number): SyncPoolDrive => ({ provider: d.provider, token: async () => 't', limitBytes });
async function onPool(limits: number[], importantCopies?: number) {
  const drives = limits.map((_, i) => drive(`d${i}`));
  const p = pool({ drives: drives.map((d, i) => member(d, limits[i] as number)), folder: 'box', ...(importantCopies ? { importantCopies } : {}) });
  const sync = createSync({ provider: p, kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb' });
  await sync.signInWithCode('');
  await sync.setUpAccountKey('Mac');
  return { drives, p, sync };
}
const copiesHeld = (drives: ReturnType<typeof drive>[], id: string) => drives.filter((d) => [...d.files.keys()].some((n) => n.startsWith(`files/${id}/`))).length;

test('save then open returns the same bytes, text, blob and stream, and a second save replaces the content', async () => {
  const { a } = await two(memorySyncProvider());
  const files = box(a);
  const photo = new Uint8Array(10_000).map((_, i) => i % 251);
  const saved = await files.save('trip.jpg', photo);
  assert.deepEqual([saved.name, saved.size, saved.important], ['trip.jpg', 10_000, false]);
  assert.deepEqual(await files.open('trip.jpg'), photo);
  assert.deepEqual(await files.open('trip.jpg', { as: 'bytes' }), photo);
  await files.save('notes.txt', 'héllo');
  assert.equal(await files.open('notes.txt', { as: 'text' }), 'héllo');
  assert.deepEqual(new Uint8Array(await (await files.open('notes.txt', { as: 'blob' })).arrayBuffer()), text('héllo'));
  const chunks: Uint8Array[] = [];
  const reader = (await files.open('trip.jpg', { as: 'stream' })).getReader();
  for (let r = await reader.read(); !r.done; r = await reader.read()) chunks.push(r.value);
  assert.deepEqual(Buffer.concat(chunks), Buffer.from(photo));
  await files.save('notes.txt', 'second');
  assert.equal(await files.open('notes.txt', { as: 'text' }), 'second');
  assert.deepEqual((await files.list()).map((f) => [f.name, f.size]), [['notes.txt', 6], ['trip.jpg', 10_000]]);
});

test('a missing name is not-stored and a name with an empty part is invalid-name', async () => {
  const { a } = await two(memorySyncProvider());
  const files = box(a);
  await assert.rejects(files.open('nothing'), isCode('not-stored'));
  await assert.rejects(files.save('a//b', 'x'), isCode('invalid-name'));
  await assert.rejects(files.save('/a', 'x'), isCode('invalid-name'));
  await assert.rejects(files.remove('nothing'), isCode('not-stored'));
  assert.deepEqual(await files.list(), []);
});

test('a slash makes folders, and another device opens the file by the same name', async () => {
  const { a, b } = await two(memorySyncProvider());
  await box(a).save('photos/2026/trip.jpg', 'sea');
  assert.equal(await box(b).open('photos/2026/trip.jpg', { as: 'text' }), 'sea');
  const names = (await a.filesList().list()).entries.map((e) => `${e.kind}:${e.name}`).sort();
  assert.deepEqual(names, ['file:trip.jpg', 'folder:2026', 'folder:photos']);
});

test('nothing readable is stored: no name, no content, on the provider', async () => {
  const provider = memorySyncProvider();
  const { a } = await two(provider);
  await box(a).save('secret-plans.txt', 'needle-in-the-content');
  const raw = [...provider.files.entries()];
  assert.ok(raw.length > 0, 'something was stored');
  for (const [name, f] of raw) {
    assert.ok(!name.includes('secret-plans'), `${name} leaks the name`);
    assert.ok(!Buffer.from(f.bytes).includes('secret-plans') && !Buffer.from(f.bytes).includes('needle-in-the-content'), `${name} leaks`);
  }
});

test('a chunk the store damaged is refused, not handed back', async () => {
  const provider = memorySyncProvider();
  const { a } = await two(provider);
  const files = box(a);
  await files.save('a.bin', new Uint8Array(1000).fill(7));
  const chunk = [...provider.files.keys()].find((n) => /^files\/[0-9a-f]{32}\/[0-9a-f]{32}\/\d+\./.test(n)) as string;
  assert.ok(chunk, 'a chunk exists to damage');
  const held = provider.files.get(chunk) as { bytes: Uint8Array };
  held.bytes = new Uint8Array(held.bytes).map((b) => b ^ 1);
  await assert.rejects(files.open('a.bin'), isCode('unreadable'));
});

test('two devices saving one new name at once keep both: the newer wins the name, the other is renamed', async () => {
  const { a, b, clock } = await two(memorySyncProvider());
  await Promise.all([box(a).save('doc.txt', 'from a'), box(b).save('doc.txt', 'from b')]);
  clock.t += 1000;
  const seen = await box(a).list();
  assert.equal(seen.length, 2, 'both files kept');
  assert.ok(seen.some((f) => f.name === 'doc.txt'));
  assert.ok(seen.some((f) => /^doc\.txt \(other device [0-9a-f]{4}\)$/.test(f.name)));
  const contents = await Promise.all(seen.map((f) => box(b).open(f.name, { as: 'text' })));
  assert.deepEqual(contents.sort(), ['from a', 'from b']);
  assert.deepEqual((await box(b).list()).map((f) => f.name), seen.map((f) => f.name), 'the other device agrees');
});

test('remove moves to the bin, forever removes the bytes too', async () => {
  const provider = memorySyncProvider();
  const { a } = await two(provider);
  const files = box(a);
  await files.save('keep.txt', 'k');
  await files.save('gone.txt', 'g');
  const id = (await a.filesList().list()).entries.find((e) => e.name === 'gone.txt')?.id as string;
  await files.remove('gone.txt');
  assert.deepEqual((await files.list()).map((f) => f.name), ['keep.txt']);
  assert.equal((await a.filesList().listBin()).length, 1);
  assert.ok([...provider.files.keys()].some((n) => n.startsWith(`files/${id}/`)), 'the bin keeps the bytes');
  await files.remove('keep.txt', { forever: true });
  const kept = (await a.filesList().list()).entries.length + (await a.filesList().listBin()).length;
  assert.equal(kept, 1, 'only the binned file is left');
});

test('forever leaves no file bytes on the store', async () => {
  const provider = memorySyncProvider();
  const { a } = await two(provider);
  const files = box(a);
  await files.save('x.txt', 'x');
  await files.remove('x.txt', { forever: true });
  assert.deepEqual([...provider.files.keys()].filter((n) => n.startsWith('files/')), []);
});

test('an important file gets three copies on a pool, an ordinary one keeps one', async () => {
  const { drives, p, sync } = await onPool([1_000_000, 1_000_000, 1_000_000]);
  const files = box(sync, { pool: p });
  const plain = await files.save('plain.txt', 'p');
  const vital = await files.save('passport.pdf', 'v', { important: true });
  const ids = new Map((await sync.filesList().list()).entries.map((e) => [e.name, e.id]));
  assert.equal(copiesHeld(drives, ids.get('plain.txt') as string), 1);
  assert.equal(copiesHeld(drives, ids.get('passport.pdf') as string), 3);
  assert.deepEqual([plain.important, vital.important, vital.copies], [false, true, { have: 3, wanted: 3 }]);
  assert.deepEqual(await files.status(), { files: 2, important: 1, short: 0 });
});

test('with nowhere to put the copies the box says so instead of reporting success', async () => {
  const { p, sync } = await onPool([1_000_000, 1_000_000, 0]);
  const files = box(sync, { pool: p });
  const saved = await files.save('passport.pdf', 'v', { important: true });
  assert.deepEqual(saved.copies, { have: 2, wanted: 3 });
  assert.deepEqual(await files.status(), { files: 1, important: 1, short: 1 });
});

test('clearing important leaves the extra copies for the next balance, which trims them', async () => {
  const { drives, p, sync } = await onPool([1_000_000, 1_000_000, 1_000_000]);
  const files = box(sync, { pool: p });
  await files.save('a.txt', 'a', { important: true });
  const id = (await sync.filesList().list()).entries[0]?.id as string;
  assert.equal(copiesHeld(drives, id), 3);
  await files.save('a.txt', 'a2', { important: false });
  assert.equal(copiesHeld(drives, id), 3, 'saving never removes a copy');
  const r = await p.balance({ device: 'Mac' });
  assert.ok(r.trimmed > 0, 'extra copies were removed');
  assert.deepEqual(p.copiesOf(id), { have: 1, wanted: 1 });
  assert.equal((await files.open('a.txt', { as: 'text' })), 'a2');
  assert.equal((await files.list())[0]?.important, false);
});

test('the Files list writes format 2 only for an important entry, and back to 1 when cleared', async () => {
  const provider = memorySyncProvider();
  const { a } = await two(provider);
  const files = box(a);
  await files.save('f.txt', 'x');
  const record = () => [...provider.files.entries()].filter(([n]) => n.startsWith('files-list/')).map(([, f]) => f.bytes[0]);
  assert.deepEqual(record(), [1]);
  await files.save('f.txt', 'x', { important: true });
  assert.deepEqual(record(), [2]);
  await files.save('f.txt', 'x', { important: false });
  assert.deepEqual(record(), [1]);
});

test('setImportant refuses a folder and an unlisted id', async () => {
  const { a } = await two(memorySyncProvider());
  const list = a.filesList();
  const folder = await list.addFolder({ name: 'f' });
  await assert.rejects(list.setImportant(folder.id, true), isCode('conflict'));
  await assert.rejects(list.setImportant('0'.repeat(32), true), isCode('not-stored'));
});


test('a name that cannot be listed stores nothing, and a name is a file or a folder, not both', async () => {
  const provider = memorySyncProvider();
  const { a } = await two(provider);
  const files = box(a);
  const before = provider.files.size;
  for (const bad of ['a'.repeat(300), 'x/..', '.', 'a\u0001b', `ok/${'z'.repeat(300)}`]) await assert.rejects(files.save(bad, 'x'), isCode('invalid-name'));
  assert.equal(provider.files.size, before, 'nothing was stored');
  await files.save('dup', 'file');
  await assert.rejects(files.save('dup/inner', 'x'), isCode('conflict'));
  await files.save('dir/inner', 'x');
  await assert.rejects(files.save('dir', 'x'), isCode('conflict'));
  assert.deepEqual((await files.list()).map((f) => f.name), ['dir/inner', 'dup']);
});

test('a balance on a pool that was never told which files are important trims none of them', async () => {
  const { drives, p, sync } = await onPool([1_000_000, 1_000_000, 1_000_000]);
  await box(sync, { pool: p }).save('passport.pdf', 'v', { important: true });
  const id = (await sync.filesList().list()).entries[0]?.id as string;
  assert.equal(copiesHeld(drives, id), 3);
  // A new pool over the same drives, as after an app restart, before any box call.
  const fresh = pool({ drives: drives.map((d) => member(d, 1_000_000)), folder: 'box' });
  const r = await fresh.balance({ device: 'Mac' });
  assert.equal(r.trimmed, 0);
  assert.equal(copiesHeld(drives, id), 3);
  fresh.important([]);
  assert.ok((await fresh.balance({ device: 'Mac' })).trimmed > 0, 'the control: once told none are important, the extras go');
});
