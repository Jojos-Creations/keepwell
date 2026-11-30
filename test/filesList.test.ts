/** The Files list and the Files key: names, folders and file keys under their own key, the bin, merging, and rekeying. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SYNC_FILES_BIN_DAYS, SyncError, createSync, memoryKeyStore, memorySyncProvider, tiamat } from '../src/index.js';
import type { Sync, SyncFilesKey, SyncKv, SyncProvider } from '../src/index.js';
import { FILES_KEY_PATH, carryFilesKey, filesKeyIdOf, obtainFilesKey, rekeyFilesKey } from '../src/filesKey.js';
import { isClearPath, isFilesPath } from '../src/sealed.js';
import { tiamatServer } from './tiamatServer.js';

const DAY = 86_400_000;
const T0 = 1_800_000_000_000;
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
type Memory = ReturnType<typeof memorySyncProvider>;
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const id = (n: number) => n.toString(16).padStart(32, '0');
const fileKey = (n: number) => new Uint8Array(32).fill(n);
const same = (a: Uint8Array | null, b: Uint8Array | null) => a !== null && b !== null && Buffer.from(a).equals(Buffer.from(b));
const entryNames = (p: Memory) => [...p.files.keys()].filter((n) => n.startsWith('files-list/')).sort();

type Clock = { t: number };
async function device(provider: SyncProvider, clock: Clock, fetchFn: typeof fetch = tokenFetch) {
  const sync = createSync({ provider, kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: fetchFn, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}
/** Mac sets up; iPad and Phone pair from it. */
async function three(provider: SyncProvider = memorySyncProvider(), make: (p: SyncProvider, c: Clock) => Promise<Sync> = device) {
  const clock = { t: T0 };
  const a = await make(provider, clock);
  await a.setUpAccountKey('Mac');
  const pair = async (name: string) => {
    clock.t += 1000;
    const d = await make(provider, clock);
    const { code } = await d.requestPairing(name);
    await a.approvePairing(code);
    assert.equal(await d.checkPairing(), 'paired');
    return d;
  };
  const b = await pair('iPad');
  const c = await pair('Phone');
  for (const d of [a, b, c]) await d.devices();
  return { provider, clock, a, b, c };
}
const idOf = async (d: Sync) => (await d.deviceId()).toLowerCase();
const names = async (d: Sync, parent?: string | null) => (await d.filesList().list(parent === undefined ? undefined : { parent })).entries.map((e) => e.name);

/** A provider that runs `before` once, just ahead of the first write to a path that matches, to put another device's change in the way. */
function interleaved(inner: Memory) {
  let trap: { when: (name: string) => boolean; before: () => Promise<unknown> } | null = null;
  const provider: Memory & { before(when: (name: string) => boolean, run: () => Promise<unknown>): void } = {
    ...inner,
    files: inner.files,
    before(when, run) {
      trap = { when, before: run };
    },
    async write(token, name, bytes, ifRev, modifiedAt) {
      const t = trap;
      if (t?.when(name)) {
        trap = null;
        await t.before();
      }
      return inner.write(token, name, bytes, ifRev, modifiedAt);
    },
  };
  return provider;
}

test('names, folders and file keys round trip, and another device reads them', async () => {
  const { a, b } = await three();
  const list = a.filesList();
  const music = await list.addFolder({ name: 'Music' });
  const song = await list.addFile({ fileId: id(1), fileKey: fileKey(7), name: 'song.mp3', parent: music.id, size: 4_000_000 });
  await list.addFile({ fileId: id(2), fileKey: fileKey(8), name: 'notes.txt', size: 12, modifiedAt: 5 });
  assert.deepEqual({ ...song, fileKey: undefined }, { id: id(1), kind: 'file', name: 'song.mp3', parent: music.id, fileKey: undefined, size: 4_000_000, modifiedAt: T0 + 2000, createdAt: T0 + 2000, deletedAt: null, counter: T0 + 2000, important: false });
  assert.deepEqual((await b.filesList().list()).entries.map((e) => [e.kind, e.name, e.size]), [['folder', 'Music', 0], ['file', 'notes.txt', 12], ['file', 'song.mp3', 4_000_000]], 'every entry, folders first, then by name');
  assert.deepEqual((await b.filesList().list({ parent: null })).entries.map((e) => e.name), ['Music', 'notes.txt'], 'or only what is at the top level');
  const inside = (await b.filesList().list({ parent: music.id })).entries;
  assert.deepEqual(inside.map((e) => e.name), ['song.mp3']);
  assert.ok(same(inside[0]?.fileKey ?? null, fileKey(7)), 'the per-file key comes back whole');
  assert.equal((await b.filesList().get(id(2)))?.modifiedAt, 5);
  assert.equal(await b.filesList().get(id(9)), null);
  const again = await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(7), name: 'ignored', size: 1 });
  assert.equal(again.name, 'song.mp3', 'adding the same file again changes nothing');
  await assert.rejects(a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'x', size: 1 }), isCode('conflict'));
  await assert.rejects(a.filesList().addFile({ fileId: id(3), fileKey: fileKey(1), name: 'x', size: 1, parent: id(2) }), isCode('not-stored'), 'a file is not a folder');
  for (const bad of ['', '.', '..', 'a/b', 'a\u0000b', 'x'.repeat(256)]) await assert.rejects(a.filesList().rename(id(2), bad), isCode('invalid-name'), JSON.stringify(bad));
});

