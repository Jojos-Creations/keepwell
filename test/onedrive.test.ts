/** The OneDrive provider against a fake Microsoft Graph that keeps eTags, conflict behavior, upload sessions and $batch. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, onedrive } from '../src/index.js';
import type { SyncKv, SyncProvider } from '../src/index.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';
const LIB = 'b!lib';

interface FakeFile { path: string; id: string; bytes: Uint8Array; eTag: string; modified: string }
interface Seen { method: string; url: string; headers: Headers; inBatch: boolean }

/** A fake Graph over one personal drive's approot and one SharePoint library, case-insensitive as OneDrive is. */
function fakeGraph(opts: { refusePercent?: boolean; libraryWebUrl?: string; pageSize?: number; throttleBatchOnce?: boolean } = {}) {
  const files = new Map<string, FakeFile>();
  const seen: Seen[] = [];
  const sessions = new Map<string, { key: string; path: string; ifRev: string | null; fail: boolean; modified: string; parts: Uint8Array[] }>();
  let n = 0;
  let throttled = false;
  const eTag = () => `"{${++n}},1"`;
  const item = (f: FakeFile) => ({
    id: f.id,
    name: f.path.split('/').pop(),
    eTag: f.eTag,
    file: {},
    fileSystemInfo: { lastModifiedDateTime: f.modified },
    parentReference: { driveId: f.path.startsWith(`${LIB}/`) ? LIB : 'me' },
  });
  const key = (path: string) => path.toLowerCase();
  const err = (status: number, code: string) => Response.json({ error: { code } }, { status });
  const save = (path: string, bytes: Uint8Array, modified: string): FakeFile => {
    const old = files.get(key(path));
    const f = { path: old?.path ?? path, id: old?.id ?? `i${++n}`, bytes, eTag: eTag(), modified };
    files.set(key(path), f);
    return f;
  };
  // `<root>:/<path>:<rest>` or `<root><rest>`, with the root's own drive prefix.
  const parse = (url: URL): { path: string; rest: string } | null => {
    const raw = url.pathname.replace(/^\/v1\.0/, '');
    const m = /^(\/me\/drive\/special\/approot|\/drives\/b!lib\/root)(?::(\/[^:]*):)?(\/.*)?$/.exec(raw);
    if (!m) return null;
    const root = m[1] === '/me/drive/special/approot' ? 'me' : LIB;
    const segments = (m[2] ?? '').split('/').filter(Boolean).map(decodeURIComponent);
    return { path: [root, ...segments].join('/'), rest: m[3] ?? '' };
  };
  const children = (dir: string, url: URL) => {
    const prefix = `${key(dir)}/`;
    const out = new Map<string, object>();
    for (const [k, f] of files) {
      if (!k.startsWith(prefix)) continue;
      const tail = f.path.slice(prefix.length).split('/');
      const name = tail[0] as string;
      if (tail.length === 1) out.set(name, item(f));
      else out.set(name, { id: `F:${f.path.slice(0, prefix.length + name.length)}`, name, folder: {}, parentReference: { driveId: dir.startsWith(LIB) ? LIB : 'me' } });
    }
    const isRoot = dir === 'me' || dir === LIB;
    if (out.size === 0 && !isRoot) return err(404, 'itemNotFound');
    const all = [...out.values()];
    const size = opts.pageSize ?? 1000;
    const skip = Number(url.searchParams.get('skip') ?? 0);
    const page = all.slice(skip, skip + size);
    const nextUrl = new URL(url);
    nextUrl.searchParams.set('skip', String(skip + size));
    return Response.json({ value: page, ...(skip + size < all.length ? { '@odata.nextLink': String(nextUrl) } : {}) });
  };

  const handle = async (method: string, href: string, headers: Headers, body: Uint8Array | string | undefined, inBatch: boolean): Promise<Response> => {
    seen.push({ method, url: href, headers, inBatch });
    const url = new URL(href);
    if (url.host === 'upload.test') {
      const s = sessions.get(url.pathname);
      if (!s) return err(404, 'itemNotFound');
      s.parts.push(body as Uint8Array);
      const [, end, total] = /bytes \d+-(\d+)\/(\d+)/.exec(headers.get('content-range') ?? '') ?? [];
      if (Number(end) + 1 < Number(total)) return Response.json({ nextExpectedRanges: [`${Number(end) + 1}-`] }, { status: 202 });
      if (s.fail && files.has(s.key)) return err(409, 'nameAlreadyExists');
      const all = new Uint8Array(s.parts.reduce((a, p) => a + p.length, 0));
      let at = 0;
      for (const p of s.parts) {
        all.set(p, at);
        at += p.length;
      }
      return Response.json(item(save(s.path, all, s.modified)), { status: 201 });
    }
    if (url.pathname === '/v1.0/$batch') {
      const { requests } = JSON.parse(body as string) as { requests: { id: string; method: string; url: string; headers: Record<string, string>; body: unknown }[] };
      if (requests.length > 20) return err(400, 'tooManyRequests');
      const responses = [];
      for (const r of requests) {
        if (opts.throttleBatchOnce && !throttled && r.method === 'PUT') {
          throttled = true;
          responses.push({ id: r.id, status: 429, body: { error: { code: 'tooManyRequests' } } });
          continue;
        }
        const h = new Headers(r.headers);
        const b = typeof r.body === 'string' ? Uint8Array.from(Buffer.from(r.body, 'base64')) : JSON.stringify(r.body);
        const res = await handle(r.method, `${GRAPH}${r.url}`, h, b, true);
        responses.push({ id: r.id, status: res.status, body: await res.json().catch(() => undefined) });
      }
      return Response.json({ responses });
    }
    if (url.pathname === '/v1.0/me/drive') return Response.json({ webUrl: 'https://onedrive.live.com/?cid=abc' });
    if (url.pathname === `/v1.0/drives/${LIB}`) return Response.json({ webUrl: opts.libraryWebUrl ?? 'https://contoso.sharepoint.com/sites/Store%20Ops/Shared%20Documents' });
    const byId = /^\/v1\.0\/drives\/[^/]+\/items\/([^/]+)\/children$/.exec(url.pathname);
    if (byId) return children(decodeURIComponent(byId[1] as string).replace(/^F:/, ''), url);
    const at = parse(url);
    if (!at) return err(400, 'badRoute');
    const f = files.get(key(at.path));
    const ifMatch = headers.get('if-match');
    if (method === 'GET' && at.rest === '' && (at.path === 'me' || at.path === LIB)) {
      return Response.json({ id: 'root', name: 'Keepwell Test', parentReference: { path: '/drive/root:/Apps' } });
    }
    if (method === 'GET' && at.rest === '/children') return children(at.path, url);
    if (method === 'GET' && at.rest === '') return f ? Response.json(item(f)) : err(404, 'itemNotFound');
    if (method === 'GET' && at.rest === '/content') return f ? new Response(f.bytes.slice()) : err(404, 'itemNotFound');
    if (method === 'DELETE') {
      if (!f) return err(404, 'itemNotFound');
      files.delete(key(at.path));
      return new Response(null, { status: 204 });
    }
    if (opts.refusePercent && (method === 'PUT' || method === 'POST') && at.path.includes('%')) return err(400, 'invalidRequest');
    const behavior = url.searchParams.get('@microsoft.graph.conflictBehavior');
    if (method === 'PUT' && at.rest === '/content') {
      if (ifMatch && !f) return err(404, 'itemNotFound');
      if (ifMatch && f && f.eTag !== ifMatch) return err(412, 'preconditionFailed');
      if (behavior === 'fail' && f) return err(409, 'nameAlreadyExists');
      return Response.json(item(save(at.path, body as Uint8Array, new Date(1).toISOString())), { status: f ? 200 : 201 });
    }
    if (method === 'POST' && at.rest === '/createUploadSession') {
      const { item: props } = JSON.parse(body as string) as { item: { '@microsoft.graph.conflictBehavior': string; fileSystemInfo: { lastModifiedDateTime: string } } };
      if (ifMatch && !f) return err(404, 'itemNotFound');
      if (ifMatch && f && f.eTag !== ifMatch) return err(412, 'preconditionFailed');
      const fail = props['@microsoft.graph.conflictBehavior'] === 'fail';
      if (fail && f) return err(409, 'nameAlreadyExists');
      const id = `/s${++n}`;
      sessions.set(id, { key: key(at.path), path: at.path, ifRev: ifMatch, fail, modified: props.fileSystemInfo.lastModifiedDateTime, parts: [] });
      return Response.json({ uploadUrl: `https://upload.test${id}` });
    }
    if (method === 'PATCH' && at.rest === '') {
      if (!f) return err(404, 'itemNotFound');
      if (ifMatch && ifMatch !== '*' && f.eTag !== ifMatch) return err(412, 'preconditionFailed');
      const { fileSystemInfo } = JSON.parse(body as string) as { fileSystemInfo: { lastModifiedDateTime: string } };
      f.modified = fileSystemInfo.lastModifiedDateTime;
      f.eTag = eTag();
      return Response.json(item(f));
    }
    return err(400, 'badRoute');
  };
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const body = init.body instanceof Uint8Array ? init.body.slice() : typeof init.body === 'string' ? init.body : undefined;
    return handle(init.method ?? 'GET', String(input), new Headers(init.headers), body, false);
  }) as typeof fetch;
  return { files, seen, fetchFn };
}

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;

