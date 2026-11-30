/** keepwell: files bigger than one message go to and from a home computer in parts, through the relay too. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SyncError, connectHomeRelay, createHomeHost, home } from '../src/index.js';
import type { HomeFiles, HomeHost, SyncKv } from '../src/index.js';
import { folderFiles } from '../src/node.js';
import { PART_BYTES, Uploads, readWhole, writeWhole } from '../src/homeParts.js';
import { RELAY_MAX_BYTES, fakeRelay, unreachable } from './helpers/relay.js';

type After = { after: (fn: () => Promise<void> | void) => void };

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

const MB = 1024 * 1024;

/** Bytes that differ along the file, so a part put in the wrong place shows. */
function patterned(size: number, seed = 1): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size);
  let x = seed;
  for (let i = 0; i < size; i += 4096) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x & 0xff;
    out[i + 1] = (x >>> 8) & 0xff;
    out[i + 2] = (i / 4096) & 0xff;
  }
  return out;
}
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.compare(a, b) === 0;

async function folder(t: After): Promise<HomeFiles> {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-parts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return folderFiles(dir);
}

/** A home computer reached only through the relay, and a device paired with it. */
async function away(t: After, files: HomeFiles, options: { maxFileBytes?: number } = {}) {
  const host = createHomeHost({ files, kv: memoryKv(), ...options });
  const relay = fakeRelay();
  const connection = connectHomeRelay(host, { token: async () => 'tok', webSocket: relay.webSocket });
  t.after(() => connection.close());
  const provider = home({ fetch: unreachable, webSocket: relay.webSocket, direct: false });
  const { access } = await provider.signInWithCode!(await host.invite({ urls: [] }));
  return { host, relay, provider, access };
}

const allPassed = (relay: ReturnType<typeof fakeRelay>) => {
  assert.equal(relay.oversize(), 0, 'no message was over the relay limit');
  assert.ok(relay.seen.every((m) => m.length <= RELAY_MAX_BYTES));
};

test('a file several times the relay limit is written and read back through the relay', async (t) => {
  const files = await folder(t);
  const { relay, provider, access } = await away(t, files);
  const album = patterned(19 * MB + 123);
  const rev = await provider.write(access, 'album.flac', album, null, 77);
  const stored = await files.read('album.flac');
  assert.ok(stored && equal(stored.bytes, album), 'the home computer holds the same bytes');
  assert.equal(stored.rev, rev);
  assert.equal(stored.modifiedAt, 77);
  const back = await provider.read(access, 'album.flac');
  assert.ok(back && equal(back.bytes, album), 'the device reads the same bytes back');
  assert.equal(back.rev, rev);
  assert.equal(back.modifiedAt, 77);
  allPassed(relay);
});

test('a file put on the home computer itself is read through the relay, and a long range of it too', async (t) => {
  const files = await folder(t);
  const { relay, provider, access } = await away(t, files);
  const album = patterned(11 * MB);
  await files.write('album.flac', album, null, 1);
  const back = await provider.read(access, 'album.flac');
  assert.ok(back && equal(back.bytes, album));
  const range = await provider.readRange!(access, 'album.flac', MB, 10 * MB + 5);
  assert.ok(range && equal(range, album.subarray(MB, 10 * MB + 5)));
  const tail = await provider.readRange!(access, 'album.flac', 10 * MB, 40 * MB);
  assert.equal(tail?.length, MB, 'a range past the end stops at the end');
  assert.equal(await provider.readRange!(access, 'nothing', 0, 9 * MB), null);
  allPassed(relay);
});

test('a big write against a stale revision is a conflict and leaves the file as it was', async (t) => {
  const files = await folder(t);
  const { provider, access } = await away(t, files);
  const first = patterned(5 * MB, 1);
  const rev = await provider.write(access, 'mix', first, null, 1);
  await assert.rejects(provider.write(access, 'mix', patterned(5 * MB, 2), 'stale', 2), (e: unknown) => e instanceof SyncError && e.code === 'conflict');
  await assert.rejects(provider.write(access, 'mix', patterned(5 * MB, 2), null, 2), (e: unknown) => e instanceof SyncError && e.code === 'conflict');
  assert.ok(equal((await files.read('mix'))!.bytes, first));
  const second = patterned(6 * MB, 3);
  await provider.write(access, 'mix', second, rev, 3);
  assert.ok(equal((await files.read('mix'))!.bytes, second));
});

