/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** OneDrive and SharePoint: the app's own folder or a shared document library, through Microsoft Graph. */
import { b64 } from './bytes.js';
import { SYNC_MAX_ACCOUNT_PATH, checkFolder } from './folder.js';
import { atOrigin, bearer, caller, pageLimit, type SyncRequestOptions } from './http.js';
import { SyncError, type SyncProvider, type SyncRemoteEntry } from './types.js';

const GRAPH = 'https://graph.microsoft.com/v1.0';
// `createdBy` is listed now so a later version can report who wrote a file without a second pass.
const SELECT = '$select=id,name,eTag,size,file,folder,fileSystemInfo,parentReference,createdBy&$top=1000';
// Graph takes at most 20 requests in one $batch.
const BATCH = 20;
// Larger chunks go up one at a time, so a batch's JSON stays small.
const BATCH_BYTES = 1 << 20;
const BATCH_TOTAL = 3 << 20;
// An upload session fragment must be a multiple of 320 KiB, and under 60 MiB.
const FRAGMENT = 320 * 1024 * 32;
const PROBE = 'keepwell-check-%25.tmp';
// Keepwell's own paths are a handful of folders deep; a tree deeper than this is not one it wrote.
const MAX_DEPTH = 32;

/**
 * A SharePoint document library that everyone who syncs shares, such as a store's.
 * @public
 */
export interface OneDriveLibrary {
  /** The library's drive id, as Graph's `/sites/{site-id}/drive` returns it. */
  readonly driveId: string;
  /** The account folder's path inside the library, such as `keepwell`; absent uses the library's root. */
  readonly path?: string;
}

/**
 * Options for {@link onedrive}.
 * @public
 */
export interface OneDriveOptions extends SyncRequestOptions {
  /** The application (client) id from the Microsoft Entra app registration, registered as a single-page app. */
  readonly clientId: string;
  /**
   * The Entra tenant to sign in through: a tenant id or domain, `organizations`, or `common`. Default `common` for the
   * app's own folder, which personal and work accounts both have, and `organizations` for a library.
   */
  readonly tenant?: string;
  /** Keeps the account folder in a shared SharePoint library instead of the signed-in user's app folder. */
  readonly library?: OneDriveLibrary;
  /**
   * The subfolder of the account folder this app keeps its files in, when several apps share one: lowercase letters,
   * digits and dashes, other than the folder names SPEC.md reserves. Absent uses the account folder itself.
   */
  readonly folder?: string;
  /**
   * Also asks who signed in: adds the `openid email profile` scopes, so {@link Sync.identity} resolves the person and
   * an ID token a server can check. Default off.
   */
  readonly identity?: boolean;
  /** Replaces the global `fetch`, for tests. */
  readonly fetch?: typeof fetch;
}

interface Item {
  id: string;
  name: string;
  eTag?: string;
  size?: number;
  file?: object;
  folder?: object;
  fileSystemInfo?: { lastModifiedDateTime?: string };
  parentReference?: { driveId?: string; path?: string };
}

/**
 * A {@link SyncProvider} over Microsoft Graph. Without `library` it uses the signed-in user's own app folder in
 * OneDrive (`Apps/<registered app name>`), with the `Files.ReadWrite.AppFolder` permission. With `library` it uses a
 * folder in a SharePoint document library that several people sync, with the `Sites.Selected` permission: a tenant
 * admin grants the app access to that one site, and each person's own access to the site still applies.
 *
 * A write is refused as a `conflict` when the file changed since `ifRev`; for a file over 0 bytes that check is made
 * when its upload starts. Before its first write the provider checks that the account folder's path leaves room for
 * every file (see {@link SYNC_MAX_ACCOUNT_PATH}) and that the tenant allows `%` in file names, and rejects with an
 * `invalid-name` {@link SyncError} saying what to change when either fails.
 * @public
 */
