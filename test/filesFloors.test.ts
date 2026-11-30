/**
 * The Files floors: a device never goes back on a Files list record, a file head, a file history or the Files key
 * file it has seen, on a plain drive and on Tiamat Drive. Each replay keeps the stored bytes from earlier and writes
 * them back under the same name, so the dishonest server is the test's own store.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, memoryKeyStore, memorySyncProvider, tiamat } from '../src/index.js';
import type { Sync, SyncFilesKey, SyncKv, SyncProvider } from '../src/index.js';
import { FILES_KEY_PATH } from '../src/filesKey.js';
import { filesFloorsOf } from '../src/filesFloors.js';
import { internalsOf } from '../src/engine.js';
import { aesKey, b64url, fields, hex, hkdf } from '../src/bytes.js';
import { tiamatServer } from './tiamatServer.js';

const DAY = 86_400_000;
const T0 = 1_800_000_000_000;
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const memoryKv = (): SyncKv & { readonly map: Map<string, string>; sets: string[] } => {
  const map = new Map<string, string>();
  const kv = {
    map,
    sets: [] as string[],
    get: async (k: string) => map.get(k),
    set: async (k: string, v: string) => {
      kv.sets.push(k);
      map.set(k, v);
    },
  };
  return kv;
};
const id = (n: number) => n.toString(16).padStart(32, '0');
const fileKey = (n: number) => new Uint8Array(32).fill(n);
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 7) & 0xff);
const listPath = (n: number) => `files-list/${id(n)}`;
type Clock = { t: number };

/** One store, as the devices see it and as the test, standing in for the server, can rewrite it. */
interface World {
  readonly kind: 'drive' | 'Tiamat Drive';
  readonly clock: Clock;
  device(kv?: SyncKv): Promise<Sync>;
  get(name: string): Uint8Array | undefined;
  /** Writes `bytes` back under `name` with a new revision, as a store handing back an older copy would. */
  put(name: string, bytes: Uint8Array, modifiedAt?: number): void;
  /** When the store says `name` was written: a sealed body is bound to it, so a replay keeps it. */
  modifiedAt(name: string): number | undefined;
  remove(name: string): void;
  names(): string[];
}

function drive(): World {
  const provider = memorySyncProvider();
  const files = provider.files as Map<string, { rev: string; modifiedAt: number; bytes: Uint8Array }>;
  const clock = { t: T0 };
  let n = 0;
  return {
    kind: 'drive',
    clock,
    device: (kv) => signedIn(provider, clock, tokenFetch, kv),
    get: (name) => files.get(name)?.bytes.slice(),
    put: (name, b, at = clock.t) => void files.set(name, { rev: `replay${++n}`, modifiedAt: at, bytes: b.slice() }),
    modifiedAt: (name) => files.get(name)?.modifiedAt,
    remove: (name) => void files.delete(name),
    names: () => [...files.keys()],
  };
}

function tiamatDrive(): World {
  const server = tiamatServer();
  const clock = { t: T0 };
  let n = 0;
  return {
    kind: 'Tiamat Drive',
    clock,
    device: (kv) => signedIn(tiamat({ clientId: 'drive-app', folder: 'drive', fetch: server.fetch }), clock, server.fetch, kv),
    get: (name) => server.objects.get(name)?.bytes.slice(),
    put: (name, b, at = clock.t) => void server.objects.set(name, { rev: `replay${++n}`, modifiedAt: at, bytes: b.slice() }),
    modifiedAt: (name) => server.objects.get(name)?.modifiedAt,
    remove: (name) => void server.objects.delete(name),
    names: () => [...server.objects.keys()],
  };
}

