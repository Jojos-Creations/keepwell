/** The device roster: signed entries, a reader that tells them from planted ones, and removal. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { SyncKv, SyncProvider } from '../src/index.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
type Memory = ReturnType<typeof memorySyncProvider>;
const json = (p: Memory, name: string) => JSON.parse(Buffer.from(p.files.get(name)?.bytes ?? new Uint8Array()).toString());
const put = (p: Memory, name: string, value: unknown) => p.write('t', name, new TextEncoder().encode(JSON.stringify(value)), p.files.get(name)?.rev ?? null, 1);
const entries = (p: Memory) => [...p.files.keys()].filter((n) => n.startsWith('devices/')).sort();

async function device(provider: SyncProvider, clock: { t: number }) {
  const sync = createSync({ provider, kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

async function three() {
  const provider = memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const a = await device(provider, clock);
  const recovery = await a.setUpAccountKey('Mac');
  clock.t += 1000;
  const b = await device(provider, clock);
  const { code } = await b.requestPairing('iPad');
  await a.approvePairing(code);
  await b.checkPairing();
  clock.t += 1000;
  const c = await device(provider, clock);
  await c.recoverAccountKey(recovery, 'Phone');
  return { provider, clock, a, b, c };
}

test('every device that sets up, pairs or recovers is on the roster, signed, oldest first', async () => {
  const { a, b } = await three();
  const roster = await b.devices();
  assert.deepEqual(roster.map((d) => [d.name, d.signed, d.thisDevice]), [['Mac', true, false], ['iPad', true, true], ['Phone', true, false]]);
  assert.deepEqual((await a.devices()).map((d) => d.thisDevice), [true, false, false]);
  assert.equal(roster[0]?.pairedAt, 1_767_225_600_000);
  assert.match(roster[0]?.deviceId ?? '', /^[a-z0-9_-]{16}$/);
});

test('an entry planted, edited or copied under another path by whoever holds the folder reads as unsigned or not at all', async () => {
  const { provider, a } = await three();
  const [first, second] = entries(provider) as [string, string];
  const real = json(provider, first);
  await put(provider, 'devices/planted0000000.json', { format: 1, deviceId: 'planted0000000', name: 'Attacker', pairedAt: 5 });
  await put(provider, 'devices/forged00000000.json', { format: 1, deviceId: 'forged00000000', name: 'Forged', pairedAt: 6, mac: real.mac });
  await put(provider, second, { ...json(provider, second), name: 'Renamed' });
  await put(provider, 'devices/copied00000000.json', real);
  await put(provider, 'devices/broken00000000.json', 'not an entry');
  await put(provider, 'devices/nullnull00000000.json', null);
  await put(provider, 'devices/array00000000000.json', [1]);
  const roster = await a.devices();
  const byName = new Map(roster.map((d) => [d.name, d.signed]));
  assert.equal(byName.get('Attacker'), false);
  assert.equal(byName.get('Forged'), false);
  assert.equal(byName.get('Renamed'), false);
  assert.equal(roster.filter((d) => d.deviceId === real.deviceId).length, 1, 'the copy under another path is dropped');
  assert.equal(roster.length, 5, 'three real devices and two planted ones; the broken, null and array entries are dropped');
});

test('a paired device removes an entry, which revokes nothing', async () => {
  const { provider, clock, a, b } = await three();
  const ipad = (await a.devices()).find((d) => d.name === 'iPad');
  await a.removeDevice(ipad?.deviceId ?? '');
  assert.deepEqual((await a.devices()).map((d) => d.name), ['Mac', 'Phone']);
  assert.equal(await b.keyStatus(), 'paired', 'the removed device still holds the key');
  await a.removeDevice(ipad?.deviceId ?? '');
  await assert.rejects(a.removeDevice('../keys/account'), isCode('invalid-name'));
  assert.ok(provider.files.has('keys/account.json'));
  const d = await device(provider, clock);
  await assert.rejects(d.devices(), isCode('not-paired'));
  await assert.rejects(d.removeDevice(ipad?.deviceId ?? ''), isCode('not-paired'));
});

test('a device that recovered remembers the key it holds, so a missing account file reads as changed', async () => {
  const { provider, c } = await three();
  await provider.remove('t', 'keys/account.json');
  assert.equal(await c.keyStatus(), 'changed');
});
