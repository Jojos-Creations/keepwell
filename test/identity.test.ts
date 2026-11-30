/** Signed-in identity: the scopes and nonce a sign-in sends, the ID token a device keeps, and a server's check of it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, createSyncSession, dropbox, googleDrive, memorySyncProvider, onedrive, tiamat } from '../src/index.js';
import type { SyncIdentityProvider, SyncKv, SyncProvider } from '../src/index.js';
import { verifyIdToken } from '../src/node.js';

const CLIENT = 'client-1';
const NOW = 1_800_000_000_000;
const TENANT = '11111111-2222-3333-4444-555555555555';
const CONSUMERS = '9188040d-6c67-4c5b-b112-36a304b66dad';
const GOOGLE_KEYS = 'https://www.googleapis.com/oauth2/v3/certs';
const MICROSOFT_KEYS = 'https://login.microsoftonline.com/common/discovery/v2.0/keys';
const DROPBOX_KEYS = 'https://www.dropbox.com/.well-known/jwks';
const TIAMAT = 'https://account.trytiamat.com';

const b64url = (bytes: Uint8Array | string): string => Buffer.from(bytes).toString('base64url');
const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const code = (c: string) => (e: unknown) => e instanceof SyncError && e.code === c;

interface Signer { kid: string; jwk: JsonWebKey; sign(claims: object, header?: object): Promise<string> }
async function signer(kid: string): Promise<Signer> {
  const alg = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
  const pair = await crypto.subtle.generateKey(alg, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return {
    kid,
    jwk,
    async sign(claims, header = {}) {
      const signed = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid, ...header }))}.${b64url(JSON.stringify(claims))}`;
      return `${signed}.${b64url(new Uint8Array(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(signed))))}`;
    },
  };
}
const key = await signer('k1');
const other = await signer('k2');

/** A provider's key endpoint: counts the reads, and serves whatever `keys` holds at the time. */
function keyServer(keys: object[]) {
  const seen: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    seen.push(String(url));
    return Response.json({ keys });
  }) as typeof fetch;
  return { seen, fetchFn, keys };
}
const published = (s: Signer, extra: object = {}) => ({ kty: 'RSA', use: 'sig', alg: 'RS256', kid: s.kid, n: s.jwk.n, e: s.jwk.e, ...extra });
const googleClaims = (extra: object = {}) => ({ iss: 'https://accounts.google.com', aud: CLIENT, azp: CLIENT, sub: 'g-123', email: 'ada@example.com', email_verified: true, name: 'Ada', iat: NOW / 1000 - 10, exp: NOW / 1000 + 3600, ...extra });
const microsoftClaims = (tid = TENANT, extra: object = {}) => ({ iss: `https://login.microsoftonline.com/${tid}/v2.0`, aud: CLIENT, sub: 'm-pairwise', oid: 'oid-1', tid, email: 'ada@contoso.example', name: 'Ada', iat: NOW / 1000 - 10, exp: NOW / 1000 + 3600, ...extra });
const dropboxClaims = (extra: object = {}) => ({ iss: 'https://www.dropbox.com', aud: CLIENT, sub: 'dbid:AAH4', email: 'ada@example.com', email_verified: true, given_name: 'Ada', family_name: 'Lovelace', iat: NOW / 1000 - 10, exp: NOW / 1000 + 3600, ...extra });
const tiamatClaims = (extra: object = {}) => ({ iss: TIAMAT, aud: CLIENT, sub: 'acct-1', email: 'ada@example.com', email_verified: true, iat: NOW / 1000 - 10, exp: NOW / 1000 + 3600, ...extra });
const check = (token: string, provider: SyncIdentityProvider, fetchFn: typeof fetch, extra: object = {}) => verifyIdToken(token, { provider, clientId: CLIENT, fetch: fetchFn, now: () => NOW, ...extra });

test('identity adds the OpenID scopes to Google and Microsoft sign-in, and only when asked', () => {
  assert.equal(googleDrive({ clientId: 'g' }).oauth.scope, 'https://www.googleapis.com/auth/drive.appdata');
  assert.equal(googleDrive({ clientId: 'g' }).oauth.identity, undefined);
  const g = googleDrive({ clientId: 'g', identity: true, folder: 'app' });
  assert.equal(g.oauth.scope, 'https://www.googleapis.com/auth/drive.appdata openid email profile');
  assert.equal(g.oauth.identity, 'google');
  assert.equal(g.account?.oauth.identity, 'google', 'the account folder signs in the same way');

  assert.equal(onedrive({ clientId: 'm' }).oauth.scope, 'https://graph.microsoft.com/Files.ReadWrite.AppFolder offline_access');
  const m = onedrive({ clientId: 'm', identity: true });
  assert.equal(m.oauth.scope, 'https://graph.microsoft.com/Files.ReadWrite.AppFolder offline_access openid email profile');
  assert.equal(m.oauth.identity, 'microsoft');
  assert.equal(onedrive({ clientId: 'm', identity: true, library: { driveId: 'd' } }).oauth.scope, 'https://graph.microsoft.com/Sites.Selected offline_access openid email profile');
});

