/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * The nearby route of a share link: while a sender shows the link as a QR code, its device serves the file's sealed
 * objects on the local network, and a receiving app reads them there first, with or without the internet. Anyone
 * holding the link holds the file key and could seal a head or index of their own, so the objects that choose what is
 * read are signed by a key only the sender's device has, named in the QR link. Wire format: SPEC.md "Nearby route".
 */
import { b64url, concat, fields, fromB64url, fromUtf8, hex, hkdf, sha256, utf8 } from './bytes.js';
import { newSigningKey, signAsDevice, verifyDeviceSignature } from './deviceSign.js';
import type { SyncFileRoute } from './download.js';
import { fileKeyId, type SyncFileSource, versionObjects } from './files.js';
import { isNewer, updateNeeded } from './formats.js';
import { openShareCard, openUnderLink, parseShareLink, sealHead, sealShareCard, sealUnderLink, type SyncShareCard, type SyncShareUpload } from './shares.js';
import { SyncError } from './types.js';

/** The path every nearby request starts with. */
export const NEARBY_PATH = '/keepwell-nearby/';
const FORMAT = 1;
const KEY_HASH = 16;
const MAX_ADDRESSES = 4;
const IN_FLIGHT = 4;
const ID = /^[0-9a-f]{32}$/;
const CHUNK = /^([0-9a-f]{32})\/(0|[1-9][0-9]{0,9})\.([0-9a-f]{32})$/;
// An app window is a web page, so the browser asks first; every object is sealed, so a page that relays one learns nothing.
const ANY_ORIGIN = { 'Access-Control-Allow-Origin': '*' };
const SIGNED_HEADERS = 'X-Keepwell-Key, X-Keepwell-Signature';
const PREFLIGHT = {
  ...ANY_ORIGIN,
  'Access-Control-Allow-Methods': 'GET',
  'Access-Control-Allow-Headers': 'Authorization',
  // Chromium's Private Network Access check, for an app page reaching a local address.
  'Access-Control-Allow-Private-Network': 'true',
  'Access-Control-Max-Age': '600',
};

/**
 * One address the sender's device answers at on the local network.
 * @public
 */
export interface SyncNearbyAddress {
  /** An IPv4 address in dotted form, or an IPv6 address. */
  readonly address: string;
  /** The port its listener is on. */
  readonly port: number;
}

/**
 * An answer to one nearby request: a status, its headers, and a body when there is one.
 * @public
 */
export interface SyncNearbyAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
}

/**
 * A shared file being served on the local network, made by {@link nearbyShare}.
 * @public
 */
export interface SyncNearbyShare {
  /** The share id requests are answered for. */
  readonly shareId: string;
  /**
   * The share link with the nearby hint added after its key: show this one as the QR code. It names these addresses,
   * at most four, and this device's signing key, so hand it over in person only; the plain link is the one to send
   * online. Throws a `TypeError` for no address or an address that is not an IP address.
   */
  link(addresses: readonly SyncNearbyAddress[]): string;
  /**
   * Answers one request the app's listener received, `authorization` being its `Authorization` header. Anything but
   * a request for this share's objects with the link's access value is answered 404, and a source that cannot be
   * read 500. Never rejects. At most four chunks are sealed at once; further requests wait.
   */
  answer(method: string, path: string, authorization: string | null): Promise<SyncNearbyAnswer>;
}

/** The value a request carries in `Authorization: Bearer`, from the link key, so only link holders are served. */
async function accessOf(linkKey: Uint8Array): Promise<string> {
  return b64url((await hkdf(linkKey, 'keepwell lan files v1 access')).slice(0, 16));
}

const signedData = async (shareId: string, object: string, bytes: Uint8Array) => fields('lan files', FORMAT, shareId, object, hex(await sha256(new Uint8Array(bytes))));
const keyHashOf = async (publicKey: string) => (await sha256(fromB64url(publicKey))).slice(0, KEY_HASH);

function encodeAddress(a: SyncNearbyAddress): Uint8Array {
  if (!Number.isSafeInteger(a.port) || a.port < 1 || a.port > 65_535) throw new TypeError(`a port is 1 to 65535, not ${a.port}`);
  const port = [a.port >> 8, a.port & 0xff];
  const v4 = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(a.address);
  if (v4) {
    const parts = v4.slice(1).map(Number);
    // The unspecified address names no device.
    if (parts.some((p) => p > 255) || parts.every((p) => p === 0)) throw new TypeError(`${a.address} is not an IPv4 address`);
    return concat([4, ...parts, ...port]);
  }
  const words = parseV6(a.address);
  // The unspecified address names no device.
  if (!words || words.every((w) => w === 0)) throw new TypeError(`${a.address} is not an IP address`);
  return concat([16, ...words.flatMap((w) => [w >> 8, w & 0xff]), ...port]);
}

