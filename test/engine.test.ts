/** keepwell: sign-in, newest-edit-wins between two devices, and that each document is one readable file. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { SYNC_MAX_ACCOUNT_PATH, SYNC_MAX_FILE_NAME, SYNC_MAX_STREAM_NAME, SYNC_README_FILE, SyncError, createSync, memorySyncProvider } from '../src/index.js';
import type { SyncConflict, SyncDoc, SyncKv, SyncOptions, SyncProvider } from '../src/index.js';

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

/** Answers the token endpoint; `refused` makes every refresh fail as a revoked grant would. */
const tokenFetch = (state: { refused?: boolean; calls: string[] } = { calls: [] }) =>
  (async (_url: string | URL | Request, init?: RequestInit) => {
    const grant = new URLSearchParams(String(init?.body)).get('grant_type') ?? '';
    state.calls.push(grant);
    if (state.refused && grant === 'refresh_token') return new Response('invalid_grant', { status: 400 });
    return Response.json({ access_token: `a-${state.calls.length}`, refresh_token: 'r', expires_in: 3600 });
  }) as typeof fetch;

async function device(provider: SyncProvider, clock = { t: 1_000_000 }, readme?: string) {
  const sync = createSync({ provider, kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch(), now: () => clock.t, readme });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

/** The conflict copy name SPEC.md defines for a losing edit at 00:33:20 UTC on 1 January 1970. */
const copyOf = (name: string, content: string, stamp = '1970-01-01 00.33.20') =>
  `${name} (conflicted copy ${stamp} ${createHash('sha256').update(content).digest('hex').slice(0, 8)})`;

/** A pulled or returned document without its bytes, for comparing against literals. */
const plain = (doc: SyncDoc | null) => doc && { name: doc.name, text: doc.text, updatedAt: doc.updatedAt };

const text = (provider: ReturnType<typeof memorySyncProvider>, file: string): string => Buffer.from(provider.files.get(file)?.bytes ?? new Uint8Array()).toString();

test('a sign-in URL carries PKCE S256 and the redirect', async () => {
  const sync = createSync({ provider: memorySyncProvider(), kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch() });
  const url = new URL(await sync.signInUrl());
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge')?.length, 43);
  assert.equal(url.searchParams.get('redirect_uri'), 'https://app.example/cb');
  assert.equal(await sync.status(), 'signed-out');
});

test('a redirect whose state this device did not start is refused', async () => {
  const sync = createSync({ provider: memorySyncProvider(), kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch() });
  await sync.signInUrl();
  await assert.rejects(sync.finishSignIn('https://app.example/cb?code=c&state=forged'), (e: unknown) => e instanceof SyncError && e.code === 'sign-in-failed');
  assert.equal(await sync.status(), 'signed-out');
});

test('a document pushed on one device is pulled on another, and only once', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider);
  const b = await device(provider);
  assert.equal(await a.status(), 'ready');
  assert.equal(await a.push({ name: 'workspace-main.json', text: '{"panels":[]}' }), null);
  assert.deepEqual((await b.pull()).map(plain), [{ name: 'workspace-main.json', text: '{"panels":[]}', updatedAt: 1_000_000 }]);
  assert.deepEqual(await b.pull(), []);
  assert.deepEqual(await a.pull(), [], 'a device does not pull back its own push');
});

test('each document is one plain file under its own name, readable as a backup', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider);
  await a.push({ name: 'workspace-main.json', text: '{"panels":["https://example.com"]}' });
  await a.push({ name: 'odd name/with:marks', text: 'x' });
  assert.equal(text(provider, 'workspace-main%2Ejson'), '{"panels":["https://example.com"]}');
  assert.ok(provider.files.has('odd%20name%2Fwith%3Amarks'), 'a name a provider might refuse is percent-encoded');
  const b = await device(provider);
  assert.deepEqual((await b.pull()).map((d) => d.name).sort(), ['odd name/with:marks', 'workspace-main.json']);
});

test('the readme is written once, never pulled, and a user’s own copy is left alone', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, undefined, 'Phonux keeps your workspaces here. Do not delete.');
  await a.push({ name: 'one', text: '1' });
  assert.equal(text(provider, SYNC_README_FILE), 'Phonux keeps your workspaces here. Do not delete.');
  const b = await device(provider, undefined, 'a different text');
  await b.push({ name: 'two', text: '2' });
  assert.equal(text(provider, SYNC_README_FILE), 'Phonux keeps your workspaces here. Do not delete.');
  assert.deepEqual((await (await device(provider)).pull()).map((d) => d.name).sort(), ['one', 'two']);
});

test('the newer edit wins a conflict, the older one is handed back, and the loser is kept as a copy', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 10_000_000 };
  const a = await device(provider, clock);
  const b = await device(provider, clock);
  await a.push({ name: 'doc', text: 'base' });
  await b.pull();
  await a.push({ name: 'doc', text: 'a newer', updatedAt: 3_000_000 });
  // b edits the version it pulled, but its edit is older than a's.
  assert.deepEqual(plain(await b.push({ name: 'doc', text: 'b older', updatedAt: 2_000_000 })), { name: 'doc', text: 'a newer', updatedAt: 3_000_000 });
  // b's newer edit overwrites.
  assert.equal(await b.push({ name: 'doc', text: 'b newest', updatedAt: 4_000_000 }), null);
  assert.deepEqual((await a.pull()).map(plain).sort((x, y) => (x?.name ?? '').localeCompare(y?.name ?? '')), [
    { name: 'doc', text: 'b newest', updatedAt: 4_000_000 },
    { name: copyOf('doc', 'b older'), text: 'b older', updatedAt: 2_000_000 },
  ]);
});

