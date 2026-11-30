/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Who signed in: the OpenID Connect ID token a provider returns, read on the device and checked on a server. */
import { b64url, fromB64url, fromUtf8, utf8 } from './bytes.js';
import type { Fetch } from './http.js';
import { SyncError, type SyncIdentity, type SyncIdentityProvider } from './types.js';

const GOOGLE_KEYS = 'https://www.googleapis.com/oauth2/v3/certs';
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
// One key set signs for every tenant; each key says which issuers it may sign for.
const MICROSOFT_KEYS = 'https://login.microsoftonline.com/common/discovery/v2.0/keys';
const MICROSOFT_CONSUMERS = '9188040d-6c67-4c5b-b112-36a304b66dad';
const DROPBOX_KEYS = 'https://www.dropbox.com/.well-known/jwks';
const DROPBOX_ISSUER = 'https://www.dropbox.com';
const TIAMAT_ORIGIN = 'https://account.trytiamat.com';
const PROVIDERS: readonly SyncIdentityProvider[] = ['google', 'microsoft', 'dropbox', 'tiamat'];
const SEGMENT = /^[A-Za-z0-9_-]+$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Servers' clocks differ a little from the provider's.
const LEEWAY_S = 60;
const KEYS_FRESH_MS = 60 * 60_000;
const KEYS_OUTAGE_MS = 24 * 60 * 60_000;
// A token naming an unknown key fetches the keys again, since providers rotate them, but a stream of forged key ids
// must not become a stream of requests to the provider. A failed read waits as long before the next.
const KEYS_RETRY_MS = 60_000;

type Claims = Readonly<Record<string, unknown>>;
interface Jwk {
  kid?: string;
  kty?: string;
  n?: string;
  e?: string;
  issuer?: string;
}
interface KeySet {
  keys: Map<string, Jwk> | null;
  readAt: number;
  failed: SyncError | null;
  failedAt: number;
  reading: Promise<void> | null;
}

const refused = (why: string): SyncError => new SyncError('unauthorized', `ID token refused: ${why}`, 401);

function parts(token: string): { header: Claims; claims: Claims; signed: Uint8Array<ArrayBuffer>; signature: Uint8Array<ArrayBuffer> } | null {
  const [h, p, s, ...rest] = token.split('.');
  if (!h || !p || !s || rest.length > 0 || ![h, p, s].every((part) => SEGMENT.test(part))) return null;
  try {
    // atob skips white space and ignores a last character's spare bits, either of which would let one token be
    // spelled many ways and pass a server that remembers the tokens it has seen.
    if (![h, p, s].every((part) => b64url(fromB64url(part)) === part)) return null;
    const header = JSON.parse(fromUtf8(fromB64url(h))) as unknown;
    const claims = JSON.parse(fromUtf8(fromB64url(p))) as unknown;
    if (typeof header !== 'object' || header === null || typeof claims !== 'object' || claims === null) return null;
    return { header: header as Claims, claims: claims as Claims, signed: utf8(`${h}.${p}`), signature: fromB64url(s) };
  } catch {
    return null;
  }
}

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

// Dropbox states the two halves of a name and no whole one.
function nameOf(claims: Claims): string | null {
  const halves = [text(claims.given_name), text(claims.family_name)].filter((half) => half !== null);
  return text(claims.name) ?? (halves.length > 0 ? halves.join(' ') : null);
}

// A Microsoft tenant states whatever address its admin entered; the others check it before saying they have.
function identityOf(provider: SyncIdentityProvider, idToken: string, claims: Claims): SyncIdentity | null {
  const subject = text(claims.sub);
  if (subject === null) return null;
  return { provider, idToken, subject, email: text(claims.email), emailVerified: provider !== 'microsoft' && (claims.email_verified === true || claims.email_verified === 'true'), name: nameOf(claims), claims };
}

/** The identity an ID token states, with no check of its signature: for a device reading the token its own sign-in returned. */
export function readIdToken(provider: SyncIdentityProvider, idToken: string): SyncIdentity | null {
  const token = parts(idToken);
  return token && identityOf(provider, idToken, token.claims);
}

/** The `nonce` an ID token carries, or null. */
export const nonceOf = (idToken: string): string | null => text(parts(idToken)?.claims.nonce);
/** True for a readable ID token with no `nonce` claim at all; one whose nonce is not text does not count. */
export const lacksNonce = (idToken: string): boolean => {
  const claims = parts(idToken)?.claims;
  return claims !== undefined && !('nonce' in claims);
};

/**
 * Options for {@link verifyIdToken}.
 * @public
 */
