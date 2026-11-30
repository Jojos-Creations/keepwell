/** keepwell: removing a partner home computer changes the key, and everything still paired follows without pairing again. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SyncError, connectHomeRelay, createHomeHost, home } from '../src/index.js';
import type { HomeHost, SyncKv, SyncProvider } from '../src/index.js';
import { advertiseHome, folderFiles, homeTag, serveHomeOnLan } from '../src/node.js';
import type { LanRecord, LanTransport } from '../src/node.js';
import { credentialFromInvite, newTransport } from '../src/home.js';
import { HomeSessions, importHomeKeyPair, newHomeKeyPair, openRequest } from '../src/homeChannel.js';
import { newRotationKey, signRekey, verifyRekey } from '../src/homeRekey.js';
import { signTicket } from '../src/homeTicket.js';
import { fakeRelay, unreachable } from './helpers/relay.js';

type After = { after: (fn: () => Promise<void> | void) => void };
type Kv = SyncKv & { map: Map<string, string> };

const memoryKv = (from?: Map<string, string>): Kv => {
  const map = new Map(from);
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const STATE = 'keepwell-home:state';
const stateOf = (kv: Kv) => JSON.parse(kv.map.get(STATE)!) as Record<string, unknown> & { pkcs8: string; pub: string; gate: string; room: string };
const text = (bytes: Uint8Array | undefined) => (bytes ? new TextDecoder().decode(bytes) : undefined);
const utf8 = (s: string) => new TextEncoder().encode(s);
const fromB64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const credentialOf = (access: string) => JSON.parse(access) as { home: string; rot?: string; gen?: number; ticket?: string; room: string };

/** A fetch that cannot reach any address in `off`, and answers for an address in `served` itself. */
function network() {
  const off = new Set<string>();
  const served = new Map<string, (body: Uint8Array) => Promise<Uint8Array | null>>();
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if ([...off].some((u) => url.startsWith(u))) throw new TypeError('fetch failed');
    for (const [base, serve] of served) {
      if (!url.startsWith(base)) continue;
      const answer = await serve(new Uint8Array(init!.body as ArrayBuffer));
      return answer ? new Response(new Uint8Array(answer)) : new Response(null, { status: 400 });
    }
    return fetch(input, init);
  }) as typeof fetch;
  return { off, served, fetch: fetchFn };
}
type Net = ReturnType<typeof network>;

/** A home computer on loopback, with its files and key kept apart from any other. */
async function computer(t: After, kv: Kv = memoryKv(), now?: () => number) {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-rekey-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = folderFiles(dir);
  const host = createHomeHost({ files, kv, ...(now ? { now } : {}) });
  const { server } = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1' });
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  host.setAddresses([url]);
  return { host, url, files, kv, dir };
}
type Computer = Awaited<ReturnType<typeof computer>>;

/** Joins `b` to `a` as its partner and starts the mirror, stopped when the test ends. */
async function partners(t: After, a: Computer, b: Computer, net: Net, states: string[] = []) {
  await b.host.joinPartner(await a.host.invite({ urls: [a.url], partner: true }), { fetch: net.fetch, direct: false, name: `Partner ${b.url}` });
  const mirror = await b.host.mirror({ fetch: net.fetch, direct: false, watchMs: 200, onState: (s) => states.push(s) });
  t.after(() => mirror.stop());
  await mirror.sync();
  return mirror;
}

/** A device paired with `at`, as the provider and the credential it stores. */
async function phone(net: Net, at: Computer, options: { webSocket?: (url: string, protocols: string[]) => WebSocket } = {}) {
  const provider = home({ fetch: net.fetch, direct: false, ...options });
  const tokens = await provider.signInWithCode!(await at.host.invite({ urls: [at.url] }));
  return { provider, tokens };
}
const partnerId = async (host: HomeHost, name?: string) => (await host.devices()).find((d) => d.partner && (name === undefined || d.name === name))!.id;
const put = (provider: SyncProvider, access: string, name: string, body: string, ifRev: string | null = null) => provider.write(access, name, utf8(body), ifRev, Date.now());