test('a refused refresh signs the device out', async () => {
  const provider = memorySyncProvider();
  const state = { refused: false, calls: [] as string[] };
  const kv = memoryKv();
  const sync = createSync({ provider, kv, redirectUri: 'https://app.example/cb', fetch: tokenFetch(state) });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  const t = JSON.parse(kv.map.get('sync:memory:tokens') ?? '{}');
  kv.map.set('sync:memory:tokens', JSON.stringify({ ...t, expiresAt: 0 }));
  state.refused = true;
  await assert.rejects(sync.pull(), (e: unknown) => e instanceof SyncError && e.code === 'signed-out');
  assert.equal(await sync.status(), 'signed-out');
});

test('names that differ only by capitals stay two files, since Dropbox folds case', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider);
  await a.push({ name: 'Work', text: 'upper' });
  await a.push({ name: 'work', text: 'lower' });
  const files = [...provider.files.keys()].filter((f) => f !== SYNC_README_FILE);
  assert.equal(new Set(files.map((f) => f.toLowerCase())).size, 2, `files ${files.join(', ')} collide case-insensitively`);
  assert.deepEqual((await (await device(provider)).pull()).map(plain).sort((x, y) => (x?.name ?? '').localeCompare(y?.name ?? '')), [
    { name: 'work', text: 'lower', updatedAt: 1_000_000 },
    { name: 'Work', text: 'upper', updatedAt: 1_000_000 },
  ]);
});

test('an empty name, or one too long as a file name, is refused before any upload', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider);
  const invalid = (e: unknown) => e instanceof SyncError && e.code === 'invalid-name';
  await assert.rejects(a.push({ name: '', text: 'x' }), invalid);
  await assert.rejects(a.push({ name: 'é'.repeat(50), text: 'x' }), invalid, 'two UTF-8 bytes each, six characters encoded');
  assert.equal(provider.files.size, 0);
  assert.equal(await a.push({ name: 'a'.repeat(SYNC_MAX_FILE_NAME), text: 'x' }), null);
});

test('a document pushed as bytes comes back byte for byte', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider);
  const bytes = new Uint8Array([0, 255, 0xc3, 0x28, 7]);
  await a.push({ name: 'state.automerge', bytes });
  const [doc] = await (await device(provider)).pull();
  assert.deepEqual([...(doc?.bytes ?? [])], [...bytes]);
});

test('a pull and a push made together do not lose the revision the push recorded', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider);
  const b = await device(provider);
  await b.push({ name: 'other', text: '1' });
  // Without one-at-a-time calls the pull writes back revisions read before the push landed.
  await Promise.all([a.pull(), a.push({ name: 'doc', text: 'mine' })]);
  assert.deepEqual(await a.pull(), [], 'a device does not pull back its own push');
});

test('a save whose content this device already synced makes no upload', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider);
  await a.push({ name: 'doc', text: 'same' });
  const rev = provider.files.get('doc')?.rev;
  assert.equal(await a.push({ name: 'doc', text: 'same', updatedAt: 9_000_000 }), null);
  assert.equal(provider.files.get('doc')?.rev, rev, 'no second write');
  const b = await device(provider);
  const [pulled] = await b.pull();
  assert.equal(await b.push({ name: 'doc', text: pulled?.text ?? '' }), null);
  assert.equal(provider.files.get('doc')?.rev, rev, 'writing back what was pulled is not an upload either');
  await a.push({ name: 'doc', text: 'changed' });
  assert.notEqual(provider.files.get('doc')?.rev, rev);
});

test('a pull reads changed files a few at a time, and returns them in folder order', async () => {
  const base = memorySyncProvider();
  let inFlight = 0;
  let most = 0;
  const provider: SyncProvider = {
    ...base,
    async read(token, name) {
      inFlight++;
      most = Math.max(most, inFlight);
      // Earlier names wait longest, so completion order is the reverse of folder order.
      await new Promise((r) => setTimeout(r, 40 - Number(name.split('-')[1]) * 4));
      inFlight--;
      return base.read(token, name);
    },
  };
  const a = await device(base);
  const names = Array.from({ length: 10 }, (_, i) => `doc-${i}`);
  for (const name of names) await a.push({ name, text: name });
  const docs = await (await device(provider)).pull();
  assert.deepEqual(docs.map((d) => d.name), names);
  assert.ok(most > 1 && most <= 4, `reads in flight peaked at ${most}`);
});

test('a file an older build wrote under a name with capitals is pulled once, then replaced and removed', async () => {
  const provider = memorySyncProvider();
  // As an older build named it: capitals left as they are.
  await provider.write('t', 'Work', new TextEncoder().encode('old build'), null, 1_000_000);
  const a = await device(provider, { t: 2_000_000 });
  assert.deepEqual((await a.pull()).map(plain), [{ name: 'Work', text: 'old build', updatedAt: 1_000_000 }]);
  await a.push({ name: 'Work', text: 'new build' });
  const b = await device(provider, { t: 2_000_000 });
  assert.deepEqual((await b.pull()).map(plain), [{ name: 'Work', text: 'new build', updatedAt: 2_000_000 }]);
  assert.equal(provider.files.has('Work'), false, 'the older copy is gone');
  assert.ok(provider.files.has('%57ork'));
});

