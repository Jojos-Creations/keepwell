/** Several holders of one account on one network: each pair kept the same by one of the two, with no computer in the middle. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HOME_LOCAL_URL, SyncError, createHomeHost, createSync, home, localHome } from '../src/index.js';
import type { HomeFiles, HomeHost, HomeMesh, HomeMeshPeer, SyncKv } from '../src/index.js';
import { contentRev } from '../src/homeHost.js';
import { answerHome } from '../src/homeListener.js';
import { drives } from '../src/homeMesh.js';
import { copyBothWays } from '../src/homeMirror.js';

type After = { after: (fn: () => Promise<void> | void) => void };
const text = (s: string) => new TextEncoder().encode(s);
const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

/** Files in memory, with the revisions a folder gives, counting whole reads. */
function memoryFiles() {
  const held = new Map<string, { bytes: Uint8Array; rev: string; modifiedAt: number }>();
  const counts = { reads: 0 };
  const files: HomeFiles = {
    list: async () => [...held].map(([name, f]) => ({ name, rev: f.rev, modifiedAt: f.modifiedAt })),
    async read(name) {
      counts.reads++;
      const f = held.get(name);
      return f ? { name, ...f } : null;
    },
    readRange: async (name, start, end) => held.get(name)?.bytes.slice(start, end) ?? null,
    async write(name, bytes, ifRev, modifiedAt) {
      if ((held.get(name)?.rev ?? null) !== ifRev) throw new SyncError('conflict', `${name} changed`);
      const rev = await contentRev(bytes, modifiedAt);
      held.set(name, { bytes, rev, modifiedAt });
      return rev;
    },
    remove: async (name) => void held.delete(name),
  };
  return { files, held, counts };
}

/** One network: holders at addresses, a fetch that reaches those switched on, and what a finder would show of them. */
function network() {
  const at = new Map<string, HomeHost>();
  const off = new Set<string>();
  const watchers = new Set<() => void>();
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const host = at.get(url.origin);
    if (!host || off.has(url.origin)) throw new TypeError('fetch failed');
    const answer = await answerHome(host, init?.method ?? 'GET', url.pathname, new Uint8Array(init?.body as Uint8Array));
    return new Response(answer.body ? (answer.body as Uint8Array<ArrayBuffer>) : null, { status: answer.status, headers: answer.headers });
  }) as typeof fetch;
  const finder = {
    urlsFor: () => [...at.keys()].filter((u) => !off.has(u)),
    onChange(listener: () => void) {
      watchers.add(listener);
      return () => void watchers.delete(listener);
    },
  };
  return { at, off, fetch: fetchFn, finder, changed: () => [...watchers].forEach((w) => w()) };
}
type Net = ReturnType<typeof network>;

let nextAddress = 10;
function holder(net: Net, kv = memoryKv(), store = memoryFiles(), url = `http://192.168.1.${nextAddress++}:47100`) {
  const host = createHomeHost({ files: store.files, kv });
  net.at.set(url, host);
  host.setAddresses([url]);
  return { host, url, kv, ...store };
}
type Holder = ReturnType<typeof holder>;
const join = async (net: Net, a: Holder, b: Holder) => b.host.joinPartner(await a.host.invite({ urls: [a.url], partner: true }), { fetch: net.fetch, direct: false, name: 'Phone' });
const meshOn = async (t: After, net: Net, h: Holder, finder: Net['finder'] | null = net.finder): Promise<HomeMesh> => {
  // No idle rounds: a round runs when a test asks, or when a file changes.
  const mesh = await h.host.mesh({ fetch: net.fetch, ...(finder ? { finder } : {}), watchMs: 200, idleMs: 3_600_000 });
  t.after(() => mesh.stop());
  return mesh;
};
const stateOf = (peers: readonly HomeMeshPeer[], h: { room: string }) => peers.find((p) => p.room === h.room)?.state;
const namesOn = (h: Holder) => [...h.held.keys()].sort();
const put = async (h: Holder, name: string, body: string, modifiedAt: number) => h.files.write(name, text(body), h.held.get(name)?.rev ?? null, modifiedAt);
const bodyOn = (h: Holder, name: string) => (h.held.has(name) ? new TextDecoder().decode(h.held.get(name)!.bytes) : null);
/** Rounds on every mesh, in order, until two in a row change nothing. */
const settle = async (...meshes: HomeMesh[]) => {
  for (let i = 0; i < 4; i++) for (const m of meshes) await m.sync();
};

