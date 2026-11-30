/** keepwell streams: per-device chunks, snapshots that replace them, the encrypted variant and the spec vectors. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SYNC_MAX_STREAM_NAME, SyncError, createSync, dropbox, memorySyncProvider } from '../src/index.js';
import type { SyncChunk, SyncKv, SyncProvider } from '../src/index.js';
import { seal, streamKeys } from '../src/streams.js';

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;

async function device(provider: SyncProvider, id?: string, clock = { t: 1_000_000 }) {
  const kv = memoryKv();
  if (id) kv.map.set(`sync:${provider.id}:device`, id);
  const sync = createSync({ provider, kv, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

const bytes = (s: string) => new TextEncoder().encode(s);
const str = (b: Uint8Array | null | undefined) => (b ? new TextDecoder().decode(b) : null);
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => Number.parseInt(x, 16));
const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const streamFiles = (provider: ReturnType<typeof memorySyncProvider>) => [...provider.files.keys()].filter((n) => n.startsWith('streams/')).sort();
const byContent = async (sync: Awaited<ReturnType<typeof device>>, chunks: SyncChunk[], options?: { key?: Uint8Array }) =>
  (await sync.readChunks(chunks, options)).map(str).sort();

interface Vectors {
  key: string;
  nonce: string;
  device: string;
  folders: { stream: string; device: string; folder: string }[];
  chunks: { stream: string; kind: 'incremental' | 'snapshot'; content: string; plainHash: string; keyedHash: string; envelope: string; unboundEnvelope: string }[];
}
const vectors = JSON.parse(readFileSync(new URL('./vectors/streams.json', import.meta.url), 'utf8')) as Vectors;

test('each device appends to its own folder, and every device reads every chunk', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, 'devA');
  const b = await device(provider, 'devB');
  const [one] = await a.appendChunks('history', [bytes('a1\n')]);
  await b.appendChunks('history', [bytes('b1\n'), bytes('b2\n')]);
  assert.equal(one?.device, 'deva');
  assert.ok(streamFiles(provider).every((n) => /^streams\/history\/dev[ab]\/incremental\/[0-9a-f]{64}$/.test(n)), streamFiles(provider).join(' '));
  const listed = await b.listChunks('history');
  assert.equal(listed.length, 3);
  assert.deepEqual(await byContent(b, listed), ['a1\n', 'b1\n', 'b2\n']);
  assert.deepEqual(await a.listChunks('other'), [], 'another stream is apart');
  assert.deepEqual(await a.pull(), [], 'stream files are never documents');
});

test('the same content appended twice is one chunk', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, 'devA');
  const first = await a.appendChunks('history', [bytes('x'), bytes('x')]);
  const again = await a.appendChunks('history', [bytes('x')]);
  assert.equal(first.length, 1);
  assert.equal(again[0]?.hash, first[0]?.hash);
  assert.equal(streamFiles(provider).length, 1);
});

test('a snapshot replaces only the chunks it was given, from any device', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, 'devA');
  const b = await device(provider, 'devB');
  await a.appendChunks('history', [bytes('a1\n')]);
  await b.appendChunks('history', [bytes('b1\n')]);
  const loaded = await a.listChunks('history');
  // Appended after A listed, so A's snapshot does not hold it.
  await b.appendChunks('history', [bytes('b2\n')]);
  const snap = await a.writeSnapshot('history', bytes('a1\nb1\n'), loaded);
  assert.equal(snap.kind, 'snapshot');
  const after = await b.listChunks('history');
  assert.deepEqual(after.map((c) => c.kind).sort(), ['incremental', 'snapshot']);
  assert.deepEqual(await byContent(b, after), ['a1\nb1\n', 'b2\n']);
  assert.deepEqual((await a.readChunks(loaded)).map(str), [null, null], 'a replaced chunk reads as gone');
});

test('a snapshot that replaces an earlier one, and one that equals it, keep exactly one', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, 'devA');
  await a.appendChunks('s', [bytes('1')]);
  const first = await a.writeSnapshot('s', bytes('1'), await a.listChunks('s'));
  await a.writeSnapshot('s', bytes('1'), await a.listChunks('s'));
  assert.deepEqual(await a.listChunks('s'), [first]);
  await a.appendChunks('s', [bytes('2')]);
  await a.writeSnapshot('s', bytes('12'), await a.listChunks('s'));
  assert.deepEqual(await byContent(a, await a.listChunks('s')), ['12']);
});

test('a snapshot that fails to save deletes nothing', async () => {
  const memory = memorySyncProvider();
  let refuse = false;
  const provider: SyncProvider = { ...memory, write: (...a) => (refuse ? Promise.reject(new SyncError('http', 'busy', 503)) : memory.write(...a)) };
  const a = await device(provider, 'devA');
  await a.appendChunks('s', [bytes('1')]);
  refuse = true;
  await assert.rejects(a.writeSnapshot('s', bytes('1'), await a.listChunks('s')), isCode('http'));
  assert.deepEqual(await byContent(a, await a.listChunks('s')), ['1']);
});

test('a snapshot refuses a chunk of another stream before writing anything', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, 'devA');
  const [other] = await a.appendChunks('other', [bytes('o')]);
  await assert.rejects(a.writeSnapshot('s', bytes('x'), [other as SyncChunk]), isCode('invalid-name'));
  assert.deepEqual(streamFiles(provider).length, 1);
});

test('files in a stream folder that are not chunks are not listed', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, 'devA');
  const [c] = await a.appendChunks('s', [bytes('1')]);
  const hash = c?.hash as string;
  for (const junk of [`streams/s/deva/other/${hash}`, 'streams/s/deva/incremental/not-a-hash', `streams/s/deva/incremental/${hash.toUpperCase()}`, `streams/s/deva/incremental/${hash}/x`, `streams/s/deva/${hash}`, `streams/s2/deva/incremental/${hash}`]) await provider.write('t', junk, bytes('1'), null, 1);
  assert.deepEqual(await a.listChunks('s'), [c]);
});

test('a damaged chunk is refused as unreadable, not handed over', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, 'devA');
  const [c] = await a.appendChunks('s', [bytes('good')]);
  const file = streamFiles(provider)[0] as string;
  await provider.write('t', file, bytes('evil'), provider.files.get(file)?.rev ?? null, 1);
  await assert.rejects(a.readChunks([c as SyncChunk]), isCode('unreadable'));
});

test('an encrypted stream hides content and content hashes, and opens only with its key', async () => {
  const provider = memorySyncProvider();
  const key = crypto.getRandomValues(new Uint8Array(32));
  const a = await device(provider, 'devA');
  const b = await device(provider, 'devB');
  const [c] = await a.appendChunks('locked', [bytes('secret history line')], { key });
  const file = streamFiles(provider)[0] as string;
  const stored = provider.files.get(file)?.bytes as Uint8Array;
  assert.ok(!Buffer.from(stored).includes('secret'), 'no plaintext in the folder');
  const plainHash = (await a.appendChunks('plain', [bytes('secret history line')]))[0]?.hash;
  assert.notEqual(c?.hash, plainHash, 'the name is keyed, not a plain hash an observer could match');
  const [listed] = await b.listChunks('locked');
  assert.equal(str((await b.readChunks([listed as SyncChunk], { key }))[0]), 'secret history line');
  await assert.rejects(b.readChunks([listed as SyncChunk], { key: crypto.getRandomValues(new Uint8Array(32)) }), isCode('unreadable'));
  await assert.rejects(b.readChunks([listed as SyncChunk]), isCode('unreadable'), 'read without the key');
});

test('every encrypted chunk gets its own nonce, under one key', async () => {
  const provider = memorySyncProvider();
  const key = crypto.getRandomValues(new Uint8Array(32));
  const a = await device(provider, 'devA');
  await a.appendChunks('one', [bytes('same'), ...Array.from({ length: 20 }, (_, i) => bytes(`line ${i}`))], { key });
  await a.appendChunks('two', [bytes('same')], { key });
  await a.writeSnapshot('three', bytes('same'), [], { key });
  const nonces = streamFiles(provider).map((n) => toHex((provider.files.get(n)?.bytes ?? new Uint8Array()).slice(4, 16)));
  assert.equal(nonces.length, 23);
  assert.equal(new Set(nonces).size, 23, 'a repeated nonce under one AES-GCM key leaks both plaintexts');
});

test('an encrypted chunk moved into another stream or kind fails to open', async () => {
  const provider = memorySyncProvider();
  const key = crypto.getRandomValues(new Uint8Array(32));
  const a = await device(provider, 'devA');
  const [c] = await a.appendChunks('one', [bytes('x')], { key });
  const from = streamFiles(provider)[0] as string;
  const body = provider.files.get(from)?.bytes as Uint8Array<ArrayBuffer>;
  for (const to of [from.replace('streams/one/', 'streams/two/'), from.replace('/incremental/', '/snapshot/')]) await provider.write('t', to, body, null, 1);
  const moved = (await a.listChunks('two'))[0] as SyncChunk;
  await assert.rejects(a.readChunks([moved], { key }), isCode('unreadable'));
  const asSnapshot = { ...(c as SyncChunk), kind: 'snapshot' as const };
  await assert.rejects(a.readChunks([asSnapshot], { key }), isCode('unreadable'));
});

test('a stream key must be 32 bytes, and a stream must have a name that fits', async () => {
  const a = await device(memorySyncProvider(), 'devA');
  await assert.rejects(a.appendChunks('s', [bytes('x')], { key: new Uint8Array(16) }), TypeError);
  await assert.rejects(a.appendChunks('', [bytes('x')]), isCode('invalid-name'));
  await assert.rejects(a.listChunks('x'.repeat(SYNC_MAX_STREAM_NAME + 1)), isCode('invalid-name'));
  await assert.rejects(a.listChunks('.'.repeat(43)), isCode('invalid-name'), 'each dot is three characters encoded');
  assert.deepEqual(await a.listChunks('x'.repeat(SYNC_MAX_STREAM_NAME)), []);
  await assert.rejects(a.appendChunks('\ud800', [bytes('x')]), isCode('invalid-name'));
});

test('signed out, a stream call rejects as signed-out', async () => {
  const sync = createSync({ provider: memorySyncProvider(), kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  await assert.rejects(sync.appendChunks('s', [bytes('x')]), isCode('signed-out'));
  await assert.rejects(sync.listChunks('s'), isCode('signed-out'));
});

test('a provider that batches gets every new chunk of one append in one call', async () => {
  const memory = memorySyncProvider();
  const batches: string[][] = [];
  let singles = 0;
  const provider: SyncProvider = {
    ...memory,
    write: (...a) => {
      singles++;
      return memory.write(...a);
    },
    async writeNew(token, files) {
      batches.push(files.map((f) => f.name));
      for (const f of files) await memory.write(token, f.name, f.bytes, null, f.modifiedAt).catch(() => undefined);
    },
  };
  const a = await device(provider, 'devA');
  await a.appendChunks('s', [bytes('1'), bytes('2'), bytes('3')]);
  assert.equal(batches.length, 1);
  assert.equal(batches[0]?.length, 3);
  assert.equal(singles, 0);
  assert.deepEqual(await byContent(a, await a.listChunks('s')), ['1', '2', '3']);
});

test('a listing whose folder names Dropbox lowercased still finds the stream', async () => {
  const memory = memorySyncProvider();
  const provider: SyncProvider = {
    ...memory,
    list: async (t) => (await memory.list(t)).map((e) => ({ ...e, name: e.name.replace(/^.*\//, (dirs) => dirs.toLowerCase()) })),
    read: (t, name) => memory.read(t, [...memory.files.keys()].find((k) => k.toLowerCase() === name.toLowerCase()) ?? name),
  };
  const a = await device(provider, 'DevA');
  await a.appendChunks('Work Notes', [bytes('w')]);
  const [c] = await a.listChunks('Work Notes');
  assert.equal(c?.device, 'deva');
  assert.equal(str((await a.readChunks([c as SyncChunk]))[0]), 'w');
});

test('stream folders, chunk names and envelopes match the spec vectors that ports test against', async () => {
  for (const v of vectors.folders) {
    const provider = memorySyncProvider();
    const a = await device(provider, v.device);
    await a.appendChunks(v.stream, [bytes('x')]);
    assert.ok(streamFiles(provider)[0]?.startsWith(v.folder), `${streamFiles(provider)[0]} is under ${v.folder}`);
  }
  const key = fromHex(vectors.key);
  const keys = await streamKeys(key);
  for (const v of vectors.chunks) {
    const plain = await device(memorySyncProvider(), 'dev1');
    assert.equal((await plain.appendChunks(v.stream, [bytes(v.content)]))[0]?.hash, v.plainHash);
    assert.equal((await plain.appendChunks(v.stream, [bytes(v.content)], { key }))[0]?.hash, v.keyedHash);
    assert.equal(toHex(await seal(keys, v.stream, v.kind, bytes(v.content), fromHex(vectors.nonce), vectors.device)), v.envelope);
    assert.equal(toHex(await seal(keys, v.stream, v.kind, bytes(v.content), fromHex(vectors.nonce))), v.unboundEnvelope);
    const folder = `streams/${encodeURIComponent(v.stream).replace(/[A-Z*._]/g, (m) => `%${m.charCodeAt(0).toString(16).toUpperCase()}`)}`;
    for (const envelope of [v.envelope, v.unboundEnvelope]) {
      // The vector's envelope, written where a port would write it, opens to the content.
      const provider = memorySyncProvider();
      const reader = await device(provider, 'dev1');
      const path = `${folder}/${vectors.device}/${v.kind}/${v.keyedHash}`;
      await provider.write('t', path, fromHex(envelope), null, 1);
      const [listed] = await reader.listChunks(v.stream);
      assert.equal(str((await reader.readChunks([listed as SyncChunk], { key }))[0]), v.content);
      // One flipped bit in the magic, the version or the tag, and it does not open.
      for (const at of [0, 3, fromHex(envelope).length - 1]) {
        const tampered = fromHex(envelope);
        tampered[at] = (tampered[at] as number) ^ 1;
        await provider.write('t', path, tampered, provider.files.get(path)?.rev ?? null, 1);
        // A version byte above the ones this build reads says a newer keepwell wrote the chunk; anything else is damage.
        const newer = at === 3 && (tampered[at] as number) > 2;
        await assert.rejects(reader.readChunks([listed as SyncChunk], { key }), isCode(newer ? 'update-needed' : 'unreadable'), `byte ${at} flipped`);
      }
    }
    // The bound envelope moved into another device's folder does not open there.
    const provider = memorySyncProvider();
    const reader = await device(provider, 'dev1');
    await provider.write('t', `${folder}/dev2/${v.kind}/${v.keyedHash}`, fromHex(v.envelope), null, 1);
    const [moved] = await reader.listChunks(v.stream);
    assert.equal(moved?.device, 'dev2');
    await assert.rejects(reader.readChunks([moved as SyncChunk], { key }), isCode('unreadable'));
  }
});

test('Dropbox commits a batch of new files with one finish_batch_v2 request', async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  let session = 0;
  const fetchFn = (async (url: string | URL | Request, init: RequestInit = {}) => {
    seen.push({ url: String(url), init });
    if (String(url).endsWith('/upload_session/start')) return Response.json({ session_id: `s${++session}` });
    const { entries } = JSON.parse(String(init.body)) as { entries: unknown[] };
    return Response.json({ entries: entries.map((_, i) => (i === 1 ? { '.tag': 'failure', failure: { '.tag': 'path', path: { '.tag': 'conflict', conflict: { '.tag': 'file' } } } } : { '.tag': 'success', rev: `r${i}` })) });
  }) as typeof fetch;
  const p = dropbox({ clientId: 'k', folder: 'tiamat-player', fetch: fetchFn });
  await p.writeNew?.('t', [
    { name: 'streams/s/d/incremental/aa', bytes: new Uint8Array([1, 2]), modifiedAt: 1_500 },
    { name: 'streams/s/d/incremental/bb', bytes: new Uint8Array([3]), modifiedAt: 1_500 },
  ]);
  assert.deepEqual(seen.map((s) => s.url.replace(/^https:\/\/[^/]+\/2\/files/, '')), ['/upload_session/start', '/upload_session/start', '/upload_session/finish_batch_v2']);
  assert.equal(JSON.parse(new Headers(seen[0]?.init.headers).get('dropbox-api-arg') ?? '').close, true);
  const { entries } = JSON.parse(String(seen[2]?.init.body)) as { entries: { cursor: { session_id: string; offset: number }; commit: { path: string; mode: string; autorename: boolean; client_modified: string } }[] };
  assert.deepEqual(entries[0]?.cursor, { session_id: 's1', offset: 2 });
  assert.deepEqual(entries[1]?.cursor, { session_id: 's2', offset: 1 });
  assert.equal(entries[0]?.commit.path, '/tiamat-player/streams/s/d/incremental/aa');
  assert.equal(entries[0]?.commit.mode, 'add');
  assert.equal(entries[0]?.commit.autorename, false);
  assert.equal(entries[0]?.commit.client_modified, '1970-01-01T00:00:01Z');
});

test('Dropbox reports a batch entry refused as too many writes as a busy failure', async () => {
  const fetchFn = (async (url: string | URL | Request) =>
    String(url).endsWith('/start') ? Response.json({ session_id: 's' }) : Response.json({ entries: [{ '.tag': 'failure', failure: { '.tag': 'too_many_write_operations' } }] })) as typeof fetch;
  await assert.rejects(
    dropbox({ clientId: 'k', fetch: fetchFn }).writeNew?.('t', [{ name: 'streams/s/d/incremental/aa', bytes: new Uint8Array([1]), modifiedAt: 0 }]) ?? Promise.resolve(),
    (e: unknown) => e instanceof SyncError && e.code === 'http' && e.status === 429,
  );
});

test('Dropbox splits more than 1000 new files into several commits', async () => {
  let finishes = 0;
  const fetchFn = (async (url: string | URL | Request, init: RequestInit = {}) => {
    if (String(url).endsWith('/start')) return Response.json({ session_id: 's' });
    finishes++;
    const { entries } = JSON.parse(String(init.body)) as { entries: unknown[] };
    assert.ok(entries.length <= 1000);
    return Response.json({ entries: entries.map(() => ({ '.tag': 'success', rev: 'r' })) });
  }) as typeof fetch;
  const files = Array.from({ length: 1001 }, (_, i) => ({ name: `streams/s/d/incremental/${i}`, bytes: new Uint8Array([1]), modifiedAt: 0 }));
  await dropbox({ clientId: 'k', fetch: fetchFn }).writeNew?.('t', files);
  assert.equal(finishes, 2);
});

test('a device id never holds _vti_, which SharePoint refuses in any name', async () => {
  const real = crypto.getRandomValues.bind(crypto);
  let first = true;
  // The first id drawn would read `_vti_AAAAAAAAAAA`.
  crypto.getRandomValues = (<T extends ArrayBufferView | null>(array: T): T => {
    if (first && array instanceof Uint8Array && array.length === 12) {
      first = false;
      array.set([254, 251, 98, 252]);
      return array;
    }
    return real(array as never) as T;
  }) as typeof crypto.getRandomValues;
  try {
    const provider = memorySyncProvider();
    const sync = createSync({ provider, kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch });
    const url = new URL(await sync.signInUrl());
    await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
    await sync.appendChunks('s', [bytes('x')]);
    assert.equal(first, false, 'the _vti_ id was drawn');
    assert.ok(streamFiles(provider).every((f) => !/_vti_/i.test(f)), streamFiles(provider).join());
  } finally {
    crypto.getRandomValues = real;
  }
});

test('listStreams and documents name every copy the folder holds, from every device, and nothing else', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, 'aaaa');
  const b = await device(provider, 'bbbb');
  await a.appendChunks('automerge:Doc One', [bytes('one')]);
  await b.writeSnapshot('Mixed.Case_name', bytes('snap'), []);
  await b.appendChunks('automerge:Doc One', [bytes('two')]);
  await a.push({ name: 'Notes.json', text: '{}' });
  await b.push({ name: 'gone.json', text: '{}' });
  await b.remove('gone.json');
  // Dropbox lists folder names in lowercase; the escapes still decode to the stream's own name. A file that is not a
  // chunk is no stream.
  const listed: SyncProvider = {
    ...provider,
    list: async (token) => [...(await provider.list(token)).map((e) => (e.name.startsWith('streams/') ? { ...e, name: e.name.toLowerCase() } : e)), { name: 'streams/not-a-chunk.txt', rev: 'x', modifiedAt: 1 }],
  };
  const c = await device(listed, 'cccc');
  assert.deepEqual((await c.listStreams()).sort(), ['Mixed.Case_name', 'automerge:Doc One'].sort());
  assert.deepEqual((await b.listStreams()).sort(), ['Mixed.Case_name', 'automerge:Doc One'].sort());
  assert.deepEqual((await a.documents()).sort(), ['Notes.json'], 'the README, tombstones, streams and a deleted document are left out');
});
