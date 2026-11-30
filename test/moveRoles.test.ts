/** A move keeps each device's role in a membership, so the founder can still let a device in and cut one off. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSyncSession, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { SyncKv, SyncProvider, SyncPushDoc, SyncTimers } from '../src/index.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const idleTimers: SyncTimers = { setTimeout: () => 0, clearTimeout: () => undefined, setInterval: () => 0, clearInterval: () => undefined };
const argon2id = async () => new Uint8Array(32).fill(7);
const PIN = { pin: '4829', argon2id, params: { memoryKiB: 19456, iterations: 2, parallelism: 1 } };

function app(providers: Record<string, () => SyncProvider>) {
  const session = createSyncSession({
    kv: memoryKv(),
    providers,
    sync: { redirectUri: 'https://app.example/cb', fetch: tokenFetch, keyStore: memoryKeyStore() },
    host: { localDocs: async () => [{ name: 'notes', text: 'x', updatedAt: 1_000_000 } satisfies SyncPushDoc], apply: async () => undefined },
    timers: idleTimers,
    now: () => 100_000_000,
    startupWaitMs: 0,
  });
  const finish = async (url: string) => session.finishSignIn(`https://app.example/cb?code=c&state=${new URL(url).searchParams.get('state')}`);
  const sync = () => session.sync()!;
  const id = async () => (await sync().devices()).find((e) => e.thisDevice)!.deviceId;
  return { session, finish, sync, id };
}

for (const moved of [true, false])
  test(`${moved ? 'after a move' : 'with no move'}, the founder and an admin keep their roles and the founder can admit, pair and revoke`, async () => {
    const first = memorySyncProvider();
    const second = Object.assign(memorySyncProvider(), { id: 'other' });
    const providers = { first: () => first, second: () => second };
    const mac = app(providers);
    await mac.finish(await mac.session.signInUrl('first'));
    await mac.sync().setUpAccountKey('Mac');
    await mac.sync().setVaultPin(PIN);
    const ipad = app(providers);
    await ipad.finish(await ipad.session.signInUrl('first'));
    const { code } = await ipad.sync().requestPairing('iPad');
    await mac.sync().approvePairing(code);
    await ipad.sync().checkPairing();
    await mac.sync().foundMembership();
    await mac.sync().devices();
    const macId = await mac.id();
    const ipadId = await ipad.id();
    await mac.sync().admitMember(ipadId, 'admin');
    assert.equal((await mac.sync().members()).role, 'founder');
    assert.equal((await ipad.sync().members()).role, 'admin');

    if (moved) {
      await mac.finish(await mac.session.moveUrl('second'));
      await ipad.finish(await ipad.session.signInUrl('second'));
      await mac.sync().unlockVault(PIN.pin, { argon2id });
    }
    assert.equal(await mac.id(), macId, 'the Mac keeps its place on the list');
    assert.equal(await ipad.id(), ipadId, 'the iPad keeps its place on the list');
    assert.equal((await mac.sync().members()).role, 'founder');
    assert.equal((await ipad.sync().members()).role, 'admin');

    const phone = app(providers);
    await phone.finish(await phone.session.signInUrl(moved ? 'second' : 'first'));
    const third = await phone.sync().requestPairing('Phone');
    await mac.sync().approvePairing(third.code);
    assert.equal(await phone.sync().checkPairing().then(() => phone.sync().keyStatus()), 'paired');
    await mac.sync().devices();
    await mac.sync().admitMember(ipadId, 'sub-admin');
    assert.equal((await ipad.sync().members()).members.find((m) => m.deviceId === ipadId)?.role, 'sub-admin');
    const revoked = await mac.sync().revokeDevices([ipadId], { pin: PIN });
    assert.ok(revoked.recoveryCode.length > 0, 'the iPad was cut off and a new recovery code made');
    assert.equal((await mac.sync().members()).role, 'founder');
  });