/** A memory store that signs in as a provider made with identity does, against a token endpoint the test scripts. */
function device(answers: object[], identity: SyncIdentityProvider | null = 'google') {
  const base = memorySyncProvider();
  const provider: SyncProvider = identity ? { ...base, oauth: { ...base.oauth, scope: 'files openid email profile', identity } } : base;
  const requests: URLSearchParams[] = [];
  const fetchFn = (async (_url: string | URL | Request, init: RequestInit = {}) => {
    requests.push(new URLSearchParams(String(init.body)));
    return Response.json(answers.shift() ?? { access_token: 'a', refresh_token: 'r', expires_in: 3600 });
  }) as typeof fetch;
  // The engine stamps a token's expiry from the real clock, so the test's clock starts there.
  const clock = { t: Date.now() };
  const kv = memoryKv();
  const sync = createSync({ provider, kv, redirectUri: 'https://app.example/cb', fetch: fetchFn, now: () => clock.t });
  return { sync, kv, clock, requests, answers, provider };
}
const callback = (url: string) => `https://app.example/cb?code=c&state=${new URL(url).searchParams.get('state')}`;

test('a sign-in with identity sends a nonce, keeps the ID token that answers it, and says who signed in', async () => {
  const d = device([]);
  const url = await d.sync.signInUrl();
  const nonce = new URL(url).searchParams.get('nonce') ?? '';
  assert.ok(nonce.length >= 16, 'a random nonce when the app gives none');
  const idToken = await key.sign(googleClaims({ nonce }));
  d.answers.push({ access_token: 'a', refresh_token: 'r', expires_in: 3600, id_token: idToken });
  await d.sync.finishSignIn(callback(url));
  const who = await d.sync.identity();
  assert.deepEqual({ ...who, claims: undefined }, { provider: 'google', idToken, subject: 'g-123', email: 'ada@example.com', emailVerified: true, name: 'Ada', claims: undefined });
  assert.equal(who?.claims.nonce, nonce);
});

test('a sign-in takes the nonce an app server issued', async () => {
  const d = device([]);
  const url = await d.sync.signInUrl({ nonce: 'from-the-server' });
  assert.equal(new URL(url).searchParams.get('nonce'), 'from-the-server');
  d.answers.push({ access_token: 'a', refresh_token: 'r', id_token: await key.sign(googleClaims({ nonce: 'from-the-server' })) });
  await d.sync.finishSignIn(callback(url));
  assert.equal((await d.sync.identity())?.subject, 'g-123');
  await assert.rejects(d.sync.signInUrl({ nonce: '' }), TypeError);
});

test('an ID token that answers another nonce, or none, fails the sign-in and signs nobody in', async () => {
  for (const claims of [googleClaims({ nonce: 'someone-elses' }), googleClaims()]) {
    const d = device([]);
    const url = await d.sync.signInUrl();
    d.answers.push({ access_token: 'a', refresh_token: 'r', id_token: await key.sign(claims) });
    await assert.rejects(d.sync.finishSignIn(callback(url)), code('sign-in-failed'));
    assert.equal(await d.sync.status(), 'signed-out');
    await assert.rejects(d.sync.identity(), code('signed-out'));
  }
});

test('a provider made without identity sends no nonce, keeps no ID token and refuses a nonce', async () => {
  const d = device([], null);
  const url = await d.sync.signInUrl();
  assert.equal(new URL(url).searchParams.has('nonce'), false);
  d.answers.push({ access_token: 'a', refresh_token: 'r', id_token: await key.sign(googleClaims()) });
  await d.sync.finishSignIn(callback(url));
  assert.equal(await d.sync.identity(), null);
  assert.equal([...d.kv.map.values()].some((v) => v.includes('id_token') || v.includes('idToken')), false);
  await assert.rejects(d.sync.signInUrl({ nonce: 'n' }), TypeError);
});

test('identity is null when the provider returned no ID token', async () => {
  const d = device([]);
  const url = await d.sync.signInUrl();
  await d.sync.finishSignIn(callback(url));
  assert.equal(await d.sync.identity(), null);
});

test('a refresh brings a fresh ID token where the provider returns one, and keeps the last where it does not', async () => {
  const d = device([]);
  const url = await d.sync.signInUrl();
  const nonce = new URL(url).searchParams.get('nonce');
  const first = await key.sign(googleClaims({ nonce }));
  d.answers.push({ access_token: 'a1', refresh_token: 'r', expires_in: 3600, id_token: first });
  await d.sync.finishSignIn(callback(url));

  d.clock.t += 3600_000;
  const second = await key.sign(googleClaims({ name: 'Ada L', exp: d.clock.t / 1000 + 3600 }));
  d.answers.push({ access_token: 'a2', expires_in: 3600, id_token: second });
  const who = await d.sync.identity();
  assert.equal(who?.idToken, second);
  assert.equal(who?.name, 'Ada L');
  assert.equal(d.requests.at(-1)?.get('grant_type'), 'refresh_token');

  d.clock.t += 3600_000;
  d.answers.push({ access_token: 'a3', expires_in: 3600 });
  assert.equal((await d.sync.identity())?.idToken, second);
  assert.equal(d.requests.length, 3, 'the sign-in and two refreshes');
  assert.ok([...d.kv.map.values()].some((v) => v.includes('"a3"')), 'the refreshed tokens were stored with the kept ID token');
});

