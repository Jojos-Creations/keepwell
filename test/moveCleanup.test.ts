/** Removing the old copy a move left behind: what goes, what stays so other devices still learn of the move, and what is refused. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, memoryKeyStore, memorySyncProvider, moveAccount, removeOldCopy } from '../src/index.js';
import type { SyncKeyStore, SyncKv, SyncProvider } from '../src/index.js';

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const bytes = (s: string) => new TextEncoder().encode(s);
type Memory = ReturnType<typeof memorySyncProvider>;

/** A device's view of a storage that cannot see the move's note, as one whose write got in before the note was written. */
function beforeTheNote(app: SyncProvider): SyncProvider {
  return { ...app, read: async (t, name) => (name === 'moved/to.json' ? null : app.read(t, name)) };
}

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

test('removing the old copy leaves only the notes and the account file, and a device still there is told of the move', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  await old.root.write('t', 'browser/bookmarks', bytes('{"a":1}'), null, 1_767_225_300_000);
  const b = await device(old.app, a.keyStore);
  await b.pull();
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2, { movedTo: 'Google Drive' });
  const before = next.files.size;
  const { removed } = await removeOldCopy(a, a2);
  assert.ok(removed > 5);
  assert.deepEqual([...old.files.keys()].sort(), ['browser/moved/to.json', 'keys/account.json', 'moved/to.json', 'phonux/moved/to.json']);
  assert.equal(next.files.size, before, 'the new storage is untouched');
  await assert.rejects(b.pull(), (e: unknown) => isCode('moved')(e) && (e as SyncError).movedTo === 'Google Drive');
  assert.deepEqual((await a2.documents()).sort(), ['Work', 'notes']);
});

test('from a store that seals files, a device holding the key still finds the note after the old copy is removed', async () => {
  const store = sealedStore();
  const next = drive('google-drive');
  const { a } = await filled(store.app);
  const b = await device(store.app, a.keyStore);
  await b.pull();
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  await removeOldCopy(a, a2);
  // The account file, two notes, and the marker that stops a 0.4 client reading the folder as empty.
  assert.ok(store.files.size <= 4, `left ${[...store.files.keys()].join(', ')}`);
  await assert.rejects(b.pull(), isCode('moved'));
});

test('a storage nobody moved away from, or a new storage without the account, is never emptied', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const other = await device(next.app);
  await other.setUpAccountKey('PC');
  const count = old.files.size;
  await assert.rejects(removeOldCopy(a, other), isCode('conflict'), 'no move yet');
  const elsewhere = drive('onedrive');
  const a2 = await device(elsewhere.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  const afterMove = old.files.size;
  assert.ok(afterMove > count);
  await assert.rejects(removeOldCopy(a, other), isCode('conflict'), 'the other storage holds another account');
  assert.equal(old.files.size, afterMove);
});

test('the same storage on both sides is refused outright', async () => {
  const old = drive('dropbox');
  const { a } = await filled(old.app);
  await assert.rejects(removeOldCopy(a, a), TypeError);
});

test('an account without an account key is never emptied, even after a move', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const a = await device(old.app);
  await a.push({ name: 'notes', text: 'my notes', updatedAt: 1_767_225_000_000 });
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  const count = old.files.size;
  await assert.rejects(removeOldCopy(a, a2), isCode('conflict'));
  assert.equal(old.files.size, count);
});

test('a storage holding the same account but no note of a move is never emptied', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  // The new storage carries the same account file, so only the note tells the two apart.
  const count = next.files.size;
  await assert.rejects(removeOldCopy(a2, a), isCode('conflict'));
  assert.equal(next.files.size, count);
});

test('an account file without a key id on either side is not taken as a match', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  const blank = bytes('{}');
  for (const d of [old, next]) {
    const f = d.files.get('keys/account.json');
    assert.ok(f);
    await d.root.write('t', 'keys/account.json', blank, f.rev, 1);
  }
  const count = old.files.size;
  await assert.rejects(removeOldCopy(a, a2), isCode('conflict'));
  assert.equal(old.files.size, count);
});

test('a file written to the old storage after the move keeps the old copy in place', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  // A device that never saw the note pushes an edit to the old storage.
  await old.root.write('t', 'phonux/late', bytes('written after'), null, 1_767_225_700_000);
  const count = old.files.size;
  await assert.rejects(removeOldCopy(a, a2), isCode('conflict'));
  assert.equal(old.files.size, count);
  assert.ok(!next.files.has('phonux/late'));
});

test('an edit made before the move but pushed to the old storage after it keeps the old copy in place', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const b = await device(beforeTheNote(old.app), a.keyStore);
  await b.pull();
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  // B edited offline before the move and pushes before its next pull would tell it of the move.
  await b.push({ name: 'notes', text: 'edited offline on b', updatedAt: 1_767_225_050_000 });
  const count = old.files.size;
  await assert.rejects(removeOldCopy(a, a2), isCode('conflict'));
  assert.equal(old.files.size, count);
});

