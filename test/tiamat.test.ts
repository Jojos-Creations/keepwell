/** Tiamat Drive: request shapes against a fake server, and a store that never sees a name or a body in the clear. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, memoryKeyStore, memorySyncProvider, tiamat } from '../src/index.js';
import type { SyncKv } from '../src/index.js';
import { fields } from '../src/bytes.js';
import { type SealMemory, legacySealName, openName, sealBody, sealKeysOf, sealName, sealedProvider } from '../src/sealed.js';
import { tiamatServer } from './tiamatServer.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const text = (b: Uint8Array) => Buffer.from(b).toString('latin1');

async function device(server: ReturnType<typeof tiamatServer>, folder = 'browser', clock = { t: 1_767_225_600_000 }, kv = memoryKv(), keyStore = memoryKeyStore()) {
  const sync = createSync({ provider: tiamat({ clientId: 'browser-app', folder, fetch: server.fetch }), kv, keyStore, redirectUri: 'https://app.example/cb', fetch: server.fetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

test('Tiamat signs in with PKCE at the account server, asking for the store scope', async () => {
  const p = tiamat({ clientId: 'browser-app', origin: 'https://account.example' });
  assert.notEqual(p.credentialOnly, true, 'the Tiamat token is a bearer token the relay can take');
  assert.equal(p.oauth.authorizeUrl, 'https://account.example/oauth/authorize');
  assert.equal(p.oauth.tokenUrl, 'https://account.example/oauth/token');
  assert.equal(p.oauth.scope, 'store');
  assert.equal(p.sealed, true);
  assert.equal(p.account?.folder, undefined);
  assert.throws(() => tiamat({ clientId: 'x', folder: 'keys' }), isCode('invalid-name'));
});

test('Tiamat lists every page, reads a missing object as null, and writes with a precondition', async () => {
  const server = tiamatServer({ pageSize: 2 });
  const p = tiamat({ clientId: 'c', fetch: server.fetch });
  const first = await p.write('a', 'one', new Uint8Array([1]), null, 1000);
  await p.write('a', 'two', new Uint8Array([2]), null, 2000);
  await p.write('a', 'three', new Uint8Array([3]), null, 3000);
  assert.deepEqual((await p.list('a')).map((e) => e.name).sort(), ['one', 'three', 'two']);
  assert.ok(server.calls.some((c) => c.url.includes('cursor=2')), 'asked for the second page');
  assert.equal(await p.read('a', 'missing'), null);
  const file = await p.read('a', 'one');
  assert.deepEqual({ rev: file?.rev, modifiedAt: file?.modifiedAt, bytes: [...(file?.bytes ?? [])] }, { rev: first, modifiedAt: 1000, bytes: [1] });
  await assert.rejects(p.write('a', 'one', new Uint8Array([9]), null, 0), isCode('conflict'));
  await assert.rejects(p.write('a', 'one', new Uint8Array([9]), 'stale', 0), isCode('conflict'));
  assert.notEqual(await p.write('a', 'one', new Uint8Array([9]), first, 4000), first);
  const put = server.calls.filter((c) => c.method === 'PUT').at(-1);
  assert.equal(put?.headers.get('if-match'), `"${first}"`);
  assert.equal(put?.headers.get('x-modified-at'), '4000');
  await p.remove('a', 'one');
  await p.remove('a', 'one');
  assert.equal(server.objects.has('one'), false);
  await assert.rejects(p.list('wrong-token'), isCode('unauthorized'));
});

test('Tiamat reports a full store as quota, and batches create-only writes under the size limit', async () => {
  const server = tiamatServer({ limit: 4 });
  const p = tiamat({ clientId: 'c', fetch: server.fetch, retries: 0 });
  await assert.rejects(p.write('a', 'big', new Uint8Array(5), null, 0), isCode('quota'));
  assert.equal(server.objects.size, 0);
  const roomy = tiamatServer();
  const q = tiamat({ clientId: 'c', fetch: roomy.fetch });
  const files = Array.from({ length: 150 }, (_, i) => ({ name: `f${i}`, bytes: new Uint8Array([i]), modifiedAt: i }));
  await q.write('a', 'f0', new Uint8Array([42]), null, 0);
  await q.writeNew?.('a', files);
  assert.equal(roomy.objects.size, 150);
  assert.deepEqual([...(roomy.objects.get('f0')?.bytes ?? [])], [42], 'a taken name is left as it was');
  assert.equal(roomy.calls.filter((c) => c.url.endsWith('/batch')).length, 2, '100 files per call');
  await assert.rejects(tiamat({ clientId: 'c', fetch: server.fetch, retries: 0 }).writeNew?.('a', [{ name: 'x', bytes: new Uint8Array(9), modifiedAt: 0 }]) ?? Promise.resolve(), isCode('quota'));
});

test('Tiamat keeps each batch under 10 MB as sent, and creates a file too big for any batch on its own', async () => {
  const server = tiamatServer();
  const p = tiamat({ clientId: 'c', fetch: server.fetch, retries: 0 });
  const mb = 1024 * 1024;
  const files = [1, 2, 3, 4].map((i) => ({ name: `c${i}`, bytes: new Uint8Array(3 * mb).fill(i), modifiedAt: i }));
  const big = { name: 'big', bytes: new Uint8Array(11 * mb).fill(9), modifiedAt: 5 };
  await p.write('a', 'c1', files[0]?.bytes ?? new Uint8Array(), null, 1);
  await p.writeNew?.('a', [...files, big]);
  await p.writeNew?.('a', [big]);
  assert.deepEqual([...server.objects.keys()].sort(), ['big', 'c1', 'c2', 'c3', 'c4']);
  assert.equal(server.calls.filter((c) => c.url.endsWith('/batch')).length, 2, '3 MB is 4 MB as base64, so two to a batch');
  assert.equal(server.calls.filter((c) => c.method === 'PUT' && c.url.endsWith('/o/big')).length, 2, 'the second create finds it there');
});

test('a sync on Tiamat Drive needs a key store, and the account key before it syncs anything', async () => {
  const server = tiamatServer();
  assert.throws(() => createSync({ provider: tiamat({ clientId: 'c', fetch: server.fetch }), kv: memoryKv(), redirectUri: 'https://app.example/cb' }), TypeError);
  const a = await device(server);
  await assert.rejects(a.push({ name: 'workspace.json', text: '{}' }), isCode('not-paired'));
  await assert.rejects(a.pull(), isCode('not-paired'));
  assert.equal(await a.keyStatus(), 'unset');
  assert.equal(server.objects.size, 0);
});

test('the store holds no name, folder or content in the clear, and a paired device reads it all back', async () => {
  const server = tiamatServer();
  const clock = { t: 1_767_225_600_000 };
  const a = await device(server, 'browser', clock);
  await a.setUpAccountKey('Mac');
  await a.push({ name: 'Workspace secret plans.json', text: 'tabs: bank.example' });
  await a.appendChunks('history', [new TextEncoder().encode('visited bank.example')]);
  await a.remove('Workspace secret plans.json');
  await a.push({ name: 'kept.json', text: 'kept content' });

  const b = await device(server, 'browser', clock);
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  assert.equal(await b.checkPairing(), 'paired');

  const clear = [...server.objects.keys()].filter((n) => n.includes('/'));
  assert.deepEqual(clear.sort(), ['keys/account.json', 'keys/recovery.sealed']);
  const everything = [...server.objects].map(([n, o]) => `${n}\n${text(o.bytes)}`).join('\n');
  for (const word of ['Workspace', 'secret', 'kept', 'bank.example', 'browser', 'history', 'tombstones', 'devices', 'iPad', 'Mac']) assert.ok(!everything.includes(word), `found ${word}`);
  for (const name of server.objects.keys()) assert.ok(name.length <= 1024);

  const docs = await b.pull();
  assert.deepEqual(docs.map((d) => [d.name, d.text, d.deleted ?? false]), [['kept.json', 'kept content', false], ['Workspace secret plans.json', '', true]]);
  assert.deepEqual((await b.devices()).map((d) => [d.name, d.signed]).sort(), [['Mac', true], ['iPad', true]], 'the sealed roster reads back');
  const chunks = await b.listChunks('history');
  assert.deepEqual((await b.readChunks(chunks)).map((c) => c && Buffer.from(c).toString()), ['visited bank.example']);
});

test('while a device waits to be approved, the store reads its name only when the request is not sealed', async () => {
  const server = tiamatServer();
  const clock = { t: 1_767_225_600_000 };
  const a = await device(server, 'browser', clock);
  await a.setUpAccountKey('Mac');
  const seen = () => [...server.objects].filter(([n]) => n.startsWith('pairing/')).map(([n, o]) => `${n}\n${text(o.bytes)}`).join('\n');
  const open = await device(server, 'browser', clock);
  await open.requestPairing('Joes iPad');
  assert.ok(seen().includes('Joes iPad'), 'the unsealed request names the device, so the check below can fail');
  const sealed = await device(server, 'browser', clock);
  const { code } = await sealed.requestPairing('Kitchen Chromebook', { sealName: true });
  assert.ok(!seen().includes('Kitchen Chromebook'));
  assert.deepEqual(await a.approvePairing(code), { deviceName: 'Kitchen Chromebook' });
  assert.equal(await sealed.checkPairing(), 'paired');
});

test('apps on one Tiamat account keep their own folders, though the store is flat', async () => {
  const server = tiamatServer();
  const browser = await device(server, 'browser');
  await browser.setUpAccountKey('Mac');
  await browser.push({ name: 'a.json', text: 'browser' });
  const player = await device(server, 'player');
  const { code } = await player.requestPairing('Mac player');
  await browser.approvePairing(code);
  await player.checkPairing();
  await player.push({ name: 'a.json', text: 'player' });
  assert.deepEqual((await player.pull()).map((d) => d.text), []);
  assert.deepEqual((await browser.pull()).map((d) => d.text), []);
  assert.equal([...server.objects.keys()].filter((n) => !n.includes('/')).length >= 4, true);
});

test('a body the store moved to another name or restamped reads as unreadable, never as the document', async () => {
  const server = tiamatServer();
  const a = await device(server);
  await a.setUpAccountKey('Mac');
  const before = new Set(server.objects.keys());
  await a.push({ name: 'one.json', text: '1' });
  const one = [...server.objects.keys()].find((n) => !before.has(n)) as string;
  const b = await device(server);
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  await b.checkPairing();
  const o = server.objects.get(one);
  if (o) o.modifiedAt += 60_000;
  await assert.rejects(b.pull(), isCode('unreadable'));
  if (o) o.modifiedAt -= 60_000;
  await a.push({ name: 'two.json', text: '2' });
  const two = [...server.objects.keys()].find((n) => !before.has(n) && n !== one) as string;
  const swapped = server.objects.get(two);
  if (swapped && o) server.objects.set(one, { ...o, bytes: swapped.bytes, modifiedAt: swapped.modifiedAt });
  await assert.rejects(b.pull(), isCode('unreadable'));
});

async function pairedOnStore() {
  const server = tiamatServer();
  const clocks = { a: { t: 1_767_225_600_000 }, b: { t: 1_767_225_600_000 } };
  const kvA = memoryKv();
  const keyStoreA = memoryKeyStore();
  const a = await device(server, 'browser', clocks.a, kvA, keyStoreA);
  await a.setUpAccountKey('Mac');
  const b = await device(server, 'browser', clocks.b);
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  await b.checkPairing();
  const keys = await sealKeysOf(await a.accountKey());
  const objectOf = async (path: string) => sealName(keys, path);
  return { server, clocks, a, b, keys, objectOf, kvA, keyStoreA };
}

test('an older copy of a document handed back by the store is refused as rolled-back, and never reaches the app', async () => {
  const { server, clocks, a, b, objectOf } = await pairedOnStore();
  await a.push({ name: 'one.json', text: 'first' });
  assert.deepEqual((await b.pull()).map((d) => d.text), ['first']);
  const name = await objectOf('browser/one%2Ejson');
  const old = { ...(server.objects.get(name) as { bytes: Uint8Array; modifiedAt: number }) };
  clocks.a.t += 60_000;
  await a.push({ name: 'one.json', text: 'second' });
  assert.deepEqual((await b.pull()).map((d) => d.text), ['second']);
  server.objects.set(name, { rev: 'replayed', bytes: old.bytes, modifiedAt: old.modifiedAt });
  await assert.rejects(b.pull(), isCode('rolled-back'));
  await assert.rejects(a.pull(), isCode('rolled-back'), 'the writer remembers what it wrote');
  // A push meets the replayed copy as a conflict, and refuses it too rather than settle against it.
  await assert.rejects(b.push({ name: 'one.json', text: 'third' }), isCode('rolled-back'));
  // A device that never saw the newer copy cannot tell: the limit the design states.
  const c = await device(server, 'browser', clocks.b);
  const { code } = await c.requestPairing('Phone');
  await a.approvePairing(code);
  await c.checkPairing();
  assert.deepEqual((await c.pull()).map((d) => d.text), ['first']);
});

test('a counter lower than one seen is refused even when the edit time is newer, and the store cannot raise it', async () => {
  const { server, clocks, a, b, objectOf } = await pairedOnStore();
  // The iPad's clock is an hour ahead, so its edit carries a higher counter than the Mac's next one would by time alone.
  clocks.b.t += 3_600_000;
  await b.push({ name: 'one.json', text: 'ipad' });
  assert.deepEqual((await a.pull()).map((d) => d.text), ['ipad']);
  await a.push({ name: 'one.json', text: 'mac' });
  assert.deepEqual((await b.pull()).map((d) => d.text), ['mac'], 'an honest edit from a slower clock is not a rollback');
  const name = await objectOf('browser/one%2Ejson');
  const file = server.objects.get(name) as { rev: string; bytes: Uint8Array; modifiedAt: number };
  const raised = new Uint8Array(file.bytes);
  raised[8] = (raised[8] as number) ^ 1;
  server.objects.set(name, { ...file, rev: 'raised', bytes: raised });
  await assert.rejects(b.pull(), isCode('unreadable'));
});

test('a body sealed before counters opens, until this device has seen a counted copy of that file', async () => {
  const { server, clocks, a, b, keys, objectOf } = await pairedOnStore();
  // A body as 0.2 sealed it: byte 1, a nonce, and no counter in the associated data.
  const legacy = async (path: string, text: string, modifiedAt: number) => {
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const box = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: fields('body', 1, path, modifiedAt) }, keys.body, new TextEncoder().encode(text)));
    return Uint8Array.from([1, ...nonce, ...box]);
  };
  const name = await objectOf('browser/one%2Ejson');
  const at = clocks.a.t;
  const old = await legacy('browser/one%2Ejson', 'from 0.2', at);
  server.objects.set(name, { rev: 'legacy', bytes: old, modifiedAt: at });
  assert.deepEqual((await b.pull()).map((d) => d.text), ['from 0.2']);
  assert.deepEqual((await a.pull()).map((d) => d.text), ['from 0.2']);
  clocks.a.t += 1000;
  await a.push({ name: 'one.json', text: 'counted' });
  assert.equal(server.objects.get(name)?.bytes[0], 3);
  assert.deepEqual((await b.pull()).map((d) => d.text), ['counted']);
  server.objects.set(name, { rev: 'legacy again', bytes: old, modifiedAt: at });
  await assert.rejects(b.pull(), isCode('rolled-back'));
});

async function remadeAfterDelete(readerPullsDelete: boolean) {
  const { server, clocks, a, b } = await pairedOnStore();
  const slow = { t: clocks.a.t };
  const phone = await device(server, 'browser', slow);
  const { code } = await phone.requestPairing('Phone');
  await a.approvePairing(code);
  await phone.checkPairing();
  // The Mac and the iPad agree on the time; the phone will not.
  clocks.a.t += 3_600_000;
  clocks.b.t = clocks.a.t;
  await a.push({ name: 'one.json', text: 'fast clock' });
  assert.deepEqual((await b.pull()).map((d) => d.text), ['fast clock']);
  clocks.a.t += 1000;
  clocks.b.t = clocks.a.t;
  await a.remove('one.json');
  if (readerPullsDelete) assert.deepEqual((await b.pull()).map((d) => d.deleted), [true]);
  // The phone, whose clock is now an hour behind the Mac's, saves the name again without having seen it.
  slow.t = clocks.a.t - 3_600_000;
  await phone.push({ name: 'one.json', text: 'made again', updatedAt: clocks.a.t + 2000 });
  clocks.b.t = clocks.a.t + 3000;
  return b;
}

test('a document deleted and made again by a device with a slower clock is not mistaken for a rollback', async () => {
  const reader = await remadeAfterDelete(true);
  assert.deepEqual((await reader.pull()).map((d) => d.text), ['made again']);
});

test('a device that missed the delete reads the document made again as new, not as a rollback', async () => {
  // The iPad learns of the delete and the new copy in one pull.
  const reader = await remadeAfterDelete(false);
  assert.deepEqual((await reader.pull()).map((d) => d.text), ['made again']);
});

test('a device that lost its counters still writes above what other devices hold', async () => {
  const { server, clocks, a, b, kvA, keyStoreA } = await pairedOnStore();
  for (const text of ['1', '2']) {
    clocks.a.t += 1000;
    await a.push({ name: 'one.json', text });
    assert.deepEqual((await b.pull()).map((d) => d.text), [text]);
  }
  // The Mac restarts with its revisions but not its counters, as after a storage glitch.
  await kvA.set('sync:tiamat:browser:counters', '');
  const restarted = createSync({ provider: tiamat({ clientId: 'browser-app', folder: 'browser', fetch: server.fetch }), kv: kvA, keyStore: keyStoreA, redirectUri: 'https://app.example/cb', fetch: server.fetch, now: () => clocks.a.t });
  clocks.a.t += 1000;
  await restarted.push({ name: 'one.json', text: '3' });
  assert.deepEqual((await b.pull()).map((d) => d.text), ['3']);
});

test('signing out forgets the counters, so another account on this device starts clean', async () => {
  const { server, clocks, a } = await pairedOnStore();
  await a.push({ name: 'one.json', text: '1' });
  const kv = memoryKv();
  const c = createSync({ provider: tiamat({ clientId: 'browser-app', folder: 'browser', fetch: server.fetch }), kv, keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: server.fetch, now: () => clocks.a.t });
  const url = new URL(await c.signInUrl());
  await c.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  const { code } = await c.requestPairing('Phone');
  await a.approvePairing(code);
  await c.checkPairing();
  assert.deepEqual((await c.pull()).map((d) => d.text), ['1']);
  assert.match((await kv.get('sync:tiamat:browser:counters')) ?? '', /browser\/one%2Ejson/);
  await c.signOut();
  assert.equal(await kv.get('sync:tiamat:browser:counters'), '');
});

test('the counters of a pull that read many files at once all survive a restart, on storage that finishes writes out of order', async () => {
  const { server, clocks, a, objectOf } = await pairedOnStore();
  // A kv whose writes land when each finishes. Once armed, its next write to the counters finishes long after the rest.
  const map = new Map<string, string>();
  let armed = false;
  const slowKv: SyncKv = {
    get: async (k) => map.get(k),
    set: (k, v) => {
      const late = armed && k.endsWith(':counters');
      if (late) armed = false;
      return new Promise((r) => setTimeout(() => r(void map.set(k, v)), late ? 100 : 0));
    },
  };
  const keyStore = memoryKeyStore();
  const reader = await device(server, 'browser', clocks.a, slowKv, keyStore);
  const { code } = await reader.requestPairing('Phone');
  await a.approvePairing(code);
  await reader.checkPairing();
  const names = Array.from({ length: 8 }, (_, i) => `doc${i}`);
  const first = new Map<string, { bytes: Uint8Array; modifiedAt: number }>();
  for (const n of names) await a.push({ name: n, text: `${n} old` });
  for (const n of names) first.set(n, { ...(server.objects.get(await objectOf(`browser/${n}`)) as { bytes: Uint8Array; modifiedAt: number }) });
  clocks.a.t += 1000;
  for (const n of names) await a.push({ name: n, text: `${n} new` });
  armed = true;
  assert.equal((await reader.pull()).length, names.length);
  await new Promise((r) => setTimeout(r, 150));
  const restarted = createSync({ provider: tiamat({ clientId: 'browser-app', folder: 'browser', fetch: server.fetch }), kv: slowKv, keyStore, redirectUri: 'https://app.example/cb', fetch: server.fetch, now: () => clocks.a.t });
  for (const n of names) {
    const name = await objectOf(`browser/${n}`);
    const now = server.objects.get(name) as { rev: string; bytes: Uint8Array; modifiedAt: number };
    server.objects.set(name, { rev: `replayed ${n}`, ...(first.get(n) as { bytes: Uint8Array; modifiedAt: number }) });
    await assert.rejects(restarted.pull(), isCode('rolled-back'), n);
    server.objects.set(name, now);
  }
});

test('a failed read of the counters fails one call, not every call until sign-out', async () => {
  const { server, clocks, a } = await pairedOnStore();
  await a.push({ name: 'one.json', text: '1' });
  const map = new Map<string, string>();
  let failNext = false;
  const kv: SyncKv = {
    get: async (k) => {
      if (failNext && k.endsWith(':counters')) {
        failNext = false;
        throw new Error('storage busy');
      }
      return map.get(k);
    },
    set: async (k, v) => void map.set(k, v),
  };
  const keyStore = memoryKeyStore();
  const paired = await device(server, 'browser', clocks.a, kv, keyStore);
  const { code } = await paired.requestPairing('Phone');
  await a.approvePairing(code);
  await paired.checkPairing();
  // The app restarts, and its first read of the counters fails.
  failNext = true;
  const reader = createSync({ provider: tiamat({ clientId: 'browser-app', folder: 'browser', fetch: server.fetch }), kv, keyStore, redirectUri: 'https://app.example/cb', fetch: server.fetch, now: () => clocks.a.t });
  await assert.rejects(reader.pull(), /storage busy/);
  assert.deepEqual((await reader.pull()).map((d) => d.text), ['1']);
});

test('a device that deleted a document itself reads it made again by a slower clock as new', async () => {
  const { server, clocks, a } = await pairedOnStore();
  const slow = { t: clocks.a.t };
  const phone = await device(server, 'browser', slow);
  const { code } = await phone.requestPairing('Phone');
  await a.approvePairing(code);
  await phone.checkPairing();
  clocks.a.t += 3_600_000;
  await a.push({ name: 'one.json', text: 'fast clock' });
  clocks.a.t += 1000;
  await a.remove('one.json');
  slow.t = clocks.a.t - 3_600_000;
  await phone.push({ name: 'one.json', text: 'made again', updatedAt: clocks.a.t + 2000 });
  clocks.a.t += 3000;
  assert.deepEqual((await a.pull()).map((d) => d.text), ['made again']);
});

// A provider-level device: the sealed wrapper over a plain store, with a memory these tests can read.
function sealedOver(clock: { t: number }) {
  const raw = memorySyncProvider();
  const seen = new Map<string, number>();
  const memory: SealMemory = { seen: async (p) => seen.get(p), note: async (p, c) => void seen.set(p, Math.max(c, seen.get(p) ?? 0)), now: () => clock.t, forgetAfterMs: 90 * 86_400_000 };
  const key = new Uint8Array(32).fill(7);
  return { raw, seen, key, provider: sealedProvider(raw, async () => key, 'browser', memory) };
}

test('the account folder of a sealed store is counted too, so a roster entry cannot be put back', async () => {
  const clock = { t: 1_767_225_600_000 };
  const { raw, provider, key } = sealedOver(clock);
  const account = provider.account as NonNullable<typeof provider.account>;
  const rev = await account.write('t', 'devices/abc.json', new TextEncoder().encode('one'), null, clock.t);
  const name = await sealName(await sealKeysOf(key), 'devices/abc.json');
  const old = { ...(raw.files.get(name) as { bytes: Uint8Array; modifiedAt: number }) };
  clock.t += 1000;
  await account.write('t', 'devices/abc.json', new TextEncoder().encode('two'), rev, clock.t);
  await raw.write('t', name, new Uint8Array(old.bytes), raw.files.get(name)?.rev ?? null, old.modifiedAt);
  await assert.rejects(account.read('t', 'devices/abc.json'), isCode('rolled-back'));
});

test('only stream chunks go uncounted, not a document or an app folder that happens to be called streams', async () => {
  const clock = { t: 1_767_225_600_000 };
  const { provider, seen } = sealedOver(clock);
  const chunk = `streams/history/dev1/incremental/${'a'.repeat(64)}`;
  await provider.write('t', chunk, new Uint8Array([1]), null, clock.t);
  await provider.write('t', 'streams', new Uint8Array([2]), null, clock.t);
  await provider.write('t', 'streams/notes', new Uint8Array([3]), null, clock.t);
  assert.deepEqual([...seen.keys()].sort(), ['browser/streams', 'browser/streams/notes']);
  assert.ok((await provider.read('t', chunk))?.bytes, 'a chunk opens with counter 0');
});

test('a remembered counter older than the delete window no longer refuses a lower one, since that delete may be pruned', async () => {
  const clock = { t: 1_767_225_600_000 };
  const { raw, provider, seen, key } = sealedOver(clock);
  const keys = await sealKeysOf(key);
  const name = await sealName(keys, 'browser/one%2Ejson');
  const at = clock.t;
  const plant = async (counter: number) => raw.write('t', name, await sealBody(keys, 'browser/one%2Ejson', new Uint8Array([9]), at, counter), raw.files.get(name)?.rev ?? null, at);
  seen.set('browser/one%2Ejson', clock.t + 3_600_000);
  await plant(clock.t);
  await assert.rejects(provider.read('t', 'one%2Ejson'), isCode('rolled-back'));
  clock.t += 91 * 86_400_000;
  assert.ok(await provider.read('t', 'one%2Ejson'));
});

const settle = () => new Promise((r) => setTimeout(r, 5));

test('a sync on Tiamat Drive wakes when the account changes, over the store watch socket', async () => {
  const server = tiamatServer();
  const sync = createSync({ provider: tiamat({ clientId: 'browser-app', folder: 'browser', fetch: server.fetch, webSocket: server.webSocket }), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: server.fetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  let woke: boolean | null | undefined;
  const waiting = sync.waitForChange().then((r) => {
    woke = r;
  });
  // The socket opens some turns after the call, however busy the machine is.
  for (let i = 0; i < 400 && server.open() === 0; i++) await settle();
  assert.equal(woke, undefined, 'nothing changed yet');
  assert.equal(server.open(), 1);
  await tiamat({ clientId: 'c', fetch: server.fetch }).write('a', 'other-device-file', new Uint8Array([1]), null, 1);
  await waiting;
  assert.equal(woke, true);
  assert.equal(server.open(), 0, 'the socket is closed once it has answered');
  assert.deepEqual(server.watches[0], { url: 'wss://account.trytiamat.com/v1/store/watch', protocols: ['tiamat-store-watch', 'bearer.a'] });
});

test('Tiamat watch: a change before the wait answers at once, and an abort closes the socket', async () => {
  const server = tiamatServer();
  const p = tiamat({ clientId: 'c', fetch: server.fetch, webSocket: server.webSocket });
  const cursor = await p.changeCursor?.('a');
  assert.match(cursor ?? '', /^0\./);
  await p.write('a', 'x', new Uint8Array([1]), null, 1);
  assert.deepEqual(await p.waitForChange?.(cursor as string), { changed: true, backoffMs: 0 });
  const now = (await p.changeCursor?.('a')) as string;
  const abort = new AbortController();
  const waiting = p.waitForChange?.(now, abort.signal);
  await settle();
  assert.equal(server.open(), 1);
  abort.abort(new Error('backgrounded'));
  await assert.rejects(waiting ?? Promise.resolve(), /backgrounded/);
  assert.equal(server.open(), 0);
});

test('Tiamat watch: a refused token rejects, a socket dropped after the answer counts as a change, and a strange cursor rejects', async () => {
  const server = tiamatServer();
  const p = tiamat({ clientId: 'c', fetch: server.fetch, webSocket: server.webSocket });
  await assert.rejects(p.changeCursor?.('wrong') ?? Promise.resolve(), isCode('http'));
  const cursor = (await p.changeCursor?.('a')) as string;
  const waiting = p.waitForChange?.(cursor);
  await settle();
  server.dropWatches();
  assert.deepEqual(await waiting, { changed: true, backoffMs: 1000 });
  await assert.rejects(p.waitForChange?.('0.999') ?? Promise.resolve(), isCode('http'));
  await assert.rejects(tiamat({ clientId: 'c', webSocket: server.webSocket }).waitForChange?.(cursor) ?? Promise.resolve(), isCode('http'), 'a cursor is good only with the provider that made it');
});

test('an install that upgrades from 0.4 keeps its account: every 0.4 name moves, and a 0.4 device then fails closed', async () => {
  const old = await import('keepwell-0.4.2');
  const server = tiamatServer();
  const clock = { t: 1_767_225_600_000 };
  const kv = memoryKv();
  const keyStore = memoryKeyStore();
  const oldDevice = async (k: SyncKv, ks: ReturnType<typeof memoryKeyStore>) => {
    const sync = old.createSync({ provider: old.tiamat({ clientId: 'browser-app', folder: 'browser', fetch: server.fetch }), kv: k, keyStore: ks, redirectUri: 'https://app.example/cb', fetch: server.fetch, now: () => clock.t });
    const url = new URL(await sync.signInUrl());
    await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
    return sync;
  };
  const mac = await oldDevice(kv, keyStore);
  await mac.setUpAccountKey('Mac');
  const ipad = await oldDevice(memoryKv(), memoryKeyStore());
  const { code } = await ipad.requestPairing('iPad');
  await mac.approvePairing(code);
  await ipad.checkPairing();
  await mac.push({ name: 'one.json', text: 'first' });
  await ipad.push({ name: 'two.json', text: 'second' });
  const sealedNames = () => [...server.objects.keys()].filter((n) => !/^(keys|pairing)\//.test(n));
  const before = sealedNames();
  assert.ok(before.length >= 4, 'documents, roster entries and the README were written under 0.4 names');

  // The same install, now on this version: same storage, same key store, no sign-in or pairing again.
  const upgraded = createSync({ provider: tiamat({ clientId: 'browser-app', folder: 'browser', fetch: server.fetch }), kv, keyStore, redirectUri: 'https://app.example/cb', fetch: server.fetch, now: () => clock.t });
  assert.deepEqual((await upgraded.pull()).map((d) => [d.name, d.text]).sort(), [['two.json', 'second']], 'what this install had not seen yet');
  const keys = await sealKeysOf(await upgraded.accountKey());
  const opened = await Promise.all(sealedNames().map((n) => openName(keys, n)));
  assert.ok(opened.every((n) => n !== null), 'every file still opens');
  assert.deepEqual(opened.filter((n) => n?.legacy).map((n) => n?.path), ['browser/UPGRADE KEEPWELL'], 'only the mark keeps a 0.4 name');
  assert.equal(opened.length, before.length + 1);
  assert.deepEqual((await upgraded.devices()).map((d) => [d.name, d.signed]).sort(), [['Mac', true], ['iPad', true]], 'the roster moved too');
  clock.t += 60_000;
  await upgraded.push({ name: 'one.json', text: 'third' });

  // A device still on 0.4 reads the mark as a file it cannot open, rather than an empty account.
  await assert.rejects(ipad.pull(), (e: unknown) => (e as { code?: string }).code === 'unreadable');
});

test('a file under a 0.4 name is found before any listing, and when both names exist the later edit stays', async () => {
  const clock = { t: 1_767_225_600_000 };
  const { raw, provider, key } = sealedOver(clock);
  const keys = await sealKeysOf(key);
  const path = 'browser/one%2Ejson';
  const plant = async (name: string, body: string, at: number) =>
    raw.write('t', name, await sealBody(keys, path, new TextEncoder().encode(body), at, at), raw.files.get(name)?.rev ?? null, at);
  const legacy = await legacySealName(keys, path);
  const current = await sealName(keys, path);
  assert.notEqual(legacy, current);

  await plant(legacy, 'old', clock.t);
  assert.equal(text((await provider.read('t', 'one%2Ejson'))?.bytes ?? new Uint8Array()), 'old');
  assert.deepEqual([raw.files.has(legacy), raw.files.has(current)], [false, true], 'the read moved it');

  await plant(legacy, 'newer under the old name', clock.t + 1000);
  await provider.list('t');
  assert.equal(text((await provider.read('t', 'one%2Ejson'))?.bytes ?? new Uint8Array()), 'newer under the old name');
  assert.equal(raw.files.has(legacy), false);

  await plant(legacy, 'older under the old name', clock.t + 500);
  assert.deepEqual((await provider.list('t')).map((e) => e.name), ['one%2Ejson'], 'one document, not two');
  assert.equal(text((await provider.read('t', 'one%2Ejson'))?.bytes ?? new Uint8Array()), 'newer under the old name');
  assert.equal(raw.files.has(legacy), false, 'the older copy is dropped');
});
