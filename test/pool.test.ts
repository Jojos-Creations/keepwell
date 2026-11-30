/** Pooled storage: placement by room left, copies, drives that drop out or fill up, and balancing that never loses a file. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, dropbox, googleDrive, memoryKeyStore, memorySyncProvider, onedrive, pool } from '../src/index.js';
import type { SyncKv, SyncPoolDrive, SyncProvider } from '../src/index.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const bytes = (n: number, fill = 1) => new Uint8Array(n).fill(fill);
type Memory = ReturnType<typeof memorySyncProvider>;

/** A drive that can be switched off, as a laptop's network or an expired sign-in would, or made to refuse writes. */
function drive(id: string) {
  const mem = Object.assign(memorySyncProvider(), { id });
  const state = { offline: false, refuse: false, corrupt: false };
  const gate = () => {
    if (state.offline) throw new TypeError('fetch failed');
  };
  const provider: SyncProvider = {
    ...mem,
    list: async (t) => {
      gate();
      return mem.list(t);
    },
    read: async (t, n) => {
      gate();
      return mem.read(t, n);
    },
    write: async (t, n, b, r, at) => {
      gate();
      if (state.refuse) throw new SyncError('http', 'insufficient space', 507);
      return mem.write(t, n, state.corrupt ? new Uint8Array(b).fill(0) : b, r, at);
    },
    remove: async (t, n) => {
      gate();
      return mem.remove(t, n);
    },
  };
  return { provider, files: mem.files as Memory['files'], state, id };
}
type Drive = ReturnType<typeof drive>;
const member = (d: Drive, limitBytes: number, more: Partial<SyncPoolDrive> = {}): SyncPoolDrive => ({ provider: d.provider, token: async () => 't', limitBytes, ...more });
const names = (d: Drive) => [...d.files.keys()].filter((n) => !n.startsWith('pool/')).sort();

test('an account on a pool syncs between two devices, sealed on every drive, the key kept on two drives', async () => {
  const [a, b, c] = [drive('home'), drive('dropbox'), drive('onedrive')];
  const make = () => pool({ drives: [member(a, 10_000), member(b, 10_000), member(c, 10_000)], folder: 'phonux' });
  const keyStore = memoryKeyStore();
  const one = createSync({ provider: make(), kv: memoryKv(), keyStore, redirectUri: 'https://app.example/cb' });
  await one.signInWithCode('');
  const recovery = await one.setUpAccountKey('Mac');
  await one.push({ name: 'notes', text: 'my notes', updatedAt: 1_767_225_000_000 });

  for (const d of [a, b, c]) for (const name of names(d)) assert.ok(name.startsWith('keys/') || !/notes|phonux/.test(name), `${name} is sealed`);
  assert.equal([a, b, c].filter((d) => d.files.has('keys/account.json')).length, 2);

  const two = createSync({ provider: make(), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb' });
  await two.signInWithCode('');
  await two.recoverAccountKey(recovery, 'PC');
  const docs = await two.pull();
  assert.deepEqual(docs.map((d) => [d.name, d.text]), [['notes', 'my notes']]);
});

test('a new file goes to the drive with the most room left under its limit; small ones to the home drive', async () => {
  const [a, b, c] = [drive('home'), drive('b'), drive('c')];
  const p = pool({ drives: [member(a, 1000), member(b, 3000), member(c, 2000)], smallFileBytes: 10 });
  await p.list('t');
  await p.write('t', 'small', bytes(5), null, 1);
  assert.deepEqual(names(a), ['small']);
  await p.write('t', 'big1', bytes(500), null, 1);
  assert.deepEqual(names(b), ['big1']);
  await p.write('t', 'big2', bytes(1500), null, 1);
  // b has 2500 left, c 2000: b again.
  assert.deepEqual(names(b), ['big1', 'big2']);
  await p.write('t', 'big3', bytes(900), null, 1);
  assert.deepEqual(names(c), ['big3']);
  const s = p.status();
  assert.deepEqual(s.drives.map((d) => d.usedBytes), [5, 2000, 900]);
  assert.equal(s.usedBytes, 2905);
});

test('a revision names the drive it came from, and a stale one is a conflict there', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const p = pool({ drives: [member(a, 1000), member(b, 1000)] });
  await p.list('t');
  const rev = await p.write('t', 'doc', bytes(3), null, 1);
  assert.match(rev, /^home\|/);
  const next = await p.write('t', 'doc', bytes(4), rev, 2);
  await assert.rejects(p.write('t', 'doc', bytes(5), rev, 3), isCode('conflict'));
  await assert.rejects(p.write('t', 'doc', bytes(5), null, 3), isCode('conflict'));
  assert.equal((await p.read('t', 'doc'))?.rev, next);
  assert.equal((await p.list('t'))[0]?.rev, next);
});

test('with copies set, every file sits on that many different drives, and an update reaches each copy', async () => {
  const [a, b, c] = [drive('home'), drive('b'), drive('c')];
  const p = pool({ drives: [member(a, 1000), member(b, 1000), member(c, 1000)], copies: 2, smallFileBytes: 0 });
  await p.list('t');
  const rev = await p.write('t', 'doc', bytes(100, 1), null, 1);
  const holders = [a, b, c].filter((d) => d.files.has('doc'));
  assert.equal(holders.length, 2);
  await p.write('t', 'doc', bytes(120, 2), rev, 2);
  for (const d of holders) assert.equal(d.files.get('doc')?.bytes[0], 2);
  assert.equal(p.status().underCopied, 0);
  assert.equal(p.status().roomBytes, Math.floor((3000 - 240) / 2));
});

test('copies must be from 1 to the number of drives, and drive ids must differ', () => {
  const [a, b] = [drive('home'), drive('b')];
  assert.throws(() => pool({ drives: [member(a, 1), member(b, 1)], copies: 3 }), TypeError);
  assert.throws(() => pool({ drives: [member(a, 1), member(b, 1)], copies: 0 }), TypeError);
  assert.throws(() => pool({ drives: [member(a, 1), member(a, 1)] }), TypeError);
  assert.throws(() => pool({ drives: [] }), TypeError);
});

test('with too few drives with room for the copies asked for, a write keeps what it can and the pool says so', async () => {
  const [a, b, c] = [drive('home'), drive('b'), drive('c')];
  const p = pool({ drives: [member(a, 1000), member(b, 1000), member(c, 50)], copies: 3, smallFileBytes: 0 });
  await p.list('t');
  await p.write('t', 'doc', bytes(100), null, 1);
  assert.deepEqual([a, b, c].map((d) => d.files.has('doc')), [true, true, false]);
  assert.equal(p.status().underCopied, 1);
});

test('a full pool refuses a new file with quota and removes nothing', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const p = pool({ drives: [member(a, 100), member(b, 100)] });
  await p.list('t');
  await p.write('t', 'x', bytes(90), null, 1);
  await p.write('t', 'y', bytes(90), null, 1);
  await assert.rejects(p.write('t', 'z', bytes(20), null, 1), isCode('quota'));
  assert.deepEqual([...names(a), ...names(b)].sort(), ['x', 'y']);
  assert.equal(p.status().full, false);
  await p.write('t', 'w', bytes(10), null, 1);
  await p.write('t', 'v', bytes(10), null, 1);
  assert.equal(p.status().full, true);
});