test('a stream chunk added to the old storage after the move is carried to the new one before the old copy goes', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const b = await device(beforeTheNote(old.app), a.keyStore);
  await b.pull();
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  const [late] = await b.appendChunks('history', [bytes('h3, after the move')]);
  assert.ok(late);
  await removeOldCopy(a, a2);
  assert.deepEqual(await a2.readChunks([late]), [bytes('h3, after the move')]);
});

test('a stream folded into a snapshot on the new storage still lets the old copy go', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  const chunks = await a2.listChunks('history');
  await a2.writeSnapshot('history', bytes('h1h2'), chunks);
  await removeOldCopy(a, a2);
  assert.ok(![...old.files.keys()].some((n) => n.includes('streams/')));
});

test('a document deleted on the new storage after the move still lets the old copy go', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  await a2.remove('Work', 1_767_225_400_000);
  await removeOldCopy(a, a2);
  assert.deepEqual(await a2.documents(), ['notes']);
});

test('a document deleted on the new storage before a later edit reached the old one keeps the old copy in place', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const b = await device(beforeTheNote(old.app), a.keyStore);
  await b.pull();
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  await a2.remove('Work', 1_767_225_400_000);
  await b.push({ name: 'Work', text: 'edited after that delete', updatedAt: 1_767_225_500_000 });
  const count = old.files.size;
  await assert.rejects(removeOldCopy(a, a2), isCode('conflict'));
  assert.equal(old.files.size, count);
});

test('a delete the new storage already records lets the old copy go, and one only the old storage records is carried over', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const b = await device(beforeTheNote(old.app), a.keyStore);
  await b.pull();
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  // A's log there gains a line, so the old one is a strict subset of it.
  await a2.remove('ghost', 1_767_225_400_000);
  // B, still on the old storage, deletes a document the new storage still holds.
  await b.remove('Work', 1_767_225_500_000);
  await removeOldCopy(a, a2);
  await a2.pull();
  assert.deepEqual(await a2.documents(), ['notes']);
});

test('one device\'s delete log, grown differently on each storage, is joined on the new one before the old copy goes', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  const log = [...next.files.keys()].find((n) => n.startsWith('phonux/tombstones/'));
  assert.ok(log);
  await a2.remove('ghost', 1_767_225_400_000);
  const here = old.files.get(log);
  assert.ok(here);
  const late = JSON.stringify({ name: 'Work', deletedAt: 1_767_225_500_000 });
  await old.root.write('t', log, bytes(`${new TextDecoder().decode(here.bytes)}\n${late}`), here.rev, 1_767_225_500_000);
  await removeOldCopy(a, a2);
  const joined = next.files.get(log);
  assert.ok(joined);
  const lines = new TextDecoder().decode(joined.bytes).split('\n').map((l) => (JSON.parse(l) as { name: string }).name).sort();
  assert.deepEqual(lines, ['Work', 'ghost', 'old']);
});

test('a copy on the new storage from the same second as the old one is taken as the newer', async () => {
  for (const [lag, removes] of [[0, true], [1000, false]] as const) {
    const old = drive('dropbox');
    const next = drive('google-drive');
    const { a } = await filled(old.app);
    const a2 = await device(next.app, a.keyStore, a.kv);
    await moveAccount(a, a2);
    const file = 'phonux/notes';
    const there = next.files.get(file);
    const here = old.files.get(file);
    assert.ok(there && here);
    await next.root.write('t', file, bytes('new side'), there.rev, 1_767_225_600_000);
    await old.root.write('t', file, bytes('old side'), here.rev, 1_767_225_600_400 + lag);
    if (removes) await removeOldCopy(a, a2);
    else await assert.rejects(removeOldCopy(a, a2), isCode('conflict'));
  }
});

test('a file that changes in the old storage while the check runs keeps the old copy in place', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const watched: SyncProvider = { ...next.app, account: { ...next.root, list: async (t) => {
    const f = old.files.get('phonux/notes');
    assert.ok(f);
    await old.root.write('t', 'phonux/notes', bytes('changed during the check'), f.rev, 1);
    return next.root.list(t);
  } } as SyncProvider };
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  const checking = await device(watched, a.keyStore, a.kv);
  await assert.rejects(removeOldCopy(a, checking), isCode('conflict'));
  assert.ok(old.files.has('phonux/notes'));
});

