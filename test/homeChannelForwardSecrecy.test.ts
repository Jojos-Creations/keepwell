/** keepwell: the home channel's requests and answers cannot be opened later by anyone holding the static keys. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { aesKey, concat, hkdf, utf8 } from '../src/bytes.js';
import { createHomeHost, createSync, home } from '../src/index.js';
import type { SyncKv } from '../src/index.js';
import { folderFiles } from '../src/node.js';
import { openFrom, sealTo } from '../src/hpke.js';
import { ANSWER_OVERHEAD, HomeSessions, SESSION_PERIOD_MS, importHomeKeyPair, newHomeKeyPair, sealRequest, type HomeKeyPair, type HomeSessionKey } from '../src/homeChannel.js';
import { readHomeInvite } from '../src/homeHost.js';
import { sealRequest as sealRequestV2 } from './helpers/kwh2.js';

type After = { after: (fn: () => Promise<void> | void) => void };
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const json = (b: Uint8Array) => JSON.parse(text(b)) as Record<string, any>;
const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
// Header offsets of a kwh3 request: magic, kind, id, time, device ephemeral, session id, enc, device key.
const EPHEMERAL_AT = 4 + 1 + 16 + 8;
const SESSION_AT = EPHEMERAL_AT + 32;
const ENC_AT = SESSION_AT + 8;
const DEVICE_AT = ENC_AT + 32;
const REQUEST_HEADER = DEVICE_AT + 32;
// Header of a kwh3 answer: magic, kind, id, status, home ephemeral, session id, session key.
const ANSWER_HEADER = 4 + 1 + 16 + 1 + 32 + 8 + 32;

async function setup(t: After) {
  const clock = { t: 50_000_000 };
  const kv = new Map<string, string>();
  const syncKv: SyncKv = { get: async (k) => kv.get(k), set: async (k, v) => void kv.set(k, v) };
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-fs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const host = createHomeHost({ files: folderFiles(dir), kv: syncKv, now: () => clock.t });
  const invite = readHomeInvite(await host.invite({ urls: ['http://home.test'] }));
  const homePublic = b64(invite.home);
  const state = JSON.parse(kv.get('keepwell-home:state')!) as { pkcs8: string; pub: string };
  const homeStatic = await importHomeKeyPair(b64(state.pkcs8), homePublic);
  return { clock, host, homePublic, homeStatic, secret: invite.secret };
}

/** A device speaking kwh3 straight to `host`: hello, pair, then whatever it is asked to send. */
async function pairedDevice(s: Awaited<ReturnType<typeof setup>>) {
  const device = await newHomeKeyPair();
  let session: HomeSessionKey | undefined;
  const onSession = (k: HomeSessionKey) => void (session = k);
  const send = async (op: Record<string, unknown> | null) => {
    const r = await sealRequest(device, s.homePublic, op ? utf8(JSON.stringify(op)) : new Uint8Array(), s.clock.t, { ...(session ? { session } : {}), onSession });
    const answer = (await s.host.handle(r.bytes))!;
    return { request: r.bytes, answer, body: json(await r.open(answer)) };
  };
  await send(null);
  assert.ok(session, 'the hello answer carries a session key');
  const paired = await send({ op: 'pair', secret: s.secret, deviceName: 'Phone' });
  assert.equal(paired.body.error, undefined);
  return { device, send, session: () => session! };
}

test('a kwh3 request and answer round trip through the host, and the header lengths are as specified', async (t) => {
  const s = await setup(t);
  const d = await pairedDevice(s);
  const { request, answer, body } = await d.send({ op: 'list' });
  assert.deepEqual(body.files, []);
  assert.equal(text(request.subarray(0, 4)), 'kwh3');
  assert.equal(request.length, REQUEST_HEADER + 16 + 16 + utf8(JSON.stringify({ op: 'list' })).length, 'header, HPKE tag, inner tag, body');
  assert.equal(text(answer.subarray(0, 4)), 'kwh3');
  assert.equal(answer.length - ANSWER_OVERHEAD, utf8(JSON.stringify(body)).length);
  assert.equal(ANSWER_OVERHEAD, ANSWER_HEADER + 12 + 16);
});

test('a request without a session key must be empty to be sealed at all', async (t) => {
  const s = await setup(t);
  await assert.rejects(sealRequest(await newHomeKeyPair(), s.homePublic, utf8('{"op":"list"}'), s.clock.t), TypeError);
});