test('new files of every size are created in one call, and a taken name is left alone', async (t) => {
  const files = await folder(t);
  const { relay, provider, access } = await away(t, files);
  await files.write('taken', patterned(5 * MB, 9), null, 1);
  const batch = [
    { name: 'small-1', bytes: patterned(3 * MB, 1), modifiedAt: 1 },
    { name: 'small-2', bytes: patterned(3 * MB, 2), modifiedAt: 2 },
    { name: 'big', bytes: patterned(9 * MB, 3), modifiedAt: 3 },
    { name: 'taken', bytes: patterned(5 * MB, 4), modifiedAt: 4 },
    { name: 'tiny', bytes: new Uint8Array([1, 2, 3]), modifiedAt: 5 },
  ];
  await provider.writeNew!(access, batch);
  for (const f of batch.filter((b) => b.name !== 'taken')) assert.ok(equal((await files.read(f.name))!.bytes, f.bytes), f.name);
  assert.ok(equal((await files.read('taken'))!.bytes, patterned(5 * MB, 9)), 'the file already there is kept');
  allPassed(relay);
});

test('a file that changes while a device reads it comes back as one revision, never a mix', async (t) => {
  const inner = await folder(t);
  const before = patterned(9 * MB, 1);
  const after = patterned(9 * MB, 2);
  await inner.write('doc', before, null, 1);
  let ranges = 0;
  // Changes the file once, just after the device has taken its first part.
  const files: HomeFiles = {
    ...inner,
    async readRange(name, start, end) {
      const out = await inner.readRange(name, start, end);
      if (++ranges === 1) await inner.write('doc', after, (await inner.stat!('doc'))!.rev, 2);
      return out;
    },
  };
  const { provider, access } = await away(t, files);
  const got = await provider.read(access, 'doc');
  assert.ok(got && equal(got.bytes, after), 'the whole of the later revision');
  assert.equal(got.modifiedAt, 2);
});

test('a home computer whose files cannot say their size still serves parts', async (t) => {
  const inner = await folder(t);
  const { stat: _stat, ...files } = inner;
  const { relay, provider, access } = await away(t, files);
  const album = patterned(9 * MB + 1);
  await provider.write(access, 'album', album, null, 1);
  const back = await provider.read(access, 'album');
  assert.ok(back && equal(back.bytes, album));
  allPassed(relay);
});

test('a file over the home computer\'s limit is refused, and what was sent of it is not kept', async (t) => {
  const files = await folder(t);
  const { provider, access } = await away(t, files, { maxFileBytes: 6 * MB });
  await assert.rejects(provider.write(access, 'huge', patterned(9 * MB), null, 1), /bigger than the 6 MB the home computer takes/);
  assert.equal(await files.read('huge'), null);
  await provider.write(access, 'fits', patterned(5 * MB), null, 1);
  assert.equal((await files.read('fits'))!.bytes.length, 5 * MB);
});

test('parts wait only in order, only for a while, and stalled ones give way', () => {
  const part = (n: number) => new Uint8Array(n);
  const uploads = new Uploads(10);
  assert.equal(uploads.add('a', 0, part(4), 0), true);
  assert.equal(uploads.add('a', 5, part(1), 0), false, 'a part that is not the next one');
  assert.equal(uploads.add('b', 3, part(1), 0), false, 'a part of an upload not held here');
  assert.equal(uploads.add('a', 4, part(4), 0), true);
  assert.equal(uploads.take('a', 9), null, 'the wrong size');
  assert.equal(uploads.take('a', 8), null, 'and it is gone once asked for');

  assert.equal(uploads.add('a', 0, part(6), 0), true);
  assert.throws(() => uploads.add('b', 0, part(6), 1000), /taking other large files/, 'an upload still arriving keeps its room');
  assert.equal(uploads.add('b', 0, part(6), 61_001), true, 'a stalled one gives way');
  assert.equal(uploads.add('a', 6, part(1), 61_002), false, 'and its device starts again');
  assert.throws(() => uploads.add('c', 0, part(11), 61_003), /bigger than/);

  assert.equal(uploads.add('d', 0, part(2), 100_000), true);
  assert.equal(uploads.add('d', 2, part(2), 100_000 + 10 * 60_000 + 1), false, 'dropped after ten idle minutes');

  assert.equal(uploads.add('dev1 x', 0, part(2), 900_000_000), true);
  uploads.drop('dev1 ');
  assert.equal(uploads.take('dev1 x', 2), null, 'a removed device leaves nothing waiting');
  assert.equal(uploads.add('e', 0, part(3), 900_000_000), true);
  assert.deepEqual([...uploads.take('e', 3)!], [0, 0, 0]);
});

