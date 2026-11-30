/** keepwell direct sends: the offer sealed between two trusting accounts, and what each side and the server see. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fields } from '../src/bytes.js';
import { fileKeyId } from '../src/files.js';
import { SyncError, directSends } from '../src/index.js';
import type { Sync, SyncRetiredKeys } from '../src/index.js';
import { openOffer, sealOffer } from '../src/sends.js';
import { entryId, trustEntries } from '../src/trust.js';

const ORIGIN = 'https://account.trytiamat.com';
const FILE = '0123456789abcdef0123456789abcdef';
const key = () => crypto.getRandomValues(new Uint8Array(32));
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const hexOf = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))), (b) => b.toString(16).padStart(2, '0')).join('');

/** The account server's trust and send routes, as tiamat-account answers them. */
function server() {
  const clock = { now: Date.now() };
  const entries = new Map<string, { owner: string; kind: string; tokenHash: string | null; sealed: string; createdAt: number; expiresAt: number | null }>();
  const sends = new Map<string, { owner: string; fileId: string; recipient: string | null; trustId: string | null; offer: string; createdAt: number; expiresAt: number; accepted: boolean }>();
  const objects = new Map<string, Uint8Array>();
  const seen: string[] = [];
  const reports: { id: string; by: string; body: unknown; type: string | null }[] = [];
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    if (init.body) seen.push(String(init.body));
    const me = new Headers(init.headers).get('authorization')?.replace(/^Bearer /, '');
    if (!me) return json({ error: 'signed_out' }, 401);
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const path = url.pathname;
    if (path === '/v1/trust' && method === 'GET') {
      return json({ trust: [...entries].filter(([, e]) => e.owner === me).map(([id, e]) => ({ id, kind: e.kind, sealed: e.sealed, createdAt: e.createdAt, expiresAt: e.expiresAt })) });
    }
    const trust = /^\/v1\/trust\/([0-9a-f]{32})$/.exec(path);
    if (trust?.[1] && method === 'PUT') {
      entries.set(trust[1], { owner: me, kind: body.kind as string, tokenHash: (body.tokenHash as string) ?? null, sealed: body.sealed as string, createdAt: clock.now, expiresAt: (body.expiresAt as number) ?? null });
      return new Response(null, { status: 204 });
    }
    if (path === '/v1/sends' && method === 'POST') {
      const hash = await hexOf(Buffer.from(body.token as string, 'base64url'));
      const found = [...entries].find(([, e]) => e.kind === 'sender' && e.tokenHash === hash);
      const id = Buffer.from(key().subarray(0, 16)).toString('hex');
      const expiresAt = (body.expiresAt as number) ?? clock.now + 7 * 86_400_000;
      sends.set(id, { owner: me, fileId: body.fileId as string, recipient: found?.[1].owner ?? null, trustId: found?.[0] ?? null, offer: body.offer as string, createdAt: clock.now, expiresAt, accepted: false });
      return json({ id, expiresAt });
    }
    if (path === '/v1/sends' && method === 'GET') return json({ sends: [...sends].filter(([, s]) => s.owner === me).map(([id, s]) => ({ id, fileId: s.fileId, createdAt: s.createdAt, expiresAt: s.expiresAt })) });
    if (path === '/v1/sends/inbox') {
      return json({ offers: [...sends].filter(([, s]) => s.recipient === me && !s.accepted).map(([id, s]) => ({ id, fileId: s.fileId, trustId: s.trustId, offer: s.offer, createdAt: s.createdAt, expiresAt: s.expiresAt })) });
    }
    const one = /^\/v1\/sends\/([0-9a-f]{32})(?:\/(accept|report|o\/.+))?$/.exec(path);
    if (one?.[1]) {
      const s = sends.get(one[1]);
      if (one[2] === 'report' && method === 'POST') {
        // As the account server does: only the recipient's report is kept, and every report is answered alike.
        if (s?.recipient === me) reports.push({ id: one[1], by: me, body, type: new Headers(init.headers).get('content-type') });
        return new Response(null, { status: 204 });
      }
      if (!one[2] && method === 'DELETE') {
        if (s?.owner === me) sends.delete(one[1]);
        else if (s?.recipient === me) Object.assign(s, { recipient: null, trustId: null, accepted: false });
        return new Response(null, { status: 204 });
      }
      if (!s || s.recipient !== me) return json({ error: 'not_found' }, 404);
      if (one[2] === 'accept') {
        s.accepted = true;
        return new Response(null, { status: 204 });
      }
      if (!s.accepted) return json({ error: 'not_found' }, 404);
      const bytes = objects.get(decodeURIComponent((one[2] as string).slice(2)));
      return bytes ? new Response(new Uint8Array(bytes)) : json({ error: 'no_object' }, 404);
    }
    return json({ error: 'not_found' }, 404);
  }) as typeof fetch;
  return { fetch: fetchFn, clock, entries, sends, objects, seen, reports };
}