export interface VerifyIdTokenOptions {
  /** Who issued the token. */
  readonly provider: SyncIdentityProvider;
  /** The OAuth client id the token must have been issued to, or several when the app signs in through more than one. */
  readonly clientId: string | readonly string[];
  /**
   * The nonce the sign-in was started with ({@link Sync.signInUrl}). Given, the token must carry it. Only the token
   * from the sign-in itself carries one: a token the provider returned at a later refresh has none. Dropbox does not
   * say that it returns the nonce at all, so a Dropbox token may have to be checked without one.
   */
  readonly nonce?: string;
  /**
   * Tiamat only: the account server's origin, as given to {@link tiamat}. The default is
   * `https://account.trytiamat.com`.
   */
  readonly origin?: string;
  /**
   * Microsoft only: whose accounts to accept. A tenant id accepts that organization alone, `organizations` any work
   * or school account, `consumers` personal accounts, and `common`, the default, all of them.
   */
  readonly tenant?: string;
  /** Replaces the global `fetch` for reading the provider's signing keys, for tests. */
  readonly fetch?: typeof fetch;
  /** The clock, in epoch ms, for tests. */
  readonly now?: () => number;
}

const globalFetch: Fetch = (...a) => fetch(...a);
const cache = new WeakMap<Fetch, Map<string, KeySet>>();

async function readKeys(fetchFn: Fetch, url: string): Promise<Map<string, Jwk>> {
  // A network failure is reported as the bad statuses are, so a caller tells an unreachable provider from its own mistake.
  const res = await fetchFn(url).catch((e: unknown) => {
    throw new SyncError('http', `${url}: ${e instanceof Error ? e.message : String(e)}`);
  });
  if (!res.ok) throw new SyncError('http', `${url}: HTTP ${res.status}`, res.status);
  const body = (await res.json().catch(() => null)) as { keys?: unknown } | null;
  if (!Array.isArray(body?.keys)) throw new SyncError('http', `${url}: answered without signing keys`);
  const keys = new Map<string, Jwk>();
  for (const key of body.keys as unknown[]) {
    if (typeof key === 'object' && key !== null && typeof (key as Jwk).kid === 'string') keys.set((key as Jwk).kid as string, key as Jwk);
  }
  return keys;
}

async function keyFor(fetchFn: Fetch, url: string, kid: string, now: number): Promise<Jwk | null> {
  let sets = cache.get(fetchFn);
  if (!sets) {
    sets = new Map();
    cache.set(fetchFn, sets);
  }
  let set = sets.get(url);
  if (!set) {
    set = { keys: null, readAt: 0, failed: null, failedAt: 0, reading: null };
    sets.set(url, set);
  }
  const state = set;
  const known = state.keys?.get(kid);
  const age = now - state.readAt;
  if (state.keys && age >= 0 && (known ? age < KEYS_FRESH_MS : age < KEYS_RETRY_MS)) return known ?? null;
  const sinceFailure = now - state.failedAt;
  // The provider is not answering: a key read within the last day still checks its tokens. Longer than that and a
  // key the provider has withdrawn would be trusted for as long as an outage, or a blocked route, lasts.
  const usable = known && age >= 0 && age < KEYS_OUTAGE_MS ? known : null;
  if (state.failed && sinceFailure >= 0 && sinceFailure < KEYS_RETRY_MS) {
    if (usable) return usable;
    throw state.failed;
  }
  // Checks waiting on the same keys share one read.
  state.reading ??= readKeys(fetchFn, url)
    .then(
      (keys) => {
        state.keys = keys;
        state.readAt = now;
        state.failed = null;
      },
      (error: unknown) => {
        state.failed = error instanceof SyncError ? error : new SyncError('http', `${url}: ${String(error)}`);
        state.failedAt = now;
      },
    )
    .finally(() => {
      state.reading = null;
    });
  await state.reading;
  if (!state.failed) return state.keys?.get(kid) ?? null;
  if (usable) return usable;
  throw state.failed;
}

function checkMicrosoftIssuer(claims: Claims, key: Jwk, tenant: string): void {
  const tid = text(claims.tid)?.toLowerCase() ?? '';
  if (!GUID.test(tid)) throw refused('it names no tenant');
  const issuer = `https://login.microsoftonline.com/${tid}/v2.0`;
  if (claims.iss !== issuer) throw refused('wrong issuer');
  // Without this a key Microsoft issues for one tenant could sign a token claiming another. A key that states no
  // issuer cannot be tied to any tenant.
  if (typeof key.issuer !== 'string' || key.issuer.replace('{tenantid}', tid) !== issuer) throw refused('its key does not sign for this issuer');
  const personal = tid === MICROSOFT_CONSUMERS;
  const allowed = tenant === 'common' || (tenant === 'consumers' ? personal : tenant === 'organizations' ? !personal : tenant === tid);
  if (!allowed) throw refused('the account is not in an accepted tenant');
}

/** Where a provider publishes its signing keys, and the issuers its tokens may name; null for Microsoft, whose issuer is per tenant. */
function publisherOf(provider: SyncIdentityProvider, origin: string): { keys: string; issuers: readonly string[] | null } {
  if (provider === 'google') return { keys: GOOGLE_KEYS, issuers: GOOGLE_ISSUERS };
  if (provider === 'microsoft') return { keys: MICROSOFT_KEYS, issuers: null };
  if (provider === 'dropbox') return { keys: DROPBOX_KEYS, issuers: [DROPBOX_ISSUER] };
  return { keys: `${origin}/.well-known/jwks.json`, issuers: [origin] };
}

