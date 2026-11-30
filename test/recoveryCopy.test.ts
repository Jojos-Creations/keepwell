/** The recovery copy: the code is locked on the device, so the account server keeps only what it cannot open. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, dropbox, memoryKeyStore, prfBiometricKey, prfPasskeyLock, tiamat } from '../src/index.js';
import type { SyncKv, SyncPinVault } from '../src/index.js';
import { tiamatServer } from './tiamatServer.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;

async function device(server: ReturnType<typeof tiamatServer>) {
  const sync = createSync({ provider: tiamat({ clientId: 'browser-app', folder: 'browser', fetch: server.fetch, retries: 0 }), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: server.fetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

// A synced passkey: every device that has it gets the same PRF output.
const passkey = (byte: number) => prfPasskeyLock(async () => new Uint8Array(32).fill(byte));

/** A PIN vault like a Juicebox client: keeps one key, gives it back for the right PIN, locks after `guesses` misses. */
function fakeVault(guesses = 3) {
  let held: { pin: string; secret: Uint8Array; left: number } | null = null;
  const vault: SyncPinVault = {
    register: async (pin, secret) => void (held = { pin, secret: new Uint8Array(secret), left: guesses }),
    recover: async (pin) => {
      if (!held || held.left === 0) throw new Error('no guesses left');
      if (pin !== held.pin) {
        held.left--;
        throw new Error('wrong PIN');
      }
      return held.secret;
    },
    delete: async () => void (held = null),
  };
  return { vault, held: () => held };
}

test('a drive provider has no recovery copy', () => {
  const sync = createSync({ provider: dropbox({ clientId: 'x' }), kv: memoryKv(), redirectUri: 'https://app.example/cb' });
  assert.equal(sync.recoveryCopy, undefined);
});

test('a passkey-locked copy recovers the account on a new device, and the server never sees the code', async () => {
  const server = tiamatServer();
  const first = await device(server);
  const code = await first.setUpAccountKey('Mac');
  const copy = first.recoveryCopy;
  assert.ok(copy);
  assert.deepEqual(await copy.status(), { stored: false, kind: null, storedAt: null });
  assert.equal((await copy.lockWithPasskey(code, passkey(7), 'cred-1')).kind, 'passkey');
  const stored = server.copy();
  assert.ok(stored && !stored.box.includes(code) && !stored.box.includes(code.replace(/-/g, '')), 'the server holds no code');

  const fresh = await device(server);
  const locked = await fresh.recoveryCopy?.read();
  assert.ok(locked);
  assert.equal(locked.hint, 'cred-1');
  await assert.rejects(fresh.recoveryCopy?.open(locked, { passkey: passkey(8) }) ?? Promise.reject(), isCode('wrong-code'));
  // The biometric unlock's key from the same passkey is a different key.
  await assert.rejects(fresh.recoveryCopy?.open(locked, { passkey: prfBiometricKey(async () => new Uint8Array(32).fill(7)) }) ?? Promise.reject(), isCode('wrong-code'));
  const opened = await fresh.recoveryCopy?.open(locked, { passkey: passkey(7) });
  assert.equal(opened, code);
  await fresh.recoverAccountKey(opened ?? '', 'Phone');
  assert.equal(await fresh.keyStatus(), 'paired');
});

test('a PIN-locked copy needs both the vault and the server, and the wrong PIN is the vault error', async () => {
  const server = tiamatServer();
  const sync = await device(server);
  const code = await sync.setUpAccountKey('Mac');
  const copy = sync.recoveryCopy;
  assert.ok(copy);
  const { vault, held } = fakeVault();
  await copy.lockWithPin(code, '4821', vault);
  assert.ok(!server.copy()?.box.includes(code), 'the server holds no code');
  assert.ok(held() && !new TextDecoder().decode(held()?.secret).includes(code), 'the vault holds a key, not the code');

  const locked = await copy.read();
  assert.equal(locked.kind, 'pin');
  await assert.rejects(copy.open(locked, { passkey: passkey(7) }), isCode('wrong-code'));
  await assert.rejects(copy.open(locked, { pin: '0000', vault }), /wrong PIN/);
  assert.equal(await copy.open(locked, { pin: '4821', vault }), code);

  assert.deepEqual(await copy.pinTokens(), { realm1: 'jwt1', realm2: 'jwt2' });
  await copy.remove(vault);
  assert.equal(held(), null, 'turning it off deletes the vault key too');
  assert.equal((await copy.status()).stored, false);
  await assert.rejects(copy.read(), isCode('not-stored'));
});
