/** Setting an account up again after a failure or a lost answer finishes the job and never strands the account. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SyncError, box, createSync, memoryKeyStore, memorySyncProvider, tiamat } from '../src/index.js';
import type { Sync, SyncKeyStore, SyncKv, SyncProvider } from '../src/index.js';
import { tiamatServer } from './tiamatServer.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const CLOCK = { t: 1_800_000_000_000 };

/** The provider with a hook that sees each call before and after it runs and may throw. */
function hooked(inner: SyncProvider, hook: (op: string, name: string | undefined, phase: 'before' | 'after') => void): SyncProvider {
  const p = Object.create(inner) as SyncProvider;
  for (const op of ['read', 'write', 'remove', 'list'] as const) {
    (p as unknown as Record<string, unknown>)[op] = async (token: string, ...args: unknown[]) => {
      const name = typeof args[0] === 'string' ? args[0] : undefined;
      hook(op, name, 'before');
      const out = await (inner[op] as (...a: unknown[]) => Promise<unknown>).call(inner, token, ...args);
      hook(op, name, 'after');
      return out;
    };
  }
  return p;
}
async function signedIn(provider: SyncProvider, kv: SyncKv = memoryKv(), keyStore: SyncKeyStore = memoryKeyStore()): Promise<Sync> {
  const sync = createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => CLOCK.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}
const netDown = () => new TypeError('fetch failed');

test('the account file lands and its answer is lost: setup carries on and resolves the code', async () => {
  const mem = memorySyncProvider();
  let lose = true;
  const sync = await signedIn(
    hooked(mem, (op, name, phase) => {
      if (lose && op === 'write' && phase === 'after' && name === 'keys/account.json') {
        lose = false;
        throw netDown();
      }
    }),
  );
  const { recoveryCode } = await box(sync).setup({ deviceName: 'Mac' });
  assert.equal(await sync.keyStatus(), 'paired');
  assert.ok(mem.files.has('keys/recovery.sealed'));
  await box(sync).save('a.txt', 'a');
  // The code opens the account on a second device.
  const other = await signedIn(mem);
  await other.recoverAccountKey(recoveryCode, 'Phone');
  assert.equal(await other.keyStatus(), 'paired');
});

test('a gateway timeout after the first write landed does not read as another device having set up', async () => {
  const server = tiamatServer();
  let puts = 0;
  let arm = false;
  const gateway = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const res = await server.fetch(input, init);
    if (arm && init?.method === 'PUT' && /\/v1\/store\/o\//.test(String(input)) && ++puts === 1) return new Response('gateway timeout', { status: 504, headers: { 'retry-after': '0' } });
    return res;
  }) as typeof fetch;
  const sync = createSync({ provider: tiamat({ clientId: 'browser-app', folder: 'browser', fetch: gateway }), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: server.fetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  arm = true;
  const { recoveryCode } = await box(sync).setup({ deviceName: 'Mac' });
  assert.ok(recoveryCode.length > 10);
  assert.equal(await sync.keyStatus(), 'paired');
  await box(sync).save('a.txt', 'a');
});

for (const failAt of ['devices/', 'keys/recovery.sealed'] as const) {
  for (const restart of [false, true]) {
    test(`setup that stops at the write of ${failAt} is finished by calling it again${restart ? ' after the app restarts' : ''}`, async () => {
      const mem = memorySyncProvider();
      let fail = true;
      const flaky = hooked(mem, (op, name, phase) => {
        if (fail && op === 'write' && phase === 'before' && name?.startsWith(failAt)) throw netDown();
      });
      const kv = memoryKv();
      const keyStore = memoryKeyStore();
      const first = await signedIn(flaky, kv, keyStore);
      await assert.rejects(box(first).setup({ deviceName: 'Mac' }), /fetch failed/);
      fail = false;
      // The same kv and key store, a new Sync: the vault key held only in memory is gone.
      const sync = restart ? createSync({ provider: flaky, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => CLOCK.t }) : first;
      const { recoveryCode } = await box(sync).setup({ deviceName: 'Mac' });
      assert.equal(await sync.keyStatus(), 'paired');
      assert.ok(mem.files.has('keys/recovery.sealed'), 'a recovery file is stored');
      assert.ok([...mem.files.keys()].some((k) => k.startsWith('devices/')), 'this device is on the roster');
      const other = await signedIn(mem);
      await other.recoverAccountKey(recoveryCode, 'Phone');
      assert.equal(await other.keyStatus(), 'paired');
      // Finished, so another call is the ordinary refusal and a new code is possible now.
      await assert.rejects(box(sync).setup({ deviceName: 'Mac' }), (e: unknown) => e instanceof SyncError && e.code === 'already-set-up');
      assert.ok((await sync.newRecoveryCode()).length > 10);
    });
  }
}

test('a first write that never landed leaves the device unset up and lets setup be tried again', async () => {
  const mem = memorySyncProvider();
  let fail = true;
  const flaky = hooked(mem, (op, name, phase) => {
    if (fail && op === 'write' && phase === 'before' && name === 'keys/account.json') throw new SyncError('http', 'forbidden', 403);
  });
  const sync = await signedIn(flaky);
  await assert.rejects(box(sync).setup({ deviceName: 'Mac' }), (e: unknown) => e instanceof SyncError && e.code === 'http');
  assert.equal(await sync.keyStatus(), 'unset');
  fail = false;
  await box(sync).setup({ deviceName: 'Mac' });
  assert.equal(await sync.keyStatus(), 'paired');
});

test('an account another device set up first is still refused, and this device keeps no key for it', async () => {
  const mem = memorySyncProvider();
  const first = await signedIn(mem);
  await first.setUpAccountKey('Mac');
  const late = await signedIn(mem);
  await assert.rejects(box(late).setup({ deviceName: 'Phone' }), (e: unknown) => e instanceof SyncError && e.code === 'already-set-up');
  assert.equal(await late.keyStatus(), 'unpaired');
});

test('a setup that is lost to another device between the failed try and the retry is refused cleanly', async () => {
  const mem = memorySyncProvider();
  let fail = true;
  const flaky = hooked(mem, (op, name, phase) => {
    if (fail && op === 'write' && phase === 'before' && name === 'keys/account.json') throw netDown();
  });
  const kv = memoryKv();
  const keyStore = memoryKeyStore();
  const late = await signedIn(flaky, kv, keyStore);
  await assert.rejects(box(late).setup({ deviceName: 'Phone' }), /fetch failed/);
  const winner = await signedIn(mem);
  await winner.setUpAccountKey('Mac');
  fail = false;
  await assert.rejects(box(late).setup({ deviceName: 'Phone' }), (e: unknown) => e instanceof SyncError && e.code === 'already-set-up');
  assert.equal(await late.keyStatus(), 'unpaired');
});
