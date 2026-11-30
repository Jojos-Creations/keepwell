/** What a store may send back: bounded bodies, bounded listings, and next-page links that stay on the store's origin. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, dropbox, onedrive, tiamat } from '../src/index.js';
import { atOrigin, capped, caller } from '../src/http.js';
import { readWhole } from '../src/homeParts.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const isHttp = (e: unknown) => e instanceof SyncError && e.code === 'http';

/** An answer that goes on far past any limit under test: `chunk` bytes at a time, counting what the reader took. */
function endless(chunk: number, headers: Record<string, string> = {}) {
  const taken = { bytes: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      // Ends at 32 MiB so that a reader with no limit finishes, and fails the assertions, instead of hanging the run.
      if (taken.bytes >= 32 * 1024 * 1024) return controller.close();
      taken.bytes += chunk;
      controller.enqueue(new Uint8Array(chunk).fill(32));
    },
    cancel() {
      taken.cancelled = true;
    },
  }, { highWaterMark: 0 });
  return { taken, response: new Response(body, { status: 200, headers }) };
}

test('an answer with no end is refused after the limit and the rest is not read', async () => {
  const { taken, response } = endless(1024);
  const call = caller((async () => response) as typeof fetch, { retries: 0, maxBodyBytes: 10 * 1024 });
  const res = await call('https://store.test/o/x', {});
  await assert.rejects(res.arrayBuffer(), isHttp);
  assert.ok(taken.bytes <= 10 * 1024 + 1024, `read ${taken.bytes} bytes`);
  assert.ok(taken.bytes > 10 * 1024, 'the control: the limit was reached by reading, not assumed');
  assert.equal(taken.cancelled, true);
});

test('a declared length over the limit is refused before any of the body is read', async () => {
  const { taken, response } = endless(1024, { 'content-length': String(1 << 30) });
  const call = caller((async () => response) as typeof fetch, { retries: 0, maxBodyBytes: 10 * 1024 });
  const res = await call('https://store.test/o/x', {});
  await assert.rejects(res.arrayBuffer(), isHttp);
  assert.equal(taken.bytes, 0);
});

test('JSON and text have their own, lower limit', async () => {
  const mk = () => caller((async () => new Response('x'.repeat(5000))) as typeof fetch, { retries: 0, maxBodyBytes: 1 << 20, maxJsonBytes: 1000 });
  await assert.rejects(async () => (await mk()('https://store.test/a', {})).json(), isHttp);
  await assert.rejects(async () => (await mk()('https://store.test/a', {})).text(), isHttp);
  assert.equal((await (await mk()('https://store.test/a', {})).arrayBuffer()).byteLength, 5000);
});

test('an answer within the limits reads as it did, and one with no body passes through', async () => {
  const call = caller((async (url: string) => (url.endsWith('/none') ? new Response(null, { status: 204 }) : Response.json({ a: [1, 2] }, { headers: { etag: '"r"' } }))) as typeof fetch, { retries: 0, maxJsonBytes: 100 });
  const res = await call('https://store.test/o', {});
  assert.deepEqual(await res.json(), { a: [1, 2] });
  assert.equal(res.headers.get('etag'), '"r"');
  assert.equal((await call('https://store.test/none', {})).status, 204);
});

test('an error answer that never ends does not hold the caller', async () => {
  const { response } = endless(1024);
  const failing = new Response(response.body, { status: 500 });
  const call = caller((async () => failing) as typeof fetch, { retries: 0, maxBodyBytes: 4096 });
  await assert.rejects(call('https://store.test/o', {}), isHttp);
});

test('capped refuses a second read of a slow stream the same way', async () => {
  const { response } = endless(100);
  await assert.rejects(capped(response, 'x', { maxBodyBytes: 250 }).text(), isHttp);
});

test('a Tiamat listing that never stops is refused after the page limit', async () => {
  let pages = 0;
  const fetchFn = (async () => {
    pages++;
    return Response.json({ objects: [], cursor: `c${pages}` });
  }) as typeof fetch;
  const p = tiamat({ clientId: 'c', fetch: fetchFn, maxListPages: 5 });
  await assert.rejects(p.list('t'), isHttp);
  assert.equal(pages, 6);
});

test('a Tiamat listing past the entry limit is refused, and one within it lists', async () => {
  const page = (n: number, cursor?: string) => Response.json({ objects: Array.from({ length: n }, (_, i) => ({ name: `n${i}`, rev: 'r', modifiedAt: 1 })), ...(cursor ? { cursor } : {}) });
  let served = 0;
  const fetchFn = (async () => (served++ === 0 ? page(3, 'next') : page(3))) as typeof fetch;
  assert.equal((await tiamat({ clientId: 'c', fetch: fetchFn, maxListEntries: 6 }).list('t')).length, 6);
  served = 0;
  await assert.rejects(tiamat({ clientId: 'c', fetch: fetchFn, maxListEntries: 5 }).list('t'), isHttp);
});