test('a file written to the old storage while the check runs keeps the old copy in place', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const watched: SyncProvider = { ...next.app, account: { ...next.root, list: async (t) => {
    await old.root.write('t', 'phonux/during', bytes('written during the check'), null, 1);
    return next.root.list(t);
  } } as SyncProvider };
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  const checking = await device(watched, a.keyStore, a.kv);
  await assert.rejects(removeOldCopy(a, checking), isCode('conflict'));
  assert.ok(old.files.has('phonux/during'));
});

/** B pulled before the move, so it still believes it is signed in to the storage that was moved from. */
async function staleDevice() {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const b = await device(old.app, a.keyStore);
  await b.pull();
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  await removeOldCopy(a, a2);
  return { old, next, b };
}

test('a storage the account moved away from refuses every write with moved', async () => {
  const { old, next, b } = await staleDevice();
  const fileKey = crypto.getRandomValues(new Uint8Array(32));
  const before = [...old.files.keys()].sort();
  const refused = {
    push: () => b.push({ name: 'notes', text: 'edited offline on b', updatedAt: 1_767_225_900_000 }),
    remove: () => b.remove('Work', 1_767_225_900_000),
    appendChunks: () => b.appendChunks('history', [bytes('h3')]),
    writeSnapshot: () => b.writeSnapshot('history', bytes('snap'), []),
    uploadFileVersion: () => b.uploadFileVersion('f1'.repeat(16), fileKey, bytes('file body')),
  };
  for (const [what, run] of Object.entries(refused)) {
    await assert.rejects(run(), isCode('moved'), what);
  }
  assert.deepEqual([...old.files.keys()].sort(), before, 'nothing was written to the old storage');
  assert.equal(new TextDecoder().decode(next.files.get('phonux/notes')!.bytes), 'my notes');
});

test('once a write is refused, later writes are refused without another request', async () => {
  const { old, b } = await staleDevice();
  await assert.rejects(b.appendChunks('history', [bytes('h3')]), isCode('moved'));
  let requests = 0;
  const count =
    <T extends (...a: never[]) => Promise<unknown>>(f: T) =>
    (...a: Parameters<T>) => {
      requests++;
      return f(...a);
    };
  const real = old.app.read;
  old.app.read = count(real) as typeof real;
  old.app.list = count(old.app.list) as typeof old.app.list;
  old.app.write = count(old.app.write) as typeof old.app.write;
  await assert.rejects(b.push({ name: 'notes', text: 'again', updatedAt: 1_767_225_900_000 }), isCode('moved'));
  await assert.rejects(b.remove('Work', 1_767_225_900_000), isCode('moved'));
  assert.equal(requests, 0);
});

test('writes to a storage that was not moved from cost one extra read for a burst, not one each', async () => {
  const store = drive('dropbox');
  const a = await device(store.app);
  await a.setUpAccountKey('Mac');
  let noteReads = 0;
  const real = store.app.read;
  store.app.read = async (t, name) => {
    if (name === 'moved/to.json') noteReads++;
    return real(t, name);
  };
  await a.push({ name: 'one', text: '1', updatedAt: 1_767_225_000_000 });
  await a.push({ name: 'two', text: '2', updatedAt: 1_767_225_000_000 });
  await a.appendChunks('s', [bytes('x')]);
  assert.equal(noteReads, 1);
});

test('a listing that names a note the storage does not hold does not make it an old copy', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  // The notes are gone from the old storage, as after a move back, and its listing still names one.
  for (const name of [...old.files.keys()]) if (name.endsWith('moved/to.json')) await old.root.remove('t', name);
  const claims: SyncProvider = { ...old.root, list: async (t) => [...(await old.root.list(t)), { name: 'moved/to.json', rev: 'x', modifiedAt: 1_767_225_000_000 }] };
  const from = await device({ ...old.app, account: claims }, a.keyStore, a.kv);
  const count = old.files.size;
  await assert.rejects(removeOldCopy(from, a2), isCode('conflict'));
  assert.equal(old.files.size, count);
});

test('an edit the old storage lists with an early time is not taken for older than the new storage\'s delete', async () => {
  const old = drive('dropbox');
  const next = drive('google-drive');
  const { a } = await filled(old.app);
  const b = await device(beforeTheNote(old.app), a.keyStore);
  await b.pull();
  const a2 = await device(next.app, a.keyStore, a.kv);
  await moveAccount(a, a2);
  await a2.remove('Work', 1_767_225_400_000);
  await b.push({ name: 'Work', text: 'edited after that delete', updatedAt: 1_767_225_500_000 });
  const early: SyncProvider = { ...old.root, list: async (t) => (await old.root.list(t)).map((e) => ({ ...e, modifiedAt: 1_000 })) };
  const from = await device({ ...old.app, account: early }, a.keyStore, a.kv);
  const count = old.files.size;
  await assert.rejects(removeOldCopy(from, a2), isCode('conflict'));
  assert.equal(old.files.size, count);
});
