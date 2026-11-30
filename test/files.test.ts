/** keepwell Files: chunked sealed versions, resumable uploads, range reads, and every way a store could tamper. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, fileKeyId, memoryKeyStore, memorySyncProvider, pool, readFileVersion, tiamat } from '../src/index.js';
import type { SyncKv, SyncProvider } from '../src/index.js';
import { readFileSync } from 'node:fs';
import { tiamatServer } from './tiamatServer.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;

async function device(provider: SyncProvider) {
  const sync = createSync({ provider, kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

const KIB = 1024;
const CHUNK = 64 * KIB;
const FILE = '0123456789abcdef0123456789abcdef';
const key = () => crypto.getRandomValues(new Uint8Array(32));
// Not random, so a wrong offset reads as wrong bytes rather than as other noise.
const content = (n: number, seed = 1) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 7 + (i >> 8)) & 0xff);
const fileNames = (p: ReturnType<typeof memorySyncProvider>) => [...p.files.keys()].filter((n) => n.startsWith('files/')).sort();

/** A memory provider that counts writes and can fail the next few. */
function counting() {
  const mem = memorySyncProvider();
  const state = { writes: 0, reads: 0, failAfter: Number.POSITIVE_INFINITY };
  const provider: SyncProvider = {
    ...mem,
    read: (t, n) => {
      state.reads++;
      return mem.read(t, n);
    },
    write: (t, n, b, r, at) => {
      if (state.writes >= state.failAfter) return Promise.reject(new SyncError('http', 'network down', 503));
      state.writes++;
      return mem.write(t, n, b, r, at);
    },
  };
  return { provider, mem, state };
}

test('a file version is written in sealed chunks and an index, and reads back whole', async () => {
  const p = memorySyncProvider();
  const sync = await device(p);
  const k = key();
  const data = content(5 * CHUNK + 1234);
  const progress: number[] = [];
  const v = await sync.uploadFileVersion(FILE, k, data, { chunkBytes: CHUNK, onProgress: (x) => progress.push(x.doneChunks) });
  assert.equal(v.size, data.length);
  assert.equal(v.chunks, 6);
  assert.equal(v.chunkBytes, CHUNK);
  assert.deepEqual(progress, [1, 2, 3, 4, 5, 6]);
  const names = fileNames(p);
  assert.equal(names.length, 7);
  assert.ok(names.every((n) => new RegExp(`^files/${FILE}/${v.version}/(index|\\d\\.[0-9a-f]{32})$`).test(n)), names.join(' '));
  const stored = [...p.files.values()].map((f) => Buffer.from(f.bytes));
  assert.ok(!stored.some((b) => b.includes(Buffer.from(data.subarray(1000, 1064)))), 'no chunk holds plaintext');
  assert.deepEqual(await sync.readFileVersion(FILE, k, v.version), data);
  assert.deepEqual(await sync.fileVersionInfo(FILE, k, v.version), v);
  assert.deepEqual(await sync.listFiles(), [FILE]);
  assert.deepEqual(await sync.listFileVersions(FILE), [{ version: v.version, complete: true }]);
  assert.deepEqual(await sync.pull(), [], 'file chunks are never documents');
});

test('a range read fetches only the chunks it covers', async () => {
  const { provider, state } = counting();
  const sync = await device(provider);
  const k = key();
  const data = content(10 * CHUNK);
  const v = await sync.uploadFileVersion(FILE, k, data, { chunkBytes: CHUNK });
  state.reads = 0;
  const start = 3 * CHUNK + 100;
  const end = 4 * CHUNK + 50;
  assert.deepEqual(await sync.readFileVersion(FILE, k, v.version, { start, end }), data.subarray(start, end));
  assert.equal(state.reads, 3, 'the index and two chunks');
  assert.deepEqual(await sync.readFileVersion(FILE, k, v.version, { start: data.length - 10, end: data.length + 500 }), data.subarray(data.length - 10));
  assert.equal((await sync.readFileVersion(FILE, k, v.version, { start: 5, end: 5 }))?.length, 0);
});

