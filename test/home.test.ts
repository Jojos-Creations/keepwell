/** keepwell: a home computer as storage, paired with an invite, reached on the home network or through the relay. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SyncError, connectHomeRelay, createHomeHost, createSync, home, relayFreeInvite } from '../src/index.js';
import type { SyncKv, SyncProvider } from '../src/index.js';
import { folderFiles, serveHomeOnLan } from '../src/node.js';
import { newHomeKeyPair, sealRequest as sealRequestV3 } from '../src/homeChannel.js';
import { NOW, hello, memoryFiles, memoryKv as fuzzKv, pairedState } from './fuzz/home.js';
import { sealRequest } from './helpers/kwh2.js';
import { readHomeInvite } from '../src/homeHost.js';
import { signTicket, ticketExpiry, verifyTicket } from '../src/homeTicket.js';

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

async function tempDir(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-home-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A home computer listening on loopback, as it would on the home network. */
async function lanHome(t: { after: (fn: () => Promise<void>) => void }) {
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv() });
  const { server } = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1' });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  return { host, url };
}

const deviceOn = (provider: SyncProvider) => createSync({ provider, kv: memoryKv(), redirectUri: 'https://app.example/cb' });

test('two devices paired by invite sync documents through the home computer on the home network', async (t) => {
  const { host, url } = await lanHome(t);
  const a = deviceOn(home({ folder: 'player', deviceName: 'Phone' }));
  const b = deviceOn(home({ folder: 'player', deviceName: 'Laptop' }));
  await a.signInWithCode(await host.invite({ urls: [url] }));
  await b.signInWithCode(await host.invite({ urls: [url] }));
  assert.equal(await a.status(), 'ready');
  assert.equal(await a.push({ name: 'playlists', text: '["road trip"]' }), null);
  const pulled = await b.pull();
  assert.deepEqual(pulled.map((d) => [d.name, d.text]), [['playlists', '["road trip"]']]);
  assert.deepEqual((await host.devices()).map((d) => d.name).sort(), ['Laptop', 'Phone']);
});

test('an invite works once, and a removed device is signed out', async (t) => {
  const { host, url } = await lanHome(t);
  const invite = await host.invite({ urls: [url] });
  const a = deviceOn(home());
  await a.signInWithCode(invite);
  const b = deviceOn(home());
  await assert.rejects(b.signInWithCode(invite), (e: unknown) => e instanceof SyncError && e.code === 'expired');
  assert.equal(await b.status(), 'signed-out');
  const [paired] = await host.devices();
  await host.removeDevice(paired!.id);
  await assert.rejects(a.pull(), (e: unknown) => e instanceof SyncError && e.code === 'signed-out');
});

test('two requests with one partner invite at once pair only one computer', async (t) => {
  // A store that holds the first read made while armed until a second read arrives: pairing reads whether the computer
  // is locked between finding the invite and using it, so this holds the first request there until the second has
  // found the invite too.
  const map = new Map<string, string>();
  let armed = false;
  const waiting: (() => void)[] = [];
  let held = 0;
  const kv: SyncKv = {
    get: async (k) => {
      if (armed) {
        held++;
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (waiting.length === 2) {
            armed = false;
            for (const go of waiting.splice(0)) go();
          }
        });
      }
      return map.get(k);
    },
    set: async (k, v) => void map.set(k, v),
  };
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv });
  const invite = readHomeInvite(await host.invite({ urls: [], partner: true }));
  const homeKey = Uint8Array.from(atob(invite.home), (c) => c.charCodeAt(0));
  const body = new TextEncoder().encode(JSON.stringify({ op: 'pair', secret: invite.secret, deviceName: 'Second' }));
  const requests = [await sealRequest(await newHomeKeyPair(), homeKey, body, Date.now()), await sealRequest(await newHomeKeyPair(), homeKey, body, Date.now())];
  armed = true;
  const answers = await Promise.all(requests.map((r) => host.handle(r.bytes)));
  assert.equal(held, 2, 'both requests were held at the read, one waiting for the other');
  const read = await Promise.all(requests.map(async (r, i) => JSON.parse(new TextDecoder().decode(await r.open(answers[i]!))) as { ok?: boolean; error?: { code: string } }));
  assert.deepEqual(read.map((a) => (a.ok ? 'ok' : a.error?.code)).sort(), ['expired', 'ok']);
  assert.equal((await host.devices()).length, 1);
});

test('a change refused for a clock running fast is not served when the relay sends it again later', async (t) => {
  const clock = { t: 1_767_225_600_000 };
  const files = folderFiles(await tempDir(t));
  const host = createHomeHost({ files, kv: memoryKv(), now: () => clock.t });
  const invite = readHomeInvite(await host.invite({ urls: [] }));
  const homeKey = Uint8Array.from(atob(invite.home), (c) => c.charCodeAt(0));
  const device = await newHomeKeyPair();
  const ask = async (body: unknown, sentAt: number) => {
    const request = await sealRequest(device, homeKey, new TextEncoder().encode(JSON.stringify(body)), sentAt);
    return { request, answer: JSON.parse(new TextDecoder().decode(await request.open((await host.handle(request.bytes))!))) };
  };
  assert.equal((await ask({ op: 'pair', secret: invite.secret }, clock.t)).answer.ok, true);
  const fast = await ask({ op: 'write', name: 'doc', body: Buffer.from('old').toString('base64url'), ifRev: null, modifiedAt: 1 }, clock.t + 8 * 60_000);
  assert.equal(fast.answer.error.code, 'http');
  clock.t += 11 * 60_000;
  assert.equal(await host.handle(fast.request.bytes), null, 'the same request again is a replay');
  assert.equal(await files.read('doc'), null);
});

