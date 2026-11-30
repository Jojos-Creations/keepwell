/** The Dropbox and Google Drive providers against recorded request shapes: no network, a fake fetch per test. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SyncError, dropbox, googleDrive } from '../src/index.js';

interface Seen { url: string; init: RequestInit }
const fake = (answer: (url: string, init: RequestInit) => Response) => {
  const seen: Seen[] = [];
  const fetchFn = (async (url: string | URL | Request, init: RequestInit = {}) => {
    seen.push({ url: String(url), init });
    return answer(String(url), init);
  }) as typeof fetch;
  return { seen, fetchFn };
};
const header = (s: Seen | undefined, name: string): string => new Headers(s?.init.headers).get(name) ?? '';
const isConflict = (e: unknown) => e instanceof SyncError && e.code === 'conflict';

test('Dropbox asks for a refresh token at sign-in', () => {
  assert.equal(dropbox({ clientId: 'k' }).oauth.authorizeParams?.token_access_type, 'offline');
});

test('Dropbox lists every page of the app folder, files only', async () => {
  const { fetchFn, seen } = fake((url) =>
    url.endsWith('/continue')
      ? Response.json({ entries: [{ '.tag': 'file', name: 'b.doc', rev: '2' }], has_more: false, cursor: 'c2' })
      : Response.json({ entries: [{ '.tag': 'file', name: 'a.doc', rev: '1' }, { '.tag': 'folder', name: 'x' }], has_more: true, cursor: 'c1' }),
  );
  assert.deepEqual(await dropbox({ clientId: 'k', fetch: fetchFn }).list('t'), [{ name: 'a.doc', rev: '1', modifiedAt: 0 }, { name: 'b.doc', rev: '2', modifiedAt: 0 }]);
  assert.equal(JSON.parse(String(seen[1]?.init.body)).cursor, 'c1');
  assert.equal(header(seen[0], 'authorization'), 'Bearer t');
});

test('Dropbox reads the revision from the result header, and a missing file as null', async () => {
  const hit = fake(() => new Response(new Uint8Array([7]), { headers: { 'dropbox-api-result': '{"rev":"r9","client_modified":"2026-10-29T01:00:00Z"}' } }));
  const file = await dropbox({ clientId: 'k', fetch: hit.fetchFn }).read('t', 'a.doc');
  assert.equal(file?.rev, 'r9');
  assert.equal(file?.modifiedAt, Date.parse('2026-10-29T01:00:00Z'));
  assert.deepEqual([...(file?.bytes ?? [])], [7]);
  assert.equal(JSON.parse(header(hit.seen[0], 'dropbox-api-arg')).path, '/a.doc');
  const miss = fake(() => new Response('{"error_summary":"path/not_found/"}', { status: 409 }));
  assert.equal(await dropbox({ clientId: 'k', fetch: miss.fetchFn }).read('t', 'a.doc'), null);
});

test('Dropbox writes with update mode on a known revision and add mode on a new file', async () => {
  const { fetchFn, seen } = fake(() => Response.json({ rev: 'new' }));
  const p = dropbox({ clientId: 'k', fetch: fetchFn });
  assert.equal(await p.write('t', 'a.doc', new Uint8Array([1]), 'old', 1_500), 'new');
  await p.write('t', 'b.doc', new Uint8Array([1]), null, 0);
  assert.deepEqual(JSON.parse(header(seen[0], 'dropbox-api-arg')).mode, { '.tag': 'update', update: 'old' });
  assert.equal(JSON.parse(header(seen[0], 'dropbox-api-arg')).client_modified, '1970-01-01T00:00:01Z', 'stamped to the whole second');
  assert.equal(JSON.parse(header(seen[1], 'dropbox-api-arg')).mode, 'add');
});

test('Dropbox reports a path conflict as a conflict, and a 401 as unauthorized', async () => {
  const conflict = fake(() => new Response('{"error_summary":"path/conflict/file/.."}', { status: 409 }));
  await assert.rejects(dropbox({ clientId: 'k', fetch: conflict.fetchFn }).write('t', 'a.doc', new Uint8Array(), 'r', 0), isConflict);
  const expired = fake(() => new Response('', { status: 401 }));
  await assert.rejects(dropbox({ clientId: 'k', fetch: expired.fetchFn }).list('t'), (e: unknown) => e instanceof SyncError && e.code === 'unauthorized');
});

test('Drive asks for offline access with the appdata scope and sends its client secret', () => {
  const p = googleDrive({ clientId: 'g', clientSecret: 's' });
  assert.equal(p.oauth.scope, 'https://www.googleapis.com/auth/drive.appdata');
  assert.equal(p.oauth.authorizeParams?.access_type, 'offline');
  assert.equal(p.oauth.clientSecret, 's');
});

test('Drive refuses a write whose revision moved, and creates a new file in appDataFolder', async () => {
  const moved = fake(() => Response.json({ files: [{ id: 'f1', version: '5' }] }));
  await assert.rejects(googleDrive({ clientId: 'g', fetch: moved.fetchFn }).write('t', 'a.doc', new Uint8Array(), '4', 0), isConflict);
  await assert.rejects(googleDrive({ clientId: 'g', fetch: moved.fetchFn }).write('t', 'a.doc', new Uint8Array(), null, 0), isConflict);

  const fresh = fake((url) => (url.includes('/upload/') ? Response.json({ version: '1' }) : Response.json({ files: [] })));
  assert.equal(await googleDrive({ clientId: 'g', fetch: fresh.fetchFn }).write('t', 'a.doc', new Uint8Array([1, 2]), null, 0), '1');
  const upload = fresh.seen[1];
  assert.match(upload?.url ?? '', /uploadType=multipart/);
  assert.match(await (upload?.init.body as Blob | undefined ?? new Blob()).text(), /"parents":\["appDataFolder"\]/);
});

test('Drive uploads under a boundary no file can hold, a new one each time', async () => {
  const { fetchFn, seen } = fake((url) => (url.includes('/upload/') ? Response.json({ version: '1' }) : Response.json({ files: [] })));
  const drive = googleDrive({ clientId: 'g', fetch: fetchFn });
  const body = new TextEncoder().encode('a\r\n--keepwell-boundary--\r\nb');
  await drive.write('t', 'a.doc', body, null, 0);
  await drive.write('t', 'b.doc', body, null, 0);
  const uploads = seen.filter((r) => r.url.includes('/upload/'));
  const types = uploads.map((r) => new Headers(r.init.headers).get('content-type') ?? '');
  const boundaries = types.map((t) => /boundary=(keepwell-[0-9a-f]{32})$/.exec(t)?.[1]);
  assert.ok(boundaries[0] && boundaries[1] && boundaries[0] !== boundaries[1], types.join(' | '));
  const sent = await ((uploads[0]?.init.body as Blob | undefined) ?? new Blob()).text();
  assert.equal(sent.split(`--${boundaries[0]}`).length, 4, 'two parts and the end, with the file whole inside the second');
});

test('Drive updates a file in place when its revision still matches', async () => {
  const { fetchFn, seen } = fake((url) => (url.includes('/upload/') ? Response.json({ version: '6' }) : Response.json({ files: [{ id: 'f1', version: '5' }] })));
  assert.equal(await googleDrive({ clientId: 'g', fetch: fetchFn }).write('t', 'a.doc', new Uint8Array(), '5', 0), '6');
  assert.equal(seen[1]?.init.method, 'PATCH');
  assert.match(seen[1]?.url ?? '', /\/files\/f1\?uploadType=multipart/);
});

test('Drive lists one entry per name, the one created first, when two devices created the same file', async () => {
  const { fetchFn } = fake(() =>
    Response.json({
      files: [
        { id: 'late', name: 'a.doc', version: '1', createdTime: '2026-10-29T01:00:01Z', modifiedTime: '2026-10-29T02:00:00Z' },
        { id: 'early', name: 'a.doc', version: '3', createdTime: '2026-10-29T01:00:00Z', modifiedTime: '2026-10-29T01:00:00Z' },
        { id: 'b', name: 'b.doc', version: '1', createdTime: '2026-10-29T01:00:00Z', modifiedTime: '2026-10-29T01:00:00Z' },
      ],
    }),
  );
  assert.deepEqual(await googleDrive({ clientId: 'g', fetch: fetchFn }).list('t'), [
    { name: 'a.doc', rev: '3', modifiedAt: Date.parse('2026-10-29T01:00:00Z') },
    { name: 'b.doc', rev: '1', modifiedAt: Date.parse('2026-10-29T01:00:00Z') },
  ]);
});

test('Drive reads the first-created of two same-named files and deletes neither', async () => {
  const { fetchFn, seen } = fake((url) =>
    url.includes('alt=media')
      ? new Response(new Uint8Array([9]))
      : Response.json({
          files: [
            { id: 'late', name: 'a.doc', version: '1', createdTime: '2026-10-29T01:00:00Z', modifiedTime: '2026-10-29T02:00:00Z' },
            { id: 'early', name: 'a.doc', version: '3', createdTime: '2026-10-29T01:00:00Z', modifiedTime: '2026-10-29T01:00:00Z' },
          ],
        }),
  );
  const file = await googleDrive({ clientId: 'g', fetch: fetchFn }).read('t', 'a.doc');
  assert.equal(file?.rev, '3', 'same created time: the lower id, on every device');
  assert.equal(seen.filter((s) => s.init.method === 'DELETE').length, 0);
  assert.match(seen.find((s) => s.url.includes('alt=media'))?.url ?? '', /files\/early\?/);
});

test('Drive: of two devices creating one name at once, the later create deletes its own file and is refused', async () => {
  const theirs = { id: 'theirs', name: 'a.doc', version: '1', createdTime: '2026-10-29T01:00:00.100Z' };
  const mine = { id: 'mine', name: 'a.doc', version: '1', createdTime: '2026-10-29T01:00:00.200Z' };
  let made = false;
  const lost = fake((_url, init) => {
    if (init.method === 'POST') {
      made = true;
      return Response.json({ id: 'mine', version: '1' });
    }
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    return Response.json({ files: made ? [mine, theirs] : [] });
  });
  await assert.rejects(googleDrive({ clientId: 'g', fetch: lost.fetchFn }).write('t', 'a.doc', new Uint8Array([1]), null, 0), isConflict);
  assert.deepEqual(lost.seen.filter((s) => s.init.method === 'DELETE').map((s) => s.url.split('/').pop()), ['mine']);

  made = false;
  const won = fake((_url, init) => {
    if (init.method === 'POST') {
      made = true;
      return Response.json({ id: 'theirs', version: '1' });
    }
    return Response.json({ files: made ? [mine, theirs] : [] });
  });
  assert.equal(await googleDrive({ clientId: 'g', fetch: won.fetchFn }).write('t', 'a.doc', new Uint8Array([1]), null, 0), '1');
  assert.equal(won.seen.filter((s) => s.init.method === 'DELETE').length, 0, 'the first creator deletes nothing');
});

test('a rate-limited or failing request is retried as the provider asks, and others are not', async () => {
  let n = 0;
  const busy = fake(() => (n++ < 2 ? new Response('slow down', { status: 429, headers: { 'retry-after': '0' } }) : Response.json({ entries: [], has_more: false, cursor: '' })));
  assert.deepEqual(await dropbox({ clientId: 'k', fetch: busy.fetchFn }).list('t'), []);
  assert.equal(busy.seen.length, 3);

  const quota = fake(() =>
    quota.seen.length < 2 ? new Response('{"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}', { status: 403, headers: { 'retry-after': '0' } }) : Response.json({ files: [] }),
  );
  assert.deepEqual(await googleDrive({ clientId: 'g', fetch: quota.fetchFn }).list('t'), []);
  assert.equal(quota.seen.length, 2);

  const refused = fake(() => new Response('no', { status: 400 }));
  await assert.rejects(dropbox({ clientId: 'k', fetch: refused.fetchFn }).list('t'), (e: unknown) => e instanceof SyncError && e.status === 400);
  assert.equal(refused.seen.length, 1, 'a client error is not retried');

  const down = fake(() => new Response('', { status: 503, headers: { 'retry-after': '0' } }));
  await assert.rejects(dropbox({ clientId: 'k', fetch: down.fetchFn, retries: 2 }).list('t'), (e: unknown) => e instanceof SyncError && e.status === 503);
  assert.equal(down.seen.length, 3, 'one try and two retries');
});

test('every provider request carries a timeout unless it is turned off', async () => {
  const on = fake(() => Response.json({ entries: [], has_more: false, cursor: '' }));
  await dropbox({ clientId: 'k', fetch: on.fetchFn }).list('t');
  assert.ok(on.seen[0]?.init.signal instanceof AbortSignal);
  const off = fake(() => Response.json({ entries: [], has_more: false, cursor: '' }));
  await dropbox({ clientId: 'k', fetch: off.fetchFn, timeoutMs: 0 }).list('t');
  assert.equal(off.seen[0]?.init.signal, undefined);
});

test('Dropbox and Drive remove a file, quietly when it is already gone', async () => {
  const gone = fake(() => new Response('{"error_summary":"path_lookup/not_found/"}', { status: 409 }));
  await dropbox({ clientId: 'k', fetch: gone.fetchFn }).remove('t', 'a.doc');
  assert.match(gone.seen[0]?.url ?? '', /delete_v2$/);
  assert.equal(JSON.parse(String(gone.seen[0]?.init.body)).path, '/a.doc');

  const drive = fake((_url, init) => (init.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json({ files: [{ id: 'f1', name: 'a.doc', version: '1' }, { id: 'f2', name: 'a.doc', version: '1' }] })));
  await googleDrive({ clientId: 'g', fetch: drive.fetchFn }).remove('t', 'a.doc');
  assert.deepEqual(drive.seen.filter((s) => s.init.method === 'DELETE').map((s) => s.url.split('/').pop()), ['f1', 'f2'], 'every file of the name');

  // Found by the lookup, then deleted by another device before this delete landed.
  const raced = fake((_url, init) => (init.method === 'DELETE' ? new Response('', { status: 404 }) : Response.json({ files: [{ id: 'f1', name: 'a.doc', version: '1' }] })));
  await googleDrive({ clientId: 'g', fetch: raced.fetchFn }).remove('t', 'a.doc');
});

test('a retry waits as Retry-After asks rather than the default backoff', async () => {
  let n = 0;
  const { fetchFn } = fake(() => (n++ === 0 ? new Response('', { status: 429, headers: { 'retry-after': '0' } }) : Response.json({ entries: [], has_more: false, cursor: '' })));
  const started = Date.now();
  await dropbox({ clientId: 'k', fetch: fetchFn }).list('t');
  // The default first backoff is 500 ms, so a quick retry shows the header was followed.
  assert.ok(Date.now() - started < 300, `retried after ${Date.now() - started} ms`);
});

test('an app folder puts every Dropbox path under it, and a folder not made yet lists empty', async () => {
  const { fetchFn, seen } = fake((url) =>
    url.endsWith('/list_folder')
      ? new Response('{"error_summary":"path/not_found/"}', { status: 409 })
      : url.endsWith('/upload')
        ? Response.json({ rev: 'r1' })
        : new Response(new Uint8Array([1]), { headers: { 'dropbox-api-result': '{"rev":"r1"}' } }),
  );
  const p = dropbox({ clientId: 'k', folder: 'free-music', fetch: fetchFn });
  assert.deepEqual(await p.list('t'), []);
  assert.equal(JSON.parse(String(seen[0]?.init.body)).path, '/free-music');
  await p.write('t', 'a.doc', new Uint8Array([1]), null, 0);
  await p.read('t', 'a.doc');
  assert.deepEqual(seen.slice(1).map((s) => JSON.parse(header(s, 'dropbox-api-arg')).path), ['/free-music/a.doc', '/free-music/a.doc']);
});

test('Drive keeps each app folder to its own names, and an app with none sees them by path', async () => {
  const files = [
    { id: '1', name: 'free-music/a.doc', version: '1' },
    { id: '2', name: 'simplebrowser/a.doc', version: '1' },
    { id: '3', name: 'b.doc', version: '1' },
  ];
  const { fetchFn, seen } = fake((url) => (url.includes('/upload/') ? Response.json({ version: '1' }) : Response.json({ files: url.includes('q=name') ? [] : files })));
  assert.deepEqual((await googleDrive({ clientId: 'g', folder: 'free-music', fetch: fetchFn }).list('t')).map((e) => e.name), ['a.doc']);
  assert.deepEqual((await googleDrive({ clientId: 'g', fetch: fetchFn }).list('t')).map((e) => e.name).sort(), ['b.doc', 'free-music/a.doc', 'simplebrowser/a.doc']);
  await googleDrive({ clientId: 'g', folder: 'free-music', fetch: fetchFn }).write('t', 'c.doc', new Uint8Array([1]), null, 0);
  assert.match(decodeURIComponent(seen.at(-2)?.url ?? ''), /name = 'free-music\/c\.doc'/);
  assert.match(await ((seen.at(-1)?.init.body as Blob | undefined) ?? new Blob()).text(), /"name":"free-music\/c\.doc"/);
});

test('app folders match the spec vectors that ports test against', () => {
  const { folders } = JSON.parse(readFileSync(new URL('./vectors/names.json', import.meta.url), 'utf8')) as { folders: { valid: string[]; invalid: string[] } };
  for (const folder of folders.valid) {
    dropbox({ clientId: 'k', folder });
    googleDrive({ clientId: 'g', folder });
  }
  for (const folder of folders.invalid) {
    assert.throws(() => dropbox({ clientId: 'k', folder }), (e: unknown) => e instanceof SyncError && e.code === 'invalid-name', folder);
    assert.throws(() => googleDrive({ clientId: 'g', folder }), (e: unknown) => e instanceof SyncError && e.code === 'invalid-name', folder);
  }
});

test('a Dropbox list refused for any reason but a missing folder is an error', async () => {
  const { fetchFn } = fake(() => new Response('{"error_summary":"path/restricted_content/"}', { status: 409 }));
  await assert.rejects(dropbox({ clientId: 'k', folder: 'player', fetch: fetchFn }).list('t'), (e: unknown) => e instanceof SyncError && e.code === 'http');
});

test('Dropbox lists subfolders too, naming their files by path under the app folder', async () => {
  const { fetchFn, seen } = fake(() =>
    Response.json({
      entries: [
        { '.tag': 'file', name: 'a.doc', path_display: '/player/a.doc', rev: '1' },
        { '.tag': 'folder', name: 'tombstones', path_display: '/player/tombstones' },
        { '.tag': 'file', name: 'x.jsonl', path_display: '/player/tombstones/x.jsonl', rev: '2' },
        // Dropbox may report a parent folder in another case than it was created in.
        { '.tag': 'file', name: 'y.jsonl', path_display: '/Player/Tombstones/y.jsonl', rev: '3' },
      ],
      has_more: false,
      cursor: '',
    }),
  );
  assert.deepEqual((await dropbox({ clientId: 'k', folder: 'player', fetch: fetchFn }).list('t')).map((e) => e.name), ['a.doc', 'tombstones/x.jsonl', 'tombstones/y.jsonl']);
  assert.equal(JSON.parse(String(seen[0]?.init.body)).recursive, true);
});

test('Dropbox watches the app folder: a cursor with the token, then a long-poll without it', async () => {
  const { fetchFn, seen } = fake((url) => (url.includes('get_latest_cursor') ? Response.json({ cursor: 'cur' }) : Response.json({ changes: true, backoff: 3 })));
  const p = dropbox({ clientId: 'k', folder: 'browser', fetch: fetchFn });
  assert.equal(await p.changeCursor?.('t'), 'cur');
  assert.deepEqual(JSON.parse(String(seen[0]?.init.body)), { path: '/browser', recursive: true });
  assert.equal(header(seen[0], 'authorization'), 'Bearer t');
  assert.deepEqual(await p.waitForChange?.('cur'), { changed: true, backoffMs: 3000 });
  assert.equal(seen[1]?.url, 'https://notify.dropboxapi.com/2/files/list_folder/longpoll');
  assert.equal(header(seen[1], 'authorization'), '', 'the long-poll endpoint takes no token');
  assert.deepEqual(JSON.parse(String(seen[1]?.init.body)), { cursor: 'cur', timeout: 120 });
});

test('Dropbox has no cursor for an app folder that does not exist yet, and reports a refused cursor', async () => {
  const missing = fake(() => new Response('{"error_summary":"path/not_found/"}', { status: 409 }));
  assert.equal(await dropbox({ clientId: 'k', folder: 'browser', fetch: missing.fetchFn }).changeCursor?.('t'), null);
  const reset = fake(() => new Response('{"error_summary":"reset/"}', { status: 409 }));
  await assert.rejects(dropbox({ clientId: 'k', fetch: reset.fetchFn }).waitForChange?.('old') ?? Promise.resolve(), (e: unknown) => e instanceof SyncError && e.status === 409);
});
