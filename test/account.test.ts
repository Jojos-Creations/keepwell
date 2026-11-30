/** keepwell account key: setup, recovery, and pairing that someone holding the folder cannot subvert. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SyncError, createSync, dropbox, googleDrive, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { SyncKv, SyncProvider } from '../src/index.js';
import { accountFileOf, fromBase32, keyIdOf, openGrant, requestIdOf, sealGrant, sealRecovery, toBase32 } from '../src/account.js';

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;

async function device(provider: SyncProvider, clock = { t: 1_767_225_600_000 }) {
  const kv = memoryKv();
  const keyStore = memoryKeyStore();
  const sync = createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return Object.assign(sync, { kv, keyStore });
}

const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const json = (provider: ReturnType<typeof memorySyncProvider>, name: string) => JSON.parse(Buffer.from(provider.files.get(name)?.bytes ?? new Uint8Array()).toString());
const put = (provider: ReturnType<typeof memorySyncProvider>, name: string, value: unknown) =>
  provider.write('t', name, new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value)), provider.files.get(name)?.rev ?? null, 1);
const names = (provider: ReturnType<typeof memorySyncProvider>, under: string) => [...provider.files.keys()].filter((n) => n.startsWith(under)).sort();
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => Number.parseInt(x, 16));
const fromB64url = (s: string) => Uint8Array.from(Buffer.from(s, 'base64url'));
const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');
/** The request id a pairing code carries, which names its files. */
const requestOf = (code: string) => Buffer.from(fromBase32(code, 24)?.slice(0, 8) ?? []).toString('hex');

async function paired(provider = memorySyncProvider(), clock = { t: 1_767_225_600_000 }) {
  const a = await device(provider, clock);
  const recovery = await a.setUpAccountKey('Mac');
  return { provider, clock, a, recovery };
}

test('the first device sets up the key, and a second setup is refused without keeping a key', async () => {
  const { provider, a, recovery } = await paired();
  assert.match(recovery, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{1,4}){6}$/);
  assert.equal(await a.keyStatus(), 'paired');
  const b = await device(provider);
  assert.equal(await b.keyStatus(), 'unpaired');
  await assert.rejects(b.setUpAccountKey('iPad'), isCode('already-set-up'));
  assert.equal(b.keyStore.keys.size, 0);
  assert.equal(await (await device(memorySyncProvider())).keyStatus(), 'unset');
  assert.deepEqual(names(provider, 'keys/'), ['keys/account.json', 'keys/recovery.sealed']);
  assert.equal(names(provider, 'devices/').length, 1);
});

test('the account key never reaches the folder or kv in the clear', async () => {
  const { provider, a } = await paired();
  const key = await a.accountKey();
  const forms = [Buffer.from(key).toString('hex'), b64url(key), Buffer.from(key).toString('base64')];
  const stored = [...[...provider.files.values()].map((f) => Buffer.from(f.bytes).toString()), ...a.kv.map.values()];
  for (const form of forms) assert.ok(!stored.some((s) => s.includes(form)), `found ${form}`);
  assert.ok(!stored.some((s) => Buffer.from(s).includes(Buffer.from(key))));
});

test('a device pairs from a code approved on a paired device, and both hold one key', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const { code, expiresAt } = await b.requestPairing('iPad');
  assert.equal(code.replace(/-/g, '').length, 39);
  assert.equal(expiresAt, 1_767_225_600_000 + 600_000);
  assert.equal(await b.checkPairing(), 'waiting');
  assert.deepEqual(await a.approvePairing(code), { deviceName: 'iPad' });
  assert.equal(await b.checkPairing(), 'paired');
  assert.deepEqual(await b.accountKey(), await a.accountKey());
  assert.equal(await b.keyStatus(), 'paired');
  assert.deepEqual(names(provider, 'pairing/'), [], 'the request and grant are cleaned up');
  assert.equal(names(provider, 'devices/').length, 2);
  await assert.rejects(b.checkPairing(), isCode('expired'), 'nothing is pending once paired');
});

test('a pairing request the folder holder damaged is refused as one that does not match the code', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  const name = `pairing/${requestOf(code)}.req`;
  const real = json(provider, name);
  for (const damaged of ['null', '[]', { ...real, mac: '*** not base64' }, { ...real, devicePub: '*** not base64' }]) {
    await put(provider, name, damaged);
    await assert.rejects(a.approvePairing(code), isCode('wrong-code'), JSON.stringify(damaged).slice(0, 40));
  }
  await put(provider, name, real);
  assert.deepEqual(await a.approvePairing(code), { deviceName: 'iPad' });
});