test('a request dated far ahead is remembered as a repeat for an hour at most', async (t) => {
  const clock = { t: 1_767_225_600_000 };
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv(), now: () => clock.t });
  const homeKey = Uint8Array.from(atob(readHomeInvite(await host.invite({ urls: [] })).home), (c) => c.charCodeAt(0));
  const request = await sealRequest(await newHomeKeyPair(), homeKey, new TextEncoder().encode(JSON.stringify({ op: 'list' })), clock.t + 365 * 24 * 60 * 60_000);
  const refusal = async () => JSON.parse(new TextDecoder().decode(await request.open((await host.handle(request.bytes))!))).error.code;
  assert.equal(await refusal(), 'http', 'refused for its clock');
  clock.t += 59 * 60_000;
  assert.equal(await host.handle(request.bytes), null, 'still a repeat within the hour');
  clock.t += 2 * 60_000;
  assert.equal(await refusal(), 'http', 'forgotten after the hour, and refused for its clock again');
});

test('an invite more than ten minutes old is refused', async (t) => {
  const clock = { t: 1_000_000 };
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv(), now: () => clock.t });
  const invite = await host.invite({ urls: [] });
  clock.t += 10 * 60_000 + 1;
  const device = await newHomeKeyPair();
  const request = await sealRequest(device, Uint8Array.from(atob(readHomeInvite(invite).home), (c) => c.charCodeAt(0)), new TextEncoder().encode(JSON.stringify({ op: 'pair', secret: readHomeInvite(invite).secret })), clock.t);
  const answer = JSON.parse(new TextDecoder().decode(await request.open((await host.handle(request.bytes))!)));
  assert.equal(answer.error.code, 'expired');
});

test('a paired device whose request is JSON but not an object gets an error, not a failure inside', async () => {
  const { kv, device, homeKey } = await pairedState();
  const host = createHomeHost({ files: memoryFiles(), kv: fuzzKv(kv), now: () => NOW });
  const session = await hello(host, device, homeKey);
  for (const body of ['null', '[]', '7', '"list"']) {
    const request = await sealRequestV3(device, homeKey, new TextEncoder().encode(body), NOW, { session });
    const answer = JSON.parse(new TextDecoder().decode(await request.open((await host.handle(request.bytes))!)));
    assert.equal(answer.error?.code, 'http', body);
  }
});

test('a replayed, tampered, stale or foreign request is dropped unanswered', async (t) => {
  const clock = { t: 5_000_000 };
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv(), now: () => clock.t });
  const homeKey = Uint8Array.from(atob(readHomeInvite(await host.invite({ urls: [] })).home), (c) => c.charCodeAt(0));
  const device = await newHomeKeyPair();
  const body = new TextEncoder().encode(JSON.stringify({ op: 'list' }));

  const once = await sealRequest(device, homeKey, body, clock.t);
  assert.ok(await host.handle(once.bytes), 'a fresh request gets an answer, even if only a refusal');
  assert.equal(await host.handle(once.bytes), null, 'the same bytes again are a replay');

  const tampered = await sealRequest(device, homeKey, body, clock.t);
  tampered.bytes[tampered.bytes.length - 1]! ^= 1;
  assert.equal(await host.handle(tampered.bytes), null);

  const answerOf = async (r: Awaited<ReturnType<typeof sealRequest>>) => JSON.parse(new TextDecoder().decode(await r.open((await host.handle(r.bytes))!)));
  const stale = await sealRequest(device, homeKey, body, clock.t - 6 * 60_000);
  assert.match((await answerOf(stale)).error.message, /clock/, 'a stale request is refused, and the device is told why');
  const ahead = await sealRequest(device, homeKey, body, clock.t + 6 * 60_000);
  assert.match((await answerOf(ahead)).error.message, /clock/);

  // The header's device key is the HPKE auth sender, so naming another device does not open.
  const other = await newHomeKeyPair();
  const posing = await sealRequest(device, homeKey, body, clock.t);
  posing.bytes.set(other.publicKey, 4 + 1 + 16 + 8 + 32);
  assert.equal(await host.handle(posing.bytes), null);

  const otherHome = await newHomeKeyPair();
  const foreign = await sealRequest(device, otherHome.publicKey, body, clock.t);
  assert.equal(await host.handle(foreign.bytes), null);
});

test('an answer cannot be opened by anyone but the device that asked', async (t) => {
  const { host, url } = await lanHome(t);
  const homeKey = Uint8Array.from(atob(readHomeInvite(await host.invite({ urls: [url] })).home), (c) => c.charCodeAt(0));
  const device = await newHomeKeyPair();
  const body = new TextEncoder().encode(JSON.stringify({ op: 'list' }));
  const mine = await sealRequest(device, homeKey, body, Date.now());
  const other = await sealRequest(device, homeKey, body, Date.now());
  const answer = (await host.handle(mine.bytes))!;
  await assert.rejects(other.open(answer));
});

