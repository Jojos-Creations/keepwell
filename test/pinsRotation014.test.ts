/** A published 0.14.0 device removes a device: it knows no pin files, so they stay under the retired key. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as old from 'keepwell-0.14.0';
import * as main from '../src/index.js';
import { SyncError, type Sync, type SyncKv, type SyncProvider } from '../src/index.js';
import { internalsOf } from '../src/engine.js';
import { keyIdOf } from '../src/account.js';
import { holdToPin, pinnedKey, PINS_PATH } from '../src/sharePins.js';
import { shareKeyOf } from '../src/shares.js';

type Keepwell = typeof main;
const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const key = () => crypto.getRandomValues(new Uint8Array(32));
const START = 1_767_225_600_000;

for (const sealed of [false, true])
  test(`pin files left under the retired key by a 0.14.0 removal are read by every device of this build, and sealed again (sealed=${sealed})`, async () => {
    const provider: SyncProvider = sealed ? Object.assign(main.memorySyncProvider(), { id: 'tiamat', sealed: true as const }) : main.memorySyncProvider();
    const clock = { t: START };
    const make = async (kw: Keepwell): Promise<Sync> => {
      const sync = kw.createSync({ provider, kv: memoryKv(), keyStore: kw.memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
      await sync.finishSignIn(`https://app.example/cb?code=c&state=${new URL(await sync.signInUrl()).searchParams.get('state')}`);
      return sync;
    };
    const a = await make(main);
    await a.setUpAccountKey('Mac');
    const pair = async (kw: Keepwell, name: string) => {
      clock.t += 1000;
      const d = await make(kw);
      const { code } = await d.requestPairing(name);
      await a.approvePairing(code);
      await d.checkPairing();
      return d;
    };
    const oldDev = await pair(old as unknown as Keepwell, 'Old phone');
    const c = await pair(main, 'Tablet');
    const gone = await pair(main, 'Lost');
    for (const d of [a, oldDev, c, gone]) await d.devices();
    const real = (await shareKeyOf(key())).publicKey;
    await holdToPin(a, 'bob@example.com', { account: 'bob', publicKey: real });
    assert.equal((await pinnedKey(a, 'bob@example.com'))?.key.account, 'bob');

    // c never read the pin file. The 0.14.0 device removes a device, which rotates the key and leaves the file alone.
    await oldDev.revokeDevices([(await gone.deviceId()).toLowerCase()]);
    await a.devices();
    await c.devices();
    const { root, withToken } = internalsOf(a);
    const sealedUnder = async () => {
      const file = await withToken((token) => root.read(token, PINS_PATH));
      return file ? (JSON.parse(new TextDecoder().decode(file.bytes)) as { account: string }).account : undefined;
    };
    assert.equal(await sealedUnder(), await keyIdOf(await a.accountKey()), 'the device that had read the file sealed it again under the new key');

    const read = (d: Sync) => pinnedKey(d, 'bob@example.com').then((p) => p?.key.account, (e: unknown) => (e instanceof SyncError ? e.code : String(e)));
    assert.equal(await read(a), 'bob');
    assert.equal(await read(c), 'bob', 'a device that never read the file reads it');
    const fresh = await pair(main, 'Fresh');
    assert.equal(await read(fresh), 'bob', 'a device paired after the removal reads it');
    await holdToPin(c, 'carol@example.com', { account: 'carol', publicKey: real });
    assert.equal((await pinnedKey(fresh, 'carol@example.com'))?.key.account, 'carol');
  });

test('a pin file that is not the one a device last read is not sealed again, whoever wrote it under the retired key', async () => {
  const provider = main.memorySyncProvider();
  const clock = { t: START };
  const make = async (kw: Keepwell): Promise<Sync> => {
    const sync = kw.createSync({ provider, kv: memoryKv(), keyStore: kw.memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
    await sync.finishSignIn(`https://app.example/cb?code=c&state=${new URL(await sync.signInUrl()).searchParams.get('state')}`);
    return sync;
  };
  const a = await make(main);
  await a.setUpAccountKey('Mac');
  const pair = async (kw: Keepwell, name: string) => {
    clock.t += 1000;
    const d = await make(kw);
    const { code } = await d.requestPairing(name);
    await a.approvePairing(code);
    await d.checkPairing();
    return d;
  };
  const oldDev = await pair(old as unknown as Keepwell, 'Old phone');
  const c = await pair(main, 'Tablet');
  const gone = await pair(main, 'Lost');
  for (const d of [a, oldDev, c, gone]) await d.devices();
  const real = (await shareKeyOf(key())).publicKey;
  await holdToPin(a, 'bob@example.com', { account: 'bob', publicKey: real });
  // The device about to be removed writes the file once more under the key it still holds, so a's copy is behind it.
  await holdToPin(gone, 'carol@example.com', { account: 'evil', publicKey: (await shareKeyOf(key())).publicKey });
  await oldDev.revokeDevices([(await gone.deviceId()).toLowerCase()]);
  await a.devices();
  await c.devices();
  const { root, withToken } = internalsOf(a);
  const file = await withToken((token) => root.read(token, PINS_PATH));
  assert.notEqual((JSON.parse(new TextDecoder().decode(file?.bytes)) as { account: string }).account, await keyIdOf(await a.accountKey()), 'still under the retired key');
  const code = (d: Sync) => pinnedKey(d, 'carol@example.com').then((p) => `pinned ${p?.key.account}`, (e: unknown) => (e instanceof SyncError ? e.code : String(e)));
  assert.equal(await code(a), 'unreadable');
  assert.equal(await code(c), 'unreadable');
});