test('a file an older build wrote with a dot or underscore left plain is pulled, then replaced by its encoded name', async () => {
  const provider = memorySyncProvider();
  await provider.write('t', 'my_workspaces.json', new TextEncoder().encode('old build'), null, 1_000_000);
  const a = await device(provider, { t: 2_000_000 });
  assert.deepEqual((await a.pull()).map(plain), [{ name: 'my_workspaces.json', text: 'old build', updatedAt: 1_000_000 }]);
  await a.push({ name: 'my_workspaces.json', text: 'new build' });
  const b = await device(provider, { t: 2_000_000 });
  assert.deepEqual((await b.pull()).map(plain), [{ name: 'my_workspaces.json', text: 'new build', updatedAt: 2_000_000 }]);
  assert.equal(provider.files.has('my_workspaces.json'), false, 'the older copy is gone');
  assert.ok(provider.files.has('my%5Fworkspaces%2Ejson'));
});

test('the longest document and stream paths fit OneDrive\'s 400 characters under the longest account and app folders', () => {
  const app = 'a'.repeat(63);
  const doc = `${'x'.repeat(SYNC_MAX_ACCOUNT_PATH)}/${app}/${'d'.repeat(SYNC_MAX_FILE_NAME)}`;
  const chunk = `${'x'.repeat(SYNC_MAX_ACCOUNT_PATH)}/${app}/streams/${'s'.repeat(SYNC_MAX_STREAM_NAME)}/${'v'.repeat(16)}/incremental/${'h'.repeat(64)}`;
  assert.ok(doc.length <= 400, `${doc.length}`);
  assert.ok(chunk.length <= 400, `${chunk.length}`);
});

test('a name holding a lone surrogate is refused as invalid', async () => {
  const a = await device(memorySyncProvider());
  await assert.rejects(a.push({ name: 'bad\uD800', text: 'x' }), (e: unknown) => e instanceof SyncError && e.code === 'invalid-name');
});

test('reads that find the token expired together refresh it once', async () => {
  const base = memorySyncProvider();
  const writer = await device(base);
  for (const name of ['a', 'b', 'c', 'd']) await writer.push({ name, text: name });
  const state = { calls: [] as string[] };
  const kv = memoryKv();
  const sync = createSync({ provider: base, kv, redirectUri: 'https://app.example/cb', fetch: tokenFetch(state) });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  let reads = 0;
  // Every read is refused once, as an access token that expired early would be.
  const refused = new Set<string>();
  const provider: SyncProvider = {
    ...base,
    async read(token, name) {
      reads++;
      if (!refused.has(name)) {
        refused.add(name);
        await new Promise((r) => setTimeout(r, 5));
        throw new SyncError('unauthorized', 'expired', 401);
      }
      return base.read(token, name);
    },
  };
  const again = createSync({ provider, kv, redirectUri: 'https://app.example/cb', fetch: tokenFetch(state) });
  assert.equal((await again.pull()).length, 4);
  assert.equal(reads, 8);
  assert.equal(state.calls.filter((g) => g === 'refresh_token').length, 1);
});

test('when an older copy and the new file carry the same edit time, the new file is kept', async () => {
  const provider = memorySyncProvider();
  const bytes = new TextEncoder().encode('same time');
  await provider.write('t', 'Work', bytes, null, 1_000_000);
  await provider.write('t', '%57ork', bytes, null, 1_000_000);
  assert.deepEqual((await (await device(provider)).pull()).map(plain), [{ name: 'Work', text: 'same time', updatedAt: 1_000_000 }]);
  assert.equal(provider.files.has('Work'), false);
  assert.ok(provider.files.has('%57ork'));
});

test('a pull that fails on one read stops its other reads before the next call starts', async () => {
  const base = memorySyncProvider();
  const writer = await device(base);
  for (let i = 0; i < 8; i++) await writer.push({ name: `doc-${i}`, text: String(i) });
  let reading = 0;
  let afterFailure = 0;
  let failed = false;
  const provider: SyncProvider = {
    ...base,
    async read(token, name) {
      if (failed) afterFailure++;
      reading++;
      await new Promise((r) => setTimeout(r, 5));
      reading--;
      if (name === 'doc-0') {
        failed = true;
        throw new SyncError('http', 'boom', 500);
      }
      return base.read(token, name);
    },
  };
  const reader = await device(provider);
  await assert.rejects(reader.pull(), (e: unknown) => e instanceof SyncError && e.status === 500);
  assert.equal(reading, 0, 'no read still running once the pull has rejected');
  assert.equal(afterFailure, 0, 'no read started after the failure');
});

test('file names match the spec vectors that ports test against', async () => {
  const vectors = JSON.parse(readFileSync(new URL('./vectors/names.json', import.meta.url), 'utf8')) as {
    names: { name: string; file: string }[];
    invalid: { name: string }[];
  };
  const provider = memorySyncProvider();
  const a = await device(provider);
  for (const { name } of vectors.names) await a.push({ name, text: name });
  for (const { name, file } of vectors.names) assert.equal(text(provider, file), name, `${name} is stored as ${file}`);
  for (const { name } of vectors.invalid) await assert.rejects(a.push({ name, text: 'x' }), (e: unknown) => e instanceof SyncError && e.code === 'invalid-name');
});