/**
 * An in-process stand-in for the Tiamat relay room: the host socket and each device socket, with the relay's framing
 * (a 4-byte connection number in front of every message to and from the host).
 */
function fakeRelay(now: () => number = Date.now) {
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
  }
  let hostSocket: FakeSocket | null = null;
  const devices = new Map<number, FakeSocket>();
  let nextId = 1;
  const seen: Uint8Array[] = [];
  let gate: string | null = null;
  let refused = 0;
  const open = (s: FakeSocket) =>
    setTimeout(() => {
      s.readyState = 1;
      s.emit('open');
    }, 0);
  // As the Tiamat relay: a device joins only with a ticket the host's gate verifies; a refused join errors, then closes.
  const admit = (s: FakeSocket, protocols: string[]) =>
    setTimeout(async () => {
      const ticket = protocols.find((p) => p.startsWith('ticket.'))?.slice('ticket.'.length);
      if (gate === null || ticket === undefined || !(await verifyTicket(gate, ticket, now()))) {
        refused++;
        s.readyState = 3;
        s.emit('error');
        s.emit('close');
        return;
      }
      s.readyState = 1;
      s.emit('open');
    }, 0);
  const webSocket = (_url: string, protocols: string[]) => {
    const s = new FakeSocket();
    if (protocols.includes('host')) {
      gate = protocols.find((p) => p.startsWith('gate.'))?.slice('gate.'.length) ?? null;
      hostSocket = s;
      s.peerSend = (data) => {
        const id = new DataView(data.buffer, data.byteOffset).getUint32(0);
        const body = data.slice(4);
        seen.push(body);
        devices.get(id)?.emit('message', { data: body.buffer });
      };
    } else {
      const id = nextId++;
      devices.set(id, s);
      s.peerSend = (data) => {
        seen.push(data);
        const framed = new Uint8Array(4 + data.length);
        new DataView(framed.buffer).setUint32(0, id);
        framed.set(data, 4);
        hostSocket?.emit('message', { data: framed.buffer });
      };
      admit(s, protocols);
      return s as unknown as WebSocket;
    }
    open(s);
    return s as unknown as WebSocket;
  };
  return { webSocket, seen, deviceSockets: () => devices.size, refused: () => refused, gate: () => gate };
}

test('away from home, requests go through the relay, which carries only sealed bytes', async (t) => {
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv() });
  const relay = fakeRelay();
  const connection = connectHomeRelay(host, { token: async () => 'tok', webSocket: relay.webSocket });
  t.after(() => connection.close());
  const unreachable = (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
  const a = deviceOn(home({ fetch: unreachable, webSocket: relay.webSocket }));
  const b = deviceOn(home({ fetch: unreachable, webSocket: relay.webSocket }));
  await a.signInWithCode(await host.invite({ urls: ['http://192.0.2.1:47100'] }));
  await b.signInWithCode(await host.invite({ urls: ['http://192.0.2.1:47100'] }));
  await a.push({ name: 'favourites', text: 'secret-song-title' });
  assert.deepEqual((await b.pull()).map((d) => d.text), ['secret-song-title']);
  const plain = new TextEncoder().encode('secret-song-title');
  const contains = (hay: Uint8Array, needle: Uint8Array) => hay.some((_, i) => needle.every((n, j) => hay[i + j] === n));
  assert.ok(relay.seen.length > 0);
  assert.ok(!relay.seen.some((m) => contains(m, plain)), 'the relay never sees a document in the clear');
});

test('a device waiting for changes wakes when another device writes', async (t) => {
  const { host, url } = await lanHome(t);
  const pa = home();
  const pb = home();
  const a = deviceOn(pa);
  const b = deviceOn(pb);
  await a.signInWithCode(await host.invite({ urls: [url] }));
  await b.signInWithCode(await host.invite({ urls: [url] }));
  await b.pull();
  const started = Date.now();
  const waiting = b.waitForChange();
  await new Promise((r) => setTimeout(r, 50));
  await a.push({ name: 'queue', text: 'next' });
  assert.equal(await waiting, true);
  assert.ok(Date.now() - started < 5000, 'woken by the write, not by the wait running out');
});

test('a range of a stored file can be read without the whole file', async (t) => {
  const { host, url } = await lanHome(t);
  const provider = home({ folder: 'player' });
  const { access } = await provider.signInWithCode!(await host.invite({ urls: [url] }));
  await provider.write(access, 'track.flac', new TextEncoder().encode('0123456789'), null, 1);
  assert.equal(new TextDecoder().decode((await provider.readRange!(access, 'track.flac', 2, 5))!), '234');
  assert.equal(new TextDecoder().decode((await provider.readRange!(access, 'track.flac', 8, 100))!), '89');
  assert.equal(await provider.readRange!(access, 'missing', 0, 1), null);
});

test('a write against a stale revision is a conflict on disk too', async (t) => {
  const files = folderFiles(await tempDir(t));
  const rev = await files.write('a/b c.json', new TextEncoder().encode('1'), null, 1);
  await assert.rejects(files.write('a/b c.json', new TextEncoder().encode('2'), null, 2), (e: unknown) => e instanceof SyncError && e.code === 'conflict');
  const next = await files.write('a/b c.json', new TextEncoder().encode('2'), rev, 2);
  assert.notEqual(next, rev);
  assert.deepEqual((await files.list()).map((f) => f.name), ['a/b c.json']);
  await files.remove('a/b c.json');
  assert.deepEqual(await files.list(), []);
});