/** Three holders, b and c having joined a, each with its room. */
async function three(t: After) {
  const net = network();
  const [a, b, c] = [holder(net), holder(net), holder(net)];
  await join(net, a, b);
  await join(net, a, c);
  const rooms = { a: await a.host.room(), b: await b.host.room(), c: await c.host.room() };
  const meshes = { a: await meshOn(t, net, a), b: await meshOn(t, net, b), c: await meshOn(t, net, c) };
  return { net, a, b, c, rooms, meshes };
}

test('of any two holders exactly one copies: the one that joined the other, else the one whose room sorts first', () => {
  const holders = [
    { room: 'm', joined: '' },
    { room: 'b', joined: 'm' },
    { room: 'z', joined: 'm' },
    { room: 'a', joined: 'z' },
  ];
  for (const x of holders) {
    for (const y of holders) {
      if (x === y) continue;
      assert.notEqual(drives(x, y), drives(y, x), `${x.room} and ${y.room}`);
    }
  }
  assert.equal(drives(holders[1]!, holders[0]!), true, 'the joiner, though its room sorts first or not');
  assert.equal(drives(holders[2]!, holders[0]!), true);
  assert.equal(drives(holders[1]!, holders[2]!), true, 'neither joined the other: the room that sorts first');
  assert.equal(drives(holders[0]!, holders[3]!), false);
  // Two that each say they joined the other still give one.
  assert.notEqual(drives({ room: 'p', joined: 'q' }, { room: 'q', joined: 'p' }), drives({ room: 'q', joined: 'p' }, { room: 'p', joined: 'q' }));
});

test('three holders on one network end with the same files, whichever of them a file was written, changed or removed on', async (t) => {
  const { a, b, c, meshes } = await three(t);
  const all = [meshes.a, meshes.b, meshes.c];
  await settle(...all);
  await put(a, 'from-a', 'one', 1);
  await put(b, 'from-b', 'two', 2);
  await put(c, 'from-c', 'three', 3);
  await settle(...all);
  for (const h of [a, b, c]) assert.deepEqual(namesOn(h), ['from-a', 'from-b', 'from-c']);

  await put(c, 'from-a', 'one, changed on c', 4);
  await b.files.remove('from-b');
  await settle(...all);
  for (const h of [a, b, c]) {
    assert.deepEqual(namesOn(h), ['from-a', 'from-c']);
    assert.equal(bodyOn(h, 'from-a'), 'one, changed on c');
  }

  // Changed on two of them apart: the later edit is the one all three keep.
  await put(a, 'from-c', 'earlier', 10);
  await put(b, 'from-c', 'later', 11);
  await settle(...all);
  for (const h of [a, b, c]) assert.equal(bodyOn(h, 'from-c'), 'later');
});

test('each pair is copied by one of the two, and the other only waits', async (t) => {
  const { rooms, meshes } = await three(t);
  await settle(meshes.a, meshes.b, meshes.c);
  const seen = { a: await meshes.a.sync(), b: await meshes.b.sync(), c: await meshes.c.sync() };
  // b and c joined a, so they copy with it.
  assert.equal(stateOf(seen.a, { room: rooms.b }), 'waiting');
  assert.equal(stateOf(seen.a, { room: rooms.c }), 'waiting');
  assert.equal(stateOf(seen.b, { room: rooms.a }), 'synced');
  assert.equal(stateOf(seen.c, { room: rooms.a }), 'synced');
  // Neither of b and c joined the other: the room that sorts first copies.
  const [first, second] = rooms.b < rooms.c ? (['b', 'c'] as const) : (['c', 'b'] as const);
  assert.equal(stateOf(seen[first], { room: rooms[second] }), 'synced');
  assert.equal(stateOf(seen[second], { room: rooms[first] }), 'waiting');
  for (const peers of Object.values(seen)) assert.equal(peers.length, 2, 'a holder is not its own peer');
});

