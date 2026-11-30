/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Direct sends: a file offered to an account that trusts this one, through the Tiamat account server. The offer is
 * sealed under the key the two accounts share (trust.ts) and addressed by the token the recipient handed over, so
 * the server learns neither the file's name nor its key, and a send to a removed trust looks like any other.
 */
import { b64url, fields, fromB64url, fromUtf8, hkdf, randomBytes, utf8 } from './bytes.js';
import type { Sync } from './engine.js';
import { fileKeyId } from './files.js';
import { isNewer, updateNeeded } from './formats.js';
import { bearer, caller, type Call, type SyncRequestOptions } from './http.js';
import { cardName, MEDIA_TYPE, openShareCard, reportBody, type Signed, signedBy, type SyncShareCard, type SyncShareReportReason } from './shares.js';
import { lockAware } from './tiamat.js';
import { entryId, trustEntries } from './trust.js';
import { SyncError } from './types.js';

const ORIGIN = 'https://account.trytiamat.com';
/** Direct offers are version 2 of the `share` format; versions 1 are the account and link envelopes. */
const FORMAT = 2;
const ID = /^[0-9a-f]{32}$/;
const KEY_BYTES = 32;
const NONCE = 12;
const B64URL_KEY = /^[A-Za-z0-9_-]{43}$/;

/**
 * A file this account sent, as its own list shows it. Nothing says whether it reached anyone or was taken.
 * @public
 */
export interface SyncSent {
  /** The send's id, 32 lowercase hex. */
  readonly id: string;
  /** The file that was offered. */
  readonly fileId: string;
  /** Epoch ms it was sent. */
  readonly createdAt: number;
  /** Epoch ms it stops working. */
  readonly expiresAt: number;
}

/**
 * A file another account offered this one, for asking "Accept file from `from`?". Nothing of the file is fetched
 * until {@link SyncOffer.accept}.
 * @public
 */
export interface SyncOffer {
  /** The send's id. */
  readonly id: string;
  /** The offered file's id. */
  readonly fileId: string;
  /** The name this account saved the sender under, from its trusted list: the one to show, never a name the sender chose. */
  readonly from: string;
  /** The id of the trusted entry the offer came through, for removing that sender. */
  readonly trustedId: string;
  /** The file's name as the sender gave it. Show it as text only; it is a claim, not a check of the bytes. */
  readonly name: string;
  /** The file's media type as the sender gave it, such as `image/jpeg`. */
  readonly type: string;
  /** The file's size in bytes as the sender gave it. */
  readonly size: number;
  /** Epoch ms it was sent. */
  readonly createdAt: number;
  /** Epoch ms it stops working. */
  readonly expiresAt: number;
  /** Takes the file, which can then be read until the send ends. Rejects with `not-shared` once it is gone. */
  accept(): Promise<SyncReceivedFile>;
  /** Declines it. The sender is not told. */
  decline(): Promise<void>;
  /**
   * Reports the send to the people who run the server, with a reason from {@link SHARE_REPORT_REASONS} and at most
   * 500 characters of `detail`; report before declining, since a declined send can no longer be reported. Resolves
   * the same whether or not the report was kept. The sender is not told.
   */
  report(reason: SyncShareReportReason, detail?: string): Promise<void>;
}

/**
 * An accepted send, for reading the file. Pass it to `downloadFile` as a route.
 * @public
 */
export interface SyncReceivedFile {
  /** The send's id. */
  readonly sendId: string;
  /** The file's id. */
  readonly fileId: string;
  /** The file key from the offer. Do not store it past the download. */
  readonly fileKey: Uint8Array;
  /** The id of `fileKey`. A head naming another key id means the sender moved the file to a new key, and this send reads nothing more. */
  readonly keyId: string;
  /**
   * Reads one of the file's objects, `name` being relative to `files/<fileId>/`, such as `head`. Resolves null when
   * there is no such object, and rejects with `not-shared` once the send has ended or was withdrawn.
   */
  read(name: string): Promise<Uint8Array | null>;
  /** The card the sender stored beside the file; null when there is none or it does not open. Rejects as `read` does. */
  card(): Promise<SyncShareCard | null>;
  /** Lets go of the send once the file is saved. Resolves the same whether or not it was still there. */
  done(): Promise<void>;
  /** Reports the send as {@link SyncOffer.report} does; report before `done()`, after which it can no longer be. */
  report(reason: SyncShareReportReason, detail?: string): Promise<void>;
}