test('a provider without a code sign-in refuses one', async () => {
  const { memorySyncProvider } = await import('../src/index.js');
  const sync = deviceOn(memorySyncProvider());
  await assert.rejects(sync.signInWithCode('anything'), (e: unknown) => e instanceof SyncError && e.code === 'sign-in-failed');
});

test('a file name cannot reach outside the home folder', async (t) => {
  const parent = await tempDir(t);
  const dir = join(parent, 'home');
  const files = folderFiles(dir);
  await files.write('..', new TextEncoder().encode('x'), null, 1);
  await files.write('../escape', new TextEncoder().encode('y'), null, 1);
  await assert.rejects(files.write('', new TextEncoder().encode('z'), null, 1));
  const { readdir } = await import('node:fs/promises');
  assert.deepEqual(await readdir(parent), ['home']);
  assert.deepEqual((await files.list()).map((f) => f.name).sort(), ['..', '../escape']);
});

test('a device that is not paired is refused everything but pairing', async (t) => {
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv() });
  const homeKey = Uint8Array.from(atob(readHomeInvite(await host.invite({ urls: [] })).home), (c) => c.charCodeAt(0));
  const stranger = await newHomeKeyPair();
  for (const op of [{ op: 'list' }, { op: 'write', name: 'x', body: 'eA==', ifRev: null, modifiedAt: 1 }, { op: 'devices' }]) {
    const r = await sealRequest(stranger, homeKey, new TextEncoder().encode(JSON.stringify(op)), Date.now());
    const answer = JSON.parse(new TextDecoder().decode(await r.open((await host.handle(r.bytes))!)));
    assert.equal(answer.error.code, 'signed-out');
  }
  assert.deepEqual(await host.devices(), []);
});

test('after a restart a device whose clock runs behind carries on at once, and a replayed read is only answered again', async (t) => {
  const kv = memoryKv();
  const files = folderFiles(await tempDir(t));
  const clock = { t: 9_000_000 };
  const before = createHomeHost({ files, kv, now: () => clock.t });
  const invite = readHomeInvite(await before.invite({ urls: [] }));
  const homeKey = Uint8Array.from(atob(invite.home), (c) => c.charCodeAt(0));
  const device = await newHomeKeyPair();
  const send = async (host: typeof before, op: object, sentAt: number) => {
    const r = await sealRequest(device, homeKey, new TextEncoder().encode(JSON.stringify(op)), sentAt);
    return { r, answer: JSON.parse(new TextDecoder().decode(await r.open((await host.handle(r.bytes))!))) };
  };
  // The device's clock is four minutes behind the home computer's.
  const behind = () => clock.t - 4 * 60_000;
  await send(before, { op: 'pair', secret: invite.secret, deviceName: 'Phone' }, behind());
  const recorded = await send(before, { op: 'list' }, behind());
  assert.equal(recorded.answer.ok, true);
  clock.t += 1000;
  const after = createHomeHost({ files, kv, now: () => clock.t });
  const fresh = await send(after, { op: 'list' }, behind());
  assert.equal(fresh.answer.ok, true, 'a request sent, by the slow clock, before the restart is still a fresh request');
  const again = JSON.parse(new TextDecoder().decode(await recorded.r.open((await after.handle(recorded.r.bytes))!)));
  assert.equal(again.ok, true, 'a recorded read is answered again; only the device can open it, and it changes nothing');
  const write = await send(after, { op: 'write', name: 'n', body: btoa('x'), ifRev: null, modifiedAt: 1 }, behind());
  assert.equal(write.answer.ok, true);
  clock.t += 1000;
  const third = createHomeHost({ files, kv, now: () => clock.t });
  const replayedWrite = JSON.parse(new TextDecoder().decode(await write.r.open((await third.handle(write.r.bytes))!)));
  assert.match(replayedWrite.error.message, /before the home computer last started/, 'a recorded change is still refused after a restart');
});

test('signing out unpairs the device on the home computer, and a home computer that is off does not hold the sign-out', async (t) => {
  const { host, url } = await lanHome(t);
  const sync = deviceOn(home({ deviceName: 'Phone' }));
  await sync.signInWithCode(await host.invite({ urls: [url] }));
  assert.equal((await host.devices()).length, 1);
  await sync.signOut();
  assert.deepEqual(await host.devices(), [], 'the device dropped itself');
  assert.equal(await sync.status(), 'signed-out');
  // Pair while the computer answers, then sign out once it is unreachable: the sign-out still completes, at once.
  let off = false;
  const flaky = ((input: RequestInfo | URL, init?: RequestInit) => (off ? Promise.reject(new TypeError('fetch failed')) : fetch(input, init))) as typeof fetch;
  const tablet = deviceOn(home({ deviceName: 'Tablet', fetch: flaky, webSocket: () => { throw new SyncError('http', 'no relay'); } }));
  await tablet.signInWithCode(await host.invite({ urls: [url] }));
  await assert.rejects(tablet.accessToken(), (e: unknown) => e instanceof SyncError && e.code === 'sign-in-failed', 'a pairing is no bearer token');
  off = true;
  const started = Date.now();
  await tablet.signOut();
  assert.ok(Date.now() - started < 4000, 'an unreachable computer does not hold the sign-out');
  assert.equal(await tablet.status(), 'signed-out');
  assert.equal((await host.devices()).length, 1, 'the computer still lists a device it never heard leave');
});