test('a removed partner no longer holds the key, and a paired device carries on without pairing again', async (t) => {
  const net = network();
  const a = await computer(t);
  const p = await computer(t);
  const states: string[] = [];
  const mirror = await partners(t, a, p, net, states);
  const { provider, tokens } = await phone(net, a);
  await put(provider, tokens.access, 'notes', 'before');
  await mirror.sync();
  const keyBefore = await a.host.publicKey();
  const gateBefore = await a.host.gate();
  assert.equal(await p.host.publicKey(), keyBefore, 'partners share the key');
  const staleInvite = await a.host.invite({ urls: [a.url] });

  await a.host.removeDevice(await partnerId(a.host));
  const keyAfter = await a.host.publicKey();
  assert.notEqual(keyAfter, keyBefore, 'the group has a new key');
  assert.notEqual(await a.host.gate(), gateBefore, 'and a new gate');
  assert.equal(await p.host.publicKey(), keyBefore, 'which the removed computer never got');
  assert.equal(stateOf(p.kv).rot, undefined, 'nor did it ever hold the key that signs changes');
  await assert.rejects(mirror.sync(), (e: unknown) => e instanceof SyncError && e.code === 'signed-out');

  // The device still holds the old key; its next request is answered with the signed change and it follows.
  assert.equal(text((await provider.read(tokens.access, 'notes'))?.bytes), 'before');
  await put(provider, tokens.access, 'after', 'written under the new key');
  assert.equal(text((await a.files.read('after'))?.bytes), 'written under the new key');
  assert.deepEqual((await a.host.devices()).map((d) => d.name), ['Device'], 'still the one pairing');

  // With the first computer off, the removed one cannot stand in: what the device seals no longer opens there.
  net.off.add(a.url);
  await assert.rejects(put(provider, tokens.access, 'stolen', 'for the removed computer'));
  assert.equal(await p.files.read('stolen'), null);
  assert.equal(await p.files.read('after'), null);
  net.off.delete(a.url);

  // What the device stores at its next renewal names the new key, so a restart starts from it.
  const renewed = await provider.refresh!(tokens);
  assert.equal(credentialOf(renewed.access).home, keyAfter);
  assert.equal(credentialOf(renewed.access).gen, 1);
  const restarted = home({ fetch: net.fetch, direct: false });
  assert.equal(text((await restarted.read(renewed.access, 'after'))?.bytes), 'written under the new key');

  // An invite from before the change names the old key, and is refused rather than pairing a device to it.
  await assert.rejects(home({ fetch: net.fetch, direct: false }).signInWithCode!(staleInvite), (e: unknown) => e instanceof SyncError && e.code === 'expired');
  const late = await phone(net, a);
  assert.equal(credentialOf(late.tokens.access).home, keyAfter);
  assert.equal(credentialOf(late.tokens.access).gen, 1, 'a device paired later starts at the current count');
});

test('a device that restarts before it stored the new key is told again, and a restarted home computer still tells it', async (t) => {
  const net = network();
  const kv = memoryKv();
  const a = await computer(t, kv);
  const p = await computer(t);
  await partners(t, a, p, net);
  const { provider, tokens } = await phone(net, a);
  await put(provider, tokens.access, 'notes', 'kept');
  await a.host.removeDevice(await partnerId(a.host));
  assert.equal(text((await provider.read(tokens.access, 'notes'))?.bytes), 'kept');

  // The home computer restarts from what it saved; the device restarts from the credential it paired with.
  const again = createHomeHost({ files: a.files, kv: memoryKv(kv.map) });
  net.served.set(a.url, (body) => again.handle(body));
  const restarted = home({ fetch: net.fetch, direct: false });
  assert.equal(text((await restarted.read(tokens.access, 'notes'))?.bytes), 'kept');
  assert.equal(await again.publicKey(), await a.host.publicKey());
});