test('an empty file and a file of exactly whole chunks round-trip', async () => {
  const sync = await device(memorySyncProvider());
  const k = key();
  const empty = await sync.uploadFileVersion(FILE, k, new Uint8Array());
  assert.equal(empty.chunks, 0);
  assert.deepEqual(await sync.readFileVersion(FILE, k, empty.version), new Uint8Array());
  const whole = content(3 * CHUNK);
  const v = await sync.uploadFileVersion(FILE, k, whole, { chunkBytes: CHUNK });
  assert.equal(v.chunks, 3);
  assert.deepEqual(await sync.readFileVersion(FILE, k, v.version), whole);
});

test('a Blob source is read a chunk at a time', async () => {
  const sync = await device(memorySyncProvider());
  const k = key();
  const data = content(4 * CHUNK + 7);
  let sliced = 0;
  class Spy extends Blob {
    override slice(start?: number, end?: number) {
      sliced++;
      return super.slice(start, end);
    }
  }
  const spy = new Spy([data]);
  const v = await sync.uploadFileVersion(FILE, k, spy, { chunkBytes: CHUNK });
  assert.equal(sliced, 5);
  assert.deepEqual(await sync.readFileVersion(FILE, k, v.version), data);
});

test('an interrupted upload resumes, sending only the chunks the store lacks', async () => {
  const { provider, mem, state } = counting();
  const sync = await device(provider);
  const k = key();
  const data = content(8 * CHUNK + 5);
  let saved = '';
  state.failAfter = 4;
  await assert.rejects(sync.uploadFileVersion(FILE, k, data, { chunkBytes: CHUNK, onVersion: (v) => (saved = v) }), isCode('http'));
  assert.match(saved, /^[0-9a-f]{32}$/);
  assert.deepEqual(await sync.listFileVersions(FILE), [{ version: saved, complete: false }]);
  assert.equal(await sync.fileVersionInfo(FILE, k, saved), null, 'no index until every chunk is stored');
  const before = fileNames(mem).length;
  assert.equal(before, 4);

  state.failAfter = Number.POSITIVE_INFINITY;
  state.writes = 0;
  let firstProgress = -1;
  const v = await sync.uploadFileVersion(FILE, k, data, { chunkBytes: CHUNK, version: saved, onProgress: (x) => (firstProgress < 0 ? (firstProgress = x.doneChunks) : 0) });
  assert.equal(v.version, saved);
  assert.equal(state.writes, 9 - 4 + 1, 'the five missing chunks and the index');
  assert.deepEqual(await sync.readFileVersion(FILE, k, saved), data);
  state.writes = 0;
  assert.deepEqual(await sync.uploadFileVersion(FILE, k, data, { version: saved }), v, 'a complete version resolves as it is');
  assert.equal(state.writes, 0);
});

test('a resume with changed content replaces the stale chunks rather than mixing them in', async () => {
  const { provider, mem, state } = counting();
  const sync = await device(provider);
  const k = key();
  const old = content(4 * CHUNK, 1);
  state.failAfter = 3;
  const version = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  await assert.rejects(sync.uploadFileVersion(FILE, k, old, { chunkBytes: CHUNK, version }));
  state.failAfter = Number.POSITIVE_INFINITY;
  const changed = content(4 * CHUNK, 1);
  changed[CHUNK + 3] = (changed[CHUNK + 3] as number) ^ 0xff;
  await sync.uploadFileVersion(FILE, k, changed, { chunkBytes: CHUNK, version });
  assert.deepEqual(await sync.readFileVersion(FILE, k, version), changed);
  assert.equal(fileNames(mem).length, 5, 'four chunks and the index, the stale chunk gone');
});

