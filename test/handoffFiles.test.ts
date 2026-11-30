/** Handoff that carries files: the receiver reads them, the file key travels sealed, and a handoff without them is as before. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, handoff, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { Sync, SyncKv, SyncProvider } from '../src/index.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const bytes = (s: string) => new TextEncoder().encode(s);
const str = (b: Uint8Array) => new TextDecoder().decode(b);
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;

async function device(provider: SyncProvider, clock: { t: number }) {
  const sync = createSync({ provider, kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

async function pairedPair() {
  const provider = memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const a = await device(provider, clock);
  const b = await device(provider, clock);
  await a.setUpAccountKey('Mac');
  const { code } = await b.requestPairing('Phone');
  await a.approvePairing(code);
  assert.equal(await b.checkPairing(), 'paired');
  return { provider, clock, a, b };
}

// The stream key as SPEC.md gives it, so a test can read and write handoff chunks the way another keepwell version would.
async function streamKey(sync: Sync): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey('raw', new Uint8Array(await sync.accountKey()), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: bytes('keepwell handoff v1') }, base, 256));
}
async function headerOf(sync: Sync, stream: string): Promise<{ v: number; att?: unknown[] }> {
  const [chunk] = await sync.listChunks(stream);
  assert.ok(chunk);
  const [body] = await sync.readChunks([chunk], { key: await streamKey(sync) });
  assert.ok(body);
  const length = new DataView(body.buffer, body.byteOffset).getUint32(0);
  return JSON.parse(new TextDecoder().decode(body.subarray(4, 4 + length)));
}
async function rawChunk(sync: Sync, stream: string, header: object, payload: Uint8Array) {
  const head = bytes(JSON.stringify(header));
  const out = new Uint8Array(4 + head.length + payload.length);
  new DataView(out.buffer).setUint32(0, head.length);
  out.set(head, 4);
  out.set(payload, 4 + head.length);
  await sync.appendChunks(stream, [out], { key: await streamKey(sync) });
}

const song = () => Uint8Array.from({ length: 200_000 }, (_, i) => (i * 31 + 7) % 251);

test('a state published with a file lets another device read that file byte for byte, whole or in a range', async () => {
  const { a, b, clock } = await pairedPair();
  const ha = handoff(a, { name: 'playing', now: () => clock.t });
  const hb = handoff(b, { name: 'playing', now: () => clock.t });
  const data = song();
  const file = await ha.attach(data, { name: 'song.mp3', chunkBytes: 65_536 });
  assert.equal(file.size, data.length);
  await ha.publish(bytes('song.mp3 at 1:23'), { attachments: [file] });

  const [state] = await hb.states();
  assert.equal(str(state?.state ?? new Uint8Array()), 'song.mp3 at 1:23');
  assert.equal(state?.attachments.length, 1);
  const got = state?.attachments[0];
  assert.equal(got?.name, 'song.mp3');
  assert.equal(got?.size, data.length);
  assert.deepEqual(await got?.read(), data);
  assert.deepEqual(await got?.read({ start: 70_000, end: 70_010 }), data.subarray(70_000, 70_010));
});

test('an item sent with files opens on the target, which lacks the files, and only there', async () => {
  const { a, b, clock } = await pairedPair();
  const ha = handoff(a, { name: 'playing', now: () => clock.t });
  const hb = handoff(b, { name: 'playing', now: () => clock.t });
  const data = song();
  const file = await ha.attach(new Blob([data]), { name: 'song.mp3' });
  await ha.send(await b.deviceId(), bytes('play this'), { attachments: [file, await ha.attach(bytes('lyrics'))] });
  assert.deepEqual(await ha.inbox(), [], 'the sender is not the target');
  const [item] = await hb.inbox();
  assert.equal(str(item?.item ?? new Uint8Array()), 'play this');
  assert.equal(item?.attachments.length, 2);
  assert.deepEqual(await item?.attachments[0]?.read(), data);
  assert.equal(str((await item?.attachments[1]?.read()) ?? new Uint8Array()), 'lyrics');
  await hb.done(item ? [item] : []);
  assert.deepEqual(await hb.inbox(), []);
});

test('the file key is in the folder only inside the sealed handoff', async () => {
  const { provider, a, clock } = await pairedPair();
  const ha = handoff(a, { name: 'playing', now: () => clock.t });
  const file = await ha.attach(bytes('private audio'));
  await ha.publish(bytes('x'), { attachments: [file] });
  await ha.send('somephone', bytes('y'), { attachments: [file] });
  const b64 = Buffer.from(file.fileKey).toString('base64');
  const forms = [Buffer.from(file.fileKey), Buffer.from(Buffer.from(file.fileKey).toString('hex')), Buffer.from(b64), Buffer.from(b64.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'))];
  let handoffFiles = 0;
  for (const [name, f] of provider.files) {
    const buf = Buffer.from(f.bytes);
    for (const form of forms) assert.ok(!buf.includes(form), `${name} holds the file key`);
    if (name.startsWith('streams/handoff')) handoffFiles++;
  }
  assert.equal(handoffFiles, 2);
  // Positive control: the same search does find the key in the plain header, so the search can see what it looks for.
  assert.ok(Buffer.from(JSON.stringify({ k: b64 })).includes(forms[2] as Buffer));
});

test('without attachments the wire format is the original, and a handoff written by an older device reads as before', async () => {
  const { a, b, clock } = await pairedPair();
  const ha = handoff(a, { name: 'tabs', now: () => clock.t });
  const hb = handoff(b, { name: 'tabs', now: () => clock.t });
  await ha.publish(bytes('tabs'));
  assert.deepEqual(await headerOf(a, 'handoff:tabs'), { v: 1, at: clock.t });
  assert.deepEqual((await hb.states()).map((s) => [str(s.state), s.attachments.length]), [['tabs', 0]]);

  // A chunk exactly as an older keepwell wrote it.
  await rawChunk(b, `handoff:tabs:to:${(await a.deviceId()).toLowerCase()}`, { v: 1, at: clock.t }, bytes('old item'));
  assert.deepEqual((await ha.inbox()).map((i) => [str(i.item), i.attachments.length]), [['old item', 0]]);
});

test('with attachments the header is v 2, which a reader that knows only v 1 refuses and this one reports', async () => {
  const { a, b, clock } = await pairedPair();
  const errors: unknown[] = [];
  const ha = handoff(a, { name: 'tabs', now: () => clock.t });
  const hb = handoff(b, { name: 'tabs', now: () => clock.t, onError: (e) => errors.push(e) });
  await ha.publish(bytes('t'), { attachments: [await ha.attach(bytes('f'))] });
  assert.equal((await headerOf(a, 'handoff:tabs')).v, 2);

  // Versions this one does not know, and a v 2 whose attachments are damaged, are left out and reported, not thrown.
  await rawChunk(a, `handoff:tabs:to:${(await b.deviceId()).toLowerCase()}`, { v: 3, at: clock.t }, bytes('future'));
  await rawChunk(a, `handoff:tabs:to:${(await b.deviceId()).toLowerCase()}`, { v: 2, at: clock.t, att: [{ f: 'nope', v: 'no', k: 'AA' }] }, bytes('bad'));
  await rawChunk(a, `handoff:tabs:to:${(await b.deviceId()).toLowerCase()}`, { v: 2, at: clock.t }, bytes('missing list'));
  // A label that is not a string is as damaged as a bad id.
  const to = `handoff:tabs:to:${(await b.deviceId()).toLowerCase()}`;
  const entry = { f: '0'.repeat(32), v: '1'.repeat(32), k: Buffer.alloc(32).toString('base64url') };
  await rawChunk(a, to, { v: 2, at: clock.t, att: [{ ...entry, n: 5 }] }, bytes('number label'));
  await rawChunk(a, to, { v: 2, at: clock.t, att: [{ ...entry, n: ['x'] }] }, bytes('array label'));
  assert.deepEqual(await hb.inbox(), []);
  assert.equal(errors.length, 5);
  // The record a newer keepwell wrote says so; the damaged ones are unreadable.
  assert.deepEqual(errors.map((e) => (e as { code?: string }).code).sort(), ['unreadable', 'unreadable', 'unreadable', 'unreadable', 'update-needed']);
});

test('a malformed attachment is refused before anything is written, and a removed file reads as null', async () => {
  const { provider, a, clock } = await pairedPair();
  const ha = handoff(a, { name: 'tabs', now: () => clock.t });
  const good = await ha.attach(bytes('f'));
  const before = [...provider.files.keys()].filter((n) => n.startsWith('streams/')).length;
  for (const bad of [{ ...good, fileId: 'short' }, { ...good, version: 'X'.repeat(32) }, { ...good, fileKey: new Uint8Array(16) }, { ...good, name: 'n'.repeat(257) }, { ...good, name: 5 as unknown as string }, { ...good, name: ['x'] as unknown as string }, { ...good, size: -1 }]) {
    await assert.rejects(ha.publish(bytes('x'), { attachments: [bad] }), isCode('invalid-name'));
    await assert.rejects(ha.send('phone', bytes('x'), { attachments: [bad] }), isCode('invalid-name'));
  }
  await assert.rejects(ha.publish(bytes('x'), { attachments: Array.from({ length: 17 }, () => good) }), isCode('invalid-name'));
  assert.equal([...provider.files.keys()].filter((n) => n.startsWith('streams/')).length, before);

  const b = await device(provider, clock);
  const { code } = await b.requestPairing('Phone');
  await a.approvePairing(code);
  await b.checkPairing();
  await ha.publish(bytes('x'), { attachments: [good] });
  await a.removeFileVersion(good.fileId, good.version);
  const [state] = await handoff(b, { name: 'tabs', now: () => clock.t }).states();
  assert.equal(await state?.attachments[0]?.read(), null);
});
