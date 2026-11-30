/** keepwell: Linked devices, a Tiamat account with no email that devices join with a code. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, linkedDevices, memoryKeyStore, tiamat } from '../src/index.js';
import type { SyncKv } from '../src/index.js';
import { tiamatServer } from './tiamatServer.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

/** The account server's /v1/linked routes in front of the fake store, as tiamat-account's README describes them. */
function linkedServer() {
  const store = tiamatServer();
  const codes = new Map<string, number>();
  const asked: { path: string; body: Record<string, unknown>; auth: string | null }[] = [];
  const redirect = (authorizeUrl: string) => {
    const url = new URL(authorizeUrl);
    assert.equal(url.pathname, '/oauth/authorize');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    return `${url.searchParams.get('redirect_uri')}?code=c0de&state=${url.searchParams.get('state')}`;
  };
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    if (!url.pathname.startsWith('/v1/linked/')) return store.fetch(input, init);
    const path = url.pathname.slice('/v1/linked/'.length);
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const auth = new Headers(init.headers).get('authorization');
    asked.push({ path, body, auth });
    if (path === 'new') return Response.json({ redirectTo: redirect(String(body.authorizeUrl)) });
    if (path === 'join') {
      const code = String(body.code).toUpperCase().replace(/[\s-]/g, '');
      if (!codes.delete(code)) return Response.json({ error: 'wrong_code' }, { status: 400 });
      return Response.json({ redirectTo: redirect(String(body.authorizeUrl)) });
    }
    if (auth !== 'Bearer a') return Response.json({ error: 'signed_out' }, { status: 401 });
    if (path === 'code') {
      codes.set('ABCDEFGHJK', 1);
      return Response.json({ code: 'ABCDEFGHJK', expiresAt: '2026-11-12T08:00:00.000Z' });
    }
    if (path === 'devices') return Response.json({ devices: [{ id: 'g1', label: 'Laptop', createdAt: 'x', lastUsedAt: 'x', current: true }] });
    if (path === 'devices/remove' || path === 'delete') return Response.json({ ok: true });
    return Response.json({ error: 'not_found' }, { status: 404 });
  }) as typeof fetch;
  return { fetch: fetchFn, asked };
}

const device = (server: ReturnType<typeof linkedServer>) =>
  createSync({ provider: tiamat({ clientId: 'browser-app', folder: 'browser', fetch: server.fetch }), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: server.fetch });

test('a device starts a Linked devices account with no sign-in page, and another joins it with a code', async () => {
  const server = linkedServer();
  const a = device(server);
  const linkedA = linkedDevices(a, { fetch: server.fetch, deviceName: 'Laptop' });
  await linkedA.start();
  assert.notEqual(await a.status(), 'signed-out');
  assert.equal(server.asked[0]?.body.deviceName, 'Laptop');
  assert.equal(server.asked[0]?.auth, null, 'starting needs no sign-in');
  const { code, expiresAt } = await linkedA.code();
  assert.equal(code, 'ABCDEFGHJK');
  assert.equal(expiresAt, Date.parse('2026-11-12T08:00:00.000Z'));
  const b = device(server);
  await linkedDevices(b, { fetch: server.fetch }).join('abcde-fghjk');
  assert.notEqual(await b.status(), 'signed-out');
  await assert.rejects(linkedDevices(device(server), { fetch: server.fetch }).join(code), (e: unknown) => e instanceof SyncError && e.code === 'wrong-code');
  assert.deepEqual((await linkedA.devices()).map((d) => d.label), ['Laptop']);
});

test('deleting a Linked devices account signs this device out', async () => {
  const server = linkedServer();
  const a = device(server);
  const linked = linkedDevices(a, { fetch: server.fetch });
  await linked.start();
  await linked.deleteAll();
  assert.equal(await a.status(), 'signed-out');
  assert.ok(server.asked.some((c) => c.path === 'delete' && c.auth === 'Bearer a'));
});

test('a signed-in device invites another with one code, which signs it in and gets it the keys', async () => {
  const server = linkedServer();
  const a = device(server);
  const linkedA = linkedDevices(a, { fetch: server.fetch });
  await linkedA.start();
  await a.setUpAccountKey('Laptop');
  const invite = await linkedA.invite();
  assert.ok(invite.code.replace(/-/g, '').startsWith('ABCDEFGHJK'));
  const b = device(server);
  await linkedDevices(b, { fetch: server.fetch, deviceName: 'Phone' }).joinInvite(invite.code, 'Phone');
  assert.equal(server.asked.at(-1)?.path, 'join');
  assert.equal(server.asked.at(-1)?.body.code, 'ABCDEFGHJK', 'only the join part reaches the account server');
  assert.deepEqual(await a.checkInvite(), { deviceName: 'Phone' });
  assert.equal(await b.checkPairing(), 'paired');
  assert.deepEqual(await b.accountKey(), await a.accountKey());
  await assert.rejects(linkedDevices(device(server), { fetch: server.fetch }).joinInvite('nope', 'X'), (e: unknown) => e instanceof SyncError && e.code === 'wrong-code');
});

test('each request to the account server and each token request carries a deadline', async () => {
  const server = linkedServer();
  const signals: (AbortSignal | null | undefined)[] = [];
  const watched = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const path = new URL(String(input)).pathname;
    if (path.startsWith('/v1/linked/') || path === '/oauth/token') signals.push(init.signal);
    return server.fetch(input, init);
  }) as typeof fetch;
  const sync = createSync({ provider: tiamat({ clientId: 'browser-app', folder: 'browser', fetch: watched }), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: watched });
  await linkedDevices(sync, { fetch: watched }).start();
  assert.ok(signals.length >= 2, 'control: the start asked the account server and then for a token');
  for (const signal of signals) assert.ok(signal instanceof AbortSignal);
});