export function onedrive(options: OneDriveOptions): SyncProvider {
  const { clientId, tenant, library, folder, identity = false, fetch: fetchFn = (...a) => fetch(...a), ...request } = options;
  const call = caller(fetchFn, request);
  checkFolder(folder);
  const root = library ? `/drives/${encodeURIComponent(library.driveId)}/root` : '/me/drive/special/approot';
  const accountSegments = (library?.path ?? '').split('/').filter((s) => s !== '');
  const base = folder === undefined ? accountSegments : [...accountSegments, folder];
  // Graph addresses an item by path as `<root>:/<path>:`, each segment URL-encoded, so a `%` in a name is sent as `%25`.
  const ref = (segments: readonly string[]): string => (segments.length === 0 ? root : `${root}:/${segments.map(encodeURIComponent).join('/')}:`);
  const at = (name: string): string => ref([...base, ...name.split('/')]);
  const json = (token: string) => ({ ...bearer(token), 'Content-Type': 'application/json' });
  const stamp = (ms: number) => ({ lastModifiedDateTime: new Date(ms).toISOString() });
  const modifiedOf = (item: Item): number => Date.parse(item.fileSystemInfo?.lastModifiedDateTime ?? '') || 0;
  const conflict = (name: string, status: number) => new SyncError('conflict', `${name} changed on another device`, status);
  const behavior = (ifRev: string | null) => (ifRev === null ? 'fail' : 'replace');
  const ifMatch = (ifRev: string | null): Record<string, string> => (ifRev === null ? {} : { 'If-Match': ifRev });

  let ready: Promise<void> | null = null;
  const check = async (token: string): Promise<void> => {
    const drive = (await (await call(`${GRAPH}${library ? `/drives/${encodeURIComponent(library.driveId)}` : '/me/drive'}?$select=webUrl`, { headers: bearer(token) })).json()) as { webUrl?: string };
    const drivePath = decodeURIComponent(new URL(drive.webUrl ?? 'https://x/').pathname).replace(/\/+$/, '');
    let inDrive = accountSegments.join('/');
    if (!library) {
      // Reading approot also makes it, on an account that has never used the app.
      const app = (await (await call(`${GRAPH}${root}?$select=name,parentReference`, { headers: bearer(token) })).json()) as Item;
      inDrive = `${(app.parentReference?.path ?? '').replace(/^.*?root:\/?/, '')}/${app.name}`.replace(/^\//, '');
    }
    const path = `${drivePath}/${inDrive}`;
    if (path.length > SYNC_MAX_ACCOUNT_PATH) {
      throw new SyncError('invalid-name', `the account folder ${path} is ${path.length} characters; keepwell needs it within ${SYNC_MAX_ACCOUNT_PATH} so every file fits OneDrive's 400-character path limit`);
    }
    const probe = ref([...accountSegments, PROBE]);
    const res = await call(`${GRAPH}${probe}/content?@microsoft.graph.conflictBehavior=replace`, { method: 'PUT', headers: { ...bearer(token), 'Content-Type': 'application/octet-stream' }, body: new Uint8Array() }, [400]);
    if (res.status === 400) {
      throw new SyncError(
        'invalid-name',
        'this SharePoint tenant refuses % in file names, which keepwell needs; a SharePoint admin can allow # and % in file and folder names (Set-SPOTenant -SpecialCharactersStateInFileFolderNames Allowed)',
        400,
      );
    }
    await call(`${GRAPH}${probe}`, { method: 'DELETE', headers: bearer(token) }, [404]).catch(() => undefined);
  };
  const prepared = (token: string): Promise<void> => {
    ready ??= check(token).catch((e: unknown) => {
      ready = null;
      throw e;
    });
    return ready;
  };

  // Content and edit time cannot go in one simple upload, so the time follows; a 412 there means a newer write landed.
  const restamp = async (token: string, name: string, eTag: string, modifiedAt: number): Promise<string> => {
    const res = await call(`${GRAPH}${at(name)}`, { method: 'PATCH', headers: { ...json(token), 'If-Match': eTag }, body: JSON.stringify({ fileSystemInfo: stamp(modifiedAt) }) }, [404, 412]);
    return res.ok ? (((await res.json()) as Item).eTag ?? eTag) : eTag;
  };

  const writeEmpty = async (token: string, name: string, ifRev: string | null, modifiedAt: number): Promise<string> => {
    const url = `${GRAPH}${at(name)}/content?@microsoft.graph.conflictBehavior=${behavior(ifRev)}`;
    const res = await call(url, { method: 'PUT', headers: { ...bearer(token), ...ifMatch(ifRev), 'Content-Type': 'application/octet-stream' }, body: new Uint8Array() }, [404, 409, 412]);
    if (!res.ok) throw conflict(name, res.status);
    const item = (await res.json()) as Item;
    return restamp(token, name, item.eTag ?? '', modifiedAt);
  };

  // An upload session carries the edit time with the content, so a file is never seen without its own time.
  const writeSession = async (token: string, name: string, bytes: Uint8Array<ArrayBuffer>, ifRev: string | null, modifiedAt: number): Promise<string> => {
    const body = JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': behavior(ifRev), fileSystemInfo: stamp(modifiedAt) } });
    const started = await call(`${GRAPH}${at(name)}/createUploadSession`, { method: 'POST', headers: { ...json(token), ...ifMatch(ifRev) }, body }, [404, 409, 412]);
    if (!started.ok) throw conflict(name, started.status);
    const { uploadUrl } = (await started.json()) as { uploadUrl: string };
    let item: Item | null = null;
    for (let from = 0; from < bytes.length; from += FRAGMENT) {
      const part = bytes.subarray(from, Math.min(bytes.length, from + FRAGMENT));
      // The upload URL is pre-authorized; Graph refuses it with a bearer token.
      const res = await call(uploadUrl, { method: 'PUT', headers: { 'Content-Range': `bytes ${from}-${from + part.length - 1}/${bytes.length}` }, body: part }, [409]);
      if (res.status === 409) throw conflict(name, 409);
      if (res.status === 200 || res.status === 201) item = (await res.json()) as Item;
    }
    if (item?.eTag) return item.eTag;
    const meta = (await (await call(`${GRAPH}${at(name)}?$select=eTag`, { headers: bearer(token) })).json()) as Item;
    if (!meta.eTag) throw new SyncError('http', `OneDrive saved ${name} without an eTag`);
    return meta.eTag;
  };

  const write = async (token: string, name: string, bytes: Uint8Array<ArrayBuffer>, ifRev: string | null, modifiedAt: number): Promise<string> => {
    await prepared(token);
    return bytes.length === 0 ? writeEmpty(token, name, ifRev, modifiedAt) : writeSession(token, name, bytes, ifRev, modifiedAt);
  };

  // A chunk's name is its content, so a name already taken already holds it.
  const createOne = async (token: string, f: { name: string; bytes: Uint8Array<ArrayBuffer>; modifiedAt: number }) => {
    try {
      await write(token, f.name, f.bytes, null, f.modifiedAt);
    } catch (e) {
      if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
    }
  };

  type Sub = { id: string; method: string; url: string; headers: Record<string, string>; body: unknown };
  const batch = async (token: string, requests: Sub[]): Promise<Map<string, { status: number; body?: unknown }>> => {
    const res = await call(`${GRAPH}/$batch`, { method: 'POST', headers: json(token), body: JSON.stringify({ requests }) });
    const { responses } = (await res.json()) as { responses: { id: string; status: number; body?: unknown }[] };
    return new Map(responses.map((r) => [r.id, r]));
  };

  return {
    folder,
    get account() {
      return folder === undefined ? undefined : onedrive({ ...options, folder: undefined });
    },
    id: library ? `sharepoint:${library.driveId}` : 'onedrive',
    async space(token) {
      // Graph may refuse the drive's quota to an app-folder-only sign-in; the pool then keeps to its own limit.
      const res = await call(`${GRAPH}${library ? `/drives/${encodeURIComponent(library.driveId)}` : '/me/drive'}?$select=quota`, { headers: bearer(token) }, [401, 403, 404]);
      if (!res.ok) return null;
      const q = ((await res.json()) as { quota?: { total?: number; remaining?: number } }).quota;
      if (q?.total === undefined || q.remaining === undefined) return null;
      return { freeBytes: q.remaining, totalBytes: q.total };
    },
    oauth: {
      authorizeUrl: `https://login.microsoftonline.com/${tenant ?? (library ? 'organizations' : 'common')}/oauth2/v2.0/authorize`,
      tokenUrl: `https://login.microsoftonline.com/${tenant ?? (library ? 'organizations' : 'common')}/oauth2/v2.0/token`,
      clientId,
      // offline_access is what makes the token endpoint return a refresh token.
      scope: `https://graph.microsoft.com/${library ? 'Sites.Selected' : 'Files.ReadWrite.AppFolder'} offline_access${identity ? ' openid email profile' : ''}`,
      ...(identity ? { identity: 'microsoft' as const } : {}),
    },
    async list(token) {
      const out: SyncRemoteEntry[] = [];
      // Graph's delta lists a whole tree in one pass, but work accounts allow it only on a drive's root.
      const counted = pageLimit(request, 'OneDrive');
      const walk = async (first: string, under: string, depth: number): Promise<void> => {
        if (depth > MAX_DEPTH) throw new SyncError('http', `OneDrive: folders nest more than ${MAX_DEPTH} deep under the account folder`);
        for (let next: string | undefined = first; next; ) {
          const res = await call(next, { headers: bearer(token) }, [404]);
          // A folder not made yet lists as empty, as one removed mid-walk does.
          if (res.status === 404) return;
          const page = (await res.json()) as { value: Item[]; '@odata.nextLink'?: string };
          counted(page.value.length);
          for (const item of page.value) {
            if (item.folder) {
              const drive = item.parentReference?.driveId;
              const children = drive ? `${GRAPH}/drives/${encodeURIComponent(drive)}/items/${encodeURIComponent(item.id)}/children?${SELECT}` : `${GRAPH}${at(`${under}${item.name}`)}/children?${SELECT}`;
              await walk(children, `${under}${item.name}/`, depth + 1);
            } else if (item.file && item.eTag && !(under === '' && item.name === PROBE)) {
              out.push({ name: `${under}${item.name}`, rev: item.eTag, modifiedAt: modifiedOf(item), ...(item.size === undefined ? {} : { size: item.size }) });
            }
          }
          // The link comes back with the bearer token attached, so it must stay on Graph.
          next = page['@odata.nextLink'] ? atOrigin(page['@odata.nextLink'], GRAPH) : undefined;
        }
      };
      await walk(`${GRAPH}${ref(base)}/children?${SELECT}`, '', 0);
      return out;
    },
    async read(token, name) {
      const res = await call(`${GRAPH}${at(name)}?$select=id,eTag,file,fileSystemInfo,parentReference`, { headers: bearer(token) }, [404]);
      if (res.status === 404) return null;
      const item = (await res.json()) as Item;
      if (!item.file || !item.eTag) return null;
      const content = await call(`${GRAPH}${at(name)}/content`, { headers: bearer(token) }, [404]);
      if (content.status === 404) return null;
      return { name, rev: item.eTag, modifiedAt: modifiedOf(item), bytes: new Uint8Array(await content.arrayBuffer()) };
    },
    write,
    async writeNew(token, files) {
      await prepared(token);
      const small: { name: string; bytes: Uint8Array<ArrayBuffer>; modifiedAt: number }[] = [];
      const made = new Set<string>();
      for (const f of files) {
        const dir = f.name.replace(/[^/]*$/, '');
        // Requests in one batch run at once, and two of them making one new folder can collide, so the first file of
        // each folder goes up alone and makes it.
        if (f.bytes.length === 0 || f.bytes.length > BATCH_BYTES || !made.has(dir)) {
          await createOne(token, f);
          made.add(dir);
        } else small.push(f);
      }
      for (let from = 0; from < small.length; ) {
        const part: typeof small = [];
        for (let size = 0; from < small.length && part.length < BATCH && (part.length === 0 || size + (small[from]?.bytes.length ?? 0) <= BATCH_TOTAL); from++) {
          const f = small[from] as (typeof small)[number];
          part.push(f);
          size += f.bytes.length;
        }
        const puts = await batch(
          token,
          part.map((f, i) => ({ id: String(i), method: 'PUT', url: `${at(f.name)}/content?@microsoft.graph.conflictBehavior=fail`, headers: { 'Content-Type': 'application/octet-stream' }, body: b64(f.bytes) })),
        );
        const stamps: Sub[] = [];
        for (const [i, f] of part.entries()) {
          const r = puts.get(String(i));
          if (r?.status === 409) continue;
          if (r && (r.status === 200 || r.status === 201)) {
            const eTag = (r.body as Item | undefined)?.eTag ?? '*';
            stamps.push({ id: String(i), method: 'PATCH', url: at(f.name), headers: { 'Content-Type': 'application/json', 'If-Match': eTag }, body: { fileSystemInfo: stamp(f.modifiedAt) } });
          } else {
            // Throttled or failed inside the batch: alone, the request gets the usual retries.
            await createOne(token, f);
          }
        }
        if (stamps.length === 0) continue;
        const stamped = await batch(token, stamps);
        for (const s of stamps) {
          const status = stamped.get(s.id)?.status ?? 0;
          if (status >= 200 && status < 300) continue;
          if (status === 404 || status === 412) continue;
          const f = part[Number(s.id)] as (typeof part)[number];
          await restamp(token, f.name, (s.headers['If-Match'] as string) ?? '*', f.modifiedAt);
        }
      }
    },
    async remove(token, name) {
      await call(`${GRAPH}${at(name)}`, { method: 'DELETE', headers: bearer(token) }, [404]);
    },
  };
}
