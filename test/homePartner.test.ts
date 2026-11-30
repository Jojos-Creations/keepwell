/** keepwell: two partner home computers hold the same files and answer for each other. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SyncError, connectHomeRelay, createHomeHost, createSync, home } from '../src/index.js';
import type { HomeHost, SyncKv } from '../src/index.js';
import { folderFiles, serveHomeOnLan } from '../src/node.js';
import { credentialFromInvite, newTransport } from '../src/home.js';
import { mergeShared } from '../src/homeHost.js';
import { verifyTicket } from '../src/homeTicket.js';

type After = { after: (fn: () => Promise<void> | void) => void };

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

/** A fetch that cannot reach any address in `off`, as when that computer is switched off. */
function switchable() {
  const off = new Set<string>();
  const fetchFn = ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if ([...off].some((u) => url.startsWith(u))) return Promise.reject(new TypeError('fetch failed'));
    return fetch(input, init);
  }) as typeof fetch;
  return { off, fetch: fetchFn };
}

/** A home computer on loopback, with its files and key kept apart from any other. */
async function computer(t: After, kv: SyncKv = memoryKv()) {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-partner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = folderFiles(dir);
  const host = createHomeHost({ files, kv });
  const { server } = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1' });
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  host.setAddresses([url]);
  return { host, url, files, kv };
}

/** Joins `b` to `a` as its partner and starts the mirror, stopped when the test ends. */
async function partners(t: After, a: { host: HomeHost; url: string }, b: { host: HomeHost }, net = switchable()) {
  await b.host.joinPartner(await a.host.invite({ urls: [a.url], partner: true }), { fetch: net.fetch, direct: false, name: 'Laptop' });
  const mirror = await b.host.mirror({ fetch: net.fetch, direct: false, watchMs: 200 });
  t.after(() => mirror.stop());
  return mirror;
}

const deviceOn = (net: { fetch: typeof fetch }, kv: SyncKv = memoryKv()) => createSync({ provider: home({ fetch: net.fetch, direct: false }), kv, redirectUri: 'https://app.example/cb' });

test('a device paired with one computer carries on through its partner while the first is off', async (t) => {
  const net = switchable();
  const a = await computer(t);
  const b = await computer(t);
  const phone = deviceOn(net);
  await phone.signInWithCode(await a.host.invite({ urls: [a.url] }));
  await phone.push({ name: 'playlists', text: 'road trip' });
  const mirror = await partners(t, a, b, net);
  await mirror.sync();
  assert.deepEqual((await b.host.devices()).map((d) => [d.name, d.partner === true]).sort(), [['Device', false], ['Laptop', true]]);
  assert.equal(new TextDecoder().decode((await b.files.read('playlists'))!.bytes), 'road trip', 'the partner holds the file');

  await phone.pull();
  net.off.add(a.url);
  await phone.push({ name: 'playlists', text: 'road trip, extended' });
  assert.equal(new TextDecoder().decode((await b.files.read('playlists'))!.bytes), 'road trip, extended', 'the partner took the write');
  assert.equal(await a.files.read('playlists').then((f) => new TextDecoder().decode(f!.bytes)), 'road trip', 'the first computer is off');

  net.off.delete(a.url);
  await mirror.sync();
  assert.equal(new TextDecoder().decode((await a.files.read('playlists'))!.bytes), 'road trip, extended', 'it catches up when it comes back');
});

test('a device that restarts while the first computer is off finds the partner it stored', async (t) => {
  const net = switchable();
  const a = await computer(t);
  const b = await computer(t);
  const mirror = await partners(t, a, b, net);
  const kv = memoryKv();
  await deviceOn(net, kv).signInWithCode(await a.host.invite({ urls: [a.url] }));
  await mirror.sync();
  net.off.add(a.url);
  const restarted = deviceOn(net, kv);
  await restarted.push({ name: 'notes', text: 'written while the desktop slept' });
  assert.equal(new TextDecoder().decode((await b.files.read('notes'))!.bytes), 'written while the desktop slept');
});

test('a device paired with the partner reaches the first computer too, and a removal on either side reaches both', async (t) => {
  const net = switchable();
  const a = await computer(t);
  const b = await computer(t);
  const mirror = await partners(t, a, b, net);
  const phone = deviceOn(net);
  await phone.signInWithCode(await b.host.invite({ urls: [b.url] }));
  await mirror.sync();
  net.off.add(b.url);
  await phone.push({ name: 'tabs', text: 'one' });
  assert.ok(await a.files.read('tabs'), 'the first computer answered for its partner');
  net.off.delete(b.url);

  const id = (await a.host.devices()).find((d) => !d.partner)!.id;
  await a.host.removeDevice(id);
  await mirror.sync();
  assert.deepEqual((await b.host.devices()).filter((d) => !d.partner), [], 'the partner dropped the removed device');
  await assert.rejects(phone.pull(), (e: unknown) => e instanceof SyncError && e.code === 'signed-out');
});

