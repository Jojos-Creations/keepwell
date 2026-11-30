/** Version safety on the paths away from the home network, and for each stored format a newer version can turn up in. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SyncError, connectHomeRelay, createHomeHost, createSync, home, homeVersionNotice, memoryKeyStore, memorySyncProvider, serveHomeMailbox } from '../src/index.js';
import type { SyncKv } from '../src/index.js';
import { newHomeKeyPair, sealRequest } from '../src/homeChannel.js';
import { mailboxRequest } from '../src/homeDirect.js';
import { readShared } from '../src/homeHost.js';
import { folderFiles } from '../src/node.js';
import { recoveryCopyAt } from '../src/recoveryCopy.js';
import { sealedProvider } from '../src/sealed.js';

type After = { after: (fn: () => Promise<void> | void) => void };
type Memory = ReturnType<typeof memorySyncProvider>;

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const updateThis = (e: unknown) => e instanceof SyncError && e.code === 'update-needed' && e.outdated === 'this-device';
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const utf8 = (s: string) => new TextEncoder().encode(s);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function device(provider: Memory) {
  const sync = createSync({ provider, kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}
const bytesOf = (p: Memory, name: string) => new Uint8Array(p.files.get(name)?.bytes ?? new Uint8Array());
const rewrite = (p: Memory, name: string, bytes: Uint8Array) => p.write('t', name, new Uint8Array(bytes), p.files.get(name)?.rev ?? null, 1);
const withFirst = (bytes: Uint8Array, first: number) => {
  const copy = new Uint8Array(bytes);
  copy[0] = first;
  return copy;
};
const withLastFlipped = (bytes: Uint8Array) => {
  const copy = new Uint8Array(bytes);
  copy[copy.length - 1] = (copy[copy.length - 1] as number) ^ 1;
  return copy;
};
const jsonOf = (p: Memory, name: string) => JSON.parse(Buffer.from(bytesOf(p, name)).toString()) as Record<string, unknown>;
const putJson = (p: Memory, name: string, value: unknown) => rewrite(p, name, utf8(JSON.stringify(value)));

test('a sealed body in a later version asks for an update, and one that is damaged is unreadable', async () => {
  const raw = memorySyncProvider();
  const store = sealedProvider(raw, async () => new Uint8Array(32).fill(7), 'browser');
  await store.write('t', 'browser/notes', utf8('hello'), null, 1);
  const name = [...raw.files.keys()].find((n) => bytesOf(raw, n).length > 1) as string;
  const real = bytesOf(raw, name);
  await rewrite(raw, name, withFirst(real, 4));
  await assert.rejects(store.read('t', 'browser/notes'), updateThis);
  await rewrite(raw, name, withLastFlipped(real));
  await assert.rejects(store.read('t', 'browser/notes'), isCode('unreadable'));
  await rewrite(raw, name, withFirst(real, 0));
  await assert.rejects(store.read('t', 'browser/notes'), isCode('unreadable'), 'a version that never existed is damage');
});

test('a file whose index or chunk is in a later version asks for an update, and a damaged one is unreadable', async () => {
  const p = memorySyncProvider();
  const sync = await device(p);
  const fileId = 'f'.repeat(32);
  const key = new Uint8Array(32).fill(9);
  const { version } = await sync.uploadFileVersion(fileId, key, utf8('a file'));
  const names = [...p.files.keys()].filter((n) => n.startsWith(`files/${fileId}/${version}/`));
  const index = names.find((n) => n.endsWith('/index')) as string;
  const chunk = names.find((n) => n !== index) as string;
  const realIndex = bytesOf(p, index);
  const realChunk = bytesOf(p, chunk);
  await rewrite(p, index, withFirst(realIndex, 2));
  await assert.rejects(sync.readFileVersion(fileId, key, version), updateThis);
  await rewrite(p, index, withFirst(realIndex, 0));
  await assert.rejects(sync.readFileVersion(fileId, key, version), isCode('unreadable'));
  await rewrite(p, index, realIndex);
  await rewrite(p, chunk, withFirst(realChunk, 2));
  await assert.rejects(sync.readFileVersion(fileId, key, version), updateThis);
  await rewrite(p, chunk, withLastFlipped(realChunk));
  await assert.rejects(sync.readFileVersion(fileId, key, version), isCode('unreadable'));
  await rewrite(p, chunk, realChunk);
  assert.deepEqual(await sync.readFileVersion(fileId, key, version), utf8('a file'));
});

test('a file head in a later version asks for an update on read and on write, and a damaged one is unreadable', async () => {
  const p = memorySyncProvider();
  const sync = await device(p);
  const fileId = 'e'.repeat(32);
  const key = new Uint8Array(32).fill(5);
  const { version } = await sync.uploadFileVersion(fileId, key, utf8('a file'));
  await sync.setFileHead(fileId, key, version);
  const name = `files/${fileId}/head`;
  const real = bytesOf(p, name);
  await rewrite(p, name, withFirst(real, 2));
  await assert.rejects(sync.fileHead(fileId, key), updateThis);
  await assert.rejects(sync.setFileHead(fileId, key, version), updateThis, 'and it is not written over');
  assert.equal(bytesOf(p, name)[0], 2);
  await rewrite(p, name, withLastFlipped(real));
  await assert.rejects(sync.fileHead(fileId, key), isCode('unreadable'));
});

test('a recovery copy in a later format asks for an update, and one in no format is unreadable', async () => {
  const copyOf = (format: unknown) => recoveryCopyAt((async () => Response.json({ kind: 'pin', storedAt: 1, box: JSON.stringify({ format, sealed: 'x' }) })) as typeof fetch, 'https://account.example', 't');
  await assert.rejects(copyOf(2).read(), updateThis);
  await assert.rejects(copyOf(0).read(), isCode('unreadable'));
  await assert.rejects(copyOf('2').read(), isCode('unreadable'));
  assert.equal((await copyOf(1).read()).sealed, 'x');
});

test('a pairing grant and the retired keys in a later format ask for an update, and damaged ones keep their old errors', async () => {
  const p = memorySyncProvider();
  const a = await device(p);
  await a.setUpAccountKey('Mac');
  const b = await device(p);
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  const grant = [...p.files.keys()].find((n) => n.startsWith('pairing/') && n.endsWith('.grant')) as string;
  const realGrant = jsonOf(p, grant);
  await putJson(p, grant, { ...realGrant, format: 4 });
  await assert.rejects(b.checkPairing(), updateThis);
  await putJson(p, grant, { ...realGrant, format: 0 });
  await assert.rejects(b.checkPairing(), isCode('wrong-code'));
  await putJson(p, grant, realGrant);
  assert.equal(await b.checkPairing(), 'paired');

  const c = await device(p);
  const third = await c.requestPairing('Phone');
  await a.approvePairing(third.code);
  await c.checkPairing();
  for (const d of [a, b, c]) await d.devices();
  await a.revokeDevices([(await c.deviceId()).toLowerCase()]);
  const retired = [...p.files.keys()].find((n) => n.startsWith('keys/retired/')) as string;
  const realRetired = jsonOf(p, retired);
  await putJson(p, retired, { ...realRetired, format: 2 });
  await assert.rejects(a.retiredKeys(), updateThis);
  await putJson(p, retired, { ...realRetired, format: 0 });
  await assert.rejects(a.retiredKeys(), isCode('unreadable'));
});

type Listener = (event: { data?: unknown }) => void;
class FakeSocket {
  readonly OPEN = 1;
  readyState = 0;
  binaryType = 'blob';
  peerSend: (data: Uint8Array) => void = () => undefined;
  private readonly listeners = new Map<string, Listener[]>();
  addEventListener(type: string, fn: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  emit(type: string, event: { data?: unknown } = {}) {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  send(data: Uint8Array) {
    this.peerSend(data);
  }
  close() {
    this.readyState = 3;
    this.emit('close');
  }
  openSoon() {
    setTimeout(() => {
      this.readyState = 1;
      this.emit('open');
    }, 0);
    return this as unknown as WebSocket;
  }
}
async function hostIn(t: After) {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-version-paths-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return createHomeHost({ files: folderFiles(dir), kv: memoryKv() });
}
/** A hello as a device on a later channel version would send it: this build's bytes with the version digit raised. */
const laterRequest = async () => {
  const request = await sealRequest(await newHomeKeyPair(), (await newHomeKeyPair()).publicKey, new Uint8Array(), Date.now());
  const copy = new Uint8Array(request.bytes);
  copy[3] = '4'.charCodeAt(0);
  return copy;
};
const noticeFor = (id: Uint8Array, range: [number, number]) => Uint8Array.from([...utf8('kwh0'), 2, ...id, ...utf8(JSON.stringify({ speaks: { keepwell: '1.2.0', formats: { 'home-channel': range } } }))]);

