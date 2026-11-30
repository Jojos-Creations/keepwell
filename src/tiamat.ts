/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Tiamat Drive: the account's files on the Tiamat account server, sealed on the device before they leave it. */
import { b64 } from './bytes.js';
import { checkFolder } from './folder.js';
import { bearer, type Call, caller, pageLimit, type SyncRequestOptions } from './http.js';
import { recoveryCopyAt } from './recoveryCopy.js';
import { SyncError, type SyncProvider, type SyncRemoteEntry, type SyncStoreLock, type SyncStoreLockStatus } from './types.js';

const ORIGIN = 'https://account.trytiamat.com';
// The server's limits on one batch call.
const BATCH_FILES = 100;
const BATCH_BYTES = 10 * 1024 * 1024;
// `{"files":[` and `]}` around the entries.
const BATCH_OVERHEAD = 12;
const WATCH_PROTOCOL = 'tiamat-store-watch';
// The socket can stay open far longer; ending each wait lets the caller notice a signed-out or replaced token.
const WATCH_MS = 5 * 60_000;
// Cursors this provider still holds the token for; the engine only ever uses the latest one.
const WATCH_TOKENS = 4;

/**
 * Options for {@link tiamat}.
 * @public
 */
export interface TiamatOptions extends SyncRequestOptions {
  /** This app's public client id on the Tiamat account server. */
  readonly clientId: string;
  /** The app's own folder in the account, with the same rules as a drive provider's `folder`. */
  readonly folder?: string;
  /** The account server's origin, default `https://account.trytiamat.com`. */
  readonly origin?: string;
  /**
   * Also asks who signed in: adds the `openid email` scopes, so {@link Sync.identity} resolves the Tiamat account's
   * id and email, and the ID token a server can check. The account server must be set up to state identity; one
   * that is not refuses the sign-in.
   */
  readonly identity?: boolean;
  /** Replaces the global `fetch`, for tests. */
  readonly fetch?: typeof fetch;
  /** Opens a WebSocket in place of the global `WebSocket`, for tests and runtimes without one. */
  readonly webSocket?: (url: string, protocols: string[]) => WebSocket;
}

/**
 * A locked store's refusal of a sign-in it does not serve gets its own code, so token access can prove and try again;
 * a locked account's refusal of a share change from a device that is not an admin or the founder is `unauthorized`.
 */
export const lockAware =
  (plain: Call): Call =>
  async (url, init, handled = []) => {
    const res = await plain(url, init, [...handled, 403]);
    if (res.status !== 403 || handled.includes(403)) return res;
    const text = await res.text().catch(() => '');
    if (/"not_member"/.test(text)) throw new SyncError('not-member', 'Tiamat Drive is locked to the account\'s member devices, and this sign-in has not proved it is one', 403);
    if (/"not_admin"/.test(text)) throw new SyncError('unauthorized', 'only an admin or the founder shares from a locked account', 403);
    throw new SyncError('http', `${url}: HTTP 403 ${text}`.trim(), 403);
  };

/**
 * A {@link SyncProvider} over Tiamat Drive, signed in with the user's Tiamat account. The server stores the
 * account's files but cannot read them: `createSync` seals every name and body with the account key, which never
 * leaves the user's devices. The store still sees how many files there are, their sizes, when they change, how often
 * each one does, and which app (`clientId`) wrote each. A
 * sync on it needs a `keyStore`, and syncs once this device has set up, recovered or paired the account key. SPEC.md
 * "Tiamat Drive" is the server's API.
 * @public
 */