test('the list is sealed: the store holds no name, folder, size or key, only random ids', async () => {
  const provider = memorySyncProvider();
  const { a } = await three(provider);
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(7), name: 'secret-plans.pdf', size: 123456 });
  assert.deepEqual(entryNames(provider), [`files-list/${id(1)}`]);
  const text = Buffer.from(provider.files.get(`files-list/${id(1)}`)?.bytes ?? new Uint8Array()).toString('latin1');
  assert.ok(!text.includes('secret-plans') && !text.includes('123456') && !text.includes(Buffer.from(fileKey(7)).toString('base64url')));
  assert.equal(provider.files.get(`files-list/${id(1)}`)?.bytes[0], 1, 'the version byte is in the open, as in every other record');
});

test('two devices adding at once keep every entry', async () => {
  const { a, b, c } = await three();
  const add = (d: Sync, from: number) => Promise.all(Array.from({ length: 12 }, (_, i) => d.filesList().addFile({ fileId: id(from + i), fileKey: fileKey(from + i), name: `f${from + i}`, size: i })));
  await Promise.all([add(a, 100), add(b, 200)]);
  const listed = await c.filesList().list();
  assert.equal(listed.entries.length, 24);
  assert.equal(listed.skipped, 0);
  const folders = await Promise.all([a.filesList().addFolder({ name: 'Same' }), b.filesList().addFolder({ name: 'Same' })]);
  assert.notEqual(folders[0].id, folders[1].id, 'two devices making a folder of one name make two, since no clock decides which is the real one');
});

test('two devices changing one entry at once both keep their change', async () => {
  const provider = interleaved(memorySyncProvider());
  const { a, b } = await three(provider);
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'old', size: 1 });
  // The iPad renames just as the Mac is about to trash it: the Mac's write finds the entry changed and decides again.
  provider.before((n) => n === `files-list/${id(1)}`, () => b.filesList().rename(id(1), 'new'));
  await a.filesList().trash(id(1));
  const found = await b.filesList().get(id(1));
  assert.equal(found?.name, 'new');
  assert.notEqual(found?.deletedAt, null);
});

test('rename and move, and a folder cannot go inside itself', async () => {
  const { a, b } = await three();
  const list = a.filesList();
  const outer = await list.addFolder({ name: 'Outer' });
  const inner = await list.addFolder({ name: 'Inner', parent: outer.id });
  await list.addFile({ fileId: id(1), fileKey: fileKey(1), name: 'a.txt', size: 1 });
  await list.move(id(1), inner.id);
  assert.deepEqual(await names(b, inner.id), ['a.txt']);
  assert.deepEqual(await names(b, null), ['Outer'], 'the top level holds only what is at the top');
  await list.rename(id(1), 'b.txt');
  assert.deepEqual(await names(b, inner.id), ['b.txt']);
  await list.move(id(1), null);
  assert.deepEqual(await names(b, inner.id), []);
  await assert.rejects(list.move(outer.id, inner.id), isCode('conflict'));
  await assert.rejects(list.move(outer.id, outer.id), isCode('conflict'));
  await assert.rejects(list.move(id(1), id(1)), isCode('not-stored'));
  assert.equal((await list.update(id(1), { size: 99, modifiedAt: 7 })).size, 99);
  assert.ok(same((await list.setFileKey(id(1), fileKey(42))).fileKey, fileKey(42)));
  assert.ok(same((await b.filesList().get(id(1)))?.fileKey ?? null, fileKey(42)));
  await assert.rejects(list.setFileKey(outer.id, fileKey(1)), isCode('conflict'));
  await assert.rejects(list.update(outer.id, { size: 1 }), isCode('conflict'));
});

test('two devices moving two folders into each other at once leave both listed at the top', async () => {
  const provider = interleaved(memorySyncProvider());
  const { a, b } = await three(provider);
  const x = await a.filesList().addFolder({ name: 'X' });
  const y = await a.filesList().addFolder({ name: 'Y' });
  // The iPad's move of Y into X lands after the Mac has checked and is about to write X into Y.
  provider.before((n) => n === `files-list/${x.id}`, () => b.filesList().move(y.id, x.id));
  await a.filesList().move(x.id, y.id);
  const listed = await a.filesList().list();
  assert.deepEqual(listed.entries.map((e) => e.name), ['X', 'Y'], 'a loop reads as top level, never as a pair of entries nobody can reach');
  assert.deepEqual((await a.filesList().list({ parent: null })).entries.map((e) => e.name), ['X', 'Y']);
});

