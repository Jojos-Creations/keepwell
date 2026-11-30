/** Moving an account between storages: what goes, what the old storage tells other devices, and what is refused. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, createSyncSession, memoryKeyStore, memorySyncProvider, moveAccount } from '../src/index.js';
import type { SyncKeyStore, SyncKv, SyncProvider, SyncPushDoc, SyncTimers } from '../src/index.js';

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const bytes = (s: string) => new TextEncoder().encode(s);
type Memory = ReturnType<typeof memorySyncProvider>;

/** One storage, as a drive keeps it: real folders, `folder` the app's own and `account` the whole account folder. */
function drive(id: string, folder = 'phonux'): { files: Memory['files']; app: SyncProvider; root: Memory } {
  const root = Object.assign(memorySyncProvider(), { id });
  const under = (name: string) => `${folder}/${name}`;
  const app: SyncProvider = {
    id,
    folder,
    account: root,
    oauth: root.oauth,
    list: async (t) => (await root.list(t)).filter((e) => e.name.startsWith(`${folder}/`)).map((e) => ({ ...e, name: e.name.slice(folder.length + 1) })),
    read: async (t, name) => {
      const f = await root.read(t, under(name));
      return f && { ...f, name };
    },
    write: (t, name, b, ifRev, at) => root.write(t, under(name), b, ifRev, at),
    remove: (t, name) => root.remove(t, under(name)),
  };
  return { files: root.files, app, root };
}

/** A store that seals everything, as Tiamat Drive does: one flat namespace the engine seals into. */
function sealedStore(id = 'tiamat', folder = 'phonux') {
  const base = Object.assign(memorySyncProvider(), { id, sealed: true as const });
  return { files: base.files, app: { ...base, folder, account: base } as SyncProvider };
}

async function device(provider: SyncProvider, keyStore: SyncKeyStore = memoryKeyStore(), kv = memoryKv()) {
  const sync = createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => 1_767_225_600_000 });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return Object.assign(sync, { kv, keyStore });
}

/** A device signed in to `from`, with an account key, two documents, a delete and a stream. */
async function filled(from: SyncProvider) {
  const a = await device(from);
  const recovery = await a.setUpAccountKey('Mac');
  await a.push({ name: 'notes', text: 'my notes', updatedAt: 1_767_225_000_000 });
  await a.push({ name: 'Work', text: 'work', updatedAt: 1_767_225_100_000 });
  await a.push({ name: 'old', text: 'gone soon', updatedAt: 1_767_225_100_000 });
  await a.remove('old', 1_767_225_200_000);
  await a.appendChunks('history', [bytes('h1'), bytes('h2')]);
  return { a, recovery };
}

test('a move copies documents, deletes, streams and the account key, and the moving device sees nothing new', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  await old.root.write('t', 'browser/bookmarks', bytes('{"a":1}'), null, 1_767_225_300_000);
  const a2 = await device(next.app, a.keyStore, a.kv);
  const progress: number[] = [];
  const result = await moveAccount(a, a2, { onProgress: (p) => progress.push(p.done) });

  const copied = [...next.files.keys()].sort();
  for (const name of old.files.keys()) if (!name.startsWith('pairing/') && !name.endsWith('moved/to.json')) assert.ok(copied.includes(name), `${name} moved`);
  assert.ok(copied.includes('browser/bookmarks'), "another app's files move too");
  assert.equal(result.kept, 0);
  assert.equal(result.copied, progress.length);
  assert.equal(progress.at(-1), result.copied);
  assert.equal(await a2.keyStatus(), 'paired', 'the key moved with the account');
  assert.equal(await a2.deviceId(), await a.deviceId(), 'the device keeps its place in the account');
  assert.deepEqual(await a2.pull(), [], 'nothing this device already has comes back');
  assert.deepEqual((await a2.documents()).sort(), ['Work', 'notes']);
  const chunks = await a2.listChunks('history');
  assert.equal(chunks.length, 2);
  // A copy of a deleted document that turns up later is still deleted on the new storage.
  await next.app.write('t', 'old', bytes('gone soon'), null, 1_767_225_100_000);
  assert.deepEqual(await a2.pull(), []);
  assert.equal(next.files.has('phonux/old'), false);
  for (const note of ['moved/to.json', 'phonux/moved/to.json', 'browser/moved/to.json']) {
    assert.equal(JSON.parse(new TextDecoder().decode(old.files.get(note)?.bytes)).to, 'google-drive', note);
  }
});