test('a drive that refuses a save is passed over, and one too small for a file is never tried', async () => {
  const [a, b, c] = [drive('home'), drive('b'), drive('c')];
  const p = pool({ drives: [member(a, 1000), member(b, 5000), member(c, 2000, { maxFileBytes: 10 })], smallFileBytes: 0 });
  await p.list('t');
  b.state.refuse = true;
  await p.write('t', 'doc', bytes(100), null, 1);
  assert.deepEqual(names(a), ['doc']);
  assert.deepEqual(names(c), []);
});

test('a drive that cannot be reached keeps its files listed as they were, and new files go elsewhere', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const p = pool({ drives: [member(a, 1000), member(b, 5000)], smallFileBytes: 0 });
  await p.list('t');
  const rev = await p.write('t', 'on-b', bytes(100), null, 1);
  b.state.offline = true;
  const listed = await p.list('t');
  assert.deepEqual(listed.map((e) => [e.name, e.rev]), [['on-b', rev]]);
  assert.equal(p.status().drives[1]?.online, false);
  await p.write('t', 'new', bytes(100), null, 1);
  assert.deepEqual(names(a), ['new']);
  await assert.rejects(p.read('t', 'on-b'));
  a.state.offline = true;
  await assert.rejects(p.list('t'));
  b.state.offline = false;
  a.state.offline = false;
  assert.equal((await p.read('t', 'on-b'))?.bytes.length, 100);
});

test('a second copy is read when the first drive is offline', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const p = pool({ drives: [member(a, 1000), member(b, 1000)], copies: 2 });
  await p.list('t');
  await p.write('t', 'doc', bytes(10, 7), null, 1);
  a.state.offline = true;
  const [entry] = await p.list('t');
  assert.match(entry?.rev ?? '', /^b\|/);
  assert.equal((await p.read('t', 'doc'))?.bytes[0], 7);
});

test('a lowered limit moves files off on balance, largest first, and nothing is lost', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const drives = [member(a, 1000), member(b, 1000)];
  const first = pool({ drives, smallFileBytes: 0 });
  await first.list('t');
  for (const [n, size] of [['f1', 300], ['f2', 200], ['f3', 100]] as const) await first.write('t', n, bytes(size), null, 1);
  const before = [...names(a), ...names(b)].sort();
  const lowered = pool({ drives: [member(a, 1000), member(b, 150)], smallFileBytes: 0 });
  await lowered.list('t');
  assert.ok((lowered.status().drives[1]?.usedBytes ?? 0) > 150);
  const result = await lowered.balance({ device: 'Mac' });
  assert.ok(result.moved >= 1);
  assert.ok((lowered.status().drives[1]?.usedBytes ?? Infinity) <= 150);
  assert.deepEqual([...names(a), ...names(b)].sort(), before);
  assert.equal(a.files.has('pool/lease.json'), false);
});