test('trash keeps an entry 30 days, restore brings it back, and a folder takes its contents along', async () => {
  const provider = memorySyncProvider();
  const { a, b, clock } = await three(provider);
  const list = a.filesList();
  const docs = await list.addFolder({ name: 'Docs' });
  await list.addFile({ fileId: id(1), fileKey: fileKey(1), name: 'in-docs', size: 1, parent: docs.id });
  await list.addFile({ fileId: id(2), fileKey: fileKey(2), name: 'earlier', size: 1, parent: docs.id });
  await list.addFile({ fileId: id(3), fileKey: fileKey(3), name: 'kept', size: 1 });
  const earlier = (await list.trash(id(2))).deletedAt;
  clock.t += DAY;
  const folder = await list.trash(docs.id);
  assert.equal(folder.deletedAt, clock.t);
  assert.deepEqual(await names(b), ['kept'], 'a trashed folder hides what is in it');
  const bin = await b.filesList().listBin();
  assert.deepEqual(bin.map((e) => e.name), ['Docs', 'in-docs', 'earlier'].sort((x, y) => (bin.find((e) => e.name === y)?.deletedAt ?? 0) - (bin.find((e) => e.name === x)?.deletedAt ?? 0)));
  assert.equal(bin.find((e) => e.name === 'in-docs')?.deletedAt, folder.deletedAt, 'trashed with the folder, at its time');
  assert.equal(bin.find((e) => e.name === 'earlier')?.deletedAt, earlier, 'what was trashed on its own keeps its own time');
  assert.equal((await list.trash(docs.id)).deletedAt, folder.deletedAt, 'trashing the trashed changes nothing');

  await b.filesList().restore(docs.id);
  assert.deepEqual(await names(a, docs.id), ['in-docs'], 'the folder brings back what went with it, and not what was trashed before');
  assert.deepEqual((await a.filesList().listBin()).map((e) => e.name), ['earlier']);
  const home = await a.filesList().restore(id(2));
  assert.equal(home.parent, docs.id);
  assert.equal(home.deletedAt, null);
  await assert.rejects(a.filesList().restore(id(2)), isCode('not-stored'), 'not in the bin');
  assert.equal(entryNames(provider).length, 4, 'nothing was removed from the store by trashing');
});

test('restoring a file whose folder is still in the bin puts it at the top level', async () => {
  const { a } = await three();
  const list = a.filesList();
  const docs = await list.addFolder({ name: 'Docs' });
  await list.addFile({ fileId: id(1), fileKey: fileKey(1), name: 'x', size: 1, parent: docs.id });
  await list.trash(docs.id);
  const back = await list.restore(id(1));
  assert.equal(back.parent, null);
  assert.deepEqual(await names(a), ['x']);
});

test('the bin holds an entry for 30 days: restorable through day 29, then listed no more and removable', async () => {
  const provider = memorySyncProvider();
  const { a, b, clock } = await three(provider);
  assert.equal(SYNC_FILES_BIN_DAYS, 30);
  const list = a.filesList();
  await list.addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 10 });
  await list.addFile({ fileId: id(2), fileKey: fileKey(2), name: 'two', size: 20 });
  const start = clock.t;
  await list.trash(id(1));
  clock.t = start + 5 * DAY;
  await list.trash(id(2));
  clock.t = start + 29 * DAY;
  assert.deepEqual((await b.filesList().listBin()).map((e) => e.name), ['two', 'one']);
  clock.t = start + 30 * DAY;
  assert.deepEqual((await b.filesList().listBin()).map((e) => e.name), ['two'], 'one was trashed 30 days ago');
  await assert.rejects(b.filesList().restore(id(1)), isCode('not-stored'));
  assert.deepEqual((await b.filesList().sweepBin()).map((e) => e.id), [id(1)], 'a sweep hands back what it removed, so the app can purge those files');
  assert.deepEqual(entryNames(provider), [`files-list/${id(2)}`]);
  assert.deepEqual(await b.filesList().sweepBin(), []);
  await assert.rejects(a.filesList().purge(id(3)), isCode('not-stored'));
  await assert.rejects(a.filesList().restore(id(1)), isCode('not-stored'));
  const purged = await a.filesList().purge(id(2));
  assert.deepEqual(purged.map((e) => [e.id, e.fileKey && Array.from(e.fileKey)[0]]), [[id(2), 2]]);
  assert.deepEqual(entryNames(provider), []);
  await a.filesList().addFile({ fileId: id(4), fileKey: fileKey(4), name: 'four', size: 1 });
  await assert.rejects(a.filesList().purge(id(4)), isCode('conflict'), 'only what is in the bin goes for good');
});

test('a restore that lands after the purge read the entry again is lost: the store has no conditional delete', async () => {
  const provider = interleaved(memorySyncProvider());
  const { a, b } = await three(provider);
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  await a.filesList().trash(id(1));
  const original = provider.remove.bind(provider);
  let restored = false;
  provider.remove = async (token, name) => {
    if (!restored) {
      restored = true;
      await b.filesList().restore(id(1));
    }
    return original(token, name);
  };
  const gone = await a.filesList().purge(id(1));
  assert.equal(restored, true);
  assert.equal(gone.length, 1, 'the purge still reports the entry it removed');
  assert.equal(await b.filesList().get(id(1)), null, 'and the restore is gone with it');
  assert.deepEqual((await b.filesList().list()).entries, []);
});