function fakeSync(token: string, accountKey: Uint8Array): Sync {
  return { accessToken: async () => token, accountKey: async () => accountKey, retiredKeys: async (): Promise<SyncRetiredKeys> => ({ keys: [], lockedFiles: new Set<string>() }) } as unknown as Sync;
}

/** Ben trusts Ana: Ana holds a destination entry for Ben, Ben a sender entry for Ana, from one grant. */
async function setup() {
  const s = server();
  const opts = { origin: ORIGIN, fetch: s.fetch, retries: 0 };
  const anaSync = fakeSync('ana', key());
  const benSync = fakeSync('ben', key());
  const token = key();
  const pairKey = key();
  const toBen = await trustEntries(anaSync, opts).save('destination', token, { name: 'Ben', pairKey, token }, null);
  await trustEntries(benSync, opts).save('sender', token, { name: 'Ana from work', pairKey, token: null }, null);
  return { server: s, opts, ana: directSends(anaSync, opts), ben: directSends(benSync, opts), anaSync, benSync, toBen, token, pairKey };
}

test('a file sent to a trusted account is offered under the name it saved the sender as, and read only after Accept', async () => {
  const { server: s, ana, ben, toBen } = await setup();
  const fileKey = key();
  s.objects.set(`files/${FILE}/head`, new Uint8Array([1, 2, 3]));
  const sent = await ana.send({ to: toBen.id, fileId: FILE, fileKey, name: 'trip.jpg', type: 'image/jpeg', size: 1234 });
  assert.match(sent.id, /^[0-9a-f]{32}$/);
  assert.deepEqual((await ana.sent()).map((x) => x.id), [sent.id]);
  const [offer, ...rest] = await ben.offers();
  assert.equal(rest.length, 0);
  assert.ok(offer);
  assert.deepEqual({ from: offer.from, name: offer.name, type: offer.type, size: offer.size, fileId: offer.fileId }, { from: 'Ana from work', name: 'trip.jpg', type: 'image/jpeg', size: 1234, fileId: FILE });
  assert.equal(s.sends.get(sent.id)?.accepted, false, 'listing offers takes nothing');
  const file = await offer.accept();
  assert.deepEqual(file.fileKey, fileKey);
  assert.equal(file.keyId, await fileKeyId(fileKey));
  assert.deepEqual(await file.read('head'), new Uint8Array([1, 2, 3]));
  assert.equal(await file.read('missing'), null);
  assert.deepEqual(await ben.offers(), [], 'a taken offer leaves the list');
  await file.done();
  await assert.rejects(file.read('head'), isCode('not-shared'));
  assert.deepEqual(await ana.offers(), []);
});

test('the server is told no file name and no file key, and a decline is not shown to the sender', async () => {
  const { server: s, ana, ben, toBen } = await setup();
  const fileKey = key();
  const sent = await ana.send({ to: toBen.id, fileId: FILE, fileKey, name: 'secret plans.pdf', size: 5 });
  const told = s.seen.join('\n');
  assert.ok(!told.includes('secret plans'), 'the name is sealed');
  assert.ok(!told.includes(Buffer.from(fileKey).toString('base64url')), 'the file key is sealed');
  const [offer] = await ben.offers();
  assert.equal(offer?.type, 'application/octet-stream');
  await offer?.decline();
  assert.deepEqual(await ben.offers(), []);
  assert.deepEqual((await ana.sent()).map((x) => x.id), [sent.id]);
  await ana.withdraw(sent.id);
  assert.deepEqual(await ana.sent(), []);
});