test('removing a drive empties it onto the others; with too little room the rest waits, and nothing is deleted', async () => {
  const [a, b, c] = [drive('home'), drive('b'), drive('c')];
  const fill = pool({ drives: [member(a, 100), member(b, 10_000), member(c, 100)], smallFileBytes: 0 });
  await fill.list('t');
  for (const n of ['f1', 'f2', 'f3']) await fill.write('t', n, bytes(80), null, 1);
  assert.equal(names(b).length, 3);
  const removing = pool({ drives: [member(a, 100), member(b, 10_000, { removing: true }), member(c, 100)], smallFileBytes: 0 });
  await removing.list('t');
  assert.equal(removing.status().drives[1]?.shortBytes, 40);
  const result = await removing.balance({ device: 'Mac' });
  assert.deepEqual([result.moved, result.stranded], [2, 1]);
  assert.equal(names(b).length, 1);
  assert.deepEqual([...names(a), ...names(b), ...names(c)].sort(), ['f1', 'f2', 'f3']);
});

test('a move whose copy does not read back the same keeps the original', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const fill = pool({ drives: [member(a, 1000), member(b, 1000)], smallFileBytes: 0 });
  await fill.list('t');
  await fill.write('t', 'doc', bytes(100, 9), null, 1);
  const from = a.files.has('doc') ? a : b;
  const to = from === a ? b : a;
  to.state.corrupt = true;
  const drain = pool({ drives: [member(a, 1000, { removing: from === a }), member(b, 1000, { removing: from === b })], smallFileBytes: 0 });
  await drain.list('t');
  const result = await drain.balance({ device: 'Mac' });
  assert.equal(result.stranded, 1);
  assert.equal(from.files.get('doc')?.bytes[0], 9);
});

test('balance adds missing copies, trims extra ones, and brings a stale copy up to date', async () => {
  const [a, b, c] = [drive('home'), drive('b'), drive('c')];
  const one = pool({ drives: [member(a, 1000), member(b, 1000), member(c, 1000)], smallFileBytes: 0 });
  await one.list('t');
  await one.write('t', 'doc', bytes(50, 1), null, 1);
  const two = pool({ drives: [member(a, 1000), member(b, 1000), member(c, 1000)], copies: 2, smallFileBytes: 0 });
  await two.list('t');
  assert.equal(two.status().underCopied, 1);
  assert.equal((await two.balance({ device: 'Mac' })).copied, 1);
  assert.equal([a, b, c].filter((d) => d.files.has('doc')).length, 2);

  const [first, second] = [a, b, c].filter((d) => d.files.has('doc')) as [Drive, Drive];
  await first.provider.write('t', 'doc', bytes(50, 2), first.files.get('doc')?.rev ?? null, 5);
  await two.list('t');
  assert.equal((await two.balance({ device: 'Mac' })).repaired, 1);
  assert.equal(second.files.get('doc')?.bytes[0], 2);

  const back = pool({ drives: [member(a, 1000), member(b, 1000), member(c, 1000)], copies: 1, smallFileBytes: 0 });
  assert.equal((await back.balance({ device: 'Mac' })).trimmed, 1);
  assert.equal([a, b, c].filter((d) => d.files.has('doc')).length, 1);
});

test('only one device balances at a time', async () => {
  const [a, b] = [drive('home'), drive('b')];
  let clock = 1_000_000;
  const now = () => clock;
  const p = pool({ drives: [member(a, 1000), member(b, 1000)], now });
  const lease = new TextEncoder().encode(JSON.stringify({ device: 'PC', until: clock + 60_000 }));
  await a.provider.write('t', 'pool/lease.json', lease, null, clock);
  await assert.rejects(p.balance({ device: 'Mac' }), isCode('conflict'));
  assert.deepEqual(await p.list('t'), []);
  clock += 120_000;
  await p.balance({ device: 'Mac' });
});

test('balance with spread evens out how full the drives are', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const p = pool({ drives: [member(a, 1000), member(b, 1000, { balancing: false })], smallFileBytes: 0 });
  await p.list('t');
  for (let i = 0; i < 6; i++) await p.write('t', `f${i}`, bytes(100), null, 1);
  assert.equal(names(a).length, 6);
  const open = pool({ drives: [member(a, 1000), member(b, 1000)], smallFileBytes: 0 });
  await open.balance({ device: 'Mac', spread: true });
  assert.deepEqual([names(a).length, names(b).length], [3, 3]);
});

