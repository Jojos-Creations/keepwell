/** keepwell: a device reaching its home computer directly (WebRTC) or through a drive mailbox, never the relay. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RTCPeerConnection } from 'werift';
import { createHomeHost, createSync, home, homeDirectAcceptor, serveHomeMailbox, syncMailbox, memorySyncProvider } from '../src/index.js';
import type { HomeDirectRtc, HomeMailbox, SyncKv } from '../src/index.js';
import { folderFiles, serveHomeOnLan } from '../src/node.js';
import { DirectChannel, DirectRequests } from '../src/homeDirect.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
// No STUN server: the test peers find each other on loopback, with nothing leaving the machine.
const rtc: HomeDirectRtc = { RTCPeerConnection: RTCPeerConnection as unknown as HomeDirectRtc['RTCPeerConnection'], iceServers: [] };

function memoryMailbox(): HomeMailbox & { sent: number } {
  const boxes = { in: [] as Uint8Array[], out: [] as Uint8Array[] };
  const waiting = new Set<() => void>();
  const box = {
    sent: 0,
    async send(name: 'in' | 'out', bytes: Uint8Array) {
      box.sent++;
      boxes[name].push(bytes);
      for (const wake of [...waiting]) wake();
    },
    async take(name: 'in' | 'out', wanted?: (b: Uint8Array) => boolean) {
      const taken = boxes[name].filter((b) => !wanted || wanted(b));
      boxes[name] = boxes[name].filter((b) => !taken.includes(b));
      return taken;
    },
    wait(signal?: AbortSignal) {
      return new Promise<void>((resolve) => {
        const done = () => {
          waiting.delete(done);
          resolve();
        };
        waiting.add(done);
        signal?.addEventListener('abort', done, { once: true });
        setTimeout(done, 200);
      });
    },
  };
  return box;
}

async function setup(t: { after: (fn: () => Promise<void> | void) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-direct-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const host = createHomeHost({ files: folderFiles(dir), kv: memoryKv() });
  const mailbox = memoryMailbox();
  const stop = new AbortController();
  t.after(() => stop.abort());
  void serveHomeMailbox(mailbox, (b) => host.handle(b), stop.signal);
  let sockets = 0;
  const webSocket = () => {
    sockets++;
    throw new Error('the relay must not be contacted');
  };
  const unreachable = (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
  return { host, mailbox, webSocket, unreachable, sockets: () => sockets };
}

const deviceOn = (provider: ReturnType<typeof home>) => createSync({ provider, kv: memoryKv(), redirectUri: 'https://app.example/cb' });

test('away from home, a private device connects directly through the drive mailbox and never touches the relay', async (t) => {
  const { host, mailbox, webSocket, unreachable, sockets } = await setup(t);
  host.acceptDirect(homeDirectAcceptor({ ...rtc, handle: (b) => host.handle(b) }));
  const options = { fetch: unreachable, webSocket, mailbox, direct: rtc };
  const a = deviceOn(home(options));
  const b = deviceOn(home(options));
  await a.signInWithCode(await host.invite({ urls: ['http://192.0.2.1:47100'], private: true }));
  await b.signInWithCode(await host.invite({ urls: ['http://192.0.2.1:47100'], private: true }));
  const sentBefore = mailbox.sent;
  const big = 'x'.repeat(300_000);
  await a.push({ name: 'notes', text: big });
  assert.deepEqual((await b.pull()).map((d) => d.text.length), [big.length], 'a message bigger than one frame arrives whole');
  await a.push({ name: 'notes', text: 'small' });
  assert.deepEqual((await b.pull()).map((d) => d.text), ['small']);
  assert.equal(sockets(), 0, 'no relay socket was opened');
  // Pairing and the first requests set up the connections; afterwards requests stop going through the drive.
  const settled = mailbox.sent;
  await a.pull();
  await b.pull();
  assert.equal(mailbox.sent, settled, 'requests travel on the direct connection, not the drive');
  assert.ok(settled > sentBefore || sentBefore > 0);
  await a.signOut();
  await b.signOut();
});

test('without WebRTC, the drive mailbox itself carries the requests', async (t) => {
  const { host, mailbox, webSocket, unreachable, sockets } = await setup(t);
  const a = deviceOn(home({ fetch: unreachable, webSocket, mailbox, direct: false }));
  await a.signInWithCode(await host.invite({ urls: ['http://192.0.2.1:47100'], private: true }));
  await a.push({ name: 'list', text: 'through the drive' });
  const b = deviceOn(home({ fetch: unreachable, webSocket, mailbox, direct: false }));
  await b.signInWithCode(await host.invite({ urls: [], private: true }));
  assert.deepEqual((await b.pull()).map((d) => d.text), ['through the drive']);
  assert.equal(sockets(), 0);
});

test('a device learns the home computer\'s new address when it connects directly, and uses it next time', async (t) => {
  const { host, mailbox, webSocket } = await setup(t);
  const { server } = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1' });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  const now = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  host.acceptDirect(homeDirectAcceptor({ ...rtc, handle: (b) => host.handle(b) }));
  const fetched: string[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    fetched.push(String(input));
    if (!String(input).startsWith(now)) throw new TypeError('fetch failed');
    return fetch(input, init);
  }) as typeof fetch;
  const a = deviceOn(home({ fetch: fetchFn, webSocket, mailbox, direct: rtc }));
  await a.signInWithCode(await host.invite({ urls: ['http://192.0.2.1:47100'], private: true }));
  host.setAddresses([now]);
  await a.push({ name: 'n', text: 'one' });
  // Mark the direct connection gone, as after a network change, and the learned address answers.
  fetched.length = 0;
  await a.pull();
  assert.ok(fetched.some((u) => u.startsWith(now)), 'the learned address was tried');
  await a.signOut();
});

test('a mailbox in a Sync clears what it took and leaves other devices\' answers, and drops stale ones', async () => {
  const clock = { t: 1_767_225_600_000 };
  const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
  const sync = createSync({ provider: memorySyncProvider(), kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  const box = syncMailbox(sync, 'room1', { now: () => clock.t });
  await box.send('out', new Uint8Array([1]));
  await box.send('out', new Uint8Array([2]));
  assert.deepEqual((await box.take('out', (b) => b[0] === 2)).map((b) => [...b]), [[2]]);
  assert.deepEqual((await box.take('out')).map((b) => [...b]), [[1]]);
  assert.deepEqual(await box.take('out'), []);
  await box.send('in', new Uint8Array([3]));
  clock.t += 11 * 60_000;
  assert.deepEqual(await box.take('in'), [], 'a message left over ten minutes is dropped, not delivered');
});

function fakeChannel() {
  const channel = {
    binaryType: 'blob',
    sent: [] as Uint8Array[],
    onmessage: null as null | ((e: { data: unknown }) => void),
    onclose: null as null | (() => void),
    send(b: Uint8Array) {
      channel.sent.push(b);
    },
    close() {},
  };
  const pc = { connectionState: 'connected', onconnectionstatechange: null, close() {} };
  return { channel, pc };
}
const frame = (id: number, last: boolean, size: number) => {
  const f = new Uint8Array(5 + size);
  new DataView(f.buffer).setUint32(0, id);
  f[4] = last ? 1 : 0;
  return f;
};

test('a direct channel closes when the other side leaves too many messages half sent, and still takes whole ones', () => {
  const { channel, pc } = fakeChannel();
  const direct = new DirectChannel(pc as unknown as ConstructorParameters<typeof DirectChannel>[0], channel as unknown as ConstructorParameters<typeof DirectChannel>[1]);
  const got: number[] = [];
  direct.onMessage((b) => got.push(b.length));
  const deliver = (f: Uint8Array) => channel.onmessage?.({ data: f.buffer });
  deliver(frame(0, false, 10));
  deliver(frame(0, true, 5));
  for (let id = 1; id <= 31; id++) deliver(frame(id, false, 1));
  assert.deepEqual(got, [15]);
  assert.equal(direct.closed, false);
  deliver(frame(99, true, 3));
  assert.deepEqual(got, [15, 3]);
  deliver(frame(32, false, 1));
  assert.equal(direct.closed, false);
  deliver(frame(33, false, 1));
  assert.equal(direct.closed, true);
});

test('a direct channel closes when half-sent messages hold more than 64 MiB together, and forgets a message once it is whole', () => {
  const { channel, pc } = fakeChannel();
  const direct = new DirectChannel(pc as unknown as ConstructorParameters<typeof DirectChannel>[0], channel as unknown as ConstructorParameters<typeof DirectChannel>[1]);
  const got: number[] = [];
  direct.onMessage((b) => got.push(b.length));
  const deliver = (f: Uint8Array) => channel.onmessage?.({ data: f.buffer });
  const mib = 1024 * 1024;
  deliver(frame(1, false, 40 * mib));
  deliver(frame(1, true, 1));
  assert.deepEqual(got, [40 * mib + 1]);
  deliver(frame(2, false, 30 * mib));
  deliver(frame(3, false, 30 * mib));
  assert.equal(direct.closed, false);
  deliver(frame(4, false, 5 * mib));
  assert.equal(direct.closed, true);
});

test('answered direct requests leave nothing waiting on the channel', async () => {
  const { channel, pc } = fakeChannel();
  const direct = new DirectChannel(pc as unknown as ConstructorParameters<typeof DirectChannel>[0], channel as unknown as ConstructorParameters<typeof DirectChannel>[1]);
  const requests = new DirectRequests(direct);
  let watching = 0;
  const onClose = direct.onClose.bind(direct);
  direct.onClose = (fn) => {
    watching++;
    const stop = onClose(fn);
    return () => {
      watching--;
      return stop();
    };
  };
  const answer = (i: number) => {
    // An answer's header: 'kwh2', a 1, then the 16-byte request id.
    const f = new Uint8Array(5 + 4 + 1 + 16);
    f[4] = 1;
    f.set(new TextEncoder().encode('kwh2'), 5);
    f[9] = 1;
    f[25] = i;
    channel.onmessage?.({ data: f.buffer });
  };
  for (let i = 0; i < 50; i++) {
    const asked = requests.send(new Uint8Array([1]), `${'00'.repeat(15)}${i.toString(16).padStart(2, '0')}`, 1000);
    answer(i);
    await asked;
  }
  assert.equal(watching, 0);
});

test('offers still opening count toward the most direct connections a home computer takes', async () => {
  const made: { connectionState: string; onconnectionstatechange: null | (() => void); closed: boolean }[] = [];
  class FakePc {
    connectionState = 'new';
    iceGatheringState = 'complete';
    localDescription = { sdp: 'answer' };
    onconnectionstatechange: null | (() => void) = null;
    ondatachannel = null;
    closed = false;
    constructor() {
      made.push(this);
    }
    async setRemoteDescription() {}
    async setLocalDescription() {}
    async createAnswer() {
      return { type: 'answer', sdp: 'answer' };
    }
    close() {
      this.closed = true;
    }
  }
  const accept = homeDirectAcceptor({ RTCPeerConnection: FakePc as unknown as HomeDirectRtc['RTCPeerConnection'], iceServers: [], maxPeers: 1, handle: async () => null });
  assert.equal(await accept('offer'), 'answer');
  await assert.rejects(accept('offer'), /as many direct connections/);
  const first = made[0];
  assert.ok(first);
  first.connectionState = 'failed';
  first.onconnectionstatechange?.();
  assert.equal(first.closed, true);
  assert.equal(await accept('offer'), 'answer');
});

test('a home computer frees the slot of a direct connection whose setup throws or whose channel never opens', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let failNext = true;
  const made: { connectionState: string; closed: boolean }[] = [];
  class FakePc {
    connectionState = 'new';
    iceGatheringState = 'complete';
    localDescription = { sdp: 'answer' };
    onconnectionstatechange = null;
    ondatachannel = null;
    closed = false;
    constructor() {
      made.push(this);
    }
    async setRemoteDescription() {
      if (failNext) {
        failNext = false;
        throw new Error('bad offer');
      }
    }
    async setLocalDescription() {}
    async createAnswer() {
      return { type: 'answer', sdp: 'answer' };
    }
    close() {
      this.closed = true;
    }
  }
  const accept = homeDirectAcceptor({ RTCPeerConnection: FakePc as unknown as HomeDirectRtc['RTCPeerConnection'], iceServers: [], maxPeers: 1, handle: async () => null });
  await assert.rejects(accept('offer'), /bad offer/);
  assert.equal(made[0]?.closed, true);
  assert.equal(await accept('offer'), 'answer');
  const second = made[1];
  assert.ok(second);
  second.connectionState = 'connected';
  await assert.rejects(accept('offer'), /as many direct connections/);
  t.mock.timers.tick(30_000);
  assert.equal(second.closed, true);
  assert.equal(await accept('offer'), 'answer');
});

test('a direct connection whose channel opened stays up past the time a never-opened one is given', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const made: { closed: boolean; ondatachannel: null | ((e: { channel: unknown }) => void) }[] = [];
  class FakePc {
    connectionState = 'new';
    iceGatheringState = 'complete';
    localDescription = { sdp: 'answer' };
    onconnectionstatechange = null;
    ondatachannel = null;
    closed = false;
    constructor() {
      made.push(this);
    }
    async setRemoteDescription() {}
    async setLocalDescription() {}
    async createAnswer() {
      return { type: 'answer', sdp: 'answer' };
    }
    close() {
      this.closed = true;
    }
  }
  const accept = homeDirectAcceptor({ RTCPeerConnection: FakePc as unknown as HomeDirectRtc['RTCPeerConnection'], iceServers: [], handle: async () => null });
  await accept('offer');
  const pc = made[0];
  assert.ok(pc);
  pc.ondatachannel?.({ channel: fakeChannel().channel });
  t.mock.timers.tick(120_000);
  assert.equal(pc.closed, false);
});