test('an abort stops between chunks and leaves the stored ones for a resume', async () => {
  const p = memorySyncProvider();
  const sync = await device(p);
  const k = key();
  const controller = new AbortController();
  const data = content(10 * CHUNK);
  let version = '';
  await assert.rejects(
    sync.uploadFileVersion(FILE, k, data, { chunkBytes: CHUNK, signal: controller.signal, onVersion: (v) => (version = v), onProgress: (x) => x.doneChunks >= 2 && controller.abort() }),
    (e: unknown) => e instanceof Error && e.name === 'AbortError',
  );
  const stopped = fileNames(p).length;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fileNames(p).length, stopped, 'nothing lands after the abort');
  assert.ok(stopped < 10, `${stopped} of 10 chunks stored`);
  const v = await sync.uploadFileVersion(FILE, k, data, { chunkBytes: CHUNK, version });
  assert.deepEqual(await sync.readFileVersion(FILE, k, v.version), data);
});

test('the store cannot swap, reorder, cut or move chunks, and a wrong key opens nothing', async () => {
  const p = memorySyncProvider();
  const sync = await device(p);
  const k = key();
  const data = content(3 * CHUNK + 10);
  const v = await sync.uploadFileVersion(FILE, k, data, { chunkBytes: CHUNK });
  const files = p.files as Map<string, { rev: string; modifiedAt: number; bytes: Uint8Array }>;
  const chunk = (n: number) => fileNames(p).find((name) => name.startsWith(`files/${FILE}/${v.version}/${n}.`)) as string;

  await assert.rejects(sync.readFileVersion(FILE, key(), v.version), isCode('unreadable'));

  const [c0, c1] = [files.get(chunk(0)), files.get(chunk(1))] as { rev: string; modifiedAt: number; bytes: Uint8Array }[];
  files.set(chunk(0), c1 as never);
  files.set(chunk(1), c0 as never);
  await assert.rejects(sync.readFileVersion(FILE, k, v.version), isCode('unreadable'), 'swapped chunks');
  files.set(chunk(0), c0 as never);
  files.set(chunk(1), c1 as never);

  const damaged = { ...(c1 as { rev: string; modifiedAt: number; bytes: Uint8Array }), bytes: (c1 as { bytes: Uint8Array }).bytes.slice() };
  damaged.bytes[40] = (damaged.bytes[40] as number) ^ 1;
  files.set(chunk(1), damaged as never);
  await assert.rejects(sync.readFileVersion(FILE, k, v.version, { start: CHUNK, end: CHUNK + 1 }), isCode('unreadable'), 'a flipped bit');
  assert.deepEqual(await sync.readFileVersion(FILE, k, v.version, { start: 0, end: 10 }), data.subarray(0, 10), 'other chunks still read');
  files.set(chunk(1), c1 as never);

  files.delete(chunk(3));
  await assert.rejects(sync.readFileVersion(FILE, k, v.version), isCode('unreadable'), 'a missing last chunk');

  // The same chunks under another file id do not open.
  const other = 'fedcba9876543210fedcba9876543210';
  for (const name of fileNames(p)) files.set(name.replace(FILE, other), files.get(name) as never);
  await assert.rejects(sync.readFileVersion(other, k, v.version), isCode('unreadable'));
});

test('a reader other than the Sync, such as a share, reads the same version', async () => {
  const p = memorySyncProvider();
  const sync = await device(p);
  const k = key();
  const data = content(2 * CHUNK + 99);
  const v = await sync.uploadFileVersion(FILE, k, data, { chunkBytes: CHUNK });
  const asked: string[] = [];
  const read = async (name: string) => {
    asked.push(name);
    return p.files.get(`files/${FILE}/${name}`)?.bytes ?? null;
  };
  assert.deepEqual(await readFileVersion(read, FILE, k, v.version, { start: CHUNK, end: CHUNK + 4 }), data.subarray(CHUNK, CHUNK + 4));
  assert.ok(asked.every((n) => n.startsWith(`${v.version}/`)), asked.join(' '));
  assert.match(await fileKeyId(k), /^[0-9a-f]{32}$/);
  assert.notEqual(await fileKeyId(k), await fileKeyId(key()));
});

