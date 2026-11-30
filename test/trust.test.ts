/** keepwell trusted accounts: sealed entries, the exchange under a code, and what the server is and is not told. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, trustedAccounts } from '../src/index.js';
import type { Sync, SyncRetiredKeys } from '../src/index.js';
import { keyIdOf } from '../src/account.js';
import { fields } from '../src/bytes.js';
import { openTrustEntry, openTrustMessage, sealTrustEntry, sealTrustMessage, trustCodeKeys, trustEntries } from '../src/trust.js';

const ORIGIN = 'https://account.trytiamat.com';
const key = () => crypto.getRandomValues(new Uint8Array(32));
const isCode = (code: string, status?: number) => (e: unknown) => e instanceof SyncError && e.code === code && (status === undefined || e.status === status);
const hexOf = async (bytes: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes))), (b) => b.toString(16).padStart(2, '0')).join('');

/** The account server's trusted-account routes, as tiamat-account answers them. */
function trustServer() {
  const clock = { now: 1_000_000 };
  const entries = new Map<string, { id: string; owner: string; kind: string; tokenHash: string | null; sealed: string; createdAt: number; expiresAt: number | null }>();
  const slots = new Map<string, { sealed: string; writer: string; expiresAt: number }>();
  const requests: string[] = [];
  const seen: string[] = [];
  let refuse: { path: RegExp; status: number; error: string } | null = null;
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    requests.push(`${method} ${url.pathname}`);
    if (init.body) seen.push(String(init.body));
    const me = new Headers(init.headers).get('authorization')?.replace(/^Bearer /, '');
    if (!me) return json({ error: 'signed_out' }, 401);
    if (refuse?.path.test(`${method} ${url.pathname}`)) return json({ error: refuse.error }, refuse.status);
    const body = init.body ? (JSON.parse(String(init.body)) as { kind?: string; tokenHash?: string; sealed?: string; expiresAt?: number }) : {};
    if (url.pathname === '/v1/trust' && method === 'GET') {
      const mine = [...entries.values()].filter((e) => e.owner === me && (e.expiresAt === null || e.expiresAt > clock.now));
      return json({ trust: mine.map(({ id, kind, sealed, createdAt, expiresAt }) => ({ id, kind, sealed, createdAt, expiresAt })) });
    }
    const exchange = /^\/v1\/trust\/exchange\/([0-9a-f]{32})(?:\/(hello|a|b))?$/.exec(url.pathname);
    if (exchange) {
      const [, id, slot] = exchange;
      const there = [...slots].filter(([name, s]) => name.startsWith(`${id}/`) && s.expiresAt > clock.now);
      if (!slot) return there.length ? json({ slots: Object.fromEntries(there.map(([name, s]) => [name.split('/')[1], s.sealed])), expiresAt: there[0]?.[1].expiresAt }) : json({ error: 'not_found' }, 404);
      const same = there.find(([name]) => name === `${id}/${slot}`);
      if (same) return same[1].sealed === body.sealed ? new Response(null, { status: 204 }) : json({ error: 'conflict' }, 409);
      if (slot !== 'hello' && !there.some(([name]) => name === `${id}/hello`)) return json({ error: 'not_found' }, 404);
      slots.set(`${id}/${slot}`, { sealed: body.sealed as string, writer: me, expiresAt: there[0]?.[1].expiresAt ?? clock.now + 86_400_000 });
      return new Response(null, { status: 204 });
    }
    const one = /^\/v1\/trust\/([0-9a-f]{32})$/.exec(url.pathname);
    if (one?.[1] && method === 'DELETE') {
      if (entries.get(one[1])?.owner === me) entries.delete(one[1]);
      return new Response(null, { status: 204 });
    }
    if (one?.[1] && method === 'PUT') {
      const id = one[1];
      const tokenHash = body.tokenHash ?? null;
      if (body.kind === 'sender' ? !tokenHash || !/^[0-9a-f]{64}$/.test(tokenHash) : tokenHash !== null) return json({ error: 'bad_token_hash' }, 400);
      const existing = entries.get(id);
      if (existing && (existing.owner !== me || existing.kind !== body.kind || existing.tokenHash !== tokenHash)) return json({ error: 'conflict' }, 409);
      if (!existing && tokenHash && [...entries.values()].some((e) => e.tokenHash === tokenHash)) return json({ error: 'conflict' }, 409);
      entries.set(id, { id, owner: me, kind: body.kind as string, tokenHash, sealed: body.sealed as string, createdAt: existing?.createdAt ?? clock.now, expiresAt: body.expiresAt ?? null });
      return new Response(null, { status: 204 });
    }
    return json({ error: 'not_found' }, 404);
  }) as typeof fetch;
  return { fetch: fetchFn, clock, entries, slots, requests, seen, refuseNext: (path: RegExp, status: number, error: string) => void (refuse = { path, status, error }), serveAll: () => void (refuse = null) };
}