async function device(provider: SyncProvider, clock = { t: 1_000_000 }, kv = memoryKv()) {
  const sync = createSync({ provider, kv, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}
const bytes = (s: string) => new TextEncoder().encode(s);
const str = (b: Uint8Array | null | undefined) => (b ? new TextDecoder().decode(b) : null);
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;

test('OneDrive signs in for its app folder or, with a library, for one selected SharePoint site', () => {
  const own = onedrive({ clientId: 'c' });
  assert.equal(own.oauth.authorizeUrl, 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
  assert.equal(own.oauth.scope, 'https://graph.microsoft.com/Files.ReadWrite.AppFolder offline_access');
  assert.equal(own.id, 'onedrive');
  const shared = onedrive({ clientId: 'c', library: { driveId: LIB, path: 'keepwell' } });
  assert.equal(shared.oauth.tokenUrl, 'https://login.microsoftonline.com/organizations/oauth2/v2.0/token');
  assert.equal(shared.oauth.scope, 'https://graph.microsoft.com/Sites.Selected offline_access');
  assert.equal(shared.id, `sharepoint:${LIB}`);
  assert.equal(onedrive({ clientId: 'c', tenant: 'contoso.com' }).oauth.authorizeUrl, 'https://login.microsoftonline.com/contoso.com/oauth2/v2.0/authorize');
  assert.throws(() => onedrive({ clientId: 'c', folder: 'forms' }), isCode('invalid-name'));
});

test('documents sync between two devices through OneDrive, stamped with their own edit time', async () => {
  const graph = fakeGraph();
  const p = () => onedrive({ clientId: 'c', fetch: graph.fetchFn });
  const a = await device(p());
  await a.push({ name: 'workspaces.json', text: '{"a":1}', updatedAt: 900_000 });
  const stored = graph.files.get('me/workspaces%2ejson');
  assert.equal(stored?.path, 'me/workspaces%2Ejson', 'the encoded name, with its % sent as %25 on the wire');
  assert.equal(stored?.modified, new Date(900_000).toISOString());
  const b = await device(p());
  assert.deepEqual((await b.pull()).map((d) => [d.name, d.text, d.updatedAt]), [['workspaces.json', '{"a":1}', 900_000]]);
  assert.equal(graph.files.has('me/keepwell-check-%25.tmp'), false, 'the % probe is cleaned up');
});

test('a write over a changed eTag, or a create over a taken name, is a conflict', async () => {
  const graph = fakeGraph();
  const p = onedrive({ clientId: 'c', fetch: graph.fetchFn });
  const rev = await p.write('t', 'doc', bytes('one'), null, 1_000);
  await assert.rejects(p.write('t', 'doc', bytes('two'), null, 2_000), isCode('conflict'));
  const next = await p.write('t', 'doc', bytes('two'), rev, 2_000);
  await assert.rejects(p.write('t', 'doc', bytes('three'), rev, 3_000), isCode('conflict'));
  await assert.rejects(p.write('t', 'gone', bytes('x'), next, 3_000), isCode('conflict'), 'a revision of a file that is not there');
  const start = graph.seen.find((s) => s.url.endsWith('/createUploadSession') && s.headers.get('if-match') === rev);
  assert.ok(start, 'the revision went as If-Match');
  assert.equal((await p.read('t', 'doc'))?.rev, next);
  assert.equal(str((await p.read('t', 'doc'))?.bytes), 'two');
  assert.equal(await p.read('t', 'missing'), null);
});

test('an empty file is written by simple upload and then stamped, and still honors its revision', async () => {
  const graph = fakeGraph();
  const p = onedrive({ clientId: 'c', fetch: graph.fetchFn });
  const rev = await p.write('t', 'empty', new Uint8Array(), null, 5_000);
  const f = await p.read('t', 'empty');
  assert.equal(f?.rev, rev);
  assert.equal(f?.modifiedAt, 5_000);
  assert.equal(f?.bytes.length, 0);
  await assert.rejects(p.write('t', 'empty', new Uint8Array(), '"stale"', 6_000), isCode('conflict'));
});

test('a large file goes up in fragments of a multiple of 320 KiB, with no bearer token on the upload URL', async () => {
  const graph = fakeGraph();
  const p = onedrive({ clientId: 'c', fetch: graph.fetchFn });
  const big = new Uint8Array(11 * 1024 * 1024).map((_, i) => i % 251);
  await p.write('t', 'big', big, null, 1);
  const puts = graph.seen.filter((s) => s.url.startsWith('https://upload.test'));
  assert.equal(puts.length, 2);
  assert.equal(puts[0]?.headers.get('content-range'), `bytes 0-${10 * 1024 * 1024 - 1}/${big.length}`);
  assert.ok(puts.every((s) => !s.headers.has('authorization')));
  assert.deepEqual(graph.files.get('me/big')?.bytes, big);
});

test('stream chunks go up in batches of at most 20, each create-only and stamped, and appending them again is quiet', async () => {
  const graph = fakeGraph({ pageSize: 7 });
  const a = await device(onedrive({ clientId: 'c', fetch: graph.fetchFn }), { t: 3_000_000 });
  const contents = Array.from({ length: 45 }, (_, i) => bytes(`change ${i}`));
  const written = await a.appendChunks('history', contents);
  assert.equal(written.length, 45);
  const batches = graph.seen.filter((s) => s.url.endsWith('/$batch'));
  assert.ok(batches.length >= 3, `${batches.length} batches`);
  const batchedPuts = graph.seen.filter((s) => s.inBatch && s.method === 'PUT');
  assert.equal(batchedPuts.length, 44, 'all but the first, which makes the folder alone');
  assert.ok(batchedPuts.every((s) => s.url.includes('conflictBehavior=fail')));
  const chunks = await a.listChunks('history');
  assert.equal(chunks.length, 45, 'every page of a folder is listed');
  assert.ok(chunks.every((c) => c.modifiedAt === 3_000_000), 'each chunk carries its writer’s time');
  assert.deepEqual((await a.readChunks(chunks)).map(str).sort(), contents.map(str).sort());
  await a.appendChunks('history', contents.slice(0, 3));
  assert.equal((await a.listChunks('history')).length, 45);
});

test('a chunk throttled inside a batch is written again on its own', async () => {
  const graph = fakeGraph({ throttleBatchOnce: true });
  const a = await device(onedrive({ clientId: 'c', fetch: graph.fetchFn }));
  await a.appendChunks('s', [bytes('1'), bytes('2'), bytes('3')]);
  assert.equal((await a.listChunks('s')).length, 3);
});

test('a tenant that refuses % in names stops the first write with the admin setting to change, and writes nothing', async () => {
  const graph = fakeGraph({ refusePercent: true });
  const a = await device(onedrive({ clientId: 'c', fetch: graph.fetchFn, library: { driveId: LIB } }));
  await assert.rejects(a.push({ name: 'doc', text: 'x' }), (e: unknown) => isCode('invalid-name')(e) && /SpecialCharactersStateInFileFolderNames/.test((e as Error).message));
  assert.equal(graph.files.size, 0);
});

test('an account folder whose path leaves no room for keepwell’s files is refused before any write', async () => {
  const graph = fakeGraph();
  const deep = { driveId: LIB, path: `${'stores/'.repeat(10)}keepwell` };
  const p = onedrive({ clientId: 'c', fetch: graph.fetchFn, library: deep });
  await assert.rejects(p.write('t', 'doc', bytes('x'), null, 1), (e: unknown) => isCode('invalid-name')(e) && /400-character/.test((e as Error).message));
  assert.equal(graph.files.size, 0);
  const fits = onedrive({ clientId: 'c', fetch: graph.fetchFn, library: { driveId: LIB, path: 'keepwell' } });
  await fits.write('t', 'doc', bytes('x'), null, 1);
  assert.ok(graph.files.has(`${LIB}/keepwell/doc`));
});

test('an app folder keeps its files under it, the account files at the account folder, and its own device state', async () => {
  const graph = fakeGraph();
  const p = onedrive({ clientId: 'c', fetch: graph.fetchFn, folder: 'player' });
  assert.equal(p.account?.folder, undefined);
  const kv = memoryKv();
  const a = await device(p, { t: 1_000_000 }, kv);
  await a.push({ name: 'doc', text: 'x' });
  assert.ok(graph.files.has('me/player/doc'));
  assert.ok([...kv.map.keys()].every((k) => k.startsWith('sync:onedrive:player:')), [...kv.map.keys()].join());
  await p.account?.write('t', 'keys/x.json', bytes('{}'), null, 1);
  assert.ok(graph.files.has('me/keys/x.json'));
  assert.deepEqual((await p.list('t')).map((e) => e.name), ['doc']);
});

test('a listing of a folder not made yet is empty, and a removed file goes quietly', async () => {
  const graph = fakeGraph();
  const p = onedrive({ clientId: 'c', fetch: graph.fetchFn, library: { driveId: LIB, path: 'not-yet' } });
  assert.deepEqual(await p.list('t'), []);
  await p.remove('t', 'nothing');
  await p.write('t', 'a', bytes('1'), null, 1);
  await p.remove('t', 'a');
  assert.deepEqual(await p.list('t'), []);
});