/** Runs `change` just before the second read of the entry, which is purge's and sweepBin's read just ahead of the remove. */
function beforeSecondRead(provider: Memory, name: string, change: () => Promise<unknown>) {
  const original = provider.read.bind(provider);
  let reads = 0;
  provider.read = async (token, n) => {
    if (n === name && ++reads === 2) await change();
    return original(token, n);
  };
}

test('a purge keeps an entry that was restored before it read the entry again', async () => {
  const provider = interleaved(memorySyncProvider());
  const { a, b } = await three(provider);
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  await a.filesList().trash(id(1));
  beforeSecondRead(provider, `files-list/${id(1)}`, () => b.filesList().restore(id(1)));
  assert.deepEqual(await a.filesList().purge(id(1)), []);
  assert.equal((await b.filesList().get(id(1)))?.deletedAt, null);
  assert.deepEqual((await b.filesList().list()).entries.map((e) => e.name), ['one']);
});

test('a sweep keeps an entry that was restored, or trashed again, before it read the entry again', async () => {
  const provider = interleaved(memorySyncProvider());
  const { a, b, clock } = await three(provider);
  for (const n of [1, 2]) await a.filesList().addFile({ fileId: id(n), fileKey: fileKey(n), name: `f${n}`, size: 1 });
  const start = clock.t;
  await a.filesList().trash(id(1));
  await a.filesList().trash(id(2));
  clock.t = start + 31 * DAY;
  // Another device with a slower clock acts while this one is past the 30 days.
  const slow = async (again: boolean, n: number) => {
    const late = clock.t;
    clock.t = start + 10 * DAY;
    await b.filesList().restore(id(n));
    if (again) await b.filesList().trash(id(n));
    clock.t = late;
  };
  // Both entries are read once in the listing; the first one removed is entry 1, so its second read is the guard's.
  beforeSecondRead(provider, `files-list/${id(1)}`, () => slow(false, 1));
  const original = provider.read.bind(provider);
  let reads = 0;
  provider.read = async (token, n) => {
    if (n === `files-list/${id(2)}` && ++reads === 2) await slow(true, 2);
    return original(token, n);
  };
  assert.deepEqual(await a.filesList().sweepBin(), []);
  assert.deepEqual((await b.filesList().list()).entries.map((e) => e.name), ['f1'], 'restored stays listed');
  assert.equal((await b.filesList().get(id(2)))?.deletedAt, start + 10 * DAY, 'trashed again keeps its new time');
  assert.deepEqual(entryNames(provider), [`files-list/${id(1)}`, `files-list/${id(2)}`]);
});

test('the Files key is made once, is the same on every device, and is not the account key', async () => {
  const provider = memorySyncProvider();
  const { a, b } = await three(provider);
  const ka = await a.filesKey();
  const kb = await b.filesKey();
  assert.equal(ka.generation, 1);
  assert.equal(ka.keyId, kb.keyId);
  assert.ok(same(ka.key, kb.key));
  assert.ok(!same(ka.key, await a.accountKey()));
  assert.equal(ka.keyId, await filesKeyIdOf(ka.key));
  assert.deepEqual(ka.earlier, []);
  const stored = Buffer.from(provider.files.get(FILES_KEY_PATH)?.bytes ?? new Uint8Array()).toString('latin1');
  assert.ok(!stored.includes(Buffer.from(ka.key).toString('base64url')), 'the key file does not hold the key in the open');
  const [x, y] = await Promise.all([three().then((t) => t.a.filesKey()), three().then((t) => t.a.filesKey())]);
  assert.notEqual(x.keyId, y.keyId, 'each account has its own');
});

test('two devices making the Files key at once end with one', async () => {
  const provider = memorySyncProvider();
  const { a, b, c } = await three(provider);
  const keys = await Promise.all([a, b, c].map((d) => d.filesKey()));
  assert.equal(new Set(keys.map((k) => k.keyId)).size, 1);
});

test('the list opens only with the Files key: the account key does not open it, and the Files key does not open the key file', async () => {
  const provider = memorySyncProvider();
  const { a, b } = await three(provider);
  const list = a.filesList();
  await list.addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  const files = await a.filesKey();
  const account = await a.accountKey();
  // The account key offered as a Files key opens none of it, whatever generation it claims.
  const asFiles: SyncFilesKey = { generation: files.generation, keyId: await filesKeyIdOf(account), key: account, earlier: [] };
  const wrong = b.filesList({ key: asFiles });
  assert.deepEqual(await wrong.list(), { entries: [], skipped: 1, rolledBack: 0 });
  await assert.rejects(wrong.get(id(1)), isCode('unreadable'));
  // And what is written under the account key is not in the list for the Files key.
  await wrong.addFolder({ name: 'under the account key' });
  assert.deepEqual(await names(a), ['one']);
  assert.equal((await a.filesList().list()).skipped, 1);
  // The Files key is no account key: the key file opens under the account key and under nothing else.
  const store = { provider, withToken: async <T>(task: (token: string) => Promise<T>) => task('t'), now: () => T0 };
  await assert.rejects(obtainFilesKey(store, files.key, async () => []), isCode('unreadable'));
  assert.ok(same((await obtainFilesKey(store, account, async () => [])).key, files.key));
});

