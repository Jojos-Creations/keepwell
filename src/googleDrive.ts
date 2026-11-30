/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Google Drive: the hidden appDataFolder, through the Drive API v3. */
import { hex, randomBytes } from './bytes.js';
import { checkFolder } from './folder.js';
import { bearer, caller, pageLimit, type SyncRequestOptions } from './http.js';
import { SyncError, type SyncProvider, type SyncRemoteEntry } from './types.js';

const FILES = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';

/**
 * Options for {@link googleDrive}.
 * @public
 */
export interface GoogleDriveOptions extends SyncRequestOptions {
  /** The OAuth client id from Google Cloud Console. */
  readonly clientId: string;
  /** The client secret Google issues even to public clients and requires at its token endpoint; it is not confidential. */
  readonly clientSecret?: string;
  /**
   * The app's own part of the appDataFolder, when several apps share one OAuth client: lowercase letters, digits and
   * dashes, other than the folder names SPEC.md reserves. Its files are named `<folder>/<name>`, since appDataFolder is flat. Absent lists every file in the space, other apps' included, as names with a slash.
   */
  readonly folder?: string;
  /**
   * Also asks who signed in: adds the `openid email profile` scopes, so {@link Sync.identity} resolves the person and
   * an ID token a server can check. The consent page then also asks for the name and email address. Default off.
   */
  readonly identity?: boolean;
  /** Replaces the global `fetch`, for tests. */
  readonly fetch?: typeof fetch;
}

/**
 * A {@link SyncProvider} over the app's Google Drive appDataFolder, with the `drive.appdata` scope: a space only this
 * app reads, hidden from the user in Drive, so it cannot be deleted by accident. Drive has no
 * conditional upload, so `write` checks the revision just before writing: two devices replacing one file in the same
 * instant can both succeed, and the later one wins. A create is safe: when two devices create one name at once, every
 * call uses the file created first, and the other device's `write` deletes its own file and rejects with `conflict`.
 * No call deletes a file another device created, except `remove`, which deletes every file of the name.
 * @public
 */