test('two holders that joined a third copy with each other while it is off, though one joined before the other existed', async (t) => {
  const net = network();
  const [a, b, c] = [holder(net), holder(net), holder(net)];
  await join(net, a, b);
  await join(net, a, c);
  const rooms = { a: await a.host.room(), b: await b.host.room(), c: await c.host.room() };
  // a has gone before either starts: b has never been told of c, and hears of it from c, which holds the group's key.
  net.off.add(a.url);
  // Nothing but the network: a holder that does not answer there is not looked for on the relay.
  const real = globalThis.WebSocket;
  let sockets = 0;
  globalThis.WebSocket = class {
    constructor() {
      sockets++;
      throw new Error('no relay in this test');
    }
  } as unknown as typeof WebSocket;
  t.after(() => {
    globalThis.WebSocket = real;
  });
  const mb = await meshOn(t, net, b);
  const mc = await meshOn(t, net, c);
  await put(b, 'note', 'written while a was off', 1);
  await put(c, 'reply', 'also while a was off', 2);
  await settle(mb, mc);
  assert.deepEqual(namesOn(b), ['note', 'reply']);
  assert.deepEqual(namesOn(c), ['note', 'reply']);
  assert.deepEqual(namesOn(a), []);
  assert.equal(stateOf(await mb.sync(), { room: rooms.a }), 'unreachable');
  const pair = [stateOf(await mb.sync(), { room: rooms.c }), stateOf(await mc.sync(), { room: rooms.b })].sort();
  assert.deepEqual(pair, ['synced', 'waiting']);
  assert.equal(sockets, 0);
});

test('a holder that moved to a new address is found there, and a holder never copies with itself', async (t) => {
  const { net, a, b, rooms, meshes } = await three(t);
  await settle(meshes.a, meshes.b, meshes.c);
  // b's own address is among those the finder shows it.
  assert.equal(net.finder.urlsFor().includes(b.url), true);
  assert.equal((await meshes.b.sync()).some((p) => p.room === rooms.b), false);
  // Also when it has not been told its own addresses: the answer there names its own room.
  b.host.setAddresses([]);
  assert.deepEqual((await meshes.b.sync()).map((p) => p.room).sort(), [rooms.a, rooms.c].sort());
  b.host.setAddresses([b.url]);

  // a comes back at another address: the one the group last heard no longer answers.
  net.at.delete(a.url);
  const moved = 'http://192.168.1.200:47100';
  net.at.set(moved, a.host);
  a.host.setAddresses([moved]);
  await put(b, 'after-the-move', 'x', 5);
  assert.equal(stateOf(await meshes.b.sync(), { room: rooms.a }), 'synced');
  assert.equal(bodyOn(a, 'after-the-move'), 'x');
});

test('with no finder a holder still reaches the addresses the group last heard', async (t) => {
  const net = network();
  const [a, b] = [holder(net), holder(net)];
  await join(net, a, b);
  await meshOn(t, net, a, null);
  const mb = await meshOn(t, net, b, null);
  await put(a, 'doc', 'x', 1);
  assert.equal(stateOf(await mb.sync(), { room: await a.host.room() }), 'synced');
  assert.equal(bodyOn(b, 'doc'), 'x');
});

test('a holder removed from the group is copied with by no one, and its files stay out', async (t) => {
  const { a, b, c, rooms, meshes } = await three(t);
  await settle(meshes.a, meshes.b, meshes.c);
  // The one removed is the one the other would copy with: of b and c the room that sorts first copies.
  const [kept, gone] = rooms.b < rooms.c ? [{ h: b, m: meshes.b, room: rooms.b }, { h: c, m: meshes.c, room: rooms.c }] : [{ h: c, m: meshes.c, room: rooms.c }, { h: b, m: meshes.b, room: rooms.b }];
  const pub = JSON.parse(JSON.parse(gone.h.kv.map.get('keepwell-home:partner')!).token).pub as string;
  await a.host.removeDevice(Buffer.from(pub, 'base64').toString('hex'));
  await settle(meshes.a, kept.m);
  await put(gone.h, 'from-the-removed', 'x', 9);
  await put(a, 'after-the-removal', 'y', 9);
  const seen = { a: await meshes.a.sync(), kept: await kept.m.sync(), gone: await gone.m.sync() };
  await settle(meshes.a, kept.m, gone.m);
  assert.equal(bodyOn(a, 'from-the-removed'), null);
  assert.equal(bodyOn(kept.h, 'from-the-removed'), null);
  assert.equal(bodyOn(gone.h, 'after-the-removal'), null);
  assert.equal(bodyOn(kept.h, 'after-the-removal'), 'y');
  // The group changed its key when it was removed, so nothing it seals to the old one is served, and it opens nothing sealed to the new one.
  assert.notEqual(stateOf(seen.kept, { room: gone.room }), 'synced');
  assert.notEqual(stateOf(seen.a, { room: gone.room }), 'synced');
  for (const room of [rooms.a, kept.room]) assert.notEqual(stateOf(seen.gone, { room }), 'synced');
});

