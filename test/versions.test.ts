/** Version safety: what each side states it reads, and "update this app" in place of "unreadable" for a newer format. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SYNC_FORMATS, SYNC_KEEPWELL_VERSION, SyncError, createHomeHost, createSync, describeSyncError, home, homeVersionNotice, memoryKeyStore, memorySyncProvider, syncReads, syncSpeaks, tiamat } from '../src/index.js';
import type { SyncKv, SyncProvider, SyncSpeaks } from '../src/index.js';
import { parseSpeaks, readSpeaks, speaksText } from '../src/formats.js';
import { credentialFromInvite, newTransport } from '../src/home.js';
import { newHomeKeyPair, sealRequest } from '../src/homeChannel.js';
import { readHomeInvite } from '../src/homeHost.js';
import { folderFiles, serveHomeOnLan } from '../src/node.js';
import { sealKeysOf, sealName, sealedProvider } from '../src/sealed.js';
import { sealRequest as sealRequestV2 } from './helpers/kwh2.js';
import { tiamatServer } from './tiamatServer.js';

type After = { after: (fn: () => Promise<void> | void) => void };
type Memory = ReturnType<typeof memorySyncProvider>;

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const updateNeeded = (outdated: 'this-device' | 'other-device') => (e: unknown) => e instanceof SyncError && e.code === 'update-needed' && e.outdated === outdated;
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const json = (p: Memory, name: string) => JSON.parse(Buffer.from(p.files.get(name)?.bytes ?? new Uint8Array()).toString());
const put = (p: Memory, name: string, value: unknown) => p.write('t', name, new TextEncoder().encode(JSON.stringify(value)), p.files.get(name)?.rev ?? null, 1);
const utf8 = (s: string) => new TextEncoder().encode(s);
// A statement read from outside has no prototype, which a strict comparison would count as a difference.
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null));

async function device(provider: SyncProvider, kv: SyncKv = memoryKv(), keyStore = memoryKeyStore()) {
  const sync = createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

async function two() {
  const provider = memorySyncProvider();
  const a = await device(provider);
  await a.setUpAccountKey('Mac');
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  await b.checkPairing();
  return { provider, a, b };
}

test('the statement names this package version and every format with the range it reads', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.equal(SYNC_KEEPWELL_VERSION, pkg.version, 'a release that forgets to raise it would state the wrong version');
  const speaks = syncSpeaks();
  assert.equal(speaks.keepwell, pkg.version);
  assert.ok(Object.keys(speaks.formats).length >= 20);
  for (const [name, [lowest, highest]] of Object.entries(SYNC_FORMATS)) {
    assert.match(name, /^[a-z0-9][a-z0-9-]{0,31}$/);
    assert.ok(Number.isInteger(lowest) && Number.isInteger(highest) && lowest >= 0 && lowest <= highest, name);
  }
  assert.deepEqual(plain(parseSpeaks(speaksText())), plain(speaks), 'its own text reads back whole');
});

test('every format in the code has a row in SPEC.md "Versions" with the same range, and no row is extra', () => {
  const spec = readFileSync(new URL('../SPEC.md', import.meta.url), 'utf8');
  const section = spec.slice(spec.indexOf('\n## Versions'));
  const rows = new Map([...section.slice(0, section.indexOf('\n## ', 4) > 0 ? section.indexOf('\n## ', 4) : undefined).matchAll(/^\| `([a-z0-9-]+)` \| (\d+) \| (\d+) \|/gm)].map((m) => [m[1] as string, [Number(m[2]), Number(m[3])]]));
  assert.ok(rows.size > 0, 'the table was found');
  assert.deepEqual(Object.fromEntries([...rows].sort()), Object.fromEntries(Object.entries(SYNC_FORMATS).map(([k, v]) => [k, [...v]] as const).sort()));
});

test('a statement from another side is read strictly, and one this build does not understand is no statement', () => {
  const good = { keepwell: '0.9.0', formats: { file: [1, 2], 'later-thing': [1, 1] } };
  assert.deepEqual(plain(readSpeaks(good)), good, 'a format name this build does not know is kept');
  const bad: unknown[] = [
    null,
    'text',
    [],
    { formats: {} },
    { keepwell: 7, formats: {} },
    { keepwell: 'x'.repeat(33), formats: {} },
    { keepwell: '0.9.0' },
    { keepwell: '0.9.0', formats: [] },
    { keepwell: '0.9.0', formats: { file: [2, 1] } },
    { keepwell: '0.9.0', formats: { file: [1] } },
    { keepwell: '0.9.0', formats: { file: [1, 1.5] } },
    { keepwell: '0.9.0', formats: { file: [-1, 1] } },
    { keepwell: '0.9.0', formats: { file: [1, 70000] } },
    { keepwell: '0.9.0', formats: { file: '1-2' } },
    { keepwell: '0.9.0', formats: { File: [1, 1] } },
    { keepwell: '0.9.0', formats: Object.fromEntries(Array.from({ length: 129 }, (_, i) => [`f${i}`, [1, 1]])) },
  ];
  for (const value of bad) assert.equal(readSpeaks(value), null, JSON.stringify(value)?.slice(0, 60));
  assert.equal(parseSpeaks('{not json'), null);
});

test('syncReads answers from the stated range, and from the assumed version for a side that stated nothing', () => {
  const speaks = readSpeaks({ keepwell: '0.9.0', formats: { file: [2, 3], constructor: [1, 1] } }) as SyncSpeaks;
  assert.equal(syncReads(speaks, 'file', 2), true);
  assert.equal(syncReads(speaks, 'file', 3), true);
  assert.equal(syncReads(speaks, 'file', 1), false, 'below what it reads');
  assert.equal(syncReads(speaks, 'file', 4), false, 'above what it reads');
  assert.equal(syncReads(speaks, 'share', 1), false, 'a format it did not name is not read');
  assert.equal(syncReads(readSpeaks({ keepwell: '0.9.0', formats: {} }), 'toString' as never, 1), false, 'an inherited property is not a format');
  assert.equal(syncReads(null, 'file', 1), false, 'nothing is assumed unless the caller says so');
  assert.equal(syncReads(null, 'file', 1, 1), true);
  assert.equal(syncReads(null, 'file', 2, 1), false);
  assert.equal(syncReads(syncSpeaks(), 'home-channel', 3), true);
});

test('update-needed says which side to update, and reads as a plain sentence for each', () => {
  const mine = new SyncError('update-needed', 'x');
  assert.equal(mine.outdated, 'this-device', 'the default is the app that threw');
  const theirs = new SyncError('update-needed', 'x', undefined, undefined, 'other-device');
  assert.notEqual(describeSyncError(mine), describeSyncError(theirs));
  assert.match(describeSyncError(mine), /Update the app/);
  assert.equal(new SyncError('unreadable', 'x').outdated, undefined, 'no other code carries it');
});

test('an account file from a newer keepwell asks for an update, and a damaged one is still unreadable', async () => {
  const { provider, a } = await two();
  const real = json(provider, 'keys/account.json');
  await put(provider, 'keys/account.json', { ...real, format: 2 });
  await assert.rejects(a.accountKey(), updateNeeded('this-device'));
  await assert.rejects((await device(provider)).keyStatus(), updateNeeded('this-device'), 'a device that never had the key is told the same');
  for (const format of [0, '2', 1.5, null]) {
    await put(provider, 'keys/account.json', { ...real, format });
    await assert.rejects(a.accountKey(), isCode('unreadable'), `format ${JSON.stringify(format)} is damage, not a newer version`);
  }
  await put(provider, 'keys/account.json', real);
  await a.accountKey();
});

test('pairing across versions: an older request names the other device, a newer one this device', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider);
  await a.setUpAccountKey('Mac');
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  const path = [...provider.files.keys()].find((n) => n.startsWith('pairing/') && n.endsWith('.req')) as string;
  const real = json(provider, path);
  await put(provider, path, { ...real, format: 1 });
  await assert.rejects(a.approvePairing(code), updateNeeded('other-device'));
  await put(provider, path, { ...real, format: 4 });
  await assert.rejects(a.approvePairing(code), updateNeeded('this-device'));
  await put(provider, path, { ...real, format: 0 });
  await assert.rejects(a.approvePairing(code), isCode('wrong-code'), 'a format that never existed is a bad request, as before');
  await put(provider, path, real);
  await a.approvePairing(code);
  await b.checkPairing();
  assert.equal(await b.status(), 'ready');
});

test('a home computer invite from a newer keepwell asks for an update, and a damaged one is a wrong code', () => {
  const invite = (body: unknown) => `keepwell-home:${Buffer.from(JSON.stringify(body)).toString('base64url')}`;
  const body = { v: 1, home: 'aa', room: 'r', relay: 'https://relay.example', urls: [], secret: 's' };
  assert.equal(readHomeInvite(invite(body)).room, 'r', 'the test builds an invite this build reads');
  assert.throws(() => readHomeInvite(invite({ ...body, v: 2 })), updateNeeded('this-device'));
  assert.throws(() => readHomeInvite(invite({ ...body, v: 0 })), isCode('wrong-code'));
  assert.throws(() => readHomeInvite(invite({ ...body, v: '2' })), isCode('wrong-code'));
});

test('a sealed store holding the mark of a later name format stops this build instead of listing it as empty', async () => {
  const raw = memorySyncProvider();
  const key = new Uint8Array(32).fill(7);
  const store = sealedProvider(raw, async () => key, 'browser');
  await store.write('t', 'browser/notes', utf8('hello'), null, 1);
  assert.deepEqual((await store.list('t')).map((e) => e.name), ['browser/notes'], "this build's own mark, under an old-style name, does not stop it");
  assert.equal(raw.files.size, 2, 'the listing left that mark');
  await raw.write('t', await sealName(await sealKeysOf(key), 'browser/UPGRADE KEEPWELL'), new Uint8Array([1]), null, 1);
  await assert.rejects(store.list('t'), updateNeeded('this-device'));
});

test('a store that answers 426 asks for an update, and any other refusal is still an http error', async () => {
  const server = tiamatServer();
  let status = 0;
  const fetchFn = ((input: string | URL | Request, init?: RequestInit) => (status && String(input).includes('/v1/store') ? Promise.resolve(new Response('store-lock 1', { status })) : server.fetch(input, init))) as typeof fetch;
  const sync = createSync({ provider: tiamat({ clientId: 'browser-app', folder: 'browser', fetch: fetchFn, retries: 0 }), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: server.fetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  await sync.setUpAccountKey('Mac');
  await sync.pull();
  status = 426;
  await assert.rejects(sync.pull(), (e: unknown) => updateNeeded('this-device')(e) && (e as SyncError).status === 426);
  status = 403;
  await assert.rejects(sync.pull(), isCode('http'));
});

test('each device states what it reads in its roster entry, signed under the account key', async () => {
  const { provider, a, b } = await two();
  const roster = await a.devices();
  assert.deepEqual(plain(roster.map((d) => d.speaks)), [JSON.parse(speaksText()), JSON.parse(speaksText())]);
  assert.ok(roster.every((d) => syncReads(d.speaks, 'file', 1)));
  const [first] = [...provider.files.keys()].filter((n) => n.startsWith('devices/')).sort() as [string];
  const real = json(provider, first);
  const speaksOf = async (id: string) => (await b.devices()).find((d) => d.deviceId === id);

  const newer = JSON.stringify({ keepwell: '9.0.0', formats: { file: [1, 9] } });
  await put(provider, first, { ...real, speaks: newer });
  assert.equal((await speaksOf(real.deviceId))?.speaks, null, 'a statement edited by whoever holds the folder is dropped');
  assert.equal((await speaksOf(real.deviceId))?.signed, true, 'and the entry itself still checks');

  const { speaks: _s, speaksMac: _m, ...before } = real;
  await put(provider, first, before);
  assert.equal((await speaksOf(real.deviceId))?.speaks, null, 'an entry from a release before statements states nothing');
  assert.equal((await speaksOf(real.deviceId))?.signed, true, 'and is still a signed device');
});

test("a statement copied from another device's entry does not check under this one's id", async () => {
  const { provider, b } = await two();
  const [first, second] = [...provider.files.keys()].filter((n) => n.startsWith('devices/')).sort() as [string, string];
  const real = json(provider, first);
  const other = json(provider, second);
  assert.notEqual(real.speaksMac, other.speaksMac, 'the same text has a different MAC per device');
  await put(provider, first, { ...real, speaksMac: other.speaksMac });
  assert.equal((await b.devices()).find((d) => d.deviceId === real.deviceId)?.speaks, null);
});

test('a device whose entry states an older build rewrites it on its next sync, and a key change keeps every statement', async () => {
  const provider = memorySyncProvider();
  const kv = memoryKv();
  const keyStore = memoryKeyStore();
  const a = await device(provider, kv, keyStore);
  await a.setUpAccountKey('Mac');
  const b = await device(provider);
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  await b.checkPairing();
  const own = (await a.devices()).find((d) => d.thisDevice)?.deviceId as string;
  const path = `devices/${own}.json`;
  const { speaks: _s, speaksMac: _m, ...before } = json(provider, path);
  await put(provider, path, before);
  assert.equal((await b.devices()).find((d) => d.deviceId === own)?.speaks, null, 'as left by the release before');
  // A fresh start of the same device, as after the app updated.
  const restarted = createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  await restarted.accountKey();
  assert.equal((await b.devices()).find((d) => d.deviceId === own)?.speaks?.keepwell, SYNC_KEEPWELL_VERSION);

  const c = await device(provider);
  const third = await c.requestPairing('Phone');
  await a.approvePairing(third.code);
  await c.checkPairing();
  for (const d of [a, b, c]) await d.devices();
  await a.revokeDevices([(await c.deviceId()).toLowerCase()]);
  assert.equal(await b.keyStatus(), 'paired', 'the iPad took the new key');
  const after = await b.devices();
  assert.equal(after.length, 2);
  assert.ok(after.every((d) => d.signed && d.speaks?.keepwell === SYNC_KEEPWELL_VERSION), 'both statements check under the new key');
});

async function lanHome(t: After) {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-versions-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const host = createHomeHost({ files: folderFiles(dir), kv: memoryKv() });
  const { server } = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1' });
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  return { host, url: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}` };
}
const homePublic = (invite: string) => Uint8Array.from(atob(readHomeInvite(invite).home.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

test('a home computer and a device tell each other what they run: in the hello answer, and in the first request after it', async (t) => {
  const { host, url } = await lanHome(t);
  const heard: (SyncSpeaks | null)[] = [];
  const sync = createSync({ provider: home({ folder: 'player', deviceName: 'Phone', direct: false, onSpeaks: (s) => heard.push(s) }), kv: memoryKv(), redirectUri: 'https://app.example/cb' });
  await sync.signInWithCode(await host.invite({ urls: [url] }));
  assert.equal(await sync.push({ name: 'a', text: '1' }), null);
  assert.deepEqual(plain(heard), [JSON.parse(speaksText())], 'one hello, one statement');
  const [paired] = await host.devices();
  assert.deepEqual(plain(paired?.speaks), JSON.parse(speaksText()));
});

test('a device on a release before statements pairs and works, and the home computer lists it as having stated nothing', async (t) => {
  const { host } = await lanHome(t);
  const invite = await host.invite({ urls: [] });
  const keys = await newHomeKeyPair();
  const ask = async (op: unknown) => {
    const request = await sealRequestV2(keys, homePublic(invite), utf8(JSON.stringify(op)), Date.now());
    return JSON.parse(new TextDecoder().decode(await request.open((await host.handle(request.bytes)) as Uint8Array)));
  };
  assert.equal((await ask({ op: 'pair', secret: readHomeInvite(invite).secret, deviceName: 'Old phone' })).ok, true);
  assert.equal((await ask({ op: 'list' })).ok, true);
  const [paired] = await host.devices();
  assert.equal(paired?.name, 'Old phone');
  assert.equal(paired?.speaks, undefined);
  // The same device after its app updates: its next request states what it runs, and a malformed statement changes nothing.
  assert.equal((await ask({ op: 'list', speaks: { keepwell: '0.9.0', formats: { 'home-channel': [2, 4] } } })).ok, true);
  assert.equal((await host.devices())[0]?.speaks?.keepwell, '0.9.0');
  assert.equal((await ask({ op: 'list', speaks: { keepwell: '1.0.0', formats: { file: [3, 1] } } })).ok, true);
  assert.equal((await host.devices())[0]?.speaks?.keepwell, '0.9.0');
});

test('a request the home computer does not know is answered with update-needed, naming the home computer', async (t) => {
  const { host, url } = await lanHome(t);
  const transport = newTransport({ direct: false });
  const { credential, secret } = await credentialFromInvite(await host.invite({ urls: [url] }));
  await transport.call(credential, { op: 'pair', secret, deviceName: 'Phone' });
  await assert.rejects(transport.call(credential, { op: 'laterThing' }), (e: unknown) => updateNeeded('other-device')(e) && /home computer/.test((e as Error).message));
  assert.equal((await transport.call(credential, { op: 'list' })).ok, true, 'and the device carries on with what both know');
});

test('the notice is built only for a request of a channel version this build does not open', async () => {
  const keys = await newHomeKeyPair();
  const to = (await newHomeKeyPair()).publicKey;
  const current = (await sealRequest(keys, to, new Uint8Array(), Date.now())).bytes;
  const withVersion = (digit: string) => {
    const copy = new Uint8Array(current);
    copy[3] = digit.charCodeAt(0);
    return copy;
  };
  assert.equal(homeVersionNotice(current), null, 'what this build opens gets a sealed answer or none');
  assert.equal(homeVersionNotice(withVersion('2')), null);
  for (const digit of ['1', '4', '9']) {
    const notice = homeVersionNotice(withVersion(digit)) as Uint8Array;
    assert.equal(new TextDecoder().decode(notice.subarray(0, 4)), 'kwh0', digit);
    assert.equal(notice[4], 2);
    assert.deepEqual([...notice.subarray(5, 21)], [...current.subarray(5, 21)], 'it carries the request id');
    assert.deepEqual(JSON.parse(new TextDecoder().decode(notice.subarray(21))), { speaks: { keepwell: SYNC_KEEPWELL_VERSION, formats: { 'home-channel': [...SYNC_FORMATS['home-channel']] } } });
  }
  assert.equal(homeVersionNotice(withVersion('0')), null, 'a notice is never answered with a notice');
  assert.equal(homeVersionNotice(withVersion('a')), null);
  assert.equal(homeVersionNotice(utf8('kwh4')), null, 'too short to carry a request id');
  assert.equal(homeVersionNotice(utf8('GET / HTTP/1.1\r\nHost: example\r\n\r\n')), null);
  const answerKind = withVersion('4');
  answerKind[4] = 1;
  assert.equal(homeVersionNotice(answerKind), null, 'only a request is answered');
});

test('a device reads a notice as update-needed for the right side, and ignores one that proves nothing', async () => {
  const keys = await newHomeKeyPair();
  const to = (await newHomeKeyPair()).publicKey;
  const request = await sealRequest(keys, to, new Uint8Array(), Date.now());
  const id = request.bytes.subarray(5, 21);
  const notice = (range: unknown, requestId: Uint8Array = id, extra = '') => Uint8Array.from([...utf8('kwh0'), 2, ...requestId, ...utf8(JSON.stringify({ speaks: { keepwell: '1.2.0', formats: { 'home-channel': range } }, extra }))]);
  await assert.rejects(request.open(notice([4, 5])), (e: unknown) => updateNeeded('this-device')(e) && /1\.2\.0/.test((e as Error).message), 'the home computer opens only later versions');
  await assert.rejects(request.open(notice([1, 2])), updateNeeded('other-device'), 'the home computer opens only earlier versions');
  const notUpdate = (e: unknown) => !(e instanceof SyncError && e.code === 'update-needed');
  await assert.rejects(request.open(notice([2, 3])), notUpdate, 'it says it opens what was sent, so it explains nothing');
  await assert.rejects(request.open(notice([3, 6])), notUpdate);
  await assert.rejects(request.open(notice([4, 5], new Uint8Array(16).fill(1))), notUpdate, 'a notice for another request');
  await assert.rejects(request.open(notice([5, 4])), notUpdate, 'a statement that does not read');
  await assert.rejects(request.open(notice([4, 5], id, 'x'.repeat(5000))), notUpdate, 'far too long to be a notice');
  await assert.rejects(request.open(Uint8Array.from([...utf8('kwh0'), 2, ...id, ...utf8('{')])), notUpdate);
});

test('on the home network the notice is the body of the 400, and garbage still gets an empty one', async (t) => {
  const { url } = await lanHome(t);
  const keys = await newHomeKeyPair();
  const later = new Uint8Array((await sealRequest(keys, (await newHomeKeyPair()).publicKey, new Uint8Array(), Date.now())).bytes);
  later[3] = '4'.charCodeAt(0);
  const post = (body: Uint8Array) => fetch(`${url}/keepwell-home`, { method: 'POST', body: new Uint8Array(body) });
  const res = await post(later);
  assert.equal(res.status, 400, 'never a 200: a listener that could answer would have sealed it');
  assert.deepEqual([...new Uint8Array(await res.arrayBuffer())], [...(homeVersionNotice(later) as Uint8Array)]);
  const garbage = await post(utf8('hello there, this is long enough to hold a request id'));
  assert.equal(garbage.status, 400);
  assert.equal((await garbage.arrayBuffer()).byteLength, 0);
});

test('a device whose home computer answers only with notices reports update-needed, not that the computer is off', async (t) => {
  const { host, url } = await lanHome(t);
  let range: [number, number] | null = null;
  let wrongId = false;
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    if (!range) return fetch(input, init);
    const sent = new Uint8Array(init?.body as ArrayBuffer | Uint8Array<ArrayBuffer>);
    const id = wrongId ? new Uint8Array(16) : sent.subarray(5, 21);
    return new Response(Uint8Array.from([...utf8('kwh0'), 2, ...id, ...utf8(JSON.stringify({ speaks: { keepwell: '1.2.0', formats: { 'home-channel': range } } }))]), { status: 400 });
  }) as typeof fetch;
  const sync = createSync({ provider: home({ folder: 'player', deviceName: 'Phone', direct: false, fetch: fetchFn }), kv: memoryKv(), redirectUri: 'https://app.example/cb' });
  await sync.signInWithCode(await host.invite({ urls: [url] }));
  assert.equal(await sync.push({ name: 'a', text: '1' }), null);
  range = [4, 5];
  await assert.rejects(sync.pull(), updateNeeded('this-device'));
  range = [1, 2];
  await assert.rejects(sync.pull(), updateNeeded('other-device'));
  wrongId = true;
  await assert.rejects(sync.pull(), (e: unknown) => !(e instanceof SyncError && e.code === 'update-needed'), 'a notice for another request is not believed');
  range = null;
  assert.deepEqual((await sync.pull()).map((d) => d.name), [], 'nothing was downgraded or forgotten: the same device carries on');
});