function parseV6(text: string): number[] | null {
  if (!/^[0-9a-fA-F:]+$/.test(text) || text.split('::').length > 2) return null;
  const [left = '', right] = text.split('::');
  const part = (s: string) => (s === '' ? [] : s.split(':'));
  const l = part(left);
  const r = right === undefined ? [] : part(right);
  const missing = 8 - l.length - r.length;
  if ((right === undefined && missing !== 0) || (right !== undefined && missing < 1)) return null;
  const all = [...l, ...Array(right === undefined ? 0 : missing).fill('0'), ...r];
  if (all.some((w) => w.length < 1 || w.length > 4)) return null;
  return all.map((w) => Number.parseInt(w, 16));
}

function decodeHint(text: string): { keyHash: Uint8Array; urls: string[] } | null {
  let bytes: Uint8Array;
  try {
    bytes = fromB64url(text);
  } catch {
    return null;
  }
  if (bytes.length < 1 + KEY_HASH || bytes[0] !== FORMAT) return null;
  const keyHash = bytes.slice(1, 1 + KEY_HASH);
  const urls: string[] = [];
  let at = 1 + KEY_HASH;
  while (at < bytes.length && urls.length < MAX_ADDRESSES) {
    const len = bytes[at] as number;
    if ((len !== 4 && len !== 16) || at + 1 + len + 2 > bytes.length) return null;
    const addr = bytes.subarray(at + 1, at + 1 + len);
    const port = ((bytes[at + 1 + len] as number) << 8) | (bytes[at + 2 + len] as number);
    if (port === 0) return null;
    const host =
      len === 4
        ? [...addr].join('.')
        : `[${Array.from({ length: 8 }, (_, i) => (((addr[2 * i] as number) << 8) | (addr[2 * i + 1] as number)).toString(16)).join(':')}]`;
    urls.push(`http://${host}:${port}`);
    at += 1 + len + 2;
  }
  return urls.length > 0 && at === bytes.length ? { keyHash, urls } : null;
}

/**
 * Serves a file shared by `shareFile` on the local network, from `source`, the same bytes the upload reads. Its head,
 * card and index, and the share (the file id and the link envelope that holds its key), are signed with a key this device makes now and keeps
 * only in memory. Chunks are sealed from `source` when asked for, so a receiver nearby need not wait for the upload.
 * The app runs the listener and passes each request to {@link SyncNearbyShare.answer}; `serveNearbyOnLan` in
 * `@jojos-creations/keepwell/node` does that on Node.
 * @public
 */
