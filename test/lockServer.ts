/**
 * A fake Tiamat account server that can lock, as SPEC.md "Store lock" describes it: the plain fake behind a gate that
 * runs the store's side from `src/lock.ts`. Unlike the plain fake, every sign-in gets an access token of its own,
 * since a proof serves one token.
 */
import { type LockShelf, checkLockJoinPass, checkLockJoining, checkLockProof, checkLockRelease, lockAdmits, lockOffer, lockOn, lockState } from '../src/lock.js';
import { tiamatServer } from './tiamatServer.js';

const OPEN_READ = /^keys\/(account\.json|recovery\.sealed|retired\/[0-9a-f]{32}\.json|handover\/[0-9a-f]{32}\/[a-z0-9_-]{1,64}\.json)$/;
const OPEN_PAIRING = /^pairing\/(invite-)?[0-9a-f]{16}\.(req|grant)$/;
const PROOF_MS = 2 * 3_600_000;

export function lockingServer(clock: { t: number }) {
  const inner = tiamatServer();
  const origin = 'https://account.trytiamat.com';
  const tokens = new Set<string>();
  const files = new Map<string, string>();
  let memory: string | undefined;
  let locked = false;
  const shelf: LockShelf = {
    list: async () => [...files.keys()].map((name) => ({ name })),
    read: async (name) => files.get(name) ?? null,
    put: async (name, text) => void files.set(name, text),
    drop: async (name) => void files.delete(name),
    load: async () => memory,
    save: async (text) => {
      memory = text;
    },
    now: () => clock.t,
  };
  const proofs = new Map<string, { deviceId: string | null; pass: string | null; until: number }>();
  const passes = new Map<string, { until: number; sig: string | null }>();
  /** Requests the gate refused, and what the test asked to fail: offers, the lock's own routes, or the answer to a served request; `asked` runs each time the lock's state is read, and `proofs` is how many proofs to refuse, and `lies` has every proof answered as served once anything has been offered. */
  const refused: string[] = [];
  const failing: { offers: boolean; status: 'missing' | 'network' | 'html' | null; answer: ((method: string, name: string) => boolean) | null; asked: (() => void) | null; proofs: number; lies: boolean } = { offers: false, status: null, answer: null, asked: null, proofs: 0, lies: false };
  const servedAs = async (token: string): Promise<{ member: string | null; joining: boolean }> => {
    const p = proofs.get(token);
    if (!p || clock.t > p.until) return { member: null, joining: false };
    const member = p.deviceId !== null && lockAdmits(await lockState(shelf), p.deviceId, clock.t) ? p.deviceId : null;
    const pass = p.pass === null ? undefined : passes.get(p.pass);
    return { member, joining: pass !== undefined && clock.t < pass.until };
  };
  const serves = async (token: string) => {
    if (!locked) return true;
    const s = await servedAs(token);
    return s.member !== null || s.joining;
  };
  const notMember = () => Response.json({ error: 'not_member' }, { status: 403 });
  const hash = async (text: string) => Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))).toString('hex');

  /** Every call to the lock's own routes, as `METHOD path`. */
  const calls: string[] = [];
  let offered = false;
  const lockCall = async (path: string, method: string, token: string, body: Record<string, unknown>): Promise<Response> => {
    calls.push(`${method} ${path}`);
    if (failing.status === 'missing') return new Response('', { status: 404 });
    if (path === '' && method === 'GET') {
      failing.asked?.();
      if (failing.status === 'network') throw new TypeError('fetch failed');
      if (failing.status === 'html') return new Response('<html>', { status: 200 });
      if (!locked) return Response.json({ locked: false, group: null, member: null, joining: false, files: [] });
      const s = await servedAs(token);
      const list = await Promise.all([...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(async ([name, text]) => ({ name, hash: await hash(text) })));
      return Response.json({ locked: true, group: (await lockState(shelf)).group, member: s.member, joining: s.member === null && s.joining, files: list });
    }
    if (path === '/files' && method === 'GET') return Response.json({ files: [...files].map(([name, text]) => ({ name, text })) });
    if (method !== 'POST') return new Response('', { status: 405 });
    if (path === '/files') {
      offered = true;
      if (failing.offers) return new Response('down', { status: 400 });
      if (!locked) return Response.json({ error: 'not_locked' }, { status: 409 });
      return Response.json({ kept: (await lockOffer(shelf, body.files as never)).kept });
    }
    if (path === '/on') {
      if (locked) return Response.json({ error: 'locked' }, { status: 409 });
      const state = await lockOn(shelf, body.files as never, body.proof, token);
      if (typeof state === 'string') return Response.json({ error: 'not_founder' }, { status: 403 });
      locked = true;
      return Response.json({ locked: true, group: state.group });
    }
    if (!locked) return notMember();
    const state = await lockState(shelf);
    if (path === '/prove') {
      if (failing.lies && offered) return Response.json({ member: 'anyone', role: 'basic' });
      if (failing.proofs > 0) {
        failing.proofs--;
        return notMember();
      }
      if (body.proof !== undefined) {
        const member = await checkLockProof(state, body.proof, token, clock.t);
        if (!member) return notMember();
        proofs.set(token, { deviceId: member.deviceId, pass: null, until: clock.t + PROOF_MS });
        return Response.json({ member: member.deviceId, role: member.role });
      }
      const joining = await checkLockJoining(state, body.joining, token);
      const pass = joining ? passes.get(joining.hash) : undefined;
      if (!joining || !pass || pass.until <= clock.t || (pass.sig !== null && pass.sig !== joining.sig)) return notMember();
      pass.sig = joining.sig;
      proofs.set(token, { deviceId: null, pass: joining.hash, until: clock.t + PROOF_MS });
      return Response.json({ joining: true, until: pass.until });
    }
    if (path === '/join') {
      const pass = await checkLockJoinPass(state, body.pass, clock.t);
      if (!pass) return notMember();
      if (!passes.has(pass.hash)) passes.set(pass.hash, { until: pass.until, sig: null });
      return new Response(null, { status: 204 });
    }
    if (path === '/off') {
      if (!(await checkLockRelease(state, body.release, token, clock.t))) return Response.json({ error: 'not_founder' }, { status: 403 });
      locked = false;
      memory = undefined;
      files.clear();
      proofs.clear();
      passes.clear();
      return new Response(null, { status: 204 });
    }
    return new Response('', { status: 404 });
  };

  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    if (url.origin !== origin) return inner.fetch(input, init);
    if (url.pathname === '/oauth/token') {
      const token = `token-${tokens.size + 1}`;
      tokens.add(token);
      return Response.json({ access_token: token, refresh_token: 'r', expires_in: 3600 });
    }
    const headers = new Headers(init.headers);
    const token = (headers.get('authorization') ?? '').replace(/^Bearer /, '');
    if (!tokens.has(token)) return new Response('', { status: 401 });
    headers.set('authorization', 'Bearer a');
    if (url.pathname === '/v1/store/lock' || url.pathname.startsWith('/v1/store/lock/')) {
      let body: Record<string, unknown> = {};
      try {
        body = init.body === undefined ? {} : (JSON.parse(String(init.body)) as Record<string, unknown>);
      } catch {}
      return lockCall(url.pathname.slice('/v1/store/lock'.length), method, token, body);
    }
    if (!(await serves(token))) {
      const name = url.pathname.startsWith('/v1/store/o/') ? decodeURIComponent(url.pathname.slice('/v1/store/o/'.length)) : null;
      const open =
        (url.pathname.startsWith('/v1/recovery-copy') && method === 'GET') ||
        (name !== null && method === 'GET' && (OPEN_READ.test(name) || OPEN_PAIRING.test(name))) ||
        (name !== null && OPEN_PAIRING.test(name) && (method === 'PUT' || method === 'DELETE'));
      if (!open) {
        refused.push(`${method} ${name ?? url.pathname}`);
        return notMember();
      }
    }
    const res = await inner.fetch(input, { ...init, headers });
    // The request was served and its answer never arrives, as when a connection drops.
    if (failing.answer?.(method, decodeURIComponent(url.pathname))) throw new TypeError('connection reset');
    return res;
  }) as typeof fetch;

  const webSocket = (url: string, protocols: string[]): WebSocket => {
    const token = (protocols.find((p) => p.startsWith('bearer.')) ?? '').slice('bearer.'.length);
    // The plain fake drops a socket it does not allow; a sign-in the lock refuses gets the same.
    const allowed = tokens.has(token) && (!locked || proofs.has(token));
    return inner.webSocket(url, protocols.map((p) => (p.startsWith('bearer.') ? (allowed ? 'bearer.a' : 'bearer.refused') : p)));
  };

  return { inner, fetch: fetchFn, webSocket, files, passes, proofs, refused, failing, calls, isLocked: () => locked, state: () => lockState(shelf) };
}
