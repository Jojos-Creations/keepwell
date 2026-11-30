/**
 * Sign-in as a state machine, checked against a model with random sequences of steps (fast-check model-based
 * testing, https://fast-check.dev/docs/advanced/model-based-testing/): sign-ins started and restarted, callbacks
 * delivered out of order, twice, with a forged state or an error, and a token server that misbehaves. After every
 * step the device reports signed in exactly when the model says a callback answering the latest sign-in it started
 * was exchanged for a complete, matching token.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { SyncError, createSync, createSyncSession, memorySyncProvider } from '../src/index.js';
import type { Sync, SyncKv, SyncProvider, SyncSession, SyncTimers } from '../src/index.js';

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

const seg = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
const idToken = (claims: Record<string, unknown>) => `${seg({ alg: 'RS256', kid: 'k' })}.${seg({ iss: 'https://accounts.google.com', aud: 'app', sub: 'u1', ...claims })}.${Buffer.from('sig').toString('base64url')}`;

/** What the token endpoint does with the next exchange. Only `honest` answers a sign-in the way a device may keep. */
const BEHAVIOURS = ['honest', 'no-refresh', 'wrong-nonce', 'no-nonce', 'refused', 'down'] as const;
type Behaviour = (typeof BEHAVIOURS)[number];

/** The provider's side: each sign-in page visited gives a code, and the token endpoint answers as it is set to. */
class AuthServer {
  behaviour: Behaviour = 'honest';
  private readonly codes = new Map<string, { nonce: string | null; challenge: string; used: boolean }>();
  private next = 0;
  /** Visits the sign-in page and consents: the code it would put in the callback. */
  authorize(url: string): string {
    const params = new URL(url).searchParams;
    const code = `code${this.next++}`;
    this.codes.set(code, { nonce: params.get('nonce'), challenge: params.get('code_challenge') ?? '', used: false });
    return code;
  }
  readonly fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body ?? ''));
    const grant = this.codes.get(body.get('code') ?? '');
    const verifier = body.get('code_verifier') ?? '';
    const challenge = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))).toString('base64url');
    if (this.behaviour === 'down') return new Response('down', { status: 503 });
    if (this.behaviour === 'refused') return Response.json({ error: 'invalid_grant' }, { status: 400 });
    // An honest server refuses a code used twice or sent without its verifier; the others answer whatever comes.
    if (this.behaviour === 'honest' && (!grant || grant.used || grant.challenge !== challenge)) return Response.json({ error: 'invalid_grant' }, { status: 400 });
    if (grant) grant.used = true;
    const nonce = this.behaviour === 'wrong-nonce' ? 'someone-else' : (grant?.nonce ?? null);
    return Response.json({
      access_token: `a-${body.get('code')}`,
      ...(this.behaviour === 'no-refresh' ? {} : { refresh_token: `r-${body.get('code')}` }),
      expires_in: 3600,
      id_token: idToken(this.behaviour === 'no-nonce' || nonce === null ? {} : { nonce }),
    });
  }) as typeof fetch;
}

const googleLike = (id = 'memory'): SyncProvider => ({ ...memorySyncProvider(), id, oauth: { authorizeUrl: 'https://sync.invalid/authorize', tokenUrl: 'https://sync.invalid/token', clientId: 'app', identity: 'google' } });

/** One sign-in page handed out: the state it carries, the nonce, and the code the provider gave for it. */
interface Issued {
  readonly state: string;
  readonly nonce: string;
  readonly code: string;
  readonly provider: string;
}

/** Which callback to deliver: one for a page handed out earlier, or one the device never asked for. */
type Pick = { readonly kind: 'latest' } | { readonly kind: 'issued'; readonly index: number } | { readonly kind: 'forged-state' } | { readonly kind: 'error' } | { readonly kind: 'no-code' };
const pickArb: fc.Arbitrary<Pick> = fc.oneof(
  { weight: 6, arbitrary: fc.constant<Pick>({ kind: 'latest' }) },
  { weight: 3, arbitrary: fc.nat({ max: 7 }).map((index): Pick => ({ kind: 'issued', index })) },
  fc.constant<Pick>({ kind: 'forged-state' }),
  fc.constant<Pick>({ kind: 'error' }),
  fc.constant<Pick>({ kind: 'no-code' }),
);
const behaviourArb = fc.oneof({ weight: 5, arbitrary: fc.constant<Behaviour>('honest') }, fc.constantFrom(...BEHAVIOURS));

function callbackFor(model: SignInModel, pick: Pick): { url: string; issued: number | null } {
  const base = 'https://app.example/cb';
  if (pick.kind === 'error') return { url: `${base}?error=access_denied&state=${model.issued.at(-1)?.state ?? 'x'}`, issued: null };
  if (pick.kind === 'forged-state') return { url: `${base}?code=forged&state=forged`, issued: null };
  const index = model.issued.length === 0 ? -1 : pick.kind === 'issued' ? pick.index % model.issued.length : model.issued.length - 1;
  const issued = model.issued[index];
  if (!issued) return { url: `${base}?code=none`, issued: null };
  if (pick.kind === 'no-code') return { url: `${base}?state=${issued.state}`, issued: null };
  return { url: `${base}?code=${issued.code}&state=${issued.state}`, issued: index };
}

