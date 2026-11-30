/** keepwell biometric unlock: the vault key sealed on the device by a hardware key, re-made without the PIN. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, memoryKeyStore, memorySyncProvider, prfBiometricKey } from '../src/index.js';
import type { SyncBiometricKey, SyncKv, SyncProvider } from '../src/index.js';
import { accountFileOf } from '../src/account.js';

const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const json = (provider: ReturnType<typeof memorySyncProvider>, name: string) => JSON.parse(Buffer.from(provider.files.get(name)?.bytes ?? new Uint8Array()).toString());
const put = (provider: ReturnType<typeof memorySyncProvider>, name: string, value: unknown) =>
  provider.write('t', name, new TextEncoder().encode(JSON.stringify(value)), provider.files.get(name)?.rev ?? null, 1);

/** Stands in for a Secure Enclave or Keystore key: sealed bytes open only through it, and a new enrollment drops it. */
function fakeHardware() {
  let key = crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const state = { prompts: 0, cancel: false };
  const iv = new Uint8Array(12);
  const biometric: SyncBiometricKey = {
    seal: async (plain) => new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key, new Uint8Array(plain))),
    open: async (sealed) => {
      state.prompts++;
      if (state.cancel) throw new Error('user cancelled');
      return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await key, new Uint8Array(sealed)));
    },
  };
  const enroll = () => {
    key = crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  };
  return { biometric, state, enroll };
}

async function device(provider: SyncProvider) {
  const map = new Map<string, string>();
  const kv: SyncKv = { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
  const keyStore = memoryKeyStore();
  const writes: string[] = [];
  const counting: SyncProvider = {
    ...provider,
    write: (t, name, ...rest) => {
      writes.push(name);
      return provider.write(t, name, ...rest);
    },
  };
  const sync = createSync({ provider: counting, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => 1_767_225_600_000 });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return Object.assign(sync, { kv: map, keyStore, writes });
}

async function pairedPair() {
  const provider = memorySyncProvider();
  const a = await device(provider);
  const recovery = await a.setUpAccountKey('Mac');
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  await b.checkPairing();
  return { provider, a, b, recovery };
}

test('a biometric unlock opens the vault after a restart, with no PIN', async () => {
  const { b } = await pairedPair();
  const hw = fakeHardware();
  const key = await b.vaultKey();
  await b.enableBiometricUnlock(hw.biometric);
  assert.deepEqual(await b.vaultStatus(), { unlocked: true, pin: false, biometric: true });
  await b.lockVault();
  await b.unlockVaultWithBiometric(hw.biometric);
  assert.equal(hw.state.prompts, 1);
  assert.deepEqual(await b.vaultKey(), key);
});

test('the biometric entry on the device holds only what the hardware key sealed', async () => {
  const { provider, b } = await pairedPair();
  const hw = fakeHardware();
  const key = Buffer.from(await b.vaultKey());
  await b.enableBiometricUnlock(hw.biometric);
  const stored = [...b.kv.values(), ...[...provider.files.values()].map((f) => Buffer.from(f.bytes).toString('latin1'))];
  for (const form of [key.toString('hex'), key.toString('base64url'), key.toString('base64'), key.toString('latin1')]) assert.ok(!stored.some((s) => s.includes(form)), `found ${form}`);
  assert.ok(![...provider.files.keys()].some((n) => n.includes('biometric')), 'nothing about it reaches the folder');
});

test('a cancelled prompt leaves the vault locked and passes the error through', async () => {
  const { b } = await pairedPair();
  const hw = fakeHardware();
  await b.enableBiometricUnlock(hw.biometric);
  await b.lockVault();
  hw.state.cancel = true;
  await assert.rejects(b.unlockVaultWithBiometric(hw.biometric), /user cancelled/);
  await assert.rejects(b.vaultKey(), isCode('locked'));
});

test('a new enrollment drops the key, and the vault is re-sealed without the PIN', async () => {
  const { a, b } = await pairedPair();
  const hw = fakeHardware();
  await b.enableBiometricUnlock(hw.biometric);
  await b.lockVault();
  hw.enroll();
  await assert.rejects(b.unlockVaultWithBiometric(hw.biometric));
  // Pairing again from a device with the vault open gives the vault back, and the new hardware key seals it.
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  assert.equal(await b.checkPairing(), 'paired');
  await b.enableBiometricUnlock(hw.biometric);
  await b.lockVault();
  await b.unlockVaultWithBiometric(hw.biometric);
  assert.deepEqual(await b.vaultKey(), await a.vaultKey());
});

test('enabling needs the vault open, and disabling leaves no biometric unlock', async () => {
  const { b, a: d } = await pairedPair();
  const hw = fakeHardware();
  await b.lockVault();
  await assert.rejects(b.enableBiometricUnlock(hw.biometric), isCode('locked'));
  await assert.rejects(b.unlockVaultWithBiometric(hw.biometric), isCode('locked'), 'nothing enabled yet');
  assert.equal(hw.state.prompts, 0, 'no prompt without an entry');
  await d.enableBiometricUnlock(hw.biometric);
  await d.disableBiometricUnlock();
  assert.equal((await d.vaultStatus()).biometric, false);
  await assert.rejects(d.unlockVaultWithBiometric(hw.biometric), isCode('locked'));
});

test('an entry for another vault id is no unlock, and a key that opens to another vault is refused', async () => {
  const { provider, b } = await pairedPair();
  const hw = fakeHardware();
  await b.enableBiometricUnlock(hw.biometric);
  await b.lockVault();
  const file = json(provider, 'keys/account.json');
  await put(provider, 'keys/account.json', JSON.parse(await accountFileOf(await b.accountKey(), { ...file, vaultId: '00'.repeat(16) })));
  assert.equal((await b.vaultStatus()).biometric, false);
  await assert.rejects(b.unlockVaultWithBiometric(hw.biometric), isCode('locked'));
  await put(provider, 'keys/account.json', file);
  const key = [...b.kv.keys()].find((k) => k.endsWith('biometric')) as string;
  const entry = b.kv.get(key) as string;
  b.kv.set(key, JSON.stringify({ ...JSON.parse(entry), format: 2 }));
  assert.equal((await b.vaultStatus()).biometric, false, 'an entry of another format');
  b.kv.set(key, entry);
  const liar: SyncBiometricKey = { seal: hw.biometric.seal, open: async () => crypto.getRandomValues(new Uint8Array(32)) };
  await assert.rejects(b.unlockVaultWithBiometric(liar), isCode('unreadable'));
  await assert.rejects(b.vaultKey(), isCode('locked'));
});

test('a passkey PRF output seals and opens the vault on the web, and another output does not', async () => {
  const { b } = await pairedPair();
  const secret = crypto.getRandomValues(new Uint8Array(32));
  const passkey = prfBiometricKey(async () => secret);
  await b.enableBiometricUnlock(passkey);
  await b.lockVault();
  await assert.rejects(b.unlockVaultWithBiometric(prfBiometricKey(async () => crypto.getRandomValues(new Uint8Array(32)))));
  await b.unlockVaultWithBiometric(passkey);
  assert.equal((await b.vaultKey()).length, 32);
  await assert.rejects(prfBiometricKey(async () => new Uint8Array(16)).seal(new Uint8Array(32)), TypeError);
  const one = await passkey.seal(new Uint8Array(32));
  const two = await passkey.seal(new Uint8Array(32));
  assert.notDeepEqual(one, two, 'every seal takes a fresh nonce');
});

test('setup writes the account file once, with its vault, and pairing keeps the vault key out of the key store', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider);
  await a.setUpAccountKey('Mac');
  assert.equal(a.writes.filter((n) => n === 'keys/account.json').length, 1);
  assert.equal(typeof json(provider, 'keys/account.json').vaultId, 'string');
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  await b.checkPairing();
  const vault = Buffer.from(await b.vaultKey());
  const stored = [...b.keyStore.keys.keys()];
  assert.equal(stored.length, 3, 'the account key, this device key and this device signing key');
  assert.equal(stored.filter((k) => k.startsWith('device:')).length, 1);
  assert.equal(stored.filter((k) => k.startsWith('sign:')).length, 1);
  assert.ok(![...b.keyStore.keys.values()].some((k) => Buffer.from(k).equals(vault)));
});

