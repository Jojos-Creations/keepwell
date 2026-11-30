/** box.setup: the account key and the PIN-locked recovery copy in one call. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, box, createSync, memoryKeyStore, memorySyncProvider, tiamat } from '../src/index.js';
import type { SyncKv, SyncPinVault } from '../src/index.js';
import { tiamatServer } from './tiamatServer.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

async function device(server: ReturnType<typeof tiamatServer>) {
  const sync = createSync({ provider: tiamat({ clientId: 'browser-app', folder: 'browser', fetch: server.fetch, retries: 0 }), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: server.fetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

/** A PIN vault like a Juicebox client: keeps one key, gives it back for the right PIN. */
function fakeVault(register?: () => Promise<void>) {
  let held: { pin: string; secret: Uint8Array } | null = null;
  const vault: SyncPinVault = {
    register: async (pin, secret) => {
      await register?.();
      held = { pin, secret: new Uint8Array(secret) };
    },
    recover: async (pin) => {
      if (!held || pin !== held.pin) throw new Error('wrong PIN');
      return held.secret;
    },
    delete: async () => void (held = null),
  };
  return vault;
}

test('setup with a PIN makes the account key and a PIN-locked copy a new device opens with the PIN', async () => {
  const server = tiamatServer();
  const first = await device(server);
  const vault = fakeVault();
  const result = await box(first).setup({ deviceName: 'Mac', pin: '482915', vault });
  assert.equal(result.recoveryCopy?.stored, true);
  assert.equal(result.recoveryCopy?.kind, 'pin');
  assert.equal(result.recoveryCopyError, undefined);
  assert.equal(await first.keyStatus(), 'paired');
  const stored = server.copy();
  assert.ok(stored && !stored.box.includes(result.recoveryCode.replace(/-/g, '')), 'the server holds no code');

  const fresh = await device(server);
  const locked = await fresh.recoveryCopy?.read();
  assert.ok(locked);
  assert.equal(await fresh.recoveryCopy?.open(locked, { pin: '482915', vault }), result.recoveryCode);
  await assert.rejects(fresh.recoveryCopy?.open(locked, { pin: '000000', vault }) ?? Promise.reject(), /wrong PIN/);
});

test('setup without a PIN stores no copy and still gives the recovery code', async () => {
  const server = tiamatServer();
  const sync = await device(server);
  const result = await box(sync).setup({ deviceName: 'Mac' });
  assert.ok(result.recoveryCode.length > 10);
  assert.equal(result.recoveryCopy, null);
  assert.ok(!server.copy());
  assert.equal(await sync.keyStatus(), 'paired');
});

test('a vault that fails leaves the account set up and hands back the code and the error', async () => {
  const server = tiamatServer();
  const sync = await device(server);
  const result = await box(sync).setup({ deviceName: 'Mac', pin: '482915', vault: fakeVault(async () => Promise.reject(new Error('realms unreachable'))) });
  assert.ok(result.recoveryCode.length > 10);
  assert.equal(result.recoveryCopy, null);
  assert.match(String((result.recoveryCopyError as Error).message), /realms unreachable/);
  assert.equal(await sync.keyStatus(), 'paired');
  assert.ok(!server.copy());
});

test('a PIN with no vault is refused before anything is set up', async () => {
  const sync = await device(tiamatServer());
  await assert.rejects(box(sync).setup({ deviceName: 'Mac', pin: '482915' }), TypeError);
  assert.equal(await sync.keyStatus(), 'unset');
});

test('a second setup is refused as already set up', async () => {
  const sync = await device(tiamatServer());
  await box(sync).setup({ deviceName: 'Mac' });
  await assert.rejects(box(sync).setup({ deviceName: 'Mac' }), (e: unknown) => e instanceof SyncError && e.code === 'already-set-up');
});

test('a provider with no recovery copy sets up and says the PIN was not used', async () => {
  const tokens = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
  const sync = createSync({ provider: memorySyncProvider(), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokens });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  let registered = 0;
  const vault = fakeVault(async () => void registered++);
  const result = await box(sync).setup({ deviceName: 'Mac', pin: '482915', vault });
  assert.equal(await sync.keyStatus(), 'paired');
  assert.ok(result.recoveryCode.length > 10);
  assert.equal(result.recoveryCopy, null);
  assert.ok(result.recoveryCopyError instanceof SyncError && result.recoveryCopyError.code === 'not-stored', 'the PIN is reported as not used');
  assert.match((result.recoveryCopyError as SyncError).message, /no recovery copy/);
  assert.equal(registered, 0, 'the vault was never given a key');
});

test('a provider with no recovery copy and no PIN reports no error', async () => {
  const tokens = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
  const sync = createSync({ provider: memorySyncProvider(), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokens });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  const result = await box(sync).setup({ deviceName: 'Mac' });
  assert.equal(result.recoveryCopy, null);
  assert.equal(result.recoveryCopyError, undefined);
});