test('Google Drive, OneDrive and Dropbox report their free space, or null when the sign-in may not read it', async () => {
  const answer = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
  assert.deepEqual(await googleDrive({ clientId: 'k', fetch: answer({ storageQuota: { limit: '1000', usage: '400' } }) }).space?.('t'), { freeBytes: 600, totalBytes: 1000 });
  assert.equal(await googleDrive({ clientId: 'k', fetch: answer({ storageQuota: { usage: '400' } }) }).space?.('t'), null);
  assert.deepEqual(await onedrive({ clientId: 'k', fetch: answer({ quota: { total: 5000, remaining: 1200 } }) }).space?.('t'), { freeBytes: 1200, totalBytes: 5000 });
  assert.equal(await onedrive({ clientId: 'k', fetch: answer({ error: {} }, 403) }).space?.('t'), null);
  assert.deepEqual(await dropbox({ clientId: 'k', fetch: answer({ used: 300, allocation: { '.tag': 'individual', allocated: 2000 } }) }).space?.('t'), { freeBytes: 1700, totalBytes: 2000 });
  assert.equal(await dropbox({ clientId: 'k', fetch: answer({ error_summary: 'missing_scope/' }, 401) }).space?.('t'), null);
});

test('the pool keeps within the free space a drive reports, below its limit', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const small = { ...b.provider, space: async () => ({ freeBytes: 50, totalBytes: 100 }) };
  const p = pool({ drives: [member(a, 1000), { provider: small, token: async () => 't', limitBytes: 10_000 }], smallFileBytes: 0 });
  await p.list('t');
  assert.equal(p.status().drives[1]?.roomBytes, 50);
  await p.write('t', 'doc', bytes(80), null, 1);
  assert.deepEqual(names(a), ['doc']);
});

test('of two copies that differ, the later edit is the one listed and read', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const p = pool({ drives: [member(a, 1000), member(b, 1000)], copies: 2 });
  await p.list('t');
  await p.write('t', 'doc', bytes(10, 1), null, 1);
  await b.provider.write('t', 'doc', bytes(10, 2), b.files.get('doc')?.rev ?? null, 9);
  const [entry] = await p.list('t');
  assert.match(entry?.rev ?? '', /^b\|/);
  assert.equal((await p.read('t', 'doc'))?.bytes[0], 2);
});

test('balance never removes a copy while the only other copy is on a drive that cannot be reached', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const two = pool({ drives: [member(a, 1000), member(b, 1000)], copies: 2 });
  await two.list('t');
  await two.write('t', 'doc', bytes(10, 3), null, 1);
  const one = pool({ drives: [member(a, 1000), member(b, 1000)], copies: 1 });
  const over = pool({ drives: [member(a, 0), member(b, 1000)], copies: 1 });
  await one.list('t');
  await over.list('t');
  b.state.offline = true;
  const result = await one.balance({ device: 'Mac' });
  assert.equal(result.trimmed, 0);
  assert.equal(a.files.get('doc')?.bytes[0], 3);

  await over.balance({ device: 'Mac' });
  assert.equal(a.files.get('doc')?.bytes[0], 3);
});

test('of extra copies, balance keeps the latest edit', async () => {
  const [a, b, c] = [drive('home'), drive('b'), drive('c')];
  const three = pool({ drives: [member(a, 1000), member(b, 1000), member(c, 1000)], copies: 3 });
  await three.list('t');
  await three.write('t', 'doc', bytes(10, 1), null, 1);
  await b.provider.write('t', 'doc', bytes(10, 2), b.files.get('doc')?.rev ?? null, 9);
  const one = pool({ drives: [member(a, 1000), member(b, 1000), member(c, 1000)], copies: 1 });
  await one.list('t');
  c.state.offline = true;
  await one.balance({ device: 'Mac' });
  c.state.offline = false;
  const kept = [a, b].filter((d) => d.files.has('doc'));
  assert.equal(kept.length, 1);
  assert.equal(kept[0]?.files.get('doc')?.bytes[0], 2);
});

test('an edit that lands on a file while it is being moved is not lost', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const fill = pool({ drives: [member(a, 1000), member(b, 1000)], smallFileBytes: 0 });
  await fill.list('t');
  await fill.write('t', 'doc', bytes(100, 1), null, 1);
  const from = a.files.has('doc') ? a : b;
  const to = from === a ? b : a;
  // Another device saves a newer version just as the mover writes its copy.
  const write = to.provider.write;
  to.provider.write = async (t, n, body, r, at) => {
    const rev = await write(t, n, body, r, at);
    if (n === 'doc') await from.provider.write('t', 'doc', bytes(100, 2), from.files.get('doc')?.rev ?? null, 5);
    return rev;
  };
  const conf = (d: Drive) => member(d, 1000, { removing: d === from });
  const drain = pool({ drives: [conf(a), conf(b)], smallFileBytes: 0 });
  assert.equal((await drain.balance({ device: 'Mac' })).stranded, 1);
  assert.equal(from.files.get('doc')?.bytes[0], 2);
  to.provider.write = write;
  await drain.balance({ device: 'Mac' });
  assert.equal(to.files.get('doc')?.bytes[0], 2);
  assert.equal(from.files.has('doc'), false);
});