test('a Tiamat read larger than the limit is refused', async () => {
  const { taken, response } = endless(1024);
  const fetchFn = (async () => new Response(response.body, { status: 200, headers: { etag: '"r"' } })) as typeof fetch;
  await assert.rejects(tiamat({ clientId: 'c', fetch: fetchFn, maxBodyBytes: 8192 }).read('t', 'a'), isHttp);
  assert.ok(taken.bytes <= 8192 + 1024);
});

/** A Graph that lists one page per call, each naming the next at `link(n)`, and records where each request went. */
function pagedGraph(link: (n: number) => string | undefined, perPage = 1) {
  const seen: { url: string; authorization: string | null }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    seen.push({ url, authorization: new Headers(init?.headers).get('authorization') });
    const n = seen.length;
    const next = link(n);
    return Response.json({ value: Array.from({ length: perPage }, (_, i) => ({ id: `i${n}-${i}`, name: `f${n}-${i}`, eTag: `"${n}"`, file: {} })), ...(next ? { '@odata.nextLink': next } : {}) });
  }) as typeof fetch;
  return { seen, fetchFn };
}

test('OneDrive follows a next page link on Graph, with the token', async () => {
  const { seen, fetchFn } = pagedGraph((n) => (n < 3 ? `${GRAPH}/me/drive/special/approot/children?$skiptoken=${n}` : undefined));
  const list = await onedrive({ clientId: 'c', fetch: fetchFn }).list('secret');
  assert.equal(list.length, 3);
  assert.equal(seen.length, 3);
  assert.ok(seen.every((s) => s.authorization === 'Bearer secret'));
});

test('OneDrive does not follow a next page link to another origin, and sends it no token', async () => {
  for (const foreign of ['https://evil.example/v1.0/next', 'http://graph.microsoft.com/v1.0/next', 'https://graph.microsoft.com.evil.example/v1.0/next', 'https://user@evil.example/next', '//evil.example/next', 'not a url']) {
    const { seen, fetchFn } = pagedGraph((n) => (n === 1 ? foreign : undefined));
    await assert.rejects(onedrive({ clientId: 'c', fetch: fetchFn }).list('secret'), isHttp, foreign);
    assert.equal(seen.length, 1, foreign);
    assert.ok(seen.every((s) => new URL(s.url).origin === 'https://graph.microsoft.com'), foreign);
  }
});

test('OneDrive refuses a listing that never ends', async () => {
  const { seen, fetchFn } = pagedGraph((n) => `${GRAPH}/me/drive/special/approot/children?$skiptoken=${n}`);
  await assert.rejects(onedrive({ clientId: 'c', fetch: fetchFn, maxListPages: 4 }).list('t'), isHttp);
  assert.equal(seen.length, 5);
});

test('OneDrive refuses folders that nest without end', async () => {
  let calls = 0;
  const fetchFn = (async () => {
    calls++;
    return Response.json({ value: [{ id: 'again', name: 'd', folder: {}, parentReference: { driveId: 'me' } }] });
  }) as typeof fetch;
  await assert.rejects(onedrive({ clientId: 'c', fetch: fetchFn }).list('t'), isHttp);
  assert.ok(calls <= 40, `${calls} requests`);
});

test('a Dropbox listing that never stops is refused, and its server cannot ask for an endless backoff', async () => {
  let calls = 0;
  const fetchFn = (async () => {
    calls++;
    return Response.json({ entries: [], has_more: true, cursor: 'c' });
  }) as typeof fetch;
  await assert.rejects(dropbox({ clientId: 'c', fetch: fetchFn, maxListPages: 3 }).list('t'), isHttp);
  assert.equal(calls, 4);

  const poll = (answer: unknown) => dropbox({ clientId: 'c', fetch: (async () => Response.json(answer)) as typeof fetch }).waitForChange?.('cur');
  assert.equal((await poll({ changes: false, backoff: 1e9 }))?.backoffMs, 300_000);
  assert.equal((await poll({ changes: false, backoff: 'long' }))?.backoffMs, 0);
  assert.equal((await poll({ changes: true, backoff: 5 }))?.backoffMs, 5000);
});

test('a home computer that states a size over the limit is refused before the memory is set aside', async () => {
  const call = async () => ({ rev: 'r', modifiedAt: 1, body: '', size: 2 ** 40 });
  await assert.rejects(readWhole(call, 'f'), isHttp);
  await assert.rejects(readWhole(async () => ({ rev: 'r', modifiedAt: 1, body: '', size: 2000 }), 'f', 1000), isHttp);
});

test('atOrigin takes only an https address at the origin', () => {
  assert.equal(atOrigin(`${GRAPH}/a?b=1`, GRAPH), `${GRAPH}/a?b=1`);
  for (const bad of [undefined, 5, '', 'https://graph.microsoft.com:444/a', 'https://graph.microsoft.com@evil.example/a']) assert.throws(() => atOrigin(bad, GRAPH), isHttp);
});