/**
 * Direct sends of one Tiamat account.
 * @public
 */
export interface SyncDirectSends {
  /**
   * Offers a file on this account's Tiamat Drive to a trusted destination, `to` being its id in the trusted list.
   * `name`, `type` and `size` are shown in the offer before anything is fetched. The send ends at `expiresAt`, or
   * after 7 days; the server takes at most 30 days ahead. Resolves the same whether or not the destination still
   * trusts this account. Rejects with `not-shared` when `to` is not a destination in the list, and with `http` (429)
   * past the server's limits.
   */
  send(options: { to: string; fileId: string; fileKey: Uint8Array; name: string; type?: string; size: number; expiresAt?: number }): Promise<SyncSent>;
  /** This account's sends that have not ended. */
  sent(): Promise<SyncSent[]>;
  /** Withdraws a send. Resolves the same whether or not it was still there. */
  withdraw(id: string): Promise<void>;
  /**
   * Offers waiting for this account. One that does not open, or came through an entry this device cannot read, is
   * left out and passed to `onUnreadable`. One of a later format is left out the same way, with an `update-needed`
   * error and the name its sender was saved under, so one sender cannot hide everyone else's offers.
   */
  offers(onUnreadable?: (id: string, why?: { error: SyncError; from: string }) => void): Promise<SyncOffer[]>;
}

/**
 * Options for {@link directSends}.
 * @public
 */
export interface SyncDirectSendsOptions extends SyncRequestOptions {
  /** The account server. Default `https://account.trytiamat.com`. */
  readonly origin?: string;
  /** Replaces the global `fetch`, for tests. */
  readonly fetch?: typeof fetch;
}

interface OfferPlain {
  readonly fileKey: Uint8Array;
  readonly name: string;
  readonly type: string;
  readonly size: number;
}

const parse = (text: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};
const str = (v: unknown): v is string => typeof v === 'string';
const aesKey = async (ikm: Uint8Array, info: string) => crypto.subtle.importKey('raw', await hkdf(ikm, info), 'AES-GCM', false, ['encrypt', 'decrypt']);
const goodSize = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

// The file, its key and the recipient's entry are bound in, so the server cannot point an offer at another file or
// pass it through another trusted entry.
const offerAad = (fileId: string, keyId: string, trustedId: string) => fields('direct', FORMAT, fileId, keyId, trustedId);

/** An offer sealed under the pair key, for the recipient whose sender entry is `trustedId`. */
export async function sealOffer(o: { fileId: string; trustedId: string; pairKey: Uint8Array; offer: OfferPlain }): Promise<string> {
  const { fileKey, name, type, size } = o.offer;
  if (!ID.test(o.fileId)) throw new SyncError('invalid-name', 'a file id is 32 lowercase hex');
  if (fileKey.length !== KEY_BYTES) throw new TypeError(`a file key is ${KEY_BYTES} bytes, not ${fileKey.length}`);
  if (!cardName(name)) throw new TypeError("a sent file's name is 1 to 255 bytes of text with no slash and no control or hidden character");
  if (!MEDIA_TYPE.test(type)) throw new TypeError('a type is a media type with no parameters, such as image/jpeg');
  if (!goodSize(size)) throw new TypeError("a file's size is a whole number of bytes");
  const keyId = await fileKeyId(fileKey);
  const nonce = randomBytes(NONCE);
  const plain = utf8(JSON.stringify({ fileKey: b64url(fileKey), name, type, size }));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: offerAad(o.fileId, keyId, o.trustedId) }, await aesKey(o.pairKey, 'keepwell direct v1 offer'), plain));
  return JSON.stringify({ format: FORMAT, kind: 'direct', keyId, nonce: b64url(nonce), sealed: b64url(sealed) });
}