test('removing a version deletes its index first, then every chunk', async () => {
  const p = memorySyncProvider();
  const sync = await device(p);
  const k = key();
  const a = await sync.uploadFileVersion(FILE, k, content(2 * CHUNK), { chunkBytes: CHUNK });
  const b = await sync.uploadFileVersion(FILE, k, content(CHUNK, 2), { chunkBytes: CHUNK });
  await sync.removeFileVersion(FILE, a.version);
  assert.deepEqual(await sync.listFileVersions(FILE), [{ version: b.version, complete: true }]);
  assert.ok(fileNames(p).every((n) => n.includes(b.version)));
  await sync.removeFileVersion(FILE, a.version);
});

test('ids and keys are checked', async () => {
  const sync = await device(memorySyncProvider());
  await assert.rejects(sync.uploadFileVersion('../x', key(), new Uint8Array(1)), isCode('invalid-name'));
  await assert.rejects(sync.uploadFileVersion(FILE, key(), new Uint8Array(1), { version: 'ABC' }), isCode('invalid-name'));
  await assert.rejects(sync.uploadFileVersion(FILE, new Uint8Array(16), new Uint8Array(1)), TypeError);
  await assert.rejects(sync.uploadFileVersion(FILE, key(), new Uint8Array(1), { chunkBytes: 100 }), TypeError);
  await assert.rejects(sync.readFileVersion(FILE, key(), 'nope'), isCode('invalid-name'));
});