test('a PIN change keeps the retired field and is guarded by the file revision', async () => {
  const { provider, a } = await pairedPair();
  const file = json(provider, 'keys/account.json');
  await put(provider, 'keys/account.json', JSON.parse(await accountFileOf(await a.accountKey(), { ...file, retired: ['ab'.repeat(16)] })));
  const argon2id = async () => new Uint8Array(32).fill(1);
  await a.setVaultPin({ pin: '1', argon2id, params: { memoryKiB: 19_456, iterations: 2, parallelism: 1 } });
  assert.deepEqual(json(provider, 'keys/account.json').retired, ['ab'.repeat(16)]);
  // Another device's write lands after this device read the file, before it writes: setVaultPin reads it once.
  let reads = 0;
  let armed = false;
  const racing: SyncProvider = {
    ...provider,
    read: async (t, name) => {
      const file = await provider.read(t, name);
      if (armed && name === 'keys/account.json' && ++reads === 1) await put(provider, name, { ...json(provider, name), retired: [] });
      return file;
    },
  };
  const map = new Map<string, string>([...a.kv]);
  const twin = createSync({ provider: racing, kv: { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) }, keyStore: a.keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => 1_767_225_600_000 });
  await assert.rejects(twin.setVaultPin(null), isCode('locked'), 'a fresh instance starts locked');
  await twin.recoverAccountKey(await a.newRecoveryCode(), 'Mac');
  armed = true;
  await assert.rejects(twin.setVaultPin(null), isCode('conflict'));
});