const requestText = (provider: ReturnType<typeof memorySyncProvider>, code: string) => Buffer.from(provider.files.get(`pairing/${requestOf(code)}.req`)?.bytes ?? new Uint8Array()).toString();
const pairingMac = async (secret: Uint8Array, ...parts: (string | number)[]) => {
  const key = await crypto.subtle.importKey('raw', await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: new TextEncoder().encode('keepwell pair v1 mac') }, await crypto.subtle.importKey('raw', new Uint8Array(secret), 'HKDF', false, ['deriveBits']), 256), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const lp = Buffer.concat(parts.map((p) => Buffer.from(String(p))).flatMap((b) => [Buffer.from(new Uint8Array(new Uint32Array([b.length]).buffer).reverse()), b]));
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, lp)));
};

test('a request that seals the device name shows the folder no name, and the approver and the roster still get it', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const { code } = await b.requestPairing('Joe\'s secret iPad', { sealName: true });
  const text = requestText(provider, code);
  assert.ok(!text.includes('iPad') && !text.includes('secret'), 'the name is not in the request');
  const req = JSON.parse(text);
  assert.equal(req.deviceName, 'Device');
  assert.equal(typeof req.sealedName, 'string');
  assert.deepEqual(await a.approvePairing(code), { deviceName: "Joe's secret iPad" });
  assert.equal(await b.checkPairing(), 'paired');
  assert.deepEqual((await a.devices()).map((d) => d.name).sort(), ["Joe's secret iPad", 'Mac']);
});

test('a request keeps the device name in the clear unless the caller asks to seal it', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  const req = JSON.parse(requestText(provider, code));
  assert.equal(req.deviceName, 'iPad');
  assert.equal('sealedName' in req, false);
  assert.deepEqual(await a.approvePairing(code), { deviceName: 'iPad' });
});

test('a sealed request is one an older approver still checks: format 2, a string name, and a MAC over the stand-in', async () => {
  const { provider } = await paired();
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad', { sealName: true });
  const req = JSON.parse(requestText(provider, code));
  const secret = (fromBase32(code, 24) as Uint8Array).slice(8);
  assert.equal(req.format, 2);
  assert.equal(req.mac, await pairingMac(secret, 'request', req.requestId, req.devicePub, req.deviceName, req.createdAt));
  assert.equal(await requestIdOf(fromB64url(req.devicePub)), req.requestId);
});

test('a sealed name that does not open leaves the stand-in, and pairing still goes through', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const one = await b.requestPairing('iPad', { sealName: true });
  const path = `pairing/${requestOf(one.code)}.req`;
  const original = json(provider, path);
  await put(provider, path, { ...original, sealedName: b64url(new Uint8Array(40).fill(7)) });
  assert.deepEqual(await a.approvePairing(one.code), { deviceName: 'Device' }, 'garbage from the folder');
  assert.equal(await b.checkPairing(), 'paired');

  const c = await device(provider);
  const two = await c.requestPairing('Phone', { sealName: true });
  const other = JSON.parse(requestText(provider, two.code));
  const d = await device(provider);
  const three = await d.requestPairing('Watch', { sealName: true });
  const target = `pairing/${requestOf(three.code)}.req`;
  await put(provider, target, { ...json(provider, target), sealedName: other.sealedName });
  assert.deepEqual(await a.approvePairing(three.code), { deviceName: 'Device' }, "another request's sealed name is bound to that request");
});

test('the stand-in name is under the MAC even when a sealed name rides beside it', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad', { sealName: true });
  const path = `pairing/${requestOf(code)}.req`;
  await put(provider, path, { ...json(provider, path), deviceName: 'Evil' });
  await assert.rejects(a.approvePairing(code), isCode('wrong-code'));
});

test('a request with a sealed name that is not valid text is shown as the stand-in', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad', { sealName: true });
  const path = `pairing/${requestOf(code)}.req`;
  const secret = (fromBase32(code, 24) as Uint8Array).slice(8);
  const req = json(provider, path);
  const key = await crypto.subtle.importKey('raw', await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: new TextEncoder().encode('keepwell pair v1 name') }, await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']), 256), 'AES-GCM', false, ['encrypt']);
  const lp = (...parts: (string | number)[]) => Buffer.concat(parts.map((p) => Buffer.from(String(p))).flatMap((x) => [Buffer.from(new Uint8Array(new Uint32Array([x.length]).buffer).reverse()), x]));
  const nonce = new Uint8Array(12);
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: lp('request name', 1, req.requestId, req.devicePub, req.createdAt) }, key, new Uint8Array([0xff, 0xfe])));
  await put(provider, path, { ...req, sealedName: b64url(new Uint8Array([...nonce, ...box])) });
  assert.deepEqual(await a.approvePairing(code), { deviceName: 'Device' });
});