async function signedIn(provider: SyncProvider, clock: Clock, fetchFn: typeof fetch, kv: SyncKv = memoryKv()): Promise<Sync> {
  const sync = createSync({ provider, kv, keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: fetchFn, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

/** The first device sets the account up; `pair` brings in another. */
async function account(world: World) {
  const a = await world.device();
  await a.setUpAccountKey('Mac');
  const pair = async (name: string, kv?: SyncKv) => {
    world.clock.t += 1000;
    const d = await world.device(kv);
    const { code } = await d.requestPairing(name);
    await a.approvePairing(code);
    assert.equal(await d.checkPairing(), 'paired');
    await a.devices();
    return d;
  };
  return { a, pair };
}

const names = async (d: Sync, key?: SyncFilesKey) => (await d.filesList(key ? { key } : undefined).list()).entries.map((e) => e.name);
const worlds = [drive, tiamatDrive];

for (const make of worlds) {
  test(`${make().kind}: a list entry older than one this device saw is left out and counted, and nothing is written over it`, async () => {
    const world = make();
    const { a, pair } = await account(world);
    const b = await pair('iPad');
    const list = a.filesList();
    await list.addFile({ fileId: id(1), fileKey: fileKey(1), name: 'report.pdf', size: 1 });
    await list.addFile({ fileId: id(2), fileKey: fileKey(2), name: 'other.txt', size: 1 });
    assert.deepEqual(await names(b), ['other.txt', 'report.pdf'], 'the iPad saw the first name, not the second');
    const before = world.get(listPath(1)) as Uint8Array;
    world.clock.t += 1000;
    await list.rename(id(1), 'report final.pdf');
    const newest = world.get(listPath(1)) as Uint8Array;
    world.put(listPath(1), before);

    assert.deepEqual(await list.list(), { entries: (await list.list()).entries, skipped: 0, rolledBack: 1 });
    assert.deepEqual(await names(a), ['other.txt']);
    assert.deepEqual(await list.listBin(), []);
    await assert.rejects(list.get(id(1)), isCode('rolled-back'));
    for (const call of [() => list.rename(id(1), 'mine'), () => list.trash(id(1)), () => list.update(id(1), { size: 2 }), () => list.move(id(1), null), () => list.setFileKey(id(1), fileKey(9))]) {
      await assert.rejects(call(), isCode('rolled-back'));
    }
    assert.deepEqual(world.get(listPath(1)), before, 'nothing was written on top of it');

    // Negative control: the iPad never saw the rename, so the replayed copy is what it knows.
    assert.deepEqual(await names(b), ['other.txt', 'report.pdf'], 'the replay really is in the store');

    // Listing again is how an app tries again: once the store sends the newest copy the entry is back.
    world.put(listPath(1), newest);
    assert.deepEqual(await list.list().then((l) => [l.entries.map((e) => e.name), l.rolledBack]), [['other.txt', 'report final.pdf'], 0]);
  });

  test(`${make().kind}: a sweep does not act on a bin time the store handed back older`, async () => {
    const world = make();
    const { a, pair } = await account(world);
    const list = a.filesList();
    await list.addFile({ fileId: id(1), fileKey: fileKey(1), name: 'kept.txt', size: 1 });
    await list.trash(id(1));
    const trashed = world.get(listPath(1)) as Uint8Array;
    world.clock.t += 1000;
    await list.restore(id(1));
    world.clock.t += 31 * DAY;
    world.put(listPath(1), trashed);
    assert.deepEqual(await list.sweepBin(), []);
    assert.deepEqual(world.get(listPath(1)), trashed, 'the entry is still there');
    await assert.rejects(list.purge(id(1)), isCode('rolled-back'));
    await assert.rejects(list.restore(id(1)), isCode('rolled-back'));
    assert.deepEqual(world.get(listPath(1)), trashed);
    // Negative control: a device that never saw the restore sweeps it.
    const fresh = await pair('Phone');
    assert.deepEqual((await fresh.filesList().sweepBin()).map((e) => e.name), ['kept.txt']);
  });

  test(`${make().kind}: an older head is refused, and a save stops before it moves anything`, async () => {
    const world = make();
    const { a } = await account(world);
    const k = fileKey(4);
    await a.saveFileVersion(id(4), k, bytes(100, 1));
    const head1 = world.get(`files/${id(4)}/head`) as Uint8Array;
    world.clock.t += 1000;
    await a.saveFileVersion(id(4), k, bytes(100, 2));
    world.put(`files/${id(4)}/head`, head1);
    await assert.rejects(a.fileHead(id(4), k), isCode('rolled-back'));
    const versions = (await a.listFileVersions(id(4))).length;
    await assert.rejects(a.saveFileVersion(id(4), k, bytes(100, 3)), isCode('rolled-back'));
    await assert.rejects(a.setFileHead(id(4), k, '0'.repeat(32)), isCode('rolled-back'));
    assert.equal((await a.listFileVersions(id(4))).length, versions, 'no version was uploaded');
    assert.deepEqual(world.get(`files/${id(4)}/head`), head1);
    // Negative control: a device with no memory of the newer head reads the replayed one.
    const fresh = await world.device();
    assert.ok(await fresh.fileHead(id(4), k));
  });

  test(`${make().kind}: an older history is refused, past the window in which a sealed store would catch it, and a sweep purges nothing`, async () => {
    const world = make();
    const { a, pair } = await account(world);
    const b = await pair('iPad');
    const k = fileKey(5);
    await a.saveFileVersion(id(5), k, bytes(100, 1));
    await a.trashFile(id(5), k, { keepDays: 7 });
    await b.fileHistory(id(5), k);
    const before = new Map(world.names().map((n) => [n, world.get(n) as Uint8Array]));
    const times = new Map(world.names().map((n) => [n, world.modifiedAt(n)]));
    world.clock.t += 1000;
    await a.restoreFile(id(5), k);
    const changed = world.names().filter((n) => before.has(n) && !Buffer.from(before.get(n) as Uint8Array).equals(Buffer.from(world.get(n) as Uint8Array)));
    assert.equal(changed.length, 1, 'only the history changed on the restore');
    const history = changed[0] as string;
    // Past the sealed store's own window, so only the Files floor is left to catch it.
    world.clock.t += 91 * DAY;
    world.put(history, before.get(history) as Uint8Array, times.get(history));
    const swept = await a.sweepFiles([{ fileId: id(5), fileKey: k }]);
    assert.deepEqual(swept, { removedVersions: 0, purgedFiles: 0, freedBytes: 0, failed: [id(5)] });
    // The Files floor's own refusal: the sealed layer forgot its counter after 90 days.
    await assert.rejects(a.fileHistory(id(5), k), (e) => isCode('rolled-back')(e) && /handed back an older copy of the history/.test((e as Error).message));
    await assert.rejects(a.purgeFile(id(5), k), isCode('rolled-back'));
    assert.ok(world.get(`files/${id(5)}/head`), 'the file is still there');
    // Negative control: the iPad saw only the deleted history, so it takes the replay as current.
    assert.ok((await b.fileHistory(id(5), k))?.deleted);
  });

  test(`${make().kind}: an older Files key file is refused and no new key is made over it`, async () => {
    const world = make();
    const { a, pair } = await account(world);
    const b = await pair('iPad');
    await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
    await b.filesKey();
    const first = world.get(FILES_KEY_PATH) as Uint8Array;
    assert.equal((await a.rekeyFilesKey()).generation, 2);
    world.put(FILES_KEY_PATH, first);
    await assert.rejects(a.filesKey(), isCode('rolled-back'));
    await assert.rejects(a.rekeyFilesKey(), isCode('rolled-back'));
    await assert.rejects(a.filesList().list(), isCode('rolled-back'));
    assert.deepEqual(world.get(FILES_KEY_PATH), first, 'nothing was written over it');
    // Negative control: the iPad saw only generation 1.
    assert.equal((await b.filesKey()).generation, 1);
    // A store that drops the key file does not get a new first key made over it either.
    world.remove(FILES_KEY_PATH);
    await assert.rejects(a.filesKey(), isCode('rolled-back'));
    assert.equal(world.get(FILES_KEY_PATH), undefined);
  });

  test(`${make().kind}: a key file from before a revoke, under the retired account key, is refused rather than replaced`, async () => {
    const world = make();
    const { a, pair } = await account(world);
    const b = await pair('iPad');
    const c = await pair('Phone');
    await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
    await c.filesKey();
    const before = world.get(FILES_KEY_PATH) as Uint8Array;
    await a.revokeDevices([(await b.deviceId()).toLowerCase()]);
    const after = await a.filesKey();
    assert.equal(after.generation, 2);
    assert.equal((await c.filesKey()).keyId, after.keyId);
    world.put(FILES_KEY_PATH, before);
    for (const d of [a, c]) await assert.rejects(d.filesKey(), isCode('rolled-back'));
    assert.deepEqual(world.get(FILES_KEY_PATH), before, 'no third Files key was made over it');
  });
}

/** A list record for file `n` sealed under `key` as SPEC.md "Files list" lays it out, with counter `at`: what anyone holding that key can write. */
async function forged(key: { generation: number; keyId: string; key: Uint8Array }, n: number, name: string, at: number, kind: 'file' | 'folder' = 'file'): Promise<Uint8Array> {
  const body = { id: id(n), kind, name, parent: null, fileKey: kind === 'file' ? b64url(fileKey(n)) : null, size: kind === 'file' ? 1 : 0, modifiedAt: at, createdAt: at, deletedAt: null, counter: at };
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const entryKey = await aesKey(await hkdf(key.key, 'keepwell files-list v1 entry'));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: fields('files-list', 1, id(n), key.generation, key.keyId) }, entryKey, new TextEncoder().encode(JSON.stringify(body))));
  const out = new Uint8Array(17 + sealed.length);
  out[0] = 1;
  new DataView(out.buffer).setUint32(1, key.generation);
  out.set(nonce, 5);
  out.set(sealed, 17);
  return out;
}

