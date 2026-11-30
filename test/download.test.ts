/** downloadFile: several routes to one file version, the first good answer wins, and a download resumes by chunk. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, downloadFile, memorySyncProvider } from '../src/index.js';
import type { SyncDownloadOptions, SyncFileRoute, SyncKv } from '../src/index.js';
import { sealHead } from '../src/shares.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;

const CHUNK = 64 * 1024;
const FILE = '0123456789abcdef0123456789abcdef';
// Not random, so a chunk written at the wrong offset reads as wrong bytes rather than as other noise.
const content = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + 7 + (i >> 8)) & 0xff);

/** A stored file version of `chunks` and a bit, and the objects of its folder by their names relative to it. */
async function stored(chunks = 5, extra = 100) {
  const provider = memorySyncProvider();
  const sync = createSync({ provider, kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  const fileKey = crypto.getRandomValues(new Uint8Array(32));
  const plain = content(chunks * CHUNK + extra);
  const { version } = await sync.uploadFileVersion(FILE, fileKey, plain, { chunkBytes: CHUNK });
  const objects = new Map<string, Uint8Array>();
  for (const [name, file] of provider.files) if (name.startsWith(`files/${FILE}/`)) objects.set(name.slice(`files/${FILE}/`.length), file.bytes);
  objects.set('head', await sealHead({ fileId: FILE, fileKey, version, counter: 1 }));
  const chunkNames = [...objects.keys()].filter((n) => n !== 'head' && !n.endsWith('/index')).sort((a, b) => Number(a.split('/')[1]?.split('.')[0]) - Number(b.split('/')[1]?.split('.')[0]));
  return { fileKey, plain, version, objects, chunkNames, file: { fileId: FILE, fileKey } };
}

/** A route over a map of objects that counts what it handed over and can be made to misbehave. */
function route(name: string, objects: Map<string, Uint8Array>, behave: (object: string, served: number) => 'ok' | 'hang' | 'fail' | 'garbage' | 'absent' = () => 'ok') {
  const served: string[] = [];
  const asked: string[] = [];
  const signals: AbortSignal[] = [];
  const read: SyncFileRoute['read'] = async (object, options) => {
    asked.push(object);
    if (options?.signal) signals.push(options.signal);
    const how = behave(object, served.length);
    if (how === 'hang') return new Promise(() => {});
    if (how === 'fail') throw new TypeError('fetch failed');
    const bytes = how === 'absent' ? undefined : objects.get(object);
    if (!bytes) return null;
    served.push(object);
    return how === 'garbage' ? Uint8Array.from(bytes, (b) => b ^ 0xff) : bytes;
  };
  return { route: { name, read } satisfies SyncFileRoute, served, asked, signals };
}

/** A sink that fails the test when a chunk is written twice. */
function sink(size: number) {
  const out = new Uint8Array(size);
  const offsets: number[] = [];
  const write: SyncDownloadOptions['write'] = async (offset, bytes) => {
    assert.ok(!offsets.includes(offset), `offset ${offset} was written twice`);
    offsets.push(offset);
    out.set(bytes, offset);
  };
  return { out, offsets, write };
}

const FAST = { probeMs: 40, readMs: 200, retryMs: 10_000, waitMs: 300 };
const chunksIn = (served: string[]) => served.filter((n) => n !== 'head' && !n.endsWith('/index'));

test('everything comes through the first route while it answers', async () => {
  const f = await stored();
  const near = route('nearby', f.objects);
  const web = route('web', f.objects);
  const to = sink(f.plain.length);
  const routes: string[] = [];
  const info = await downloadFile([near.route, web.route], f.file, { ...FAST, write: to.write, onProgress: (p) => routes.push(p.route) });
  assert.deepEqual(to.out, f.plain);
  assert.deepEqual({ version: info.version, size: info.size, chunks: info.chunks }, { version: f.version, size: f.plain.length, chunks: 6 });
  assert.equal(web.asked.length, 0);
  assert.equal(chunksIn(near.served).length, 6);
  assert.deepEqual([...new Set(routes)], ['nearby']);
});

test('a first route that never answers is given up on after the probe time, and the web does the rest', async () => {
  const f = await stored();
  const near = route('nearby', f.objects, () => 'hang');
  const web = route('web', f.objects);
  const to = sink(f.plain.length);
  const started = Date.now();
  await downloadFile([near.route, web.route], f.file, { ...FAST, readMs: 60_000, write: to.write });
  assert.deepEqual(to.out, f.plain);
  assert.ok(Date.now() - started < 1000, 'one probe time, not one per object and not the time allowed for a whole object');
  assert.deepEqual(near.asked, ['head'], 'asked once, then left alone');
  assert.equal(chunksIn(web.served).length, 6);
});

test('a route that dies part way hands the rest to the next, and no chunk is written twice', async () => {
  const f = await stored();
  // Enough answers for the head, the index and a chunk or two, then gone.
  const near = route('nearby', f.objects, (_object, served) => (served < 5 ? 'ok' : 'fail'));
  const web = route('web', f.objects);
  const to = sink(f.plain.length);
  const from: string[] = [];
  await downloadFile([near.route, web.route], f.file, { ...FAST, write: to.write, onProgress: (p) => from.push(p.route) });
  assert.deepEqual(to.out, f.plain);
  assert.equal(to.offsets.length, 6);
  const nearby = from.filter((r) => r === 'nearby').length;
  assert.ok(nearby >= 1 && nearby < 6, `${nearby} chunks came from nearby`);
  assert.equal(from.filter((r) => r === 'web').length, 6 - nearby);
  assert.equal(chunksIn(web.served).length, 6 - nearby, 'the web was asked only for what was missing');
});

test('a route that hands over bytes that do not open is dropped for the next one', async () => {
  const f = await stored();
  for (const bad of ['head', `${f.version}/index`, f.chunkNames[2] as string]) {
    const near = route('nearby', f.objects, (object) => (object === bad ? 'garbage' : 'ok'));
    const web = route('web', f.objects);
    const to = sink(f.plain.length);
    await downloadFile([near.route, web.route], f.file, { ...FAST, write: to.write });
    assert.deepEqual(to.out, f.plain, bad);
    assert.ok(web.served.includes(bad), `${bad} came from the web`);
  }
});

test('with one route, bytes that do not open reject as unreadable and nothing wrong is written', async () => {
  const f = await stored();
  const bad = f.chunkNames[1] as string;
  const only = route('web', f.objects, (object) => (object === bad ? 'garbage' : 'ok'));
  const to = sink(f.plain.length);
  await assert.rejects(downloadFile([only.route], f.file, { ...FAST, waitMs: 0, write: to.write }), isCode('unreadable'));
  assert.ok(!to.offsets.includes(CHUNK), 'the bad chunk never reached the sink');
});

test('a resumed download fetches only the chunks it was not told are done', async () => {
  const f = await stored();
  const web = route('web', f.objects);
  const first = sink(f.plain.length);
  const done: number[] = [];
  const stop = new AbortController();
  await assert.rejects(
    downloadFile([web.route], f.file, {
      ...FAST,
      write: first.write,
      onChunk: (n) => {
        done.push(n);
        if (done.length === 3) stop.abort(new Error('walked away'));
      },
      signal: stop.signal,
    }),
    /walked away/,
  );
  assert.ok(done.length >= 3 && done.length < 6);

  const again = route('web', f.objects);
  const second = sink(f.plain.length);
  second.out.set(first.out);
  const progress: number[] = [];
  await downloadFile([again.route], f.file, { ...FAST, write: second.write, version: f.version, done, onProgress: (p) => progress.push(p.doneChunks) });
  assert.deepEqual(second.out, f.plain);
  assert.equal(chunksIn(again.served).length, 6 - done.length);
  assert.equal(second.offsets.length, 6 - done.length);
  assert.equal(progress.at(-1), 6);
  assert.ok(!again.asked.includes('head'), 'a named version needs no head');
});

test('`done` without the version it belongs to is refused before anything is fetched', async () => {
  const f = await stored();
  const web = route('web', f.objects);
  await assert.rejects(downloadFile([web.route], f.file, { write: async () => {}, done: [0] }), TypeError);
  await assert.rejects(downloadFile([], f.file, { write: async () => {} }), TypeError);
  await assert.rejects(downloadFile([web.route], { ...f.file, fileId: 'nope' }, { write: async () => {} }), isCode('invalid-name'));
  assert.equal(web.asked.length, 0);
});

test('chunks still being uploaded are waited for, and the download ends when they arrive', async () => {
  const f = await stored();
  const web = new Map(f.objects);
  const late = f.chunkNames.slice(3);
  for (const name of late) web.delete(name);
  web.delete(`${f.version}/index`);
  const r = route('web', web);
  const to = sink(f.plain.length);
  let waited = 0;
  setTimeout(() => web.set(`${f.version}/index`, f.objects.get(`${f.version}/index`) as Uint8Array), 30);
  setTimeout(() => {
    for (const name of late) web.set(name, f.objects.get(name) as Uint8Array);
  }, 60);
  await downloadFile([r.route], f.file, { ...FAST, waitMs: 5000, write: to.write, onWaiting: () => waited++ });
  assert.deepEqual(to.out, f.plain);
  assert.ok(waited > 0);
});

test('an object that never arrives rejects as unreadable once the wait is over', async () => {
  const f = await stored();
  const web = new Map(f.objects);
  web.delete(f.chunkNames[4] as string);
  const to = sink(f.plain.length);
  await assert.rejects(downloadFile([route('web', web).route], f.file, { ...FAST, waitMs: 50, write: to.write }), isCode('unreadable'));
  assert.equal(to.offsets.length, 5, 'what was there is kept for a resume');
  const noHead = new Map(f.objects);
  noHead.delete('head');
  await assert.rejects(downloadFile([route('web', noHead).route], f.file, { ...FAST, waitMs: 0, write: to.write }), isCode('unreadable'));
});

test('a share that is gone stops the download at once, whatever another route still has', async () => {
  const f = await stored();
  for (const code of ['not-shared', 'taken-down'] as const) {
    const near = route('nearby', f.objects, () => 'absent');
    const web: SyncFileRoute = {
      name: 'web',
      read: async () => {
        throw new SyncError(code, 'gone', 404);
      },
    };
    const started = Date.now();
    await assert.rejects(downloadFile([near.route, web], f.file, { ...FAST, waitMs: 60_000, write: async () => {} }), isCode(code));
    assert.ok(Date.now() - started < 1000, 'no waiting');
  }
});

test('when no route can be reached, the failure of the last route is what rejects', async () => {
  const f = await stored();
  const near = route('nearby', f.objects, () => 'fail');
  const web = route('web', f.objects, () => 'fail');
  await assert.rejects(downloadFile([near.route, web.route], f.file, { ...FAST, waitMs: 0, write: async () => {} }), /fetch failed/);
});

test('a route that failed is tried again after its pause', async () => {
  const f = await stored();
  let broken = true;
  const near = route('nearby', f.objects, () => (broken ? 'fail' : 'ok'));
  const web = new Map(f.objects);
  const lateChunk = f.chunkNames[5] as string;
  web.delete(lateChunk);
  const slow = route('web', web);
  const to = sink(f.plain.length);
  const from: string[] = [];
  setTimeout(() => {
    broken = false;
  }, 20);
  await downloadFile([near.route, slow.route], f.file, { ...FAST, retryMs: 30, waitMs: 5000, write: to.write, onProgress: (p) => from.push(p.route) });
  assert.deepEqual(to.out, f.plain);
  assert.ok(near.served.includes(lateChunk), 'the chunk only the first route had came from it once it was back');
});

test('an empty file downloads as nothing', async () => {
  const f = await stored(0, 0);
  const to = sink(0);
  const info = await downloadFile([route('web', f.objects).route], f.file, { ...FAST, write: to.write });
  assert.deepEqual([info.size, info.chunks, to.offsets.length], [0, 0, 0]);
});

test('an abort while waiting rejects with the reason the signal carries', async () => {
  const f = await stored();
  const web = new Map(f.objects);
  web.delete(`${f.version}/index`);
  const stop = new AbortController();
  setTimeout(() => stop.abort(new Error('closed the page')), 30);
  await assert.rejects(downloadFile([route('web', web).route], f.file, { ...FAST, waitMs: 60_000, write: async () => {}, signal: stop.signal }), /closed the page/);
});

test('a route that answers its probe and then hangs on a chunk is given up on after the time allowed for one object', async () => {
  const f = await stored();
  const near = route('nearby', f.objects, (object) => (object === 'head' || object.endsWith('/index') ? 'ok' : 'hang'));
  const web = route('web', f.objects);
  const to = sink(f.plain.length);
  const started = Date.now();
  await downloadFile([near.route, web.route], f.file, { ...FAST, probeMs: 60_000, readMs: 80, write: to.write });
  assert.deepEqual(to.out, f.plain);
  assert.ok(Date.now() - started < 2000);
  assert.equal(chunksIn(web.served).length, 6);
  assert.ok(near.signals.length > 0 && near.signals.every((signal) => signal.aborted), 'every read the route was given up on was told so');
});

test('an abort ends a read that never answers, on the last route too', async () => {
  const f = await stored();
  for (const hangOn of ['head', f.chunkNames[4] as string]) {
    const web = route('web', f.objects, (object) => (object === hangOn ? 'hang' : 'ok'));
    const stop = new AbortController();
    setTimeout(() => stop.abort(new Error('closed the page')), 50);
    const started = Date.now();
    await assert.rejects(downloadFile([web.route], f.file, { ...FAST, waitMs: 60_000, write: async () => {}, signal: stop.signal }), /closed the page/);
    assert.ok(Date.now() - started < 1000, hangOn);
  }
});

test('a failure in one place stops the rest at once instead of waiting out a missing chunk', async () => {
  const f = await stored();
  const web = new Map(f.objects);
  web.delete(f.chunkNames[2] as string);
  const started = Date.now();
  let writes = 0;
  await assert.rejects(
    downloadFile([route('web', web).route], f.file, {
      ...FAST,
      waitMs: 60_000,
      write: async () => {
        if (++writes === 2) throw new Error('disk full');
      },
    }),
    /disk full/,
  );
  assert.ok(Date.now() - started < 1000);

  const gone: SyncFileRoute = {
    name: 'web',
    read: async (object) => {
      if (object === f.chunkNames[1]) throw new SyncError('not-shared', 'revoked', 404);
      return object === f.chunkNames[3] ? null : (f.objects.get(object) ?? null);
    },
  };
  const again = Date.now();
  await assert.rejects(downloadFile([gone], f.file, { ...FAST, waitMs: 60_000, write: async () => {} }), isCode('not-shared'));
  assert.ok(Date.now() - again < 1000);
});

test('nothing is written once the download was aborted', async () => {
  const f = await stored();
  const stop = new AbortController();
  const web: SyncFileRoute = {
    name: 'web',
    read: async (object) => {
      // The abort lands while this chunk is on its way, so it arrives good and must still not be written.
      if (object === f.chunkNames[0]) stop.abort(new Error('walked away'));
      return f.objects.get(object) ?? null;
    },
  };
  // The route ignores its signal and answers, as a reader with no way to stop would.
  const deaf: SyncFileRoute = { name: 'web', read: (object) => web.read(object) };
  let writes = 0;
  await assert.rejects(downloadFile([deaf], f.file, { ...FAST, write: async () => void writes++, signal: stop.signal }), /walked away/);
  assert.equal(writes, 0);
});

test('before giving up, a route that failed earlier is asked once more for an object the others lack', async () => {
  const f = await stored();
  const lacking = new Map(f.objects);
  const only = f.chunkNames[3] as string;
  lacking.delete(only);
  const near = route('nearby', lacking);
  let failed = false;
  const web = route('web', f.objects, (object) => {
    if (object === f.chunkNames[0] && !failed) {
      failed = true;
      return 'fail';
    }
    return 'ok';
  });
  const to = sink(f.plain.length);
  await downloadFile([near.route, web.route], f.file, { ...FAST, retryMs: 60_000, waitMs: 100, write: to.write });
  assert.deepEqual(to.out, f.plain);
  assert.ok(web.served.includes(only));
});

test('with every route failed, they are all asked again on the next round rather than after their pause', async () => {
  const f = await stored();
  let broken = true;
  const near = route('nearby', f.objects, () => (broken ? 'fail' : 'ok'));
  const web = route('web', f.objects, () => (broken ? 'fail' : 'ok'));
  setTimeout(() => {
    broken = false;
  }, 50);
  const to = sink(f.plain.length);
  const started = Date.now();
  await downloadFile([near.route, web.route], f.file, { ...FAST, retryMs: 600_000, waitMs: 60_000, write: to.write });
  assert.deepEqual(to.out, f.plain);
  assert.ok(Date.now() - started < 4000);
});

test('bytes that pass on no route reject at once, without waiting for better ones', async () => {
  const f = await stored();
  const other = await stored();
  const wrongKey = new Map(f.objects).set('head', other.objects.get('head') as Uint8Array);
  const started = Date.now();
  await assert.rejects(downloadFile([route('nearby', wrongKey).route, route('web', wrongKey).route], f.file, { ...FAST, waitMs: 60_000, write: async () => {} }), isCode('unreadable'));
  assert.ok(Date.now() - started < 1000);
});

test('the wait for a missing object ends when it was said to', async () => {
  const f = await stored();
  const web = new Map(f.objects);
  web.delete(`${f.version}/index`);
  const started = Date.now();
  await assert.rejects(downloadFile([route('web', web).route], f.file, { ...FAST, waitMs: 100, write: async () => {} }), isCode('unreadable'));
  const took = Date.now() - started;
  assert.ok(took >= 100 && took < 800, `${took} ms`);
});

test('a route that hands over an older head than the caller has seen is passed over', async () => {
  const f = await stored();
  const old = new Map(f.objects).set('head', await sealHead({ fileId: FILE, fileKey: f.fileKey, version: 'f'.repeat(32), counter: 1 }));
  const current = new Map(f.objects).set('head', await sealHead({ fileId: FILE, fileKey: f.fileKey, version: f.version, counter: 2 }));
  const heads: number[] = [];
  const to = sink(f.plain.length);
  const info = await downloadFile([route('nearby', old).route, route('web', current).route], f.file, { ...FAST, minCounter: 2, write: to.write, onHead: (head) => heads.push(head.counter) });
  assert.equal(info.version, f.version);
  assert.deepEqual(heads, [2]);
  assert.deepEqual(to.out, f.plain);
  await assert.rejects(downloadFile([route('web', old).route], f.file, { ...FAST, minCounter: 2, write: async () => {} }), isCode('unreadable'));
});

test('waiting is told once for each object, however long it lasts', async () => {
  const f = await stored();
  const web = new Map(f.objects);
  const late = f.chunkNames[5] as string;
  web.delete(late);
  let waited = 0;
  setTimeout(() => web.set(late, f.objects.get(late) as Uint8Array), 2500);
  await downloadFile([route('web', web).route], f.file, { ...FAST, waitMs: 60_000, write: async () => {}, onWaiting: () => waited++ });
  assert.equal(waited, 1);
});