test('the key the group changes to when a holder is removed reaches the others through the mesh alone', async (t) => {
  const { a, b, c, meshes } = await three(t);
  await settle(meshes.a, meshes.b, meshes.c);
  const before = await a.host.publicKey();
  const pub = JSON.parse(JSON.parse(c.kv.map.get('keepwell-home:partner')!).token).pub as string;
  await a.host.removeDevice(Buffer.from(pub, 'base64').toString('hex'));
  const after = await a.host.publicKey();
  assert.notEqual(after, before);
  await settle(meshes.a, meshes.b);
  assert.equal(await b.host.publicKey(), after);
  // Copying carries on under the new key, either way.
  await put(a, 'after-the-change', 'a', 9);
  await put(b, 'from-b', 'b', 9);
  await settle(meshes.a, meshes.b);
  assert.equal(bodyOn(b, 'after-the-change'), 'a');
  assert.equal(bodyOn(a, 'from-b'), 'b');
});

test('a holder that does not mesh is left to its own mirror', async (t) => {
  const net = network();
  const [a, b, c] = [holder(net), holder(net), holder(net)];
  await join(net, a, b);
  await join(net, a, c);
  // c runs the mirror against a, as a computer does; a and b mesh.
  const mirror = await c.host.mirror({ fetch: net.fetch, direct: false, watchMs: 200 });
  t.after(() => mirror.stop());
  const ma = await meshOn(t, net, a);
  const mb = await meshOn(t, net, b);
  await mirror.sync();
  await settle(ma, mb);
  await put(c, 'from-c', 'x', 1);
  await put(b, 'from-b', 'y', 1);
  const seen = await mb.sync();
  assert.equal(stateOf(seen, { room: await c.host.room() }), 'refused');
  assert.equal(bodyOn(b, 'from-c'), null, 'b does not copy with c');
  await mirror.sync();
  await settle(ma, mb);
  // Through a, which both copy with, the two still end the same.
  await mirror.sync();
  assert.deepEqual(namesOn(b), ['from-b', 'from-c']);
  assert.deepEqual(namesOn(c), ['from-b', 'from-c']);
});

test('a file two holders both took from a third is recorded without being read again', async (t) => {
  const { net, a, b, c, meshes } = await three(t);
  await settle(meshes.a, meshes.b, meshes.c);
  await put(a, 'big', 'x'.repeat(1000), 1);
  // b and c each take it from a while the other is out of reach, so neither hands it to the other.
  net.off.add(c.url);
  await meshes.b.sync();
  net.off.delete(c.url);
  net.off.add(b.url);
  await meshes.c.sync();
  net.off.delete(b.url);
  assert.equal(bodyOn(b, 'big'), bodyOn(c, 'big'));
  const before = b.counts.reads + c.counts.reads;
  await meshes.b.sync();
  await meshes.c.sync();
  assert.equal(b.counts.reads + c.counts.reads, before, 'the two read neither copy to find they match');
  // And the record was made: a removal on one now crosses instead of the file coming back.
  await b.files.remove('big');
  await settle(meshes.a, meshes.b, meshes.c);
  for (const h of [a, b, c]) assert.equal(bodyOn(h, 'big'), null);
});