export function googleDrive({ clientId, clientSecret, folder, identity = false, fetch: fetchFn = (...a) => fetch(...a), ...request }: GoogleDriveOptions): SyncProvider {
  const call = caller(fetchFn, request);
  const prefix = checkFolder(folder) === undefined ? '' : `${folder}/`;
  // With no app folder every name is this app's; the engine keeps documents (names without a slash) apart.
  const ownName = (stored: string): string | null => (stored.startsWith(prefix) ? stored.slice(prefix.length) : null);
  type DriveFile = { id: string; name: string; version: string; modifiedTime?: string; createdTime?: string; size?: string };
  const FIELDS = 'id,name,version,modifiedTime,createdTime,size';
  const time = (f: DriveFile): number => Date.parse(f.modifiedTime ?? '') || 0;
  // The file created first is the name's file on every device, as a create-only write would make it; edit times are
  // set by each device's clock, so they cannot pick it.
  const firstCreated = (a: DriveFile, b: DriveFile): number =>
    (Date.parse(a.createdTime ?? '') || 0) - (Date.parse(b.createdTime ?? '') || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const findAll = async (token: string, own: string): Promise<DriveFile[]> => {
    const name = prefix + own;
    const q = encodeURIComponent(`name = '${name.replace(/'/g, "\\'")}' and trashed = false`);
    const res = await call(`${FILES}?spaces=appDataFolder&q=${q}&fields=files(${FIELDS})`, { headers: bearer(token) });
    return ((await res.json()) as { files: DriveFile[] }).files.sort(firstCreated);
  };
  const find = async (token: string, own: string): Promise<DriveFile | null> => (await findAll(token, own))[0] ?? null;
  const multipart = (meta: object, bytes: Uint8Array<ArrayBuffer>) => {
    // Random, so no file's own bytes can end its part early.
    const boundary = `keepwell-${hex(randomBytes(16))}`;
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
      bytes,
      `\r\n--${boundary}--`,
    ]);
    return { body, type: `multipart/related; boundary=${boundary}` };
  };

  return {
    folder,
    get account() {
      return folder === undefined ? undefined : googleDrive({ clientId, clientSecret, identity, fetch: fetchFn, ...request });
    },
    id: 'google-drive',
    async space(token) {
      const res = await call('https://www.googleapis.com/drive/v3/about?fields=storageQuota', { headers: bearer(token) }, [401, 403]);
      if (!res.ok) return null;
      const q = ((await res.json()) as { storageQuota?: { limit?: string; usage?: string } }).storageQuota;
      // An account with no limit reports none.
      if (q?.limit === undefined) return null;
      const total = Number(q.limit);
      return { freeBytes: Math.max(0, total - Number(q.usage ?? 0)), totalBytes: total };
    },
    oauth: {
      authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      clientId,
      clientSecret,
      scope: `https://www.googleapis.com/auth/drive.appdata${identity ? ' openid email profile' : ''}`,
      // Without prompt=consent Google returns a refresh token only on the very first sign-in.
      authorizeParams: { access_type: 'offline', prompt: 'consent' },
      ...(identity ? { identity: 'google' as const } : {}),
    },
    async list(token) {
      const first = new Map<string, DriveFile>();
      let pageToken = '';
      const counted = pageLimit(request, 'Google Drive');
      do {
        const url = `${FILES}?spaces=appDataFolder&pageSize=1000&fields=nextPageToken,files(${FIELDS})&q=trashed%20%3D%20false${pageToken && `&pageToken=${encodeURIComponent(pageToken)}`}`;
        const page = (await (await call(url, { headers: bearer(token) })).json()) as { files: DriveFile[]; nextPageToken?: string };
        counted(page.files.length);
        for (const f of page.files) {
          const name = ownName(f.name);
          if (name === null) continue;
          const seen = first.get(name);
          if (!seen || firstCreated(f, seen) < 0) first.set(name, f);
        }
        pageToken = page.nextPageToken ?? '';
      } while (pageToken);
      return [...first].map(([name, f]): SyncRemoteEntry => ({ name, rev: f.version, modifiedAt: time(f), ...(f.size === undefined ? {} : { size: Number(f.size) }) }));
    },
    async read(token, name) {
      const f = await find(token, name);
      if (!f) return null;
      const res = await call(`${FILES}/${f.id}?alt=media`, { headers: bearer(token) });
      return { name, rev: f.version, modifiedAt: time(f), bytes: new Uint8Array(await res.arrayBuffer()) };
    },
    async write(token, name, bytes, ifRev, modifiedAt) {
      const f = await find(token, name);
      if ((f?.version ?? null) !== ifRev) throw new SyncError('conflict', `${name} changed on another device`);
      const modifiedTime = new Date(modifiedAt).toISOString();
      const { body, type } = multipart(f ? { modifiedTime } : { name: prefix + name, parents: ['appDataFolder'], modifiedTime }, bytes);
      const url = f ? `${UPLOAD}/${f.id}?uploadType=multipart&fields=version` : `${UPLOAD}?uploadType=multipart&fields=id,version`;
      const res = await call(url, { method: f ? 'PATCH' : 'POST', headers: { ...bearer(token), 'Content-Type': type }, body });
      const made = (await res.json()) as { id?: string; version: string };
      if (f || !made.id) return made.version;
      // Another device may have created the name at the same moment; the file created first keeps it.
      const winner = await find(token, name);
      if (winner && winner.id !== made.id) {
        await call(`${FILES}/${made.id}`, { method: 'DELETE', headers: bearer(token) }, [404]);
        throw new SyncError('conflict', `${name} was created on another device at the same moment`);
      }
      return made.version;
    },
    async remove(token, name) {
      for (const f of await findAll(token, name)) await call(`${FILES}/${f.id}`, { method: 'DELETE', headers: bearer(token) }, [404]);
    },
  };
}
