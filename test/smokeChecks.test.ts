/** The live smoke test's checks, run against the fake account server, with a broken server as the negative control. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tiamat } from '../src/index.js';
import { CHECK_COUNT, SMOKE_PREFIX, smokeChecks } from './live/smokeChecks.js';
import { tiamatServer } from './tiamatServer.js';

test('the smoke checks pass on a working store, leave nothing behind and sweep an old crashed run', async () => {
  const server = tiamatServer();
  const p = tiamat({ clientId: 'c', fetch: server.fetch, webSocket: server.webSocket, retries: 0 });
  const day = 24 * 60 * 60_000;
  await p.write('a', `${SMOKE_PREFIX}${Date.now() - 2 * day}-dead`, new Uint8Array([1]), null, 1);
  await p.write('a', 'someone-elses-file', new Uint8Array([2]), null, 1);
  const results = await smokeChecks(p, 'a');
  assert.deepEqual(results.filter((r) => r.outcome === 'FAIL'), []);
  assert.equal(results.length, CHECK_COUNT);
  assert.deepEqual([...server.objects.keys()], ['someone-elses-file']);
});

test('the smoke checks fail when the store loses a write, and still delete what they made', async () => {
  const server = tiamatServer();
  const lossy: typeof fetch = async (input, init) => {
    // The store says it kept the update but did not.
    if ((init?.method ?? 'GET') === 'PUT' && init?.headers && new Headers(init.headers).get('if-match')) return Response.json({ rev: 'v999' });
    return server.fetch(input, init);
  };
  const p = tiamat({ clientId: 'c', fetch: lossy, webSocket: server.webSocket, retries: 0 });
  const results = await smokeChecks(p, 'a', { waitMs: 300 });
  const failed = results.filter((r) => r.outcome === 'FAIL').map((r) => r.name);
  assert.ok(failed.includes('the updated bytes read back'), failed.join('; '));
  assert.equal(server.objects.size, 0);
});

test('the smoke checks fail when the token is refused', async () => {
  const server = tiamatServer();
  const p = tiamat({ clientId: 'c', fetch: server.fetch, webSocket: server.webSocket, retries: 0 });
  const results = await smokeChecks(p, 'wrong');
  assert.ok(results.some((r) => r.outcome === 'FAIL'));
});