test('a second partner takes the new key on its next mirror and answers devices that still hold the old one', async (t) => {
  const net = network();
  const a = await computer(t);
  const p = await computer(t);
  const q = await computer(t);
  await partners(t, a, p, net);
  const qStates: string[] = [];
  const qMirror = await partners(t, a, q, net, qStates);
  const { provider, tokens } = await phone(net, a);
  await put(provider, tokens.access, 'notes', 'one');
  await qMirror.sync();
  // The phone learns of both partners, as it would at its daily renewal.
  const known = await provider.refresh!(tokens);

  await a.host.removeDevice(await partnerId(a.host, `Partner ${p.url}`));
  await qMirror.sync();
  assert.equal(await q.host.publicKey(), await a.host.publicKey(), 'the partner that stays has the new key');
  assert.equal(await q.host.gate(), await a.host.gate());
  assert.notEqual(await p.host.publicKey(), await a.host.publicKey());
  assert.equal(stateOf(q.kv).rot, undefined, 'the key that signs changes stays on the first computer');
  await qMirror.sync();
  assert.equal(qStates.includes('removed'), false);

  // The first computer is off, and the device has not heard of the change: the partner that stayed tells it.
  net.off.add(a.url);
  net.off.add(p.url);
  assert.equal(text((await provider.read(known.access, 'notes'))?.bytes), 'one');
  await put(provider, known.access, 'via-q', 'two');
  assert.equal(text((await q.files.read('via-q'))?.bytes), 'two');
  net.off.delete(a.url);
  await qMirror.sync();
  assert.equal(text((await a.files.read('via-q'))?.bytes), 'two', 'and the mirror still runs under the new key');
});

test('a partner removed on a computer that joined makes the first computer change the key on the next mirror', async (t) => {
  const net = network();
  const a = await computer(t);
  const hub = await computer(t);
  const leaf = await computer(t);
  const hubMirror = await partners(t, a, hub, net);
  const leafStates: string[] = [];
  const leafMirror = await partners(t, hub, leaf, net, leafStates);
  await hubMirror.sync();
  const before = await a.host.publicKey();
  assert.equal(await leaf.host.publicKey(), before);

  // The computer in the middle cannot sign a change itself.
  await hub.host.removeDevice(await partnerId(hub.host, `Partner ${leaf.url}`));
  assert.equal(await hub.host.publicKey(), before);
  await hubMirror.sync();
  assert.notEqual(await a.host.publicKey(), before, 'the first computer changed the key when it heard');
  assert.equal(await hub.host.publicKey(), await a.host.publicKey(), 'and handed it over in the same pass');
  assert.equal(await leaf.host.publicKey(), before);
  await assert.rejects(leafMirror.sync(), (e: unknown) => e instanceof SyncError && e.code === 'signed-out');
});

/** Answers as a computer that holds `pkcs8`/`pub` and nothing else would: any reply it likes, sealed with that key. */
async function impostor(pkcs8: string, pub: string, reply: (op: Record<string, unknown>, deviceId: string) => Promise<unknown> | unknown) {
  const keys = await importHomeKeyPair(fromB64(pkcs8), fromB64(pub));
  const sessions = new HomeSessions(Date.now);
  return async (bytes: Uint8Array) => {
    const opened = await openRequest(keys, sessions, bytes);
    if (!opened) return null;
    if (opened.sessionUnknown) return opened.seal(new Uint8Array());
    if (opened.body.length === 0) return opened.seal(utf8('{"ok":true}'));
    const op = JSON.parse(new TextDecoder().decode(opened.body)) as Record<string, unknown>;
    return opened.seal(utf8(JSON.stringify(await reply(op, Buffer.from(opened.devicePublic).toString('hex')))));
  };
}