test('a delete reaches the other device once, and its file is gone', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_000_000 };
  const a = await device(provider, clock);
  const b = await device(provider, clock);
  await a.push({ name: 'doc', text: 'x' });
  await b.pull();
  clock.t = 5_000_000;
  await a.remove('doc');
  assert.equal(provider.files.has('doc'), false);
  const pulled = await b.pull();
  assert.deepEqual(pulled.map(plain), [{ name: 'doc', text: '', updatedAt: 5_000_000 }]);
  assert.equal(pulled[0]?.deleted, true);
  assert.deepEqual(await b.pull(), [], 'reported once');
  assert.deepEqual(await a.pull(), [], 'the deleting device is not told of its own delete');
});

test('an edit newer than a delete brings the document back, and an older one is turned away', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 10_000_000 };
  const a = await device(provider, clock);
  const b = await device(provider, clock);
  await a.push({ name: 'doc', text: 'x' });
  await b.pull();
  await a.remove('doc', 5_000_000);
  // b edited before the delete, offline: its push is answered with the delete.
  const older = await b.push({ name: 'doc', text: 'b older', updatedAt: 3_000_000 });
  assert.equal(older?.deleted, true);
  assert.equal(provider.files.has('doc'), false);
  // A later edit wins over the delete.
  assert.equal(await b.push({ name: 'doc', text: 'b newer', updatedAt: 9_000_000 }), null);
  assert.equal(text(provider, 'doc'), 'b newer');
  assert.deepEqual((await a.pull()).map(plain), [{ name: 'doc', text: 'b newer', updatedAt: 9_000_000 }]);
});

test('a pull ignores a deleted document whose file holds a later edit', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 10_000_000 };
  const a = await device(provider, clock);
  const c = await device(provider, clock);
  await a.push({ name: 'doc', text: 'x' });
  await a.remove('doc', 2_000_000);
  await a.push({ name: 'doc', text: 'back', updatedAt: 3_000_000 });
  assert.deepEqual((await c.pull()).map(plain), [{ name: 'doc', text: 'back', updatedAt: 3_000_000 }]);
});

test('each device keeps its own delete log, and old deletes are dropped from it', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_000_000 };
  const a = await device(provider, clock);
  const b = await device(provider, clock);
  await a.remove('one');
  await b.remove('two');
  const logs = [...provider.files.keys()].filter((f) => f.startsWith('tombstones/'));
  assert.equal(logs.length, 2, 'one log per device, so no two devices write the same file');
  clock.t += 91 * 86_400_000;
  await a.remove('three');
  const mine = logs.map((f) => text(provider, f)).find((t) => t.includes('three')) ?? '';
  assert.ok(!mine.includes('"one"'), 'a delete older than 90 days is compacted away');
});

test('a file older than its delete is removed on pull and never returned as a document', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_000_000 };
  const a = await device(provider, clock);
  await a.remove('doc', 5_000_000);
  // A copy written before the delete, uploaded late.
  await provider.write('t', 'doc', new TextEncoder().encode('stale'), null, 3_000_000);
  const reads: string[] = [];
  const watched: SyncProvider = { ...provider, read(token, name) {
      reads.push(name);
      return provider.read(token, name);
    },
  };
  const pulled = await (await device(watched, clock)).pull();
  assert.deepEqual(pulled.map((d) => [d.name, d.deleted]), [['doc', true]]);
  assert.equal(provider.files.has('doc'), false);
  assert.ok(!reads.includes('doc'), 'a deleted file is not downloaded');
});

test('when a delete log grows, only its new deletes are reported', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_000_000 };
  const a = await device(provider, clock);
  const b = await device(provider, clock);
  await a.remove('one');
  assert.deepEqual((await b.pull()).map((d) => d.name), ['one']);
  clock.t += 1000;
  await a.remove('two');
  assert.deepEqual((await b.pull()).map((d) => d.name), ['two']);
});

test('a delete log is read again only when it changes', async () => {
  const base = memorySyncProvider();
  const a = await device(base);
  await a.remove('doc');
  const reads: string[] = [];
  const provider: SyncProvider = { ...base, read(token, name) {
      reads.push(name);
      return base.read(token, name);
    },
  };
  const b = await device(provider);
  await b.pull();
  await b.pull();
  assert.equal(reads.filter((n) => n.startsWith('tombstones/')).length, 1);
});

test('an edit older than a delete, pushed by a device with no record of the file, never comes back', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 10_000_000 };
  const a = await device(provider, clock);
  const b = await device(provider, clock);
  const c = await device(provider, clock);
  await a.push({ name: 'x', text: 'first' });
  await b.pull();
  await c.pull();
  await a.remove('x', 3_000_000);
  assert.equal((await b.pull())[0]?.deleted, true);
  assert.equal((await c.pull())[0]?.deleted, true);
  // b already applied the delete, so its stale save is answered with it and nothing is uploaded.
  assert.equal((await b.push({ name: 'x', text: 'old', updatedAt: 2_000_000 }))?.deleted, true);
  assert.equal(provider.files.has('x'), false);
  // A new device has read no logs yet, so its upload lands, and the next pull anywhere removes it.
  await (await device(provider, clock)).push({ name: 'x', text: 'old', updatedAt: 2_000_000 });
  assert.equal(provider.files.has('x'), true);
  assert.deepEqual(await c.pull(), [], 'not returned as a live document, and the delete is not reported twice');
  assert.equal(provider.files.has('x'), false);
});