test('only a trusted destination can be sent to, and only good offers are shown', async () => {
  const { server: s, ana, ben, toBen } = await setup();
  await assert.rejects(ana.send({ to: 'ab'.repeat(16), fileId: FILE, fileKey: key(), name: 'a', size: 1 }), isCode('not-shared'));
  await assert.rejects(ana.send({ to: toBen.id, fileId: FILE, fileKey: key(), name: 'a/b', size: 1 }), TypeError);
  await assert.rejects(ana.send({ to: toBen.id, fileId: FILE, fileKey: key(), name: 'a', type: 'image/jpeg; q=1', size: 1 }), TypeError);
  await assert.rejects(ana.send({ to: toBen.id, fileId: FILE, fileKey: key(), name: 'a', size: -1 }), TypeError);
  await assert.rejects(ana.send({ to: toBen.id, fileId: FILE, fileKey: key(), name: 'a', size: 1, expiresAt: Date.now() - 1 }), TypeError);
  const sent = await ana.send({ to: toBen.id, fileId: FILE, fileKey: key(), name: 'a', size: 1 });
  const row = s.sends.get(sent.id);
  assert.ok(row);
  row.fileId = 'ff'.repeat(16);
  const unreadable: string[] = [];
  assert.deepEqual(await ben.offers((id) => unreadable.push(id)), [], 'an offer moved to another file does not open');
  assert.deepEqual(unreadable, [sent.id]);
  row.fileId = FILE;
  row.trustId = 'cd'.repeat(16);
  assert.deepEqual(await ben.offers(), [], 'nor one passed through another entry');
});

test('an offer opens only for its file, its key and its entry, and is built as SPEC says', async () => {
  const pairKey = key();
  const fileKey = key();
  const trustedId = 'ab'.repeat(16);
  const sealed = await sealOffer({ fileId: FILE, trustedId, pairKey, offer: { fileKey, name: 'n', type: 'text/plain', size: 3 } });
  assert.deepEqual(await openOffer({ fileId: FILE, trustedId, pairKey, offer: sealed }), { fileKey, keyId: await fileKeyId(fileKey), name: 'n', type: 'text/plain', size: 3 });
  assert.equal(await openOffer({ fileId: 'ff'.repeat(16), trustedId, pairKey, offer: sealed }), null);
  assert.equal(await openOffer({ fileId: FILE, trustedId: 'cd'.repeat(16), pairKey, offer: sealed }), null);
  assert.equal(await openOffer({ fileId: FILE, trustedId, pairKey: key(), offer: sealed }), null);
  const otherKeyId = JSON.stringify({ ...JSON.parse(sealed), keyId: await fileKeyId(key()) });
  assert.equal(await openOffer({ fileId: FILE, trustedId, pairKey, offer: otherKeyId }), null);
  await assert.rejects(openOffer({ fileId: FILE, trustedId, pairKey, offer: JSON.stringify({ ...JSON.parse(sealed), format: 3 }) }), isCode('update-needed'));
  assert.equal(await openOffer({ fileId: FILE, trustedId, pairKey, offer: JSON.stringify({ ...JSON.parse(sealed), format: 1 }) }), null);

  // Built here from SPEC alone.
  const hk = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: new TextEncoder().encode('keepwell direct v1 offer') }, await crypto.subtle.importKey('raw', pairKey, 'HKDF', false, ['deriveBits']), 256));
  const aes = await crypto.subtle.importKey('raw', hk, 'AES-GCM', false, ['encrypt']);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const keyId = await fileKeyId(fileKey);
  const plain = new TextEncoder().encode(JSON.stringify({ fileKey: Buffer.from(fileKey).toString('base64url'), name: 'n', type: 'text/plain', size: 3 }));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: fields('direct', 2, FILE, keyId, trustedId) }, aes, plain));
  const spec = JSON.stringify({ format: 2, kind: 'direct', keyId, nonce: Buffer.from(nonce).toString('base64url'), sealed: Buffer.from(ct).toString('base64url') });
  assert.deepEqual(await openOffer({ fileId: FILE, trustedId, pairKey, offer: spec }), { fileKey, keyId, name: 'n', type: 'text/plain', size: 3 });
});

test("the sender binds the offer to the recipient's own entry id, worked out from the token", async () => {
  const { server: s, ana, toBen, token } = await setup();
  const sent = await ana.send({ to: toBen.id, fileId: FILE, fileKey: key(), name: 'a', size: 1 });
  assert.equal(s.sends.get(sent.id)?.trustId, await entryId(token, 'sender'));
});

