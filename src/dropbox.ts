/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Dropbox: the app's own App Folder, through the HTTP API v2. */
import { checkFolder } from './folder.js';
import { bearer, capped, caller, pageLimit, type SyncRequestOptions } from './http.js';
import { SyncError, type SyncProvider, type SyncRemoteEntry } from './types.js';

const API = 'https://api.dropboxapi.com/2/files';
const CONTENT = 'https://content.dropboxapi.com/2/files';
const NOTIFY = 'https://notify.dropboxapi.com/2/files';
// Dropbox takes 30 to 480 s and adds up to 90 s of its own, so the request's limit allows for both.
// The longest the server may ask this device to wait before it watches again.
const MAX_BACKOFF_S = 300;
const LONGPOLL_S = 120;
const LONGPOLL_LIMIT_MS = (LONGPOLL_S + 90 + 30) * 1000;
// The most entries finish_batch_v2 takes in one request.
const BATCH = 1000;

/**
 * Options for {@link dropbox}.
 * @public
 */
export interface DropboxOptions extends SyncRequestOptions {
  /** The App key from the Dropbox App Console, for an app with App Folder access. */
  readonly clientId: string;
  /**
   * The subfolder of the App Folder this app keeps its files in, when several apps share one Dropbox app: lowercase
   * letters, digits and dashes, other than the folder names SPEC.md reserves. Absent uses the App Folder itself, where other apps' folders show up as names with a slash.
   */
  readonly folder?: string;
  /**
   * Also asks who signed in: adds the `openid email profile` scopes, so {@link Sync.identity} resolves the person and
   * the ID token a server can check. Enable those three under OpenID Scopes in the Dropbox App Console first. The
   * sign-in then names its permissions one by one, where without `identity` it asks for all the Dropbox app has.
   */
  readonly identity?: boolean;
  /**
   * With `identity`, also asks for `account_info.read`, which reading the free space needs. Set it when the Dropbox
   * app has that permission. Without `identity` the sign-in asks for it whenever the Dropbox app has it.
   */
  readonly accountInfo?: boolean;
  /** Replaces the global `fetch`, for tests. */
  readonly fetch?: typeof fetch;
}

// Naming any scope makes Dropbox grant only the named ones, so the three the folder needs are named with identity's.
const FILE_SCOPES = 'files.content.read files.content.write files.metadata.read';

/**
 * A {@link SyncProvider} over the app's Dropbox App Folder, which the user sees under Apps in their Dropbox, named
 * when the Dropbox app is registered. The Dropbox app needs the `files.content.read`,
 * `files.content.write` and `files.metadata.read` permissions, and the host's redirect URI listed.
 * @public
 */