test('through the relay, a home computer answers a later channel version with the notice on that connection', async (t) => {
  const host = await hostIn(t);
  const socket = new FakeSocket();
  const sent: Uint8Array[] = [];
  socket.peerSend = (data) => sent.push(new Uint8Array(data));
  const connection = connectHomeRelay(host, { token: async () => 'token', webSocket: () => socket.openSoon() });
  t.after(() => connection.close());
  await pause(50);
  const request = await laterRequest();
  const framed = new Uint8Array(4 + request.length);
  framed.set([0, 0, 0, 7]);
  framed.set(request, 4);
  socket.emit('message', { data: framed.buffer });
  await pause(200);
  assert.equal(sent.length, 1);
  assert.deepEqual([...(sent[0] as Uint8Array).subarray(0, 4)], [0, 0, 0, 7], 'addressed to the connection that asked');
  assert.deepEqual([...(sent[0] as Uint8Array).subarray(4)], [...(homeVersionNotice(request) as Uint8Array)]);
});

test('through the mailbox, a home computer answers a later channel version with the notice', async () => {
  const request = await laterRequest();
  let given = false;
  const out: Uint8Array[] = [];
  const stop = new AbortController();
  const mailbox = {
    send: async (_box: string, data: Uint8Array) => {
      out.push(data);
      stop.abort();
    },
    take: async () => {
      if (given) return [];
      given = true;
      return [request];
    },
    wait: async () => pause(20),
  };
  await serveHomeMailbox(mailbox as never, async () => null, stop.signal);
  assert.deepEqual([...(out[0] as Uint8Array)], [...(homeVersionNotice(request) as Uint8Array)]);
});