test('a Files key that holds no account key reads and writes the list on Tiamat Drive, where the names stay clear', async () => {
  const server = tiamatServer();
  const { a } = await three(undefined as unknown as SyncProvider, async (_p, clock) => device(tiamat({ clientId: 'browser-app', folder: 'browser', fetch: server.fetch }), clock, server.fetch));
  await a.push({ name: 'notes.json', text: 'a document' });
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  const raw = [...server.objects.keys()];
  assert.ok(raw.includes(`files-list/${id(1)}`), 'a clear name, so a session with only the Files key can ask for it');
  assert.ok(raw.includes(FILES_KEY_PATH));
  assert.ok(raw.some((n) => !n.includes('/')) && !raw.includes('notes.json'), 'documents are still sealed, names included');
  // A device of this account that was never given the account key.
  const stranger = await device(tiamat({ clientId: 'browser-app', folder: 'browser', fetch: server.fetch }), { t: T0 }, server.fetch);
  await assert.rejects(stranger.filesKey(), isCode('not-paired'));
  const key = await a.filesKey();
  const only = stranger.filesList({ key: { ...key, earlier: [] } });
  assert.equal((await only.get(id(1)))?.name, 'one');
  await only.rename(id(1), 'renamed by a Files-only session');
  assert.equal((await a.filesList().get(id(1)))?.name, 'renamed by a Files-only session');
  assert.ok(isClearPath(`files-list/${id(1)}`) && isClearPath(FILES_KEY_PATH) && isFilesPath(`files-list/${id(1)}`));
  assert.ok(!isClearPath(`files-list/${id(1)}/x`) && !isClearPath('files-list/short') && !isFilesPath(FILES_KEY_PATH));
});

test('a rekey seals the list under a new key: the old key opens nothing, the others carry on', async () => {
  const provider = memorySyncProvider();
  const { a, b, c } = await three(provider);
  await a.filesList().addFolder({ name: 'Docs' });
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  const before = await a.filesKey();
  const fresh = await a.rekeyFilesKey();
  assert.equal(fresh.generation, 2);
  assert.ok(!same(fresh.key, before.key));
  assert.deepEqual(fresh.earlier.map((e) => e.generation), [], 'once the list is under the new key the earlier one is dropped');
  // Every record is under the new key already: the old key reads none of them.
  const old = c.filesList({ key: { ...before, earlier: [] } });
  assert.deepEqual(await old.list(), { entries: [], skipped: 2, rolledBack: 0 });
  await assert.rejects(old.get(id(1)), isCode('unreadable'));
  assert.equal(entryNames(provider).filter((n) => provider.files.get(n)?.bytes[4] === 2).length, 2, 'both records name generation 2');
  // A device that held the old key through its account key takes the new one on its next call.
  assert.equal((await b.filesKey()).generation, 2);
  assert.deepEqual(await names(b), ['Docs', 'one']);
  assert.deepEqual(await names(a), ['Docs', 'one']);
  assert.deepEqual(await a.filesList().reseal(), { resealed: 0, skipped: 0 });
});

test('a record written under the old key after a rekey finished opens on no device and is never sealed again', async () => {
  const provider = memorySyncProvider();
  const { clock, a, b, c } = await three(provider);
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  const stale = await b.filesKey();
  await a.rekeyFilesKey();
  // Whoever kept the old key, a removed device or a page the server served, writes a new entry under it.
  const old = b.filesList({ key: stale });
  await old.addFile({ fileId: id(5), fileKey: fileKey(5), name: 'planted', size: 1 });
  const fresh = await device(provider, clock);
  const { code } = await fresh.requestPairing('New phone');
  await a.approvePairing(code);
  assert.equal(await fresh.checkPairing(), 'paired');
  for (const d of [a, b, c, fresh]) {
    const listing = await d.filesList().list();
    assert.deepEqual(listing.entries.map((e) => e.name), ['one'], 'the planted entry is not listed');
    assert.equal(listing.skipped, 1);
  }
  assert.deepEqual(await a.filesList().reseal(), { resealed: 0, skipped: 1 }, 'and a reseal does not lift it');
  assert.equal(provider.files.get(`files-list/${id(5)}`)?.bytes[4], 1);
});