export function dropbox({ clientId, folder, identity = false, accountInfo = false, fetch: fetchFn = (...a) => fetch(...a), ...request }: DropboxOptions): SyncProvider {
  const call = caller(fetchFn, request);
  const base = checkFolder(folder) === undefined ? '' : `/${folder}`;
  const path = (name: string) => `${base}/${name}`;
  const json = (token: string) => ({ ...bearer(token), 'Content-Type': 'application/json' });
  // Header args must be ASCII; sync percent-encodes document names into file names, so plain JSON is enough.
  const arg = (token: string, value: unknown) => ({ ...bearer(token), 'Dropbox-API-Arg': JSON.stringify(value) });
  // Dropbox keeps client_modified to the second and refuses fractions.
  const stamp = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
  const isConflict = async (res: Response): Promise<boolean> => res.status === 409 && /conflict/.test(await res.text());

  return {
    folder,
    get account() {
      return folder === undefined ? undefined : dropbox({ clientId, identity, accountInfo, fetch: fetchFn, ...request });
    },
    id: 'dropbox',
    async space(token) {
      // Answers 401 with missing_scope unless the app asked for account_info.read at sign-in.
      const res = await call('https://api.dropboxapi.com/2/users/get_space_usage', { method: 'POST', headers: bearer(token) }, [400, 401, 403]);
      if (!res.ok) return null;
      const u = (await res.json()) as { used: number; allocation: { '.tag': string; allocated?: number; used?: number } };
      const total = u.allocation.allocated;
      if (total === undefined) return null;
      const taken = u.allocation['.tag'] === 'team' ? (u.allocation.used ?? u.used) : u.used;
      return { freeBytes: Math.max(0, total - taken), totalBytes: total };
    },
    oauth: {
      authorizeUrl: 'https://www.dropbox.com/oauth2/authorize',
      tokenUrl: 'https://api.dropboxapi.com/oauth2/token',
      clientId,
      authorizeParams: { token_access_type: 'offline' },
      ...(identity ? { scope: `${FILE_SCOPES}${accountInfo ? ' account_info.read' : ''} openid email profile`, identity: 'dropbox' as const } : {}),
    },
    async list(token) {
      const out: SyncRemoteEntry[] = [];
      let res = await call(`${API}/list_folder`, { method: 'POST', headers: json(token), body: JSON.stringify({ path: base, recursive: true }) }, [409]);
      // The app's subfolder appears with its first upload; before that the folder is empty.
      if (res.status === 409) {
        if (/not_found/.test(await res.text())) return out;
        throw new SyncError('http', 'Dropbox could not list the app folder', 409);
      }
      const counted = pageLimit(request, 'Dropbox');
      for (;;) {
        const page = (await res.json()) as { entries: { '.tag': string; name: string; path_display?: string; rev?: string; client_modified?: string; size?: number }[]; has_more: boolean; cursor: string };
        counted(page.entries.length);
        for (const e of page.entries) {
          if (e['.tag'] !== 'file' || !e.rev) continue;
          // A file in a subfolder is named by its path under the app folder, as SPEC.md's reserved paths are.
          // Dropbox keeps the case of only the last path component; every folder the spec names is lowercase.
          const under = e.path_display?.toLowerCase().startsWith(`${base}/`) ? e.path_display.slice(base.length + 1) : e.name;
          const name = under.replace(/^.*\//, (dirs) => dirs.toLowerCase());
          out.push({ name, rev: e.rev, modifiedAt: Date.parse(e.client_modified ?? '') || 0, ...(e.size === undefined ? {} : { size: e.size }) });
        }
        if (!page.has_more) return out;
        res = await call(`${API}/list_folder/continue`, { method: 'POST', headers: json(token), body: JSON.stringify({ cursor: page.cursor }) });
      }
    },
    async changeCursor(token) {
      const res = await call(`${API}/list_folder/get_latest_cursor`, { method: 'POST', headers: json(token), body: JSON.stringify({ path: base, recursive: true }) }, [409]);
      if (res.status === 409) {
        if (/not_found/.test(await res.text())) return null;
        throw new SyncError('http', 'Dropbox could not watch the app folder', 409);
      }
      return ((await res.json()) as { cursor: string }).cursor;
    },
    async waitForChange(cursor, signal) {
      const limit = AbortSignal.timeout(LONGPOLL_LIMIT_MS);
      // The long-poll endpoint takes no token: the cursor alone names the folder.
      const url = `${NOTIFY}/list_folder/longpoll`;
      const res = capped(
        await fetchFn(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cursor, timeout: LONGPOLL_S }),
          signal: signal ? AbortSignal.any([signal, limit]) : limit,
        }),
        url,
        request,
      );
      if (!res.ok) throw new SyncError('http', `Dropbox long-poll: HTTP ${res.status} ${await res.text().catch(() => '')}`.trim(), res.status);
      const answer = (await res.json()) as { changes?: boolean; backoff?: number };
      // The server names the wait; a huge or non-numeric one would silence this device's watch for good.
      const backoff = typeof answer.backoff === 'number' && Number.isFinite(answer.backoff) ? answer.backoff : 0;
      return { changed: answer.changes === true, backoffMs: Math.min(MAX_BACKOFF_S, Math.max(0, backoff)) * 1000 };
    },
    async read(token, name) {
      const res = await call(`${CONTENT}/download`, { method: 'POST', headers: arg(token, { path: path(name) }) }, [409]);
      if (res.status === 409) return null;
      const meta = JSON.parse(res.headers.get('dropbox-api-result') ?? '{}') as { rev?: string; client_modified?: string };
      if (!meta.rev) throw new SyncError('http', 'Dropbox download carried no revision');
      return { name, rev: meta.rev, modifiedAt: Date.parse(meta.client_modified ?? '') || 0, bytes: new Uint8Array(await res.arrayBuffer()) };
    },
    async write(token, name, bytes, ifRev, modifiedAt) {
      const mode = ifRev === null ? 'add' : { '.tag': 'update', update: ifRev };
      const headers = { ...arg(token, { path: path(name), mode, autorename: false, mute: true, client_modified: stamp(modifiedAt) }), 'Content-Type': 'application/octet-stream' };
      const res = await call(`${CONTENT}/upload`, { method: 'POST', headers, body: bytes }, [409]);
      if (res.status === 409) {
        if (await isConflict(res)) throw new SyncError('conflict', `${name} changed on another device`, 409);
        throw new SyncError('http', `Dropbox upload of ${name} failed`, 409);
      }
      return ((await res.json()) as { rev: string }).rev;
    },
    async writeNew(token, files) {
      // Dropbox takes one lock per commit, so many single uploads at once are refused as too many write operations.
      for (let at = 0; at < files.length; at += BATCH) {
        const part = files.slice(at, at + BATCH);
        const sessions: string[] = [];
        for (const f of part) {
          const headers = { ...arg(token, { close: true }), 'Content-Type': 'application/octet-stream' };
          const res = await call(`${CONTENT}/upload_session/start`, { method: 'POST', headers, body: f.bytes });
          sessions.push(((await res.json()) as { session_id: string }).session_id);
        }
        const entries = part.map((f, i) => ({
          cursor: { session_id: sessions[i], offset: f.bytes.length },
          commit: { path: path(f.name), mode: 'add', autorename: false, mute: true, client_modified: stamp(f.modifiedAt) },
        }));
        const res = await call(`${API}/upload_session/finish_batch_v2`, { method: 'POST', headers: json(token), body: JSON.stringify({ entries }) });
        const done = (await res.json()) as { entries: { '.tag': string; failure?: unknown }[] };
        for (const [i, e] of done.entries.entries()) {
          if (e['.tag'] === 'success') continue;
          const why = JSON.stringify(e.failure ?? e);
          // Taken already: a chunk's name is its content, so the file there holds the same bytes.
          if (/"conflict"/.test(why)) continue;
          throw new SyncError('http', `Dropbox did not save ${part[i]?.name}: ${why}`, /too_many_write_operations/.test(why) ? 429 : undefined);
        }
      }
    },
    async remove(token, name) {
      // 409 here is path/not_found: already gone.
      await call(`${API}/delete_v2`, { method: 'POST', headers: json(token), body: JSON.stringify({ path: path(name) }) }, [409]);
    },
  };
}