test('a balance that lost its lease leaves the new holder\'s lease in place', async () => {
  const [a, b] = [drive('home'), drive('b')];
  let clock = 1_000_000;
  const fill = pool({ drives: [member(a, 1000), member(b, 5000)], smallFileBytes: 0, now: () => clock });
  await fill.list('t');
  for (let i = 0; i < 3; i++) await fill.write('t', `f${i}`, bytes(100), null, 1);
  const p = pool({ drives: [member(a, 1000), member(b, 1000, { removing: true })], smallFileBytes: 0, now: () => clock });
  const other = new TextEncoder().encode(JSON.stringify({ device: 'PC', until: clock + 10 * 60_000 }));
  const onProgress = () => {
    clock += 3 * 60_000;
    const held = a.files.get('pool/lease.json');
    void a.provider.write('t', 'pool/lease.json', other, held?.rev ?? null, clock);
  };
  await assert.rejects(p.balance({ device: 'Mac', onProgress }), isCode('conflict'));
  const lease = a.files.get('pool/lease.json');
  assert.equal(JSON.parse(new TextDecoder().decode(lease?.bytes)).device, 'PC');
});

test('a batch of new files, as a stream append makes, stays together on the same drives', async () => {
  const [a, b, c] = [drive('home'), drive('b'), drive('c')];
  const p = pool({ drives: [member(a, 100), member(b, 1000), member(c, 900)], copies: 2, smallFileBytes: 0 });
  await p.list('t');
  const batch = ['c1', 'c2', 'c3'].map((name) => ({ name, bytes: bytes(50), modifiedAt: 1 }));
  await p.writeNew?.('t', batch);
  assert.deepEqual([names(a), names(b), names(c)], [[], ['c1', 'c2', 'c3'], ['c1', 'c2', 'c3']]);
  await p.writeNew?.('t', batch);
  assert.equal(names(b).length, 3);
  await assert.rejects(p.writeNew?.('t', [{ name: 'huge', bytes: bytes(5000), modifiedAt: 1 }]) ?? Promise.resolve(), isCode('quota'));
});

test('a damaged lease file does not stop balancing', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const p = pool({ drives: [member(a, 1000), member(b, 1000)] });
  await a.provider.write('t', 'pool/lease.json', new TextEncoder().encode('{"dev'), null, 1);
  await p.balance({ device: 'Mac' });
  assert.equal(a.files.has('pool/lease.json'), false);
});

test('a copy that missed an update counts as short a copy until balance brings it up to date', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const p = pool({ drives: [member(a, 1000), member(b, 1000)], copies: 2 });
  await p.list('t');
  const rev = await p.write('t', 'doc', bytes(10, 1), null, 1);
  b.state.refuse = true;
  await p.write('t', 'doc', bytes(10, 2), rev, 2);
  assert.equal(b.files.get('doc')?.bytes[0], 1);
  assert.equal(p.status().underCopied, 1);
  const failed = await p.balance({ device: 'Mac' });
  assert.deepEqual([failed.repaired, failed.underCopied], [0, 1]);
  b.state.refuse = false;
  assert.equal((await p.balance({ device: 'Mac' })).repaired, 1);
  assert.equal(p.status().underCopied, 0);
  assert.equal(b.files.get('doc')?.bytes[0], 2);
});

test('free space a drive reported counts down as files are written to it', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const roomy = { ...b.provider, space: async () => ({ freeBytes: 150, totalBytes: 1000 }) };
  const p = pool({ drives: [member(a, 120), { provider: roomy, token: async () => 't', limitBytes: 10_000 }], smallFileBytes: 0 });
  await p.list('t');
  await p.write('t', 'one', bytes(100), null, 1);
  assert.deepEqual(names(b), ['one']);
  assert.equal(p.status().drives[1]?.roomBytes, 50);
  await p.write('t', 'two', bytes(100), null, 1);
  assert.deepEqual(names(a), ['two']);
});

test('status gives the pool\'s size and each source\'s service, for one bar split by source', async () => {
  const [a, b, c] = [drive('home'), drive('b'), drive('c')];
  const p = pool({ drives: [member(a, 1000, { id: 'mine' }), member(b, 3000), member(c, 2000, { removing: true })], copies: 2 });
  const s = p.status();
  assert.equal(s.capacityBytes, 2000);
  assert.deepEqual(s.drives.map((d) => [d.id, d.provider]), [['mine', 'home'], ['b', 'b'], ['c', 'c']]);
});

/** `d` as a device not signed in to it sees it: every call fails. */
const unreachable = (d: Drive): SyncPoolDrive => {
  const fail = async (): Promise<never> => Promise.reject(new TypeError('fetch failed'));
  return member(d, 1000, { provider: { ...d.provider, list: fail, read: fail, write: fail, remove: fail } });
};