test('revoking a device rekeys the Files key and seals the list under it; the removed device keeps nothing it can open', async () => {
  const provider = memorySyncProvider();
  const { a, b, c } = await three(provider);
  await a.filesList().addFolder({ name: 'Docs' });
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  const before = await b.filesKey();
  const accountBefore = await b.accountKey();
  await a.revokeDevices([await idOf(b)]);
  // Done by the revoke itself, not left for whoever asks next.
  const filed = JSON.parse(Buffer.from(provider.files.get(FILES_KEY_PATH)?.bytes ?? new Uint8Array()).toString()) as { generation: number; keyId: string };
  assert.equal(filed.generation, 2);
  assert.equal(filed.keyId, JSON.parse(Buffer.from(provider.files.get('keys/account.json')?.bytes ?? new Uint8Array()).toString()).keyId, 'sealed under the new account key');

  const after = await a.filesKey();
  assert.equal(after.generation, 2, 'a new Files key came with the new account key');
  assert.ok(!same(after.key, before.key));
  assert.deepEqual(await names(a), ['Docs', 'one']);
  assert.equal((await c.filesKey()).keyId, after.keyId, 'the remaining device takes it from the key file');
  assert.deepEqual(await names(c), ['Docs', 'one']);
  // What the removed device held opens neither the key file nor the list.
  const store = { provider, withToken: async <T>(task: (token: string) => Promise<T>) => task('t'), now: () => T0 };
  await assert.rejects(obtainFilesKey(store, accountBefore, async () => []), isCode('unreadable'));
  const stolen = a.filesList({ key: { ...before, earlier: [] } });
  assert.deepEqual(await stolen.list(), { entries: [], skipped: 2, rolledBack: 0 });
  // The same holds once the list changes afterwards.
  await a.filesList().rename(id(1), 'renamed');
  assert.equal((await c.filesList().get(id(1)))?.name, 'renamed');
  assert.deepEqual(await stolen.list(), { entries: [], skipped: 2, rolledBack: 0 });
});

test('a revoke that stops partway is finished by the next call, and no record is lost', async () => {
  const inner = interleaved(memorySyncProvider());
  const { a, b, c } = await three(inner);
  await a.filesList().addFolder({ name: 'Docs' });
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  await a.filesList().addFile({ fileId: id(2), fileKey: fileKey(2), name: 'two', size: 1 });
  const bId = await idOf(b);
  // A crash while the list is being sealed again: the first record is done, the rest wait.
  let writes = 0;
  const write = inner.write.bind(inner);
  inner.write = async (token, name, bytes, ifRev, at) => {
    if (name.startsWith('files-list/') && ++writes === 2) throw new Error('crash while sealing the list');
    return write(token, name, bytes, ifRev, at);
  };
  await assert.rejects(a.revokeDevices([bId]), /crash while sealing/);
  inner.write = write;
  const result = await a.revokeDevices([]);
  assert.deepEqual(result.revoked, [bId], 'the call resumes the unfinished revocation');
  assert.deepEqual(await names(a), ['Docs', 'one', 'two']);
  assert.deepEqual(await names(c), ['Docs', 'one', 'two']);
  assert.equal((await a.filesList().reseal()).resealed, 0, 'every record is under the current key');
  assert.equal((await a.filesKey()).generation, 2);
});

test('on Tiamat Drive a revoke does the same, with the list and key file left where the account key does not reach them', async () => {
  const server = tiamatServer();
  const { a, b, c } = await three(undefined as unknown as SyncProvider, async (_p, clock) => device(tiamat({ clientId: 'browser-app', folder: 'browser', fetch: server.fetch }), clock, server.fetch));
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  const old = await b.filesKey();
  await a.revokeDevices([await idOf(b)]);
  assert.equal((await a.filesKey()).generation, 2);
  assert.deepEqual(await names(c), ['one']);
  assert.ok(server.objects.has(`files-list/${id(1)}`) && server.objects.has(FILES_KEY_PATH), 'neither was moved or removed by the rotation');
  assert.deepEqual(await c.filesList({ key: { ...old, earlier: [] } }).list(), { entries: [], skipped: 1, rolledBack: 0 });
});

test('a key file a build without Files keys left under a retired account key is replaced the next time anyone asks', async () => {
  const provider = memorySyncProvider();
  const store = { provider, withToken: async <T>(task: (token: string) => Promise<T>) => task('t'), now: () => T0 };
  const k0 = fileKey(1);
  const k1 = fileKey(2);
  const first = await obtainFilesKey(store, k0, async () => []);
  // An older build rotated the account key and left the key file where the removed device can still open it.
  const next = await obtainFilesKey(store, k1, async () => [k0]);
  assert.equal(next.generation, 2);
  assert.ok(!same(next.key, first.key));
  assert.ok(same((await obtainFilesKey(store, k1, async () => [])).key, next.key), 'now under the new account key');
  await assert.rejects(obtainFilesKey(store, k0, async () => []), isCode('unreadable'));
  // No Files key yet: a rotation has nothing to carry.
  assert.equal(await carryFilesKey({ ...store, provider: memorySyncProvider() }, k1, k0), false);
  // Under neither the new nor the retired key: nothing a rotation can do.
  assert.equal(await carryFilesKey(store, fileKey(9), fileKey(8)), false);
  const again = await rekeyFilesKey(store, k1, async () => []);
  assert.equal(again.generation, 3);
  assert.deepEqual(again.earlier.map((e) => e.generation), [], 'the list was sealed again, so the earlier keys were dropped');
});