test('one offer of a later format is left out with its sender named, and the others still show', async () => {
  const { server: s, ana, ben, toBen } = await setup();
  const later = await ana.send({ to: toBen.id, fileId: FILE, fileKey: key(), name: 'new.bin', size: 1 });
  const good = await ana.send({ to: toBen.id, fileId: FILE, fileKey: key(), name: 'old.bin', size: 1 });
  const row = s.sends.get(later.id);
  assert.ok(row);
  row.offer = JSON.stringify({ ...JSON.parse(row.offer), format: 3 });
  const told: { id: string; code?: string; from?: string }[] = [];
  const shown = await ben.offers((id, why) => told.push({ id, code: why?.error.code, from: why?.from }));
  assert.deepEqual(shown.map((o) => o.id), [good.id]);
  assert.deepEqual(told, [{ id: later.id, code: 'update-needed', from: 'Ana from work' }]);
});

test('an offer that opens but holds a bad name, type, size or key is not shown', async () => {
  const pairKey = key();
  const trustedId = 'ab'.repeat(16);
  const hk = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: new TextEncoder().encode('keepwell direct v1 offer') }, await crypto.subtle.importKey('raw', pairKey, 'HKDF', false, ['deriveBits']), 256));
  const aes = await crypto.subtle.importKey('raw', hk, 'AES-GCM', false, ['encrypt']);
  const forged = async (plain: Record<string, unknown>, keyId: string) => {
    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: fields('direct', 2, FILE, keyId, trustedId) }, aes, new TextEncoder().encode(JSON.stringify(plain))));
    return JSON.stringify({ format: 2, kind: 'direct', keyId, nonce: Buffer.from(nonce).toString('base64url'), sealed: Buffer.from(ct).toString('base64url') });
  };
  const fileKey = key();
  const keyId = await fileKeyId(fileKey);
  const good = { fileKey: Buffer.from(fileKey).toString('base64url'), name: 'a.txt', type: 'text/plain', size: 1 };
  assert.ok(await openOffer({ fileId: FILE, trustedId, pairKey, offer: await forged(good, keyId) }), 'the control opens');
  for (const bad of [{ name: 'evil‮gnp.exe' }, { name: '' }, { name: '../x' }, { name: 'a\nb' }, { type: 'text/plain; charset=x' }, { type: 7 }, { size: -1 }, { size: 1.5 }, { fileKey: 'short' }]) {
    assert.equal(await openOffer({ fileId: FILE, trustedId, pairKey, offer: await forged({ ...good, ...bad }, keyId) }), null, JSON.stringify(bad));
  }
  assert.equal(await openOffer({ fileId: FILE, trustedId, pairKey, offer: await forged(good, await fileKeyId(key())) }), null, "a key whose id is not the offer's");
});

test('a taken file reads only names inside it, and an offer gone before Accept says so', async () => {
  const { server: s, ana, ben, toBen } = await setup();
  const sent = await ana.send({ to: toBen.id, fileId: FILE, fileKey: key(), name: 'a', size: 1 });
  const [offer] = await ben.offers();
  assert.ok(offer);
  const file = await offer.accept();
  for (const name of ['../keys', 'a/../b', '', 'a//b', '.']) await assert.rejects(file.read(name), isCode('invalid-name'), name);
  s.sends.delete(sent.id);
  await assert.rejects(offer.accept(), isCode('not-shared'));
});

test('the recipient can report a send before or after taking it, signed in, and only for a reason the server takes', async () => {
  const { server: s, ana, ben, toBen } = await setup();
  const fileKey = key();
  const sent = await ana.send({ to: toBen.id, fileId: FILE, fileKey, name: 'trip.jpg', type: 'image/jpeg', size: 1234 });
  const [offer] = await ben.offers();
  assert.ok(offer);
  await offer.report('malware', 'not what it said');
  await assert.rejects(offer.report('boring' as 'other'), TypeError);
  await assert.rejects(offer.report('other', 'x'.repeat(501)), TypeError);
  const file = await offer.accept();
  await file.report('other');
  assert.deepEqual(
    s.reports.map((r) => ({ id: r.id, body: r.body, json: r.type?.toLowerCase() === 'application/json' })),
    [
      { id: sent.id, body: { reason: 'malware', detail: 'not what it said' }, json: true },
      { id: sent.id, body: { reason: 'other' }, json: true },
    ],
  );
  assert.ok(s.reports.every((r) => r.by === s.sends.get(sent.id)?.recipient), 'each report went out signed in as the recipient');
});