test('a session says who signed in, and null when signed out', async () => {
  const base = memorySyncProvider();
  const provider: SyncProvider = { ...base, oauth: { ...base.oauth, identity: 'microsoft' } };
  let idToken = '';
  const session = createSyncSession({
    kv: memoryKv(),
    providers: { memory: () => provider },
    sync: { redirectUri: 'https://app.example/cb', fetch: (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600, id_token: idToken })) as typeof fetch },
    host: { localDocs: async () => [], apply: async () => undefined },
  });
  assert.equal(await session.identity(), null);
  const url = await session.signInUrl('memory', { nonce: 'n-1' });
  assert.equal(new URL(url).searchParams.get('nonce'), 'n-1');
  idToken = await key.sign(microsoftClaims(TENANT, { nonce: 'n-1', email_verified: true }));
  await session.finishSignIn(callback(url));
  const who = await session.identity();
  assert.equal(who?.provider, 'microsoft');
  assert.equal(who?.subject, 'm-pairwise');
  assert.equal(who?.claims.oid, 'oid-1');
  assert.equal(who?.emailVerified, false, 'a Microsoft address is never reported as verified');
  await session.signOut();
  session.stop();
  assert.equal(await session.identity(), null);
});

test('a server accepts a Google token signed by Google for this app', async () => {
  const google = keyServer([published(other), published(key)]);
  const token = await key.sign(googleClaims({ nonce: 'n' }));
  const who = await check(token, 'google', google.fetchFn, { nonce: 'n' });
  assert.deepEqual({ ...who, claims: undefined }, { provider: 'google', idToken: token, subject: 'g-123', email: 'ada@example.com', emailVerified: true, name: 'Ada', claims: undefined });
  assert.deepEqual(google.seen, [GOOGLE_KEYS]);
  assert.equal((await check(await key.sign(googleClaims({ iss: 'accounts.google.com' })), 'google', google.fetchFn)).subject, 'g-123');
  assert.equal((await check(await key.sign(googleClaims({ aud: ['x', CLIENT] })), 'google', google.fetchFn)).subject, 'g-123');
  assert.equal((await verifyIdToken(token, { provider: 'google', clientId: ['web', CLIENT], fetch: google.fetchFn, now: () => NOW })).subject, 'g-123');
  assert.equal(google.seen.length, 1, 'the keys are read once and kept');
});

test('a server refuses an expired token, another app’s, another issuer’s, a bad signature and a wrong nonce', async () => {
  const google = keyServer([published(key)]);
  const refusedAs = (why: RegExp) => (e: unknown) => e instanceof SyncError && e.code === 'unauthorized' && e.status === 401 && why.test(e.message);
  const good = await key.sign(googleClaims({ nonce: 'n' }));
  await check(good, 'google', google.fetchFn);

  await assert.rejects(check(await key.sign(googleClaims({ exp: NOW / 1000 - 61 })), 'google', google.fetchFn), refusedAs(/expired/));
  assert.equal((await check(await key.sign(googleClaims({ exp: NOW / 1000 - 30 })), 'google', google.fetchFn)).subject, 'g-123', 'within the clock leeway');
  await assert.rejects(check(await key.sign(googleClaims({ exp: undefined })), 'google', google.fetchFn), refusedAs(/expired/));
  await assert.rejects(check(await key.sign(googleClaims({ iat: NOW / 1000 + 600 })), 'google', google.fetchFn), refusedAs(/not valid yet/));
  await assert.rejects(check(await key.sign(googleClaims({ aud: 'another-app' })), 'google', google.fetchFn), refusedAs(/another app/));
  await assert.rejects(check(await key.sign(googleClaims({ aud: [CLIENT, 'x'], azp: 'x' })), 'google', google.fetchFn), refusedAs(/another app/));
  await assert.rejects(check(await key.sign(googleClaims({ iss: 'https://accounts.example.com' })), 'google', google.fetchFn), refusedAs(/issuer/));
  await assert.rejects(check(good, 'google', google.fetchFn, { nonce: 'other' }), refusedAs(/nonce/));
  await assert.rejects(check(await key.sign(googleClaims()), 'google', google.fetchFn, { nonce: 'n' }), refusedAs(/nonce/));
  await assert.rejects(check(await key.sign(googleClaims({ sub: undefined })), 'google', google.fetchFn), refusedAs(/no one/));

  const [h, p, s] = good.split('.') as [string, string, string];
  const forgedClaims = b64url(JSON.stringify(googleClaims({ sub: 'someone-else' })));
  await assert.rejects(check(`${h}.${forgedClaims}.${s}`, 'google', google.fetchFn), refusedAs(/signature/));
  await assert.rejects(check(`${h}.${p}.${b64url(new Uint8Array(256))}`, 'google', google.fetchFn), refusedAs(/signature/));
  // Signed by a real key the provider does not publish, under the published key's id.
  await assert.rejects(check(await other.sign(googleClaims(), { kid: key.kid }), 'google', google.fetchFn), refusedAs(/signature/));
  await assert.rejects(check(`${b64url(JSON.stringify({ alg: 'none', kid: key.kid }))}.${p}.`, 'google', google.fetchFn), refusedAs(/not a signed token/));
  await assert.rejects(check(`${b64url(JSON.stringify({ alg: 'none', kid: key.kid }))}.${p}.AA`, 'google', google.fetchFn), refusedAs(/algorithm/));
  await assert.rejects(check(`${b64url(JSON.stringify({ alg: 'HS256', kid: key.kid }))}.${p}.${s}`, 'google', google.fetchFn), refusedAs(/algorithm/));
  await assert.rejects(check('not a token', 'google', google.fetchFn), refusedAs(/not a signed token/));
  // A Google token offered as a Microsoft one is checked against Microsoft's keys and issuers.
  await assert.rejects(check(good, 'microsoft', google.fetchFn), refusedAs(/tenant|issuer/));
});