test('an entry in a later format is skipped in a listing and never overwritten; a later key file stops the call', async () => {
  const provider = memorySyncProvider();
  const { a, b } = await three(provider);
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  await a.filesList().addFile({ fileId: id(2), fileKey: fileKey(2), name: 'two', size: 1 });
  const name = `files-list/${id(2)}`;
  const kept = new Uint8Array(provider.files.get(name)?.bytes ?? new Uint8Array());
  const later = new Uint8Array(kept);
  later[0] = 3;
  await provider.write('t', name, later, provider.files.get(name)?.rev ?? null, 1);
  assert.deepEqual(await b.filesList().list(), { entries: (await b.filesList().list()).entries, skipped: 1, rolledBack: 0 });
  assert.deepEqual(await names(b), ['one'], 'the rest is read as always');
  await assert.rejects(b.filesList().rename(id(2), 'x'), isCode('update-needed'));
  await assert.rejects(b.filesList().get(id(2)), isCode('update-needed'));
  await assert.rejects(b.filesList().trash(id(2)), isCode('update-needed'));
  assert.deepEqual(new Uint8Array(provider.files.get(name)?.bytes ?? new Uint8Array()), later, 'left as it was');
  assert.deepEqual(await a.filesList().reseal(), { resealed: 0, skipped: 1 });
  // A key file in a later format: carrying on would make a second key over the first.
  const key = JSON.parse(Buffer.from(provider.files.get(FILES_KEY_PATH)?.bytes ?? new Uint8Array()).toString());
  const original = new Uint8Array(provider.files.get(FILES_KEY_PATH)?.bytes ?? new Uint8Array());
  await provider.write('t', FILES_KEY_PATH, new TextEncoder().encode(JSON.stringify({ ...key, format: 2 })), provider.files.get(FILES_KEY_PATH)?.rev ?? null, 1);
  await assert.rejects(b.filesKey(), isCode('update-needed'));
  await assert.rejects(b.rekeyFilesKey(), isCode('update-needed'));
  await assert.rejects(b.filesList().list(), isCode('update-needed'));
  await provider.write('t', FILES_KEY_PATH, original, provider.files.get(FILES_KEY_PATH)?.rev ?? null, 1);
  assert.equal((await b.filesKey()).generation, 1);
});

test('damaged records are skipped one at a time, and a damaged key file is unreadable, never replaced', async () => {
  const provider = memorySyncProvider();
  const { a } = await three(provider);
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  await a.filesList().addFile({ fileId: id(2), fileKey: fileKey(2), name: 'two', size: 1 });
  const name = `files-list/${id(2)}`;
  const bytes = new Uint8Array(provider.files.get(name)?.bytes ?? new Uint8Array());
  bytes[bytes.length - 1] = (bytes[bytes.length - 1] as number) ^ 1;
  await provider.write('t', name, bytes, provider.files.get(name)?.rev ?? null, 1);
  assert.equal((await a.filesList().list()).skipped, 1);
  await assert.rejects(a.filesList().get(id(2)), isCode('unreadable'));
  // A record copied under another id does not open there either: the id is bound into it.
  await provider.write('t', `files-list/${id(3)}`, new Uint8Array(provider.files.get(`files-list/${id(1)}`)?.bytes ?? new Uint8Array()), null, 1);
  assert.equal((await a.filesList().list()).skipped, 2);
  await provider.write('t', FILES_KEY_PATH, new TextEncoder().encode('not json'), provider.files.get(FILES_KEY_PATH)?.rev ?? null, 1);
  await assert.rejects(a.filesKey(), isCode('unreadable'));
  assert.equal(Buffer.from(provider.files.get(FILES_KEY_PATH)?.bytes ?? new Uint8Array()).toString(), 'not json');
});

test('the list lives outside every app folder: an app cannot be named files-list, and an app document of that name is not a Files record', async () => {
  const provider = memorySyncProvider();
  const clock = { t: T0 };
  assert.throws(() => tiamat({ clientId: 'app', folder: 'files-list' }), isCode('invalid-name'));
  const a = await device(provider, clock);
  await a.setUpAccountKey('Mac');
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  assert.deepEqual(await a.documents(), [], 'the list is not a document');
});

