/** A fake Tiamat account server, as SPEC.md "Tiamat Drive" describes it, behind a `fetch`. */
export interface FakeObject {
  rev: string;
  modifiedAt: number;
  bytes: Uint8Array;
}

export function tiamatServer({ origin = 'https://account.trytiamat.com', limit = Number.POSITIVE_INFINITY, pageSize = 1000 } = {}) {
  const objects = new Map<string, FakeObject>();
  const calls: { method: string; url: string; headers: Headers }[] = [];
  // The recovery copy, as the account server keeps it: a locked box it stores as given.
  const clock = { t: 0 };
  let copy: { kind: string; box: string; storedAt: number } | null = null;
  const copyStatus = () => (copy ? { stored: true, kind: copy.kind, storedAt: copy.storedAt } : { stored: false, kind: null, storedAt: null });
  let next = 1;
  // One-use codes from /v1/linked/code, which any signed-in account may ask for.
  const joinCodes = new Set<string>();
  // The account's change counter and its open watch sockets, as the server's StoreWatch keeps them.
  let version = 0;
  const sockets = new Set<FakeWatchSocket>();
  const bump = () => {
    version++;
    for (const ws of sockets) ws.hear(version);
  };
  const used = () => [...objects.values()].reduce((n, o) => n + o.bytes.length, 0);
  const put = (name: string, bytes: Uint8Array, modifiedAt: number): string => {
    const rev = `v${next++}`;
    objects.set(name, { rev, modifiedAt, bytes });
    return rev;
  };
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    calls.push({ method, url: String(url), headers });
    if (url.origin !== origin) return new Response('wrong origin', { status: 404 });
    if (url.pathname === '/oauth/token') return Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 });
    if (url.pathname === '/v1/linked/join' && method === 'POST') {
      const { code, authorizeUrl } = JSON.parse(String(init.body)) as { code: string; authorizeUrl: string };
      const signIn = new URL(authorizeUrl);
      if (!joinCodes.delete(String(code).toUpperCase().replace(/[\s-]/g, ''))) return Response.json({ error: 'wrong_code' }, { status: 400 });
      if (signIn.origin !== origin || signIn.pathname !== '/oauth/authorize') return Response.json({ error: 'invalid_request' }, { status: 400 });
      return Response.json({ redirectTo: `${signIn.searchParams.get('redirect_uri')}?code=c&state=${encodeURIComponent(signIn.searchParams.get('state') ?? '')}` });
    }
    if (headers.get('authorization') !== 'Bearer a') return new Response('', { status: 401 });
    if (url.pathname === '/v1/linked/code' && method === 'POST') {
      const code = `JQ${String(next++).padStart(8, '0')}`;
      joinCodes.add(code);
      return Response.json({ code, expiresAt: new Date(clock.t + 600_000).toISOString() });
    }
    if (url.pathname === '/v1/recovery-copy') {
      if (method === 'GET') return Response.json(copyStatus());
      if (method === 'PUT') {
        const { kind, box } = JSON.parse(String(init.body)) as { kind: string; box: string };
        copy = { kind, box, storedAt: clock.t };
        return Response.json(copyStatus());
      }
      if (method === 'DELETE') {
        copy = null;
        return new Response(null, { status: 204 });
      }
    }
    if (url.pathname === '/v1/recovery-copy/box' && method === 'GET') {
      if (!copy) return Response.json({ error: 'no_copy' }, { status: 404 });
      return Response.json({ ...copyStatus(), box: copy.box });
    }
    if (url.pathname === '/v1/recovery-copy/pin-tokens' && method === 'POST') return Response.json({ tokens: { realm1: 'jwt1', realm2: 'jwt2' }, expiresAt: clock.t + 600_000 });
    if (url.pathname === '/v1/store' && method === 'GET') {
      const all = [...objects].sort(([a], [b]) => (a < b ? -1 : 1));
      const from = Number(url.searchParams.get('cursor') ?? 0);
      const page = all.slice(from, from + pageSize).map(([name, o]) => ({ name, rev: o.rev, size: o.bytes.length, modifiedAt: o.modifiedAt }));
      return Response.json({ objects: page, ...(from + pageSize < all.length ? { cursor: String(from + pageSize) } : {}) });
    }
    if (url.pathname === '/v1/store/batch' && method === 'POST') {
      if (String(init.body).length > 10 * 1024 * 1024) return new Response('batch too large', { status: 413 });
      const { files } = JSON.parse(String(init.body)) as { files: { name: string; modifiedAt: number; body: string }[] };
      const bodies = files.map((f) => Uint8Array.from(Buffer.from(f.body, 'base64')));
      if (used() + bodies.reduce((n, b) => n + b.length, 0) > limit) return Response.json({ error: 'quota' }, { status: 507 });
      const created: string[] = [];
      files.forEach((f, i) => {
        if (objects.has(f.name)) return;
        put(f.name, bodies[i] as Uint8Array, f.modifiedAt);
        created.push(f.name);
      });
      if (created.length > 0) bump();
      return Response.json({ created });
    }
    const match = /^\/v1\/store\/o\/([^/]+)$/.exec(url.pathname);
    if (!match) return new Response('', { status: 404 });
    const name = decodeURIComponent(match[1] as string);
    const there = objects.get(name);
    if (method === 'GET') {
      if (!there) return new Response('', { status: 404 });
      return new Response(there.bytes.slice(), { headers: { etag: `"${there.rev}"`, 'x-modified-at': String(there.modifiedAt) } });
    }
    if (method === 'DELETE') {
      if (!there) return new Response('', { status: 404 });
      objects.delete(name);
      bump();
      return new Response(null, { status: 204 });
    }
    if (method === 'PUT') {
      const ifMatch = headers.get('if-match');
      if (headers.get('if-none-match') === '*' ? there !== undefined : ifMatch !== `"${there?.rev}"`) return new Response('', { status: 412 });
      const bytes = new Uint8Array(init.body as Uint8Array);
      if (bytes.length > 25 * 1024 * 1024) return new Response('object too large', { status: 413 });
      if (used() - (there?.bytes.length ?? 0) + bytes.length > limit) return Response.json({ error: 'quota' }, { status: 507 });
      const rev = put(name, bytes, Number(headers.get('x-modified-at')));
      bump();
      return Response.json({ rev }, { headers: { etag: `"${rev}"` } });
    }
    return new Response('', { status: 405 });
  }) as typeof fetch;
  const watches: { url: string; protocols: string[] }[] = [];
  const webSocket = (url: string, protocols: string[]): WebSocket => {
    watches.push({ url, protocols });
    const ws = new FakeWatchSocket(sockets);
    const allowed = url === `${origin.replace(/^http/, 'ws')}/v1/store/watch` && protocols.includes('tiamat-store-watch') && protocols.includes('bearer.a');
    setTimeout(() => {
      if (!allowed) return ws.drop();
      sockets.add(ws);
      ws.hear(version);
    }, 0);
    return ws as unknown as WebSocket;
  };
  /** Closes every watch socket from the server's side. */
  const dropWatches = () => {
    for (const ws of [...sockets]) ws.drop();
  };
  return { objects, calls, clock, copy: () => copy, fetch: fetchFn, webSocket, watches, open: () => sockets.size, dropWatches };
}

class FakeWatchSocket extends EventTarget {
  constructor(private readonly sockets: Set<FakeWatchSocket>) {
    super();
  }
  hear(v: number) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ v }) }));
  }
  drop() {
    this.sockets.delete(this);
    this.dispatchEvent(new Event('error'));
    this.dispatchEvent(new Event('close'));
  }
  close() {
    this.sockets.delete(this);
  }
}