// The issuer is compared as text, so the origin must be spelled as the server spells its own: no path, no slash.
function checkedOrigin(origin: unknown): string {
  let spelled: string | null = null;
  try {
    spelled = typeof origin === 'string' ? new URL(origin).origin : null;
  } catch {
    spelled = null;
  }
  if (spelled === null || spelled !== origin || !/^https?:/.test(spelled)) throw new TypeError('verifyIdToken needs the account server origin, such as https://account.trytiamat.com');
  return spelled;
}

/**
 * Checks an ID token on a server: that the provider signed it, for this app, and that it has not run out.
 * It reads the provider's public signing keys over the network and keeps them for an hour. Resolves who the token
 * names, in the shape {@link Sync.identity} resolves on the device. Rejects with an `unauthorized` {@link SyncError}
 * when the token is refused for any reason, and with `http` when the provider's keys cannot be read; after such a
 * failure it waits a minute before reading them again, and meanwhile still checks tokens signed by keys it read
 * within the last day.
 *
 * `subject` is the id to key a user by. For Google, Dropbox and Tiamat it is the same for a person in every app. For
 * Microsoft it differs from app to app; `claims.oid` with `claims.tid` is the same across apps. A Microsoft `email`
 * is whatever the tenant put there and is never reported as verified, so do not find a user by it.
 * @public
 */
export async function verifyIdToken(token: string, options: VerifyIdTokenOptions): Promise<SyncIdentity> {
  const { provider, nonce, fetch: fetchFn = globalFetch, now = Date.now } = options;
  const tenant = (options.tenant ?? 'common').toLowerCase();
  if (!PROVIDERS.includes(provider)) throw new TypeError(`verifyIdToken checks google, microsoft, dropbox and tiamat tokens, not ${String(provider)}`);
  if (options.origin !== undefined && provider !== 'tiamat') throw new TypeError('verifyIdToken takes an origin for tiamat only');
  const publisher = publisherOf(provider, provider === 'tiamat' ? checkedOrigin(options.origin ?? TIAMAT_ORIGIN) : '');
  if (provider === 'microsoft' && !['common', 'organizations', 'consumers'].includes(tenant) && !GUID.test(tenant)) {
    throw new TypeError('verifyIdToken needs a tenant id, organizations, consumers or common');
  }
  const clientIds: readonly string[] = typeof options.clientId === 'string' ? [options.clientId] : Array.isArray(options.clientId) ? options.clientId : [];
  if (clientIds.length === 0 || clientIds.some((id) => typeof id !== 'string' || id === '')) throw new TypeError('verifyIdToken needs a client id');
  if (nonce !== undefined && (typeof nonce !== 'string' || nonce === '')) throw new TypeError('verifyIdToken needs a nonce that is not empty, or none');
  const parsed = parts(token);
  if (!parsed) throw refused('it is not a signed token');
  const { header, claims } = parsed;
  // The one algorithm every provider here signs with; taking the token's word for another is how a forged token gets in.
  if (header.alg !== 'RS256') throw refused('unexpected signing algorithm');
  const kid = text(header.kid);
  if (kid === null) throw refused('it names no signing key');
  const key = await keyFor(fetchFn, publisher.keys, kid, now());
  if (key?.kty !== 'RSA' || !key.n || !key.e) throw refused('unknown signing key');
  let valid = false;
  try {
    const rsa = await crypto.subtle.importKey('jwk', { kty: 'RSA', n: key.n, e: key.e }, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', rsa, parsed.signature, parsed.signed);
  } catch {
    valid = false;
  }
  if (!valid) throw refused('bad signature');

  if (publisher.issuers === null) checkMicrosoftIssuer(claims, key, tenant);
  else if (typeof claims.iss !== 'string' || !publisher.issuers.includes(claims.iss)) throw refused('wrong issuer');
  const audiences = typeof claims.aud === 'string' ? [claims.aud] : Array.isArray(claims.aud) ? (claims.aud as unknown[]) : [];
  const audience = audiences.find((a): a is string => typeof a === 'string' && clientIds.includes(a));
  if (audience === undefined) throw refused('it was issued to another app');
  // A token for several audiences says in `azp` which one asked for it, and must.
  if ((claims.azp !== undefined || audiences.length > 1) && !(typeof claims.azp === 'string' && clientIds.includes(claims.azp))) throw refused('it was issued to another app');
  const seconds = now() / 1000;
  if (typeof claims.exp !== 'number' || seconds > claims.exp + LEEWAY_S) throw refused('it has expired');
  if (typeof claims.nbf === 'number' && seconds < claims.nbf - LEEWAY_S) throw refused('it is not valid yet');
  if (typeof claims.iat === 'number' && seconds < claims.iat - LEEWAY_S) throw refused('it is not valid yet');
  if (nonce !== undefined && claims.nonce !== nonce) throw refused('wrong nonce');
  const identity = identityOf(provider, token, claims);
  if (!identity) throw refused('it names no one');
  return identity;
}