test('a second request replaces the first, in memory and in the folder', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const first = await b.requestPairing('iPad');
  const second = await b.requestPairing('iPad');
  assert.deepEqual(names(provider, 'pairing/'), [`pairing/${requestOf(second.code)}.req`]);
  await assert.rejects(a.approvePairing(first.code), isCode('expired'));
  await a.approvePairing(second.code);
  assert.equal(await b.checkPairing(), 'paired');
});

test('a code typed loosely still approves: lowercase, spaces, and I, L, O for 1, 1, 0', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  const loose = code.toLowerCase().replace(/-/g, ' ').replace(/1/g, 'l').replace(/0/g, 'o');
  await a.approvePairing(loose);
  assert.equal(await b.checkPairing(), 'paired');
});

test('a public key swapped into the request by whoever holds the folder is refused', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  const path = `pairing/${requestOf(code)}.req`;
  const attacker = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const swapped = { ...json(provider, path), devicePub: b64url(new Uint8Array(await crypto.subtle.exportKey('raw', attacker.publicKey))) };
  await put(provider, path, swapped);
  await assert.rejects(a.approvePairing(code), isCode('wrong-code'));
  assert.deepEqual(names(provider, 'pairing/'), [path], 'no grant was written');
  await put(provider, path, { ...json(provider, path), deviceName: 'Evil' });
  await assert.rejects(a.approvePairing(code), isCode('wrong-code'), 'the name is covered by the MAC too');
});

test('someone who saw the code and re-signs a swapped key is refused, since the key no longer hashes to the id', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  const path = `pairing/${requestOf(code)}.req`;
  const secret = (fromBase32(code, 24) as Uint8Array).slice(8);
  const attacker = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', attacker.publicKey));
  const req = { ...json(provider, path), devicePub: b64url(pub) };
  const macKey = await crypto.subtle.importKey('raw', await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: new TextEncoder().encode('keepwell pair v1 mac') }, await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']), 256), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const lp = (...parts: (string | number)[]) => Buffer.concat(parts.map((p) => Buffer.from(String(p))).flatMap((b) => [Buffer.from(new Uint8Array(new Uint32Array([b.length]).buffer).reverse()), b]));
  const mac = b64url(new Uint8Array(await crypto.subtle.sign('HMAC', macKey, lp('request', req.requestId, req.devicePub, req.deviceName, req.createdAt))));
  await put(provider, path, { ...req, mac });
  await assert.rejects(a.approvePairing(code), isCode('wrong-code'));
  assert.deepEqual(names(provider, 'pairing/'), [path], 'no grant was written');
  assert.notEqual(await requestIdOf(pub), requestOf(code));
});

test("a grant of the folder holder's own key is refused, and the real grant after it still pairs", async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  const requestId = requestOf(code);
  const req = json(provider, `pairing/${requestId}.req`);
  // The attacker reads the device's public key from the folder and seals a key of their own to it, without the code.
  const theirs = crypto.getRandomValues(new Uint8Array(32));
  const eph = (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
  await put(provider, `pairing/${requestId}.grant`, await sealGrant(theirs, crypto.getRandomValues(new Uint8Array(32)), requestId, new Uint8Array(16), fromB64url(req.devicePub), eph));
  await assert.rejects(b.checkPairing(), isCode('wrong-code'));
  assert.equal(b.keyStore.keys.size, 0);
  await a.approvePairing(code);
  assert.equal(await b.checkPairing(), 'paired');
  assert.deepEqual(await b.accountKey(), await a.accountKey());
});

test('a grant made for one request does not pair another', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const c = await device(provider);
  const first = await b.requestPairing('iPad');
  const second = await c.requestPairing('Phone');
  await a.approvePairing(first.code);
  await put(provider, `pairing/${requestOf(second.code)}.grant`, json(provider, `pairing/${requestOf(first.code)}.grant`));
  await assert.rejects(c.checkPairing(), isCode('wrong-code'));
  assert.equal(c.keyStore.keys.size, 0);
});