function fakeSync(token: string, account: { key: Uint8Array; retired?: Uint8Array[] }): Sync {
  return {
    accessToken: async () => token,
    accountKey: async () => account.key,
    retiredKeys: async (): Promise<SyncRetiredKeys> => ({ keys: (account.retired ?? []).map((k) => ({ keyId: '', accountKey: k, vaultKey: undefined })), lockedFiles: new Set<string>() }),
  } as unknown as Sync;
}

function setup() {
  const server = trustServer();
  const opts = { origin: ORIGIN, fetch: server.fetch, retries: 0 };
  const anaAccount = { key: key() } as { key: Uint8Array; retired?: Uint8Array[] };
  const benAccount = { key: key() } as { key: Uint8Array; retired?: Uint8Array[] };
  const anaSync = fakeSync('ana', anaAccount);
  const benSync = fakeSync('ben', benAccount);
  return { server, opts, anaAccount, benAccount, anaSync, benSync, ana: trustedAccounts(anaSync, opts), ben: trustedAccounts(benSync, opts) };
}

test('two accounts become trusted through a code, each by its own choice', async () => {
  const { server, opts, ana, ben, anaSync, benSync } = setup();
  const invite = await ana.invite({ name: 'Ana' });
  assert.match(invite.code, /^[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(await invite.check(), { name: null, answered: false, destination: null });

  const joined = await ben.join(invite.code, { name: 'Ben' });
  assert.deepEqual(await joined.check(), { name: 'Ana', answered: false, destination: null });
  const benLetsAna = await joined.allow();
  assert.deepEqual([benLetsAna.kind, benLetsAna.name, benLetsAna.expiresAt], ['sender', 'Ana', null]);

  const seen = await invite.check();
  assert.deepEqual([seen.name, seen.answered, seen.destination?.kind, seen.destination?.name], ['Ben', true, 'destination', 'Ben']);
  assert.deepEqual((await ana.list()).map((t) => [t.kind, t.name]), [['destination', 'Ben']]);
  assert.deepEqual((await ben.list()).map((t) => [t.kind, t.name]), [['sender', 'Ana']]);
  assert.deepEqual((await joined.check()).destination, null, 'only Ben saved Ana, so Ben cannot send to Ana');

  const anaLetsBen = await invite.allow({ name: 'Ben from work', expiresAt: Date.now() + 30 * 86_400_000 });
  assert.equal(anaLetsBen.name, 'Ben from work');
  const back = await joined.check();
  assert.deepEqual([back.answered, back.destination?.name, back.destination?.expiresAt], [true, 'Ana', anaLetsBen.expiresAt]);
  assert.deepEqual((await ana.list()).map((t) => [t.kind, t.name]).sort(), [['destination', 'Ben'], ['sender', 'Ben from work']]);
  assert.deepEqual((await ben.list()).map((t) => [t.kind, t.name]).sort(), [['destination', 'Ana'], ['sender', 'Ana']]);

  // What each side now holds lets Ana send to Ben: her token is the one whose hash Ben registered, under one shared key.
  const anaTo = (await trustEntries(anaSync, opts).entries()).find((e) => e.kind === 'destination');
  const benFrom = (await trustEntries(benSync, opts).entries()).find((e) => e.kind === 'sender');
  assert.ok(anaTo?.secret.token && benFrom);
  assert.deepEqual(anaTo.secret.pairKey, benFrom.secret.pairKey);
  assert.equal(benFrom.secret.token, null);
  assert.equal(server.entries.get(benFrom.id)?.tokenHash, await hexOf(anaTo.secret.token));
  assert.equal(server.entries.get(anaTo.id)?.tokenHash, null, 'a destination is not tied to the other account by its token');
  assert.notEqual(anaTo.id, benFrom.id);
});

test('the server is told no name, token or key, and reading twice saves one entry', async () => {
  const { server, ana, ben, anaSync, opts } = setup();
  const invite = await ana.invite({ name: 'Ana Private' });
  const joined = await ben.join(invite.code, { name: 'Ben Private' });
  await joined.allow({ name: 'My friend Ana' });
  await invite.check();
  await invite.check();
  assert.equal((await ana.list()).length, 1);
  const secrets = (await trustEntries(anaSync, opts).entries())[0]?.secret;
  assert.ok(secrets?.token);
  const b64url = (b: Uint8Array) => Buffer.from(b).toString('base64url');
  const wire = server.seen.join('\n') + server.requests.join('\n');
  for (const secret of ['Ana Private', 'Ben Private', 'My friend Ana', invite.code, b64url(secrets.token), b64url(secrets.pairKey)]) assert.ok(!wire.includes(secret), `${secret} never crosses in the clear`);
});

test('declining answers without letting them send, and either side answers only once', async () => {
  const { ana, ben } = setup();
  const invite = await ana.invite({ name: 'Ana' });
  const joined = await ben.join(invite.code, { name: 'Ben' });
  await joined.decline();
  assert.deepEqual(await invite.check(), { name: 'Ben', answered: true, destination: null });
  await assert.rejects(joined.allow(), isCode('conflict'));
  assert.deepEqual(await ben.list(), [], 'an answer that could not be left saves no sender');
  await assert.rejects(joined.decline(), isCode('conflict'));
  assert.deepEqual(await ana.list(), []);
});

test('a code that is not one, is unknown or has ended is told apart from a good one', async () => {
  const { server, ana, ben } = setup();
  await assert.rejects(ben.join('not a code', { name: 'Ben' }), isCode('invalid-name'));
  await assert.rejects(ben.join('A'.repeat(22), { name: 'Ben' }), isCode('not-shared'));
  assert.throws(() => ana.resume('short', { name: 'Ana' }), isCode('invalid-name'));
  const invite = await ana.invite({ name: 'Ana' });
  server.clock.now += 86_400_000;
  await assert.rejects(ben.join(invite.code, { name: 'Ben' }), isCode('not-shared'));
  await assert.rejects(invite.check(), isCode('not-shared'));
});

test('an exchange is picked up again from its code after the app was closed', async () => {
  const { ana, ben } = setup();
  const { code } = await ana.invite({ name: 'Ana' });
  const joined = await ben.join(code, { name: 'Ben' });
  await joined.allow();
  const resumed = ana.resume(code, { name: 'Ana' });
  assert.equal(resumed.code, code);
  assert.equal((await resumed.check()).destination?.name, 'Ben');
  await resumed.allow();
  assert.equal((await (await ben.join(code, { name: 'Ben' })).check()).destination?.name, 'Ana');
});

test('removing an entry takes it off the list at once, and only for its own account', async () => {
  const { server, ana, ben } = setup();
  const invite = await ana.invite({ name: 'Ana' });
  const sender = await (await ben.join(invite.code, { name: 'Ben' })).allow();
  await invite.check();
  await ana.remove(sender.id);
  assert.equal((await ben.list()).length, 1, 'another account cannot remove it');
  await ben.remove(sender.id);
  assert.deepEqual(await ben.list(), []);
  assert.ok(![...server.entries.values()].some((e) => e.tokenHash), 'the token no longer finds anyone');
  await assert.rejects(ben.remove('nope'), TypeError);
});

test('names are held to what can be shown, and an end must be still to come', async () => {
  const { ana, ben, server } = setup();
  for (const name of ['', 'x'.repeat(65), 'Ana‮', 'tab\there', 7 as unknown as string]) {
    await assert.rejects(ana.invite({ name }), TypeError, JSON.stringify(name));
    await assert.rejects(ben.join('A'.repeat(22), { name }), TypeError);
  }
  assert.equal(server.requests.length, 0, 'nothing was asked of the server');
  const invite = await ana.invite({ name: 'Ana' });
  const joined = await ben.join(invite.code, { name: 'Ben' });
  await assert.rejects(joined.allow({ name: 'x'.repeat(65) }), TypeError);
  await assert.rejects(joined.allow({ expiresAt: Date.now() - 1 }), TypeError);
  await assert.rejects(joined.allow({ expiresAt: 1.5 }), TypeError);
  await assert.rejects(invite.allow(), TypeError, 'the maker cannot save someone who has not said who they are');
  assert.deepEqual([await ana.list(), await ben.list()], [[], []]);
  assert.ok(await invite.allow({ name: 'Whoever takes this code' }));
});

test('a grant that could not be passed on leaves no sender behind, and a full list says so', async () => {
  const { ana, ben, server } = setup();
  const invite = await ana.invite({ name: 'Ana' });
  const joined = await ben.join(invite.code, { name: 'Ben' });
  server.refuseNext(/^PUT \/v1\/trust\/exchange\//, 429, 'too_many');
  await assert.rejects(joined.allow(), isCode('http', 429));
  assert.equal(server.entries.size, 0);
  server.refuseNext(/^PUT \/v1\/trust\/[0-9a-f]{32}$/, 409, 'too_many');
  await assert.rejects(joined.allow(), (e: unknown) => isCode('http', 409)(e) && /as many trusted accounts/.test((e as Error).message));
  server.serveAll();
  assert.equal(server.slots.size, 1, 'no answer was left for a sender that was not saved');
  await joined.allow();
  server.refuseNext(/^PUT \/v1\/trust\/exchange\//, 429, 'too_many');
  await assert.rejects(ana.invite({ name: 'Ana' }), isCode('http', 429));
});

test('an entry opens only as itself: its id, its kind and its account key', async () => {
  const accountKey = key();
  const id = 'ab'.repeat(16);
  const secret = { name: 'Ben', pairKey: key(), token: key() };
  const sealed = await sealTrustEntry({ id, kind: 'destination', secret, accountKey });
  assert.deepEqual(await openTrustEntry({ id, kind: 'destination', sealed, accountKeys: [accountKey] }), secret);
  assert.deepEqual(await openTrustEntry({ id, kind: 'destination', sealed, accountKeys: [key(), accountKey] }), secret, 'a retired key still opens it');
  assert.equal(await openTrustEntry({ id, kind: 'sender', sealed, accountKeys: [accountKey] }), null);
  assert.equal(await openTrustEntry({ id: 'cd'.repeat(16), kind: 'destination', sealed, accountKeys: [accountKey] }), null);
  assert.equal(await openTrustEntry({ id, kind: 'destination', sealed, accountKeys: [key()] }), null);
  assert.equal(await openTrustEntry({ id, kind: 'destination', sealed: 'not json', accountKeys: [accountKey] }), null);
  const noToken = await sealTrustEntry({ id, kind: 'destination', secret: { ...secret, token: null }, accountKey });
  assert.equal(await openTrustEntry({ id, kind: 'destination', sealed: noToken, accountKeys: [accountKey] }), null, 'a destination with no token sends nowhere');
  const senderWithToken = await sealTrustEntry({ id, kind: 'sender', secret, accountKey });
  assert.equal(await openTrustEntry({ id, kind: 'sender', sealed: senderWithToken, accountKeys: [accountKey] }), null);
  const hidden = await sealTrustEntry({ id, kind: 'sender', secret: { name: 'Ben‮', pairKey: key(), token: null }, accountKey });
  assert.equal(await openTrustEntry({ id, kind: 'sender', sealed: hidden, accountKeys: [accountKey] }), null, 'a name that hides characters is not shown');
  const later = JSON.stringify({ ...JSON.parse(sealed), format: 2 });
  await assert.rejects(openTrustEntry({ id, kind: 'destination', sealed: later, accountKeys: [accountKey] }), isCode('update-needed'));
});

test('a message opens only in its own slot of its own exchange, and the greeting carries no grant', async () => {
  const { id, key: codeKey } = await trustCodeKeys('A'.repeat(22));
  const other = await trustCodeKeys('B'.repeat(22));
  assert.match(id, /^[0-9a-f]{32}$/);
  assert.notEqual(id, other.id);
  const grant = { token: key(), pairKey: key(), expiresAt: null };
  const sealed = await sealTrustMessage({ id, key: codeKey, slot: 'b', message: { name: 'Ben', grant } });
  assert.deepEqual(await openTrustMessage({ id, key: codeKey, slot: 'b', sealed }), { name: 'Ben', grant });
  assert.equal(await openTrustMessage({ id, key: codeKey, slot: 'a', sealed }), null, 'an answer cannot be played back as the other side');
  assert.equal(await openTrustMessage({ id: other.id, key: codeKey, slot: 'b', sealed }), null);
  assert.equal(await openTrustMessage({ id, key: other.key, slot: 'b', sealed }), null);
  const greedy = await sealTrustMessage({ id, key: codeKey, slot: 'hello', message: { name: 'Ana', grant } });
  assert.equal(await openTrustMessage({ id, key: codeKey, slot: 'hello', sealed: greedy }), null);
  const hidden = await sealTrustMessage({ id, key: codeKey, slot: 'b', message: { name: 'Ben‮', grant: null } });
  assert.equal(await openTrustMessage({ id, key: codeKey, slot: 'b', sealed: hidden }), null);
  const later = JSON.stringify({ ...JSON.parse(sealed), format: 2 });
  await assert.rejects(openTrustMessage({ id, key: codeKey, slot: 'b', sealed: later }), isCode('update-needed'));
});

test('someone who does not hold the code can leave nothing the two would take', async () => {
  const { server, ana, ben } = setup();
  const invite = await ana.invite({ name: 'Ana' });
  const { id } = await trustCodeKeys(invite.code);
  // The server, or someone who learned the id, fills Ben's slot with a message sealed under another code.
  const forged = await trustCodeKeys('C'.repeat(22));
  server.slots.set(`${id}/b`, { sealed: await sealTrustMessage({ id, key: forged.key, slot: 'b', message: { name: 'Mallory', grant: { token: key(), pairKey: key(), expiresAt: null } } }), writer: 'mallory', expiresAt: server.clock.now + 1000 });
  assert.deepEqual(await invite.check(), { name: null, answered: false, destination: null });
  assert.deepEqual(await ana.list(), []);
  await assert.rejects((await ben.join(invite.code, { name: 'Ben' })).allow(), isCode('conflict'));
  assert.deepEqual(await ben.list(), []);
});

test('entries sealed before the account key changed still open, and one under a key this device lacks is left out', async () => {
  const { ana, ben, benAccount, server } = setup();
  const invite = await ana.invite({ name: 'Ana' });
  await (await ben.join(invite.code, { name: 'Ben' })).allow();
  const old = benAccount.key;
  benAccount.key = key();
  assert.deepEqual(await ben.list(), [], 'without the retired key it cannot be read');
  benAccount.retired = [old];
  assert.deepEqual((await ben.list()).map((t) => t.name), ['Ana']);
  const entry = [...server.entries.values()][0];
  assert.ok(entry);
  entry.sealed = JSON.stringify({ ...JSON.parse(entry.sealed), format: 2 });
  await assert.rejects(ben.list(), isCode('update-needed'));
});

test('a grant that has already ended is not saved, and the exchange still answers', async () => {
  const { server, ana, ben, anaSync, opts } = setup();
  const made = await ana.invite({ name: 'Ana' });
  const joined = await ben.join(made.code, { name: 'Ben' });
  const realNow = Date.now;
  const start = realNow();
  await joined.allow({ name: 'Ana', expiresAt: start + 60_000 });
  Date.now = () => start + 120_000;
  try {
    assert.deepEqual(await made.check(), { name: 'Ben', answered: true, destination: null });
    assert.deepEqual(await trustedAccounts(anaSync, opts).resume(made.code, { name: 'Ana' }).check(), { name: 'Ben', answered: true, destination: null }, 'every later check too');
    assert.deepEqual(await ana.list(), []);
  } finally {
    Date.now = realNow;
  }
  assert.equal([...server.entries.values()].filter((e) => e.owner === 'ana').length, 0);
});

test('an exchange whose greeting is gone has ended, whatever answers are left', async () => {
  const { server, ana, ben } = setup();
  const made = await ana.invite({ name: 'Ana' });
  const joined = await ben.join(made.code, { name: 'Ben' });
  await joined.allow({ name: 'Ana' });
  const { id } = await trustCodeKeys(made.code);
  server.slots.delete(`${id}/hello`);
  await assert.rejects(made.check(), isCode('not-shared'));
  await assert.rejects(joined.check(), isCode('not-shared'));
  await assert.rejects(ben.join(made.code, { name: 'Ben' }), isCode('not-shared'));
  assert.equal((await ana.list()).length, 0);
});

// Built here from SPEC alone, so a change on both the sealing and the opening side still shows.
const hkdfSpec = async (ikm: Uint8Array, info: string) =>
  new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: new TextEncoder().encode(info) }, await crypto.subtle.importKey('raw', new Uint8Array(ikm), 'HKDF', false, ['deriveBits']), 256));
const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const sealSpec = async (raw: Uint8Array, plain: unknown, aad: Uint8Array<ArrayBuffer>) => {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const k = await crypto.subtle.importKey('raw', new Uint8Array(raw), 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, k, new TextEncoder().encode(JSON.stringify(plain))));
  return { nonce: b64(nonce), sealed: b64(sealed) };
};