test('after a rekey the old key writes nothing any device opens: not the rekeyer, not another, not one paired since, and a reseal lifts none of it', async () => {
  const world = drive();
  const { a, pair } = await account(world);
  const b = await pair('iPad');
  const c = await pair('Phone');
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  const stale = await b.filesKey();
  await a.rekeyFilesKey();
  assert.deepEqual((await a.filesKey()).earlier, [], 'the key file holds only the new key');
  // Whoever kept generation 1 writes a new entry, and a newer copy of an existing one.
  await b.filesList({ key: stale }).addFile({ fileId: id(2), fileKey: fileKey(2), name: 'planted', size: 1 });
  world.clock.t += 60_000;
  world.put(listPath(1), await forged(stale, 1, 'renamed by the old key', world.clock.t));
  const d = await pair('New phone');
  for (const device of [a, c, d]) {
    const listing = await device.filesList().list();
    assert.deepEqual(listing.entries, [], 'neither record opens');
    assert.equal(listing.skipped, 2);
  }
  assert.deepEqual(await a.filesList().reseal(), { resealed: 0, skipped: 2 });
  assert.equal(world.get(listPath(2))?.[4], 1, 'still under generation 1');
  // Negative control: the old key does open them, so the records really are there.
  assert.deepEqual(await names(b, stale), ['planted', 'renamed by the old key']);
});