test('a device still on the old storage is told where the account went, and joins it there', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const b = await device(old.app, a.keyStore);
  await b.pull();
  await moveAccount(a, await device(next.app, a.keyStore, a.kv), { movedTo: 'Google Drive' });
  await assert.rejects(b.pull(), (e: unknown) => isCode('moved')(e) && (e as SyncError).movedTo === 'Google Drive');
  const b2 = await device(next.app, b.keyStore);
  assert.equal(await b2.keyStatus(), 'paired', 'a device holding the key needs no pairing on the new storage');
  assert.deepEqual((await b2.pull()).filter((d) => !d.deleted).map((d) => d.text).sort(), ['my notes', 'work']);
});

test('moving to a store that seals files, and back to a drive that still holds the old copy', async () => {
  const old = drive('dropbox');
  const store = sealedStore();
  const { a } = await filled(old.app);
  const s = await device(store.app, a.keyStore, a.kv);
  await moveAccount(a, s);
  const raw = [...store.files.keys()];
  assert.ok(raw.includes('keys/account.json'));
  assert.ok(!raw.some((n) => /notes|history|phonux|tombstones/.test(n)), 'the store sees no names');
  assert.deepEqual((await s.documents()).sort(), ['Work', 'notes']);
  assert.deepEqual(await s.pull(), []);
  await s.push({ name: 'notes', text: 'newer notes', updatedAt: 1_767_225_500_000 });

  // Back to the drive it left: the newer edit replaces the old copy, and the drive syncs again.
  const back = await device(old.app, a.keyStore, memoryKv());
  await assert.rejects(back.pull(), isCode('moved'));
  const result = await moveAccount(s, back);
  assert.equal(result.kept, 0);
  assert.equal(old.files.has('moved/to.json'), false, "the drive's note from the first move is gone");
  assert.equal(new TextDecoder().decode(old.files.get('phonux/notes')?.bytes), 'newer notes');
  assert.ok(store.files.size > raw.length, 'the store got its own note');
  await assert.rejects(moveAccount(s, back), isCode('moved'), 'the store it left will not be moved again');
});

test('a move into a storage holding another account, or a plain account into a sealed store, writes nothing', async () => {
  const { a } = await filled(drive('dropbox').app);
  const taken = drive('google-drive');
  const c = await device(taken.app);
  await c.setUpAccountKey('PC');
  const before = new Map([...taken.files].map(([n, f]) => [n, f.rev]));
  await assert.rejects(moveAccount(a, await device(taken.app, a.keyStore)), isCode('already-set-up'));
  assert.deepEqual(new Map([...taken.files].map(([n, f]) => [n, f.rev])), before);

  const plain = await device(drive('dropbox').app);
  await plain.push({ name: 'notes', text: 'plain' });
  const store = sealedStore();
  await assert.rejects(moveAccount(plain, await device(store.app, plain.keyStore)), isCode('not-paired'));
  assert.equal(store.files.size, 0);
});

test('a later edit already in the new storage stays, and delete logs are joined', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const b = await device(next.app, a.keyStore);
  // The new storage held this account before, with its own later edit and a delete from another device.
  for (const [name, f] of old.files) if (name.startsWith('keys/')) await next.root.write('t', name, new Uint8Array(f.bytes), null, f.modifiedAt);
  await b.push({ name: 'Work', text: 'later work', updatedAt: 1_767_225_900_000 });
  await b.remove('elsewhere', 1_767_225_900_000);
  const result = await moveAccount(a, await device(next.app, a.keyStore, a.kv));
  assert.equal(result.kept, 1);
  assert.equal(new TextDecoder().decode(next.files.get('phonux/Work'.replace('W', '%57'))?.bytes), 'later work');
  const logs = [...next.files.keys()].filter((n) => n.startsWith('phonux/tombstones/'));
  assert.equal(logs.length, 2, 'both devices keep their own log');
});