test('the home computer\'s relay socket survives an error event, as an event-emitter WebSocket would require', async (t) => {
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv() });
  type Listener = (event: unknown) => void;
  class EmitterSocket {
    readyState = 0;
    binaryType = 'blob';
    OPEN = 1;
    private readonly listeners = new Map<string, Listener[]>();
    addEventListener(type: string, fn: Listener) {
      this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
    }
    // Node's EventEmitter throws an unhandled 'error' event; the relay connection must have a listener for it.
    emit(type: string, event: unknown = {}) {
      const fns = this.listeners.get(type) ?? [];
      if (type === 'error' && fns.length === 0) throw new Error('Unhandled error event');
      for (const fn of fns) fn(event);
    }
    send() {}
    close() {
      this.emit('close');
    }
  }
  const sockets: EmitterSocket[] = [];
  const connection = connectHomeRelay(host, { token: async () => 'tok', webSocket: () => { const s = new EmitterSocket(); sockets.push(s); return s as unknown as WebSocket; } });
  t.after(() => connection.close());
  // The connection reads the room and the token before it opens the socket.
  for (let i = 0; i < 100 && sockets.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(sockets.length, 1);
  assert.doesNotThrow(() => sockets[0]!.emit('error', new Error('reset')));
});

test('a provider with a folder and its account provider share one relay connection', async (t) => {
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv() });
  const relay = fakeRelay();
  const connection = connectHomeRelay(host, { token: async () => 'tok', webSocket: relay.webSocket });
  t.after(() => connection.close());
  const offline = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
  const provider = home({ folder: 'app', fetch: offline, webSocket: relay.webSocket });
  const kv = memoryKv();
  const sync = createSync({ provider, kv, redirectUri: 'https://app.example/cb' });
  await sync.signInWithCode(await host.invite({ urls: ['http://home'] }));
  await sync.push({ name: 'n', text: 't' });
  const account = provider.account!;
  assert.equal(account, provider.account, 'one account provider per home provider');
  // Pairing rode the invite's ticket, the push the device's own: two sockets so far, and the account provider adds none.
  const before = relay.deviceSockets();
  assert.equal(before, 2);
  await account.list((JSON.parse((await kv.get('sync:home:app:tokens'))!) as { access: string }).access);
  assert.equal(relay.deviceSockets(), before, 'the account provider rides the folder provider\'s socket');
});

test('a request the home network delivered too late is sealed afresh for the relay, not dropped as a replay', async (t) => {
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv() });
  const relay = fakeRelay();
  const connection = connectHomeRelay(host, { token: async () => 'tok', webSocket: relay.webSocket });
  t.after(() => connection.close());
  let late = false;
  const lateLan = (async (_url: string, init: RequestInit) => {
    const answer = await host.handle(new Uint8Array(init.body as Uint8Array));
    if (late) throw new DOMException('timed out', 'TimeoutError');
    return new Response(answer ? new Uint8Array(answer) : null, { status: answer ? 200 : 400 });
  }) as unknown as typeof fetch;
  const sync = deviceOn(home({ fetch: lateLan, webSocket: relay.webSocket }));
  await sync.signInWithCode(await host.invite({ urls: ['http://home'] }));
  late = true;
  const started = Date.now();
  assert.equal(await sync.push({ name: 'n', text: 't' }), null);
  assert.ok(Date.now() - started < 10_000, 'answered through the relay, not after a timeout');
});

test('files on disk are named by a hash, so names differing only in case stay apart', async (t) => {
  const dir = await tempDir(t);
  const files = folderFiles(dir);
  await files.write('Song', new TextEncoder().encode('upper'), null, 1);
  await files.write('song', new TextEncoder().encode('lower'), null, 1);
  await files.write('a*b?:c', new TextEncoder().encode('odd'), null, 1);
  const { readdir } = await import('node:fs/promises');
  assert.ok((await readdir(dir)).every((n) => /^[0-9a-f]{64}\.(bin|meta\.json)$/.test(n)));
  assert.equal(new TextDecoder().decode((await files.read('Song'))!.bytes), 'upper');
  assert.equal(new TextDecoder().decode((await files.read('song'))!.bytes), 'lower');
});

test('two answers to one replayed request never share a nonce, so neither reveals the other', async (t) => {
  const kv = memoryKv();
  const files = folderFiles(await tempDir(t));
  const clock = { t: 9_000_000 };
  const before = createHomeHost({ files, kv, now: () => clock.t });
  const homeKey = Uint8Array.from(atob(readHomeInvite(await before.invite({ urls: [] })).home), (c) => c.charCodeAt(0));
  const recorded = await sealRequest(await newHomeKeyPair(), homeKey, new TextEncoder().encode(JSON.stringify({ op: 'list' })), clock.t);
  const first = (await before.handle(recorded.bytes))!;
  clock.t += 1000;
  const second = (await createHomeHost({ files, kv, now: () => clock.t }).handle(recorded.bytes))!;
  const nonce = (a: Uint8Array) => [...a.slice(21, 33)].join(',');
  assert.notEqual(nonce(first), nonce(second));
  await recorded.open(first);
  await recorded.open(second);
});

