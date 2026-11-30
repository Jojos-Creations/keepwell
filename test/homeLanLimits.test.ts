import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSync } from '../src/engine.js';
import { home } from '../src/home.js';
import { HOME_REQUEST_HEAD_BYTES, homeVersionNotice } from '../src/homeChannel.js';
import { createHomeHost } from '../src/homeHost.js';
import { MAX_REQUEST_BYTES } from '../src/homeListener.js';
import { connectHomeRelay } from '../src/homeRelay.js';
import { folderFiles, HOME_LISTENER_DEFAULTS, type HomeListenerLimits, serveHomeOnLan } from '../src/node.js';
import type { SyncKv } from '../src/types.js';

type After = { after: (fn: () => Promise<void> | void) => void };
const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A home computer on loopback, and the bytes the server read from each connection, once it closed. */
async function lanHome(t: After, limits: HomeListenerLimits = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-limits-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const host = createHomeHost({ files: folderFiles(dir), kv: memoryKv() });
  const { server } = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1', limits });
  const read: number[] = [];
  server.on('connection', (s: Socket) => s.once('close', () => read.push(s.bytesRead)));
  t.after(() => closeServer(server));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { host, server, port, url: `http://127.0.0.1:${port}`, read };
}

const closeServer = (server: Server) =>
  new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });

/** A raw connection: what came back, and when the server closed it. */
function raw(port: number) {
  const socket = connect(port, '127.0.0.1');
  let text = '';
  socket.on('data', (d) => {
    text += d.toString('latin1');
  });
  socket.on('error', () => undefined);
  const opened = new Promise<void>((r) => socket.once('connect', () => r()));
  const closed = new Promise<string>((r) => socket.once('close', () => r(text)));
  let isClosed = false;
  void closed.then(() => {
    isClosed = true;
  });
  return { socket, opened, closed, isClosed: () => isClosed };
}

const headers = (length: number | null) =>
  `POST /keepwell-home HTTP/1.1\r\nHost: home\r\n${length === null ? 'Transfer-Encoding: chunked' : `Content-Length: ${length}`}\r\n\r\n`;

/** The first bytes of a version 3 request that names a device key no one paired. */
const strangerHead = () => Buffer.concat([Buffer.from('kwh3'), Buffer.from([0]), randomBytes(HOME_REQUEST_HEAD_BYTES - 5)]);

/** Writes `total` bytes after `first` as fast as the server takes them, until it closes the connection. */
async function flood(c: ReturnType<typeof raw>, first: Buffer, total: number) {
  await c.opened;
  c.socket.write(first);
  const block = Buffer.alloc(256 * 1024);
  for (let sent = first.length; sent < total && !c.isClosed(); sent += block.length) {
    if (!c.socket.write(block.subarray(0, Math.min(block.length, total - sent)))) {
      await Promise.race([new Promise((r) => c.socket.once('drain', r)), c.closed]);
    }
  }
  return c.closed;
}

// What one socket read can bring in past the point where the server decided: Node reads 64 KiB at a time.
const ONE_READ = 64 * 1024;

test('a request declaring more than the limit is refused before any of its body is read', async (t) => {
  const { port, read } = await lanHome(t);
  const answer = await flood(raw(port), Buffer.from(headers(MAX_REQUEST_BYTES + 1)), 32 * 1024 * 1024);
  assert.ok(answer === '' || answer.startsWith('HTTP/1.1 413'), answer.slice(0, 40));
  await sleep(20);
  assert.equal(read.length, 1);
  assert.ok(read[0]! <= ONE_READ, `read ${read[0]}`);
});

test('a request that names no paired device is read no further than its first bytes when it declares too much', async (t) => {
  const { port, read } = await lanHome(t);
  const length = 16 * 1024 * 1024;
  const answer = await flood(raw(port), Buffer.concat([Buffer.from(headers(length)), strangerHead()]), length);
  assert.ok(answer === '' || answer.startsWith('HTTP/1.1 413'), answer.slice(0, 40));
  // Bytes that are not a sealed request at all are refused after the same first read.
  const junk = await flood(raw(port), Buffer.concat([Buffer.from(headers(length)), Buffer.alloc(HOME_REQUEST_HEAD_BYTES, 0x41)]), length);
  assert.ok(junk === '' || junk.startsWith('HTTP/1.1 400'), junk.slice(0, 40));
  await sleep(20);
  assert.equal(read.length, 2);
  for (const n of read) assert.ok(n <= ONE_READ, `read ${n} of ${length}`);
});