/** What an offer holds, or null when it does not open under the pair key for this file and entry. Rejects with `update-needed` for a later format. */
export async function openOffer(o: { fileId: string; trustedId: string; pairKey: Uint8Array; offer: string }): Promise<(OfferPlain & { keyId: string }) | null> {
  const e = parse(o.offer);
  if (e && isNewer('share', e.format)) throw updateNeeded('share', e.format, `direct send of ${o.fileId}`);
  if (!e || e.format !== FORMAT || e.kind !== 'direct' || !str(e.keyId) || !str(e.nonce) || !str(e.sealed)) return null;
  let plain: Record<string, unknown> | null;
  try {
    const bytes = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(e.nonce), additionalData: offerAad(o.fileId, e.keyId, o.trustedId) }, await aesKey(o.pairKey, 'keepwell direct v1 offer'), fromB64url(e.sealed));
    plain = parse(fromUtf8(new Uint8Array(bytes)));
  } catch {
    return null;
  }
  if (!plain || !str(plain.fileKey) || !B64URL_KEY.test(plain.fileKey) || !cardName(plain.name) || !str(plain.type) || !MEDIA_TYPE.test(plain.type) || !goodSize(plain.size)) return null;
  const fileKey = fromB64url(plain.fileKey);
  if ((await fileKeyId(fileKey)) !== e.keyId) return null;
  return { fileKey, keyId: e.keyId, name: plain.name, type: plain.type, size: plain.size };
}

function received(call: Call, origin: string, signed: Signed, sendId: string, fileId: string, fileKey: Uint8Array, keyId: string): SyncReceivedFile {
  const gone = () => new SyncError('not-shared', 'this send has ended or was withdrawn', 404);
  const read: SyncReceivedFile['read'] = async (name) => {
    if (name.split('/').some((part) => part === '' || part === '.' || part === '..')) throw new SyncError('invalid-name', `${JSON.stringify(name.slice(0, 40))} is not a name inside a file`);
    const res = await signed((token) => call(`${origin}/v1/sends/${sendId}/o/${encodeURIComponent(`files/${fileId}/${name}`)}`, { headers: bearer(token) }, [404]));
    if (res.status === 404) {
      const said = (await res.json().catch(() => null)) as { error?: unknown } | null;
      if (said?.error === 'no_object') return null;
      throw gone();
    }
    return new Uint8Array(await res.arrayBuffer());
  };
  return {
    sendId,
    fileId,
    fileKey,
    keyId,
    read,
    async card() {
      const bytes = await read('card');
      return bytes && openShareCard({ fileId, fileKey, bytes });
    },
    async done() {
      await signed((token) => call(`${origin}/v1/sends/${sendId}`, { method: 'DELETE', headers: bearer(token) }));
    },
    async report(reason, detail) {
      const body = JSON.stringify(reportBody(reason, detail));
      await signed((token) => call(`${origin}/v1/sends/${sendId}/report`, { method: 'POST', headers: { ...bearer(token), 'content-type': 'application/json' }, body }));
    },
  };
}

/**
 * Direct sends of one Tiamat account. `sync` is a paired sync over {@link tiamat}: its access token signs the
 * requests, and its account key opens the trusted list ({@link trustedAccounts}) the sends go through. A send to the
 * account's own other devices goes by handoff instead, which asks nothing. SPEC.md "Direct sends" is the format.
 * @public
 */