test('a file too big for one relay message is read in parts instead of cutting the home computer off', async (t) => {
  const files = folderFiles(await tempDir(t));
  const host = createHomeHost({ files, kv: memoryKv() });
  const relay = fakeRelay();
  const connection = connectHomeRelay(host, { token: async () => 'tok', webSocket: relay.webSocket });
  t.after(() => connection.close());
  const unreachable = (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
  const provider = home({ fetch: unreachable, webSocket: relay.webSocket });
  const { access } = await provider.signInWithCode!(await host.invite({ urls: [] }));
  // Put on the home computer itself, as a music library would be.
  await files.write('album.flac', new Uint8Array(7 * 1024 * 1024), null, 1);
  assert.equal((await provider.read(access, 'album.flac'))?.bytes.length, 7 * 1024 * 1024, 'the whole file comes through, a part at a time');
  assert.equal((await provider.readRange!(access, 'album.flac', 0, 1024 * 1024))?.length, 1024 * 1024, 'a range still comes through');
  assert.ok(relay.seen.every((m) => m.length <= 8 * 1024 * 1024));
});

test('a recorded change cannot replay after a restart, even from a device whose clock runs ahead', async (t) => {
  const kv = memoryKv();
  const files = folderFiles(await tempDir(t));
  const clock = { t: 9_000_000 };
  const before = createHomeHost({ files, kv, now: () => clock.t });
  const invite = readHomeInvite(await before.invite({ urls: [] }));
  const homeKey = Uint8Array.from(atob(invite.home), (c) => c.charCodeAt(0));
  const device = await newHomeKeyPair();
  const send = async (host: typeof before, op: object, sentAt: number) => {
    const r = await sealRequest(device, homeKey, new TextEncoder().encode(JSON.stringify(op)), sentAt);
    return { r, answer: JSON.parse(new TextDecoder().decode(await r.open((await host.handle(r.bytes))!))) };
  };
  await send(before, { op: 'pair', secret: invite.secret, deviceName: 'Phone' }, clock.t);
  await files.write('song', new TextEncoder().encode('v1'), null, 1);
  // The device's clock is four minutes ahead; the relay records its delete.
  const recorded = await sealRequest(device, homeKey, new TextEncoder().encode(JSON.stringify({ op: 'remove', name: 'song' })), clock.t + 4 * 60_000);
  assert.ok(await before.handle(recorded.bytes));
  await files.write('song', new TextEncoder().encode('v2'), null, 2);
  clock.t += 1000;
  const after = createHomeHost({ files, kv, now: () => clock.t });
  const replayed = JSON.parse(new TextDecoder().decode(await recorded.open((await after.handle(recorded.bytes))!)));
  assert.match(replayed.error.message, /before the home computer last started/);
  assert.equal(new TextDecoder().decode((await files.read('song'))!.bytes), 'v2', 'the file made after the recording survives');
  const fresh = await send(after, { op: 'list' }, clock.t + 4 * 60_000 + 1000);
  assert.equal(fresh.answer.ok, true, 'the device itself carries on');
});

test('a relay ticket has one spelling: its expiry only as the digits that were signed', async () => {
  const gate = Buffer.from(new Uint8Array(32).fill(9)).toString('base64url');
  const exp = 1_767_225_601_000;
  const ticket = await signTicket(gate, 'device', exp);
  assert.equal(await verifyTicket(gate, ticket, exp - 1), true);
  assert.equal(ticketExpiry(ticket), exp);
  const mac = ticket.split('.')[2];
  for (const spelling of [`0${exp}`, `+${exp}`, ` ${exp}`, `${exp} `, `0x${exp.toString(16)}`]) {
    assert.equal(await verifyTicket(gate, `device.${spelling}.${mac}`, exp - 1), false, spelling);
    assert.equal(ticketExpiry(`device.${spelling}.${mac}`), null, spelling);
  }
});

test('the relay admits a device on its ticket and refuses anyone holding only the room name', async (t) => {
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv() });
  const relay = fakeRelay();
  const connection = connectHomeRelay(host, { token: async () => 'tok', webSocket: relay.webSocket });
  t.after(() => connection.close());
  const offline = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
  const paired = deviceOn(home({ fetch: offline, webSocket: relay.webSocket }));
  await paired.signInWithCode(await host.invite({ urls: [] }));
  await paired.push({ name: 'n', text: 't' });
  assert.equal(relay.gate(), await host.gate(), 'the host shows the relay its gate');
  assert.equal(relay.refused(), 0, 'the invite ticket admits the pairing, the device ticket the push');
  // Someone who learned the room name from an invite and forged a pairing without its ticket.
  const invite = readHomeInvite(await host.invite({ urls: [] }));
  const forged = { ...invite, ticket: undefined, v: 1 };
  const code = `keepwell-home:${Buffer.from(JSON.stringify(forged)).toString('base64url')}`;
  const stranger = deviceOn(home({ fetch: offline, webSocket: relay.webSocket }));
  await assert.rejects(stranger.signInWithCode(code), (e: unknown) => e instanceof SyncError && e.code === 'http');
  assert.equal(relay.refused(), 1);
  const forgedTicket = { ...invite, ticket: `invite.${Date.now() + 600_000}.AAAA`, v: 1 };
  await assert.rejects(stranger.signInWithCode(`keepwell-home:${Buffer.from(JSON.stringify(forgedTicket)).toString('base64url')}`), (e: unknown) => e instanceof SyncError && e.code === 'http');
  assert.equal(relay.refused(), 2, 'a ticket the gate did not sign is refused too');
  assert.equal(await stranger.status(), 'signed-out');
});

