/** Partner home computers carry one lock: devices on `home()` against two real hosts on loopback. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SyncError, createHomeHost, createSync, home, memoryKeyStore } from '../src/index.js';
import type { SyncKv } from '../src/index.js';
import { folderFiles, serveHomeOnLan } from '../src/node.js';
import { newHomeKeyPair } from '../src/homeChannel.js';
import { readHomeInvite } from '../src/homeHost.js';
import { sealRequest } from './helpers/kwh2.js';

type After = { after: (fn: () => Promise<void> | void) => void };
const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const refusedByLock = (e: unknown) => e instanceof SyncError && e.code === 'not-member' && e.status === 403;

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

async function computer(t: After) {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-lock-partner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const kv = memoryKv();
  const host = createHomeHost({ files: folderFiles(dir), kv });
  const { server } = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1' });
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  host.setAddresses([url]);
  return { host, url, kv, dir };
}
type Computer = Awaited<ReturnType<typeof computer>>;

async function group(t: After) {
  const net = switchable();
  const a = await computer(t);
  const b = await computer(t);
  await b.host.joinPartner(await a.host.invite({ urls: [a.url], partner: true }), { fetch: net.fetch, direct: false, name: 'Second' });
  const mirror = await b.host.mirror({ fetch: net.fetch, direct: false, watchMs: 200 });
  t.after(() => mirror.stop());
  const deviceOn = async (on: Computer, name: string) => {
    const sync = createSync({ provider: home({ folder: 'app', deviceName: name, fetch: net.fetch, direct: false }), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb' });
    await sync.signInWithCode(await on.host.invite({ urls: [on.url] }));
    return { sync, id: '' };
  };
  type Device = Awaited<ReturnType<typeof deviceOn>>;
  const idOf = async (d: Device) => (await d.sync.devices()).find((x) => x.thisDevice)?.deviceId ?? '';
  const founder = await deviceOn(a, 'Founder');
  await founder.sync.setUpAccountKey('Founder');
  founder.id = await idOf(founder);
  const paired = async (on: Computer, name: string) => {
    const d = await deviceOn(on, name);
    await mirror.sync();
    const { code } = await d.sync.requestPairing(name);
    await mirror.sync();
    await founder.sync.approvePairing(code);
    await mirror.sync();
    assert.equal(await d.sync.checkPairing(), 'paired');
    d.id = await idOf(d);
    return d;
  };
  const member = await paired(b, 'Member');
  const stranger = await paired(b, 'Not a member');
  for (const d of [founder, member, stranger]) await d.sync.devices();
  await mirror.sync();
  await founder.sync.foundMembership();
  await mirror.sync();
  await founder.sync.admitMember(member.id, 'basic');
  await mirror.sync();
  await member.sync.devices();
  return { net, a, b, mirror, founder, member, stranger, paired };
}

test('a lock made on one partner holds on the other, also while the first is off', async (t) => {
  const { net, a, mirror, founder, member, stranger } = await group(t);
  await founder.sync.lockStore();
  await founder.sync.push({ name: 'notes', text: 'for members' });
  await mirror.sync();
  net.off.add(a.url);
  assert.deepEqual((await member.sync.pull()).map((d) => [d.name, d.text]), [['notes', 'for members']]);
  await assert.rejects(stranger.sync.pull(), refusedByLock);
});

test('an unlock on one partner reaches the other', async (t) => {
  const { net, a, mirror, founder, stranger } = await group(t);
  await founder.sync.lockStore();
  await mirror.sync();
  net.off.add(a.url);
  await assert.rejects(stranger.sync.pull(), refusedByLock);
  net.off.delete(a.url);
  await founder.sync.unlockStore();
  await mirror.sync();
  net.off.add(a.url);
  await stranger.sync.pull();
});

test('a member removed on one partner is refused by the other', async (t) => {
  const { net, a, mirror, founder, member } = await group(t);
  await founder.sync.lockStore();
  await mirror.sync();
  await member.sync.pull();
  await founder.sync.removeMember(member.id, { pin: null });
  await mirror.sync();
  net.off.add(a.url);
  await assert.rejects(member.sync.pull(), refusedByLock);
});

test('a computer that joins a locked group takes the lock before it serves anyone', async (t) => {
  const { net, a, b, mirror, founder, stranger } = await group(t);
  await founder.sync.lockStore();
  await mirror.sync();
  const c = await computer(t);
  await c.host.joinPartner(await a.host.invite({ urls: [a.url], partner: true }), { fetch: net.fetch, direct: false, name: 'Third' });
  net.off.add(a.url);
  net.off.add(b.url);
  await assert.rejects(stranger.sync.pull(), (e: unknown) => refusedByLock(e) || (e instanceof SyncError && e.code === 'http'));
  // Reached only through the third computer: the stranger is refused there too.
  const asked = createSync({ provider: home({ folder: 'app', fetch: net.fetch, direct: false }), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb' });
  await asked.signInWithCode(await c.host.invite({ urls: [c.url] }));
  await assert.rejects(asked.pull(), refusedByLock);
});

test('a lock made on the computer that joined reaches the one it joined', async (t) => {
  const { net, a, b, mirror, founder, member, stranger } = await group(t);
  net.off.add(a.url);
  const status = await founder.sync.lockStore();
  assert.equal(status.locked, true);
  net.off.delete(a.url);
  await mirror.sync();
  net.off.add(b.url);
  await member.sync.pull();
  await assert.rejects(stranger.sync.pull(), refusedByLock);
});

test('after a restart a locked partner serves nobody but partners until it has heard from the other', async (t) => {
  const { a, b, mirror, founder } = await group(t);
  // A device paired with the computers alone, no member: refused, or told to wait while a computer catches up.
  const invite = readHomeInvite(await a.host.invite({ urls: [] }));
  const homeKey = Uint8Array.from(atob(invite.home), (c) => c.charCodeAt(0));
  const raw = await newHomeKeyPair();
  const ask = async (host: { handle(bytes: Uint8Array): Promise<Uint8Array | null> }, op: object) => {
    const r = await sealRequest(raw, homeKey, new TextEncoder().encode(JSON.stringify(op)), Date.now());
    return JSON.parse(new TextDecoder().decode(await r.open((await host.handle(r.bytes))!)));
  };
  assert.equal((await ask(a.host, { op: 'pair', secret: invite.secret })).ok, true);
  await founder.sync.lockStore();
  await mirror.sync();
  mirror.stop();
  assert.equal((await ask(b.host, { op: 'list' })).error.code, 'not-member');

  const again = createHomeHost({ files: folderFiles(b.dir), kv: b.kv });
  const unreachable = (() => new Promise(() => {})) as unknown as typeof fetch;
  const waiting = await again.mirror({ fetch: unreachable, direct: false });
  t.after(() => waiting.stop());
  assert.match((await ask(again, { op: 'list' })).error.message, /catching up/);

  const first = createHomeHost({ files: folderFiles(a.dir), kv: a.kv });
  assert.match((await ask(first, { op: 'list' })).error.message, /catching up/);
});

test('the computer that mirrors stops holding once its first pass after a restart has run', async (t) => {
  const { net, b, mirror, founder } = await group(t);
  const invite = readHomeInvite(await b.host.invite({ urls: [] }));
  const homeKey = Uint8Array.from(atob(invite.home), (c) => c.charCodeAt(0));
  const raw = await newHomeKeyPair();
  const ask = async (host: { handle(bytes: Uint8Array): Promise<Uint8Array | null> }, op: object) => {
    const r = await sealRequest(raw, homeKey, new TextEncoder().encode(JSON.stringify(op)), Date.now());
    return JSON.parse(new TextDecoder().decode(await r.open((await host.handle(r.bytes))!)));
  };
  assert.equal((await ask(b.host, { op: 'pair', secret: invite.secret })).ok, true);
  await founder.sync.lockStore();
  await mirror.sync();
  mirror.stop();
  const again = createHomeHost({ files: folderFiles(b.dir), kv: b.kv });
  const m = await again.mirror({ fetch: net.fetch, direct: false, watchMs: 200 });
  t.after(() => m.stop());
  await m.sync();
  const r = await ask(again, { op: 'list' });
  assert.equal(r.error.code, 'not-member', JSON.stringify(r));
});

test('the computer that was joined stops holding once a partner shows it holds nothing newer', async (t) => {
  const { a, b, mirror, founder } = await group(t);
  const invite = readHomeInvite(await a.host.invite({ urls: [] }));
  const homeKey = Uint8Array.from(atob(invite.home), (c) => c.charCodeAt(0));
  const raw = await newHomeKeyPair();
  const ask = async (host: { handle(bytes: Uint8Array): Promise<Uint8Array | null> }, op: object) => {
    const r = await sealRequest(raw, homeKey, new TextEncoder().encode(JSON.stringify(op)), Date.now());
    return JSON.parse(new TextDecoder().decode(await r.open((await host.handle(r.bytes))!)));
  };
  assert.equal((await ask(a.host, { op: 'pair', secret: invite.secret })).ok, true);
  await founder.sync.lockStore();
  await mirror.sync();
  mirror.stop();

  const again = createHomeHost({ files: folderFiles(a.dir), kv: a.kv });
  assert.match((await ask(again, { op: 'list' })).error.message, /catching up/);
  const { server } = await serveHomeOnLan(again, { port: 0, hostname: '127.0.0.1' });
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  const moved = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const toAgain = ((input: string | URL | Request, init?: RequestInit) => fetch(String(input).replace(a.url, moved), init)) as typeof fetch;
  const mirrorAgain = await b.host.mirror({ fetch: toAgain, direct: false, watchMs: 200 });
  t.after(() => mirrorAgain.stop());
  await mirrorAgain.sync();
  const r = await ask(again, { op: 'list' });
  assert.equal(r.error.code, 'not-member', JSON.stringify(r));
});