test('with two copies, an edit made at the same time on another device is never overwritten', async () => {
  const [x, y] = [drive('x'), drive('y')];
  const deviceB = pool({ drives: [member(x, 1000), member(y, 1000)], copies: 2 });
  await deviceB.list('t');
  await deviceB.write('t', 'doc', bytes(10, 1), null, 1_000);
  const [seenByB] = await deviceB.list('t');
  assert.match(seenByB?.rev ?? '', /^x\|/);
  // Device A is not signed in to x, so its edit reaches only y.
  const deviceA = pool({ drives: [unreachable(x), member(y, 1000)], copies: 2 });
  const [seenByA] = await deviceA.list('t');
  await deviceA.write('t', 'doc', bytes(10, 2), seenByA?.rev ?? null, 5_000);
  assert.equal(x.files.get('doc')?.bytes[0], 1);

  // B's revision names x, where nothing changed, so x alone would take B's edit over A's.
  await assert.rejects(deviceB.write('t', 'doc', bytes(10, 3), seenByB?.rev ?? null, 6_000), isCode('conflict'));
  assert.deepEqual([x.files.get('doc')?.bytes[0], y.files.get('doc')?.bytes[0]], [2, 2], "A's edit stands on both drives");
  assert.equal((await deviceB.read('t', 'doc'))?.bytes[0], 2);
});

test('a write over a revision older than a copy this device has listed is refused before anything is written', async () => {
  const [x, y] = [drive('x'), drive('y')];
  const deviceB = pool({ drives: [member(x, 1000), member(y, 1000)], copies: 2 });
  await deviceB.list('t');
  await deviceB.write('t', 'doc', bytes(10, 1), null, 1_000);
  const [seenByB] = await deviceB.list('t');
  const deviceA = pool({ drives: [unreachable(x), member(y, 1000)], copies: 2 });
  const [seenByA] = await deviceA.list('t');
  await deviceA.write('t', 'doc', bytes(10, 2), seenByA?.rev ?? null, 5_000);
  await deviceB.list('t');
  await assert.rejects(deviceB.write('t', 'doc', bytes(10, 3), seenByB?.rev ?? null, 6_000), isCode('conflict'));
  assert.deepEqual([x.files.get('doc')?.bytes[0], y.files.get('doc')?.bytes[0]], [1, 2]);
});

test('a write is stored later than the copy it replaces, so a copy on a drive that was offline never wins on a slow clock', async () => {
  const [a, b, c] = [drive('home'), drive('b'), drive('c')];
  const p = pool({ drives: [member(a, 1000), member(b, 1000), member(c, 1000)], copies: 3 });
  await p.list('t');
  // A device with a fast clock wrote this.
  const rev = await p.write('t', 'doc', bytes(10, 1), null, 9_000_000);
  c.state.offline = true;
  // A device with a slow clock edits it while c is offline.
  await p.write('t', 'doc', bytes(10, 2), rev, 5_000_000);
  c.state.offline = false;
  const back = pool({ drives: [member(a, 1000), member(b, 1000), member(c, 1000)], copies: 3 });
  await back.list('t');
  assert.equal((await back.read('t', 'doc'))?.bytes[0], 2);
  await back.balance({ device: 'Mac' });
  for (const d of [a, b, c]) assert.equal(d.files.get('doc')?.bytes[0], 2, d.id);
});

test('a balance that loses its lease during a long copy deletes nothing, and the lease never holds the device name', async () => {
  const [a, b] = [drive('home'), drive('b')];
  let clock = 1_000_000;
  const now = () => clock;
  const setup = pool({ drives: [member(a, 1000), member(b, 1000)], now });
  await setup.list('t');
  await setup.write('t', 'doc', bytes(10, 7), null, clock);
  let leaseBody = '';
  const slow: SyncProvider = {
    ...b.provider,
    write: async (t, n, body, r, at) => {
      if (n === 'doc') {
        const held = a.files.get('pool/lease.json');
        leaseBody = new TextDecoder().decode(held?.bytes);
        // The copy outlasts the lease, and another device takes it meanwhile.
        clock += 3 * 60_000;
        await a.provider.write('t', 'pool/lease.json', new TextEncoder().encode(JSON.stringify({ device: 'other', until: clock + 120_000 })), held?.rev ?? null, clock);
      }
      return b.provider.write(t, n, body, r, at);
    },
  };
  const p = pool({ drives: [member(a, 0), member(b, 1000, { provider: slow })], now });
  await assert.rejects(p.balance({ device: 'Mac' }), isCode('conflict'));
  assert.ok(leaseBody !== '' && !leaseBody.includes('Mac'), leaseBody);
  assert.equal(a.files.get('doc')?.bytes[0], 7, 'the original stays');
  assert.match(new TextDecoder().decode(a.files.get('pool/lease.json')?.bytes), /other/, "the new holder's lease stays");
});

