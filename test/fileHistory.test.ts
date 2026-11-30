/** keepwell file history: older versions kept for a while, kept for good, and deleted files that come back. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, SYNC_FILE_KEEP_DAYS, createSync, memorySyncProvider } from '../src/index.js';
import type { SyncKv, SyncProvider } from '../src/index.js';

const DAY = 86_400_000;
const FILE = '0123456789abcdef0123456789abcdef';
const T0 = 1_800_000_000_000;
const key = () => crypto.getRandomValues(new Uint8Array(32));
const bytes = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 7) & 0xff);
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

async function device(provider: SyncProvider, clock: { t: number }) {
  const sync = createSync({ provider, kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}
const fileNames = (p: ReturnType<typeof memorySyncProvider>) => [...p.files.keys()].filter((n) => n.startsWith('files/')).sort();

test('saving over a file keeps the replaced version for 30 days, then a sweep removes it', async () => {
  const p = memorySyncProvider();
  const clock = { t: T0 };
  const sync = await device(p, clock);
  const k = key();
  const v1 = await sync.saveFileVersion(FILE, k, bytes(1000, 1), { device: 'phone' });
  clock.t += DAY;
  const v2 = await sync.saveFileVersion(FILE, k, bytes(2000, 2));
  const h = await sync.fileHistory(FILE, k);
  assert.deepEqual(h?.versions.map((v) => v.version), [v2.version.version, v1.version.version]);
  assert.equal(h?.versions[0]?.expires, null);
  assert.equal(h?.versions[1]?.expires, T0 + DAY + SYNC_FILE_KEEP_DAYS * DAY);
  assert.equal(h?.versions[1]?.device, 'phone');
  assert.equal((await sync.fileHead(FILE, k))?.version, v2.version.version);

  clock.t = T0 + 20 * DAY;
  assert.deepEqual(await sync.sweepFiles([{ fileId: FILE, fileKey: k }]), { removedVersions: 0, purgedFiles: 0, freedBytes: 0, failed: [] });
  assert.equal((await sync.listFileVersions(FILE)).length, 2);

  clock.t = T0 + 32 * DAY;
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.deepEqual({ ...r }, { removedVersions: 1, purgedFiles: 0, freedBytes: 1000, failed: [] });
  assert.deepEqual((await sync.listFileVersions(FILE)).map((v) => v.version), [v2.version.version]);
  assert.deepEqual(await sync.readFileVersion(FILE, k, v2.version.version), bytes(2000, 2));
  assert.equal((await sync.fileHistory(FILE, k))?.versions.length, 1);
});

test('a version kept for good survives every sweep, and letting go starts its clock', async () => {
  const p = memorySyncProvider();
  const clock = { t: T0 };
  const sync = await device(p, clock);
  const k = key();
  const v1 = await sync.saveFileVersion(FILE, k, bytes(100, 1));
  await sync.saveFileVersion(FILE, k, bytes(100, 2));
  await sync.keepFileVersion(FILE, k, v1.version.version, true);
  clock.t = T0 + 400 * DAY;
  assert.equal((await sync.sweepFiles([{ fileId: FILE, fileKey: k }])).removedVersions, 0);
  await sync.keepFileVersion(FILE, k, v1.version.version, false, { keepDays: 7 });
  assert.equal((await sync.fileHistory(FILE, k))?.versions.find((v) => v.version === v1.version.version)?.expires, clock.t + 7 * DAY);
  clock.t += 8 * DAY;
  assert.equal((await sync.sweepFiles([{ fileId: FILE, fileKey: k }])).removedVersions, 1);
});

test('keepDays null keeps without a limit and other lengths are refused', async () => {
  const p = memorySyncProvider();
  const clock = { t: T0 };
  const sync = await device(p, clock);
  const k = key();
  await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await sync.saveFileVersion(FILE, k, bytes(10, 2), { keepDays: null });
  clock.t = T0 + 1000 * DAY;
  assert.equal((await sync.sweepFiles([{ fileId: FILE, fileKey: k }])).removedVersions, 0);
  await assert.rejects(sync.saveFileVersion(FILE, k, bytes(10, 3), { keepDays: 12 }), TypeError);
});

test('saving an older version again writes a new version, and the copy it came from is left as it was', async () => {
  const p = memorySyncProvider();
  const clock = { t: T0 };
  const sync = await device(p, clock);
  const k = key();
  const v1 = await sync.saveFileVersion(FILE, k, bytes(100, 1));
  const v2 = await sync.saveFileVersion(FILE, k, bytes(100, 2));
  clock.t += DAY;
  const v3 = await sync.saveFileVersion(FILE, k, bytes(100, 1));
  assert.notEqual(v3.version.version, v1.version.version);
  assert.equal((await sync.fileHead(FILE, k))?.version, v3.version.version);
  assert.deepEqual(await sync.readFileVersion(FILE, k, v3.version.version), bytes(100, 1));
  const h = await sync.fileHistory(FILE, k);
  assert.equal(h?.versions.length, 3);
  assert.equal(h?.versions[0]?.version, v3.version.version);
  assert.equal(h?.versions.find((v) => v.version === v3.version.version)?.expires, null);
  assert.equal(h?.versions.find((v) => v.version === v2.version.version)?.expires, clock.t + 30 * DAY);
  assert.equal(h?.versions.find((v) => v.version === v1.version.version)?.expires, T0 + 30 * DAY);
  assert.deepEqual(await sync.readFileVersion(FILE, k, v1.version.version), bytes(100, 1));
});

test('the current version cannot be deleted by itself, an older one can', async () => {
  const p = memorySyncProvider();
  const sync = await device(p, { t: T0 });
  const k = key();
  const v1 = await sync.saveFileVersion(FILE, k, bytes(100, 1));
  const v2 = await sync.saveFileVersion(FILE, k, bytes(100, 2));
  await assert.rejects(sync.deleteFileVersion(FILE, k, v2.version.version), isCode('conflict'));
  await sync.deleteFileVersion(FILE, k, v1.version.version);
  assert.deepEqual((await sync.listFileVersions(FILE)).map((v) => v.version), [v2.version.version]);
  assert.equal((await sync.fileHistory(FILE, k))?.versions.length, 1);
});

test('a deleted file waits in Recently deleted, comes back whole, and is removed after its time', async () => {
  const p = memorySyncProvider();
  const clock = { t: T0 };
  const sync = await device(p, clock);
  const k = key();
  await sync.saveFileVersion(FILE, k, bytes(500, 1));
  const v2 = await sync.saveFileVersion(FILE, k, bytes(700, 2));
  clock.t += DAY;
  const t = await sync.trashFile(FILE, k);
  assert.deepEqual({ ...t.deleted }, { at: clock.t, expires: clock.t + 30 * DAY });
  assert.equal((await sync.sweepFiles([{ fileId: FILE, fileKey: k }])).purgedFiles, 0);
  const back = await sync.restoreFile(FILE, k);
  assert.equal(back.deleted, null);
  assert.deepEqual(await sync.readFileVersion(FILE, k, v2.version.version), bytes(700, 2));
  await assert.rejects(sync.restoreFile(FILE, k), isCode('not-stored'));
  await assert.rejects(sync.purgeFile(FILE, k), isCode('conflict'));

  await sync.trashFile(FILE, k);
  clock.t += 31 * DAY;
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.deepEqual({ ...r }, { removedVersions: 0, purgedFiles: 1, freedBytes: 1200, failed: [] });
  assert.deepEqual(fileNames(p), []);
});

test('Delete now removes a deleted file at once; saving into a deleted file brings it back', async () => {
  const p = memorySyncProvider();
  const sync = await device(p, { t: T0 });
  const k = key();
  await sync.saveFileVersion(FILE, k, bytes(300, 1));
  await sync.trashFile(FILE, k);
  assert.equal(await sync.purgeFile(FILE, k), 300);
  assert.deepEqual(fileNames(p), []);
  await sync.saveFileVersion(FILE, k, bytes(10, 2));
  await sync.trashFile(FILE, k);
  await sync.saveFileVersion(FILE, k, bytes(10, 3));
  assert.equal((await sync.fileHistory(FILE, k))?.deleted, null);
});

test('a file saved before histories joins the record when it is first replaced or deleted', async () => {
  const p = memorySyncProvider();
  const clock = { t: T0 };
  const sync = await device(p, clock);
  const k = key();
  const old = await sync.uploadFileVersion(FILE, k, bytes(400, 1));
  await sync.setFileHead(FILE, k, old.version);
  assert.equal(await sync.fileHistory(FILE, k), null);
  clock.t += DAY;
  await sync.saveFileVersion(FILE, k, bytes(400, 2));
  const h = await sync.fileHistory(FILE, k);
  assert.equal(h?.versions.length, 2);
  assert.equal(h?.versions.find((v) => v.version === old.version)?.expires, clock.t + 30 * DAY);

  const FILE2 = 'fedcba9876543210fedcba9876543210';
  const old2 = await sync.uploadFileVersion(FILE2, k, bytes(50, 3));
  await sync.setFileHead(FILE2, k, old2.version);
  const t = await sync.trashFile(FILE2, k);
  assert.equal(t.versions[0]?.version, old2.version);
});

test('a version nobody recorded is never swept', async () => {
  const p = memorySyncProvider();
  const clock = { t: T0 };
  const sync = await device(p, clock);
  const k = key();
  await sync.saveFileVersion(FILE, k, bytes(100, 1));
  const stray = await sync.uploadFileVersion(FILE, k, bytes(100, 9));
  clock.t += 900 * DAY;
  await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.ok((await sync.listFileVersions(FILE)).some((v) => v.version === stray.version));
});

test('two devices saving at once: the head decides, and every version that won is in the history', async () => {
  const p = memorySyncProvider();
  const clock = { t: T0 };
  const a = await device(p, clock);
  const b = await device(p, clock);
  const k = key();
  await a.saveFileVersion(FILE, k, bytes(10, 1));
  const done = await Promise.allSettled([a.saveFileVersion(FILE, k, bytes(10, 2)), b.saveFileVersion(FILE, k, bytes(10, 3))]);
  const won = done.flatMap((d) => (d.status === 'fulfilled' ? [d.value.version.version] : []));
  assert.ok(won.length >= 1);
  for (const d of done) if (d.status === 'rejected') assert.ok(isCode('conflict')(d.reason));
  const h = await a.fileHistory(FILE, k);
  for (const v of won) assert.ok(h?.versions.some((x) => x.version === v));
});

test('a history write that loses to another device reads again and applies once', async () => {
  const mem = memorySyncProvider();
  let lost = 0;
  const provider: SyncProvider = {
    ...mem,
    write: async (t, n, b, r, at) => {
      if (n.endsWith('/history') && lost === 0 && r !== null) {
        lost++;
        throw new SyncError('conflict', 'changed on another device');
      }
      return mem.write(t, n, b, r, at);
    },
  };
  const sync = await device(provider, { t: T0 });
  const k = key();
  await sync.saveFileVersion(FILE, k, bytes(10, 1));
  const v2 = await sync.saveFileVersion(FILE, k, bytes(10, 2));
  assert.equal(lost, 1);
  assert.equal((await sync.fileHistory(FILE, k))?.versions.filter((v) => v.version === v2.version.version).length, 1);
});

test('a history under another key is unreadable, and one from a later format asks for an update', async () => {
  const p = memorySyncProvider();
  const sync = await device(p, { t: T0 });
  const k = key();
  await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await assert.rejects(sync.fileHistory(FILE, key()), isCode('unreadable'));
  const name = `files/${FILE}/history`;
  const file = p.files.get(name);
  assert.ok(file);
  (p.files as Map<string, typeof file>).set(name, { ...file, bytes: Uint8Array.from([2, ...file.bytes.subarray(1)]) });
  await assert.rejects(sync.fileHistory(FILE, k), isCode('update-needed'));
});

test('a save retires every copy the head left behind, even one another device made', async () => {
  const p = memorySyncProvider();
  const clock = { t: T0 };
  const sync = await device(p, clock);
  const k = key();
  const v1 = await sync.saveFileVersion(FILE, k, bytes(10, 1));
  const other = await sync.uploadFileVersion(FILE, k, bytes(10, 5));
  await sync.setFileHead(FILE, k, other.version);
  clock.t += DAY;
  await sync.saveFileVersion(FILE, k, bytes(10, 6));
  const h = await sync.fileHistory(FILE, k);
  for (const id of [v1.version.version, other.version]) assert.equal(h?.versions.find((v) => v.version === id)?.expires, clock.t + 30 * DAY, id);
  clock.t += 31 * DAY;
  assert.equal((await sync.sweepFiles([{ fileId: FILE, fileKey: k }])).removedVersions, 2);
});

test('a save is refused before anything moves when the history is of a later format', async () => {
  const p = memorySyncProvider();
  const sync = await device(p, { t: T0 });
  const k = key();
  const v1 = await sync.saveFileVersion(FILE, k, bytes(10, 1));
  const name = `files/${FILE}/history`;
  const file = p.files.get(name);
  assert.ok(file);
  (p.files as Map<string, typeof file>).set(name, { ...file, bytes: Uint8Array.from([2, ...file.bytes.subarray(1)]) });
  await assert.rejects(sync.saveFileVersion(FILE, k, bytes(10, 2)), isCode('update-needed'));
  assert.equal((await sync.fileHistory(FILE, k).catch(() => 'later')), 'later');
  assert.equal((await sync.fileHead(FILE, k))?.version, v1.version.version);
  assert.equal((await sync.listFileVersions(FILE)).length, 1);
});

test('256 versions kept for good stop the next save without breaking the history', async () => {
  const p = memorySyncProvider();
  const clock = { t: T0 };
  const sync = await device(p, clock);
  const k = key();
  for (let i = 0; i < 256; i++) {
    clock.t += 1000;
    const v = await sync.saveFileVersion(FILE, k, bytes(4, i));
    await sync.keepFileVersion(FILE, k, v.version.version, true);
  }
  const head = await sync.fileHead(FILE, k);
  await assert.rejects(sync.saveFileVersion(FILE, k, bytes(4, 999)), isCode('quota'));
  assert.equal((await sync.fileHead(FILE, k))?.version, head?.version);
  assert.equal((await sync.fileHistory(FILE, k))?.versions.length, 256);
});

test('past 256 versions the oldest unkept copy goes, and a long device name is refused', async () => {
  const p = memorySyncProvider();
  const clock = { t: T0 };
  const sync = await device(p, clock);
  const k = key();
  const first = await sync.saveFileVersion(FILE, k, bytes(4, 0));
  for (let i = 1; i < 258; i++) {
    clock.t += 1000;
    await sync.saveFileVersion(FILE, k, bytes(4, i));
  }
  const h = await sync.fileHistory(FILE, k);
  assert.equal(h?.versions.length, 256);
  assert.ok(!h?.versions.some((v) => v.version === first.version.version));
  assert.ok(!(await sync.listFileVersions(FILE)).some((v) => v.version === first.version.version));
  await assert.rejects(sync.saveFileVersion(FILE, k, bytes(4, 1), { device: 'x'.repeat(65) }), TypeError);
});

test('a file with no current version cannot be put in Recently deleted', async () => {
  const sync = await device(memorySyncProvider(), { t: T0 });
  await assert.rejects(sync.trashFile(FILE, key()), isCode('conflict'));
});

test('a sweep decides on the record as stored: a save that lands meanwhile is the head, and the expired copy still goes', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  let hook: (() => Promise<void>) | null = null;
  let reads = 0;
  const provider: SyncProvider = {
    ...mem,
    read: async (t, n) => {
      const r = await mem.read(t, n);
      if (n.endsWith('/history') && hook && ++reads === 2) {
        const h = hook;
        hook = null;
        await h();
      }
      return r;
    },
  };
  const sync = await device(provider, clock);
  const k = key();
  const v1 = await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await sync.saveFileVersion(FILE, k, bytes(10, 2));
  clock.t += 40 * DAY;
  // After the sweep has read the record once, another call saves the expired version's bytes again.
  reads = 0;
  let landed = '';
  hook = async () => void (landed = (await sync.saveFileVersion(FILE, k, bytes(10, 1))).version.version);
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.equal(r.failed.length, 0);
  assert.equal(r.removedVersions, 1);
  assert.notEqual(landed, v1.version.version);
  assert.equal((await sync.fileHead(FILE, k))?.version, landed);
  assert.deepEqual(await sync.readFileVersion(FILE, k, landed), bytes(10, 1));
  assert.ok(!(await sync.listFileVersions(FILE)).some((v) => v.version === v1.version.version));
});

test('a sweep that loses a race to restoreFile does not purge the restored file', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  let reads = 0;
  let hook: (() => Promise<void>) | null = null;
  const provider: SyncProvider = {
    ...mem,
    read: async (t, n) => {
      const r = await mem.read(t, n);
      if (n.endsWith('/history') && hook && ++reads === 2) {
        const h = hook;
        hook = null;
        await h();
      }
      return r;
    },
  };
  const sync = await device(provider, clock);
  const k = key();
  const v = await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await sync.trashFile(FILE, k, { keepDays: 7 });
  clock.t += 8 * DAY;
  reads = 0;
  hook = async () => void (await sync.restoreFile(FILE, k));
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.equal(r.purgedFiles, 0);
  assert.equal((await sync.fileHead(FILE, k))?.version, v.version.version);
  assert.deepEqual(await sync.readFileVersion(FILE, k, v.version.version), bytes(10, 1));
});

test('a copy kept without a limit is not given a time by a later save', async () => {
  const sync = await device(memorySyncProvider(), { t: T0 });
  const k = key();
  const v1 = await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await sync.saveFileVersion(FILE, k, bytes(10, 2), { keepDays: null });
  await sync.saveFileVersion(FILE, k, bytes(10, 3));
  assert.equal((await sync.fileHistory(FILE, k))?.versions.find((v) => v.version === v1.version.version)?.expires, null);
});

test('a device name that would swell the record is refused before the head moves', async () => {
  const sync = await device(memorySyncProvider(), { t: T0 });
  const k = key();
  await assert.rejects(sync.saveFileVersion(FILE, k, bytes(4, 1), { device: '\ud800'.repeat(64) }), TypeError);
  await assert.rejects(sync.saveFileVersion(FILE, k, bytes(4, 1), { device: '\u{1F600}'.repeat(40) }), TypeError);
  assert.equal(await sync.fileHead(FILE, k), null);
});

test('the record is stored before a version file goes, so a failed write removes nothing', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  let failHistory = false;
  const provider: SyncProvider = {
    ...mem,
    write: async (t, n, b, r, at) => {
      if (failHistory && n.endsWith('/history')) throw new SyncError('http', 'network down', 503);
      return mem.write(t, n, b, r, at);
    },
  };
  const sync = await device(provider, clock);
  const k = key();
  const v1 = await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await sync.saveFileVersion(FILE, k, bytes(10, 2));
  clock.t += 40 * DAY;
  failHistory = true;
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.deepEqual([...r.failed], [FILE]);
  assert.ok((await sync.listFileVersions(FILE)).some((v) => v.version === v1.version.version));
  await assert.rejects(sync.deleteFileVersion(FILE, k, v1.version.version), isCode('http'));
  assert.ok((await sync.listFileVersions(FILE)).some((v) => v.version === v1.version.version));
});

test('a save whose head write fails leaves the history as it was', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  let failHead = false;
  const provider: SyncProvider = {
    ...mem,
    write: async (t, n, b, r, at) => {
      if (failHead && n.endsWith('/head')) throw new SyncError('http', 'network down', 503);
      return mem.write(t, n, b, r, at);
    },
  };
  const sync = await device(provider, clock);
  const k = key();
  await sync.saveFileVersion(FILE, k, bytes(10, 1));
  const v2 = await sync.saveFileVersion(FILE, k, bytes(10, 2));
  const before = await sync.fileHistory(FILE, k);
  failHead = true;
  await assert.rejects(sync.saveFileVersion(FILE, k, bytes(10, 3)), isCode('http'));
  failHead = false;
  assert.deepEqual(await sync.fileHistory(FILE, k), before);
  assert.equal((await sync.fileHead(FILE, k))?.version, v2.version.version);
});

test('keeping a version for good while a sweep is deciding saves it', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  let reads = 0;
  let hook: (() => Promise<void>) | null = null;
  const provider: SyncProvider = {
    ...mem,
    read: async (t, n) => {
      const r = await mem.read(t, n);
      if (n.endsWith('/history') && hook && ++reads === 2) {
        const h = hook;
        hook = null;
        await h();
      }
      return r;
    },
  };
  const sync = await device(provider, clock);
  const k = key();
  const v1 = await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await sync.saveFileVersion(FILE, k, bytes(10, 2));
  clock.t += 40 * DAY;
  reads = 0;
  hook = async () => void (await sync.keepFileVersion(FILE, k, v1.version.version, true));
  assert.equal((await sync.sweepFiles([{ fileId: FILE, fileKey: k }])).removedVersions, 0);
  assert.deepEqual(await sync.readFileVersion(FILE, k, v1.version.version), bytes(10, 1));
});

test('a restore that lands after the sweep decided but before the files go keeps the file', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  let reads = 0;
  let hook: (() => Promise<void>) | null = null;
  const provider: SyncProvider = {
    ...mem,
    read: async (t, n) => {
      if (n.endsWith('/history') && hook && ++reads === 3) {
        const h = hook;
        hook = null;
        await h();
      }
      return mem.read(t, n);
    },
  };
  const sync = await device(provider, clock);
  const k = key();
  const v = await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await sync.trashFile(FILE, k, { keepDays: 7 });
  clock.t += 8 * DAY;
  reads = 0;
  hook = async () => void (await sync.restoreFile(FILE, k));
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.equal(r.purgedFiles, 0);
  assert.deepEqual(await sync.readFileVersion(FILE, k, v.version.version), bytes(10, 1));
});

test('a lone surrogate in a device name is refused even when the name is short', async () => {
  const sync = await device(memorySyncProvider(), { t: T0 });
  await assert.rejects(sync.saveFileVersion(FILE, key(), bytes(4, 1), { device: 'a\ud800' }), TypeError);
});

test('when another device saved meanwhile, the record follows the head as stored', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  let other: (() => Promise<void>) | null = null;
  const provider: SyncProvider = {
    ...mem,
    write: async (t, n, b, r, at) => {
      if (n.endsWith('/history') && other && r !== null) {
        const o = other;
        other = null;
        await o();
      }
      return mem.write(t, n, b, r, at);
    },
  };
  const a = await device(provider, clock);
  const b = await device(mem, clock);
  const k = key();
  await a.saveFileVersion(FILE, k, bytes(10, 1));
  other = async () => void (await b.saveFileVersion(FILE, k, bytes(10, 3)));
  const v2 = await a.saveFileVersion(FILE, k, bytes(10, 2));
  const head = (await a.fileHead(FILE, k))?.version;
  const h = await a.fileHistory(FILE, k);
  assert.notEqual(head, v2.version.version);
  assert.equal(h?.versions.find((v) => v.version === head)?.expires, null);
  assert.ok((h?.versions.find((v) => v.version === v2.version.version)?.expires ?? null) !== null);
});

test('a purge leaves alone a version the record does not list yet, and a file deleted again with a fresh time', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  let listed = 0;
  let during: (() => Promise<void>) | null = null;
  const provider: SyncProvider = {
    ...mem,
    list: async (t) => {
      if (during && ++listed === 1) {
        const d = during;
        during = null;
        await d();
      }
      return mem.list(t);
    },
  };
  const sync = await device(provider, clock);
  const k = key();
  await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await sync.trashFile(FILE, k, { keepDays: 7 });
  clock.t += 8 * DAY;
  // A save in progress: its version is stored but the record does not list it yet.
  let fresh = '';
  during = async () => void (fresh = (await sync.uploadFileVersion(FILE, k, bytes(10, 7))).version);
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.equal(r.purgedFiles, 0);
  assert.deepEqual(await sync.readFileVersion(FILE, k, fresh), bytes(10, 7));
  await assert.rejects(sync.purgeFile(FILE, k), isCode('conflict'));
});

test('a save overtaken by another device moving the head still starts the replaced copy clock', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  let overtake: (() => Promise<void>) | null = null;
  const provider: SyncProvider = {
    ...mem,
    write: async (t, n, b, r, at) => {
      const out = await mem.write(t, n, b, r, at);
      if (n.endsWith('/head') && overtake) {
        const o = overtake;
        overtake = null;
        await o();
      }
      return out;
    },
  };
  const a = await device(provider, clock);
  const b = await device(mem, clock);
  const k = key();
  await a.saveFileVersion(FILE, k, bytes(10, 1));
  const v2 = await a.saveFileVersion(FILE, k, bytes(10, 2));
  clock.t += DAY;
  overtake = async () => {
    const x = await b.uploadFileVersion(FILE, k, bytes(10, 9));
    await b.setFileHead(FILE, k, x.version);
  };
  await a.saveFileVersion(FILE, k, bytes(10, 3));
  const h = await a.fileHistory(FILE, k);
  assert.equal(h?.versions.find((v) => v.version === v2.version.version)?.expires, clock.t + 30 * DAY);
});

test('a leftover version from a failed removal does not keep a deleted file from being purged', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  let failOnce = false;
  const provider: SyncProvider = {
    ...mem,
    remove: async (t, n) => {
      if (failOnce && n.endsWith('/index')) {
        failOnce = false;
        throw new SyncError('http', 'network down', 503);
      }
      return mem.remove(t, n);
    },
  };
  const sync = await device(provider, clock);
  const k = key();
  await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await sync.saveFileVersion(FILE, k, bytes(10, 2));
  clock.t += 40 * DAY;
  failOnce = true;
  assert.deepEqual([...(await sync.sweepFiles([{ fileId: FILE, fileKey: k }])).failed], [FILE]);
  assert.equal((await sync.fileHistory(FILE, k))?.versions.length, 1);
  await sync.trashFile(FILE, k, { keepDays: 7 });
  clock.t += 8 * DAY;
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.equal(r.purgedFiles, 1);
  assert.deepEqual(fileNames(mem), []);
});

test('a recent version nobody listed makes a sweep report the deleted file instead of purging it', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  const sync = await device(mem, clock);
  const k = key();
  await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await sync.trashFile(FILE, k, { keepDays: 7 });
  clock.t += 8 * DAY;
  const fresh = await sync.uploadFileVersion(FILE, k, bytes(10, 7));
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.deepEqual({ purged: r.purgedFiles, failed: [...r.failed] }, { purged: 0, failed: [FILE] });
  assert.deepEqual(await sync.readFileVersion(FILE, k, fresh.version), bytes(10, 7));
});

test('a file deleted again with a fresh time between the sweep deciding and the purge is kept', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  let reads = 0;
  let hook: (() => Promise<void>) | null = null;
  const provider: SyncProvider = {
    ...mem,
    read: async (t, n) => {
      if (n.endsWith('/history') && hook && ++reads === 3) {
        const h = hook;
        hook = null;
        await h();
      }
      return mem.read(t, n);
    },
  };
  const sync = await device(provider, clock);
  const k = key();
  const v = await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await sync.trashFile(FILE, k, { keepDays: 7 });
  clock.t += 8 * DAY;
  reads = 0;
  hook = async () => {
    await sync.restoreFile(FILE, k);
    await sync.trashFile(FILE, k, { keepDays: 7 });
  };
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.equal(r.purgedFiles, 0);
  assert.deepEqual(await sync.readFileVersion(FILE, k, v.version.version), bytes(10, 1));
});

test('a copy written long ago by a device whose clock runs behind is still not purged unless the record dropped it', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  const sync = await device(mem, clock);
  const k = key();
  await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await sync.trashFile(FILE, k, { keepDays: 7 });
  // A copy another build wrote, unknown to this record, with an old timestamp: not a leftover of this record.
  const stray = await sync.uploadFileVersion(FILE, k, bytes(10, 8));
  clock.t += 400 * DAY;
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.deepEqual({ purged: r.purgedFiles, failed: [...r.failed] }, { purged: 0, failed: [FILE] });
  assert.ok((await sync.listFileVersions(FILE)).some((v) => v.version === stray.version));
});

test('a head the history does not list keeps a deleted file out of the purge', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  const sync = await device(mem, clock);
  const k = key();
  await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await sync.trashFile(FILE, k, { keepDays: 7 });
  await sync.setFileHead(FILE, k, 'b'.repeat(32));
  clock.t += 40 * DAY;
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.deepEqual({ purged: r.purgedFiles, failed: [...r.failed] }, { purged: 0, failed: [FILE] });
  assert.equal((await sync.fileHead(FILE, k))?.version, 'b'.repeat(32));
});

test('a leftover pushed out of the pending list is removed first, so the file still purges', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  // Only the first version's index fails, and only twice: its delete, then the eviction that tries it again.
  let failures = 2;
  let firstVersion: string | null = null;
  const provider: SyncProvider = {
    ...mem,
    remove: async (t, n) => {
      if (failures > 0 && firstVersion !== null && n === `files/${FILE}/${firstVersion}/index`) {
        failures--;
        throw new SyncError('http', 'network down', 503);
      }
      return mem.remove(t, n);
    },
  };
  const sync = await device(provider, clock);
  const k = key();
  // A failed change is loud and writes nothing, so the caller tries again; the test does the same.
  const retry = async <T>(op: () => Promise<T>): Promise<T> => {
    for (let i = 0; ; i++) {
      try {
        return await op();
      } catch (e) {
        if (i >= 3 || !(e instanceof SyncError && e.code === 'http')) throw e;
      }
    }
  };
  const v1 = await retry(() => sync.saveFileVersion(FILE, k, bytes(4, 0)));
  firstVersion = v1.version.version;
  await retry(() => sync.saveFileVersion(FILE, k, bytes(4, 1)));
  // Its record change is stored and its file removal fails: the version is a leftover now, so it is not retried.
  await assert.rejects(sync.deleteFileVersion(FILE, k, v1.version.version), isCode('http'));
  for (let i = 2; i < 260; i++) await retry(() => sync.saveFileVersion(FILE, k, bytes(4, i)));
  const ids = (await sync.fileHistory(FILE, k))?.versions.map((v) => v.version).slice(1) ?? [];
  for (const id of ids) await retry(() => sync.deleteFileVersion(FILE, k, id));
  await retry(() => sync.trashFile(FILE, k, { keepDays: 7 }));
  clock.t += 8 * DAY;
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.equal(r.purgedFiles, 1, JSON.stringify({ ...r, failed: [...r.failed] }));
  assert.deepEqual(fileNames(mem), []);
});

// Another device moves the head onto a copy the sweep is removing. `when` picks the moment: `before` is the head read
// that decides what the record stores, `after` is the record store, before the sweep's removal of the copy.
async function sweepWhileHeadMoves(when: 'before' | 'after') {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  const other = await device(mem, clock);
  let headReads = 0;
  let moved = false;
  let armed = false;
  const provider: SyncProvider = {
    ...mem,
    read: async (t, n) => {
      if (armed && n === `files/${FILE}/head` && when === 'before' && !moved && ++headReads === 2) {
        moved = true;
        await other.setFileHead(FILE, k, v1Id);
      }
      return mem.read(t, n);
    },
    write: async (t, n, b, rev, at) => {
      if (armed && n.endsWith('/history') && when === 'before' && !moved) {
        moved = true;
        await other.setFileHead(FILE, k, v1Id);
      }
      const rev2 = await mem.write(t, n, b, rev, at);
      if (armed && n.endsWith('/history') && when === 'after' && !moved) {
        moved = true;
        await other.setFileHead(FILE, k, v1Id);
      }
      return rev2;
    },
  };
  const sync = await device(provider, clock);
  const k = key();
  const v1Id = (await sync.saveFileVersion(FILE, k, bytes(10, 1))).version.version;
  await sync.saveFileVersion(FILE, k, bytes(10, 2));
  clock.t += 40 * DAY;
  headReads = 0;
  armed = true;
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.equal(moved, true, 'the head move ran');
  assert.deepEqual({ ...r, failed: [...r.failed] }, { removedVersions: 0, purgedFiles: 0, freedBytes: 0, failed: [] });
  assert.equal((await sync.fileHead(FILE, k))?.version, v1Id);
  assert.deepEqual(await sync.readFileVersion(FILE, k, v1Id), bytes(10, 1));
}

test('a head another device sets onto an expired copy while a sweep decides keeps that copy', async () => {
  await sweepWhileHeadMoves('before');
});

test('a head another device sets onto an expired copy after a sweep stored its record keeps that copy', async () => {
  await sweepWhileHeadMoves('after');
});

test('a sweep never removes the copy that is the current head, even when its time has passed', async () => {
  const mem = memorySyncProvider();
  const clock = { t: T0 };
  const sync = await device(mem, clock);
  const k = key();
  const v1 = await sync.saveFileVersion(FILE, k, bytes(10, 1));
  await sync.saveFileVersion(FILE, k, bytes(10, 2));
  await sync.setFileHead(FILE, k, v1.version.version);
  clock.t += 40 * DAY;
  const r = await sync.sweepFiles([{ fileId: FILE, fileKey: k }]);
  assert.deepEqual({ ...r, failed: [...r.failed] }, { removedVersions: 0, purgedFiles: 0, freedBytes: 0, failed: [] });
  assert.deepEqual(await sync.readFileVersion(FILE, k, v1.version.version), bytes(10, 1));
});