interface SignInModel {
  issued: Issued[];
  /** The page whose callback the device would take now: the latest one started, until a callback or sign-out uses it up. */
  current: number | null;
  /** The provider signed in to, or null. */
  signedIn: string | null;
  /** The nonce of the sign-in whose tokens the device holds. */
  nonce: string | null;
}

/** The code a refused callback rejects with: a broken token endpoint is `http`, anything else a failed sign-in. */
const expectedFailure = (model: SignInModel, issued: number | null, behaviour: Behaviour): string | null => {
  if (issued === null || issued !== model.current) return 'sign-in-failed';
  if (behaviour === 'honest') return null;
  return behaviour === 'down' ? 'http' : 'sign-in-failed';
};

const codeOf = (e: unknown) => (e instanceof SyncError ? e.code : `not a SyncError: ${String(e)}`);

// ---- One Sync: the engine's own sign-in.

interface EngineReal {
  sync: Sync;
  readonly kv: SyncKv;
  readonly server: AuthServer;
  readonly provider: SyncProvider;
}

const engineOf = (r: Omit<EngineReal, 'sync'>): Sync => createSync({ provider: r.provider, kv: r.kv, redirectUri: 'https://app.example/cb', fetch: r.server.fetch });

type EngineCommand = fc.AsyncCommand<SignInModel, EngineReal, false>;

class StartSignIn implements EngineCommand {
  constructor(readonly nonce: string | null) {}
  check = () => true;
  async run(m: SignInModel, r: EngineReal) {
    const url = await r.sync.signInUrl(this.nonce === null ? undefined : { nonce: this.nonce });
    const params = new URL(url).searchParams;
    const state = params.get('state') ?? '';
    assert.ok(!m.issued.some((i) => i.state === state), 'every sign-in page carries a state of its own');
    if (this.nonce !== null) assert.equal(params.get('nonce'), this.nonce);
    m.issued.push({ state, nonce: params.get('nonce') ?? '', code: r.server.authorize(url), provider: 'memory' });
    m.current = m.issued.length - 1;
    await checkEngine(m, r);
  }
  toString = () => `start(${this.nonce ?? ''})`;
}

class Callback implements EngineCommand {
  constructor(
    readonly pick: Pick,
    readonly behaviour: Behaviour,
  ) {}
  check = () => true;
  async run(m: SignInModel, r: EngineReal) {
    const { url, issued } = callbackFor(m, this.pick);
    r.server.behaviour = this.behaviour;
    const expected = expectedFailure(m, issued, this.behaviour);
    const got = await r.sync.finishSignIn(url).then(
      () => null,
      (e: unknown) => codeOf(e),
    );
    assert.equal(got, expected, `callback ${url} with a ${this.behaviour} token endpoint`);
    // Whatever came back, the sign-in it answered is used up: a second delivery of it is refused.
    m.current = null;
    if (expected === null && issued !== null) {
      m.signedIn = 'memory';
      m.nonce = m.issued[issued]?.nonce ?? null;
    }
    await checkEngine(m, r);
  }
  toString = () => `callback(${JSON.stringify(this.pick)}, ${this.behaviour})`;
}

class SignOut implements EngineCommand {
  check = () => true;
  async run(m: SignInModel, r: EngineReal) {
    await r.sync.signOut();
    m.signedIn = null;
    m.nonce = null;
    m.current = null;
    await checkEngine(m, r);
  }
  toString = () => 'signOut';
}

/** The app restarts: a new Sync over the same storage, which keeps the sign-in it started. */
class Restart implements EngineCommand {
  check = () => true;
  async run(m: SignInModel, r: EngineReal) {
    r.sync = engineOf(r);
    await checkEngine(m, r);
  }
  toString = () => 'restart';
}

async function checkEngine(m: SignInModel, r: EngineReal) {
  assert.equal(await r.sync.status(), m.signedIn === null ? 'signed-out' : 'ready');
  const tokens = await r.kv.get('sync:memory:tokens');
  if (m.signedIn === null) return assert.ok(!tokens, 'no tokens are kept while signed out');
  const held = JSON.parse(tokens ?? '{}') as { refresh?: string; idToken?: string };
  assert.ok(held.refresh, 'a kept sign-in has its refresh token');
  const claims = JSON.parse(Buffer.from(held.idToken?.split('.')[1] ?? '', 'base64url').toString()) as { nonce?: string };
  assert.equal(claims.nonce, m.nonce, 'the ID token kept answers the sign-in that was finished');
}

const engineCommands = [
  fc.option(fc.string({ minLength: 1, maxLength: 8 }), { nil: null }).map((nonce) => new StartSignIn(nonce)),
  fc.tuple(pickArb, behaviourArb).map(([pick, behaviour]) => new Callback(pick, behaviour)),
  fc.constant(new SignOut()),
  fc.constant(new Restart()),
];