test('a revoke by a release that knows no Files key leaves the key file under the retired account key, and the next current build replaces the Files key', async () => {
  const previous = (await import('keepwell-0.13.0')) as unknown as typeof import('../src/index.js');
  const server = tiamatServer();
  const clock = { t: T0 };
  const on = async (kw: typeof import('../src/index.js')) => {
    const sync = kw.createSync({ provider: kw.tiamat({ clientId: 'app', folder: 'app', fetch: server.fetch }), kv: memoryKv(), keyStore: kw.memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: server.fetch, now: () => clock.t });
    await sync.finishSignIn(`https://app.example/cb?code=c&state=${new URL(await sync.signInUrl()).searchParams.get('state')}`);
    return sync;
  };
  const current = await import('../src/index.js');
  const mac = await on(current);
  const recovery = await mac.setUpAccountKey('Mac');
  const phone = await on(current);
  const { code } = await phone.requestPairing('Phone');
  await mac.approvePairing(code);
  await phone.checkPairing();
  const tablet = await on(previous);
  await tablet.recoverAccountKey(recovery, 'Tablet');
  await mac.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'one', size: 1 });
  const held = await phone.filesKey();
  for (const d of [mac, phone, tablet]) await d.devices();
  // The Tablet runs 0.13.0, which has no Files key: it rotates the account key and leaves the key file as it was.
  await tablet.revokeDevices([await idOf(phone)]);
  const filed = () => JSON.parse(Buffer.from(server.objects.get(FILES_KEY_PATH)?.bytes ?? new Uint8Array()).toString()) as { generation: number; keyId: string };
  assert.equal(filed().generation, 1, 'the old build did not touch it');
  const account = JSON.parse(Buffer.from(server.objects.get('keys/account.json')?.bytes ?? new Uint8Array()).toString()) as { keyId: string };
  assert.notEqual(filed().keyId, account.keyId, 'it is still under the account key the removed device holds');
  const fresh = await mac.filesKey();
  assert.equal(fresh.generation, 2);
  assert.equal(filed().keyId, account.keyId, 'now under the current account key');
  assert.deepEqual(await names(mac), ['one']);
  assert.deepEqual(await mac.filesList({ key: { ...held, earlier: [] } }).list(), { entries: [], skipped: 1, rolledBack: 0 });
});

test('a record whose name a writer would refuse is not listed, whoever sealed it', async () => {
  const { aesKey, fields, hkdf } = await import('../src/bytes.js');
  const provider = memorySyncProvider();
  const { a, b } = await three(provider);
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(7), name: 'kept.txt', size: 1 });
  const key = await a.filesKey();
  // What a holder of the Files key could write without this library: a record sealed as any other, with a path for a name.
  const plant = async (fileId: string, name: string) => {
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const body = new TextEncoder().encode(JSON.stringify({ id: fileId, kind: 'file', name, parent: null, fileKey: Buffer.from(fileKey(9)).toString('base64url'), size: 1, modifiedAt: T0, createdAt: T0, deletedAt: null, counter: T0 }));
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: fields('files-list', 1, fileId, key.generation, key.keyId) }, await aesKey(await hkdf(key.key, 'keepwell files-list v1 entry')), body));
    const out = new Uint8Array(17 + sealed.length);
    out[0] = 1;
    new DataView(out.buffer).setUint32(1, key.generation);
    out.set(nonce, 5);
    out.set(sealed, 17);
    await provider.write('t', `files-list/${fileId}`, out, null, T0);
  };
  await plant(id(2), 'fine.txt');
  assert.deepEqual((await b.filesList().list()).entries.map((e) => e.name), ['fine.txt', 'kept.txt'], 'a planted record with a real name is read, so the refusals below are of the name');
  for (const [n, bad] of ['../../evil', '..', 'a/b', 'a\u0000b'].entries()) {
    const fileId = id(10 + n);
    await plant(fileId, bad);
    assert.deepEqual((await b.filesList().list()).entries.map((e) => e.name), ['fine.txt', 'kept.txt'], JSON.stringify(bad));
    await assert.rejects(b.filesList().get(fileId), isCode('unreadable'), JSON.stringify(bad));
  }
});

test('the important mark is read only in a version 2 record of a file', async () => {
  const provider = memorySyncProvider();
  const { a } = await three(provider);
  await a.filesList().addFile({ fileId: id(1), fileKey: fileKey(1), name: 'seed', size: 1 });
  const { aesKey, fields, hkdf } = await import('../src/bytes.js');
  const key = await a.filesKey();
  const forge = async (fileId: string, format: number, extra: Record<string, unknown>, kind = 'file') => {
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const body = new TextEncoder().encode(JSON.stringify({ id: fileId, kind, name: fileId.slice(-2), parent: null, fileKey: kind === 'file' ? Buffer.from(fileKey(9)).toString('base64url') : null, size: 1, modifiedAt: T0, createdAt: T0, deletedAt: null, counter: T0, ...extra }));
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: fields('files-list', format, fileId, key.generation, key.keyId) }, await aesKey(await hkdf(key.key, 'keepwell files-list v1 entry')), body));
    const out = new Uint8Array(17 + sealed.length);
    out[0] = format;
    new DataView(out.buffer).setUint32(1, key.generation);
    out.set(nonce, 5);
    out.set(sealed, 17);
    await provider.write('t', `files-list/${fileId}`, out, null, 1);
  };
  await forge(id(2), 2, { important: true });
  await forge(id(3), 1, { important: true });
  await forge(id(4), 2, { important: true }, 'folder');
  await forge(id(5), 2, { important: false });
  const listed = await a.filesList().list();
  assert.equal((await a.filesList().get(id(2)))?.important, true, 'the control: a version 2 record of a file reads');
  assert.deepEqual(listed.entries.map((e) => e.id).sort(), [id(1), id(2)], 'the other three are skipped');
  assert.equal(listed.skipped, 3);
});