test('a pull that fails after reading a delete reports that delete on the next pull', async () => {
  const base = memorySyncProvider();
  const clock = { t: 1_000_000 };
  const a = await device(base, clock);
  let failY = false;
  const provider: SyncProvider = { ...base, read(token, name) {
      if (failY && name === 'y') return Promise.reject(new SyncError('http', 'read failed'));
      return base.read(token, name);
    },
  };
  const b = await device(provider, clock);
  await a.push({ name: 'x', text: 'x' });
  await a.push({ name: 'y', text: 'y1' });
  await b.pull();
  clock.t = 5_000_000;
  await a.remove('x');
  await a.push({ name: 'y', text: 'y2' });
  // A copy of x saved before the delete and uploaded late.
  await base.write('t', 'x', new TextEncoder().encode('stale'), null, 2_000_000);
  failY = true;
  await assert.rejects(b.pull());
  assert.equal(base.files.has('x'), true, 'a failed pull removes nothing');
  failY = false;
  assert.deepEqual((await b.pull()).map((d) => [d.name, d.deleted ?? false]), [['y', false], ['x', true]]);
});

test('a push over a deleted file with an edit newer than the delete uploads it', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_000_000 };
  const a = await device(provider, clock);
  const b = await device(provider, clock);
  await a.push({ name: 'doc', text: 'x' });
  await b.pull();
  await a.remove('doc', 3_000_000);
  // b still remembers the file's revision, so this push meets the missing file, not the add path.
  assert.equal(await b.push({ name: 'doc', text: 'b newer', updatedAt: 4_000_000 }), null);
  assert.equal(text(provider, 'doc'), 'b newer');
});

test('an edit in the same second as a delete loses to it, on push and on pull', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 10_000_000 };
  const a = await device(provider, clock);
  const b = await device(provider, clock);
  await a.push({ name: 'doc', text: 'x' });
  await b.pull();
  await a.remove('doc', 5_000_000);
  assert.equal((await b.push({ name: 'doc', text: 'same second', updatedAt: 5_000_900 }))?.deleted, true);
  assert.equal(provider.files.has('doc'), false);
  await provider.write('t', 'doc', new TextEncoder().encode('same second'), null, 5_000_900);
  const c = await device(provider, clock);
  assert.deepEqual((await c.pull()).map((d) => [d.name, d.deleted]), [['doc', true]]);
  assert.equal(provider.files.has('doc'), false);
  // c knows of the delete and has no revision of the file, so its same-second save is turned away before any upload.
  assert.equal((await c.push({ name: 'doc', text: 'same second', updatedAt: 5_000_900 }))?.deleted, true);
  assert.equal(provider.files.has('doc'), false);
});

test('a delete log line that does not parse is skipped, and the lines around it still apply', async () => {
  const provider = memorySyncProvider();
  const log = ['not json', '{"name":"one","deletedAt":2000000}', '{"name":7}', '{"name":"two","deletedAt":2000000}'].join('\n');
  await provider.write('t', 'tombstones/other.jsonl', new TextEncoder().encode(log), null, 2_000_000);
  const pulled = await (await device(provider, { t: 3_000_000 })).pull();
  assert.deepEqual(pulled.map((d) => [d.name, d.deleted]).sort(), [['one', true], ['two', true]]);
});

test('deleting a name again leaves one line for it in the log', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_000_000 };
  const a = await device(provider, clock);
  await a.remove('doc');
  clock.t = 2_000_000;
  await a.remove('doc');
  const log = [...provider.files.keys()].find((f) => f.startsWith('tombstones/')) ?? '';
  assert.deepEqual(text(provider, log).split('\n'), ['{"name":"doc","deletedAt":2000000}']);
});

test('a delete older than 90 days no longer turns away an old edit', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_000_000 };
  const a = await device(provider, clock);
  const b = await device(provider, clock);
  await a.push({ name: 'doc', text: 'x' });
  await b.pull();
  await a.remove('doc', 3_000_000);
  await b.pull();
  clock.t = 3_000_000 + 91 * 86_400_000;
  // b knew of the delete, but it has expired: the push uploads, and b's own pull keeps the file.
  assert.equal(await b.push({ name: 'doc', text: 'old', updatedAt: 2_000_000 }), null);
  await b.pull();
  assert.equal(text(provider, 'doc'), 'old');
  assert.deepEqual((await device(provider, clock).then((c) => c.pull())).map((d) => [d.name, d.text]), [['doc', 'old']]);
});

test('the deleting device turns away its own stale save', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider);
  await a.push({ name: 'doc', text: 'x', updatedAt: 1_000_000 });
  await a.remove('doc', 5_000_000);
  assert.equal((await a.push({ name: 'doc', text: 'stale', updatedAt: 3_000_000 }))?.deleted, true);
  assert.equal(provider.files.has('doc'), false);
});

test('after a delete, saving the same content again with a later edit uploads it', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_000_000 };
  const a = await device(provider, clock);
  const b = await device(provider, clock);
  await a.push({ name: 'doc', text: 'same' });
  await b.pull();
  await a.remove('doc', 3_000_000);
  await b.pull();
  assert.equal(await b.push({ name: 'doc', text: 'same', updatedAt: 4_000_000 }), null);
  assert.equal(text(provider, 'doc'), 'same');
});