test('the record of the last match outlives a restart, so a removal made while apart is carried and not undone', async (t) => {
  const net = network();
  const [a, b] = [holder(net), holder(net)];
  await join(net, a, b);
  const ma = await meshOn(t, net, a);
  const first = await b.host.mesh({ fetch: net.fetch, finder: net.finder, watchMs: 200, idleMs: 3_600_000 });
  await put(a, 'doc', 'x', 1);
  await first.sync();
  assert.equal(bodyOn(b, 'doc'), 'x');
  first.stop();
  await a.files.remove('doc');

  // The same phone started again: its settings and files are what it kept.
  const again = holder(net, b.kv, { files: b.files, held: b.held, counts: b.counts }, b.url);
  const second = await meshOn(t, net, again);
  await second.sync();
  await ma.sync();
  assert.equal(bodyOn(b, 'doc'), null);
  assert.equal(bodyOn(a, 'doc'), null);
});

test('the holder the others joined keeps one device of its own for the mesh across restarts', async (t) => {
  const net = network();
  const a = holder(net);
  const b = holder(net);
  await join(net, a, b);
  await meshOn(t, net, a);
  const once = (await a.host.devices()).filter((d) => d.partner).map((d) => d.id);
  assert.equal(once.length, 2, 'b, and a itself');
  const again = holder(net, a.kv, { files: a.files, held: a.held, counts: a.counts }, a.url);
  await meshOn(t, net, again);
  assert.deepEqual((await again.host.devices()).filter((d) => d.partner).map((d) => d.id), once);
});

test('a round starts when a holder appears, and when a file changes here or there', async (t) => {
  const net = network();
  const [a, b] = [holder(net), holder(net)];
  await join(net, a, b);
  const rounds: HomeMeshPeer[][] = [];
  const next = (after: number) =>
    new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const poll = setInterval(() => {
        if (rounds.length <= after && Date.now() - started <= 8000) return;
        clearInterval(poll);
        if (rounds.length > after) resolve();
        else reject(new Error('no round ran'));
      }, 10);
    });
  await meshOn(t, net, a);
  const mb = await b.host.mesh({ fetch: net.fetch, finder: net.finder, watchMs: 300, idleMs: 3_600_000, onPeers: (p) => void rounds.push([...p]) });
  t.after(() => mb.stop());
  await next(0);

  let n = rounds.length;
  net.changed();
  await next(n);

  // A change on a, which b copies with, ends b's watch on it.
  n = rounds.length;
  const device = createSync({ provider: home({ fetch: localHome(a.host, net.fetch), direct: false }), kv: memoryKv(), redirectUri: 'https://app.example/cb' });
  await device.signInWithCode(await a.host.invite({ urls: [HOME_LOCAL_URL] }));
  await device.push({ name: 'doc', text: 'hello' });
  await next(n);
  while (namesOn(b).length === 0) await next(rounds.length);
  assert.equal(namesOn(b).length, namesOn(a).length);
});

test('each phone holds the files and its own app reads them with no network: an edit on one phone reaches the app on the other', async (t) => {
  const net = network();
  const [a, b] = [holder(net), holder(net)];
  await join(net, a, b);
  const ma = await meshOn(t, net, a);
  const mb = await meshOn(t, net, b);
  // The apps reach nothing but their own phone's holder.
  const nothing = (async () => {
    throw new TypeError('fetch failed');
  }) as typeof fetch;
  const noRelay = (): WebSocket => {
    throw new SyncError('http', 'no relay');
  };
  const appOn = async (h: Holder) => {
    const sync = createSync({ provider: home({ fetch: localHome(h.host, nothing), webSocket: noRelay, direct: false }), kv: memoryKv(), redirectUri: 'https://app.example/cb' });
    await sync.signInWithCode(await h.host.invite({ urls: [HOME_LOCAL_URL] }));
    return sync;
  };
  const onA = await appOn(a);
  const onB = await appOn(b);
  await onA.push({ name: 'list', text: 'milk' });
  await settle(ma, mb);
  const pulled = await onB.pull();
  assert.deepEqual(pulled.map((d) => [d.name, d.text]), [['list', 'milk']]);
  await onB.push({ name: 'list', text: 'milk, eggs' });
  await settle(ma, mb);
  assert.deepEqual((await onA.pull()).map((d) => [d.name, d.text]), [['list', 'milk, eggs']]);
  // The address inside the phone is told to no other holder.
  assert.equal(JSON.stringify([...a.kv.map.values(), ...b.kv.map.values()]).includes('"urls":["http://localhost"]'), false);
});

