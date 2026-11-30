/** keepwell vault key: one key per account that opens every locked space, unlocked by a PIN or the recovery code. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { argon2id as hashWasm } from 'hash-wasm';
import { SYNC_PIN_PARAMS, SyncError, createLockedSpace, createSync, memoryKeyStore, memorySyncProvider, sealLockedSpace, unlockLockedSpace } from '../src/index.js';
import type { SyncArgon2id, SyncKv, SyncProvider } from '../src/index.js';
import { sealPin } from '../src/vault.js';

let argonCalls = 0;
const argon2id: SyncArgon2id = async ({ password, salt, memoryKiB, iterations, parallelism }) => {
  argonCalls++;
  return hashWasm({ password, salt, memorySize: memoryKiB, iterations, parallelism, hashLength: 32, outputType: 'binary' });
};
// The floor keeps the suite quick; the default is checked once below.
const params = { memoryKiB: 19_456, iterations: 2, parallelism: 1 };
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => Number.parseInt(x, 16));
const fromB64url = (s: string) => Uint8Array.from(Buffer.from(s, 'base64url'));
const json = (provider: ReturnType<typeof memorySyncProvider>, name: string) => JSON.parse(Buffer.from(provider.files.get(name)?.bytes ?? new Uint8Array()).toString());
const put = (provider: ReturnType<typeof memorySyncProvider>, name: string, value: unknown) =>
  provider.write('t', name, new TextEncoder().encode(JSON.stringify(value)), provider.files.get(name)?.rev ?? null, 1);
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;

async function device(provider: SyncProvider) {
  const map = new Map<string, string>();
  const kv: SyncKv = { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
  const keyStore = memoryKeyStore();
  const sync = createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => 1_767_225_600_000 });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return Object.assign(sync, { kv: map, keyStore });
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

test('setup leaves the vault open, and the vault key never reaches the folder or kv in the clear', async () => {
  const { provider, a } = await pairedPair();
  assert.deepEqual(await a.vaultStatus(), { unlocked: true, pin: false, biometric: false });
  const key = await a.vaultKey();
  assert.equal(key.length, 32);
  key.fill(0);
  assert.notDeepEqual(await a.vaultKey(), key, 'the caller gets a copy');
  const copy = await a.vaultKey();
  await a.setVaultPin({ pin: '2580', argon2id, params });
  const forms = [Buffer.from(copy).toString('hex'), Buffer.from(copy).toString('base64url'), Buffer.from(copy).toString('base64')];
  const stored = [...[...provider.files.values()].map((f) => Buffer.from(f.bytes).toString('latin1')), ...a.kv.values()];
  for (const form of forms) assert.ok(!stored.some((s) => s.includes(form)), `found ${form}`);
  assert.ok(!stored.some((s) => Buffer.from(s, 'latin1').includes(Buffer.from(copy))));
  assert.ok(![...a.keyStore.keys.values()].some((k) => Buffer.from(k).equals(Buffer.from(copy))), 'the key store holds the account key only');
});

test('pairing hands over the vault key, so a new device starts unlocked with no PIN', async () => {
  const { a, b } = await pairedPair();
  assert.deepEqual(await b.vaultStatus(), { unlocked: true, pin: false, biometric: false });
  assert.deepEqual(await b.vaultKey(), await a.vaultKey());
});

test('approving a pairing needs the vault unlocked', async () => {
  const { provider, a } = await pairedPair();
  await a.lockVault();
  const c = await device(provider);
  const { code } = await c.requestPairing('Phone');
  await assert.rejects(a.approvePairing(code), isCode('locked'));
  assert.equal(await c.checkPairing(), 'waiting');
});

test('a device whose vault locked again opens it with the PIN', async () => {
  const { a, b } = await pairedPair();
  await b.lockVault();
  assert.deepEqual(await b.vaultStatus(), { unlocked: false, pin: false, biometric: false });
  await assert.rejects(b.vaultKey(), isCode('locked'));
  await assert.rejects(b.unlockVault('2580', { argon2id }), isCode('locked'), 'no PIN set yet');
  await assert.rejects(b.setVaultPin({ pin: '2580', argon2id, params }), isCode('locked'), 'setting a PIN needs the vault open');
  await a.setVaultPin({ pin: '2580', argon2id, params });
  assert.deepEqual(await b.vaultStatus(), { unlocked: false, pin: true, biometric: false });
  await assert.rejects(b.unlockVault('2581', { argon2id }), isCode('wrong-code'));
  await b.unlockVault('2580', { argon2id });
  assert.deepEqual(await b.vaultKey(), await a.vaultKey());
  await b.lockVault();
  await assert.rejects(b.vaultKey(), isCode('locked'));
});

test('a locked space made on one device opens on another once its vault is unlocked', async () => {
  const { a, b } = await pairedPair();
  await a.setVaultPin({ pin: '2580', argon2id, params });
  const space = await createLockedSpace({ accountKey: await a.accountKey(), vaultKey: await a.vaultKey(), spaceId: 's' });
  const { bytes } = await sealLockedSpace(space, { name: 'Taxes', card: {}, body: new TextEncoder().encode('secret') });
  await b.unlockVault('2580', { argon2id });
  const open = await unlockLockedSpace(bytes, { accountKey: await b.accountKey(), vaultKey: await b.vaultKey() });
  assert.equal(Buffer.from(open.body).toString(), 'secret');
});

test('changing the PIN refuses the old one, and removing it leaves only the recovery code', async () => {
  const { provider, a, b, recovery } = await pairedPair();
  await a.setVaultPin({ pin: '2580', argon2id, params });
  await a.setVaultPin({ pin: '9999', argon2id, params });
  await assert.rejects(b.unlockVault('2580', { argon2id }), isCode('wrong-code'));
  await b.unlockVault('9999', { argon2id });
  await a.setVaultPin(null);
  assert.equal(json(provider, 'keys/account.json').pin, null);
  assert.deepEqual(await b.vaultStatus(), { unlocked: true, pin: false, biometric: false });
  const c = await device(provider);
  await c.recoverAccountKey(recovery, 'Phone');
  assert.deepEqual(await c.vaultKey(), await a.vaultKey(), 'the recovery code opens the vault with no device and no PIN');
});

test('a new recovery code needs the vault open, and carries the vault key', async () => {
  const { provider, a, b } = await pairedPair();
  await b.lockVault();
  await assert.rejects(b.newRecoveryCode(), isCode('locked'));
  const fresh = await a.newRecoveryCode();
  const c = await device(provider);
  await c.recoverAccountKey(fresh, 'Phone');
  assert.deepEqual(await c.vaultKey(), await a.vaultKey());
});

test('the PIN is compared after Unicode normalization, and runs Argon2id once per unlock', async () => {
  const { a, b } = await pairedPair();
  await a.setVaultPin({ pin: 'café', argon2id, params });
  const before = argonCalls;
  await b.unlockVault('café', { argon2id });
  assert.equal(argonCalls, before + 1);
});

test('PIN work factors default to 64 MiB, 3 passes and 1 lane, and are checked both ways', async () => {
  const { provider, a, b } = await pairedPair();
  assert.deepEqual(SYNC_PIN_PARAMS, { memoryKiB: 65_536, iterations: 3, parallelism: 1 });
  await a.setVaultPin({ pin: '1', argon2id });
  const { kdf } = json(provider, 'keys/account.json').pin;
  assert.deepEqual({ memoryKiB: kdf.memoryKiB, iterations: kdf.iterations, parallelism: kdf.parallelism }, SYNC_PIN_PARAMS);
  await assert.rejects(a.setVaultPin({ pin: '1', argon2id, params: { ...params, memoryKiB: 1024 } }), TypeError);
  await assert.rejects(a.setVaultPin({ pin: '1', argon2id, params: { ...params, iterations: 11 } }), TypeError);
  const file = json(provider, 'keys/account.json');
  await put(provider, 'keys/account.json', { ...file, pin: { ...file.pin, kdf: { ...kdf, parallelism: 5 } } });
  await assert.rejects(b.unlockVault('1', { argon2id }), isCode('unreadable'));
  await put(provider, 'keys/account.json', { ...file, vaultId: undefined });
  await assert.rejects(b.unlockVault('1', { argon2id }), isCode('unreadable'), 'an account file with no vault');
});

interface Vectors {
  accountKey: string;
  keyId: string;
  vaultKey: string;
  vaultId: string;
  pin: string;
  pinDecomposed: string;
  wrongPin: string;
  salt: string;
  nonce: string;
  params: { memoryKiB: number; iterations: number; parallelism: number };
  file: { pin: Record<string, unknown> } & Record<string, unknown>;
  negative: { why: string; code: string; file: Record<string, unknown> }[];
}
const vectors = JSON.parse(readFileSync(new URL('./vectors/vault.json', import.meta.url), 'utf8')) as Vectors;

test('vault files match the spec vectors, and every negative vector is refused for its reason', async () => {
  const accountKey = fromHex(vectors.accountKey);
  const vaultKey = fromHex(vectors.vaultKey);
  const wrap = await sealPin({ vaultKey, accountKey, keyId: vectors.keyId, pin: vectors.pin, argon2id, params: vectors.params, salt: fromHex(vectors.salt), nonce: fromHex(vectors.nonce) });
  assert.deepEqual(wrap, vectors.file.pin);
  assert.equal(fromB64url(wrap.sealed).length, 48);
  const provider = memorySyncProvider();
  const d = await device(provider);
  await d.keyStore.set(vectors.keyId, accountKey);
  await put(provider, 'keys/account.json', vectors.file);
  await assert.rejects(d.unlockVault(vectors.wrongPin, { argon2id }), isCode('wrong-code'));
  await d.unlockVault(vectors.pinDecomposed, { argon2id });
  assert.deepEqual(await d.vaultKey(), vaultKey);
  await d.lockVault();
  for (const v of vectors.negative) {
    await put(provider, 'keys/account.json', v.file);
    await assert.rejects(d.unlockVault(vectors.pin, { argon2id }), isCode(v.code), v.why);
  }
});