test('a removed partner cannot lead a device to a key of its own, and the device still follows the real change', async (t) => {
  const net = network();
  const a = await computer(t);
  const p = await computer(t);
  await partners(t, a, p, net);
  const { provider, tokens } = await phone(net, a);
  await put(provider, tokens.access, 'notes', 'real');
  const old = stateOf(a.kv);
  await a.host.removeDevice(await partnerId(a.host));
  const real = await a.host.publicKey();

  // The removed computer answers at the first computer's address with the old key, offering a change it signed itself.
  const own = await newRotationKey();
  const forged = await signRekey(own, 1, old.pub.replace(/^./, 'A'), Date.now());
  const asked: string[] = [];
  net.served.set(
    a.url,
    await impostor(old.pkcs8, old.pub, async (op, deviceId) => {
      asked.push(String(op.op));
      return { error: { code: 'http', message: 'changed' }, rekey: forged, rot: own.pub, ticket: await signTicket(old.gate, deviceId, Date.now() + 60_000) };
    }),
  );
  await assert.rejects(provider.read(tokens.access, 'notes'), /could not check/);
  // The removed computer's own mirror asks too; the device asked once and did not move.
  assert.deepEqual(asked.filter((op) => op !== 'partner'), ['read']);
  net.served.delete(a.url);
  assert.equal(text((await provider.read(tokens.access, 'notes'))?.bytes), 'real');
  const stored = await provider.refresh!(tokens);
  assert.equal(credentialOf(stored.access).home, real);
});

test('a device follows only a change newer than the last it followed', async (t) => {
  const net = network();
  const kv = memoryKv();
  const a = await computer(t, kv);
  const p1 = await computer(t);
  const p2 = await computer(t);
  await partners(t, a, p1, net);
  const { provider, tokens } = await phone(net, a);
  await a.host.removeDevice(await partnerId(a.host));
  const first = stateOf(kv);
  await put(provider, tokens.access, 'notes', 'x');
  const afterFirst = await provider.refresh!(tokens);
  assert.equal(credentialOf(afterFirst.access).gen, 1);

  await partners(t, a, p2, net);
  await a.host.removeDevice(await partnerId(a.host));
  const fresh = home({ fetch: net.fetch, direct: false });
  assert.equal(text((await fresh.read(afterFirst.access, 'notes'))?.bytes), 'x');
  const afterSecond = await fresh.refresh!(afterFirst);
  assert.equal(credentialOf(afterSecond.access).gen, 2);
  assert.equal(credentialOf(afterSecond.access).home, await a.host.publicKey());

  // The second removed partner held the key of the first change and its signed statement, and plays both back.
  const stale = home({ fetch: net.fetch, direct: false });
  const second = stateOf(kv);
  net.served.set(a.url, await impostor(second.pkcs8, second.pub, () => ({ error: { code: 'http', message: 'changed' }, rekey: first.rekey })));
  await assert.rejects(stale.read(afterSecond.access, 'notes'), /could not check/);
});

test('a signed change checks out only as signed', async () => {
  const key = await newRotationKey();
  const other = await newRotationKey();
  const rekey = await signRekey(key, 3, 'bmV3IGtleQ==', 1_000);
  assert.deepEqual(await verifyRekey(key.pub, rekey), rekey);
  assert.deepEqual(await verifyRekey(key.pub, JSON.parse(JSON.stringify(rekey))), rekey);
  assert.equal(await verifyRekey(other.pub, rekey), null, 'another signer');
  assert.equal(await verifyRekey(key.pub, { ...rekey, home: 'b3RoZXIga2V5' }), null);
  assert.equal(await verifyRekey(key.pub, { ...rekey, n: 4 }), null);
  assert.equal(await verifyRekey(key.pub, { ...rekey, at: 1_001 }), null);
  assert.equal(await verifyRekey(key.pub, { ...rekey, v: 2 }), null);
  assert.equal(await verifyRekey(key.pub, { ...rekey, n: 0 }), null);
  assert.equal(await verifyRekey(key.pub, { ...rekey, sig: '!' }), null);
  assert.equal(await verifyRekey(key.pub, null), null);
  assert.equal(await verifyRekey('not a key', rekey), null);
});