test('sign-in on one Sync: only the latest page started, answered once with a complete matching token, signs in', async () => {
  await fc.assert(
    fc.asyncProperty(fc.commands(engineCommands, { maxCommands: 30, size: 'large' }), async (cmds) => {
      const server = new AuthServer();
      const base = { kv: memoryKv(), server, provider: googleLike() };
      const real: EngineReal = { ...base, sync: engineOf(base) };
      await fc.asyncModelRun(() => ({ model: { issued: [], current: null, signedIn: null, nonce: null }, real }), cmds);
    }),
    { numRuns: 150, seed: 20261126 },
  );
});

// ---- A session over two kinds of storage: the sign-in an app drives.

const quietTimers: SyncTimers = { setTimeout: () => 0, clearTimeout: () => undefined, setInterval: () => 0, clearInterval: () => undefined };

interface SessionReal {
  session: SyncSession;
  readonly kv: SyncKv;
  readonly server: AuthServer;
  readonly providers: Record<string, SyncProvider>;
}

const sessionOf = (r: Omit<SessionReal, 'session'>): SyncSession =>
  createSyncSession({
    kv: r.kv,
    providers: { memory: () => r.providers.memory ?? null, other: () => r.providers.other ?? null },
    sync: { redirectUri: 'https://app.example/cb', fetch: r.server.fetch },
    host: { localDocs: async () => [], apply: async () => undefined },
    timers: quietTimers,
    startupWaitMs: 0,
  });

type SessionCommand = fc.AsyncCommand<SignInModel, SessionReal, false>;

class SessionStart implements SessionCommand {
  constructor(readonly provider: 'memory' | 'other') {}
  check = () => true;
  async run(m: SignInModel, r: SessionReal) {
    const url = await r.session.signInUrl(this.provider);
    const params = new URL(url).searchParams;
    m.issued.push({ state: params.get('state') ?? '', nonce: params.get('nonce') ?? '', code: r.server.authorize(url), provider: this.provider });
    m.current = m.issued.length - 1;
    checkSession(m, r);
  }
  toString = () => `start(${this.provider})`;
}

class SessionCallback implements SessionCommand {
  constructor(
    readonly pick: Pick,
    readonly behaviour: Behaviour,
  ) {}
  check = () => true;
  async run(m: SignInModel, r: SessionReal) {
    const { url, issued } = callbackFor(m, this.pick);
    r.server.behaviour = this.behaviour;
    const expected = expectedFailure(m, issued, this.behaviour);
    const got = await r.session.finishSignIn(url).then(
      () => null,
      (e: unknown) => codeOf(e),
    );
    assert.equal(got, expected, `callback ${url} with a ${this.behaviour} token endpoint`);
    m.current = null;
    if (expected === null && issued !== null) m.signedIn = m.issued[issued]?.provider ?? null;
    checkSession(m, r);
  }
  toString = () => `callback(${JSON.stringify(this.pick)}, ${this.behaviour})`;
}

class SessionSignOut implements SessionCommand {
  check = () => true;
  async run(m: SignInModel, r: SessionReal) {
    await r.session.signOut();
    m.signedIn = null;
    // Signing out drops a sign-in started and not finished, whichever storage it was for.
    m.current = null;
    checkSession(m, r);
  }
  toString = () => 'signOut';
}

class SessionRestart implements SessionCommand {
  check = () => true;
  async run(m: SignInModel, r: SessionReal) {
    r.session.stop();
    r.session = sessionOf(r);
    await r.session.start();
    checkSession(m, r);
  }
  toString = () => 'restart';
}

function checkSession(m: SignInModel, r: SessionReal) {
  const state = r.session.get();
  assert.equal(state.status, m.signedIn === null ? 'signed-out' : 'ready', 'a failed sign-in leaves the session as it was');
  assert.equal(state.provider, m.signedIn);
  assert.equal(r.session.sync() !== null, m.signedIn !== null);
}

const sessionCommands = [
  fc.constantFrom<'memory' | 'other'>('memory', 'other').map((p) => new SessionStart(p)),
  fc.tuple(pickArb, behaviourArb).map(([pick, behaviour]) => new SessionCallback(pick, behaviour)),
  fc.constant(new SessionSignOut()),
  fc.constant(new SessionRestart()),
];

test('sign-in on a session: a failed or foreign callback never changes who is signed in, and sign-out cancels a started one', async () => {
  await fc.assert(
    fc.asyncProperty(fc.commands(sessionCommands, { maxCommands: 25, size: 'large' }), async (cmds) => {
      const server = new AuthServer();
      const base = { kv: memoryKv(), server, providers: { memory: googleLike('memory'), other: googleLike('other') } };
      const real: SessionReal = { ...base, session: sessionOf(base) };
      try {
        await fc.asyncModelRun(() => ({ model: { issued: [], current: null, signedIn: null, nonce: null }, real }), cmds);
      } finally {
        real.session.stop();
      }
    }),
    { numRuns: 100, seed: 20261126 },
  );
});