/** What an attacker holding both static keys and a recording can read, trying every key they could derive. */
async function attack(keys: HomeKeyPair[], request: Uint8Array, answer: Uint8Array): Promise<{ request: string | null; answer: string | null }> {
  const v2 = text(request.subarray(0, 4)) === 'kwh2';
  const headerLength = v2 ? 93 : REQUEST_HEADER;
  const header = request.slice(0, headerLength);
  const deviceAt = headerLength - 32;
  const encAt = deviceAt - 32;
  const receiver = (await openFrom({ own: keys[0]!.privateKey, enc: header.slice(encAt, deviceAt), info: utf8(v2 ? 'keepwell home v2' : 'keepwell home v3'), from: header.slice(deviceAt) }))!;
  const inner = (await receiver.open(request.subarray(headerLength), header))!;
  assert.ok(inner, 'the HPKE layer opens with the home static key, as the attacker has it');
  const label = v2 ? 'keepwell home response v2' : 'keepwell home response v3';
  const requestLabel = 'keepwell home request v3';
  const decrypt = async (key: CryptoKey, iv: Uint8Array, ad: Uint8Array, data: Uint8Array) => {
    try {
      return text(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(iv), additionalData: new Uint8Array(ad) }, key, new Uint8Array(data))));
    } catch {
      return null;
    }
  };
  const derive = async (priv: CryptoKey, pub: Uint8Array) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: await crypto.subtle.importKey('raw', new Uint8Array(pub), { name: 'X25519' }, false, []) }, priv, 256));
  const shared = async (publics: Uint8Array[]) => [new Uint8Array(), ...(await Promise.all(keys.flatMap((k) => publics.map((p) => derive(k.privateKey, p)))))];
  if (v2) {
    const iv = answer.subarray(21, 33);
    return { request: text(inner), answer: await decrypt(await aesKey(await receiver.secret(utf8(label))), iv, answer.subarray(0, 21), answer.subarray(33)) };
  }
  const answerHeader = answer.slice(0, ANSWER_HEADER);
  // Everything an attacker can see in the recording is public, so these are all the Diffie-Hellman inputs open to them.
  const requestKeys = await shared([header.subarray(EPHEMERAL_AT, SESSION_AT), answerHeader.subarray(22 + 32 + 8)]);
  const answerKeys = await shared([header.subarray(EPHEMERAL_AT, SESSION_AT), answerHeader.subarray(22, 54)]);
  const secret = await receiver.secret(utf8(requestLabel));
  const responseSecret = await receiver.secret(utf8(label));
  let recoveredRequest: string | null = null;
  for (const x of requestKeys) recoveredRequest ??= await decrypt(await aesKey(await hkdf(concat(secret, x), requestLabel)), new Uint8Array(12), header, inner);
  let recoveredAnswer: string | null = null;
  for (const x of answerKeys) recoveredAnswer ??= await decrypt(await aesKey(await hkdf(concat(responseSecret, x), label)), answer.subarray(ANSWER_HEADER, ANSWER_HEADER + 12), answerHeader, answer.subarray(ANSWER_HEADER + 12));
  return { request: recoveredRequest, answer: recoveredAnswer };
}

test('with both static keys and a recording, kwh3 request and answer stay closed once the session key has rotated out, and kwh2 does not', async (t) => {
  const s = await setup(t);
  const d = await pairedDevice(s);
  const op = { op: 'readRange', name: 'a-secret-file', start: 0, end: 10 };
  const recorded = await d.send(op);
  // Rotation is on use: two periods on, a request makes the home drop both old keys.
  s.clock.t += 2 * SESSION_PERIOD_MS + 1;
  await sealRequest(d.device, s.homePublic, new Uint8Array(), s.clock.t).then((r) => s.host.handle(r.bytes));
  const staticKeys = [s.homeStatic, await importHomeKeyPair(d.device.pkcs8, d.device.publicKey)];
  const attacked = await attack(staticKeys, recorded.request, recorded.answer);
  assert.equal(attacked.request, null, 'the request body cannot be recovered');
  assert.equal(attacked.answer, null, 'the answer body cannot be recovered');

  // The same attempt on a kwh2 recording of the same exchange succeeds, so the attempt is able to fail the other way.
  const old = await sealRequestV2(d.device, s.homePublic, utf8(JSON.stringify(op)), s.clock.t);
  const oldAnswer = (await s.host.handle(old.bytes))!;
  const opened = await attack(staticKeys, old.bytes, oldAnswer);
  assert.equal(JSON.parse(opened.request!).name, 'a-secret-file');
  assert.equal(opened.answer, text(await old.open(oldAnswer)));
  assert.ok(opened.answer);
});