export function tiamat({ clientId, folder, origin = ORIGIN, identity = false, fetch: fetchFn = (...a) => fetch(...a), webSocket = (url, protocols) => new WebSocket(url, protocols), ...request }: TiamatOptions): SyncProvider {
  checkFolder(folder);
  const call = lockAware(caller(fetchFn, request));
  const store = `${origin}/v1/store`;
  const object = (name: string) => `${store}/o/${encodeURIComponent(name)}`;
  const quota = async (res: Response) => {
    if (res.status === 507) throw new SyncError('quota', `Tiamat Drive is full for this account: ${await res.text().catch(() => '')}`.trim(), 507);
  };
  const revOf = (res: Response): string => {
    const tag = res.headers.get('etag');
    if (!tag) throw new SyncError('http', 'Tiamat Drive answered without a revision');
    return tag.replace(/^W\//, '').replace(/^"|"$/g, '');
  };

  const put: SyncProvider['write'] = async (token, name, bytes, ifRev, modifiedAt) => {
    const condition: Record<string, string> = ifRev === null ? { 'If-None-Match': '*' } : { 'If-Match': `"${ifRev}"` };
    const headers = { ...bearer(token), ...condition, 'Content-Type': 'application/octet-stream', 'X-Modified-At': String(modifiedAt) };
    const res = await call(object(name), { method: 'PUT', headers, body: bytes }, [412, 507]);
    if (res.status === 412) throw new SyncError('conflict', `${name} changed on another device`, 412);
    await quota(res);
    return ((await res.json()) as { rev: string }).rev;
  };

  // A cursor is the store's change counter plus a serial; the token that opens the socket stays here, out of it.
  const watchTokens = new Map<string, string>();
  let serial = 0;
  const watchUrl = `${origin.replace(/^http/, 'ws')}/v1/store/watch`;

  /**
   * Opens the watch socket and calls `onVersion` with each counter the store sends, the current one first. Resolves
   * with what `onVersion` returns once it returns something; rejects when the store refuses or drops the socket first.
   */
  const watch = <T>(token: string, signal: AbortSignal | undefined, limitMs: number, onVersion: (v: number, first: boolean) => T | undefined, onLimit: () => T, onDrop: () => T) =>
    new Promise<T>((resolve, reject) => {
      signal?.throwIfAborted();
      const ws = webSocket(watchUrl, [WATCH_PROTOCOL, `bearer.${token}`]);
      let heard = false;
      let settled = false;
      const timer = setTimeout(() => finish(() => resolve(onLimit())), limitMs);
      const onAbort = () => finish(() => reject(signal?.reason));
      signal?.addEventListener('abort', onAbort, { once: true });
      function finish(settle: () => void) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        ws.close();
        settle();
      }
      ws.addEventListener('message', (event) => {
        let v: unknown;
        try {
          v = (JSON.parse(String((event as MessageEvent).data)) as { v?: unknown }).v;
        } catch {
          v = undefined;
        }
        if (typeof v !== 'number') return finish(() => reject(new SyncError('http', 'Tiamat Drive sent a watch message without a version')));
        const first = !heard;
        heard = true;
        const answer = onVersion(v, first);
        if (answer !== undefined) finish(() => resolve(answer));
      });
      // A browser reports a refused upgrade (401, 503) only as an error and a close, with no status.
      const lost = () => finish(() => (heard ? resolve(onDrop()) : reject(new SyncError('http', 'Tiamat Drive refused or dropped the watch'))));
      ws.addEventListener('error', lost);
      ws.addEventListener('close', lost);
    });

  return {
    folder,
    sealed: true,
    get account() {
      return folder === undefined ? undefined : tiamat({ clientId, origin, identity, fetch: fetchFn, webSocket, ...request });
    },
    id: 'tiamat',
    oauth: { authorizeUrl: `${origin}/oauth/authorize`, tokenUrl: `${origin}/oauth/token`, clientId, scope: identity ? 'store openid email' : 'store', ...(identity ? { identity: 'tiamat' as const } : {}) },
    // The store is flat and every name in it is sealed, so the folder is only known once the names are opened.
    async list(token) {
      const out: SyncRemoteEntry[] = [];
      let cursor: string | undefined;
      const counted = pageLimit(request, 'Tiamat Drive');
      do {
        const res = await call(cursor === undefined ? store : `${store}?cursor=${encodeURIComponent(cursor)}`, { headers: bearer(token) });
        const page = (await res.json()) as { objects: { name: string; rev: string; modifiedAt: number }[]; cursor?: string };
        counted(page.objects.length);
        for (const o of page.objects) out.push({ name: o.name, rev: o.rev, modifiedAt: o.modifiedAt });
        cursor = page.cursor;
      } while (cursor);
      return out;
    },
    async read(token, name) {
      const res = await call(object(name), { headers: bearer(token) }, [404]);
      if (res.status === 404) return null;
      return { name, rev: revOf(res), modifiedAt: Number(res.headers.get('x-modified-at')) || 0, bytes: new Uint8Array(await res.arrayBuffer()) };
    },
    write: put,
    async writeNew(token, files) {
      // The budget counts the request body as sent, base64 and JSON included, as the server does.
      const batch = async (part: string[]) => quota(await call(`${store}/batch`, { method: 'POST', headers: { ...bearer(token), 'Content-Type': 'application/json' }, body: `{"files":[${part.join(',')}]}` }, [507]));
      let part: string[] = [];
      let size = BATCH_OVERHEAD;
      for (const f of files) {
        const entry = JSON.stringify({ name: f.name, modifiedAt: f.modifiedAt, body: b64(f.bytes) });
        if (BATCH_OVERHEAD + entry.length > BATCH_BYTES) {
          // Too big for any batch: a create-only write, where a taken name is the same content already there.
          try {
            await put(token, f.name, f.bytes, null, f.modifiedAt);
          } catch (e) {
            if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
          }
          continue;
        }
        if (part.length === BATCH_FILES || size + entry.length + 1 > BATCH_BYTES) {
          await batch(part);
          part = [];
          size = BATCH_OVERHEAD;
        }
        part.push(entry);
        size += entry.length + 1;
      }
      if (part.length > 0) await batch(part);
    },
    async remove(token, name) {
      // 404: already gone.
      await call(object(name), { method: 'DELETE', headers: bearer(token) }, [404]);
    },
    recoveryCopy: (token) => recoveryCopyAt(call, origin, token),
    storeLock(token): SyncStoreLock {
      const at = `${store}/lock`;
      const post = (path: string, body: unknown, handled: number[]) => call(`${at}${path}`, { method: 'POST', headers: { ...bearer(token), 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, handled);
      return {
        async status() {
          // A server from before the lock has no such route, and nothing there is locked.
          const res = await call(at, { headers: bearer(token) }, [404]);
          return res.status === 404 ? { locked: false, group: null, member: null, joining: false, files: [] } : ((await res.json()) as SyncStoreLockStatus);
        },
        files: async () => ((await (await call(`${at}/files`, { headers: bearer(token) })).json()) as { files: { name: string; text: string }[] }).files,
        async offer(files) {
          const res = await post('/files', { files }, [409]);
          return res.status === 409 ? null : ((await res.json()) as { kept: string[] }).kept;
        },
        async on(files, proof) {
          const res = await post('/on', { files, proof }, [403, 409]);
          return res.status === 403 ? 'not-founder' : res.status === 409 ? 'already-locked' : 'locked';
        },
        prove: async (body) => (await post('/prove', body, [403])).ok,
        join: async (pass) => (await post('/join', { pass }, [403])).ok,
        off: async (release) => (await post('/off', { release }, [403])).ok,
      };
    },
    async changeCursor(token) {
      const v = await watch(token, undefined, WATCH_MS, (n) => n, () => {
        throw new SyncError('http', 'Tiamat Drive sent no version');
      }, () => {
        throw new SyncError('http', 'Tiamat Drive dropped the watch');
      });
      const cursor = `${v}.${++serial}`;
      watchTokens.set(cursor, token);
      for (const old of watchTokens.keys()) if (watchTokens.size > WATCH_TOKENS) watchTokens.delete(old);
      return cursor;
    },
    async waitForChange(cursor, signal) {
      const token = watchTokens.get(cursor);
      if (token === undefined) throw new SyncError('http', 'this watch cursor came from another Tiamat provider or has been dropped');
      const since = Number(cursor.slice(0, cursor.indexOf('.')));
      // A dropped socket after the store answered may hide a change, so it counts as one, after a pause.
      return watch<{ changed: boolean; backoffMs: number }>(token, signal, WATCH_MS, (v, first) => (first && v === since ? undefined : { changed: true, backoffMs: 0 }), () => ({ changed: false, backoffMs: 0 }), () => ({ changed: true, backoffMs: 1000 }));
    },
  };
}