/** Two devices on one provider that each pulled `doc`, so their next pushes of it conflict. */
async function conflicted(options: { merge?: SyncOptions['merge']; conflictCopies?: boolean } = {}) {
  const provider = memorySyncProvider();
  const clock = { t: 10_000_000 };
  const conflicts: SyncConflict[] = [];
  const make = async () => {
    const sync = createSync({ provider, kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch(), now: () => clock.t, onConflict: (c) => conflicts.push(c), ...options });
    const url = new URL(await sync.signInUrl());
    await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
    return sync;
  };
  const a = await make();
  const b = await make();
  await a.push({ name: 'doc', text: 'base', updatedAt: 1_000_000 });
  await b.pull();
  return { provider, clock, conflicts, a, b };
}

// SPEC.md's file name rule, written out apart from the engine's own.
const fileName = (name: string): string => encodeURIComponent(name).replace(/%[0-9A-F]{2}|[A-Z*._]/g, (m) => (m.length === 3 ? m : `%${m.charCodeAt(0).toString(16).toUpperCase()}`));
const COPY_FILE = fileName(copyOf('doc', 'a'));
const docNames = (p: ReturnType<typeof memorySyncProvider>) => [...p.files.keys()].filter((f) => !f.includes('/')).sort();

test('a push that wins keeps the other edit as a conflict copy, reports it, and its own next pull returns the copy', async () => {
  const { provider, conflicts, a, b } = await conflicted();
  await a.push({ name: 'doc', text: 'a', updatedAt: 2_000_000 });
  assert.equal(await b.push({ name: 'doc', text: 'b', updatedAt: 3_000_000 }), null);
  assert.equal(text(provider, 'doc'), 'b');
  const copy = copyOf('doc', 'a');
  assert.deepEqual(conflicts.map((c) => [c.name, c.mine.text, c.theirs.text, c.kept, c.copy]), [['doc', 'b', 'a', 'mine', copy]]);
  assert.deepEqual((await b.pull()).map(plain), [{ name: copy, text: 'a', updatedAt: 2_000_000 }]);
});

test('with conflict copies off, the losing edit is dropped but the conflict is still reported', async () => {
  const { provider, conflicts, a, b } = await conflicted({ conflictCopies: false });
  await a.push({ name: 'doc', text: 'a', updatedAt: 2_000_000 });
  await b.push({ name: 'doc', text: 'b', updatedAt: 3_000_000 });
  assert.deepEqual(docNames(provider), ['doc']);
  assert.deepEqual(conflicts.map((c) => [c.kept, c.copy]), [['mine', undefined]]);
});

test('two edits of the same content are no conflict', async () => {
  const { provider, conflicts, a, b } = await conflicted();
  await a.push({ name: 'doc', text: 'same', updatedAt: 2_000_000 });
  assert.equal(await b.push({ name: 'doc', text: 'same', updatedAt: 3_000_000 }), null);
  assert.deepEqual(conflicts, []);
  assert.deepEqual(docNames(provider), ['doc']);
  assert.deepEqual(await b.pull(), [], 'b recorded the revision it met');
});

test('a merge hook combines both edits, uploads the result, and hands it back to apply', async () => {
  const seenBy: string[] = [];
  const { provider, conflicts, a, b } = await conflicted({
    merge: (mine, theirs) => {
      seenBy.push(`${mine.text}+${theirs.text}`);
      return `${theirs.text}\n${mine.text}`;
    },
  });
  await a.push({ name: 'doc', text: 'a', updatedAt: 2_000_000 });
  assert.deepEqual(plain(await b.push({ name: 'doc', text: 'b', updatedAt: 3_000_000 })), { name: 'doc', text: 'a\nb', updatedAt: 3_000_000 });
  assert.deepEqual(seenBy, ['b+a']);
  assert.equal(text(provider, 'doc'), 'a\nb');
  assert.deepEqual(docNames(provider), ['doc'], 'a merge keeps no copy');
  assert.deepEqual(conflicts.map((c) => c.kept), ['merged']);
  assert.deepEqual((await a.pull()).map(plain), [{ name: 'doc', text: 'a\nb', updatedAt: 3_000_000 }]);
});

test('a merge that returns null falls back to newest edit wins with a copy, and one that returns either side uploads nothing new', async () => {
  const declined = await conflicted({ merge: () => null });
  await declined.a.push({ name: 'doc', text: 'a', updatedAt: 3_000_000 });
  assert.deepEqual(plain(await declined.b.push({ name: 'doc', text: 'b', updatedAt: 2_000_000 })), { name: 'doc', text: 'a', updatedAt: 3_000_000 });
  assert.deepEqual(docNames(declined.provider), ['doc', fileName(copyOf('doc', 'b'))]);

  const theirs = await conflicted({ merge: (_mine, t) => t.bytes });
  await theirs.a.push({ name: 'doc', text: 'a', updatedAt: 2_000_000 });
  const rev = theirs.provider.files.get('doc')?.rev;
  assert.deepEqual(plain(await theirs.b.push({ name: 'doc', text: 'b', updatedAt: 3_000_000 })), { name: 'doc', text: 'a', updatedAt: 2_000_000 });
  assert.equal(theirs.provider.files.get('doc')?.rev, rev, 'their content kept as it was');

  const mine = await conflicted({ merge: (m) => m.text });
  await mine.a.push({ name: 'doc', text: 'a', updatedAt: 2_000_000 });
  assert.equal(await mine.b.push({ name: 'doc', text: 'b', updatedAt: 3_000_000 }), null, 'nothing new for the host to apply');
  assert.equal(text(mine.provider, 'doc'), 'b');
});