test('a pass ends when another holder answers at the address than the one it was begun with', async () => {
  const here = memoryFiles();
  await here.files.write('doc', text('x'), null, 1);
  const asked: string[] = [];
  const pass = (room: string | undefined) =>
    copyBothWays({
      files: here.files,
      call: async (op) => {
        asked.push(String(op.op));
        return { files: [], version: 'v', room: 'someone-else' };
      },
      base: {},
      keep: async () => {},
      writeLocal: here.files.write,
      removeLocal: here.files.remove,
      stopped: () => false,
      ...(room === undefined ? {} : { room }),
    });
  await assert.rejects(pass('the-one-met'), (e: unknown) => e instanceof SyncError && e.code === 'http');
  assert.deepEqual(asked, ['list'], 'nothing was written to it');
  // Positive control: the same answer under its own name is copied to.
  await pass('someone-else');
  assert.deepEqual(asked, ['list', 'list', 'write']);
});

/** The partner credential a holder keeps, which it could rewrite at will. */
const credentialOf = (h: Holder) => JSON.parse(JSON.parse(h.kv.map.get('keepwell-home:partner')!).token) as { pkcs8: string; pub: string };
const rewriteCredential = (h: Holder, change: (c: Record<string, unknown>) => void) => {
  const outer = JSON.parse(h.kv.map.get('keepwell-home:partner')!) as { token: string };
  const inner = JSON.parse(outer.token) as Record<string, unknown>;
  change(inner);
  outer.token = JSON.stringify(inner);
  h.kv.map.set('keepwell-home:partner', JSON.stringify(outer));
};
const idOf = (pub: string) => Buffer.from(pub, 'base64').toString('hex');

test('a removed holder that says it is another holder\'s device, or a new one, is copied with by no one', async (t) => {
  for (const claim of ['another holder', 'a made-up device'] as const) {
    const { net, a, b, c, rooms, meshes } = await three(t);
    await settle(meshes.a, meshes.b, meshes.c);
    await a.host.removeDevice(idOf(credentialOf(c).pub));
    await settle(meshes.a, meshes.b);
    // c keeps the group's key and its own private key, and names b's device, or a key of its own making, as its own.
    meshes.c.stop();
    if (claim === 'another holder') rewriteCredential(c, (x) => void (x.pub = credentialOf(b).pub));
    else {
      const made = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
      const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', made.privateKey)).toString('base64');
      const pub = Buffer.from(await crypto.subtle.exportKey('raw', made.publicKey)).toString('base64');
      rewriteCredential(c, (x) => Object.assign(x, { pkcs8, pub }));
    }
    // And a room that sorts after every other, so that each holder that did not join it is the one that copies with it.
    const saved = JSON.parse(c.kv.map.get('keepwell-home:state')!) as { room: string };
    saved.room = 'z'.repeat(64);
    c.kv.map.set('keepwell-home:state', JSON.stringify(saved));
    const again = holder(net, c.kv, { files: c.files, held: c.held, counts: c.counts }, c.url);
    const mc = await meshOn(t, net, again);
    await put(c, 'from-the-removed', 'planted', 9e12);
    await put(a, 'after-the-removal', 'y', 9);
    await put(b, 'also-after', 'z', 9);
    const seen = { a: await meshes.a.sync(), b: await meshes.b.sync(), c: await mc.sync() };
    await settle(meshes.a, meshes.b, mc);
    for (const h of [a, b]) assert.equal(bodyOn(h, 'from-the-removed'), null, claim);
    for (const name of ['after-the-removal', 'also-after']) assert.equal(bodyOn(c, name), null, claim);
    assert.equal(bodyOn(b, 'after-the-removal'), 'y', 'the two left still copy with each other');
    for (const peers of [seen.a, seen.b]) {
      assert.equal(peers.some((x) => x.room === 'z'.repeat(64) && x.state === 'synced'), false, claim);
      assert.notEqual(stateOf(peers, { room: rooms.c }), 'synced', claim);
    }
  }
});