export function directSends(sync: Sync, options: SyncDirectSendsOptions = {}): SyncDirectSends {
  const { origin = ORIGIN, fetch: fetchFn = (...a) => fetch(...a), ...request } = options;
  const call = lockAware(caller(fetchFn, request));
  const signed = signedBy(sync);
  const store = trustEntries(sync, options);
  const checkId = (id: string) => {
    if (!ID.test(id)) throw new TypeError('a send id is 32 lowercase hex');
  };
  return {
    async send({ to, fileId, fileKey, name, type = 'application/octet-stream', size, expiresAt }) {
      if (!ID.test(to)) throw new TypeError('a trusted entry id is 32 hex digits');
      if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) throw new TypeError('a send ends at a time still to come, in epoch ms');
      const entry = (await store.entries()).find((e) => e.id === to && e.kind === 'destination');
      if (!entry?.secret.token) throw new SyncError('not-shared', 'this is not a trusted destination on this account');
      const trustedId = await entryId(entry.secret.token, 'sender');
      const offer = await sealOffer({ fileId, trustedId, pairKey: entry.secret.pairKey, offer: { fileKey, name, type, size } });
      const res = await store.json('POST', '/v1/sends', { token: b64url(entry.secret.token), fileId, offer, ...(expiresAt === undefined ? {} : { expiresAt }) }, [429]);
      if (res.status === 429) throw new SyncError('http', 'this account has sent as many files as it can for now', 429);
      const body = (await res.json()) as { id?: unknown; expiresAt?: unknown };
      if (!str(body.id) || !ID.test(body.id) || typeof body.expiresAt !== 'number') throw new SyncError('http', 'the server did not say which send it made');
      return { id: body.id, fileId, createdAt: Date.now(), expiresAt: body.expiresAt };
    },
    async sent() {
      const res = await store.json('GET', '/v1/sends');
      const rows = ((await res.json()) as { sends?: { id?: unknown; fileId?: unknown; createdAt?: unknown; expiresAt?: unknown }[] }).sends ?? [];
      return rows.flatMap((r) => (str(r.id) && ID.test(r.id) && str(r.fileId) && typeof r.createdAt === 'number' && typeof r.expiresAt === 'number' ? [{ id: r.id, fileId: r.fileId, createdAt: r.createdAt, expiresAt: r.expiresAt }] : []));
    },
    async withdraw(id) {
      checkId(id);
      await store.json('DELETE', `/v1/sends/${id}`);
    },
    async offers(onUnreadable) {
      const res = await store.json('GET', '/v1/sends/inbox');
      const rows = ((await res.json()) as { offers?: { id?: unknown; fileId?: unknown; trustId?: unknown; offer?: unknown; createdAt?: unknown; expiresAt?: unknown }[] }).offers ?? [];
      const senders = new Map((await store.entries()).filter((e) => e.kind === 'sender').map((e) => [e.id, e]));
      const out: SyncOffer[] = [];
      for (const r of rows) {
        if (!str(r.id) || !ID.test(r.id)) continue;
        const id = r.id;
        const sender = str(r.trustId) ? senders.get(r.trustId) : undefined;
        let opened: Awaited<ReturnType<typeof openOffer>> = null;
        try {
          opened = sender && str(r.fileId) && ID.test(r.fileId) && str(r.offer) ? await openOffer({ fileId: r.fileId, trustedId: sender.id, pairKey: sender.secret.pairKey, offer: r.offer }) : null;
        } catch (e) {
          if (!(e instanceof SyncError) || e.code !== 'update-needed' || !sender) throw e;
          onUnreadable?.(id, { error: e, from: sender.name });
          continue;
        }
        if (!sender || !opened || typeof r.createdAt !== 'number' || typeof r.expiresAt !== 'number') {
          onUnreadable?.(id);
          continue;
        }
        const fileId = r.fileId as string;
        out.push({
          id,
          fileId,
          from: sender.name,
          trustedId: sender.id,
          name: opened.name,
          type: opened.type,
          size: opened.size,
          createdAt: r.createdAt,
          expiresAt: r.expiresAt,
          async accept() {
            const res = await store.json('POST', `/v1/sends/${id}/accept`, undefined, [404]);
            if (res.status === 404) throw new SyncError('not-shared', 'this send has ended or was withdrawn', 404);
            return received(call, origin, signed, id, fileId, opened.fileKey, opened.keyId);
          },
          async decline() {
            await store.json('DELETE', `/v1/sends/${id}`);
          },
          async report(reason, detail) {
            await store.json('POST', `/v1/sends/${id}/report`, reportBody(reason, detail));
          },
        });
      }
      return out;
    },
  };
}