/** Timers that run only when a test advances them; these tests drive pulls by hand. */
const idleTimers: SyncTimers = { setTimeout: () => 0, clearTimeout: () => undefined, setInterval: () => 0, clearInterval: () => undefined };

function app(providers: Record<string, () => SyncProvider>, keyStore: SyncKeyStore) {
  const docs = new Map<string, string>();
  const kv = memoryKv();
  const session = createSyncSession({
    kv,
    providers,
    sync: { redirectUri: 'https://app.example/cb', fetch: tokenFetch, keyStore },
    host: {
      localDocs: async () => [...docs].map(([name, text]): SyncPushDoc => ({ name, text, updatedAt: 1_000_000 })),
      apply: async (d) => void (d.deleted ? docs.delete(d.name) : docs.set(d.name, d.text)),
    },
    timers: idleTimers,
    now: () => 100_000_000,
    startupWaitMs: 0,
  });
  const finish = async (url: string) => session.finishSignIn(`https://app.example/cb?code=c&state=${new URL(url).searchParams.get('state')}`);
  return { session, docs, finish, kv };
}

test('a session moves between two storages of one kind, and another device follows the note', async () => {
  // Two home computers, say: one provider id, so the two sign-ins on one device must not share their state.
  const first = Object.assign(memorySyncProvider(), { id: 'home' });
  const second = Object.assign(memorySyncProvider(), { id: 'home' });
  const providers = { first: () => first, second: () => second };
  const keys = memoryKeyStore();
  const a = app(providers, keys);
  a.docs.set('notes', 'from a');
  await a.finish(await a.session.signInUrl('first'));
  const b = app(providers, memoryKeyStore());
  await b.finish(await b.session.signInUrl('first'));
  assert.equal(b.docs.get('notes'), 'from a');

  await assert.rejects(b.session.moveWithCode('second', 'x'), isCode('sign-in-failed'), 'a provider without codes');
  await a.finish(await a.session.moveUrl('second'));
  assert.equal(a.session.get().provider, 'second');
  assert.equal(a.session.get().moving, null);
  assert.equal(new TextDecoder().decode(second.files.get('notes')?.bytes), 'from a');
  await a.session.changed({ name: 'notes', text: 'after the move' });
  await a.session.pullNow();
  assert.equal(new TextDecoder().decode(second.files.get('notes')?.bytes), 'after the move', 'the session syncs on the new storage');
  assert.equal(new TextDecoder().decode(first.files.get('notes')?.bytes), 'from a', 'the old copy stays');

  // Made after the move and pushed to the old storage before b heard of it: b's own copy carries it over.
  b.docs.set('draft', 'made on b');
  await b.session.changed({ name: 'draft', text: 'made on b' });
  await b.session.pullNow().catch(() => undefined);
  assert.equal(b.session.get().error, 'moved');
  assert.equal(b.session.get().movedTo, 'second');
  const bDevice = await b.session.sync()?.deviceId();
  await b.finish(await b.session.signInUrl('second'));
  assert.equal(b.session.get().movedTo, null);
  assert.equal(await b.session.sync()?.deviceId(), bDevice, 'b keeps its place in the account');
  assert.equal(b.kv.map.get('sync:home:tokens') ?? '', '', "b's sign-in to the storage it left is gone");
  assert.ok(b.kv.map.get('sync:home:moved:tokens'), 'and its new one is kept beside it');
  assert.equal(b.docs.get('notes'), 'after the move');
  assert.equal(new TextDecoder().decode(second.files.get('draft')?.bytes), 'made on b', "b's own documents join the new storage");
});

test('a session that is signed out cannot start a move', async () => {
  const a = app({ m: () => memorySyncProvider() }, memoryKeyStore());
  await a.session.start();
  await assert.rejects(a.session.moveUrl('m'), isCode('signed-out'));
});