test('a server reads the keys again for a key it has not seen, at most once a minute', async () => {
  const google = keyServer([published(key)]);
  let now = NOW;
  const at = (token: string) => verifyIdToken(token, { provider: 'google', clientId: CLIENT, fetch: google.fetchFn, now: () => now });
  await at(await key.sign(googleClaims()));
  const rotated = await other.sign(googleClaims());
  await assert.rejects(at(rotated), code('unauthorized'));
  assert.equal(google.seen.length, 1, 'an unknown key id just after a read is not worth another');
  now += 61_000;
  await assert.rejects(at(rotated), code('unauthorized'));
  assert.equal(google.seen.length, 2);
  await assert.rejects(at(rotated), code('unauthorized'));
  assert.equal(google.seen.length, 2);
  now += 61_000;
  google.keys.push(published(other));
  assert.equal((await at(rotated)).subject, 'g-123');
  assert.equal(google.seen.length, 3);
  now += 2 * 3600_000;
  assert.equal((await at(await other.sign(googleClaims({ exp: now / 1000 + 60 })))).subject, 'g-123');
  assert.equal(google.seen.length, 4, 'kept keys are read again after an hour');
});

test('a server that cannot read the provider’s keys says so, and refuses nothing as forged', async () => {
  const down = (async () => new Response('', { status: 503 })) as typeof fetch;
  await assert.rejects(check(await key.sign(googleClaims()), 'google', down), (e: unknown) => e instanceof SyncError && e.code === 'http' && e.status === 503);
});