test('a request that names no paired device and sends no length is cut at the stranger limit', async (t) => {
  const { port, read } = await lanHome(t);
  const c = raw(port);
  await c.opened;
  const chunk = (b: Buffer) => Buffer.concat([Buffer.from(`${b.length.toString(16)}\r\n`), b, Buffer.from('\r\n')]);
  c.socket.write(Buffer.concat([Buffer.from(headers(null)), chunk(strangerHead())]));
  const piece = chunk(Buffer.alloc(8 * 1024));
  for (let i = 0; i < 4096 && !c.isClosed(); i++) {
    if (!c.socket.write(piece)) await Promise.race([new Promise((r) => c.socket.once('drain', r)), c.closed]);
  }
  const text = await c.closed;
  assert.ok(text === '' || text.startsWith('HTTP/1.1 413'), text.slice(0, 40));
  await sleep(20);
  assert.ok(read[0]! <= HOME_LISTENER_DEFAULTS.maxStrangerRequestBytes + ONE_READ, `read ${read[0]}`);
});

test('headers trickled a byte at a time are cut by the handshake timeout', async (t) => {
  const { port } = await lanHome(t, { handshakeTimeoutMs: 300 });
  const c = raw(port);
  await c.opened;
  const started = Date.now();
  const text = `POST /keepwell-home HTTP/1.1\r\nHost: home\r\nX-Slow: ${'a'.repeat(1000)}`;
  for (let i = 0; i < text.length && !c.isClosed(); i++) {
    c.socket.write(text[i]!);
    await sleep(25);
  }
  await c.closed;
  const took = Date.now() - started;
  assert.ok(took < 2000, `closed after ${took} ms`);
});

test('a body that stops after its first bytes is cut by the idle timeout, and one trickled forever by the request timeout', async (t) => {
  // The whole-request timeout is far off here, so only the idle timeout can close it this soon.
  const idleOnly = await lanHome(t, { idleTimeoutMs: 300, handshakeTimeoutMs: 300, requestTimeoutMs: 20_000 });
  const stalled = raw(idleOnly.port);
  await stalled.opened;
  const started = Date.now();
  stalled.socket.write(Buffer.concat([Buffer.from(headers(1000)), strangerHead()]));
  await stalled.closed;
  assert.ok(Date.now() - started < 1500, `stalled body closed after ${Date.now() - started} ms`);

  const { port } = await lanHome(t, { idleTimeoutMs: 300, handshakeTimeoutMs: 300, requestTimeoutMs: 800 });
  const trickle = raw(port);
  await trickle.opened;
  const begun = Date.now();
  trickle.socket.write(Buffer.concat([Buffer.from(headers(60_000)), strangerHead()]));
  for (let i = 0; i < 200 && !trickle.isClosed(); i++) {
    trickle.socket.write(Buffer.alloc(10));
    await sleep(100);
  }
  await trickle.closed;
  const took = Date.now() - begun;
  assert.ok(took >= 700 && took < 3000, `trickled body closed after ${took} ms`);
});

test('the connection caps hold, per address and in total, and free up when connections close', async (t) => {
  const perAddress = await lanHome(t, { maxConnectionsPerAddress: 2 });
  const open = async (port: number, n: number) => {
    const cs = Array.from({ length: n }, () => raw(port));
    await Promise.all(cs.map((c) => c.opened));
    await sleep(150);
    return cs;
  };
  const first = await open(perAddress.port, 3);
  assert.deepEqual(first.map((c) => c.isClosed()), [false, false, true]);
  for (const c of first) c.socket.destroy();
  await Promise.all(first.map((c) => c.closed));
  await sleep(50);
  const again = await open(perAddress.port, 2);
  assert.deepEqual(again.map((c) => c.isClosed()), [false, false]);
  for (const c of again) c.socket.destroy();

  const total = await lanHome(t, { maxConnections: 2, maxConnectionsPerAddress: 10 });
  const many = await open(total.port, 3);
  assert.deepEqual(many.map((c) => c.isClosed()), [false, false, true]);
  for (const c of many) c.socket.destroy();
});

test('a connection from an address the listener does not accept is closed before anything is read', async (t) => {
  const seen: string[] = [];
  const { port, read } = await lanHome(t, {
    acceptFrom: (a) => {
      seen.push(a);
      return false;
    },
  });
  const c = raw(port);
  await c.opened;
  c.socket.write(headers(10));
  assert.equal(await c.closed, '');
  await sleep(20);
  assert.deepEqual(seen, ['127.0.0.1']);
  assert.deepEqual(read, [0]);
  const throwing = await lanHome(t, {
    acceptFrom: () => {
      throw new Error('broken check');
    },
  });
  assert.equal(await raw(throwing.port).closed, '');
});

test('bytes held across connections are capped, and a closed connection gives its share back', async (t) => {
  const { port } = await lanHome(t, { maxBufferedBytes: 100_000 });
  const holding = raw(port);
  await holding.opened;
  holding.socket.write(Buffer.concat([Buffer.from(headers(60_000)), strangerHead()]));
  await sleep(150);
  const over = raw(port);
  await over.opened;
  over.socket.write(Buffer.concat([Buffer.from(headers(60_000)), strangerHead()]));
  assert.match(await over.closed, /^HTTP\/1\.1 503/);
  holding.socket.destroy();
  await holding.closed;
  await sleep(50);
  // Let in now, read whole, and answered as any request that does not open.
  const res = await fetch(`http://127.0.0.1:${port}/keepwell-home`, { method: 'POST', body: Buffer.concat([strangerHead(), Buffer.alloc(60_000 - HOME_REQUEST_HEAD_BYTES)]) });
  assert.equal(res.status, 400);
});