test('a move that fails part way leaves the session on the old storage, and runs again', async () => {
  const first = memorySyncProvider();
  const second = Object.assign(memorySyncProvider(), { id: 'other' });
  const full = { on: true };
  const flakySecond: SyncProvider = { ...second, write: (t, n, b, r, at) => (full.on && n === 'notes' ? Promise.reject(new SyncError('quota', 'full', 507)) : second.write(t, n, b, r, at)) };
  const a = app({ first: () => first, second: () => flakySecond }, memoryKeyStore());
  a.docs.set('notes', 'from a');
  await a.finish(await a.session.signInUrl('first'));
  await assert.rejects(a.finish(await a.session.moveUrl('second')), isCode('quota'));
  assert.equal(a.session.get().provider, 'first');
  assert.equal(a.session.get().moving, null);
  assert.equal(first.files.has('moved/to.json'), false, 'the old storage is not told until the copy is done');
  await a.session.changed({ name: 'notes', text: 'still syncing' });
  await a.session.pullNow();
  assert.equal(new TextDecoder().decode(first.files.get('notes')?.bytes), 'still syncing');
  full.on = false;
  await a.finish(await a.session.moveUrl('second'));
  assert.equal(a.session.get().provider, 'second');
  assert.equal(new TextDecoder().decode(second.files.get('notes')?.bytes), 'still syncing');
});

test('signing in again to the storage in use keeps the device as it was', async () => {
  const provider = memorySyncProvider();
  const a = app({ m: () => provider }, memoryKeyStore());
  a.docs.set('notes', 'from a');
  await a.finish(await a.session.signInUrl('m'));
  await a.session.sync()?.setUpAccountKey('Mac');
  const before = await a.session.sync()?.deviceId();
  const held = a.kv.map.get('sync:memory:held');
  await a.finish(await a.session.signInUrl('m'));
  assert.equal(await a.session.sync()?.deviceId(), before);
  assert.equal(a.kv.map.get('sync:memory:held'), held);
  assert.equal(a.kv.map.get('session:prefix') ?? '', '');
  assert.ok(a.kv.map.get('sync:memory:tokens'), 'the new sign-in is not cleared by signing out the old one');
  assert.equal(await a.session.sync()?.keyStatus(), 'paired');
});

test('what another device changed or deleted just before the move still reaches the moving device', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const b = await device(old.app, a.keyStore);
  await b.pull();
  await a.pull();
  // After a's last pull: b edits one document and deletes another, which a has not read.
  await b.push({ name: 'notes', text: 'edited on b', updatedAt: 1_767_225_700_000 });
  await b.remove('Work', 1_767_225_700_000);
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  const got = await a2.pull();
  assert.deepEqual(got.filter((d) => !d.deleted).map((d) => [d.name, d.text]), [['notes', 'edited on b']]);
  assert.deepEqual(got.filter((d) => d.deleted).map((d) => d.name), ['Work']);
});

test('a pull run during the move does not report the move to the device that made it', async () => {
  const first = memorySyncProvider();
  const second = Object.assign(memorySyncProvider(), { id: 'other' });
  const a = app({ first: () => first, second: () => second }, memoryKeyStore());
  a.docs.set('notes', 'from a');
  await a.finish(await a.session.signInUrl('first'));
  const url = await a.session.moveUrl('second');
  let during: Promise<unknown> | null = null;
  let started = false;
  const stop = a.session.subscribe(() => {
    // pullNow sets state before it returns, which calls this listener again: the flag goes up first.
    if (!a.session.get().moving || started) return;
    started = true;
    during = a.session.pullNow().catch(() => undefined);
  });
  await a.finish(url);
  stop();
  assert.ok(during, 'a pull was started during the move');
  await during;
  assert.equal(a.session.get().provider, 'second');
  assert.equal(a.session.get().movedTo, null);
  assert.equal(a.session.get().error, null);
});

