/** Locking the recovery copy again never leaves a stored copy that no PIN opens while saying it is stored. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSync, memoryKeyStore, tiamat } from '../src/index.js';
import type { SyncKv, SyncPinVault } from '../src/index.js';
import { tiamatServer } from './tiamatServer.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

/** A PIN vault that keeps one key; `register` may be made to fail. */
function fakeVault() {
  let held: { pin: string; secret: Uint8Array } | null = null;
  const state = { failRegister: false };
  const vault: SyncPinVault = {
    register: async (pin, secret) => {
      if (state.failRegister) throw new Error('vault unreachable');
      held = { pin, secret: new Uint8Array(secret) };
    },
    recover: async (pin) => {
      if (!held || pin !== held.pin) throw new Error('wrong PIN');
      return held.secret;
    },
    delete: async () => void (held = null),
  };
  return { vault, state };
}

async function device(server: ReturnType<typeof tiamatServer>, fail: { put: boolean; del: boolean }) {
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (String(input).endsWith('/v1/recovery-copy') && ((method === 'PUT' && fail.put) || (method === 'DELETE' && fail.del))) throw new TypeError('fetch failed');
    return server.fetch(input, init);
  }) as typeof globalThis.fetch;
  const sync = createSync({ provider: tiamat({ clientId: 'browser-app', folder: 'browser', fetch, retries: 0 }), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

test('a failed store after the vault took the new key removes the old copy, so it is not reported as stored', async () => {
  const server = tiamatServer();
  const fail = { put: false, del: false };
  const sync = await device(server, fail);
  const code = await sync.setUpAccountKey('Mac');
  const copy = sync.recoveryCopy;
  assert.ok(copy);
  const { vault } = fakeVault();
  await copy.lockWithPin(code, '482915', vault);
  assert.equal((await copy.status()).stored, true);

  fail.put = true;
  await assert.rejects(copy.lockWithPin(code, '739150', vault), /fetch failed/);
  fail.put = false;
  // The vault holds the new key, so the stored copy sealed under the old one opens with no PIN: it must not be offered.
  assert.equal((await copy.status()).stored, false);
  assert.equal(server.copy(), null);

  // Locking again heals it.
  await copy.lockWithPin(code, '739150', vault);
  const locked = await copy.read();
  assert.equal(await copy.open(locked, { pin: '739150', vault }), code);
});

test('a vault that cannot take the new key leaves the old copy and the old PIN working', async () => {
  const server = tiamatServer();
  const fail = { put: false, del: false };
  const sync = await device(server, fail);
  const code = await sync.setUpAccountKey('Mac');
  const copy = sync.recoveryCopy;
  assert.ok(copy);
  const { vault, state } = fakeVault();
  await copy.lockWithPin(code, '482915', vault);
  state.failRegister = true;
  await assert.rejects(copy.lockWithPin(code, '739150', vault), /vault unreachable/);
  state.failRegister = false;
  assert.equal((await copy.status()).stored, true);
  assert.equal(await copy.open(await copy.read(), { pin: '482915', vault }), code);
});

test('the error of the failed store is the one the caller sees, even when removing the old copy fails too', async () => {
  const server = tiamatServer();
  const fail = { put: false, del: false };
  const sync = await device(server, fail);
  const code = await sync.setUpAccountKey('Mac');
  const copy = sync.recoveryCopy;
  assert.ok(copy);
  const { vault } = fakeVault();
  await copy.lockWithPin(code, '482915', vault);
  fail.put = true;
  fail.del = true;
  await assert.rejects(copy.lockWithPin(code, '739150', vault), /fetch failed/);
});