test('on Tiamat Drive a file larger than one object fits, its folder in the clear and only random ids showing', async () => {
  const server = tiamatServer();
  const sync = createSync({ provider: tiamat({ clientId: 'player', folder: 'player', fetch: server.fetch }), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: server.fetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  await sync.setUpAccountKey('Mac');
  await sync.push({ name: 'notes', text: 'hello', updatedAt: 1_767_225_600_000 });
  const k = key();
  const data = content(26 * 1024 * 1024 + 3);
  const v = await sync.uploadFileVersion(FILE, k, data);
  assert.equal(v.chunks, 7);
  const clear = [...server.objects.keys()].filter((n) => n.startsWith('files/'));
  assert.equal(clear.length, 8);
  assert.ok([...server.objects.keys()].every((n) => n.startsWith('files/') || n.startsWith('keys/') || !n.includes('notes')), 'documents stay sealed');
  assert.ok([...server.objects.values()].every((o) => o.bytes.length <= 25 * 1024 * 1024));
  assert.deepEqual(await sync.readFileVersion(FILE, k, v.version, { start: data.length - 100 }), data.subarray(data.length - 100));
  assert.deepEqual(await sync.pull(), [], 'file objects are never read as documents');
});

test('on a pool a file spreads chunk by chunk across the drives', async () => {
  const drives = ['home', 'b', 'c'].map((id) => ({ ...memorySyncProvider(), id }));
  const make = () => pool({ drives: drives.map((provider) => ({ provider, token: async () => 't', limitBytes: 3 * CHUNK + 4 * KIB })), smallFileBytes: 10 });
  const sync = createSync({ provider: make(), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb' });
  await sync.signInWithCode('');
  await sync.setUpAccountKey('Mac');
  const k = key();
  const data = content(6 * CHUNK);
  const v = await sync.uploadFileVersion(FILE, k, data, { chunkBytes: CHUNK });
  const holding = drives.filter((d) => [...d.files.keys()].some((n) => n.startsWith('files/'))).length;
  assert.ok(holding >= 2, `chunks on ${holding} drive(s)`);
  assert.deepEqual(await sync.readFileVersion(FILE, k, v.version), data);
});

// The format rebuilt from SPEC.md "Files" with WebCrypto alone, so a change to the info strings, the field order of
// the associated data or the tag input fails here even when upload and read change together.
interface Vector {
  fileKey: string;
  fileId: string;
  version: string;
  size: number;
  chunkSize: number;
  keyId: string;
  tags: string[];
}
const vector = JSON.parse(readFileSync(new URL('./vectors/files.json', import.meta.url), 'utf8')) as Vector;
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => Number.parseInt(x, 16));
const enc = new TextEncoder();
const macFields = (...parts: (string | number)[]) => {
  const e = parts.map((x) => enc.encode(String(x)));
  const out = new Uint8Array(e.reduce((n, b) => n + 4 + b.length, 0));
  const view = new DataView(out.buffer);
  let at = 0;
  for (const b of e) {
    view.setUint32(at, b.length);
    out.set(b, at + 4);
    at += 4 + b.length;
  }
  return out;
};
async function specChunkKey(fileKey: Uint8Array) {
  const ikm = await crypto.subtle.importKey('raw', new Uint8Array(fileKey), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: enc.encode('keepwell file v1 chunk') }, ikm, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}
async function specSeal(key: CryptoKey, plain: Uint8Array, aad: Uint8Array) {
  const iv = new Uint8Array(12).fill(9);
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new Uint8Array(aad) }, key, new Uint8Array(plain)));
  return Uint8Array.from([1, ...iv, ...box]);
}
const vectorPlain = () => Uint8Array.from({ length: vector.size }, (_, i) => (i * 7) & 0xff);
/** The vector's version sealed by the spec, with an override for the associated data of chunk `n`. */
async function specVersion(chunkAad?: (n: number, last: number) => (string | number)[]) {
  const key = await specChunkKey(fromHex(vector.fileKey));
  const plain = vectorPlain();
  const { fileId, version, keyId, chunkSize, tags, size } = vector;
  const files = new Map<string, Uint8Array>();
  for (let n = 0; n < tags.length; n++) {
    const last = n === tags.length - 1 ? 1 : 0;
    const aad = chunkAad?.(n, last) ?? ['chunk', fileId, keyId, version, n, last];
    files.set(`${version}/${n}.${tags[n]}`, await specSeal(key, plain.subarray(n * chunkSize, (n + 1) * chunkSize), macFields(...aad)));
  }
  const index = enc.encode(JSON.stringify({ v: 1, size, chunkSize, chunks: tags }));
  files.set(`${version}/index`, await specSeal(key, index, macFields('index', fileId, keyId, version)));
  return async (name: string) => files.get(name) ?? null;
}

test('the vector: key id, chunk names and envelopes match SPEC.md, built without keepwell', async () => {
  const k = fromHex(vector.fileKey);
  assert.equal(await fileKeyId(k), vector.keyId);
  assert.deepEqual(await readFileVersion(await specVersion(), vector.fileId, k, vector.version), vectorPlain());

  const p = memorySyncProvider();
  const sync = await device(p);
  await sync.uploadFileVersion(vector.fileId, k, vectorPlain(), { chunkBytes: vector.chunkSize, version: vector.version });
  const prefix = `files/${vector.fileId}/${vector.version}/`;
  assert.deepEqual(fileNames(p), [...vector.tags.map((t, n) => `${prefix}${n}.${t}`), `${prefix}index`].sort());
  const key = await specChunkKey(k);
  const last = p.files.get(`${prefix}1.${vector.tags[1]}`)?.bytes as Uint8Array;
  const opened = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: last.slice(1, 13), additionalData: macFields('chunk', vector.fileId, vector.keyId, vector.version, 1, 1) }, key, last.slice(13));
  assert.deepEqual(new Uint8Array(opened), vectorPlain().subarray(vector.chunkSize));
});