test('a granted key that is not the account key is refused', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  await put(provider, 'keys/account.json', { format: 1, keyId: '00'.repeat(16), retired: [] });
  await assert.rejects(b.checkPairing(), isCode('wrong-code'));
  assert.equal(b.keyStore.keys.size, 0);
});

test("a granted vault key that is not the account's is refused", async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  const file = json(provider, 'keys/account.json');
  const key = await a.accountKey();
  await put(provider, 'keys/account.json', { ...file, vaultId: '00'.repeat(16) });
  await assert.rejects(b.checkPairing(), isCode('unreadable'), 'an account file edited without the key');
  await put(provider, 'keys/account.json', await accountFileOf(key, { ...file, vaultId: '00'.repeat(16) }));
  await assert.rejects(b.checkPairing(), isCode('wrong-code'), 'a signed account file naming another vault');
  assert.equal(b.keyStore.keys.size, 0);
});

test('a device that holds the key reads a missing, foreign or edited account file as changed, never as unset', async () => {
  const { provider, a } = await paired();
  const file = provider.files.get('keys/account.json')?.bytes as Uint8Array;
  await provider.remove('t', 'keys/account.json');
  assert.equal(await a.keyStatus(), 'changed');
  assert.equal(await (await device(provider)).keyStatus(), 'unset', 'a device that never paired cannot tell');
  await assert.rejects(a.setUpAccountKey('Mac'), isCode('already-set-up'));
  const other = await paired();
  await put(provider, 'keys/account.json', Buffer.from(other.provider.files.get('keys/account.json')?.bytes as Uint8Array).toString());
  assert.equal(await a.keyStatus(), 'changed', 'another account');
  await put(provider, 'keys/account.json', { ...JSON.parse(Buffer.from(file).toString()), retired: ['ab'.repeat(16)] });
  assert.equal(await a.keyStatus(), 'changed', 'retired edited');
  await assert.rejects(a.vaultKey(), isCode('unreadable'));
  await assert.rejects(a.newRecoveryCode(), isCode('unreadable'));
  await put(provider, 'keys/account.json', { ...JSON.parse(Buffer.from(file).toString()), mac: undefined });
  assert.equal(await a.keyStatus(), 'changed', 'no MAC');
  await put(provider, 'keys/account.json', 'not json');
  assert.equal(await a.keyStatus(), 'changed', 'not JSON');
  for (const text of ['null', '[]', '7']) {
    await put(provider, 'keys/account.json', text);
    assert.equal(await a.keyStatus(), 'changed', `${text} for the account`);
    await assert.rejects(a.devices(), isCode('unreadable'), `${text} for the account`);
  }
  await put(provider, 'keys/account.json', { ...JSON.parse(Buffer.from(file).toString()), mac: '*** not base64' });
  assert.equal(await a.keyStatus(), 'changed', 'a MAC that is not base64');
  await assert.rejects(a.devices(), isCode('unreadable'), 'a MAC that is not base64');
  await put(provider, 'keys/account.json', Buffer.from(file).toString());
  assert.equal(await a.keyStatus(), 'paired');
  // The way out is the host forgetting the key it holds; then the folder may be set up afresh.
  await provider.remove('t', 'keys/account.json');
  for (const id of [...a.keyStore.keys.keys()]) await a.keyStore.delete(id);
  assert.equal(await a.keyStatus(), 'unset');
  await a.setUpAccountKey('Mac');
  assert.equal(await a.keyStatus(), 'paired');
});

test('a recovery file that opens is still refused when the account file was edited, or holds another vault', async () => {
  const { provider, a, recovery } = await paired();
  const key = await a.accountKey();
  const file = json(provider, 'keys/account.json');
  await put(provider, 'keys/account.json', { ...file, retired: ['ab'.repeat(16)] });
  const b = await device(provider);
  await assert.rejects(b.recoverAccountKey(recovery, 'iPad'), isCode('unreadable'));
  // Signed text with a number where a key id belongs is refused by its shape, not only by its MAC.
  await put(provider, 'keys/account.json', { ...JSON.parse(await accountFileOf(key, { ...file, retired: ['1'] })), retired: [1] });
  await assert.rejects(b.recoverAccountKey(recovery, 'iPad'), isCode('unreadable'), 'a retired entry that is not a string');
  await put(provider, 'keys/account.json', file);
  // An old recovery file restored from history: a sound seal of this account key beside a vault key it no longer has.
  const code = crypto.getRandomValues(new Uint8Array(16));
  await put(provider, 'keys/recovery.sealed', await sealRecovery(key, crypto.getRandomValues(new Uint8Array(32)), code, new Uint8Array(12)));
  await assert.rejects(b.recoverAccountKey(toBase32(code), 'iPad'), isCode('wrong-code'), 'a mixed file');
  assert.equal(b.keyStore.keys.size, 0);
});