test('away from home a device gets in on its old ticket, follows, and the old gate is dropped once nobody needs it', async (t) => {
  const net = network();
  const clock = { t: Date.now() };
  const a = await computer(t, memoryKv(), () => clock.t);
  const p = await computer(t);
  await partners(t, a, p, net);
  const relay = fakeRelay(() => clock.t);
  const connection = connectHomeRelay(a.host, { token: async () => 'tok', webSocket: relay.webSocket });
  t.after(() => connection.close());
  const room = await a.host.room();
  const { provider, tokens } = await phone(net, a, { webSocket: relay.webSocket });
  await put(provider, tokens.access, 'notes', 'home');
  const oldGate = await a.host.gate();
  const oldTicket = credentialOf(tokens.access).ticket!;

  await a.host.removeDevice(await partnerId(a.host));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const newGate = await a.host.gate();
  assert.deepEqual(relay.gates(room), [newGate, oldGate], 'the computer joined again with the new gate and the one it gave up');
  assert.deepEqual(await a.host.earlierGates(), [oldGate]);

  // The device is away: only the relay reaches the computer, and all it holds is the old key and the old ticket.
  const awayPhone = home({ fetch: unreachable, direct: false, webSocket: relay.webSocket });
  assert.equal(text((await awayPhone.read(tokens.access, 'notes'))?.bytes), 'home');
  assert.equal(await relay.admits(room, oldTicket), true, 'until the device holds a newer ticket, the old gate still opens the room');

  const renewed = await awayPhone.refresh!(tokens);
  assert.notEqual(credentialOf(renewed.access).ticket, oldTicket);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(await a.host.earlierGates(), [], 'every paired device now holds a ticket under the new gate');
  assert.deepEqual(relay.gates(room), [newGate]);
  assert.equal(await relay.admits(room, oldTicket), false);
  assert.equal(await relay.admits(room, await signTicket(oldGate, 'anything', clock.t + 60_000)), false, 'the removed computer can no longer sign its way in');
  assert.equal(await relay.admits(room, credentialOf(renewed.access).ticket!), true);
  assert.equal(text((await awayPhone.read(renewed.access, 'notes'))?.bytes), 'home');
});

test('a gate given up is dropped after thirty days even if a device never came back', async (t) => {
  const net = network();
  const clock = { t: Date.now() };
  const a = await computer(t, memoryKv(), () => clock.t);
  const p = await computer(t);
  await partners(t, a, p, net);
  await phone(net, a);
  const oldGate = await a.host.gate();
  let changes = 0;
  const stop = a.host.onKeyChange(() => changes++);
  await a.host.removeDevice(await partnerId(a.host));
  assert.equal(changes, 1);
  assert.deepEqual(await a.host.earlierGates(), [oldGate]);
  clock.t += 30 * 24 * 60 * 60_000 - 1000;
  assert.deepEqual(await a.host.earlierGates(), [oldGate]);
  clock.t += 2000;
  assert.deepEqual(await a.host.earlierGates(), []);
  stop();
});