test('a conflict copy another device already saved is left alone', async () => {
  const { provider, conflicts, a, b } = await conflicted();
  await a.push({ name: 'doc', text: 'a', updatedAt: 2_000_000 });
  await provider.write('t', COPY_FILE, new TextEncoder().encode('a'), null, 2_000_000);
  const rev = provider.files.get(COPY_FILE)?.rev;
  await b.push({ name: 'doc', text: 'b', updatedAt: 3_000_000 });
  assert.equal(provider.files.get(COPY_FILE)?.rev, rev);
  assert.deepEqual(docNames(provider), ['doc', COPY_FILE]);
  assert.equal(conflicts[0]?.copy, copyOf('doc', 'a'));
});

test('a different file under a copy name moves the copy to its full-hash name', async () => {
  const { provider, conflicts, a, b } = await conflicted();
  await a.push({ name: 'doc', text: 'a', updatedAt: 2_000_000 });
  await provider.write('t', COPY_FILE, new TextEncoder().encode('something else'), null, 2_000_000);
  await b.push({ name: 'doc', text: 'b', updatedAt: 3_000_000 });
  const full = `doc (conflicted copy 1970-01-01 00.33.20 ${createHash('sha256').update('a').digest('hex')})`;
  assert.equal(text(provider, COPY_FILE), 'something else');
  assert.equal(text(provider, fileName(full)), 'a');
  assert.equal(conflicts[0]?.copy, full);
});

test('two different losing edits in one second each keep their own copy', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 10_000_000 };
  const [a, b, c] = [await device(provider, clock), await device(provider, clock), await device(provider, clock)];
  await a.push({ name: 'x', text: 'base', updatedAt: 1_000_000 });
  await b.pull();
  await c.pull();
  await a.push({ name: 'x', text: 'P', updatedAt: 2_000_100 });
  // Each push ties the one before it, so each wins and the one before becomes a copy.
  await b.push({ name: 'x', text: 'Q', updatedAt: 2_000_500 });
  await c.push({ name: 'x', text: 'R', updatedAt: 2_000_900 });
  assert.equal(text(provider, 'x'), 'R');
  const copies = [...provider.files.keys()].filter((f) => f.startsWith('x%20')).map((f) => text(provider, f)).sort();
  assert.deepEqual(copies, ['P', 'Q']);
});

test('the copy of a long name is shortened to fit the file name limit', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 10_000_000 };
  const a = await device(provider, clock);
  const b = await device(provider, clock);
  const name = 'é'.repeat(39);
  await a.push({ name, text: 'base', updatedAt: 1_000_000 });
  await b.pull();
  await a.push({ name, text: 'a', updatedAt: 2_000_000 });
  await b.push({ name, text: 'b', updatedAt: 3_000_000 });
  const copy = [...provider.files.keys()].find((f) => f.endsWith(fileName(copyOf('', 'a'))));
  assert.ok(copy, 'a copy was saved');
  assert.ok(copy.length <= SYNC_MAX_FILE_NAME && copy.length > SYNC_MAX_FILE_NAME - 6, `${copy.length} characters`);
  assert.ok(decodeURIComponent(copy).startsWith('éé'));
});

test('an edit from a clock set far ahead counts as now, so a current edit beats it', async () => {
  const provider = memorySyncProvider();
  const day = 86_400_000;
  const clock = { t: 10_000_000 };
  const a = await device(provider, { t: clock.t + day });
  const b = await device(provider, clock);
  await a.push({ name: 'doc', text: 'base', updatedAt: 1_000_000 });
  await b.pull();
  await a.push({ name: 'doc', text: 'from the future' });
  clock.t += 1000;
  assert.equal(await b.push({ name: 'doc', text: 'b now' }), null);
  assert.equal(text(provider, 'doc'), 'b now');
  // A future time a device reads is reported as its own now, so the host never stores the bad clock's time.
  await a.push({ name: 'other', text: 'x' });
  assert.deepEqual((await b.pull()).map(plain).find((d) => d?.name === 'other'), { name: 'other', text: 'x', updatedAt: clock.t });
});

test('a delete from a clock set far ahead counts as now, so a later edit beats it', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 10_000_000 };
  await provider.write('t', 'tombstones/ahead.jsonl', new TextEncoder().encode(JSON.stringify({ name: 'doc', deletedAt: clock.t + 86_400_000 })), null, clock.t);
  const b = await device(provider, clock);
  assert.deepEqual((await b.pull()).map((d) => [d.name, d.deleted, d.updatedAt]), [['doc', true, clock.t]]);
  clock.t += 2000;
  assert.equal(await b.push({ name: 'doc', text: 'back' }), null);
  assert.equal(text(provider, 'doc'), 'back');
});

test('a merged edit is timed at the later of the two edits', async () => {
  const { provider, b, a } = await conflicted({ merge: (mine, theirs) => `${theirs.text}+${mine.text}` });
  await a.push({ name: 'doc', text: 'a', updatedAt: 3_000_000 });
  assert.deepEqual(plain(await b.push({ name: 'doc', text: 'b', updatedAt: 2_000_000 })), { name: 'doc', text: 'a+b', updatedAt: 3_000_000 });
  assert.equal(provider.files.get('doc')?.modifiedAt, 3_000_000);
});