test('a device takes a notice from the mailbox as the answer to its request, and reads it as update-needed', async () => {
  const request = await sealRequest(await newHomeKeyPair(), (await newHomeKeyPair()).publicKey, new Uint8Array(), Date.now());
  const notice = noticeFor(request.bytes.subarray(5, 21), [4, 5]);
  const other = noticeFor(new Uint8Array(16).fill(3), [4, 5]);
  const mailbox = { send: async () => undefined, take: async (_box: string, mine?: (b: Uint8Array) => boolean) => [other, notice].filter((b) => !mine || mine(b)), wait: async () => undefined };
  const answer = await mailboxRequest(mailbox as never, request.bytes, request.requestId, 1000);
  assert.deepEqual([...answer], [...notice], 'the one for its own request, not another device\'s');
  await assert.rejects(request.open(answer), updateThis);
});

test('away from home, a device answered only by a notice through the relay reports update-needed without waiting out a timeout', async (t) => {
  const host = await hostIn(t);
  let lanUp = true;
  const lan = (async (_url: unknown, init: RequestInit = {}) => {
    if (!lanUp) throw new TypeError('fetch failed');
    const answer = await host.handle(new Uint8Array(init.body as ArrayBuffer));
    return answer ? new Response(new Uint8Array(answer)) : new Response(null, { status: 400 });
  }) as typeof fetch;
  const webSocket = () => {
    const socket = new FakeSocket();
    socket.peerSend = (data) => {
      const notice = noticeFor(data.subarray(5, 21), [4, 5]);
      setTimeout(() => socket.emit('message', { data: notice.buffer }), 0);
    };
    return socket.openSoon();
  };
  const sync = createSync({ provider: home({ folder: 'app', deviceName: 'Phone', fetch: lan, webSocket, direct: false }), kv: memoryKv(), redirectUri: 'https://app.example/cb' });
  await sync.signInWithCode(await host.invite({ urls: ['http://home.invalid'] }));
  await sync.push({ name: 'a', text: '1' });
  lanUp = false;
  const started = Date.now();
  await assert.rejects(sync.pull(), updateThis);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
});

test("a partner computer's list of devices keeps a statement that reads and drops one that does not", () => {
  const device = { id: 'aa', name: 'Phone', pairedAt: 5 };
  const merged = (speaks: unknown) => readShared({ devices: [{ ...device, speaks }], changes: {}, removed: {}, homes: {} }).devices[0];
  assert.equal(merged({ keepwell: '0.9.0', formats: { file: [1, 2] } })?.speaks?.keepwell, '0.9.0');
  for (const bad of [null, 'text', 7, { keepwell: '0.9.0', formats: { file: [2, 1] } }]) {
    const kept = merged(bad);
    assert.equal(kept?.name, 'Phone', 'the device is kept');
    assert.equal(kept && 'speaks' in kept, false, JSON.stringify(bad));
  }
});