test('entries, codes and messages are built as SPEC says', async () => {
  const code = 'C'.repeat(22);
  const secret = Buffer.from(code, 'base64url');
  const { id, key: codeKey } = await trustCodeKeys(code);
  assert.equal(id, Buffer.from((await hkdfSpec(secret, 'keepwell trust v1 exchange id')).subarray(0, 16)).toString('hex'));
  const token = key();
  const pairKey = key();
  const message = JSON.stringify({ format: 1, ...(await sealSpec(await hkdfSpec(secret, 'keepwell trust v1 exchange'), { name: 'Ben', grant: { token: b64(token), pairKey: b64(pairKey), expiresAt: null } }, fields('trust exchange', 1, id, 'b'))) });
  assert.deepEqual(await openTrustMessage({ id, key: codeKey, slot: 'b', sealed: message }), { name: 'Ben', grant: { token, pairKey, expiresAt: null } });
  const mine = await sealTrustMessage({ id, key: codeKey, slot: 'b', message: { name: 'Ben', grant: null } });
  const parsed = JSON.parse(mine) as { nonce: string; sealed: string };
  const k = await crypto.subtle.importKey('raw', await hkdfSpec(secret, 'keepwell trust v1 exchange'), 'AES-GCM', false, ['decrypt']);
  const opened = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(parsed.nonce, 'base64url'), additionalData: fields('trust exchange', 1, id, 'b') }, k, Buffer.from(parsed.sealed, 'base64url'));
  assert.deepEqual(JSON.parse(new TextDecoder().decode(opened)), { name: 'Ben', grant: null });

  const accountKey = key();
  const account = await keyIdOf(accountKey);
  const entryId = 'ef'.repeat(16);
  const entry = JSON.stringify({ format: 1, account, ...(await sealSpec(await hkdfSpec(accountKey, 'keepwell trust v1 entry'), { name: 'Cy', pairKey: b64(pairKey), token: b64(token) }, fields('trust entry', 1, entryId, 'destination', account))) });
  assert.deepEqual(await openTrustEntry({ id: entryId, kind: 'destination', sealed: entry, accountKeys: [accountKey] }), { name: 'Cy', pairKey, token });
});