test('a device that paired, not set up, also notices its account file going missing', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  await b.checkPairing();
  await provider.remove('t', 'keys/account.json');
  assert.equal(await b.keyStatus(), 'changed');
});

test('a code with one character changed does not approve', async () => {
  const { provider, a } = await paired();
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  const last = code.at(-1) === '0' ? '2' : '0';
  await assert.rejects(a.approvePairing(code.slice(0, -1) + last), isCode('wrong-code'));
  await assert.rejects(a.approvePairing(code.slice(0, -2)), isCode('wrong-code'), 'too short');
  await assert.rejects(a.approvePairing(`U${code.slice(1)}`), isCode('wrong-code'), 'U is not in the alphabet');
});

test('a request older than ten minutes is refused by the approver and given up by the requester', async () => {
  const { provider, a, clock } = await paired();
  const b = await device(provider, clock);
  const { code } = await b.requestPairing('iPad');
  clock.t += 600_001;
  await assert.rejects(a.approvePairing(code), isCode('expired'));
  await assert.rejects(b.checkPairing(), isCode('expired'));
  assert.deepEqual(names(provider, 'pairing/'), [], 'the stale request is removed');
  await assert.rejects(a.approvePairing(code), isCode('expired'), 'a request that is gone');
});

test('only a paired device can approve, and an unset account cannot be approved from', async () => {
  const { provider } = await paired();
  const b = await device(provider);
  const c = await device(provider);
  const { code } = await c.requestPairing('Phone');
  await assert.rejects(b.approvePairing(code), isCode('not-paired'));
  await assert.rejects(b.accountKey(), isCode('not-paired'));
  await assert.rejects(b.newRecoveryCode(), isCode('not-paired'));
});

test('two devices making a new recovery code at once: the second is refused, and the first code works', async () => {
  const { provider, a, recovery } = await paired();
  let first = '';
  // Device a makes its code between device b reading the recovery file and writing it.
  const raced: SyncProvider = {
    ...provider,
    read: async (token, name) => {
      const file = await provider.read(token, name);
      if (name === 'keys/recovery.sealed' && first === '') first = await a.newRecoveryCode();
      return file;
    },
  };
  const b = await device(raced);
  await b.recoverAccountKey(recovery, 'iPad');
  first = '';
  await assert.rejects(b.newRecoveryCode(), isCode('conflict'));
  assert.notEqual(first, '');
  const c = await device(provider);
  await c.recoverAccountKey(first, 'Phone');
  assert.deepEqual(await c.accountKey(), await a.accountKey());
});

test('the recovery code brings the key back, and a new code retires the old one', async () => {
  const { provider, a, recovery } = await paired();
  const b = await device(provider);
  await assert.rejects(b.recoverAccountKey(recovery.replace(/^./, (c) => (c === '0' ? '2' : '0')), 'iPad'), isCode('wrong-code'));
  await assert.rejects(b.recoverAccountKey('short', 'iPad'), isCode('wrong-code'));
  await b.recoverAccountKey(recovery.toLowerCase(), 'iPad');
  assert.deepEqual(await b.accountKey(), await a.accountKey());
  const fresh = await b.newRecoveryCode();
  assert.notEqual(fresh, recovery);
  const c = await device(provider);
  await assert.rejects(c.recoverAccountKey(recovery, 'Phone'), isCode('wrong-code'));
  await c.recoverAccountKey(fresh, 'Phone');
  assert.deepEqual(await c.accountKey(), await a.accountKey());
  await assert.rejects((await device(memorySyncProvider())).recoverAccountKey(fresh, 'x'), isCode('not-paired'), 'no account key to recover');
});

test('a key in the store under the right id but with other bytes does not count as paired', async () => {
  const { a } = await paired();
  const [keyId] = [...a.keyStore.keys.keys()];
  await a.keyStore.set(keyId as string, new Uint8Array(32));
  assert.equal(await a.keyStatus(), 'unpaired');
});

test('the account files go to the account folder, not the app folder', async () => {
  const account = memorySyncProvider();
  const app: SyncProvider = { ...memorySyncProvider(), account };
  const a = await device(app);
  await a.setUpAccountKey('Mac');
  assert.deepEqual(names(account, 'keys/'), ['keys/account.json', 'keys/recovery.sealed']);
  assert.equal(names(account, 'devices/').length, 1);
});