test('a device that saw the key file without the old keys keeps them dropped when the store hands back the copy that still held them', async () => {
  const world = drive();
  const { a, pair } = await account(world);
  const b = await pair('iPad');
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  const stale = await b.filesKey();
  await a.rekeyFilesKey();
  await b.filesList({ key: stale }).addFile({ fileId: id(2), fileKey: fileKey(2), name: 'planted', size: 1 });
  world.put(FILES_KEY_PATH, await untrimmedCopy(a, stale));
  const handed = await a.filesKey();
  assert.equal(handed.generation, 2);
  assert.deepEqual(handed.earlier, [], 'the old key is not taken back from the older copy');
  assert.deepEqual(await names(a), ['one']);
  // A device with no floors, as a stated limit, takes the older copy and opens what the old key wrote.
  const fresh = await pair('New phone');
  assert.deepEqual(await names(fresh), ['one', 'planted']);
});

/** The generation 2 key file with generation 1 beside it, as the rekey wrote it before the reseal finished. */
async function untrimmedCopy(a: Sync, stale: SyncFilesKey): Promise<Uint8Array> {
  const current = await a.filesKey();
  const accountKey = await a.accountKey();
  const accountId = hex((await hkdf(accountKey, 'keepwell account v1 id')).slice(0, 16));
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify({ keys: [current, stale].map((k) => ({ generation: k.generation, key: b64url(k.key) })) }));
  const wrap = await aesKey(await hkdf(accountKey, 'keepwell files-key v1 wrap'));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: fields('files-key', 1, accountId, current.generation, current.keyId) }, wrap, plain));
  return new TextEncoder().encode(JSON.stringify({ format: 1, keyId: accountId, generation: current.generation, filesKeyId: current.keyId, nonce: b64url(nonce), sealed: b64url(sealed) }));
}

test('a rekey that stops partway keeps the old key in the key file, and the next reseal finishes and drops it', async () => {
  const world = drive();
  const { a } = await account(world);
  for (const n of [1, 2, 3]) await a.filesList().addFile({ fileId: id(n), fileKey: fileKey(n), name: `f${n}`, size: 1 });
  // The store fails on the second record the reseal writes.
  const root = internalsOf(a).root;
  const write = root.write.bind(root);
  let writes = 0;
  (root as { write: typeof root.write }).write = async (token, name, b, ifRev, at) => {
    if (name.startsWith('files-list/') && ++writes === 2) throw new SyncError('quota', 'the store is full');
    return write(token, name, b, ifRev, at);
  };
  await assert.rejects(a.rekeyFilesKey(), isCode('quota'));
  (root as { write: typeof root.write }).write = write;
  assert.deepEqual((await a.filesKey()).earlier.map((k) => k.generation), [1], 'nothing was dropped');
  assert.deepEqual(await names(a), ['f1', 'f2', 'f3']);
  assert.deepEqual(await a.filesList().reseal(), { resealed: 2, skipped: 0 });
  assert.deepEqual((await a.filesKey()).earlier, [], 'dropped once every record is under the new key');
  assert.deepEqual(await names(a), ['f1', 'f2', 'f3']);
});