test('a request in a version this build does not open is told so, however long it is', async (t) => {
  const { url } = await lanHome(t);
  const request = Buffer.concat([Buffer.from('kwh9'), Buffer.from([0]), randomBytes(16), randomBytes(300_000)]);
  const res = await fetch(`${url}/keepwell-home`, { method: 'POST', body: request });
  assert.equal(res.status, 400);
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), homeVersionNotice(request));
});

test('after a storm of refused and abandoned connections, pairing and sync still work, past the stranger limit once paired', async (t) => {
  const { host, url, port } = await lanHome(t, { maxStrangerRequestBytes: 4096 });
  const storm = Array.from({ length: 40 }, () => raw(port));
  await Promise.all(storm.map((c) => c.opened.catch(() => undefined)));
  for (const [i, c] of storm.entries()) c.socket.write(Buffer.concat([Buffer.from(headers(50_000)), i % 2 ? strangerHead() : Buffer.from('half')]));
  await sleep(50);
  for (const c of storm) c.socket.destroy();
  await Promise.all(storm.map((c) => c.closed));
  const device = () => createSync({ provider: home({ folder: 'player', deviceName: 'Phone' }), kv: memoryKv(), redirectUri: 'https://app.example/cb' });
  const a = device();
  const b = device();
  await a.signInWithCode(await host.invite({ urls: [url] }));
  await b.signInWithCode(await host.invite({ urls: [url] }));
  const big = JSON.stringify(randomBytes(20_000).toString('base64'));
  assert.equal(await a.push({ name: 'big', text: big }), null);
  assert.deepEqual((await b.pull()).map((d) => [d.name, d.text]), [['big', big]]);
});

test('headers longer than the limit are answered 431', async (t) => {
  const { port } = await lanHome(t, { maxHeaderBytes: 1024 });
  const c = raw(port);
  await c.opened;
  c.socket.write(`POST /keepwell-home HTTP/1.1\r\nHost: home\r\nX-Long: ${'a'.repeat(4096)}\r\nContent-Length: 0\r\n\r\n`);
  assert.match(await c.closed, /^HTTP\/1\.1 431/);
});

test('the time a host takes to answer, such as a watch, does not count against the request timeout', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-limits-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const real = createHomeHost({ files: folderFiles(dir), kv: memoryKv() });
  const slow = { ...real, handle: async () => {
      await sleep(1200);
      return null;
    },
  };
  const { server } = await serveHomeOnLan(slow, { port: 0, hostname: '127.0.0.1', limits: { requestTimeoutMs: 300, handshakeTimeoutMs: 300, idleTimeoutMs: 300 } });
  t.after(() => closeServer(server));
  const address = server.address();
  const res = await fetch(`http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/keepwell-home`, { method: 'POST', body: Buffer.concat([strangerHead(), Buffer.alloc(100)]) });
  assert.equal(res.status, 400);
});

test('through the relay, the requests being answered at once are capped, and a long one from a stranger is not opened', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-limits-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const real = createHomeHost({ files: folderFiles(dir), kv: memoryKv() });
  let calls = 0;
  let release = () => undefined as void;
  let gate = new Promise<void>((r) => {
    release = r;
  });
  const host = {
    ...real,
    handle: async () => {
      calls++;
      await gate;
      return null;
    },
  };
  type Listener = (event: unknown) => void;
  const listeners = new Map<string, Listener[]>();
  const socket = {
    readyState: 1,
    OPEN: 1,
    binaryType: 'arraybuffer',
    addEventListener: (type: string, fn: Listener) => listeners.set(type, [...(listeners.get(type) ?? []), fn]),
    send: () => undefined,
    close: () => undefined,
  };
  const connection = connectHomeRelay(host, { token: async () => 'tok', webSocket: () => socket as unknown as WebSocket });
  t.after(() => connection.close());
  for (let i = 0; i < 100 && !listeners.has('message'); i++) await sleep(10);
  const frame = (body: Buffer) => {
    const bytes = Buffer.concat([Buffer.alloc(4, 1), body]);
    for (const fn of listeners.get('message') ?? []) fn({ data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) });
  };
  for (let i = 0; i < 40; i++) frame(Buffer.alloc(10));
  await sleep(50);
  assert.equal(calls, 32);
  release();
  gate = Promise.resolve();
  await sleep(50);
  for (let i = 0; i < 5; i++) frame(Buffer.alloc(10));
  await sleep(50);
  assert.equal(calls, 37);
  frame(Buffer.concat([strangerHead(), Buffer.alloc(100 * 1024)]));
  await sleep(50);
  assert.equal(calls, 37);
  frame(Buffer.concat([strangerHead(), Buffer.alloc(1024)]));
  await sleep(50);
  assert.equal(calls, 38);
});