test('quick saves keep the edit times they were given, without drifting ahead', async () => {
  const [a] = [drive('home')];
  const p = pool({ drives: [member(a, 1000)] });
  await p.list('t');
  let rev = await p.write('t', 'doc', bytes(10, 0), null, 1_000_000);
  for (let i = 1; i <= 30; i++) rev = await p.write('t', 'doc', bytes(10, i), rev, 1_000_000 + i * 100);
  const at = a.files.get('doc')?.modifiedAt ?? 0;
  assert.ok(at <= 1_003_001, `stored at ${at}`);
});

test("putting another device's edit back never overwrites a third device's later edit", async () => {
  const [x, y] = [drive('x'), drive('y')];
  const setup = pool({ drives: [member(x, 1000), member(y, 1000)], copies: 2 });
  await setup.list('t');
  await setup.write('t', 'doc', bytes(10, 1), null, 1_000);
  // Device B tries its write on y only after device C has edited x over B's own copy there.
  const yForB: SyncProvider = {
    ...y.provider,
    write: async (t, n, b, r, at) => {
      if (n === 'doc' && x.files.get('doc')?.bytes[0] === 3) await x.provider.write('t', 'doc', bytes(10, 9), x.files.get('doc')?.rev ?? null, 20_000);
      return y.provider.write(t, n, b, r, at);
    },
  };
  const deviceB = pool({ drives: [member(x, 1000), member(y, 1000, { provider: yForB })], copies: 2 });
  const [seenByB] = await deviceB.list('t');
  const deviceA = pool({ drives: [unreachable(x), member(y, 1000)], copies: 2 });
  const [seenByA] = await deviceA.list('t');
  await deviceA.write('t', 'doc', bytes(10, 2), seenByA?.rev ?? null, 5_000);
  await assert.rejects(deviceB.write('t', 'doc', bytes(10, 3), seenByB?.rev ?? null, 6_000), isCode('conflict'));
  assert.deepEqual([x.files.get('doc')?.bytes[0], y.files.get('doc')?.bytes[0]], [9, 2], "C's edit on x and A's on y both stand");
});

test('a drive that keeps whole seconds does not make the next save a conflict', async () => {
  const [x, y] = [drive('x'), drive('y')];
  const seconds: SyncProvider = { ...x.provider, write: (t, n, b, r, at) => x.provider.write(t, n, b, r, Math.floor(at / 1000) * 1000) };
  const p = pool({ drives: [member(x, 1000, { provider: seconds }), member(y, 1000)], copies: 2 });
  await p.list('t');
  const rev = await p.write('t', 'doc', bytes(10, 1), null, 1_000_500);
  assert.match(rev, /^x\|/);
  await p.list('t');
  await p.write('t', 'doc', bytes(10, 2), rev, 1_001_700);
  assert.deepEqual([x.files.get('doc')?.bytes[0], y.files.get('doc')?.bytes[0]], [2, 2]);
});

test('an edit on another copy within the same second is still a conflict', async () => {
  const [x, y] = [drive('x'), drive('y')];
  const p = pool({ drives: [member(x, 1000), member(y, 1000)], copies: 2 });
  await p.list('t');
  await p.write('t', 'doc', bytes(10, 1), null, 1_000_100);
  const [seen] = await p.list('t');
  assert.match(seen?.rev ?? '', /^x\|/);
  await y.provider.write('t', 'doc', bytes(10, 9), y.files.get('doc')?.rev ?? null, 1_000_900);
  await p.list('t');
  await assert.rejects(p.write('t', 'doc', bytes(10, 2), seen?.rev ?? null, 1_002_000), isCode('conflict'));
  assert.equal(y.files.get('doc')?.bytes[0], 9);
});

test('on drives that keep whole seconds, a quick save still outranks a copy on a drive that was offline', async () => {
  const [x, y] = [drive('x'), drive('y')];
  const whole = (d: Drive): SyncPoolDrive => member(d, 1000, { provider: { ...d.provider, write: (t, n, b, r, at) => d.provider.write(t, n, b, r, Math.floor(at / 1000) * 1000) } });
  const p = pool({ drives: [whole(x), whole(y)], copies: 2 });
  await p.list('t');
  const rev = await p.write('t', 'doc', bytes(10, 1), null, 1_000_000);
  y.state.offline = true;
  await p.write('t', 'doc', bytes(10, 2), rev, 1_000_500);
  y.state.offline = false;
  const yFirst = pool({ drives: [whole(y), whole(x)], copies: 2 });
  await yFirst.list('t');
  assert.equal((await yFirst.read('t', 'doc'))?.bytes[0], 2);
});