test('a session key leaked before it rotated out does open the request it served, so the test above can tell', async () => {
  const clock = { t: 1_000 };
  const sessions = new HomeSessions(() => clock.t);
  const homeKeys = await newHomeKeyPair();
  const device = await newHomeKeyPair();
  const session = await sessions.current();
  const r = await sealRequest(device, homeKeys.publicKey, utf8('{"op":"list"}'), clock.t, { session });
  const header = r.bytes.slice(0, REQUEST_HEADER);
  const receiver = (await openFrom({ own: homeKeys.privateKey, enc: header.slice(ENC_AT, DEVICE_AT), info: utf8('keepwell home v3'), from: device.publicKey }))!;
  const inner = (await receiver.open(r.bytes.subarray(REQUEST_HEADER), header))!;
  const leaked = (await sessions.find(session.id))!;
  const x = new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: await crypto.subtle.importKey('raw', header.slice(EPHEMERAL_AT, SESSION_AT), { name: 'X25519' }, false, []) }, leaked, 256));
  const key = await aesKey(await hkdf(concat(await receiver.secret(utf8('keepwell home request v3')), x), 'keepwell home request v3'));
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(12), additionalData: header }, key, new Uint8Array(inner));
  assert.equal(text(new Uint8Array(plain)), '{"op":"list"}');
});

test('session keys rotate each period, the previous one still opens, and older ones are wiped', async () => {
  const clock = { t: 0 };
  const sessions = new HomeSessions(() => clock.t);
  const first = await sessions.current();
  clock.t += SESSION_PERIOD_MS - 1;
  assert.deepEqual((await sessions.current()).id, first.id);
  clock.t += 1;
  const second = await sessions.current();
  assert.notDeepEqual(second.id, first.id);
  assert.ok(await sessions.find(first.id), 'one more period for the previous key');
  assert.ok(await sessions.find(second.id));
  clock.t = 2 * SESSION_PERIOD_MS;
  assert.equal(await sessions.find(first.id), null);
});

test('an idle home wipes its session keys when expiry runs, with no request in between', async (t) => {
  const clock = { t: 0 };
  const sessions = new HomeSessions(() => clock.t);
  t.after(() => sessions.stop());
  const key = await sessions.current();
  clock.t = 2 * SESSION_PERIOD_MS - 1;
  sessions.expire();
  assert.ok(await sessions.find(key.id), 'still held just before the end of its second period');
  clock.t = 2 * SESSION_PERIOD_MS;
  sessions.expire();
  // find() would rotate too, so look at what expire() alone left behind.
  const held = sessions as unknown as { cur?: unknown; prev?: unknown };
  assert.deepEqual([held.cur, held.prev], [undefined, undefined], 'no key is held');
});