test('a device renews its relay ticket daily, and keeps the pairing when the computer is off', async (t) => {
  const clock = { t: 1_767_225_600_000 };
  const now = () => clock.t;
  const { host, url } = await lanHome(t);
  const hostClock = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv(), now });
  const { server } = await serveHomeOnLan(hostClock, { port: 0, hostname: '127.0.0.1' });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  const lan = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  void host;
  void url;
  const kv = memoryKv();
  const sync = createSync({ provider: home({ now }), kv, redirectUri: 'https://app.example/cb', now });
  await sync.signInWithCode(await hostClock.invite({ urls: [lan] }));
  const read = async () => JSON.parse((await kv.get('sync:home:tokens'))!) as { access: string; expiresAt: number };
  const first = await read();
  const day = 24 * 60 * 60_000;
  assert.equal(first.expiresAt, clock.t + day, 'renewal is due in a day, to learn of new partner computers');
  const ticketOf = (access: string) => (JSON.parse(access) as { ticket: string }).ticket;
  assert.equal(ticketOf(first.access).split('.')[1], String(clock.t + 30 * day));
  clock.t += 24 * day;
  await sync.pull();
  const renewed = await read();
  assert.equal(renewed.expiresAt, clock.t + day, 'the pull renewed the ticket');
  assert.notEqual(ticketOf(renewed.access), ticketOf(first.access));
  assert.equal((JSON.parse(renewed.access) as { pub: string }).pub, (JSON.parse(first.access) as { pub: string }).pub, 'the device keeps its key');
  // The computer is off when the next renewal is due: the pairing stays, and renewal is tried again in an hour.
  await new Promise<void>((resolve) => server.close(() => resolve()));
  clock.t += 24 * day;
  await assert.rejects(sync.pull(), (e: unknown) => e instanceof SyncError && e.code === 'http');
  const kept = await read();
  assert.equal(kept.expiresAt, clock.t + 60 * 60_000);
  assert.equal(ticketOf(kept.access), ticketOf(renewed.access));
  assert.equal(await sync.status(), 'ready');
});

test('a renewal from a device the computer removed signs the device out', async (t) => {
  const clock = { t: 1_767_225_600_000 };
  const now = () => clock.t;
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv(), now });
  const { server } = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1' });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  const lan = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const sync = createSync({ provider: home({ now }), kv: memoryKv(), redirectUri: 'https://app.example/cb', now });
  await sync.signInWithCode(await host.invite({ urls: [lan] }));
  const [device] = await host.devices();
  await host.removeDevice(device!.id);
  clock.t += 24 * 24 * 60 * 60_000;
  await assert.rejects(sync.pull(), (e: unknown) => e instanceof SyncError && e.code === 'signed-out');
  assert.equal(await sync.status(), 'signed-out');
});

test('a home computer set up before tickets gets a gate on its next start, and an invite without a ticket still reads', async (t) => {
  const kv = memoryKv();
  const first = createHomeHost({ files: folderFiles(await tempDir(t)), kv });
  await first.room();
  const state = JSON.parse(kv.map.get('keepwell-home:state')!) as { gate?: string };
  delete state.gate;
  kv.map.set('keepwell-home:state', JSON.stringify(state));
  const again = createHomeHost({ files: folderFiles(await tempDir(t)), kv });
  const gate = await again.gate();
  assert.equal(gate.length, 43, '32 random bytes in base64url');
  assert.equal((JSON.parse(kv.map.get('keepwell-home:state')!) as { gate?: string }).gate, gate, 'and it is kept');
  const { ticket, ...old } = readHomeInvite(await again.invite({ urls: [] }));
  assert.ok(ticket?.startsWith('invite.'));
  const read = readHomeInvite(`keepwell-home:${Buffer.from(JSON.stringify({ ...old, v: 1 })).toString('base64url')}`);
  assert.equal(read.ticket, undefined);
  assert.equal(read.room, old.room);
});