test('a device starts an upload again when the home computer lost its parts, and gives up after three tries', async () => {
  const bytes = patterned(9 * MB);
  const ops: string[] = [];
  let commits = 0;
  const rev = await writeWhole(
    async (op) => {
      ops.push(String(op.op));
      if (op.op === 'write') return ++commits === 1 ? { again: true } : { rev: 'r2' };
      return {};
    },
    'f',
    bytes,
    null,
    1,
  );
  assert.equal(rev, 'r2');
  assert.deepEqual(ops, ['writePart', 'writePart', 'writePart', 'write', 'writePart', 'writePart', 'writePart', 'write']);
  await assert.rejects(writeWhole(async () => ({ again: true }), 'f', bytes, null, 1), /lost the parts/);
});

test('a home computer from before parts gets a big file in one message, and its whole answer is read as before', async () => {
  const bytes = patterned(5 * MB);
  const ops: Record<string, unknown>[] = [];
  const rev = await writeWhole(
    async (op) => {
      ops.push(op);
      if (op.op === 'writePart') throw new SyncError('http', 'home computer: unknown request writePart');
      return { rev: 'old' };
    },
    'f',
    bytes,
    'r0',
    5,
  );
  assert.equal(rev, 'old');
  assert.deepEqual(ops.map((o) => o.op), ['writePart', 'write']);
  assert.equal(ops[1]!.ifRev, 'r0');
  assert.equal(Buffer.from(String(ops[1]!.body), 'base64').length, bytes.length);
  // Any other refusal of a part is the device's to hear.
  await assert.rejects(writeWhole(async () => Promise.reject(new SyncError('http', 'home computer: the disk is full')), 'f', bytes, null, 1), /disk is full/);

  const whole = await readWhole(async (op) => (op.op === 'read' ? { rev: 'r', modifiedAt: 3, body: Buffer.from(bytes).toString('base64') } : Promise.reject(new Error('unexpected'))), 'f');
  assert.ok(whole && equal(whole.bytes, bytes));
});

test('a part answer is never bigger than a part, whatever the device asks for', async (t) => {
  const files = await folder(t);
  const host: HomeHost = createHomeHost({ files, kv: memoryKv() });
  const relay = fakeRelay();
  const connection = connectHomeRelay(host, { token: async () => 'tok', webSocket: relay.webSocket });
  t.after(() => connection.close());
  const { credentialFromInvite, newTransport } = await import('../src/home.js');
  const transport = newTransport({ fetch: unreachable, webSocket: relay.webSocket, direct: false });
  const { credential, secret } = await credentialFromInvite(await host.invite({ urls: [] }));
  await transport.call(credential, { op: 'pair', secret });
  await files.write('f', patterned(12 * MB), null, 1);
  const head = await transport.call(credential, { op: 'read', name: 'f', max: 100 * MB });
  assert.equal(Buffer.from(String(head.body), 'base64').length, PART_BYTES);
  assert.equal(head.size, 12 * MB);
  const part = await transport.call(credential, { op: 'readPart', name: 'f', rev: head.rev, start: 0, end: 12 * MB });
  assert.equal(Buffer.from(String(part.body), 'base64').length, PART_BYTES);
  assert.deepEqual(await transport.call(credential, { op: 'readPart', name: 'f', rev: 'other', start: 0, end: 10 }).then((r) => r.changed), true);
  // A device on a release before parts asks without `max` and is told as before.
  await assert.rejects(transport.call(credential, { op: 'read', name: 'f' }), /too big to send through the relay/);
  const small = await transport.call(credential, { op: 'read', name: 'f', max: 10 });
  assert.equal(Buffer.from(String(small.body), 'base64').length, 10);
  transport.close(credential);
  allPassed(relay);
});