test('a Sync without a key store refuses the account key calls', async () => {
  const sync = createSync({ provider: memorySyncProvider(), kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  await sync.setUpAccountKey('x').then(
    () => assert.fail('resolved'),
    (e: unknown) => assert.ok(e instanceof TypeError),
  );
});

test('an app folder provider reaches the account folder for keys, on Dropbox and Drive', async () => {
  const seen: string[] = [];
  const fetchFn = (async (_url: string | URL | Request, init: RequestInit = {}) => {
    seen.push(new Headers(init.headers).get('dropbox-api-arg') ?? '');
    return Response.json({ rev: 'r' });
  }) as typeof fetch;
  const app = dropbox({ clientId: 'k', folder: 'player', fetch: fetchFn });
  await app.account?.write('t', 'keys/account.json', new Uint8Array([1]), null, 0);
  assert.equal(JSON.parse(seen[0] ?? '{}').path, '/keys/account.json');
  assert.equal(dropbox({ clientId: 'k' }).account, undefined);
  assert.equal(googleDrive({ clientId: 'k', clientSecret: 's', folder: 'player' }).account?.id, 'google-drive');
  assert.equal(googleDrive({ clientId: 'k', clientSecret: 's' }).account, undefined);
});

interface Vectors {
  base32: { hex: string; code: string }[];
  base32Invalid: { code: string; bytes: number; why: string }[];
  accountKey: string;
  keyId: string;
  vaultKey: string;
  vaultId: string;
  accountFile: { file: AccountJson; withPin: AccountJson; withRetired: AccountJson; negative: { why: string; file: Record<string, unknown> }[] };
  recovery: { code: string; nonce: string; file: Record<string, unknown>; wrongCode: string; wrongKeyFile: Record<string, unknown>; wrongVaultFile: Record<string, unknown>; accountKeyOnlyFile: Record<string, unknown> };
  pairing: {
    requestId: string;
    secret: string;
    code: string;
    device: JsonWebKey;
    ephemeral: JsonWebKey;
    nonce: string;
    request: Record<string, unknown> & { createdAt: number };
    grant: Record<string, unknown>;
    negative: Record<string, Record<string, unknown>>;
  };
}
type AccountJson = Parameters<typeof accountFileOf>[1] & Record<string, unknown>;
const vectors = JSON.parse(readFileSync(new URL('./vectors/account.json', import.meta.url), 'utf8')) as Vectors;

test('account files match the spec vectors, and a paired device refuses every edited one', async () => {
  const key = fromHex(vectors.accountKey);
  const { file, withPin, withRetired, negative } = vectors.accountFile;
  for (const f of [file, withPin, withRetired]) assert.deepEqual(JSON.parse(await accountFileOf(key, f)), f);
  const provider = memorySyncProvider();
  const d = await device(provider);
  await d.keyStore.set(vectors.keyId, key);
  await d.kv.set('sync:memory:held', vectors.keyId);
  await put(provider, 'keys/account.json', file);
  assert.equal(await d.keyStatus(), 'paired');
  for (const v of negative) {
    await put(provider, 'keys/account.json', v.file);
    assert.equal(await d.keyStatus(), 'changed', v.why);
    await assert.rejects(d.accountKey(), isCode('unreadable'), v.why);
  }
});

test('codes, key ids and recovery files match the spec vectors that ports test against', async () => {
  for (const v of vectors.base32) {
    assert.equal(toBase32(fromHex(v.hex)), v.code);
    assert.deepEqual(fromBase32(v.code, v.hex.length / 2), fromHex(v.hex));
  }
  for (const v of vectors.base32Invalid) assert.equal(fromBase32(v.code, v.bytes), null, v.why);
  const key = fromHex(vectors.accountKey);
  assert.equal(await keyIdOf(key), vectors.keyId);
  const vault = fromHex(vectors.vaultKey);
  const { code, nonce, file, wrongCode, wrongKeyFile, wrongVaultFile, accountKeyOnlyFile } = vectors.recovery;
  assert.deepEqual(JSON.parse(await sealRecovery(key, vault, fromBase32(code, 16) as Uint8Array, fromHex(nonce))), file);
  const provider = memorySyncProvider();
  const d = await device(provider);
  await put(provider, 'keys/account.json', await accountFileOf(key, { keyId: vectors.keyId, vaultId: vectors.vaultId, pin: null, retired: [] }));
  await put(provider, 'keys/recovery.sealed', file);
  await assert.rejects(d.recoverAccountKey(wrongCode, 'x'), isCode('wrong-code'));
  await put(provider, 'keys/recovery.sealed', wrongKeyFile);
  await assert.rejects(d.recoverAccountKey(code, 'x'), isCode('wrong-code'), 'a key whose id is not the account key id');
  await put(provider, 'keys/recovery.sealed', wrongVaultFile);
  await assert.rejects(d.recoverAccountKey(code, 'x'), isCode('wrong-code'), 'a vault key whose id is not the file vault id');
  await put(provider, 'keys/recovery.sealed', accountKeyOnlyFile);
  await assert.rejects(d.recoverAccountKey(code, 'x'), isCode('wrong-code'), 'no vault key');
  await put(provider, 'keys/recovery.sealed', { ...file, format: 2 });
  await assert.rejects(d.recoverAccountKey(code, 'x'), isCode('update-needed'), 'a format newer than this build reads');
  await put(provider, 'keys/recovery.sealed', { ...file, format: 0 });
  await assert.rejects(d.recoverAccountKey(code, 'x'), isCode('wrong-code'), 'a format that is no version at all');
  await put(provider, 'keys/recovery.sealed', file);
  await d.recoverAccountKey(code, 'x');
  assert.deepEqual(await d.accountKey(), key);
  assert.deepEqual(await d.vaultKey(), vault, 'recovery opens the vault too');
});

test('pairing requests and grants match the spec vectors, and every negative vector is refused', async () => {
  const p = vectors.pairing;
  const key = fromHex(vectors.accountKey);
  const secret = fromHex(p.secret);
  assert.equal(p.code.replace(/-/g, ''), toBase32(new Uint8Array([...fromHex(p.requestId), ...secret])));
  assert.equal(await requestIdOf(fromB64url(p.request.devicePub as string)), p.requestId);
  const importPair = async (jwk: JsonWebKey): Promise<CryptoKeyPair> => ({
    privateKey: await crypto.subtle.importKey('jwk', jwk, { name: 'X25519' }, false, ['deriveBits']),
    publicKey: await crypto.subtle.importKey('raw', fromB64url(jwk.x as string), { name: 'X25519' }, true, []),
  });
  const eph = await importPair(p.ephemeral);
  const dev = await importPair(p.device);
  const vault = fromHex(vectors.vaultKey);
  assert.deepEqual(JSON.parse(await sealGrant(key, vault, p.requestId, secret, fromB64url(p.device.x as string), eph)), p.grant);
  assert.deepEqual(await openGrant(JSON.stringify(p.grant), p.requestId, secret, dev.privateKey), { key, vaultKey: vault });
  for (const [label, bad] of Object.entries(p.negative)) assert.equal(await openGrant(JSON.stringify(bad), p.requestId, secret, dev.privateKey), null, label);
  // The vector request, written where a port's device would write it, is approved with the vector code.
  const clock = { t: p.request.createdAt };
  const { provider, a } = await paired(memorySyncProvider(), clock);
  await put(provider, `pairing/${p.requestId}.req`, p.request);
  assert.deepEqual(await a.approvePairing(p.code), { deviceName: p.request.deviceName });
  await put(provider, `pairing/${p.requestId}.req`, { ...p.request, createdAt: p.request.createdAt + 1 });
  await assert.rejects(a.approvePairing(p.code), isCode('wrong-code'), 'the time is covered by the MAC');
});

test('an invite request seals the device name the same way', async () => {
  const { provider, a, clock } = await paired();
  const b = await device(provider, clock);
  const invite = await a.startInvite('ABCDEFGHJK');
  await b.requestPairing('Phone', { invite: invite.code, sealName: true });
  const path = names(provider, 'pairing/')[0] as string;
  assert.ok(!Buffer.from(provider.files.get(path)?.bytes ?? new Uint8Array()).toString().includes('Phone'));
  assert.deepEqual(await a.checkInvite(), { deviceName: 'Phone' });
  assert.equal(await b.checkPairing(), 'paired');
});

test('a device joins with one invite code: the paired device grants it with no code typed back', async () => {
  const { provider, a, clock } = await paired();
  const b = await device(provider, clock);
  const invite = await a.startInvite('ABCDEFGHJK');
  assert.match(invite.code, /^ABCD-EFGH-JK[0-9A-HJKMNP-TV-Z]{2}(-[0-9A-HJKMNP-TV-Z]{4}){6}$/);
  assert.equal(invite.code.replace(/-/g, '').length, 36);
  assert.equal(invite.expiresAt, clock.t + 600_000);
  assert.equal(await a.checkInvite(), 'waiting');
  await b.requestPairing('Phone', { invite: invite.code.toLowerCase().replace(/-/g, ' ') });
  const slot = names(provider, 'pairing/');
  assert.equal(slot.length, 1);
  assert.match(slot[0] as string, /^pairing\/invite-[0-9a-f]{16}\.req$/);
  assert.ok(!(slot[0] as string).includes('ABCDEFGHJK'.toLowerCase()), 'the slot does not name the join code');
  assert.deepEqual(await a.checkInvite(), { deviceName: 'Phone' });
  assert.equal(await b.checkPairing(), 'paired');
  assert.deepEqual(await b.accountKey(), await a.accountKey());
  assert.deepEqual(names(provider, 'pairing/'), [], 'the request and grant are cleaned up');
  assert.equal(names(provider, 'devices/').length, 2);
  await assert.rejects(a.checkInvite(), isCode('expired'), 'an invite lets one device in');
});

test('an invite refuses a request made without its secret and stays open, and expires after ten minutes', async () => {
  const { provider, a, clock } = await paired();
  const invite = await a.startInvite('ABCDEFGHJK');
  const intruder = await device(provider, clock);
  const real = await device(provider, clock);
  // Someone holding the folder knows the join code but not the secret, so its request names the slot under a guess.
  const guessed = `${invite.code.slice(0, 12)}${'0'.repeat(26)}`;
  await intruder.requestPairing('Intruder', { invite: guessed });
  const slotFile = names(provider, 'pairing/')[0] as string;
  const forged = json(provider, slotFile);
  await provider.remove('t', slotFile);
  await real.requestPairing('Phone', { invite: invite.code });
  const realSlot = names(provider, 'pairing/').find((n) => n.endsWith('.req')) as string;
  const genuine = json(provider, realSlot);
  await put(provider, realSlot, forged);
  await assert.rejects(a.checkInvite(), isCode('wrong-code'));
  await put(provider, realSlot, genuine);
  assert.deepEqual(await a.checkInvite(), { deviceName: 'Phone' });
  assert.equal(await real.checkPairing(), 'paired');
  await a.startInvite('ABCDEFGHJK');
  clock.t += 600_001;
  await assert.rejects(a.checkInvite(), isCode('expired'));
  await assert.rejects(real.requestPairing('Phone', { invite: 'too-short' }), isCode('wrong-code'));
});

test('a locked device cannot open an invite', async () => {
  const { a } = await paired();
  await a.lockVault();
  await assert.rejects(a.startInvite('ABCDEFGHJK'), isCode('locked'));
});

test('an invite expires on time even when a request sits in its slot', async () => {
  const { provider, a, clock } = await paired();
  const invite = await a.startInvite('ABCDEFGHJK');
  clock.t = invite.expiresAt + 50 * 60_000;
  const late = await device(provider, clock);
  await late.requestPairing('Late', { invite: invite.code });
  await assert.rejects(a.checkInvite(), isCode('expired'));
  assert.ok(!names(provider, 'pairing/').some((n) => n.endsWith('.grant')), 'no grant was written');
  await assert.rejects(a.checkInvite(), isCode('expired'), 'the invite is closed');
});

test('a second try with the same invite after the first left its request works', async () => {
  const { provider, a, clock } = await paired();
  const invite = await a.startInvite('ABCDEFGHJK');
  const first = await device(provider, clock);
  await first.requestPairing('Phone', { invite: invite.code });
  // The phone restarted: its pending request was memory only, and the file stays.
  const again = await device(provider, clock);
  await again.requestPairing('Phone', { invite: invite.code });
  assert.equal(names(provider, 'pairing/').length, 1);
  assert.deepEqual(await a.checkInvite(), { deviceName: 'Phone' });
  assert.equal(await again.checkPairing(), 'paired');
});

test('a try with an invite that was already granted says the invite was used', async () => {
  const { provider, a, clock } = await paired();
  const invite = await a.startInvite('ABCDEFGHJK');
  const first = await device(provider, clock);
  await first.requestPairing('Phone', { invite: invite.code });
  await a.checkInvite();
  const late = await device(provider, clock);
  await assert.rejects(late.requestPairing('Other', { invite: invite.code }), isCode('conflict'));
});