test('a chunk bound to another version, file, position or last flag does not open', async () => {
  const k = fromHex(vector.fileKey);
  const { fileId, version, keyId } = vector;
  const other = '0123456789abcdef0123456789abcdef';
  const bad: [string, (n: number, last: number) => (string | number)[]][] = [
    ['version', (n, last) => ['chunk', fileId, keyId, other, n, last]],
    ['file id', (n, last) => ['chunk', other, keyId, version, n, last]],
    ['key id', (n, last) => ['chunk', fileId, other, version, n, last]],
    ['position', (n, last) => ['chunk', fileId, keyId, version, n + 1, last]],
    ['last flag', (n, last) => ['chunk', fileId, keyId, version, n, 1 - last]],
  ];
  for (const [what, aad] of bad) await assert.rejects(readFileVersion(await specVersion(aad), fileId, k, version), isCode('unreadable'), what);
});

test('an old chunk that opens at the same position is still refused: the index names its tag', async () => {
  const { provider, mem, state } = counting();
  const sync = await device(provider);
  const k = key();
  const version = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  state.failAfter = 2;
  await assert.rejects(sync.uploadFileVersion(FILE, k, content(3 * CHUNK, 1), { chunkBytes: CHUNK, version }));
  const files = mem.files as Map<string, { rev: string; modifiedAt: number; bytes: Uint8Array }>;
  const stale = new Map([...files].filter(([n]) => n.startsWith('files/')));
  state.failAfter = Number.POSITIVE_INFINITY;
  const changed = content(3 * CHUNK, 2);
  await sync.uploadFileVersion(FILE, k, changed, { chunkBytes: CHUNK, version });
  // Chunks go up several at once, so which positions the failed try stored varies; any one of them will do.
  const [oldName, oldFile] = [...stale].find(([n]) => n.includes(`/${version}/`)) as [string, { rev: string; modifiedAt: number; bytes: Uint8Array }];
  const position = Number(oldName.slice(oldName.lastIndexOf('/') + 1).split('.')[0]);
  const newName = fileNames(mem).find((n) => n.includes(`/${version}/${position}.`)) as string;
  assert.notEqual(oldName, newName);
  files.set(newName, oldFile);
  await assert.rejects(sync.readFileVersion(FILE, k, version, { start: position * CHUNK, end: position * CHUNK + 10 }), isCode('unreadable'));
});

test('a complete version given other content of the same size is a conflict', async () => {
  const sync = await device(memorySyncProvider());
  const k = key();
  const a = content(2 * CHUNK, 1);
  const v = await sync.uploadFileVersion(FILE, k, a, { chunkBytes: CHUNK });
  const b = a.slice();
  b[CHUNK + 5] = (b[CHUNK + 5] as number) ^ 1;
  await assert.rejects(sync.uploadFileVersion(FILE, k, b, { version: v.version }), isCode('conflict'));
  await assert.rejects(sync.uploadFileVersion(FILE, k, content(CHUNK), { version: v.version }), isCode('conflict'));
});

test('a failed upload writes nothing after it rejects', async () => {
  const mem = memorySyncProvider();
  let writes = 0;
  const provider: SyncProvider = {
    ...mem,
    write: async (t, n, b, r, at) => {
      if (++writes === 2) throw new SyncError('http', 'server error', 500);
      await new Promise((resolve) => setTimeout(resolve, 2));
      return mem.write(t, n, b, r, at);
    },
  };
  const sync = await device(provider);
  let progressAfter = 0;
  let rejected = false;
  await assert.rejects(
    sync.uploadFileVersion(FILE, key(), content(20 * CHUNK), { chunkBytes: CHUNK, onProgress: () => void (rejected && progressAfter++) }).finally(() => (rejected = true)),
    isCode('http'),
  );
  const atReject = fileNames(mem).length;
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(fileNames(mem).length, atReject, 'no chunk lands after the rejection');
  assert.ok(atReject <= 3, `${atReject} chunks stored`);
  assert.equal(progressAfter, 0);
});