test('a server accepts a Microsoft token from a work tenant and from a personal account', async () => {
  const microsoft = keyServer([
    published(key, { issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0' }),
    published(other, { issuer: `https://login.microsoftonline.com/${CONSUMERS}/v2.0` }),
  ]);
  const work = await check(await key.sign(microsoftClaims()), 'microsoft', microsoft.fetchFn);
  assert.deepEqual(microsoft.seen, [MICROSOFT_KEYS]);
  assert.equal(work.provider, 'microsoft');
  assert.equal(work.subject, 'm-pairwise');
  assert.equal(work.email, 'ada@contoso.example');
  assert.equal(work.emailVerified, false);
  assert.equal(work.claims.oid, 'oid-1');
  assert.equal(work.claims.tid, TENANT);
  assert.equal((await check(await other.sign(microsoftClaims(CONSUMERS)), 'microsoft', microsoft.fetchFn)).subject, 'm-pairwise');
  assert.equal((await check(await key.sign(microsoftClaims(TENANT, { email: undefined, name: undefined })), 'microsoft', microsoft.fetchFn)).email, null);
});

test('a server refuses a Microsoft token whose issuer, key or tenant does not fit', async () => {
  const microsoft = keyServer([
    published(key, { issuer: 'https://login.microsoftonline.com/{tenantid}/v2.0' }),
    published(other, { issuer: `https://login.microsoftonline.com/${CONSUMERS}/v2.0` }),
  ]);
  const refused = code('unauthorized');
  // The key for personal accounts signing as a work tenant.
  await assert.rejects(check(await other.sign(microsoftClaims()), 'microsoft', microsoft.fetchFn), refused);
  await assert.rejects(check(await key.sign(microsoftClaims(TENANT, { iss: `https://login.microsoftonline.com/${CONSUMERS}/v2.0` })), 'microsoft', microsoft.fetchFn), refused);
  await assert.rejects(check(await key.sign(microsoftClaims(TENANT, { iss: `https://sts.windows.net/${TENANT}/` })), 'microsoft', microsoft.fetchFn), refused);
  await assert.rejects(check(await key.sign(microsoftClaims(TENANT, { iss: 'https://login.microsoftonline.com/common/v2.0' })), 'microsoft', microsoft.fetchFn), refused);
  await assert.rejects(check(await key.sign(microsoftClaims(TENANT, { tid: undefined })), 'microsoft', microsoft.fetchFn), refused);
  await assert.rejects(check(await key.sign(microsoftClaims(TENANT, { aud: 'another-app' })), 'microsoft', microsoft.fetchFn), refused);

  const work = await key.sign(microsoftClaims());
  const personal = await other.sign(microsoftClaims(CONSUMERS));
  assert.equal((await check(work, 'microsoft', microsoft.fetchFn, { tenant: TENANT.toUpperCase() })).subject, 'm-pairwise');
  assert.equal((await check(work, 'microsoft', microsoft.fetchFn, { tenant: 'organizations' })).subject, 'm-pairwise');
  assert.equal((await check(personal, 'microsoft', microsoft.fetchFn, { tenant: 'consumers' })).subject, 'm-pairwise');
  await assert.rejects(check(work, 'microsoft', microsoft.fetchFn, { tenant: 'consumers' }), refused);
  await assert.rejects(check(personal, 'microsoft', microsoft.fetchFn, { tenant: 'organizations' }), refused);
  await assert.rejects(check(personal, 'microsoft', microsoft.fetchFn, { tenant: TENANT }), refused);
  await assert.rejects(check(work, 'microsoft', microsoft.fetchFn, { tenant: 'contoso.example' }), TypeError);
  await assert.rejects(verifyIdToken(work, { provider: 'microsoft', clientId: [], fetch: microsoft.fetchFn }), TypeError);
});

test('checks that arrive together share one read of the keys', async () => {
  const google = keyServer([published(key)]);
  const tokens = await Promise.all(Array.from({ length: 8 }, (_, i) => key.sign(googleClaims({ sub: `g-${i}` }))));
  const all = await Promise.all(tokens.map((t) => check(t, 'google', google.fetchFn)));
  assert.deepEqual(all.map((w) => w.subject), ['g-0', 'g-1', 'g-2', 'g-3', 'g-4', 'g-5', 'g-6', 'g-7']);
  assert.equal(google.seen.length, 1);
});

test('a failed read of the keys is not tried again for a minute, and kept keys still check their tokens', async () => {
  let up = false;
  const seen: string[] = [];
  const fetchFn = (async (url: string | URL | Request) => {
    seen.push(String(url));
    return up ? Response.json({ keys: [published(key)] }) : new Response('', { status: 503 });
  }) as typeof fetch;
  let now = NOW;
  const at = (token: string) => verifyIdToken(token, { provider: 'google', clientId: CLIENT, fetch: fetchFn, now: () => now });
  const isDown = (e: unknown) => e instanceof SyncError && e.code === 'http' && e.status === 503;
  const token = await key.sign(googleClaims({ exp: NOW / 1000 + 4 * 3600 }));
  await assert.rejects(at(token), isDown);
  await assert.rejects(at(token), isDown);
  await assert.rejects(Promise.all([at(token), at(token)]), isDown);
  assert.equal(seen.length, 1);
  up = true;
  await assert.rejects(at(token), isDown, 'still inside the minute');
  now += 61_000;
  assert.equal((await at(token)).subject, 'g-123');
  assert.equal(seen.length, 2);

  up = false;
  now += 2 * 3600_000;
  assert.equal((await at(token)).subject, 'g-123', 'the keys it holds, when a fresh read fails');
  assert.equal((await at(token)).subject, 'g-123');
  assert.equal(seen.length, 3);
  await assert.rejects(at(await other.sign(googleClaims({ exp: now / 1000 + 60 }))), isDown, 'a key it does not hold cannot be checked');
  assert.equal(seen.length, 3);

  const later = await key.sign(googleClaims({ exp: NOW / 1000 + 48 * 3600 }));
  now = NOW + 61_000 + 23 * 3600_000;
  assert.equal((await at(later)).subject, 'g-123', 'within a day of the read');
  now = NOW + 61_000 + 24 * 3600_000 + 1;
  await assert.rejects(at(later), isDown, 'a key read over a day ago is no longer trusted through an outage');
  await assert.rejects(at(later), isDown);
});

test('a provider that cannot be reached at all is reported as http, whatever the fetch threw', async () => {
  const token = await key.sign(googleClaims());
  for (const thrown of [new TypeError('fetch failed'), undefined, 'boom']) {
    let reads = 0;
    const fetchFn = (async () => {
      reads++;
      throw thrown;
    }) as typeof fetch;
    const unreachable = (e: unknown) => e instanceof SyncError && e.code === 'http' && e.message.includes('googleapis.com');
    await assert.rejects(check(token, 'google', fetchFn), unreachable);
    await assert.rejects(check(token, 'google', fetchFn), unreachable);
    assert.equal(reads, 1);
  }
});

test('a key answer that is not a key set is reported as the provider’s failure', async () => {
  const isHttp = code('http');
  const token = await key.sign(googleClaims());
  for (const body of ['not json', '{"keys":"none"}', '{}', 'null']) {
    await assert.rejects(check(token, 'google', (async () => new Response(body)) as typeof fetch), isHttp, body);
  }
  const odd = keyServer([null as unknown as object, 'x' as unknown as object, { kid: 7 }, published(key)]);
  assert.equal((await check(token, 'google', odd.fetchFn)).subject, 'g-123', 'entries that are not keys are passed over');
});

test('a server refuses white space in a token, several audiences without azp, and a Microsoft key that states no issuer', async () => {
  const refused = code('unauthorized');
  const google = keyServer([published(key)]);
  const good = await key.sign(googleClaims());
  const [h, p, s] = good.split('.') as [string, string, string];
  await check(good, 'google', google.fetchFn);
  for (const spelled of [`${h}.${p}. ${s}`, `${h}.${p}.${s}\n`, ` ${good}`, `${h}.${p.slice(0, 4)} ${p.slice(4)}.${s}`, `${h}.${p}.${s}=`]) {
    await assert.rejects(check(spelled, 'google', google.fetchFn), refused, JSON.stringify(spelled));
  }
  // The last character of each part has spare bits; set, they decode to the same bytes.
  const respell = (part: string) => part.slice(0, -1) + 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.indexOf(part.slice(-1)) ^ 1];
  assert.equal(s.length % 4, 2, 'a 256-byte signature leaves four spare bits');
  assert.deepEqual(Buffer.from(respell(s), 'base64url'), Buffer.from(s, 'base64url'));
  await assert.rejects(check(`${h}.${p}.${respell(s)}`, 'google', google.fetchFn), refused);
  await assert.rejects(check(await key.sign(googleClaims({ aud: [CLIENT, 'x'], azp: undefined })), 'google', google.fetchFn), refused);
  assert.equal((await check(await key.sign(googleClaims({ azp: undefined })), 'google', google.fetchFn)).subject, 'g-123', 'one audience needs no azp');

  const microsoft = keyServer([published(key), published(other, { issuer: 7 })]);
  await assert.rejects(check(await key.sign(microsoftClaims()), 'microsoft', microsoft.fetchFn), refused);
  await assert.rejects(check(await other.sign(microsoftClaims()), 'microsoft', microsoft.fetchFn), refused);
});

test('a server check refuses an empty nonce and a missing client id as mistakes in the call', async () => {
  const google = keyServer([published(key)]);
  const token = await key.sign(googleClaims({ nonce: '' }));
  await assert.rejects(check(token, 'google', google.fetchFn, { nonce: '' }), TypeError);
  await assert.rejects(verifyIdToken(token, { provider: 'google', clientId: undefined as unknown as string, fetch: google.fetchFn }), TypeError);
  await assert.rejects(verifyIdToken(token, { provider: 'google', clientId: [''], fetch: google.fetchFn }), TypeError);
  assert.equal(google.seen.length, 0);
});

test('a provider that renews its sign-in by its own means keeps the ID token', async () => {
  const d = device([]);
  const refreshed: string[] = [];
  const provider: SyncProvider = { ...d.provider, refresh: async (t) => {
    refreshed.push(t.access);
    return { access: 'renewed', refresh: t.refresh, expiresAt: Date.now() + 3 * 3600_000 };
  } };
  const sync = createSync({ provider, kv: d.kv, redirectUri: 'https://app.example/cb', fetch: (async () => Response.json(d.answers.shift())) as typeof fetch, now: () => d.clock.t });
  const url = await sync.signInUrl();
  const idToken = await key.sign(googleClaims({ nonce: new URL(url).searchParams.get('nonce') }));
  d.answers.push({ access_token: 'a1', refresh_token: 'r', expires_in: 3600, id_token: idToken });
  await sync.finishSignIn(callback(url));
  d.clock.t += 3600_000;
  assert.equal((await sync.identity())?.idToken, idToken);
  assert.deepEqual(refreshed, ['a1']);
  assert.equal(await sync.accessToken(), 'renewed');
});

test('identity adds the OpenID scopes to Dropbox and Tiamat sign-in, and only when asked', () => {
  assert.equal(dropbox({ clientId: 'k' }).oauth.scope, undefined, 'without identity Dropbox asks for all the app has');
  assert.equal(dropbox({ clientId: 'k', accountInfo: true }).oauth.scope, undefined);
  assert.equal(dropbox({ clientId: 'k' }).oauth.identity, undefined);
  const d = dropbox({ clientId: 'k', identity: true, folder: 'app' });
  assert.equal(d.oauth.scope, 'files.content.read files.content.write files.metadata.read openid email profile');
  assert.equal(d.oauth.identity, 'dropbox');
  assert.equal(d.oauth.authorizeParams?.token_access_type, 'offline');
  assert.equal(d.account?.oauth.scope, d.oauth.scope, 'the account folder signs in the same way');
  const withSpace = dropbox({ clientId: 'k', identity: true, accountInfo: true, folder: 'app' });
  assert.equal(withSpace.oauth.scope, 'files.content.read files.content.write files.metadata.read account_info.read openid email profile');
  assert.equal(withSpace.account?.oauth.scope, withSpace.oauth.scope);

  assert.equal(tiamat({ clientId: 't' }).oauth.scope, 'store');
  assert.equal(tiamat({ clientId: 't' }).oauth.identity, undefined);
  const t = tiamat({ clientId: 't', identity: true, folder: 'app' });
  assert.equal(t.oauth.scope, 'store openid email');
  assert.equal(t.oauth.identity, 'tiamat');
  assert.equal(t.account?.oauth.identity, 'tiamat');
});

test('a Dropbox sign-in keeps an ID token that carries no nonce, and refuses one that answers another sign-in', async () => {
  const d = device([], 'dropbox');
  const url = await d.sync.signInUrl();
  assert.ok(new URL(url).searchParams.get('nonce'), 'the nonce is still sent');
  const idToken = await key.sign(dropboxClaims());
  d.answers.push({ access_token: 'a', refresh_token: 'r', id_token: idToken });
  await d.sync.finishSignIn(callback(url));
  assert.deepEqual({ ...(await d.sync.identity()), claims: undefined }, { provider: 'dropbox', idToken, subject: 'dbid:AAH4', email: 'ada@example.com', emailVerified: true, name: 'Ada Lovelace', claims: undefined });

  const answered = device([], 'dropbox');
  const second = await answered.sync.signInUrl();
  answered.answers.push({ access_token: 'a', refresh_token: 'r', id_token: await key.sign(dropboxClaims({ nonce: new URL(second).searchParams.get('nonce') })) });
  await answered.sync.finishSignIn(callback(second));
  assert.equal((await answered.sync.identity())?.subject, 'dbid:AAH4');

  const replayed = device([], 'dropbox');
  const third = await replayed.sync.signInUrl();
  replayed.answers.push({ access_token: 'a', refresh_token: 'r', id_token: await key.sign(dropboxClaims({ nonce: 'someone-elses' })) });
  await assert.rejects(replayed.sync.finishSignIn(callback(third)), code('sign-in-failed'));
  assert.equal(await replayed.sync.status(), 'signed-out');

  for (const nonce of [7, '', ['x'], null]) {
    const odd = device([], 'dropbox');
    const fourth = await odd.sync.signInUrl();
    odd.answers.push({ access_token: 'a', refresh_token: 'r', id_token: await key.sign(dropboxClaims({ nonce })) });
    await assert.rejects(odd.sync.finishSignIn(callback(fourth)), code('sign-in-failed'), JSON.stringify(nonce));
  }
});

test('a Tiamat sign-in says who signed in, and its ID token must answer the nonce', async () => {
  const d = device([], 'tiamat');
  const url = await d.sync.signInUrl();
  const idToken = await key.sign(tiamatClaims({ nonce: new URL(url).searchParams.get('nonce'), email: undefined, email_verified: undefined }));
  d.answers.push({ access_token: 'a', refresh_token: 'r', id_token: idToken });
  await d.sync.finishSignIn(callback(url));
  assert.deepEqual({ ...(await d.sync.identity()), claims: undefined }, { provider: 'tiamat', idToken, subject: 'acct-1', email: null, emailVerified: false, name: null, claims: undefined });

  const bare = device([], 'tiamat');
  const second = await bare.sync.signInUrl();
  bare.answers.push({ access_token: 'a', refresh_token: 'r', id_token: await key.sign(tiamatClaims()) });
  await assert.rejects(bare.sync.finishSignIn(callback(second)), code('sign-in-failed'));
});

test('a name is the whole one when stated, else the halves that are', async () => {
  const dropboxKeys = keyServer([published(key)]);
  const named = async (extra: object) => (await check(await key.sign(dropboxClaims(extra)), 'dropbox', dropboxKeys.fetchFn)).name;
  assert.equal(await named({}), 'Ada Lovelace');
  assert.equal(await named({ name: 'Countess' }), 'Countess');
  assert.equal(await named({ family_name: undefined }), 'Ada');
  assert.equal(await named({ given_name: '', family_name: 'Lovelace' }), 'Lovelace');
  assert.equal(await named({ given_name: undefined, family_name: undefined }), null);
});

test('a server accepts a Dropbox token signed by Dropbox for this app, and refuses what does not fit', async () => {
  const dropboxKeys = keyServer([published(key)]);
  const unauthorized = (why: RegExp) => (e: unknown) => e instanceof SyncError && e.code === 'unauthorized' && why.test(e.message);
  const token = await key.sign(dropboxClaims());
  const who = await check(token, 'dropbox', dropboxKeys.fetchFn);
  assert.deepEqual({ ...who, claims: undefined }, { provider: 'dropbox', idToken: token, subject: 'dbid:AAH4', email: 'ada@example.com', emailVerified: true, name: 'Ada Lovelace', claims: undefined });
  assert.deepEqual(dropboxKeys.seen, [DROPBOX_KEYS]);
  assert.equal((await check(await key.sign(dropboxClaims({ email_verified: false })), 'dropbox', dropboxKeys.fetchFn)).emailVerified, false);
  assert.equal((await check(await key.sign(dropboxClaims({ nonce: 'n' })), 'dropbox', dropboxKeys.fetchFn, { nonce: 'n' })).subject, 'dbid:AAH4');

  // The server is never lenient about a nonce it was given: only the device, which got the token from Dropbox itself, is.
  await assert.rejects(check(token, 'dropbox', dropboxKeys.fetchFn, { nonce: 'n' }), unauthorized(/nonce/));
  await assert.rejects(check(await key.sign(dropboxClaims({ iss: 'https://www.dropbox.com/' })), 'dropbox', dropboxKeys.fetchFn), unauthorized(/issuer/));
  await assert.rejects(check(await key.sign(dropboxClaims({ iss: 'https://accounts.google.com' })), 'dropbox', dropboxKeys.fetchFn), unauthorized(/issuer/));
  await assert.rejects(check(await key.sign(dropboxClaims({ aud: 'another-app' })), 'dropbox', dropboxKeys.fetchFn), unauthorized(/another app/));
  await assert.rejects(check(await key.sign(dropboxClaims({ exp: NOW / 1000 - 61 })), 'dropbox', dropboxKeys.fetchFn), unauthorized(/expired/));
  await assert.rejects(check(await other.sign(dropboxClaims(), { kid: key.kid }), 'dropbox', dropboxKeys.fetchFn), unauthorized(/signature/));
  await assert.rejects(check(await other.sign(dropboxClaims()), 'dropbox', dropboxKeys.fetchFn), unauthorized(/unknown signing key/));
  // A Google token, good at Google, is checked against Dropbox's issuer when offered as Dropbox's.
  await assert.rejects(check(await key.sign(googleClaims()), 'dropbox', dropboxKeys.fetchFn), unauthorized(/issuer/));
});

test('a server accepts a Tiamat token from the account server it names, and from no other', async () => {
  const account = keyServer([published(key)]);
  const unauthorized = (why: RegExp) => (e: unknown) => e instanceof SyncError && e.code === 'unauthorized' && why.test(e.message);
  const token = await key.sign(tiamatClaims({ nonce: 'n' }));
  const who = await check(token, 'tiamat', account.fetchFn, { nonce: 'n' });
  assert.deepEqual({ ...who, claims: undefined }, { provider: 'tiamat', idToken: token, subject: 'acct-1', email: 'ada@example.com', emailVerified: true, name: null, claims: undefined });
  assert.deepEqual(account.seen, [`${TIAMAT}/.well-known/jwks.json`]);
  assert.equal((await check(await key.sign(tiamatClaims({ email: undefined, email_verified: undefined })), 'tiamat', account.fetchFn)).email, null);
  await assert.rejects(check(await key.sign(tiamatClaims()), 'tiamat', account.fetchFn, { nonce: 'n' }), unauthorized(/nonce/));
  await assert.rejects(check(await key.sign(tiamatClaims({ iss: 'https://account.example.com' })), 'tiamat', account.fetchFn), unauthorized(/issuer/));
  await assert.rejects(check(await other.sign(tiamatClaims(), { kid: key.kid }), 'tiamat', account.fetchFn), unauthorized(/signature/));

  // Another account server: its own keys, and its own name as the issuer.
  const own = keyServer([published(other)]);
  const ownToken = await other.sign(tiamatClaims({ iss: 'https://account.example.com' }));
  assert.equal((await check(ownToken, 'tiamat', own.fetchFn, { origin: 'https://account.example.com' })).subject, 'acct-1');
  assert.deepEqual(own.seen, ['https://account.example.com/.well-known/jwks.json']);
  await assert.rejects(check(await other.sign(tiamatClaims()), 'tiamat', own.fetchFn, { origin: 'https://account.example.com' }), unauthorized(/issuer/));
  await assert.rejects(check(ownToken, 'tiamat', account.fetchFn), unauthorized(/unknown signing key|issuer/));
});

test('a server check refuses an origin that is not one, an origin for another provider, and a provider it does not know', async () => {
  const account = keyServer([published(key)]);
  const token = await key.sign(tiamatClaims());
  for (const origin of ['https://account.trytiamat.com/', 'https://account.trytiamat.com/v1', 'account.trytiamat.com', 'ftp://account.trytiamat.com', '']) {
    await assert.rejects(check(token, 'tiamat', account.fetchFn, { origin }), TypeError, origin);
  }
  await assert.rejects(check(token, 'google', account.fetchFn, { origin: TIAMAT }), TypeError);
  await assert.rejects(check(token, 'apple' as SyncIdentityProvider, account.fetchFn), TypeError);
  assert.equal(account.seen.length, 0);
});