test('a device paired before key changes follows none, whoever answers, and pairs again', async (t) => {
  const net = network();
  const a = await computer(t);
  const p = await computer(t);
  await partners(t, a, p, net);
  const { provider, tokens } = await phone(net, a);
  await put(provider, tokens.access, 'notes', 'real');
  // As stored by a release before key changes: a credential that names no signing key.
  const { rot: _r, gen: _g, ...bare } = credentialOf(tokens.access);
  const oldAccess = JSON.stringify(bare);
  const renewed = await home({ fetch: net.fetch, direct: false }).refresh!({ ...tokens, access: oldAccess });
  assert.equal(credentialOf(renewed.access).rot, undefined, 'no later answer gives it one: only pairing does');

  const old = stateOf(a.kv);
  await a.host.removeDevice(await partnerId(a.host));
  const device = home({ fetch: net.fetch, direct: false });
  await assert.rejects(device.read(oldAccess, 'notes'), (e: unknown) => e instanceof SyncError && e.code === 'signed-out' && /pair it with the home computer again/.test(e.message));

  // The removed computer holds the old key. It answers in the real one's place with a change signed by a key of its own.
  const evilPair = await newHomeKeyPair();
  const own = await newRotationKey();
  const forged = await signRekey(own, 1, Buffer.from(evilPair.publicKey).toString('base64'), Date.now());
  const oldKeys = await importHomeKeyPair(fromB64(old.pkcs8), fromB64(old.pub));
  const evilKeys = await importHomeKeyPair(evilPair.pkcs8, evilPair.publicKey);
  const sessions = new HomeSessions(Date.now);
  let servedUnderItsKey = 0;
  const real = net.served.get(a.url);
  net.served.set(a.url, async (bytes) => {
    let opened = await openRequest(evilKeys, sessions, bytes);
    if (opened) servedUnderItsKey++;
    else opened = await openRequest(oldKeys, sessions, bytes);
    if (!opened) return null;
    if (opened.sessionUnknown) return opened.seal(new Uint8Array());
    if (opened.body.length === 0) return opened.seal(utf8('{"ok":true}'));
    return opened.seal(utf8(JSON.stringify({ error: { code: 'http', message: 'changed' }, rekey: forged, rot: own.pub })));
  });
  const fresh = home({ fetch: net.fetch, direct: false });
  await assert.rejects(fresh.read(oldAccess, 'notes'), (e: unknown) => e instanceof SyncError && e.code === 'signed-out');
  assert.equal(servedUnderItsKey, 0, 'the device never sealed anything to the key it was offered');
  if (real) net.served.set(a.url, real);
  else net.served.delete(a.url);

  // Pairing again gives it the signing key, and it is back.
  const again = await phone(net, a);
  assert.equal(typeof credentialOf(again.tokens.access).rot, 'string');
  assert.equal(text((await again.provider.read(again.tokens.access, 'notes'))?.bytes), 'real');
});

test('a partner removed while its own request is being answered gets no key made after its removal', async (t) => {
  for (const delay of [0, 20]) {
    const net = network();
    const base = memoryKv();
    let hook: (() => void) | null = null;
    const kv: Kv = {
      map: base.map,
      get: base.get,
      set: async (k, v) => {
        const run = hook;
        hook = null;
        run?.();
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
        await base.set(k, v);
      },
    };
    let removal: Promise<void> | undefined;
    const a = await computer(t, kv);
    const c = await computer(t);
    const mirror = await partners(t, a, c, net);
    const cId = await partnerId(a.host);
    const before = await a.host.publicKey();
    // The removal lands in the middle of the save the partner's own request waits on.
    hook = () => {
      removal = a.host.removeDevice(cId);
    };
    await mirror.sync().catch(() => undefined);
    assert.ok(removal, 'the removal ran inside the request');
    await removal;
    const state = stateOf(kv) as ReturnType<typeof stateOf> & { rekey?: { n: number }; retired?: { pub: string }[] };
    assert.notEqual(await a.host.publicKey(), before);
    assert.equal(await c.host.publicKey(), before, `the removed partner still holds only the old key (save: ${delay})`);
    assert.equal(state.rekey?.n, 1, 'one removal is one change');
    assert.deepEqual(state.retired?.map((k) => k.pub), [before]);
    assert.ok(!(state as unknown as { devices: { id: string }[] }).devices.some((d) => d.id === cId), 'and what is stored is the state after the removal, not the slow save\'s older copy');
  }
});