test('a private pairing never opens a relay socket until its app allows the relay, then uses it', async (t) => {
  const { host, url } = await lanHome(t);
  const relay = fakeRelay();
  const connection = connectHomeRelay(host, { token: async () => 'tok', webSocket: relay.webSocket });
  t.after(() => connection.close());
  const invite = await host.invite({ urls: [url], private: true });
  assert.equal(readHomeInvite(invite).private, true);
  let online = true;
  const fetchFn = (async (...a: Parameters<typeof fetch>) => {
    if (!online) throw new TypeError('fetch failed');
    return fetch(...a);
  }) as typeof fetch;
  let sockets = 0;
  const webSocket = (u: string, p: string[]) => {
    sockets++;
    return relay.webSocket(u, p);
  };
  let allowed = false;
  let asked = 0;
  const clock = { t: Date.now() };
  const a = deviceOn(home({ fetch: fetchFn, webSocket, allowRelay: () => {
    asked++;
    return allowed;
  }, now: () => clock.t }));
  await a.signInWithCode(invite);
  await a.push({ name: 'notes', text: 'kept at home' });
  assert.equal(asked, 0, 'nothing asks while the home network answers');
  assert.deepEqual((await host.devices()).map((d) => d.private), [true]);
  online = false;
  await assert.rejects(a.push({ name: 'notes', text: 'away' }), (e: unknown) => e instanceof SyncError && e.code === 'relay-not-allowed');
  assert.ok(asked > 0);
  assert.equal(sockets, 0, 'a private device never contacts the relay before it is allowed');
  allowed = true;
  assert.ok(await a.push({ name: 'notes', text: 'away' }) === null);
  assert.equal(sockets, 1);
  const askedWhileAllowed = asked;
  await a.pull();
  assert.equal(asked, askedWhileAllowed, 'one yes covers the stretch away from home');
  // Home again: the next direct answer ends the permission, and leaving again asks again.
  online = true;
  clock.t += 61_000;
  await a.pull();
  allowed = false;
  online = false;
  await assert.rejects(a.pull(), (e: unknown) => e instanceof SyncError && e.code === 'relay-not-allowed');
  assert.ok(asked > askedWhileAllowed);
});

test('a private pairing with no allowRelay option never uses the relay', async (t) => {
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv() });
  let sockets = 0;
  const unreachable = (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
  const a = deviceOn(home({ fetch: unreachable, webSocket: () => {
    sockets++;
    return fakeRelay().webSocket('', []);
  } }));
  await assert.rejects(a.signInWithCode(await host.invite({ urls: ['http://192.0.2.1:47100'], private: true })), (e: unknown) => e instanceof SyncError && e.code === 'relay-not-allowed');
  assert.equal(sockets, 0);
});

test('a pairing that is not private uses the relay without asking, as before', async (t) => {
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv() });
  const relay = fakeRelay();
  const connection = connectHomeRelay(host, { token: async () => 'tok', webSocket: relay.webSocket });
  t.after(() => connection.close());
  const unreachable = (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
  const a = deviceOn(home({ fetch: unreachable, webSocket: relay.webSocket, allowRelay: () => assert.fail('asked for a pairing that is not private') }));
  await a.signInWithCode(await host.invite({ urls: ['http://192.0.2.1:47100'] }));
  assert.equal(await a.status(), 'ready');
});

test('the home listener lets an app page read its answers, and asks nothing more of it', async (t) => {
  const { url } = await lanHome(t);
  const pre = await fetch(`${url}/keepwell-home`, { method: 'OPTIONS', headers: { Origin: 'null', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), '*');
  assert.equal(pre.headers.get('access-control-allow-headers'), 'Content-Type');
  assert.equal(pre.headers.get('access-control-allow-private-network'), 'true');
  const post = await fetch(`${url}/keepwell-home`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: new Uint8Array([1, 2, 3]) });
  assert.equal(post.status, 400);
  assert.equal(post.headers.get('access-control-allow-origin'), '*');
  assert.equal((await fetch(`${url}/other`, { method: 'OPTIONS' })).status, 404);
});

test('a relay-free invite carries no relay or ticket, still pairs on the home network, and its device never opens the relay', async (t) => {
  const { host, url } = await lanHome(t);
  const original = await host.invite({ urls: [url] });
  const free = relayFreeInvite(original);
  const read = readHomeInvite(free);
  const before = readHomeInvite(original);
  assert.equal(read.relay, '');
  assert.equal(read.ticket, undefined);
  assert.equal(read.private, true);
  assert.deepEqual([read.home, read.room, read.secret, read.urls], [before.home, before.room, before.secret, before.urls]);
  const a = deviceOn(home({ folder: 'player' }));
  await a.signInWithCode(free);
  assert.equal(await a.status(), 'ready');

  const away = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv() });
  let sockets = 0;
  const unreachable = (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
  const b = deviceOn(home({ fetch: unreachable, allowRelay: () => true, webSocket: () => {
    sockets++;
    return fakeRelay().webSocket('', []);
  } }));
  const awayInvite = relayFreeInvite(await away.invite({ urls: ['http://192.0.2.1:47100'] }));
  await assert.rejects(b.signInWithCode(awayInvite), (e: unknown) => e instanceof SyncError && e.code === 'relay-not-allowed');
  assert.equal(sockets, 0);
});

test('relayFreeInvite refuses what is not a home invite and leaves a partner invite as it is', async (t) => {
  assert.throws(() => relayFreeInvite('not an invite'), (e: unknown) => e instanceof SyncError && e.code === 'wrong-code');
  assert.throws(() => relayFreeInvite('keepwell-home:!!!'), (e: unknown) => e instanceof SyncError && e.code === 'wrong-code');
  const host = createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv() });
  const partner = await host.invite({ urls: ['http://192.0.2.1:47100'], partner: true });
  assert.equal(relayFreeInvite(partner), partner);
});