test('a device following a move keeps its place in the account across a reload mid sign-in', async () => {
  const first = Object.assign(memorySyncProvider(), { id: 'home' });
  const second = Object.assign(memorySyncProvider(), { id: 'home' });
  const providers = { first: () => first, second: () => second };
  const a = app(providers, memoryKeyStore());
  a.docs.set('notes', 'from a');
  await a.finish(await a.session.signInUrl('first'));
  const keyStore = memoryKeyStore();
  const b = app(providers, keyStore);
  await b.finish(await b.session.signInUrl('first'));
  const bDevice = await b.session.sync()?.deviceId();
  await a.finish(await a.session.moveUrl('second'));
  await b.session.pullNow().catch(() => undefined);
  const url = await b.session.signInUrl('second');
  // The page reloads: a new session on the same device, whose first pull has not yet found the note.
  b.session.stop();
  // The old storage answers slowly, so the reloaded session has not yet heard about the move.
  const slowFirst: SyncProvider = { ...first, list: (t) => new Promise((r) => setTimeout(() => r(first.list(t)), 50)) };
  const reloaded = createSyncSession({
    kv: b.kv,
    providers: { first: () => slowFirst, second: () => second },
    sync: { redirectUri: 'https://app.example/cb', fetch: tokenFetch, keyStore },
    host: { localDocs: async () => [], apply: async () => undefined },
    // The startup wait runs out at once; pulls run only when the test asks.
    timers: { ...idleTimers, setTimeout: (run, ms) => setTimeout(run, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
    now: () => 100_000_000,
    startupWaitMs: 0,
  });
  await reloaded.start();
  assert.equal(reloaded.get().movedTo, null);
  await reloaded.finishSignIn(`https://app.example/cb?code=c&state=${new URL(url).searchParams.get('state')}`);
  assert.equal(reloaded.get().provider, 'second');
  assert.equal(await reloaded.sync()?.deviceId(), bDevice);
  reloaded.stop();
});

test('a document whose name an object inherits moves, and the moving device does not see it as new', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  for (const name of ['toString', '__proto__', 'constructor']) await a.push({ name, text: name, updatedAt: 1_767_225_150_000 });
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  assert.deepEqual(await a2.pull(), [], 'nothing this device already has comes back');
  assert.deepEqual((await a2.documents()).sort(), ['Work', '__proto__', 'constructor', 'notes', 'toString']);
});

test('a move note withdrawn by a move back is not obeyed when the store serves it again', async () => {
  const old = drive('dropbox');
  const store = sealedStore();
  const { a } = await filled(old.app);
  const s = await device(store.app, a.keyStore, a.kv);
  await moveAccount(a, s);
  const notes = ['moved/to.json', 'phonux/moved/to.json'].map((name) => [name, old.files.get(name)] as const);
  assert.ok(notes.every(([, f]) => f), 'the first move left its notes');
  const replay = async () => {
    for (const [name, f] of notes) if (f) await old.root.write('t', name, new Uint8Array(f.bytes), old.files.get(name)?.rev ?? null, f.modifiedAt);
  };

  // One device saw the note and kept its state; another came to the drive after the note was gone.
  const onDrive = await device(old.app, a.keyStore, memoryKv());
  await assert.rejects(onDrive.pull(), isCode('moved'));
  const back = await device(old.app, a.keyStore, memoryKv());
  await assert.rejects(back.pull(), isCode('moved'));
  await moveAccount(s, back);
  assert.equal(old.files.has('moved/to.json'), false);

  await replay();
  await back.pull();
  await back.push({ name: 'notes', text: 'written after the replay', updatedAt: 1_767_225_700_000 });
  assert.equal(new TextDecoder().decode(old.files.get('phonux/notes')?.bytes), 'written after the replay');

  // The device that never moved: told once, finds the note gone, and then ignores its return.
  await old.root.remove('t', 'moved/to.json');
  await old.root.remove('t', 'phonux/moved/to.json');
  await onDrive.pull();
  await replay();
  await onDrive.pull();
  await onDrive.push({ name: 'Work', text: 'work after the replay', updatedAt: 1_767_225_800_000 });

  // A move away made later is still obeyed, on this device and on the one that held the first note.
  await moveAccount(back, s);
  await assert.rejects(back.pull(), isCode('moved'));
  await assert.rejects(onDrive.pull(), isCode('moved'));
});

test('a note that is listed but cannot be read, or opens as nothing, is not a move', async () => {
  const old = drive('dropbox');
  const { a } = await filled(old.app);
  const next = drive('google-drive');
  const lying: SyncProvider = { ...old.app, list: async (t) => [...(await old.app.list(t)), { name: 'moved/to.json', rev: 'x', modifiedAt: 1_767_225_000_000 }] };
  const b = await device(lying, a.keyStore);
  await b.pull();
  await b.push({ name: 'notes', text: 'still here', updatedAt: 1_767_225_900_000 });
  // The same listing, handed to a move, does not make the old storage one already left.
  await moveAccount(await device(lying, a.keyStore, a.kv), await device(next.app, a.keyStore, memoryKv()));
});