test('an address that passes to another holder in the middle of a pass changes nothing there, and loses nothing here', async (t) => {
  // Whichever request of b's pass to a it happens at. The first two carry the partner call, and a holder met there is
  // met as itself, so the pass is begun with it.
  for (let at = 3; at <= 8; at++) {
    const { net, a, b, c, meshes } = await three(t);
    await settle(meshes.a, meshes.b, meshes.c);
    meshes.a.stop();
    meshes.c.stop();
    // c is reachable only where a was, so anything it takes came from b's pass to a.
    net.at.delete(c.url);
    await put(b, 'new-on-b', 'nb', 7);
    const real = net.at.get.bind(net.at);
    let asked = 0;
    net.at.get = ((k: string) => {
      if (k === a.url && ++asked === at) net.at.set(a.url, c.host);
      return real(k);
    }) as typeof net.at.get;
    await meshes.b.sync();
    net.at.get = real;
    net.at.set(a.url, a.host);
    assert.equal(bodyOn(c, 'new-on-b'), null, `c took nothing meant for a (request ${at})`);
    // b and a alone: b keeps its new file, and a takes it.
    await meshes.b.sync();
    assert.equal(bodyOn(b, 'new-on-b'), 'nb', `request ${at}`);
    assert.equal(bodyOn(a, 'new-on-b'), 'nb', `request ${at}`);
  }
});

test('an address that answered as this holder once is tried again in a later round, so a holder that takes it is reached', async (t) => {
  const net = network();
  const a = holder(net);
  const b = holder(net);
  await join(net, a, b);
  const alias = 'http://192.168.1.250:47100';
  // b answers here too without listing it as its own, as at a second interface.
  net.at.set(alias, b.host);
  const ma = await meshOn(t, net, a, null);
  const mb = await meshOn(t, net, b);
  await settle(ma, mb);
  net.at.delete(a.url);
  net.at.set(alias, a.host);
  a.host.setAddresses([alias]);
  await put(a, 'after-the-move', 'x', 5);
  await mb.sync();
  await mb.sync();
  assert.equal(bodyOn(b, 'after-the-move'), 'x');
});

test('a change made on this holder starts a round', async (t) => {
  const net = network();
  const [a, b] = [holder(net), holder(net)];
  await join(net, a, b);
  await meshOn(t, net, a);
  let rounds = 0;
  const mb = await b.host.mesh({ fetch: net.fetch, finder: { urlsFor: () => [a.url], onChange: () => () => {} }, watchMs: 25_000, idleMs: 3_600_000, onPeers: () => void rounds++ });
  t.after(() => mb.stop());
  const app = createSync({ provider: home({ fetch: localHome(b.host, net.fetch), direct: false }), kv: memoryKv(), redirectUri: 'https://app.example/cb' });
  await app.signInWithCode(await b.host.invite({ urls: [HOME_LOCAL_URL] }));
  const until = async (done: () => boolean) => {
    for (const started = Date.now(); !done(); ) {
      if (Date.now() - started > 8000) throw new Error('no round ran');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  await until(() => rounds > 0);
  await app.push({ name: 'doc', text: 'hello' });
  await until(() => namesOn(a).length > 0);
  assert.deepEqual(namesOn(a), namesOn(b));
});

test('only requests for http://localhost itself are answered in this process', async (t) => {
  const net = network();
  const a = holder(net);
  const elsewhere: string[] = [];
  const local = localHome(a.host, (async (input: string | URL | Request) => {
    elsewhere.push(String(input));
    return new Response(null, { status: 418 });
  }) as typeof fetch);
  for (const url of ['http://localhostx/keepwell-home', 'http://localhost:8080/keepwell-home', 'https://localhost/keepwell-home', 'http://localhost.example/keepwell-home']) {
    assert.equal((await local(url, { method: 'POST', body: new Uint8Array(1) })).status, 418, url);
  }
  assert.equal(elsewhere.length, 4);
  const preflight = await local(`${HOME_LOCAL_URL}/keepwell-home`, { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.equal((await preflight.arrayBuffer()).byteLength, 0);
  assert.equal((await local(`${HOME_LOCAL_URL}/elsewhere`, { method: 'POST', body: new Uint8Array(1) })).status, 404);
  t.after(() => undefined);
});