test('a remote time up to 5 minutes ahead is trusted, and one further ahead counts as now', async () => {
  for (const [minutes, winner] of [[4, 'ahead'], [6, 'b now']] as const) {
    const provider = memorySyncProvider();
    const clock = { t: 10_000_000 };
    const a = await device(provider, clock);
    const b = await device(provider, clock);
    await a.push({ name: 'doc', text: 'base', updatedAt: 1_000_000 });
    await b.pull();
    await a.push({ name: 'doc', text: 'ahead', updatedAt: clock.t + minutes * 60_000 });
    clock.t += 1000;
    await b.push({ name: 'doc', text: 'b now' });
    assert.equal(text(provider, 'doc'), winner, `${minutes} minutes ahead`);
  }
});

test('a merge whose upload meets yet another edit is not reported', async () => {
  const base = memorySyncProvider();
  const provider: SyncProvider = { ...base, write(token, name, bytes, ifRev, modifiedAt) {
      if (Buffer.from(bytes).toString() === 'a\nb') return Promise.reject(new SyncError('conflict', 'changed again'));
      return base.write(token, name, bytes, ifRev, modifiedAt);
    },
  };
  const conflicts: SyncConflict[] = [];
  const make = async () => {
    const sync = createSync({ provider, kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch(), now: () => 10_000_000, merge: (m, t) => `${t.text}\n${m.text}`, onConflict: (c) => conflicts.push(c) });
    const url = new URL(await sync.signInUrl());
    await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
    return sync;
  };
  const a = await make();
  const b = await make();
  await a.push({ name: 'doc', text: 'base', updatedAt: 1_000_000 });
  await b.pull();
  await a.push({ name: 'doc', text: 'a', updatedAt: 2_000_000 });
  await assert.rejects(b.push({ name: 'doc', text: 'b', updatedAt: 3_000_000 }), (e: unknown) => e instanceof SyncError && e.code === 'conflict');
  assert.deepEqual(conflicts, []);
});

test('conflict copies are named as the spec vectors say', async () => {
  const { copies } = JSON.parse(readFileSync(new URL('./vectors/names.json', import.meta.url), 'utf8')) as { copies: { name: string; content: string; updatedAt: number; copy: string }[] };
  assert.ok(copies.length > 0);
  for (const v of copies) {
    const provider = memorySyncProvider();
    const clock = { t: v.updatedAt + 10_000 };
    const conflicts: SyncConflict[] = [];
    const make = async () => {
      const sync = createSync({ provider, kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch(), now: () => clock.t, onConflict: (c) => conflicts.push(c) });
      const url = new URL(await sync.signInUrl());
      await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
      return sync;
    };
    const a = await make();
    const b = await make();
    await a.push({ name: v.name, text: 'base', updatedAt: v.updatedAt - 5000 });
    await b.pull();
    await a.push({ name: v.name, text: v.content, updatedAt: v.updatedAt });
    await b.push({ name: v.name, text: 'winner', updatedAt: v.updatedAt + 2000 });
    assert.equal(conflicts[0]?.copy, v.copy);
  }
});

test('accessToken refuses a provider whose token is the device\'s own credential, and a bearer provider is not one', async () => {
  const provider: SyncProvider = { ...memorySyncProvider(), credentialOnly: true, signInWithCode: async () => ({ access: '{"pkcs8":"secret"}', refresh: '', expiresAt: Number.MAX_SAFE_INTEGER }) };
  const sync = createSync({ provider, kv: memoryKv(), redirectUri: 'https://app.example/cb' });
  await sync.signInWithCode('invite');
  await assert.rejects(sync.accessToken(), (e: unknown) => e instanceof SyncError && e.code === 'sign-in-failed', 'the stored credential never leaves the engine');
  assert.equal(await sync.status(), 'ready', 'the refusal is not a sign-out');
  assert.notEqual(memorySyncProvider().credentialOnly, true, 'the default provider hands out its token');
});

test('accessToken gives the signed-in token, refreshing an expired one, and rejects while signed out', async () => {
  const calls = { calls: [] as string[] };
  const provider: SyncProvider = { ...memorySyncProvider(), signInWithCode: async () => ({ access: 'stale', refresh: 'r', expiresAt: 0 }) };
  const sync = createSync({ provider, kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch(calls) });
  await assert.rejects(sync.accessToken(), (e: unknown) => e instanceof SyncError && e.code === 'signed-out');
  await sync.signInWithCode('invite');
  assert.equal(await sync.accessToken(), 'a-1', 'an expired token is refreshed before it is handed out');
  assert.deepEqual(calls.calls, ['refresh_token']);
  assert.equal(await sync.accessToken(), 'a-1', 'a current token is handed out as is');
  assert.deepEqual(calls.calls, ['refresh_token']);
});

test('a document may take any name an object inherits: it uploads, pulls and deletes like any other', async () => {
  for (const name of ['toString', 'valueOf', '__proto__', 'hasOwnProperty', 'constructor']) {
    const provider = memorySyncProvider();
    const a = await device(provider);
    const b = await device(provider);
    assert.equal(await a.push({ name, text: 'one' }), null, `${name} is pushed, not answered as deleted`);
    const before = provider.files.size;
    assert.equal(await a.push({ name, text: 'two' }), null);
    assert.equal(provider.files.size, before, `${name} is replaced in place, with the revision this device remembers`);
    assert.deepEqual((await b.pull()).map(plain), [{ name, text: 'two', updatedAt: 1_000_000 }]);
    assert.deepEqual(await b.pull(), [], `${name} is remembered as seen`);
    await b.remove(name);
    assert.deepEqual((await a.pull()).map((d) => [d.name, d.deleted]), [[name, true]]);
  }
});