test('partner computers that reach each other only through the relay mirror a big file both ways', async (t) => {
  const aFiles = await folder(t);
  const bFiles = await folder(t);
  const a = createHomeHost({ files: aFiles, kv: memoryKv() });
  const b = createHomeHost({ files: bFiles, kv: memoryKv() });
  const relay = fakeRelay();
  const aRelay = connectHomeRelay(a, { token: async () => 'tok', webSocket: relay.webSocket });
  t.after(() => aRelay.close());
  const reach = { fetch: unreachable, webSocket: relay.webSocket, direct: false as const };
  await b.joinPartner(await a.invite({ urls: [], partner: true }), reach);
  const mirror = await b.mirror({ ...reach, watchMs: 200 });
  t.after(() => mirror.stop());
  const fromA = patterned(9 * MB, 1);
  const fromB = patterned(10 * MB, 2);
  await aFiles.write('from-a', fromA, null, 1);
  await bFiles.write('from-b', fromB, null, 2);
  await mirror.sync();
  assert.ok(equal((await bFiles.read('from-a'))!.bytes, fromA));
  assert.ok(equal((await aFiles.read('from-b'))!.bytes, fromB));
  allPassed(relay);
});

test('an upload belongs to the device that sent its parts, and goes when that device is removed', async (t) => {
  const files = await folder(t);
  const host: HomeHost = createHomeHost({ files, kv: memoryKv() });
  const relay = fakeRelay();
  const connection = connectHomeRelay(host, { token: async () => 'tok', webSocket: relay.webSocket });
  t.after(() => connection.close());
  const { credentialFromInvite, newTransport } = await import('../src/home.js');
  const pairOne = async () => {
    const transport = newTransport({ fetch: unreachable, webSocket: relay.webSocket, direct: false });
    const { credential, secret } = await credentialFromInvite(await host.invite({ urls: [] }));
    await transport.call(credential, { op: 'pair', secret });
    return { transport, credential: transport.current(credential) };
  };
  const one = await pairOne();
  const two = await pairOne();
  const part = Buffer.from(patterned(1000)).toString('base64');
  assert.deepEqual(await one.transport.call(one.credential, { op: 'writePart', upload: 'same-id', at: 0, body: part }).then((r) => r.again), undefined);
  // The other device names the same upload: it neither finishes it nor adds to it.
  assert.equal((await two.transport.call(two.credential, { op: 'write', name: 'theirs', upload: 'same-id', size: 1000, ifRev: null, modifiedAt: 1 })).again, true);
  assert.equal((await two.transport.call(two.credential, { op: 'writePart', upload: 'same-id', at: 1000, body: part })).again, true);
  assert.equal(await files.read('theirs'), null);
  assert.equal(typeof (await one.transport.call(one.credential, { op: 'write', name: 'mine', upload: 'same-id', size: 1000, ifRev: null, modifiedAt: 1 })).rev, 'string');

  // Parts held for a device are dropped with it: paired again under the same identity, it starts over.
  await one.transport.call(one.credential, { op: 'writePart', upload: 'left-behind', at: 0, body: part });
  const [first] = await host.devices();
  await host.removeDevice(first!.id);
  await assert.rejects(one.transport.call(one.credential, { op: 'writePart', upload: 'left-behind', at: 1000, body: part }), /not paired/);
});

test('a home computer that states its formats without parts is sent the file whole, and one that refuses the request by its newer wording too', async () => {
  const bytes = patterned(5 * MB);
  const said: string[] = [];
  await writeWhole(
    async (op) => {
      said.push(String(op.op));
      return { rev: 'r' };
    },
    'f',
    bytes,
    null,
    1,
    () => false,
  );
  assert.deepEqual(said, ['write'], 'never asked for a part');

  const unsure: string[] = [];
  const rev = await writeWhole(
    async (op) => {
      unsure.push(String(op.op));
      if (op.op === 'writePart') throw new SyncError('update-needed', 'home computer: this home computer runs keepwell 0.8.0, which does not know the request "writePart": update the app on the home computer');
      return { rev: 'whole' };
    },
    'f',
    bytes,
    null,
    1,
  );
  assert.equal(rev, 'whole');
  assert.deepEqual(unsure, ['writePart', 'write']);

  const parts: string[] = [];
  await writeWhole(
    async (op) => {
      parts.push(String(op.op));
      return op.op === 'write' ? { rev: 'r' } : {};
    },
    'f',
    bytes,
    null,
    1,
    () => true,
  );
  assert.deepEqual(parts, ['writePart', 'writePart', 'write']);
});
