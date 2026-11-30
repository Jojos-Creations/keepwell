/** Kept keys belong to one account per storage key: another account there starts as a new device, the same one finds them. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SyncError, createSync, createSyncSession, memoryKeyStore, memorySyncProvider, moveAccount } from '../src/index.js';
import type { Sync, SyncKeyStore, SyncKv, SyncProvider, SyncPushDoc, SyncTimers } from '../src/index.js';

const memoryKv = (): SyncKv & { map: Map<string, string>; refuseOnce?: string } => {
  const map = new Map<string, string>();
  const kv: SyncKv & { map: Map<string, string>; refuseOnce?: string } = {
    map,
    get: async (k) => map.get(k),
    set: async (k, v) => {
      if (kv.refuseOnce === k) {
        kv.refuseOnce = undefined;
        throw new Error('the device storage refused one write');
      }
      map.set(k, v);
    },
  };
  return kv;
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
type Memory = ReturnType<typeof memorySyncProvider>;
const clock = { t: 1_767_225_600_000 };
const signIn = async (sync: Sync) => {
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
};
async function device(provider: SyncProvider, keyStore: SyncKeyStore = memoryKeyStore(), kv = memoryKv()) {
  const sync = createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  await signIn(sync);
  return { sync, keyStore, kv };
}
// Two accounts of one provider: the same provider id, so the same storage key on this device.
const drive = (): Memory => Object.assign(memorySyncProvider(), { id: 'drive' });
const keyIdIn = (p: Memory) => (JSON.parse(Buffer.from(p.files.get('keys/account.json')!.bytes).toString()) as { keyId: string }).keyId;
const keysOf = (store: SyncKeyStore) => [...(store as ReturnType<typeof memoryKeyStore>).keys.keys()].sort();
const lower = async (s: Sync) => (await s.deviceId()).toLowerCase();
const pair = async (approver: Sync, joiner: Sync, name: string) => {
  clock.t += 1000;
  const { code } = await joiner.requestPairing(name);
  await approver.approvePairing(code);
  return joiner.checkPairing();
};
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const cutAt = (p: Memory, file: string) => {
  const write = p.write.bind(p);
  p.write = (async (token: string, name: string, ...rest: unknown[]) => {
    if (name.startsWith(file)) throw new SyncError('http', 'cut off', 503);
    return (write as (...x: unknown[]) => Promise<unknown>)(token, name, ...rest);
  }) as typeof p.write;
  return () => void (p.write = write);
};

for (const how of ['recovery code', 'pairing'] as const)
  test(`another account that exists already comes in by ${how} after a keep: the kept account's keys and identity go first`, async () => {
    const one = drive();
    const two = drive();
    const other = await device(two);
    const code2 = await other.sync.setUpAccountKey('Other');
    const { sync: a, keyStore, kv } = await device(one);
    await a.setUpAccountKey('Mac');
    const k1 = keyIdIn(one);
    const id1 = await lower(a);
    await a.signOut({ keepKeys: true });
    const b = await device(two, keyStore, kv);
    assert.equal(await b.sync.keyStatus(), 'unpaired', 'another account reads as it would on a new device');
    assert.ok(keysOf(keyStore).includes(k1), 'signing in alone forgets nothing');
    if (how === 'recovery code') await b.sync.recoverAccountKey(code2, 'Mac again');
    else assert.equal(await pair(other.sync, b.sync, 'Mac again'), 'paired');
    assert.equal(await b.sync.keyStatus(), 'paired');
    assert.equal(keysOf(keyStore).includes(k1), false, "account one's key is gone");
    assert.equal(keysOf(keyStore).some((k) => k.endsWith(id1)), false, "and so are account one's device keys");
    assert.notEqual(await lower(b.sync), id1, 'account two gets a device id of its own');
    assert.equal([...two.files.keys()].some((n) => n.toLowerCase().includes(id1)), false, "account two's storage never sees account one's device id");
    await b.sync.signOut();
    assert.deepEqual(keysOf(keyStore), []);
    const again = await device(one, keyStore, kv);
    assert.equal(await again.sync.keyStatus(), 'unpaired');
  });

test('a session: account two recovers after a keep for account one, and a default signOut leaves nothing', async () => {
  const one = drive();
  const two = drive();
  const other = await device(two);
  const code2 = await other.sync.setUpAccountKey('Other');
  let which = one;
  const keys = memoryKeyStore();
  const a = app({ drive: () => which }, keys);
  await a.finish(await a.session.signInUrl('drive'));
  await a.session.sync()!.setUpAccountKey('Mac');
  await a.session.signOut({ keepKeys: true });
  which = two;
  await a.finish(await a.session.signInUrl('drive'));
  await a.session.sync()!.recoverAccountKey(code2, 'Mac');
  await a.session.signOut();
  assert.deepEqual(keysOf(keys), []);
  await a.session.signOut();
  assert.deepEqual(keysOf(keys), []);
});

test('a new account on the storage key after a keep: unset, setup works and forgets the kept account first', async () => {
  const one = drive();
  const two = drive();
  const { sync: a, keyStore, kv } = await device(one);
  await a.setUpAccountKey('Mac');
  const k1 = keyIdIn(one);
  const id1 = await lower(a);
  await a.signOut({ keepKeys: true });
  const b = await device(two, keyStore, kv);
  assert.equal(await b.sync.keyStatus(), 'unset');
  assert.match(await b.sync.setUpAccountKey('Mac'), /\w/);
  assert.notEqual(keyIdIn(two), k1);
  assert.equal(keysOf(keyStore).includes(k1), false);
  assert.notEqual(await lower(b.sync), id1);
  await b.sync.signOut();
  assert.deepEqual(keysOf(keyStore), []);
});

test('signing in to the wrong account and keeping again leaves the kept account whole', async () => {
  const one = drive();
  const two = drive();
  const { sync: a, keyStore, kv } = await device(one);
  await a.setUpAccountKey('Mac');
  const id1 = await lower(a);
  await a.signOut({ keepKeys: true });
  const b = await device(two, keyStore, kv);
  assert.equal(await b.sync.keyStatus(), 'unset');
  await b.sync.signOut({ keepKeys: true });
  const back = await device(one, keyStore, kv);
  assert.equal(await back.sync.keyStatus(), 'paired');
  assert.equal(await lower(back.sync), id1);
  assert.ok((await back.sync.devices()).some((d) => d.thisDevice));
});

test('another account that exists already: setup is refused with a message that says so, and keeps the kept keys', async () => {
  const one = drive();
  const two = drive();
  await (await device(two)).sync.setUpAccountKey('Other');
  const { sync: a, keyStore, kv } = await device(one);
  await a.setUpAccountKey('Mac');
  const k1 = keyIdIn(one);
  await a.signOut({ keepKeys: true });
  const b = await device(two, keyStore, kv);
  await assert.rejects(b.sync.setUpAccountKey('Mac'), (e: unknown) => isCode('already-set-up')(e) && /another account/.test((e as Error).message));
  assert.ok(keysOf(keyStore).includes(k1));
});

test('once the kept key checks against its account file, a missing file reads changed again and setup is refused', async () => {
  const one = drive();
  const { sync: a, keyStore, kv } = await device(one);
  await a.setUpAccountKey('Mac');
  await a.signOut({ keepKeys: true });
  const again = await device(one, keyStore, kv);
  assert.equal(await again.sync.keyStatus(), 'paired');
  (one.files as Map<string, unknown>).delete('keys/account.json');
  assert.equal(await again.sync.keyStatus(), 'changed');
  await assert.rejects(again.sync.setUpAccountKey('Mac'), isCode('already-set-up'));
});

for (const cut of ['keys/recovery', 'keys/account.json'] as const)
  test(`a setup cut off at ${cut}, then a keep: signing in to the same account again, setup finishes with a code that works`, async () => {
    const one = drive();
    const { sync: a, keyStore, kv } = await device(one);
    let landed = false;
    const write = one.write.bind(one);
    const read = one.read.bind(one);
    // At the account file the write lands and its answer is lost, and the read that would tell is cut off too.
    one.write = (async (token: string, name: string, ...rest: unknown[]) => {
      if (cut === 'keys/recovery' && name.startsWith(cut)) throw new SyncError('http', 'cut off', 503);
      const r = await (write as (...x: unknown[]) => Promise<unknown>)(token, name, ...rest);
      if (cut === 'keys/account.json' && name === cut) {
        landed = true;
        throw new SyncError('http', 'answer lost', 503);
      }
      return r;
    }) as typeof one.write;
    one.read = (async (token: string, name: string) => {
      if (landed && name === 'keys/account.json') throw new SyncError('http', 'still off', 503);
      return read(token, name);
    }) as typeof one.read;
    await assert.rejects(a.setUpAccountKey('Mac'));
    one.write = write;
    one.read = read;
    landed = false;
    await a.signOut({ keepKeys: true });
    const again = await device(one, keyStore, kv);
    const code = await again.sync.setUpAccountKey('Mac');
    assert.equal(await again.sync.keyStatus(), 'paired');
    assert.match(await again.sync.newRecoveryCode(), /\w/, 'the vault is open, so the account can have a code, a PIN and a second device');
    const phone = await device(one);
    assert.equal(await pair(again.sync, phone.sync, 'Phone'), 'paired');
    const later = await device(one);
    await assert.rejects(later.sync.recoverAccountKey(code, 'Tablet'), isCode('wrong-code'), 'the newer code replaced it');
    assert.deepEqual(keysOf(keyStore).filter((k) => k.includes('setup-')), [], 'the finished setup leaves no setup keys');
  });

test('a setup cut off, a keep, then another account: the waiting setup never gives it the key', async () => {
  const one = drive();
  const two = drive();
  const { sync: a, keyStore, kv } = await device(one);
  const restore = cutAt(one, 'keys/recovery');
  await assert.rejects(a.setUpAccountKey('Mac'));
  restore();
  const k1 = keyIdIn(one);
  await a.signOut({ keepKeys: true });
  const b = await device(two, keyStore, kv);
  await b.sync.setUpAccountKey('Mac');
  assert.notEqual(keyIdIn(two), k1);
  assert.deepEqual(keysOf(keyStore).filter((k) => k.includes('setup-') || k === k1), []);
});

const idleTimers: SyncTimers = { setTimeout: () => 0, clearTimeout: () => undefined, setInterval: () => 0, clearInterval: () => undefined };
function app(providers: Record<string, () => SyncProvider | null>, keyStore: SyncKeyStore, kv = memoryKv()) {
  const session = createSyncSession({
    kv,
    providers: providers as Record<string, () => SyncProvider>,
    sync: { redirectUri: 'https://app.example/cb', fetch: tokenFetch, keyStore },
    host: { localDocs: async () => [{ name: 'notes', text: 'x', updatedAt: 1_000_000 } satisfies SyncPushDoc], apply: async () => undefined },
    timers: idleTimers,
    now: () => 100_000_000,
    startupWaitMs: 0,
  });
  const finish = async (url: string) => session.finishSignIn(`https://app.example/cb?code=c&state=${new URL(url).searchParams.get('state')}`);
  return { session, finish, kv };
}

test('a session that moved between two storages of one kind, kept its keys and signed in again returns as the same listed device', async () => {
  const mk = () => Object.assign(memorySyncProvider(), { id: 'home' });
  const h1 = mk();
  const h2 = mk();
  let which = h1;
  const keys = memoryKeyStore();
  const a = app({ home: () => which }, keys);
  await a.finish(await a.session.signInUrl('home'));
  await a.session.sync()!.setUpAccountKey('Mac');
  const id1 = await lower(a.session.sync()!);
  const url = await a.session.moveUrl('home');
  which = h2;
  await a.finish(url);
  assert.equal(await lower(a.session.sync()!), id1);
  await a.session.signOut({ keepKeys: true });
  await a.finish(await a.session.signInUrl('home'));
  assert.equal(await a.session.sync()!.keyStatus(), 'paired');
  assert.equal(await lower(a.session.sync()!), id1);
  assert.ok((await a.session.sync()!.devices()).some((d) => d.thisDevice));
  await a.session.signOut();
  assert.deepEqual(keysOf(keys), []);
});

test('a session whose kept storage is no longer configured still forgets the kept keys on a default signOut', async () => {
  const first = memorySyncProvider();
  const keys = memoryKeyStore();
  const a = app({ first: () => first }, keys);
  await a.finish(await a.session.signInUrl('first'));
  await a.session.sync()!.setUpAccountKey('Mac');
  await a.session.signOut({ keepKeys: true });
  assert.ok(keysOf(keys).length > 0);
  const later = app({ first: () => null }, keys, a.kv);
  await later.session.start();
  await later.session.signOut();
  assert.deepEqual(keysOf(keys), []);
  assert.equal(later.session.get().error, null);
});

test('a session reports signed-out only once the kept keys of another storage are forgotten', async () => {
  const first = Object.assign(memorySyncProvider(), { id: 'one' });
  const second = Object.assign(memorySyncProvider(), { id: 'two' });
  const keys = memoryKeyStore();
  const a = app({ first: () => first, second: () => second }, keys);
  await a.finish(await a.session.signInUrl('first'));
  await a.session.sync()!.setUpAccountKey('Mac');
  await a.session.signOut({ keepKeys: true });
  await a.finish(await a.session.signInUrl('second'));
  await a.session.sync()!.setUpAccountKey('Mac');
  let last = a.session.get().status;
  const atSignedOut: number[] = [];
  const stop = a.session.subscribe(() => {
    const now = a.session.get().status;
    if (now === 'signed-out' && last !== 'signed-out') atSignedOut.push(keysOf(keys).length);
    last = now;
  });
  await a.session.signOut();
  stop();
  assert.deepEqual(atSignedOut, [0]);
});

test('kept keys, then a remove on another account without pairing: refused, and no file there names the kept device id', async () => {
  const one = drive();
  const two = drive();
  await (await device(two)).sync.setUpAccountKey('Other');
  const { sync: a, keyStore, kv } = await device(one);
  await a.setUpAccountKey('Mac');
  const id1 = await lower(a);
  await a.signOut({ keepKeys: true });
  const b = await device(two, keyStore, kv);
  await b.sync.push({ name: 'notes', text: 'x', updatedAt: clock.t });
  await assert.rejects(b.sync.remove('notes'), isCode('not-paired'));
  assert.equal([...two.files.keys()].some((n) => n.toLowerCase().includes(id1)), false);
  const back = await device(one, keyStore, kv);
  await back.sync.push({ name: 'gone', text: 'x', updatedAt: clock.t });
  await back.sync.remove('gone');
  assert.ok([...one.files.keys()].some((n) => n.toLowerCase() === `tombstones/${id1}.jsonl`), 'on its own account the kept id is used');
});

test('a write of the device storage refused while the kept identity is forgotten: the next pairing try clears the rest', async () => {
  const one = drive();
  const two = drive();
  const other = await device(two);
  await other.sync.setUpAccountKey('Other');
  const { sync: a, keyStore, kv } = await device(one);
  await a.setUpAccountKey('Mac');
  await a.signOut({ keepKeys: true });
  const b = await device(two, keyStore, kv);
  clock.t += 1000;
  const { code } = await b.sync.requestPairing('Mac again');
  await other.sync.approvePairing(code);
  kv.refuseOnce = 'sync:drive:pins';
  await assert.rejects(b.sync.checkPairing());
  // Whatever is left still names the account it belongs to, so the next try sees another account and clears it.
  assert.notEqual(kv.map.get('sync:drive:held') ?? '', '');
  assert.equal(await b.sync.checkPairing(), 'paired');
  assert.equal(kv.map.get('sync:drive:kept') ?? '', '', 'the kept mark is gone');
  await b.sync.signOut();
  assert.deepEqual(keysOf(keyStore), []);
});

for (const how of ['refused', 'to an empty storage'] as const)
  test(`a session moves account A onto the storage kind where account B's keys are kept, ${how}: a default signOut leaves nothing`, async () => {
    const yB = Object.assign(memorySyncProvider(), { id: 'y' });
    const yEmpty = Object.assign(memorySyncProvider(), { id: 'y' });
    const xA = Object.assign(memorySyncProvider(), { id: 'x' });
    let y = yB;
    const keys = memoryKeyStore();
    const a = app({ x: () => xA, y: () => y }, keys);
    await a.finish(await a.session.signInUrl('y'));
    await a.session.sync()!.setUpAccountKey('Mac');
    const kB = keyIdIn(yB);
    await a.session.signOut({ keepKeys: true });
    await a.finish(await a.session.signInUrl('x'));
    await a.session.sync()!.setUpAccountKey('Mac');
    if (how === 'to an empty storage') y = yEmpty;
    const url = await a.session.moveUrl('y');
    if (how === 'refused') {
      await assert.rejects(a.finish(url), isCode('already-set-up'));
      assert.ok(keysOf(keys).includes(kB), "a move that did not happen leaves B's kept keys as they were");
    } else {
      await a.finish(url);
      assert.equal(keysOf(keys).includes(kB), false, "a move onto B's storage key forgets B first");
      assert.equal(await a.session.sync()!.keyStatus(), 'paired');
    }
    await a.session.signOut();
    assert.deepEqual(keysOf(keys), []);
    await a.session.signOut();
    assert.deepEqual(keysOf(keys), []);
  });

test("moveAccount onto a sync whose storage key holds another account's kept keys forgets them first", async () => {
  const yB = Object.assign(memorySyncProvider(), { id: 'y' });
  const xA = Object.assign(memorySyncProvider(), { id: 'x' });
  const keyStore = memoryKeyStore();
  const kv = memoryKv();
  const b = await device(yB, keyStore, kv);
  await b.sync.setUpAccountKey('Mac');
  const kB = keyIdIn(yB);
  const idB = await lower(b.sync);
  await b.sync.signOut({ keepKeys: true });
  const from = await device(xA, keyStore, kv);
  await from.sync.setUpAccountKey('Mac');
  const to = await device(Object.assign(memorySyncProvider(), { id: 'y' }), keyStore, kv);
  await moveAccount(from.sync, to.sync, { leave: true });
  assert.equal(await to.sync.keyStatus(), 'paired');
  assert.deepEqual(keysOf(keyStore).filter((k) => k === kB || k.endsWith(idB)), []);
  await to.sync.signOut();
  assert.deepEqual(keysOf(keyStore), []);
});

// The last write of a move is the note it leaves in the old storage.
const failNote = (p: Memory) => {
  const write = p.write.bind(p);
  p.write = (async (token: string, name: string, ...rest: unknown[]) => {
    if (name.includes('moved')) throw new TypeError('fetch failed');
    return (write as (...x: unknown[]) => Promise<unknown>)(token, name, ...rest);
  }) as typeof p.write;
  return () => void (p.write = write);
};
const IDENTITY = ['held', 'device', 'devicekey', 'devicesig', 'deviceids', 'pins', 'retired', 'rotation', 'biometric', 'kept', 'members', 'areas', 'policy', 'people'];
const identityUnder = (kv: { map: Map<string, string> }, prefix: string) => IDENTITY.map((name) => `${name}=${kv.map.get(`${prefix}${name}`) ?? ''}`);

for (const withB of [true, false])
  for (const then of ['signOut() twice', 'keep A, recover into C on kind y', 'keep A, set up on an empty y storage', 'the move again'] as const)
    test(`${withB ? "B's keys kept on kind y, " : ''}A moves from x to y and the note fails: kind y is as it was; then ${then}`, async () => {
      const yB = Object.assign(memorySyncProvider(), { id: 'y' });
      const yEmpty = Object.assign(memorySyncProvider(), { id: 'y' });
      const yC = Object.assign(memorySyncProvider(), { id: 'y' });
      const yNew = Object.assign(memorySyncProvider(), { id: 'y' });
      const xA = Object.assign(memorySyncProvider(), { id: 'x' });
      let y = yB;
      const keys = memoryKeyStore();
      const a = app({ x: () => xA, y: () => y }, keys);
      if (withB) {
        await a.finish(await a.session.signInUrl('y'));
        await a.session.sync()!.setUpAccountKey('Mac');
        await a.session.signOut({ keepKeys: true });
      }
      await a.finish(await a.session.signInUrl('x'));
      await a.session.sync()!.setUpAccountKey('Mac');
      const idA = await lower(a.session.sync()!);
      const other = await device(yC);
      const codeC = await other.sync.setUpAccountKey('Other');
      y = yEmpty;
      const storeBefore = keysOf(keys);
      const kyBefore = identityUnder(a.kv, 'sync:y:');
      const keptBefore = a.kv.map.get('session:kept');
      const restore = failNote(xA);
      const url = await a.session.moveUrl('y');
      await assert.rejects(a.finish(url));
      restore();
      assert.equal(a.session.get().provider, 'x');
      assert.deepEqual(keysOf(keys), storeBefore, 'no key was deleted');
      assert.deepEqual(identityUnder(a.kv, 'sync:y:'), kyBefore, "kind y's storage key holds what it held before the move");
      assert.equal(a.kv.map.get('session:kept'), keptBefore);
      if (then === 'signOut() twice' || then === 'the move again') {
        if (then === 'the move again') {
          await a.finish(await a.session.moveUrl('y'));
          assert.equal(a.session.get().provider, 'y');
          assert.equal(await a.session.sync()!.keyStatus(), 'paired');
          assert.equal(await lower(a.session.sync()!), idA);
        }
        await a.session.signOut();
        await a.session.signOut();
        assert.deepEqual(keysOf(keys), []);
        return;
      }
      await a.session.signOut({ keepKeys: true });
      y = then === 'keep A, recover into C on kind y' ? yC : yNew;
      await a.finish(await a.session.signInUrl('y'));
      const s = a.session.sync()!;
      if (y === yC) {
        assert.equal(await s.keyStatus(), 'unpaired');
        await s.recoverAccountKey(codeC, 'Mac');
      } else {
        assert.equal(await s.keyStatus(), 'unset');
        await s.setUpAccountKey('Mac');
        assert.equal([...yNew.files.keys()].some((n) => n.toLowerCase().includes(idA)), false);
      }
      assert.notEqual(await lower(s), idA);
      await a.session.signOut({ keepKeys: true });
      await a.finish(await a.session.signInUrl('x'));
      assert.equal(await a.session.sync()!.keyStatus(), 'paired', "A's kept keys survived the other account on kind y");
      assert.equal(await lower(a.session.sync()!), idA);
    });
