/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** OAuth 2 with PKCE: no client secret to keep and no server of our own, so it runs in a page or an Electron renderer. */
import {
  allowInsecureRequests,
  type AuthorizationServer,
  authorizationCodeGrantRequest,
  type Client,
  type ClientAuth,
  ClientSecretPost,
  calculatePKCECodeChallenge,
  customFetch,
  generateRandomCodeVerifier,
  generateRandomNonce,
  generateRandomState,
  None,
  refreshTokenGrantRequest,
  type TokenEndpointRequestOptions,
  validateAuthResponse,
} from 'oauth4webapi';
import { lacksNonce, nonceOf } from './identity.js';
import type { Fetch } from './http.js';
import { SyncError, type SyncKv, type SyncOAuth } from './types.js';

export interface Tokens {
  access: string;
  refresh: string;
  /** Epoch ms. */
  expiresAt: number;
  /** The latest ID token, for a provider signed in with identity. */
  idToken?: string;
}

interface Pending {
  state: string;
  verifier: string;
  nonce?: string;
}

/** How long a request to an account server may take before it is given up as unanswered. */
export const ACCOUNT_TIMEOUT_MS = 60_000;

export async function readJsonKv<T>(kv: SyncKv, key: string): Promise<T | null> {
  const text = await kv.get(key);
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

// The providers publish no metadata keepwell reads, so the server is the two endpoints the app configured. Its issuer
// is never compared with anything: no provider here has one keepwell knows (a Microsoft account's depends on its tenant).
const server = (oauth: SyncOAuth): AuthorizationServer => ({ issuer: oauth.authorizeUrl, authorization_endpoint: oauth.authorizeUrl, token_endpoint: oauth.tokenUrl });
const client = (oauth: SyncOAuth): Client => ({ client_id: oauth.clientId });
const clientAuth = (oauth: SyncOAuth): ClientAuth => (oauth.clientSecret ? ClientSecretPost(oauth.clientSecret) : None());
const requestOptions = (fetchFn: Fetch): TokenEndpointRequestOptions => ({
  [customFetch]: fetchFn,
  // An app may point a provider at a local account server over plain http.
  [allowInsecureRequests]: true,
  // Token requests run in the sync's one queue, so one that never answers would hold every call behind it.
  signal: () => AbortSignal.timeout(ACCOUNT_TIMEOUT_MS),
});

export async function authorizeUrl(oauth: SyncOAuth, redirectUri: string, kv: SyncKv, pendingKey: string, nonce?: string): Promise<string> {
  if (nonce !== undefined && (nonce === '' || !oauth.identity)) throw new TypeError(nonce === '' ? 'a sign-in nonce cannot be empty' : 'a sign-in nonce needs a provider made with identity');
  const pending: Pending = { state: generateRandomState(), verifier: generateRandomCodeVerifier(), ...(oauth.identity ? { nonce: nonce ?? generateRandomNonce() } : {}) };
  await kv.set(pendingKey, JSON.stringify(pending));
  const params = new URLSearchParams({
    client_id: oauth.clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    state: pending.state,
    code_challenge: await calculatePKCECodeChallenge(pending.verifier),
    code_challenge_method: 'S256',
    ...(pending.nonce === undefined ? {} : { nonce: pending.nonce }),
    ...(oauth.scope ? { scope: oauth.scope } : {}),
    ...oauth.authorizeParams,
  });
  return `${oauth.authorizeUrl}?${params}`;
}

// Read here rather than by oauth4webapi, which requires token_type and checks an ID token's issuer: keepwell accepts
// an answer without the one and has no issuer for the other.
async function readTokens(res: Response, oauth: SyncOAuth, previous?: Tokens): Promise<Tokens> {
  // 400 and 401 here mean the grant itself is dead (revoked, expired, reused): only a new sign-in recovers.
  if (res.status === 400 || res.status === 401) throw new SyncError('signed-out', `token request refused: ${await res.text().catch(() => '')}`, res.status);
  if (!res.ok) throw new SyncError('http', `token request failed: HTTP ${res.status}`, res.status);
  const t = (await res.json()) as { access_token: string; refresh_token?: string; expires_in?: number; id_token?: string };
  // A refresh may return no new ID token; the last one still says who signed in, until a server finds it expired.
  const idToken = oauth.identity ? (typeof t.id_token === 'string' && t.id_token !== '' ? t.id_token : previous?.idToken) : undefined;
  // Google omits refresh_token on a refresh; the old one stays valid.
  return { access: t.access_token, refresh: t.refresh_token ?? previous?.refresh ?? '', expiresAt: Date.now() + (t.expires_in ?? 3600) * 1000, ...(idToken === undefined ? {} : { idToken }) };
}

export async function exchangeCode(fetchFn: Fetch, oauth: SyncOAuth, redirectUri: string, callbackUrl: string, kv: SyncKv, pendingKey: string): Promise<Tokens> {
  const pending = await readJsonKv<Pending>(kv, pendingKey);
  await kv.set(pendingKey, '');
  const params = new URL(callbackUrl).searchParams;
  const error = params.get('error');
  if (error) throw new SyncError('sign-in-failed', `provider said ${error}: ${params.get('error_description') ?? ''}`.trim());
  const notStarted = new SyncError('sign-in-failed', 'this sign-in was not started on this device');
  // Exactly one code, which the token request below would otherwise refuse with an error of its own.
  if (!pending || params.getAll('code').length !== 1 || !params.get('code')) throw notStarted;
  // With no issuer to compare it with, an iss parameter would only fail a sign-in the state already ties to this one.
  params.delete('iss');
  let callback: URLSearchParams;
  try {
    callback = validateAuthResponse(server(oauth), client(oauth), params, pending.state);
  } catch {
    throw notStarted;
  }
  const res = await authorizationCodeGrantRequest(server(oauth), client(oauth), clientAuth(oauth), callback, redirectUri, pending.verifier, requestOptions(fetchFn));
  // A refused code ends only this sign-in, not one the device already holds, so it is not `signed-out`.
  const tokens = await readTokens(res, oauth).catch((e: unknown) => {
    throw e instanceof SyncError && e.code === 'signed-out' ? new SyncError('sign-in-failed', e.message, e.status) : e;
  });
  if (!tokens.refresh) throw new SyncError('sign-in-failed', 'the provider returned no refresh token');
  if (tokens.idToken !== undefined) {
    const answered = nonceOf(tokens.idToken);
    // Dropbox does not say that it returns the nonce. Its token with none is kept, since the code it came for was
    // already tied to this sign-in by PKCE; with one, it must be this sign-in's like any other provider's.
    const unanswered = oauth.identity === 'dropbox' && lacksNonce(tokens.idToken);
    // An ID token answering another sign-in's nonce was replayed into this one.
    if (!unanswered && answered !== (pending.nonce ?? '')) throw new SyncError('sign-in-failed', 'the ID token does not answer this sign-in');
  }
  return tokens;
}

export async function refreshTokens(fetchFn: Fetch, oauth: SyncOAuth, tokens: Tokens): Promise<Tokens> {
  // No provider accepts an empty refresh token, and oauth4webapi will not send one.
  if (!tokens.refresh) throw new SyncError('signed-out', 'token request refused: no refresh token');
  return readTokens(await refreshTokenGrantRequest(server(oauth), client(oauth), clientAuth(oauth), tokens.refresh, requestOptions(fetchFn)), oauth, tokens);
}
