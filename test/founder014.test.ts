/** A membership founded by keepwell 0.14.0, read by this build when every device of the account is gone. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as old from 'keepwell-0.14.0';
import * as main from '../src/index.js';
import { SyncError, type Sync, type SyncKv, type SyncProvider } from '../src/index.js';

type Keepwell = typeof main;
const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 't', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const START = 1_767_225_600_000;

async function device(kw: Keepwell, provider: SyncProvider, clock: { t: number }): Promise<Sync> {
  const sync = kw.createSync({ provider, kv: memoryKv(), keyStore: kw.memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const state = new URL(await sync.signInUrl()).searchParams.get('state');
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${state}`);
  return sync;
}
const codeOf = (e: unknown) => (e instanceof SyncError ? e.code : String(e));

/** 0.14.0 sets up and founds, then every device is lost and a new one on this build recovers with the recovery code. */
async function lostEveryDevice() {
  const clock = { t: START };
  const drive = main.memorySyncProvider();
  const first = await device(old as unknown as Keepwell, drive, clock);
  const recoveryCode = await first.setUpAccountKey('First');
  const { founderCode } = await first.foundMembership();
  clock.t += 60_000;
  const second = await device(main, drive, clock);
  await second.recoverAccountKey(recoveryCode, 'Second');
  return { second, founderCode, drive, clock };
}

test('the founder code of an account founded on 0.14.0 makes a founder of the device that recovered it', async () => {
  const { second, founderCode } = await lostEveryDevice();
  assert.equal((await second.members()).founded, false, 'the recovered device has no anchor yet');
  await second.becomeFounder(founderCode);
  const seen = await second.members();
  assert.equal(seen.founded, true);
  assert.equal(seen.role, 'founder');
  assert.equal(seen.members.filter((m) => m.role === 'founder' && m.thisDevice).length, 1);
  await second.renewMembers();
  assert.equal((await second.members()).role, 'founder', 'the new founder keeps its record');
});

test('a wrong founder code makes no founder on a recovered 0.14.0 account, and founds nothing', async () => {
  const { second, founderCode } = await lostEveryDevice();
  const wrong = founderCode.slice(0, -1) + (founderCode.endsWith('a') ? 'b' : 'a');
  await assert.rejects(second.becomeFounder(wrong), (e: unknown) => ['wrong-code', 'invalid-name', 'not-member'].includes(codeOf(e)));
  assert.equal((await second.members()).founded, false);
  assert.equal((await second.members()).role, undefined);
});

test('a founder record planted over the real one under a code of its own is not taken for the founder', async () => {
  const { second, founderCode, drive, clock } = await lostEveryDevice();
  const elsewhere = main.memorySyncProvider();
  const planter = await device(main, elsewhere, clock);
  await planter.setUpAccountKey('Planter');
  await planter.foundMembership();
  const theirs = elsewhere.files.get('members/founder.json');
  assert.ok(theirs, 'the planter founded a membership');
  const ours = drive.files.get('members/founder.json');
  await drive.write('t', 'members/founder.json', new Uint8Array(theirs.bytes), ours?.rev ?? null, clock.t);
  // The code the account holds does not open the planted record, so it names no founder of this account.
  await assert.rejects(second.becomeFounder(founderCode), (e: unknown) => ['wrong-code', 'not-member'].includes(codeOf(e)));
  assert.equal((await second.members()).founded, false);
});

test('a founder code that has already moved the founder on 0.14.0 still makes a founder here', async () => {
  const clock = { t: START };
  const drive = main.memorySyncProvider();
  const first = await device(old as unknown as Keepwell, drive, clock);
  const recoveryCode = await first.setUpAccountKey('First');
  const { founderCode } = await first.foundMembership();
  const next = await device(old as unknown as Keepwell, drive, clock);
  const { code } = await next.requestPairing('Next');
  await first.approvePairing(code);
  await next.checkPairing();
  await (await first.devices());
  await next.devices();
  await next.becomeFounder(founderCode);
  clock.t += 60_000;
  const third = await device(main, drive, clock);
  await third.recoverAccountKey(recoveryCode, 'Third');
  assert.equal((await third.members()).founded, false);
  await third.becomeFounder(founderCode);
  assert.equal((await third.members()).role, 'founder');
});
