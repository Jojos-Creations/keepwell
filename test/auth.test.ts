/** The OAuth 2 sign-in on its own: the authorize URL, the code exchange, the refresh, and how a refusal is told apart. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { authorizeUrl, exchangeCode, refreshTokens, type Tokens } from '../src/auth.js';
import { SyncError, type SyncKv, type SyncOAuth } from '../src/types.js';

const REDIRECT = 'https://app.example/cb';
const PENDING = 'pending';
const oauth: SyncOAuth = { authorizeUrl: 'https://auth.example/authorize', tokenUrl: 'https://auth.example/token', clientId: 'client-1', scope: 'files' };
const google: SyncOAuth = { ...oauth, clientSecret: 'public-secret', scope: 'openid files', identity: 'google' };

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const b64url = (s: string): string => Buffer.from(s).toString('base64url');
const idToken = (claims: object): string => `${b64url(JSON.stringify({ alg: 'RS256' }))}.${b64url(JSON.stringify({ sub: 'u1', ...claims }))}.sig`;
const failed = (code: string, message?: string, status?: number) => (e: unknown) =>
  e instanceof SyncError && e.code === code && (message === undefined || e.message.includes(message)) && e.status === status;

interface Seen { url: string; body: URLSearchParams; init: RequestInit }
function tokenServer(answers: (Response | object)[]) {
  const seen: Seen[] = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    seen.push({ url: String(input), body: new URLSearchParams(String(init.body)), init });
    const next = answers.shift() ?? { access_token: 'a', refresh_token: 'r', expires_in: 3600 };
    return next instanceof Response ? next : Response.json(next);
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}

async function started(provider: SyncOAuth, kv = memoryKv()) {
  const url = new URL(await authorizeUrl(provider, REDIRECT, kv, PENDING));
  const state = url.searchParams.get('state') ?? '';
  return { kv, url, state, callback: (extra = '') => `${REDIRECT}?code=the-code&state=${encodeURIComponent(state)}${extra}` };
}

test('the authorize URL asks for a code with an S256 challenge of the verifier it keeps', async () => {
  const { kv, url, state } = await started({ ...oauth, authorizeParams: { access_type: 'offline' } });
  const pending = JSON.parse(kv.map.get(PENDING) ?? '{}') as { state: string; verifier: string; nonce?: string };
  assert.equal(`${url.origin}${url.pathname}`, oauth.authorizeUrl);
  assert.equal(url.searchParams.get('client_id'), 'client-1');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('redirect_uri'), REDIRECT);
  assert.equal(url.searchParams.get('scope'), 'files');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(pending.verifier).digest('base64url'));
  assert.equal(state, pending.state);
  assert.ok(state.length >= 22 && pending.verifier.length >= 43, 'at least 128 bits of state and the shortest verifier RFC 7636 allows');
  assert.equal(url.searchParams.has('nonce'), false, 'a provider without identity is sent no nonce');
  assert.equal(pending.nonce, undefined);
});

test('a provider with identity is sent a nonce, generated or given, and kept with the pending sign-in', async () => {
  const kv = memoryKv();
  const given = new URL(await authorizeUrl(google, REDIRECT, kv, PENDING, 'app-nonce'));
  assert.equal(given.searchParams.get('nonce'), 'app-nonce');
  assert.equal(JSON.parse(kv.map.get(PENDING) ?? '{}').nonce, 'app-nonce');
  const made = new URL(await authorizeUrl(google, REDIRECT, kv, PENDING));
  assert.ok((made.searchParams.get('nonce') ?? '').length >= 22);
  await assert.rejects(authorizeUrl(google, REDIRECT, kv, PENDING, ''), TypeError);
  await assert.rejects(authorizeUrl(oauth, REDIRECT, kv, PENDING, 'n'), TypeError);
});

test('the code is exchanged with the verifier, the redirect URI, a deadline, and the client secret only when set', async () => {
  const plain = await started(oauth);
  const server = tokenServer([]);
  const tokens = await exchangeCode(server.fetch, oauth, REDIRECT, plain.callback(), plain.kv, PENDING);
  const sent = server.seen[0];
  assert.equal(sent?.url, oauth.tokenUrl);
  assert.equal(sent?.init.method, 'POST');
  assert.ok(sent?.init.signal instanceof AbortSignal);
  assert.equal(sent?.init.redirect, 'manual', 'a redirect is not followed with the verifier and secret in the body');
  assert.equal(sent?.body.get('grant_type'), 'authorization_code');
  assert.equal(sent?.body.get('code'), 'the-code');
  assert.equal(sent?.body.get('redirect_uri'), REDIRECT);
  assert.equal(sent?.body.get('client_id'), 'client-1');
  assert.equal(sent?.body.has('client_secret'), false);
  assert.match(new Headers(sent?.init.headers).get('content-type') ?? '', /^application\/x-www-form-urlencoded/);
  assert.equal(tokens.access, 'a');
  assert.equal(tokens.refresh, 'r');
  assert.equal(plain.kv.map.get(PENDING), '', 'the pending sign-in is cleared');

  const secret = await started({ ...oauth, clientSecret: 'public-secret' });
  const withSecret = tokenServer([]);
  await exchangeCode(withSecret.fetch, { ...oauth, clientSecret: 'public-secret' }, REDIRECT, secret.callback(), secret.kv, PENDING);
  assert.equal(withSecret.seen[0]?.body.get('client_secret'), 'public-secret');
});

test('the verifier sent is the one the authorize URL was made from', async () => {
  const s = await started(oauth);
  const verifier = (JSON.parse(s.kv.map.get(PENDING) ?? '{}') as { verifier: string }).verifier;
  const server = tokenServer([]);
  await exchangeCode(server.fetch, oauth, REDIRECT, s.callback(), s.kv, PENDING);
  assert.equal(server.seen[0]?.body.get('code_verifier'), verifier);
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), s.url.searchParams.get('code_challenge'));
});

test('a callback the provider marked as an error fails the sign-in with its words, and asks no token', async () => {
  const s = await started(oauth);
  const server = tokenServer([]);
  await assert.rejects(exchangeCode(server.fetch, oauth, REDIRECT, `${REDIRECT}?error=access_denied&error_description=no+thanks&state=${s.state}`, s.kv, PENDING), failed('sign-in-failed', 'provider said access_denied: no thanks'));
  assert.equal(server.seen.length, 0);
  assert.equal(s.kv.map.get(PENDING), '');
});

test('a callback with another state, no state, no code, or no pending sign-in was not started on this device', async () => {
  const notStarted = failed('sign-in-failed', 'this sign-in was not started on this device');
  for (const callback of [`${REDIRECT}?code=c&state=other`, `${REDIRECT}?code=c`, (s: string) => `${REDIRECT}?state=${s}`] as const) {
    const s = await started(oauth);
    const server = tokenServer([]);
    await assert.rejects(exchangeCode(server.fetch, oauth, REDIRECT, typeof callback === 'string' ? callback : callback(s.state), s.kv, PENDING), notStarted);
    assert.equal(server.seen.length, 0);
  }
  const server = tokenServer([]);
  await assert.rejects(exchangeCode(server.fetch, oauth, REDIRECT, `${REDIRECT}?code=c&state=s`, memoryKv(), PENDING), notStarted);
  const s = await started(oauth);
  await exchangeCode(tokenServer([]).fetch, oauth, REDIRECT, s.callback(), s.kv, PENDING);
  await assert.rejects(exchangeCode(tokenServer([]).fetch, oauth, REDIRECT, s.callback(), s.kv, PENDING), notStarted, 'a callback is used once');
});

test('an iss parameter on the callback is not compared, since no provider here has a known issuer', async () => {
  const s = await started(oauth);
  const tokens = await exchangeCode(tokenServer([]).fetch, oauth, REDIRECT, s.callback('&iss=https%3A%2F%2Faccounts.google.com'), s.kv, PENDING);
  assert.equal(tokens.access, 'a');
});

test('the token endpoint refusing with 400 or 401 fails a sign-in and signs out a refresh; any other failure is an HTTP error with its status', async () => {
  for (const status of [400, 401]) {
    const s = await started(oauth);
    const server = tokenServer([Response.json({ error: 'invalid_grant' }, { status })]);
    await assert.rejects(exchangeCode(server.fetch, oauth, REDIRECT, s.callback(), s.kv, PENDING), failed('sign-in-failed', 'invalid_grant', status));
    await assert.rejects(refreshTokens(tokenServer([new Response('invalid_grant', { status })]).fetch, oauth, { access: 'a', refresh: 'r', expiresAt: 0 }), failed('signed-out', 'token request refused: invalid_grant', status));
  }
  for (const status of [403, 429, 500, 503]) {
    await assert.rejects(refreshTokens(tokenServer([new Response('busy', { status })]).fetch, oauth, { access: 'a', refresh: 'r', expiresAt: 0 }), failed('http', `HTTP ${status}`, status));
  }
  const s = await started(oauth);
  await assert.rejects(exchangeCode(tokenServer([new Response('down', { status: 502 })]).fetch, oauth, REDIRECT, s.callback(), s.kv, PENDING), failed('http', 'HTTP 502', 502));
});

test('a first exchange with no refresh token fails the sign-in', async () => {
  const s = await started(oauth);
  await assert.rejects(exchangeCode(tokenServer([{ access_token: 'a', expires_in: 3600 }]).fetch, oauth, REDIRECT, s.callback(), s.kv, PENDING), failed('sign-in-failed', 'the provider returned no refresh token'));
});

test('a refresh that omits the refresh token or the ID token keeps the previous ones', async () => {
  const before = Date.now();
  const old: Tokens = { access: 'a0', refresh: 'r0', expiresAt: 0, idToken: 'id-0' };
  const server = tokenServer([{ access_token: 'a1', expires_in: 60 }]);
  const fresh = await refreshTokens(server.fetch, google, old);
  assert.deepEqual({ ...fresh, expiresAt: 0 }, { access: 'a1', refresh: 'r0', expiresAt: 0, idToken: 'id-0' });
  assert.ok(fresh.expiresAt >= before + 60_000 && fresh.expiresAt <= Date.now() + 60_000);
  const sent = server.seen[0];
  assert.equal(sent?.body.get('grant_type'), 'refresh_token');
  assert.equal(sent?.body.get('refresh_token'), 'r0');
  assert.equal(sent?.body.get('client_id'), 'client-1');
  assert.equal(sent?.body.get('client_secret'), 'public-secret');
  assert.ok(sent?.init.signal instanceof AbortSignal);

  const rotated = await refreshTokens(tokenServer([{ access_token: 'a2', refresh_token: 'r2', id_token: 'id-2' }]).fetch, google, old);
  assert.equal(rotated.refresh, 'r2');
  assert.equal(rotated.idToken, 'id-2');
  assert.ok(rotated.expiresAt >= before + 3_600_000, 'no expires_in counts as an hour');
  const empty = await refreshTokens(tokenServer([{ access_token: 'a3', id_token: '' }]).fetch, google, old);
  assert.equal(empty.idToken, 'id-0', 'an empty ID token is no ID token');
  const noIdentity = await refreshTokens(tokenServer([{ access_token: 'a4', id_token: 'id-4' }]).fetch, oauth, old);
  assert.equal('idToken' in noIdentity, false, 'a provider without identity keeps no ID token');
});

test('an ID token must answer this sign-in\'s nonce', async () => {
  const s = await started(google);
  const nonce = s.url.searchParams.get('nonce');
  const tokens = await exchangeCode(tokenServer([{ access_token: 'a', refresh_token: 'r', id_token: idToken({ nonce }) }]).fetch, google, REDIRECT, s.callback(), s.kv, PENDING);
  assert.equal(tokens.idToken, idToken({ nonce }));

  const notThis = failed('sign-in-failed', 'the ID token does not answer this sign-in');
  for (const claims of [{ nonce: 'someone-elses' }, {}, { nonce: 7 }]) {
    const t = await started(google);
    await assert.rejects(exchangeCode(tokenServer([{ access_token: 'a', refresh_token: 'r', id_token: idToken(claims) }]).fetch, google, REDIRECT, t.callback(), t.kv, PENDING), notThis);
  }
});

test('a Dropbox ID token may carry no nonce, but one it carries must be this sign-in\'s', async () => {
  const dropbox: SyncOAuth = { ...oauth, scope: 'openid', identity: 'dropbox' };
  const bare = await started(dropbox);
  const kept = await exchangeCode(tokenServer([{ access_token: 'a', refresh_token: 'r', id_token: idToken({}) }]).fetch, dropbox, REDIRECT, bare.callback(), bare.kv, PENDING);
  assert.equal(kept.idToken, idToken({}));
  const other = await started(dropbox);
  await assert.rejects(exchangeCode(tokenServer([{ access_token: 'a', refresh_token: 'r', id_token: idToken({ nonce: 'x' }) }]).fetch, dropbox, REDIRECT, other.callback(), other.kv, PENDING), failed('sign-in-failed', 'the ID token does not answer this sign-in'));
});

test('a callback that states its state or its code twice, or answers with tokens, was not started on this device', async () => {
  for (const twice of [(state: string) => `&state=${encodeURIComponent(state)}`, () => '&code=another', () => '&id_token=x', () => '&token=x']) {
    const s = await started(oauth);
    const server = tokenServer([]);
    await assert.rejects(exchangeCode(server.fetch, oauth, REDIRECT, s.callback(twice(s.state)), s.kv, PENDING), failed('sign-in-failed', 'this sign-in was not started on this device'));
    assert.equal(server.seen.length, 0);
  }
});

test('a refresh with no refresh token to send signs out without asking', async () => {
  const server = tokenServer([]);
  await assert.rejects(refreshTokens(server.fetch, oauth, { access: 'a', refresh: '', expiresAt: 0 }), failed('signed-out', 'no refresh token'));
  assert.equal(server.seen.length, 0);
});

test('a token endpoint on plain http, as a local account server is, is still asked', async () => {
  const local: SyncOAuth = { ...oauth, tokenUrl: 'http://127.0.0.1:8787/oauth/token' };
  const server = tokenServer([]);
  await refreshTokens(server.fetch, local, { access: 'a', refresh: 'r', expiresAt: 0 });
  assert.equal(server.seen[0]?.url, local.tokenUrl);
});