test('an entry added while a rekey runs, landing after the rekey listed the records, is sealed again by the device that added it', async () => {
  const world = drive();
  const { a, pair } = await account(world);
  const b = await pair('iPad');
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  const root = internalsOf(b).root;
  const write = root.write.bind(root);
  let rekeyed = false;
  (root as { write: typeof root.write }).write = async (token, name, bytesIn, ifRev, at) => {
    // The iPad's record lands only after the Mac's whole rekey, listing, reseal and trim included.
    if (name === listPath(7) && !rekeyed) {
      rekeyed = true;
      await a.rekeyFilesKey();
    }
    return write(token, name, bytesIn, ifRev, at);
  };
  await b.filesList().addFile({ fileId: id(7), fileKey: fileKey(7), name: 'added during the rekey', size: 1 });
  assert.ok(rekeyed);
  assert.deepEqual((await a.filesKey()).earlier, [], 'the rekey dropped the key the iPad sealed with');
  assert.equal(world.get(listPath(7))?.[4], 2, 'sealed again under generation 2');
  for (const d of [a, b, await pair('Phone')]) assert.deepEqual(await names(d), ['added during the rekey', 'one']);
});

test('the floors outlive a restart and go with a sign-out', async () => {
  const world = drive();
  const { a } = await account(world);
  const kv = memoryKv();
  const key = await a.filesKey();
  const first = await world.device(kv);
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'v1', size: 1 });
  const old = world.get(listPath(1)) as Uint8Array;
  world.clock.t += 1000;
  await a.filesList().rename(id(1), 'v2');
  assert.deepEqual(await names(first, key), ['v2']);
  world.put(listPath(1), old);
  const again = await world.device(kv);
  assert.equal((await again.filesList({ key }).list()).rolledBack, 1, 'a new sync on the same storage remembers');
  await again.signOut();
  assert.equal(kv.map.get('sync:memory:filesfloors'), '');
  const later = await world.device(kv);
  assert.deepEqual(await names(later, key), ['v1'], 'after a sign-out nothing is remembered, as a stated limit');
});

test('a first listing of 10,000 entries saves the floors once', async (t) => {
  const world = drive();
  const { a } = await account(world);
  const key = await a.filesKey();
  // Written straight to the store: 10,000 adds through the list would test the adds, not the listing.
  for (let n = 1; n <= 10_000; n++) world.put(listPath(n), await forged(key, n, 'f', T0 + n, 'folder'));
  const kv = memoryKv();
  const reader = await world.device(kv);
  kv.sets.length = 0;
  const listing = await reader.filesList({ key }).list();
  assert.equal(listing.entries.length, 10_000);
  assert.deepEqual(kv.sets.filter((k) => k.endsWith('filesfloors')).length, 1, 'one save for the whole listing');
  const listSize = (kv.map.get('sync:memory:filesfloors') ?? '').length;
  // The same 10,000 ids with a head and a history each, the largest the value grows to for this many files.
  const floors = filesFloorsOf(kv, 'sync:memory:filesfloors');
  for (let n = 1; n <= 10_000; n++) {
    await floors.note('head', id(n), T0 + n);
    await floors.note('history', id(n), T0 + n);
  }
  await floors.save();
  const fullSize = (kv.map.get('sync:memory:filesfloors') ?? '').length;
  t.diagnostic(`floors for 10,000 list entries: ${listSize} bytes; with a head and a history each: ${fullSize} bytes`);
  assert.ok(fullSize < 2_000_000, `${fullSize} bytes`);
});

test('a floor is dropped for an entry another device swept after its bin time, and kept for one that went missing while listed', async () => {
  const world = drive();
  const { a, pair } = await account(world);
  const b = await pair('iPad');
  const kv = memoryKv();
  const key = await a.filesKey();
  const watcher = await world.device(kv);
  const floorIds = () => Object.keys((JSON.parse(kv.map.get('sync:memory:filesfloors') ?? '{}') as { list?: object }).list ?? {});
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'binned', size: 1 });
  await a.filesList().addFile({ fileId: id(2), fileKey: fileKey(2), name: 'listed v1', size: 1 });
  const older = world.get(listPath(2)) as Uint8Array;
  world.clock.t += 1000;
  await a.filesList().rename(id(2), 'listed v2');
  await a.filesList().trash(id(1));
  await watcher.filesList({ key }).list();
  assert.deepEqual(floorIds().sort(), [id(1), id(2)]);
  world.clock.t += 31 * DAY;
  assert.deepEqual((await b.filesList().sweepBin()).map((e) => e.name), ['binned']);
  // The store withholds the listed entry for a while.
  world.remove(listPath(2));
  await watcher.filesList({ key }).list();
  assert.deepEqual(floorIds(), [id(2)], 'the swept entry is forgotten, the withheld one is not');
  world.put(listPath(2), older);
  assert.equal((await watcher.filesList({ key }).list()).rolledBack, 1, 'so its older copy is still refused');
});