test('a partner whose partner is off never mirrors with itself', async (t) => {
  const net = switchable();
  const a = await computer(t);
  const b = await computer(t);
  const mirror = await partners(t, a, b, net);
  await mirror.sync();
  net.off.add(a.url);
  await assert.rejects(mirror.sync(), 'its own address, listed among the group, must not answer for the other computer');
});

test('files changed on both computers apart settle on the later edit, and a removal on one removes it on the other', async (t) => {
  const net = switchable();
  const a = await computer(t);
  const b = await computer(t);
  await a.files.write('both', new TextEncoder().encode('older'), null, 1_000);
  await b.files.write('both', new TextEncoder().encode('newer'), null, 2_000);
  await a.files.write('only-a', new TextEncoder().encode('a'), null, 1_000);
  await b.files.write('only-b', new TextEncoder().encode('b'), null, 1_000);
  const mirror = await partners(t, a, b, net);
  await mirror.sync();
  for (const side of [a, b]) {
    assert.deepEqual((await side.files.list()).map((f) => f.name).sort(), ['both', 'only-a', 'only-b']);
    assert.equal(new TextDecoder().decode((await side.files.read('both'))!.bytes), 'newer');
  }
  assert.equal((await a.files.read('both'))!.rev, (await b.files.read('both'))!.rev, 'the same file has the same revision on both');

  await a.files.remove('only-b');
  await b.files.remove('only-a');
  await mirror.sync();
  for (const side of [a, b]) assert.deepEqual((await side.files.list()).map((f) => f.name), ['both']);

  // Removed on one side but edited on the other since: the edit wins and comes back. The partner is cut off while the
  // two changes are made, so the mirror's own loop cannot take the removal across between them. A pass that ran
  // before the cut is waited for: the manual pass queues behind it and fails now that the partner is off.
  net.off.add(a.url);
  await assert.rejects(mirror.sync());
  const both = (await b.files.read('both'))!;
  await a.files.remove('both');
  await b.files.write('both', new TextEncoder().encode('edited'), both.rev, 3_000);
  net.off.delete(a.url);
  await mirror.sync();
  assert.equal(new TextDecoder().decode((await a.files.read('both'))!.bytes), 'edited');
});