test('after the home rotates its session key twice, a device recovers on its own with one retry', async (t) => {
  const s = await setup(t);
  const seen: { hello: boolean; length: number }[] = [];
  const fetchFn = (async (_url: string, init: RequestInit) => {
    const bytes = new Uint8Array(init.body as ArrayBuffer);
    seen.push({ hello: bytes.subarray(SESSION_AT, ENC_AT).every((b) => b === 0), length: bytes.length });
    const out = await s.host.handle(bytes);
    return out ? new Response(new Uint8Array(out)) : new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  const sync = createSync({ provider: home({ fetch: fetchFn, direct: false, now: () => s.clock.t }), kv: ((m) => ({ get: async (k: string) => m.get(k), set: async (k: string, v: string) => void m.set(k, v) }))(new Map<string, string>()), redirectUri: 'https://app.example/cb' });
  await sync.signInWithCode(await s.host.invite({ urls: ['http://home.test'] }));
  await sync.push({ name: 'doc', text: 'one' });
  assert.equal(seen.filter((r) => r.hello).length, 1, 'one hello for the first session key');
  seen.length = 0;
  s.clock.t += 2 * SESSION_PERIOD_MS + 1;
  assert.equal(await sync.push({ name: 'doc', text: 'two' }), null);
  assert.equal(seen.filter((r) => r.hello).length, 0, 'the unknown-key answer carried the new key');
  assert.ok(seen.length >= 2 && seen.length <= 4, `the old key id fails once and the retry succeeds, in ${seen.length} requests`);
  seen.length = 0;
  await sync.push({ name: 'doc', text: 'three' });
  assert.ok(seen.every((r) => !r.hello), 'the new key is cached afterwards');
});

test('an old key id gets a distinguishable answer and nothing is read or applied', async (t) => {
  const s = await setup(t);
  const d = await pairedDevice(s);
  const old = d.session();
  s.clock.t += 2 * SESSION_PERIOD_MS + 1;
  const r = await sealRequest(d.device, s.homePublic, utf8(JSON.stringify({ op: 'remove', name: 'x' })), s.clock.t, { session: old });
  await assert.rejects(r.open((await s.host.handle(r.bytes))!), { message: /no longer holds/ });
});

test('a request from a device on kwh2 is still answered in kwh2', async (t) => {
  const s = await setup(t);
  const d = await pairedDevice(s);
  const r = await sealRequestV2(d.device, s.homePublic, utf8('{"op":"list"}'), s.clock.t);
  const answer = (await s.host.handle(r.bytes))!;
  assert.equal(text(answer.subarray(0, 4)), 'kwh2');
  assert.deepEqual(json(await r.open(answer)).files, []);
});

test('changing the device ephemeral key, the key id or the home ephemeral key makes the open fail', async (t) => {
  const s = await setup(t);
  const d = await pairedDevice(s);
  const fresh = async () => sealRequest(d.device, s.homePublic, utf8('{"op":"list"}'), s.clock.t, { session: d.session() });
  const flipped = async (at: number) => {
    const r = await fresh();
    r.bytes[at]! ^= 1;
    return s.host.handle(r.bytes);
  };
  assert.equal(await flipped(EPHEMERAL_AT), null, 'the device ephemeral key is bound into the request');
  assert.equal(await flipped(SESSION_AT), null, 'so is the key id');
  const ok = await fresh();
  const answer = (await s.host.handle(ok.bytes))!;
  for (const at of [22, 22 + 32 + 1, 22 + 32 + 8 + 1, ANSWER_HEADER + 12]) {
    const bad = answer.slice();
    bad[at]! ^= 1;
    await assert.rejects(ok.open(bad), /not sealed by the paired home/, `byte ${at} of the answer`);
  }
  await assert.doesNotReject(ok.open(answer));
});

test('a request that carries a body but no session key is not opened, though it is authentic', async (t) => {
  const s = await setup(t);
  const d = await pairedDevice(s);
  const real = await sealRequest(d.device, s.homePublic, new Uint8Array(), s.clock.t);
  const header = real.bytes.slice(0, REQUEST_HEADER);
  const sender = await sealTo({ to: s.homePublic, info: utf8('keepwell home v3'), from: d.device.privateKey });
  header.set(sender.enc, ENC_AT);
  const forged = concat(header, await sender.seal(utf8('{"op":"list"}'), header));
  assert.equal(await s.host.handle(forged), null);
  const again = await sealTo({ to: s.homePublic, info: utf8('keepwell home v3'), from: d.device.privateKey });
  header.set(again.enc, ENC_AT);
  const empty = concat(header, await again.seal(new Uint8Array(), header));
  assert.ok(await s.host.handle(empty), 'the same header with an empty body is a hello and is answered');
});

test('session keys are held where a timer is a number, as in a web view', async (t) => {
  const real = globalThis.setTimeout;
  // A browser's setTimeout returns a number, which has no unref.
  // Unref'd first, so a timer the code under test fails to track cannot hold the test run open.
  globalThis.setTimeout = ((fn: () => void, ms?: number) => Number(real(fn, ms).unref())) as unknown as typeof setTimeout;
  t.after(() => {
    globalThis.setTimeout = real;
  });
  const sessions = new HomeSessions(() => 50_000_000);
  t.after(() => sessions.stop());
  const key = await sessions.current();
  assert.ok(await sessions.find(key.id), 'the key just made is held');
});