test('a save that was slow to start does not put back the state from before a removal', async (t) => {
  const net = network();
  const base = memoryKv();
  let hook: (() => void) | null = null;
  // Only the save the removal begins in is slow; without an order among saves it would land last, with its older copy.
  const kv: Kv = {
    map: base.map,
    get: base.get,
    set: async (k, v) => {
      const run = hook;
      hook = null;
      if (run) {
        run();
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await base.set(k, v);
    },
  };
  const a = await computer(t, kv);
  const c = await computer(t);
  const mirror = await partners(t, a, c, net);
  const cId = await partnerId(a.host);
  const before = await a.host.publicKey();
  let removal: Promise<void> | undefined;
  hook = () => {
    removal = a.host.removeDevice(cId);
  };
  await mirror.sync().catch(() => undefined);
  await removal;
  const after = await a.host.publicKey();
  assert.notEqual(after, before);
  assert.equal(await c.host.publicKey(), before, 'the removed partner holds only the old key');
  const stored = stateOf(kv) as ReturnType<typeof stateOf> & { devices: { id: string }[] };
  assert.equal(stored.pub, after, 'what is stored is the new key');
  assert.ok(!stored.devices.some((d) => d.id === cId), 'and a list without the removed partner');
  // So a restart does not bring either back.
  const restarted = createHomeHost({ files: a.files, kv: memoryKv(new Map(kv.map)) });
  assert.equal(await restarted.publicKey(), after);
  assert.ok(!(await restarted.devices()).some((d) => d.id === cId));
});

test('a partner removed while its request waits on the files is answered as removed, not with what the request gathered', async (t) => {
  const net = network();
  const a = await computer(t);
  let held: (() => Promise<void>) | null = null;
  // The same files behind a second door, whose listing can be held up while something else happens.
  const slow = createHomeHost({
    files: {
      ...a.files,
      async list() {
        const wait = held;
        held = null;
        await wait?.();
        return a.files.list();
      },
    },
    kv: a.kv,
  });
  const url = 'http://slow.test';
  net.served.set(url, (body) => slow.handle(body));
  const transport = newTransport({ fetch: net.fetch, direct: false });
  const asPartner = await credentialFromInvite(await slow.invite({ urls: [url], partner: true }));
  await transport.call(asPartner.credential, { op: 'pair', secret: asPartner.secret, deviceName: 'Partner', room: 'its-room', urls: [] });
  const paired = transport.current(asPartner.credential);
  assert.ok(Array.isArray((await transport.call(paired, { op: 'list' })).files));
  const id = await partnerId(slow);
  const gateBefore = await slow.gate();
  // Removed, key and gate changed, all while the listing it asked for is on its way.
  held = () => slow.removeDevice(id);
  await assert.rejects(transport.call(paired, { op: 'list' }), (e: unknown) => e instanceof SyncError && e.code === 'signed-out');
  assert.notEqual(await slow.gate(), gateBefore);
});

test('a removed partner stays removed whatever pairing time it gave for itself', async (t) => {
  const net = network();
  const a = await computer(t);
  const b = await computer(t);
  const c = await computer(t);
  const bMirror = await partners(t, a, b, net);
  const cMirror = await partners(t, a, c, net);
  cMirror.stop();
  const cId = await partnerId(a.host, `Partner ${c.url}`);
  // While still a partner, C sends shared state that dates its own record far ahead, and B takes a copy.
  const planted = stateOf(c.kv) as ReturnType<typeof stateOf> & { devices: { id: string; pairedAt: number }[] };
  planted.devices = planted.devices.map((d) => (d.id === cId ? { ...d, pairedAt: 8e15 } : d));
  const c2 = createHomeHost({ files: c.files, kv: memoryKv(new Map([...c.kv.map, [STATE, JSON.stringify(planted)]])) });
  const c2Mirror = await c2.mirror({ fetch: net.fetch, direct: false, watchMs: 60_000 });
  t.after(() => c2Mirror.stop());
  await c2Mirror.sync();
  await bMirror.sync();

  // It also paired a device of its own and dated that record ahead the same way.
  await phone(net, c);
  const ownId = (await c2.devices()).find((d) => !d.partner)?.id ?? (await c.host.devices()).find((d) => !d.partner)!.id;
  const withDevice = stateOf(c.kv) as typeof planted;
  withDevice.devices = withDevice.devices.map((d) => (d.id === cId || d.id === ownId ? { ...d, pairedAt: 8e15 } : d));
  const c3 = createHomeHost({ files: c.files, kv: memoryKv(new Map([...c.kv.map, [STATE, JSON.stringify(withDevice)]])) });
  const c3Mirror = await c3.mirror({ fetch: net.fetch, direct: false, watchMs: 60_000 });
  t.after(() => c3Mirror.stop());
  await c3Mirror.sync();
  await bMirror.sync();
  assert.ok((await a.host.devices()).some((d) => d.id === ownId), 'the device it paired reached the first computer');

  const before = await a.host.publicKey();
  await a.host.removeDevice(cId);
  await a.host.removeDevice(ownId);
  await bMirror.sync();
  await bMirror.sync();
  assert.ok(!(await a.host.devices()).some((d) => d.id === cId), 'not back on the first computer');
  assert.ok(!(await a.host.devices()).some((d) => d.id === ownId) && !(await b.host.devices()).some((d) => d.id === ownId), 'nor is the device it paired');
  assert.ok(!(await b.host.devices()).some((d) => d.id === cId), 'nor on the other partner');
  await assert.rejects(c2Mirror.sync(), (e: unknown) => e instanceof SyncError && e.code === 'signed-out');
  assert.equal(await c2.publicKey(), before, 'and it holds only the key the group gave up');
  assert.notEqual(await a.host.publicKey(), before);
});

test('nothing sent to a partner or a device holds the key that signs changes', async (t) => {
  const net = network();
  const a = await computer(t);
  const p = await computer(t);
  const q = await computer(t);
  await partners(t, a, p, net);
  await partners(t, a, q, net);
  await a.host.removeDevice(await partnerId(a.host, `Partner ${q.url}`));
  const secretHalf = (stateOf(a.kv).rot as { d: string }).d;
  assert.ok(secretHalf.length > 20);
  const transport = newTransport({ fetch: net.fetch, direct: false });
  const sent: unknown[] = [];
  // What a partner is sent when it pairs, mirrors while behind the current key, and renews; and what a device is.
  const asPartner = await credentialFromInvite(await a.host.invite({ urls: [a.url], partner: true }));
  sent.push(await transport.call(asPartner.credential, { op: 'pair', secret: asPartner.secret, deviceName: 'Third', room: 'another-room', urls: [] }));
  const paired = transport.current(asPartner.credential);
  const behind = await transport.call(paired, { op: 'partner', state: {}, key: 'a key it gave up' });
  assert.equal(typeof (behind.identity as { pkcs8?: unknown }).pkcs8, 'string', 'it is handed the current key');
  sent.push(behind, await transport.call(paired, { op: 'ticket' }));
  const asDevice = await credentialFromInvite(await a.host.invite({ urls: [a.url] }));
  const devicePair = await transport.call(asDevice.credential, { op: 'pair', secret: asDevice.secret });
  assert.equal(devicePair.identity, undefined, 'a device is never handed the home computer\'s key');
  sent.push(devicePair, await transport.call(transport.current(asDevice.credential), { op: 'ticket' }));
  await assert.rejects(transport.call(transport.current(asDevice.credential), { op: 'partner', state: {} }), /only a partner/);
  for (const reply of sent) {
    assert.ok(!JSON.stringify(reply).includes(secretHalf));
    assert.equal(typeof (reply as { rot?: unknown }).rot, 'string', 'the public half is what travels');
  }
  assert.ok(!JSON.stringify([...p.kv.map]).includes(secretHalf), 'and nothing a partner stored holds it');
});

test('the announcement on the home network follows the key', async (t) => {
  const net = network();
  const a = await computer(t);
  const p = await computer(t);
  await partners(t, a, p, net);
  const live = new Set<LanRecord>();
  const transport: LanTransport = {
    publish(record) {
      let current = record;
      live.add(current);
      return {
        update(next) {
          live.delete(current);
          current = next;
          live.add(current);
        },
        stop: () => void live.delete(current),
      };
    },
    browse: () => ({ stop: () => undefined }),
  };
  const advertisement = await advertiseHome(a.host, { port: 47100, transport });
  t.after(() => advertisement.stop());
  advertisement.setPairing('Den PC');
  const before = homeTag(await a.host.publicKey());
  assert.deepEqual([...live].map((r) => r.txt.id), [before]);
  await a.host.removeDevice(await partnerId(a.host));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const after = homeTag(await a.host.publicKey());
  assert.notEqual(after, before);
  assert.deepEqual([...live].map((r) => [r.txt.id, r.txt.name]), [[after, 'Den PC']], 'one announcement, under the new key, still in pairing mode');
});
