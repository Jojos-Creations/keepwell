/** keepwell handoff: each device's latest state, items sent to one device, expiry, and the account key over all of it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, handoff, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { SyncKv, SyncProvider } from '../src/index.js';

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const DAY = 86_400_000;

async function device(provider: SyncProvider, clock: { t: number }) {
  const sync = createSync({ provider, kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

async function pairedPair() {
  const provider = memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const a = await device(provider, clock);
  const b = await device(provider, clock);
  await a.setUpAccountKey('Mac');
  const { code } = await b.requestPairing('Phone');
  await a.approvePairing(code);
  assert.equal(await b.checkPairing(), 'paired');
  return { provider, clock, a, b };
}

const bytes = (s: string) => new TextEncoder().encode(s);
const str = (b: Uint8Array) => new TextDecoder().decode(b);
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const handoffFiles = (provider: ReturnType<typeof memorySyncProvider>) => [...provider.files.keys()].filter((n) => n.startsWith('streams/handoff'));

test('a device sees the other devices latest state, never its own, and a new state replaces the old', async () => {
  const { provider, clock, a, b } = await pairedPair();
  const ha = handoff(a, { name: 'tabs', now: () => clock.t });
  const hb = handoff(b, { name: 'tabs', now: () => clock.t });
  await ha.publish(bytes('mac: news'));
  clock.t += 1000;
  await ha.publish(bytes('mac: docs'));
  await hb.publish(bytes('phone: maps'));
  assert.deepEqual(
    (await hb.states()).map((s) => [s.deviceId, str(s.state)]),
    [[(await a.deviceId()).toLowerCase(), 'mac: docs']],
  );
  assert.deepEqual((await ha.states()).map((s) => str(s.state)), ['phone: maps']);
  assert.equal(handoffFiles(provider).length, 2, 'one state file per device');
});

test('everything in the folder is encrypted, and a device without the key reads nothing', async () => {
  const { provider, clock, a } = await pairedPair();
  await handoff(a, { name: 'tabs', now: () => clock.t }).publish(bytes('https://secret.example/page'));
  await handoff(a, { name: 'tabs', now: () => clock.t }).send('somephone', bytes('https://secret.example/sent'));
  const files = handoffFiles(provider);
  assert.equal(files.length, 2);
  for (const name of files) assert.ok(!Buffer.from(provider.files.get(name)?.bytes ?? []).toString('latin1').includes('secret.example'), name);
  const stranger = await device(provider, clock);
  await assert.rejects(handoff(stranger, { name: 'tabs' }).states(), isCode('not-paired'));
});

test('clear removes this device state from the others view', async () => {
  const { clock, a, b } = await pairedPair();
  const ha = handoff(a, { name: 'tabs', now: () => clock.t });
  await ha.publish(bytes('mac'));
  await ha.clear();
  assert.deepEqual(await handoff(b, { name: 'tabs', now: () => clock.t }).states(), []);
});

test('an item sent to one device reaches only that device, oldest first, until it is done', async () => {
  const { clock, a, b } = await pairedPair();
  const ha = handoff(a, { name: 'tabs', now: () => clock.t });
  const hb = handoff(b, { name: 'tabs', now: () => clock.t });
  await ha.send(await b.deviceId(), bytes('first'));
  clock.t += 1000;
  await ha.send(await b.deviceId(), bytes('second'));
  await ha.send('otherdevice', bytes('not for b'));
  const inbox = await hb.inbox();
  assert.deepEqual(inbox.map((i) => str(i.item)), ['first', 'second']);
  assert.equal(inbox[0]?.from, (await a.deviceId()).toLowerCase());
  assert.deepEqual(await ha.inbox(), [], 'the sender has nothing in its own inbox');
  await hb.done(inbox.slice(0, 1));
  assert.deepEqual((await hb.inbox()).map((i) => str(i.item)), ['second']);
  await assert.rejects(ha.send('not/a device', bytes('x')), isCode('invalid-name'));
});

test('old states and items are left out, and prune removes them from the folder', async () => {
  const { provider, clock, a, b } = await pairedPair();
  const ha = handoff(a, { name: 'tabs', now: () => clock.t });
  const hb = handoff(b, { name: 'tabs', now: () => clock.t });
  await ha.publish(bytes('old tabs'));
  await ha.send(await b.deviceId(), bytes('old send'));
  clock.t += 8 * DAY;
  await hb.publish(bytes('new tabs'));
  assert.deepEqual(await hb.states(), []);
  assert.deepEqual(await hb.inbox(), []);
  assert.equal(handoffFiles(provider).length, 3);
  await hb.prune();
  assert.equal(handoffFiles(provider).length, 1, handoffFiles(provider).join(' '));
  assert.deepEqual((await ha.states()).map((s) => str(s.state)), ['new tabs'], 'a fresh state survives the prune');
});

test('a damaged file is reported and left out, and the other states still show', async () => {
  const { provider, clock, a, b } = await pairedPair();
  const c = await device(provider, clock);
  const { code } = await c.requestPairing('Tablet');
  await a.approvePairing(code);
  await c.checkPairing();
  await handoff(a, { name: 'tabs', now: () => clock.t }).publish(bytes('mac'));
  await handoff(c, { name: 'tabs', now: () => clock.t }).publish(bytes('tablet'));
  const cFolder = (await c.deviceId()).toLowerCase();
  const damaged = handoffFiles(provider).find((n) => n.includes(`/${cFolder}/`)) as string;
  const file = provider.files.get(damaged);
  assert.ok(file);
  const broken = new Uint8Array(file.bytes);
  broken.set([(broken.at(-1) ?? 0) ^ 1], broken.length - 1);
  await provider.write('t', damaged, broken, file.rev, file.modifiedAt);
  const errors: unknown[] = [];
  const states = await handoff(b, { name: 'tabs', now: () => clock.t, onError: (e) => errors.push(e) }).states();
  assert.deepEqual(states.map((s) => str(s.state)), ['mac']);
  assert.equal(errors.length, 1);
  assert.ok(isCode('unreadable')(errors[0]));
});

test('a state or item moved into another device folder does not open, so the folder cannot change who sent it', async () => {
  const { provider, clock, a, b } = await pairedPair();
  const c = await device(provider, clock);
  const { code } = await c.requestPairing('Tablet');
  await a.approvePairing(code);
  await c.checkPairing();
  const [aFolder, bId, cFolder] = [(await a.deviceId()).toLowerCase(), (await b.deviceId()).toLowerCase(), (await c.deviceId()).toLowerCase()];
  await handoff(a, { name: 'tabs', now: () => clock.t }).publish(bytes('mac'));
  await handoff(a, { name: 'tabs', now: () => clock.t }).send(bId, bytes('a tab'));
  // The folder holder copies the Mac's files into the tablet's folder and deletes the originals.
  for (const name of handoffFiles(provider).filter((n) => n.includes(`/${aFolder}/`))) {
    const file = provider.files.get(name);
    assert.ok(file);
    await provider.write('t', name.replace(`/${aFolder}/`, `/${cFolder}/`), new Uint8Array(file.bytes), null, file.modifiedAt);
    await provider.remove('t', name);
  }
  const errors: unknown[] = [];
  const hb = handoff(b, { name: 'tabs', now: () => clock.t, onError: (e) => errors.push(e) });
  assert.deepEqual(await hb.states(), []);
  assert.deepEqual(await hb.inbox(), []);
  assert.equal(errors.length, 2);
  assert.ok(errors.every(isCode('unreadable')));
});

test('a writer clock far ahead counts as now plus five minutes, so it cannot stay first', async () => {
  const { clock, a, b } = await pairedPair();
  await handoff(a, { name: 'tabs', now: () => clock.t + 365 * DAY }).publish(bytes('mac'));
  const [state] = await handoff(b, { name: 'tabs', now: () => clock.t }).states();
  assert.equal(state?.at, clock.t + 5 * 60_000);
  await handoff(a, { name: 'tabs', now: () => clock.t + 365 * DAY }).send(await b.deviceId(), bytes('from the future'));
  const [item] = await handoff(b, { name: 'tabs', now: () => clock.t }).inbox();
  assert.equal(item?.at, clock.t + 5 * 60_000);
});

test('a malformed name is refused at once', () => {
  const sync = createSync({ provider: memorySyncProvider(), kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  assert.throws(() => handoff(sync, { name: 'Tabs' }), isCode('invalid-name'));
  assert.throws(() => handoff(sync, { name: '' }), isCode('invalid-name'));
  assert.throws(() => handoff(sync, { name: 'tabs:to:x' }), isCode('invalid-name'));
});