test('quick saves while a copy sits on a drive that is offline do not drift ahead either', async () => {
  const [x, y] = [drive('x'), drive('y')];
  const p = pool({ drives: [member(x, 1000), member(y, 1000)], copies: 2 });
  await p.list('t');
  let rev = await p.write('t', 'doc', bytes(10, 0), null, 1_000_000);
  y.state.offline = true;
  for (let i = 1; i <= 30; i++) rev = await p.write('t', 'doc', bytes(10, i), rev, 1_000_000 + i * 100);
  const at = x.files.get('doc')?.modifiedAt ?? 0;
  assert.ok(at > (y.files.get('doc')?.modifiedAt ?? 0) && at <= 1_003_000, `stored at ${at}`);
});

test('copies by size: small files kept more times than large ones, and a file that changes size is brought to its count', async () => {
  const [a, b, c] = [drive('home'), drive('b'), drive('c')];
  const copies = { smallCopies: 2, largeCopies: 1, largeFromBytes: 100 };
  const p = pool({ drives: [member(a, 1000), member(b, 1000), member(c, 1000)], copies, smallFileBytes: 0 });
  await p.list('t');
  const held = (name: string) => [a, b, c].filter((d) => d.files.has(name)).length;
  const small = await p.write('t', 'small', bytes(10), null, 1_000);
  await p.write('t', 'large', bytes(200), null, 1_000);
  assert.deepEqual([held('small'), held('large')], [2, 1]);
  const status = p.status();
  assert.equal(status.copies, 2);
  assert.deepEqual(status.copiesBySize, copies);
  assert.equal(status.underCopied, 0);
  assert.equal(status.capacityBytes, 1500, 'sized for the larger count, so room is never promised that is not there');

  await p.write('t', 'small', bytes(150), small, 2_000);
  assert.equal(held('small'), 2, 'a file that grew keeps its copies until a balance');
  const result = await p.balance({ device: 'Mac' });
  assert.equal(result.trimmed, 1);
  assert.equal(held('small'), 1);
  const [grown] = (await p.list('t')).filter((e) => e.name === 'small');
  await p.write('t', 'small', bytes(20), grown?.rev ?? null, 3_000);
  assert.equal(held('small'), 2, 'a file that shrank gets its extra copy at once');
});

test('a plain number of copies means the same for every file, and a rule is checked like one', () => {
  const [a, b] = [drive('home'), drive('b')];
  assert.equal(pool({ drives: [member(a, 1), member(b, 1)], copies: 2 }).status().copiesBySize, undefined);
  const bad = [
    { smallCopies: 3, largeCopies: 1, largeFromBytes: 1 },
    { smallCopies: 1, largeCopies: 0, largeFromBytes: 1 },
    { smallCopies: 1.5, largeCopies: 1, largeFromBytes: 1 },
    { smallCopies: 1, largeCopies: 1, largeFromBytes: -1 },
    { smallCopies: 1, largeCopies: 1 },
  ];
  for (const copies of bad) assert.throws(() => pool({ drives: [member(a, 1), member(b, 1)], copies: copies as never }), TypeError, JSON.stringify(copies));
});

test('a file whose size no listing gives is kept the larger number of times', async () => {
  const [a, b] = [drive('home'), drive('b')];
  const sizeless = (d: Drive): SyncPoolDrive => member(d, 1000, { provider: { ...d.provider, list: async (t) => (await d.provider.list(t)).map(({ size: _size, ...e }) => e) } });
  const copies = { smallCopies: 1, largeCopies: 2, largeFromBytes: 100 };
  const writer = pool({ drives: [member(a, 1000), member(b, 1000)], copies });
  await writer.list('t');
  await writer.write('t', 'doc', bytes(10), null, 1_000);
  assert.equal([a, b].filter((d) => d.files.has('doc')).length, 1);
  const other = pool({ drives: [sizeless(a), sizeless(b)], copies });
  await other.list('t');
  assert.equal(other.status().underCopied, 1);
});

test('a file of exactly the line counts as large, and a stale copy across the line never trims the current ones', async () => {
  const [a, b, c, d] = [drive('home'), drive('b'), drive('c'), drive('d')];
  const copies = { smallCopies: 3, largeCopies: 1, largeFromBytes: 100 };
  const all = () => pool({ drives: [member(a, 1000), member(b, 1000), member(c, 1000), member(d, 1000)], copies, smallFileBytes: 0 });
  const p = all();
  await p.list('t');
  await p.write('t', 'edge', bytes(100), null, 1_000);
  assert.equal([a, b, c, d].filter((x) => x.files.has('edge')).length, 1);

  // b holds a large old edit and is offline; c and d hold the current small one.
  await b.provider.write('t', 'doc', bytes(300, 1), null, 1_000);
  await c.provider.write('t', 'doc', bytes(10, 2), null, 2_000);
  await d.provider.write('t', 'doc', bytes(10, 2), null, 2_000);
  const q = all();
  await q.list('t');
  b.state.offline = true;
  await q.list('t');
  await q.balance({ device: 'Mac' });
  assert.equal([c, d].filter((x) => x.files.get('doc')?.bytes[0] === 2).length, 2, 'no current copy trimmed');
});