export async function nearbyShare(upload: Pick<SyncShareUpload, 'fileId' | 'fileKey' | 'version' | 'link' | 'card' | 'head' | 'chunkBytes'>, source: SyncFileSource): Promise<SyncNearbyShare> {
  const parsed = parseShareLink(upload.link);
  if (!parsed) throw new TypeError('nearbyShare needs the link shareFile made');
  const { shareId, linkKey } = parsed;
  const { fileId, fileKey, version } = upload;
  const objects = await versionObjects(fileId, fileKey, version, source, upload.chunkBytes);
  const signing = await newSigningKey();
  const keyHash = await keyHashOf(signing.sig);
  const access = `Bearer ${await accessOf(linkKey)}`;
  // A local neighbour can time a plain string compare. Checking a MAC of the offered value against a MAC of the access
  // value under a key only this share holds leaves WebCrypto's constant-time verify as the only compare.
  const checkKey = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const accessMac = await crypto.subtle.sign('HMAC', checkKey, utf8(access));
  const isAccess = (offered: string | null): Promise<boolean> =>
    offered === null ? Promise.resolve(false) : crypto.subtle.verify('HMAC', checkKey, accessMac, utf8(offered));
  const fixed = new Map<string, Uint8Array>([
    ['share', utf8(JSON.stringify({ fileId, envelope: await sealUnderLink({ fileId, fileKey, linkKey }) }))],
    ['head', await sealHead({ fileId, fileKey, version, counter: upload.head.counter })],
    ['card', await sealShareCard({ fileId, fileKey, card: upload.card })],
  ]);
  const signed = async (object: string, bytes: Uint8Array): Promise<SyncNearbyAnswer> => ({
    status: 200,
    headers: {
      ...ANY_ORIGIN,
      'Access-Control-Expose-Headers': SIGNED_HEADERS,
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-store',
      'X-Keepwell-Key': signing.sig,
      'X-Keepwell-Signature': b64url(await signAsDevice(signing.privateKey, await signedData(shareId, object, bytes))),
    },
    body: bytes,
  });
  const none: SyncNearbyAnswer = { status: 404, headers: ANY_ORIGIN };
  // Sealing holds a chunk of plaintext and one sealed, so at most four are under way; an answer already made is held
  // until the listener has written it, which a listener bounds by the connections it accepts.
  let sealing = 0;
  const waiting: (() => void)[] = [];
  const turn = async <T>(task: () => Promise<T>): Promise<T> => {
    if (sealing >= IN_FLIGHT) await new Promise<void>((resolve) => waiting.push(resolve));
    else sealing++;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else sealing--;
    }
  };
  return {
    shareId,
    link(addresses) {
      if (addresses.length === 0) throw new TypeError('a nearby link needs at least one address');
      const hint = concat([FORMAT], keyHash, ...addresses.slice(0, MAX_ADDRESSES).map(encodeAddress));
      return `${upload.link.split('#')[0]}#${b64url(linkKey)}.${b64url(hint)}`;
    },
    async answer(method, path, authorization) {
      try {
        return await answerOf(method, path, authorization);
      } catch {
        return { status: 500, headers: ANY_ORIGIN };
      }
    },
  };
  async function answerOf(method: string, path: string, authorization: string | null): Promise<SyncNearbyAnswer> {
      const prefix = `${NEARBY_PATH}${shareId}/`;
      if (method === 'OPTIONS' && path.startsWith(prefix)) return { status: 204, headers: PREFLIGHT };
      if (method !== 'GET' || !path.startsWith(prefix) || !(await isAccess(authorization))) return none;
      const object = path.slice(prefix.length);
      const known = fixed.get(object);
      if (known) return signed(object, known);
      if (object === `${version}/index`) {
        const index = await objects.index();
        return index ? signed(object, index) : none;
      }
      const chunk = CHUNK.exec(object);
      if (!chunk || chunk[1] !== version) return none;
      const bytes = await turn(() => objects.chunk(Number(chunk[2]), chunk[3] as string));
      return bytes ? { status: 200, headers: { ...ANY_ORIGIN, 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' }, body: bytes } : none;
  }
}

/**
 * A share link opened through the sender's device nearby, by {@link openNearbyLink}.
 * @public
 */
export interface SyncNearbyFile {
  /** The share's id. */
  readonly shareId: string;
  /** The shared file's id. */
  readonly fileId: string;
  /** The file key, from the link envelope the sender's device signed. */
  readonly fileKey: Uint8Array;
  /** The id of `fileKey`. */
  readonly keyId: string;
  /** The card the sender's device signed, or null when it does not open. */
  readonly card: SyncShareCard | null;
  /**
   * The route to put first in {@link downloadFile}'s routes, before the share's own `read` when the share could
   * also be opened online. It refuses a head, card or index not signed by the key the link names.
   */
  readonly route: SyncFileRoute;
}

/** Options for {@link openNearbyLink}. @public */
export interface SyncNearbyOptions {
  /** The fetch to use. Default the global one. */
  readonly fetch?: typeof fetch;
  /** How long each address has to answer each of the two requests the open makes. Default 1500 ms. */
  readonly probeMs?: number;
}

/**
 * Opens a QR link through the sender's device on the local network, with no account server: it needs nothing but
 * the link. Resolves null for a link with no nearby hint. Rejects with `invalid-name` for a link that is not a share
 * link or whose hint is damaged, with `http` when no address in the link answers, with `not-shared` when what answers
 * does not serve the share (an unsigned answer, so the share may still open online), with `unreadable` when what it
 * serves is not signed by the key the link names or does not open under the link key, and with `update-needed` for a
 * hint of a later format. A web page cannot reach a device on the local network, so this is for apps.
 * @public
 */
export async function openNearbyLink(link: string, options: SyncNearbyOptions = {}): Promise<SyncNearbyFile | null> {
  const parsed = parseShareLink(link);
  if (!parsed) throw new SyncError('invalid-name', 'this is not a Tiamat share link');
  if (parsed.nearby === null) return null;
  const { shareId, linkKey } = parsed;
  const raw = (() => {
    try {
      return fromB64url(parsed.nearby);
    } catch {
      return null;
    }
  })();
  if (raw && isNewer('lan-files', raw[0])) throw updateNeeded('lan-files', raw[0] as number, 'the nearby hint in this link');
  const hint = decodeHint(parsed.nearby);
  if (!hint) throw new SyncError('invalid-name', "this link's nearby hint is damaged");
  const fetchFn = options.fetch ?? ((...a) => fetch(...a));
  const probeMs = options.probeMs ?? 1500;
  const authorization = `Bearer ${await accessOf(linkKey)}`;
  let urls = hint.urls;

  const signedOnly = (object: string) => object === 'share' || object === 'head' || object === 'card' || /^[0-9a-f]{32}\/index$/.test(object);
  const readFrom = async (url: string, object: string, signal?: AbortSignal): Promise<Uint8Array | null> => {
    let res: Response;
    try {
      res = await fetchFn(`${url}${NEARBY_PATH}${shareId}/${object}`, { headers: { Authorization: authorization }, ...(signal ? { signal } : {}) });
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      throw new SyncError('http', `the sender's device at ${url} did not answer: ${String(error)}`);
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new SyncError('http', `the sender's device answered ${res.status}`, res.status);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (signedOnly(object)) {
      const key = res.headers.get('X-Keepwell-Key') ?? '';
      const signature = res.headers.get('X-Keepwell-Signature') ?? '';
      let ok = false;
      try {
        ok =
          /^[A-Za-z0-9_-]{87}$/.test(key) &&
          (await keyHashOf(key)).every((b, i) => b === hint.keyHash[i]) &&
          (await verifyDeviceSignature(key, fromB64url(signature), await signedData(shareId, object, bytes)));
      } catch {
        ok = false;
      }
      if (!ok) throw new SyncError('unreadable', `${object} from the device nearby is not signed by the key this link names`);
    }
    return bytes;
  };
  // Until an address hands over signed bytes, every one is asked, so something else answering at a listed address
  // cannot end the open. That address is the device from then on: its "not there" is the answer, and the others are
  // asked only when it does not answer, so a silent one in the hint holds up nothing. `ms` is each address's deadline.
  let device: string | null = null;
  const read = async (object: string, signal?: AbortSignal, ms?: number): Promise<Uint8Array | null> => {
    let absent = false;
    let refused: unknown = null;
    let failed: unknown = new SyncError('http', 'no address of the device nearby answered');
    for (const url of urls) {
      const deadline = ms === undefined ? undefined : AbortSignal.timeout(ms);
      const each = deadline && signal ? AbortSignal.any([signal, deadline]) : (deadline ?? signal);
      try {
        const got = await readFrom(url, object, each);
        if (got === null && url === device) return null;
        if (got === null) {
          absent = true;
          continue;
        }
        if (signedOnly(object)) device = url;
        if (url !== urls[0]) urls = [url, ...urls.filter((u) => u !== url)];
        return got;
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (deadline?.aborted) failed = new SyncError('http', `the device nearby at ${url} did not answer in ${ms} ms`);
        else if (error instanceof SyncError && error.code === 'unreadable') refused = error;
        else failed = error;
      }
    }
    if (refused) throw refused;
    if (absent) return null;
    throw failed;
  };

  const shared = await read('share', undefined, probeMs);
  // Unsigned, so it may come from anything at a listed address: the share may still be there online.
  if (!shared) throw new SyncError('not-shared', 'the device nearby does not share this file', 404);
  const share = (() => {
    try {
      return JSON.parse(fromUtf8(shared)) as { fileId?: unknown; envelope?: unknown };
    } catch {
      return null;
    }
  })();
  const fileId = share?.fileId;
  if (typeof fileId !== 'string' || !ID.test(fileId) || typeof share?.envelope !== 'string') throw new SyncError('unreadable', 'the device nearby sent a damaged share');
  const opened = await openUnderLink({ fileId, envelope: share.envelope, linkKey });
  if (!opened) throw new SyncError('unreadable', "this link's key does not open the file the device nearby serves");
  const { fileKey } = opened;
  const cardBytes = await read('card', undefined, probeMs);
  const card = cardBytes && (await openShareCard({ fileId, fileKey, bytes: cardBytes }));
  return {
    shareId,
    fileId,
    fileKey,
    keyId: await fileKeyId(fileKey),
    card: card ?? null,
    route: { name: 'nearby', read: (object, o) => read(object, o?.signal) },
  };
}