test('the mirror follows a change on either computer without being asked', async (t) => {
  const net = switchable();
  const a = await computer(t);
  const b = await computer(t);
  const states: string[] = [];
  await b.host.joinPartner(await a.host.invite({ urls: [a.url], partner: true }), { fetch: net.fetch, direct: false });
  const mirror = await b.host.mirror({ fetch: net.fetch, direct: false, watchMs: 200, onState: (s) => states.push(s) });
  t.after(() => mirror.stop());
  const phoneA = deviceOn(net);
  const phoneB = deviceOn(net);
  await phoneA.signInWithCode(await a.host.invite({ urls: [a.url] }));
  await phoneB.signInWithCode(await b.host.invite({ urls: [b.url] }));
  const until = async (check: () => Promise<boolean>) => {
    for (let i = 0; i < 100 && !(await check()); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(await check());
  };
  await phoneA.push({ name: 'from-a', text: '1' });
  await until(async () => (await b.files.read('from-a')) !== null);
  await phoneB.push({ name: 'from-b', text: '2' });
  await until(async () => (await a.files.read('from-b')) !== null);
  assert.ok(states.includes('synced'));
});

test('a computer with devices of its own cannot become a partner, and the two kinds of invite do not mix', async (t) => {
  const a = await computer(t);
  const b = await computer(t);
  await deviceOn(switchable()).signInWithCode(await b.host.invite({ urls: [b.url] }));
  await assert.rejects(b.host.joinPartner(await a.host.invite({ urls: [a.url], partner: true })), (e: unknown) => e instanceof SyncError && e.code === 'already-set-up');
  const c = await computer(t);
  await assert.rejects(c.host.joinPartner(await a.host.invite({ urls: [a.url] })), (e: unknown) => e instanceof SyncError && e.code === 'wrong-code');
  await assert.rejects(deviceOn(switchable()).signInWithCode(await a.host.invite({ urls: [a.url], partner: true })), (e: unknown) => e instanceof SyncError && e.code === 'wrong-code');
  await assert.rejects(c.host.mirror(), (e: unknown) => e instanceof SyncError && e.code === 'not-paired');
});

test('a device asking for partner-only state is refused, and a removed partner stops mirroring', async (t) => {
  const a = await computer(t);
  const b = await computer(t);
  const states: string[] = [];
  await b.host.joinPartner(await a.host.invite({ urls: [a.url], partner: true }));
  const mirror = await b.host.mirror({ direct: false, watchMs: 200, onState: (s) => states.push(s) });
  t.after(() => mirror.stop());
  await mirror.sync();
  // An ordinary paired device may not send partner state, which could add or drop devices.
  const transport = newTransport({ direct: false });
  const { credential, secret } = await credentialFromInvite(await a.host.invite({ urls: [a.url] }));
  await transport.call(credential, { op: 'pair', secret, deviceName: 'Phone' });
  await assert.rejects(transport.call(credential, { op: 'partner', state: { devices: [], changes: {}, removed: {}, homes: {} } }), /only a partner/);
  assert.equal((await a.host.devices()).length, 2, 'nothing changed');
  const partner = (await a.host.devices()).find((d) => d.partner)!;
  await a.host.removeDevice(partner.id);
  await assert.rejects(mirror.sync(), (e: unknown) => e instanceof SyncError && e.code === 'signed-out');
});

/** The Tiamat relay with a room per computer: a device joins a room only while its computer is there, on a ticket its gate verifies. */
function roomsRelay() {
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
  const rooms = new Map<string, { host: FakeSocket; gate: string; devices: Map<number, FakeSocket> }>();
  let nextId = 1;
  const joined: string[] = [];
  const webSocket = (url: string, protocols: string[]) => {
    const room = decodeURIComponent(url.split('/v1/relay/')[1]!);
    const s = new FakeSocket();
    if (protocols.includes('host')) {
      const gate = protocols.find((p) => p.startsWith('gate.'))!.slice('gate.'.length);
      const entry = { host: s, gate, devices: rooms.get(room)?.devices ?? new Map<number, FakeSocket>() };
      rooms.set(room, entry);
      s.peerSend = (data) => entry.devices.get(new DataView(data.buffer, data.byteOffset).getUint32(0))?.emit('message', { data: data.slice(4).buffer });
      s.close = () => {
        s.readyState = 3;
        if (rooms.get(room)?.host === s) rooms.delete(room);
        s.emit('close');
      };
      setTimeout(() => {
        s.readyState = 1;
        s.emit('open');
      }, 0);
      return s as unknown as WebSocket;
    }
    const id = nextId++;
    setTimeout(async () => {
      const entry = rooms.get(room);
      const ticket = protocols.find((p) => p.startsWith('ticket.'))?.slice('ticket.'.length);
      if (!entry || ticket === undefined || !(await verifyTicket(entry.gate, ticket, Date.now()))) {
        s.readyState = 3;
        s.emit('error');
        s.emit('close');
        return;
      }
      joined.push(room);
      entry.devices.set(id, s);
      s.peerSend = (data) => {
        const framed = new Uint8Array(4 + data.length);
        new DataView(framed.buffer).setUint32(0, id);
        framed.set(data, 4);
        rooms.get(room)?.host.emit('message', { data: framed.buffer });
      };
      s.readyState = 1;
      s.emit('open');
    }, 0);
    return s as unknown as WebSocket;
  };
  return { webSocket, joined };
}

test('away from home, a device falls back to the partner\'s relay room when the first computer has left the relay', async (t) => {
  const relay = roomsRelay();
  const a = await computer(t);
  const b = await computer(t);
  const mirror = await partners(t, a, b);
  await mirror.sync();
  const relayA = connectHomeRelay(a.host, { token: async () => 'tok', webSocket: relay.webSocket });
  const relayB = connectHomeRelay(b.host, { token: async () => 'tok', webSocket: relay.webSocket });
  t.after(() => relayB.close());
  const away = switchable();
  away.off.add('http://127.0.0.1');
  const phone = createSync({ provider: home({ fetch: away.fetch, webSocket: relay.webSocket, direct: false }), kv: memoryKv(), redirectUri: 'https://app.example/cb' });
  await phone.signInWithCode(await a.host.invite({ urls: [a.url] }));
  await phone.push({ name: 'away', text: 'first' });
  relayA.close();
  const started = Date.now();
  await phone.push({ name: 'away', text: 'second' });
  assert.ok(Date.now() - started < 30_000, 'the partner was tried well before the full wait ran out');
  assert.equal(new TextDecoder().decode((await b.files.read('away'))!.bytes), 'second', 'the partner answered through its own room');
  assert.equal(relay.joined.at(-1), await b.host.room());
  assert.notEqual(await a.host.room(), await b.host.room());
});

test('partners settle on one state whichever merges first', () => {
  const d = (id: string, pairedAt: number) => ({ id, name: id, pairedAt });
  const x = { devices: [d('p', 1), d('q', 2)], changes: { p: 5, q: 1 }, removed: {}, homes: { r1: { urls: ['u1'], at: 1 } } };
  const y = { devices: [d('p', 1), d('s', 3)], changes: { p: 7 }, removed: { q: 4 }, homes: { r1: { urls: ['u2'], at: 2 }, r2: { urls: [], at: 1, device: 'q' } } };
  const one = mergeShared(x, y);
  assert.deepEqual(one, mergeShared(y, x));
  assert.deepEqual(one.devices.map((v) => v.id), ['p', 's']);
  assert.deepEqual(one.changes, { p: 7 });
  assert.deepEqual(one.homes, { r1: { urls: ['u2'], at: 2 } });
  // A removed id stays removed whatever pairing time a record gives it: a partner writes that time.
  assert.deepEqual(mergeShared(one, { devices: [d('q', 9)], changes: {}, removed: {}, homes: {} }).devices.map((v) => v.id), ['p', 's']);
});
