/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Sharing one file in Files through the Tiamat account server. Each file has its own key; a share is that key sealed
 * to a friend's account, or under a link key carried after `#` in a link, and stored on the server as an envelope it
 * cannot open. The server lets a share's holder fetch only the file's own objects under `files/<fileId>/`.
 */
import { keyIdOf } from './account.js';
import { b64url, fields, fromB64url, fromHex, fromUtf8, hex, hkdf, utf8 } from './bytes.js';
import { internalsOf, type Sync } from './engine.js';
import { type FilesFloors, rolledBack } from './filesFloors.js';
import { fileKeyId, SYNC_FILE_CHUNK_BYTES, type SyncFileProgress, type SyncFileSource, type SyncFileVersion } from './files.js';
import { deriveKeyPair, ENC_BYTES, openFrom, sealTo } from './hpke.js';
import { bearer, caller, type Call, type SyncRequestOptions } from './http.js';
import { isNewer, updateNeeded } from './formats.js';
import { sharingSafetyCode } from './safetyCode.js';
import { acceptKeyChange, holdToPin, markPinChecked, pinEmail, pinnedKey } from './sharePins.js';
import { lockAware } from './tiamat.js';
import { SyncError, type SyncKeyChange, type SyncProvider, type SyncShareKey } from './types.js';

const ORIGIN = 'https://account.trytiamat.com';
const FORMAT = 1;
const FILE_ID = /^[0-9a-f]{32}$/;
const VERSION_ID = /^[0-9a-f]{32}$/;
const SHARE_ID = /^[0-9a-f]{32}$/;
const KEY_BYTES = 32;
const SHARE_INFO = utf8('keepwell share v1');
const HEAD_FORMAT = 1;
const HEAD_KEY_ID = 16;
const NONCE = 12;

const B64URL_KEY = /^[A-Za-z0-9_-]{43}$/;

const aesKey = async (ikm: Uint8Array, info: string) => crypto.subtle.importKey('raw', await hkdf(ikm, info), 'AES-GCM', false, ['encrypt', 'decrypt']);

async function seal(key: CryptoKey, plain: Uint8Array, aad: Uint8Array<ArrayBuffer>): Promise<{ nonce: Uint8Array<ArrayBuffer>; sealed: Uint8Array<ArrayBuffer> }> {
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
  return { nonce, sealed: new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, key, new Uint8Array(plain))) };
}
async function open(key: CryptoKey, nonce: Uint8Array, sealed: Uint8Array, aad: Uint8Array<ArrayBuffer>): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(nonce), additionalData: aad }, key, new Uint8Array(sealed)));
  } catch {
    return null;
  }
}

function checkFileId(fileId: string): void {
  if (!FILE_ID.test(fileId)) throw new SyncError('invalid-name', `${JSON.stringify(fileId.slice(0, 40))} is not a file id (32 lowercase hex)`);
}
function checkFileKey(fileKey: Uint8Array): void {
  if (fileKey.length !== KEY_BYTES) throw new TypeError(`a file key is ${KEY_BYTES} bytes, not ${fileKey.length}`);
}


/** The account's sharing key pair, derived from the account key, so every paired device holds it and a rotation replaces it. */
export async function shareKeyOf(accountKey: Uint8Array): Promise<{ privateKey: CryptoKey; publicKey: string }> {
  const pair = await deriveKeyPair(await hkdf(accountKey, 'keepwell share v1 key'));
  return { privateKey: pair.privateKey, publicKey: b64url(pair.publicKey) };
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

// The recipient's key is in the associated data, so a server that moves an envelope to another recipient's share
// gets it refused.
const accountAad = (fileId: string, keyId: string, to: string) => fields('share', FORMAT, fileId, keyId, to);

/** The file key sealed to one account's sharing public key (HPKE base mode). */
export async function sealToAccount(o: { fileId: string; fileKey: Uint8Array; to: string; ephemeral?: CryptoKeyPair }): Promise<string> {
  checkFileId(o.fileId);
  checkFileKey(o.fileKey);
  if (!B64URL_KEY.test(o.to)) throw new TypeError('a sharing public key is 43 characters of base64url');
  const keyId = await fileKeyId(o.fileKey);
  const sender = await sealTo({ to: fromB64url(o.to), info: SHARE_INFO, ...(o.ephemeral ? { ephemeral: o.ephemeral } : {}) });
  const sealed = await sender.seal(o.fileKey, accountAad(o.fileId, keyId, o.to));
  return JSON.stringify({ format: FORMAT, kind: 'account', keyId, to: o.to, enc: b64url(sender.enc), sealed: b64url(sealed) });
}

/**
 * The file key in an account envelope, opened with whichever of `keys` it was sealed to (the current sharing key, or
 * one derived from a retired account key); null when none opens it or it is not one.
 */
export async function openFromAccount(o: { fileId: string; envelope: string; keys: readonly { privateKey: CryptoKey; publicKey: string }[] }): Promise<{ fileKey: Uint8Array; keyId: string } | null> {
  const e = parse(o.envelope);
  if (!e || e.format !== FORMAT || e.kind !== 'account' || !str(e.keyId) || !str(e.to) || !str(e.enc) || !str(e.sealed)) return null;
  const own = o.keys.find((k) => k.publicKey === e.to);
  if (!own) return null;
  let enc: Uint8Array;
  let sealed: Uint8Array;
  try {
    enc = fromB64url(e.enc);
    sealed = fromB64url(e.sealed);
  } catch {
    return null;
  }
  if (enc.length !== ENC_BYTES) return null;
  const ctx = await openFrom({ own: own.privateKey, enc, info: SHARE_INFO });
  const fileKey = await ctx?.open(sealed, accountAad(o.fileId, e.keyId, e.to));
  if (!fileKey || fileKey.length !== KEY_BYTES || (await fileKeyId(fileKey)) !== e.keyId) return null;
  return { fileKey, keyId: e.keyId };
}

const linkAad = (fileId: string, keyId: string) => fields('link', FORMAT, fileId, keyId);

/** The file key sealed under a link key, which only the link carries. */
export async function sealUnderLink(o: { fileId: string; fileKey: Uint8Array; linkKey: Uint8Array }): Promise<string> {
  checkFileId(o.fileId);
  checkFileKey(o.fileKey);
  checkFileKey(o.linkKey);
  const keyId = await fileKeyId(o.fileKey);
  const { nonce, sealed } = await seal(await aesKey(o.linkKey, 'keepwell link v1'), o.fileKey, linkAad(o.fileId, keyId));
  return JSON.stringify({ format: FORMAT, kind: 'link', keyId, nonce: b64url(nonce), sealed: b64url(sealed) });
}

/** The file key in a link envelope, or null when the link key does not open it. */
export async function openUnderLink(o: { fileId: string; envelope: string; linkKey: Uint8Array }): Promise<{ fileKey: Uint8Array; keyId: string } | null> {
  const e = parse(o.envelope);
  if (!e || e.format !== FORMAT || e.kind !== 'link' || !str(e.keyId) || !str(e.nonce) || !str(e.sealed) || o.linkKey.length !== KEY_BYTES) return null;
  let fileKey: Uint8Array | null;
  try {
    fileKey = await open(await aesKey(o.linkKey, 'keepwell link v1'), fromB64url(e.nonce), fromB64url(e.sealed), linkAad(o.fileId, e.keyId));
  } catch {
    return null;
  }
  if (!fileKey || fileKey.length !== KEY_BYTES || (await fileKeyId(fileKey)) !== e.keyId) return null;
  return { fileKey, keyId: e.keyId };
}

const ownerCopyAad = (fileId: string, account: string) => fields('owner copy', FORMAT, fileId, account);

/** A link key sealed for the owner under the account key, kept on the server so any of the owner's devices can re-seal the link. */
export async function sealOwnerCopy(o: { fileId: string; linkKey: Uint8Array; accountKey: Uint8Array }): Promise<string> {
  checkFileId(o.fileId);
  checkFileKey(o.linkKey);
  const account = await keyIdOf(o.accountKey);
  const { nonce, sealed } = await seal(await aesKey(o.accountKey, 'keepwell share v1 owner copy'), o.linkKey, ownerCopyAad(o.fileId, account));
  return JSON.stringify({ format: FORMAT, account, nonce: b64url(nonce), sealed: b64url(sealed) });
}

/** The link key in an owner copy, opened with whichever of `accountKeys` sealed it; null when none does. */
export async function openOwnerCopy(o: { fileId: string; copy: string; accountKeys: readonly Uint8Array[] }): Promise<Uint8Array | null> {
  const e = parse(o.copy);
  if (!e || e.format !== FORMAT || !str(e.account) || !str(e.nonce) || !str(e.sealed)) return null;
  for (const key of o.accountKeys) {
    if ((await keyIdOf(key)) !== e.account) continue;
    try {
      const linkKey = await open(await aesKey(key, 'keepwell share v1 owner copy'), fromB64url(e.nonce), fromB64url(e.sealed), ownerCopyAad(o.fileId, e.account));
      return linkKey?.length === KEY_BYTES ? linkKey : null;
    } catch {
      return null;
    }
  }
  return null;
}

// The share and recipient ids are bound in, so the server cannot move an approval to another share or point it at
// another account.
const recipientCopyAad = (o: { fileId: string; shareId: string; recipientId: string }, account: string) => fields('recipient copy', FORMAT, o.fileId, account, o.shareId, o.recipientId);

/**
 * The recipient's sharing key as the owner's device approved it, sealed under the account key and kept with the
 * share, so a re-seal goes only to that key and never to one the server lists later.
 */
export async function sealRecipientCopy(o: { fileId: string; shareId: string; recipientId: string; recipientKey: string; accountKey: Uint8Array }): Promise<string> {
  checkFileId(o.fileId);
  if (!B64URL_KEY.test(o.recipientKey)) throw new TypeError('a sharing public key is 43 characters of base64url');
  const account = await keyIdOf(o.accountKey);
  const { nonce, sealed } = await seal(await aesKey(o.accountKey, 'keepwell share v1 recipient copy'), utf8(o.recipientKey), recipientCopyAad(o, account));
  return JSON.stringify({ format: FORMAT, account, nonce: b64url(nonce), sealed: b64url(sealed) });
}

/** The recipient key in a recipient copy, opened with whichever of `accountKeys` sealed it; null when none does. */
export async function openRecipientCopy(o: { fileId: string; shareId: string; recipientId: string; copy: string; accountKeys: readonly Uint8Array[] }): Promise<string | null> {
  const e = parse(o.copy);
  if (!e || e.format !== FORMAT || !str(e.account) || !str(e.nonce) || !str(e.sealed)) return null;
  for (const key of o.accountKeys) {
    if ((await keyIdOf(key)) !== e.account) continue;
    try {
      const plain = await open(await aesKey(key, 'keepwell share v1 recipient copy'), fromB64url(e.nonce), fromB64url(e.sealed), recipientCopyAad(o, e.account));
      const recipientKey = plain ? fromUtf8(plain) : null;
      return recipientKey && B64URL_KEY.test(recipientKey) ? recipientKey : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Which version of a file is current, as `files/<fileId>/head` holds it. `counter` only goes up, and a device that
 * holds the file keeps the highest it saw and refuses an older head as `rolled-back`.
 * @public
 */
export interface SyncFileHead {
  /** The current version's id, 32 lowercase hex. */
  readonly version: string;
  /** The id of the file key the version is sealed under. */
  readonly keyId: string;
  /** Higher on every change of head. */
  readonly counter: number;
}

const headAad = (fileId: string, keyId: string) => fields('head', HEAD_FORMAT, fileId, keyId);

/** The head's bytes: a format byte and the key id in the clear, so a reader holding several keys picks the right one, then the sealed JSON. */
export async function sealHead(o: { fileId: string; fileKey: Uint8Array; version: string; counter: number }): Promise<Uint8Array<ArrayBuffer>> {
  checkFileId(o.fileId);
  checkFileKey(o.fileKey);
  if (!VERSION_ID.test(o.version)) throw new SyncError('invalid-name', 'a version id is 32 lowercase hex');
  if (!Number.isSafeInteger(o.counter) || o.counter < 0) throw new TypeError(`a head's counter is a whole number, not ${o.counter}`);
  const keyId = await fileKeyId(o.fileKey);
  const { nonce, sealed } = await seal(await aesKey(o.fileKey, 'keepwell file v1 head'), utf8(JSON.stringify({ version: o.version, counter: o.counter })), headAad(o.fileId, keyId));
  const out = new Uint8Array(1 + HEAD_KEY_ID + NONCE + sealed.length);
  out[0] = HEAD_FORMAT;
  out.set(fromHex(keyId), 1);
  out.set(nonce, 1 + HEAD_KEY_ID);
  out.set(sealed, 1 + HEAD_KEY_ID + NONCE);
  return out;
}

/** The key id a head was sealed under, read before opening it; null when the bytes are not a head. */
export function headKeyId(bytes: Uint8Array): string | null {
  return bytes[0] === HEAD_FORMAT && bytes.length > 1 + HEAD_KEY_ID + NONCE + 16 ? hex(bytes.subarray(1, 1 + HEAD_KEY_ID)) : null;
}

/** The head under `fileKey`, or null when it is sealed under another key or damaged. */
export async function openHead(o: { fileId: string; fileKey: Uint8Array; bytes: Uint8Array }): Promise<SyncFileHead | null> {
  const keyId = headKeyId(o.bytes);
  if (keyId === null || keyId !== (await fileKeyId(o.fileKey))) return null;
  const at = 1 + HEAD_KEY_ID;
  const plain = await open(await aesKey(o.fileKey, 'keepwell file v1 head'), o.bytes.subarray(at, at + NONCE), o.bytes.subarray(at + NONCE), headAad(o.fileId, keyId));
  const h = plain && parse(fromUtf8(plain));
  if (!h || !str(h.version) || !VERSION_ID.test(h.version) || typeof h.counter !== 'number' || !Number.isSafeInteger(h.counter) || h.counter < 0) return null;
  return { version: h.version, keyId, counter: h.counter };
}

/**
 * What a shared file is, for whoever is offered it to read before taking it: sealed under the file key beside the
 * file, at `files/<fileId>/card`.
 * @public
 */
export interface SyncShareCard {
  /**
   * The file's name: 1 to 255 bytes as UTF-8, with no `/` or `\`, no control character and no character that hides
   * or reorders text. Show it as text. It may still be a name a file system refuses or treats specially, such as
   * `CON` or one ending in a dot, so check it again before using it as a name on disk.
   */
  readonly name: string;
  /** The media type, such as `image/jpeg`; `application/octet-stream` when the sender gave none. It is the sender's claim. */
  readonly type: string;
  /** The file's size in bytes. */
  readonly size: number;
  /** What the sender calls themselves, up to 64 characters under the rules of `name`, or null. It is the sender's claim, not a checked identity. */
  readonly from: string | null;
}

const CARD_FORMAT = 1;
const CARD_NAME_MAX = 255;
const CARD_FROM_MAX = 64;
const CARD_MAX_BYTES = 4096;
export const MEDIA_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,62}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,62}$/;
// Nothing a person cannot see may sit in text they are shown and a file is saved under: controls, line breaks,
// halves of a character, and marks that reorder or hide text. The two joiners stay, since emoji and several scripts
// are written with them. Unassigned code points are let through: which ones those are changes with each runtime.
const HIDDEN = /[\p{Cc}\p{Cs}\p{Co}\p{Zl}\p{Zp}]|(?![\u200c\u200d])\p{Cf}/u;
export const cardName = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && utf8(v).length <= CARD_NAME_MAX && !HIDDEN.test(v) && !/[/\\]/.test(v) && v !== '.' && v !== '..';
/** Whether `v` is a name a person gives themselves or someone else, fit to show: 1 to 64 characters, none hidden. */
export const isPersonName = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && [...v].length <= CARD_FROM_MAX && !HIDDEN.test(v);
const cardFrom = (v: unknown): v is string | null => v === null || isPersonName(v);
const cardAad = (fileId: string, keyId: string) => fields('card', CARD_FORMAT, fileId, keyId);

/** A card's bytes: a format byte, a nonce, and the card's JSON sealed under the file key for this file. */
export async function sealShareCard(o: { fileId: string; fileKey: Uint8Array; card: SyncShareCard }): Promise<Uint8Array<ArrayBuffer>> {
  checkFileId(o.fileId);
  checkFileKey(o.fileKey);
  const { name, type, size, from } = o.card;
  if (!cardName(name)) throw new TypeError(`a shared file's name is 1 to ${CARD_NAME_MAX} bytes of text with no slash and no control or hidden character`);
  if (!MEDIA_TYPE.test(type)) throw new TypeError('a shared file\'s type is a media type such as image/jpeg');
  if (!Number.isSafeInteger(size) || size < 0) throw new TypeError(`a shared file's size is a whole number of bytes, not ${size}`);
  if (!cardFrom(from)) throw new TypeError(`a sender's name is 1 to ${CARD_FROM_MAX} characters with no control or hidden character, or null`);
  const { nonce, sealed } = await seal(await aesKey(o.fileKey, 'keepwell share v1 card'), utf8(JSON.stringify({ name, type, size, from })), cardAad(o.fileId, await fileKeyId(o.fileKey)));
  const out = new Uint8Array(1 + NONCE + sealed.length);
  out[0] = CARD_FORMAT;
  out.set(nonce, 1);
  out.set(sealed, 1 + NONCE);
  return out;
}

/**
 * The card under `fileKey`, or null when the bytes are damaged, sealed under another key or for another file, or
 * hold a card this build would not write. Rejects with `update-needed` for a card of a later format.
 */
export async function openShareCard(o: { fileId: string; fileKey: Uint8Array; bytes: Uint8Array }): Promise<SyncShareCard | null> {
  if (isNewer('share-card', o.bytes[0])) throw updateNeeded('share-card', o.bytes[0], `files/${o.fileId}/card`);
  if (o.bytes[0] !== CARD_FORMAT || o.bytes.length <= 1 + NONCE + 16 || o.bytes.length > CARD_MAX_BYTES) return null;
  const plain = await open(await aesKey(o.fileKey, 'keepwell share v1 card'), o.bytes.subarray(1, 1 + NONCE), o.bytes.subarray(1 + NONCE), cardAad(o.fileId, await fileKeyId(o.fileKey)));
  const c = plain && parse(fromUtf8(plain));
  if (!c || !cardName(c.name) || typeof c.type !== 'string' || !MEDIA_TYPE.test(c.type) || typeof c.size !== 'number' || !Number.isSafeInteger(c.size) || c.size < 0) return null;
  const from = c.from ?? null;
  if (!cardFrom(from)) return null;
  return { name: c.name, type: c.type, size: c.size, from };
}

export interface HeadDeps {
  /** The provider at the account folder, where Files live. */
  readonly provider: SyncProvider;
  readonly withToken: <T>(task: (token: string) => Promise<T>) => Promise<T>;
  readonly now: () => number;
  /** What this device has seen of each head. */
  readonly floors: FilesFloors;
}

/** The Sync calls that read and switch a file's head. */
export function headsOf({ provider, withToken, now, floors }: HeadDeps) {
  const nameOf = (fileId: string) => {
    checkFileId(fileId);
    return `files/${fileId}/head`;
  };
  // `floor` is read before the head, so one this device raised meanwhile by a write of its own is no rollback.
  const mustNotBeOlder = async (fileId: string, head: SyncFileHead, floor: number | undefined) => {
    if (floor !== undefined && head.counter < floor) throw rolledBack(`the head of ${fileId}`);
    await floors.note('head', fileId, head.counter);
    await floors.save();
  };
  return {
    async fileHead(fileId: string, fileKey: Uint8Array): Promise<SyncFileHead | null> {
      const name = nameOf(fileId);
      const floor = await floors.seen('head', fileId);
      const file = await withToken((token) => provider.read(token, name));
      if (!file) return null;
      const head = await openHead({ fileId, fileKey, bytes: file.bytes });
      if (!head && isNewer('file-head', file.bytes[0])) throw updateNeeded('file-head', file.bytes[0], nameOf(fileId));
      if (!head) throw new SyncError('unreadable', `the head of ${fileId} is damaged or under another key (${headKeyId(file.bytes) ?? 'none'})`);
      await mustNotBeOlder(fileId, head, floor);
      return head;
    },
    async setFileHead(fileId: string, fileKey: Uint8Array, version: string, previousKey?: Uint8Array): Promise<SyncFileHead> {
      const name = nameOf(fileId);
      const floor = await floors.seen('head', fileId);
      const file = await withToken((token) => provider.read(token, name));
      let before: SyncFileHead | null = null;
      for (const k of [fileKey, previousKey]) if (file && k && !before) before = await openHead({ fileId, fileKey: k, bytes: file.bytes });
      if (file && !before && isNewer('file-head', file.bytes[0])) throw updateNeeded('file-head', file.bytes[0], name);
      if (file && !before) throw new SyncError('unreadable', `the head of ${fileId} is under neither key given`);
      if (before) await mustNotBeOlder(fileId, before, floor);
      // Above the old counter, this device's floor and the writer's clock, so a device that never read the head still writes above it.
      const counter = Math.max((before?.counter ?? 0) + 1, ((await floors.seen('head', fileId)) ?? -1) + 1, Math.floor(now()));
      const bytes = await sealHead({ fileId, fileKey, version, counter });
      await withToken((token) => provider.write(token, name, bytes, file ? file.rev : null, now()));
      await floors.note('head', fileId, counter);
      await floors.save();
      return { version, keyId: await fileKeyId(fileKey), counter };
    },
    async fileCard(fileId: string, fileKey: Uint8Array): Promise<SyncShareCard | null> {
      checkFileId(fileId);
      const file = await withToken((token) => provider.read(token, `files/${fileId}/card`));
      return file && openShareCard({ fileId, fileKey, bytes: file.bytes });
    },
    async setFileCard(fileId: string, fileKey: Uint8Array, card: SyncShareCard): Promise<void> {
      const bytes = await sealShareCard({ fileId, fileKey, card });
      const name = `files/${fileId}/card`;
      const file = await withToken((token) => provider.read(token, name));
      await withToken((token) => provider.write(token, name, bytes, file ? file.rev : null, now()));
    },
  };
}

/** A share link: the base, the share id added to its path, and the link key after `#`, which no server sees. */
export function formatShareLink(base: string, shareId: string, linkKey: Uint8Array): string {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/?$/, '/')}${shareId}`;
  url.search = '';
  url.hash = b64url(linkKey);
  return url.href;
}

/**
 * The share id and link key a share link carries, and the nearby hint when there is one ("Nearby route" in SPEC.md);
 * null when it carries neither id nor key.
 */
export function parseShareLink(link: string): { shareId: string; linkKey: Uint8Array; nearby: string | null } | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  const shareId = url.pathname.split('/').at(-1) ?? '';
  const [key = '', nearby, ...rest] = url.hash.slice(1).split('.');
  if (!SHARE_ID.test(shareId) || !B64URL_KEY.test(key) || rest.length > 0 || (nearby !== undefined && !/^[A-Za-z0-9_-]+$/.test(nearby))) return null;
  return { shareId, linkKey: fromB64url(key), nearby: nearby ?? null };
}

/**
 * One share of a file, as its owner sees it.
 * @public
 */
export interface SyncShare {
  /** The server's id for the share, 32 lowercase hex. */
  readonly id: string;
  /** The shared file's id. */
  readonly fileId: string;
  /** `account` for one Tiamat account, `link` for anyone holding the link. */
  readonly kind: 'account' | 'link';
  /** The recipient's email for an account share; null for a link, and for an account with no email, such as a Linked devices one. */
  readonly recipientEmail: string | null;
  /** Epoch ms the share was made. */
  readonly createdAt: number;
  /** Epoch ms of its last re-seal. */
  readonly updatedAt: number;
  /** True when Tiamat took the share down under its copyright policy; it then serves nothing, and re-sealing does not lift it. */
  readonly blocked: boolean;
  /** Epoch ms the share stops working; null for one with no end. An ended share stays listed for a while, serving nothing. */
  readonly expiresAt: number | null;
  /** How many times a link may be opened; null for an account share. */
  readonly maxOpens: number | null;
  /** How many times a link has been opened by someone other than its owner. A link at its `maxOpens` opens for no one new. */
  readonly opens: number;
  /** Epoch ms someone it was shared with first reported the whole file arrived; null until then. */
  readonly receivedAt: number | null;
  /** True when the file is stored only for this share: Tiamat removes it when the share is revoked or after it ends. */
  readonly transit: boolean;
}

/**
 * A file someone shared, opened: its key, and a reader for its objects that goes through the share.
 * @public
 */
export interface SyncSharedFile {
  /** The share's id. */
  readonly shareId: string;
  /** The shared file's id. */
  readonly fileId: string;
  /** The file key the envelope held, for opening the file's head, index and chunks. Do not store it: the owner may move the file to a new key. */
  readonly fileKey: Uint8Array;
  /** The id of `fileKey`. A head naming another key id means the owner moved the file to a new key: open the share again. */
  readonly keyId: string;
  /** The owner's email for an account share, when the owner has one; null for a link. */
  readonly from: string | null;
  /** Epoch ms the share stops working; null for one with no end. */
  readonly expiresAt: number | null;
  /**
   * Reads one of the file's objects through the share, `name` being relative to `files/<fileId>/`, such as `head`.
   * Resolves null when there is no such object. Rejects with `not-shared` once the share is revoked or has ended
   * (status 410 for a link that ended), and with `taken-down` when Tiamat took it down.
   */
  read(name: string): Promise<Uint8Array | null>;
  /** Tells the owner the whole file arrived, so their list of shares shows it. Only the first call is recorded. */
  received(): Promise<void>;
  /**
   * The file's name, type, size and its sender's name, for showing before anything is downloaded; null when the
   * owner stored no card or it does not open under `fileKey`. Rejects as `read` does.
   */
  card(): Promise<SyncShareCard | null>;
  /**
   * Reports the share to the people who run the server, who cannot read the file and learn only from reports that
   * one should come down. `detail` is at most 500 characters. A link is reported with no sign-in sent; a share from
   * `inbox()` is reported signed in as its recipient, which the server needs to keep it. Resolves the same way
   * whether or not the share still exists or the report was kept, so it says nothing about either.
   */
  report(reason: SyncShareReportReason, detail?: string): Promise<void>;
}

/**
 * The reasons a share can be reported for, in the order an app would offer them.
 * @public
 */
export const SHARE_REPORT_REASONS = ['malware', 'illegal', 'copyright', 'abuse', 'other'] as const;
/**
 * One of {@link SHARE_REPORT_REASONS}.
 * @public
 */
export type SyncShareReportReason = (typeof SHARE_REPORT_REASONS)[number];
const REPORT_DETAIL_MAX = 500;

/** The body of a report, or a `TypeError` for a reason the server does not take or too much text. */
export function reportBody(reason: SyncShareReportReason, detail?: string): { reason: SyncShareReportReason; detail?: string } {
  if (!SHARE_REPORT_REASONS.includes(reason)) throw new TypeError(`a report's reason is one of ${SHARE_REPORT_REASONS.join(', ')}`);
  if (detail !== undefined && (typeof detail !== 'string' || detail.length > REPORT_DETAIL_MAX)) throw new TypeError(`what is added to a report is at most ${REPORT_DETAIL_MAX} characters`);
  return { reason, ...(detail ? { detail } : {}) };
}

/**
 * A file being shared by {@link SyncFileShares.shareFile}: everything needed to show its link at once, and the
 * upload still running behind it.
 * @public
 */
export interface SyncShareUpload {
  /** The new file's id. */
  readonly fileId: string;
  /** The new file's key. Keep it only to resume the upload or to move the file to a new key later. */
  readonly fileKey: Uint8Array;
  /** The version the upload is writing; with `fileId` and `fileKey` it resumes the upload through `Sync.uploadFileVersion`. */
  readonly version: string;
  /** The link share on the server. */
  readonly share: SyncShare;
  /**
   * The link to hand over or show as a QR code. It opens at once and shows the card, but the file's bytes reach a
   * reader only once `uploaded` has resolved, because a version's index is written last: until then
   * {@link downloadFile} waits, for `waitMs` at most, so give a reader of a large file a `waitMs` to match.
   */
  readonly link: string;
  /** The card stored beside the file. */
  readonly card: SyncShareCard;
  /** The head written for `version`, for serving the file nearby with {@link nearbyShare}. */
  readonly head: SyncFileHead;
  /** The chunk size the upload uses. */
  readonly chunkBytes: number;
  /** Resolves when every chunk is stored, and rejects as `Sync.uploadFileVersion` does. The link stays; revoke it if the file will not be finished. */
  readonly uploaded: Promise<SyncFileVersion>;
}

/**
 * Options for {@link fileShares} and {@link openShareLink}.
 * @public
 */
export interface SyncFileSharesOptions extends SyncRequestOptions {
  /** The account server's origin, default `https://account.trytiamat.com`. */
  readonly origin?: string;
  /** Replaces the global `fetch`, for tests. */
  readonly fetch?: typeof fetch;
  /** Where share links point, such as `https://trytiamat.com/s/`. Needed only to make or show a link. */
  readonly linkBase?: string;
}

/**
 * A safety code to compare with a person, from {@link SyncFileShares.safetyCode} or
 * {@link SyncFileShares.keyChangeSafetyCode}. Both people see the same `code` when each device holds the other's real
 * sharing key; when the codes differ, someone between them handed over a key of their own.
 * @public
 */
export interface SyncSafetyCode {
  /** The person's email, trimmed and in lowercase. */
  readonly email: string;
  /** 60 digits in 12 groups of five, separated by single spaces, such as `"19896 56652 89711 42431 13353 29651 69207 07134 80072 66512 41361 36167"`. Show it in a fixed-width font. */
  readonly code: string;
  /** The person's key the code was made with: the pinned one, or for a key change the offered one. */
  readonly theirs: SyncShareKey;
  /** This account's own sharing public key the code was made with. */
  readonly mine: string;
  /**
   * When this account marked this very code checked ({@link SyncFileShares.markSafetyCodeChecked}), in epoch ms; null
   * when it never did, for a key change, and once either person's key has changed since.
   */
  readonly checkedAt: number | null;
}

/**
 * The calls for sharing files from, and opening files shared with, one Tiamat account.
 * @public
 */
export interface SyncFileShares {
  /**
   * Publishes this account's sharing key, so others can share files with it. `inbox` and the share calls do it too,
   * so an app needs it only to be findable before either, such as right after pairing or after a rotation.
   */
  publishKey(): Promise<void>;
  /**
   * Shares a file with the Tiamat account that has `email`. Rejects with `not-shared` when no account has that email
   * or it has never published a sharing key; say "they need to open Tiamat once" rather than whether the address exists.
   * The first share to an email pins the key the account server gives for it, for every device of this account; a
   * later share to it that gets another key rejects with `key-changed` and seals nothing (see {@link SyncFileShares.acceptNewKey}).
   * Rejects with `rolled-back` when the store dropped or handed back an older copy of the pins than this device has seen.
   */
  shareWithAccount(options: { fileId: string; fileKey: Uint8Array; email: string }): Promise<SyncShare>;
  /**
   * Pins `change.offered` for `change.email` in place of `change.pinned`, from a `key-changed` {@link SyncError}'s
   * `keyChange`. Call it only once the user has confirmed with the person, by some way other than Tiamat, that their
   * key changed; the next share to that email then seals to the new key, and shared collections invite with it too.
   * Resolves at once when that key is already pinned. Rejects with `conflict` when the pin is no longer
   * `change.pinned`, such as when another device accepted a different key meanwhile: share again to see the change.
   */
  acceptNewKey(change: SyncKeyChange): Promise<void>;
  /**
   * The safety code for this account and the person with `email`, made from this account's current sharing key and
   * the key pinned for them, so it needs no network once a pin exists; the person's own app shows the same code for
   * this account. With no pin yet, it looks the person up and pins their key as a first share would, and rejects
   * with `not-shared` as `shareWithAccount` does. Rejects with `rolled-back` and `unreadable` as reading the pins does.
   */
  safetyCode(email: string): Promise<SyncSafetyCode>;
  /**
   * The safety code made with the key in a `key-changed` error's `keyChange` rather than the pinned one, so the user
   * can compare it with the person before {@link SyncFileShares.acceptNewKey}. Pins nothing and reads no network.
   */
  keyChangeSafetyCode(change: SyncKeyChange): Promise<SyncSafetyCode>;
  /**
   * Notes, for every device of this account, that the user compared `code` with the person and it matched, so later
   * `safetyCode` calls carry `checkedAt`. Call it after `acceptNewKey` for a key change's code. Rejects with
   * `conflict`, and marks nothing, when the pinned key or this account's own key is no longer the one in `code`.
   */
  markSafetyCodeChecked(code: SyncSafetyCode): Promise<void>;
  /**
   * Makes a link anyone holding it can open, until `expiresAt` (epoch ms, at most 30 days ahead; 7 days from now when
   * absent) and at most `maxOpens` times (20 when absent, 100 at most). `transit` says the file is stored only for
   * this share, so Tiamat removes it when the link is revoked or after it ends. Rejects with `http`: status 403 while
   * Tiamat does not allow links yet or the account has no email, 429 when the account has too many links working or
   * made too many today, 400 for an end or a number Tiamat does not take.
   */
  createLink(options: { fileId: string; fileKey: Uint8Array; expiresAt?: number; maxOpens?: number; transit?: boolean }): Promise<{ share: SyncShare; link: string }>;
  /**
   * Shares `source` in one call: makes a new file with its own key, a link to it, its card and its head, and
   * resolves as soon as the link can be shown, while the upload goes on (`uploaded`). The file is stored only for
   * this share unless `keep` is true, so Tiamat removes it when the link is revoked or after it ends. `name` is the
   * file's name with no folder; `type` its media type; `from` what the sender calls themselves. `expiresAt` and
   * `maxOpens` are as for `createLink`, and so are the rejections, before anything is stored. `signal` stops the
   * upload. A source of unknown content type and any size works; nothing of it is read before the link exists.
   */
  shareFile(
    source: SyncFileSource,
    options: { name: string; type?: string; from?: string | null; expiresAt?: number; maxOpens?: number; keep?: boolean; chunkBytes?: number; onProgress?: (progress: SyncFileProgress) => void; signal?: AbortSignal },
  ): Promise<SyncShareUpload>;
  /** The link of a link share again, from any of the owner's devices; null when this account key cannot open its copy. */
  linkOf(shareId: string): Promise<string | null>;
  /** The account's shares, of one file or of all. */
  list(fileId?: string): Promise<SyncShare[]>;
  /**
   * Revokes a share: the server stops serving it at once. Whoever opened it keeps what they already downloaded and the
   * file key; move the file to a new key and call {@link SyncFileShares.reseal} so nothing written after opens with it.
   */
  revoke(shareId: string): Promise<void>;
  /**
   * Seals a file's new key into every remaining share of it, after uploading the file under that key and before
   * switching its head. Resolves the ids re-sealed and those that could not be: an account share whose recipient has no
   * sharing key now or a key other than the one this account approved when sharing, or a link whose copy no key on
   * this device opens. Those keep the old key; revoke them.
   */
  reseal(options: { fileId: string; fileKey: Uint8Array }): Promise<{ resealed: string[]; failed: string[] }>;
  /**
   * The files shared with this account that open with its sharing key, current or retired, newest share last. An
   * envelope that opens with neither is left out and its share id passed to `onUnreadable`.
   */
  inbox(onUnreadable?: (shareId: string) => void): Promise<SyncSharedFile[]>;
  /**
   * Moves a file to a new key after a revoke, so the revoked holder's key opens nothing written from now on: uploads
   * the current version again under a new key, hands the new key to `onNewKey` (store it with the file, it replaces
   * `fileKey`; this waits for it), re-seals every remaining share, switches the head, then removes the old version.
   * If it stops part way, run it again with the key the head is under: `fileKey` before the head switched, the key
   * `onNewKey` stored after (`Sync.fileHead` tells which, by rejecting the other). A share listed in `failed` still holds the old key and
   * reads nothing once the old version is gone, so revoke it. Rejects with `unreadable` when the head is not under
   * `fileKey`, or the file has no head.
   */
  moveToNewKey(options: { fileId: string; fileKey: Uint8Array; onNewKey: (fileKey: Uint8Array) => Promise<void> }): Promise<{ fileKey: Uint8Array; version: string; failed: string[] }>;
}

interface ServerShare {
  id: string;
  fileId: string;
  kind: 'account' | 'link';
  recipientId?: string | null;
  recipientEmail?: string | null;
  recipientPublicKey?: string | null;
  envelope: string;
  ownerCopy?: string | null;
  createdAt: number;
  updatedAt: number;
  blocked?: boolean;
  expiresAt?: number | null;
  maxOpens?: number | null;
  opens?: number;
  receivedAt?: number | null;
  transit?: boolean;
}

const toShare = (s: ServerShare): SyncShare => ({
  id: s.id,
  fileId: s.fileId,
  kind: s.kind,
  recipientEmail: s.recipientEmail ?? null,
  createdAt: s.createdAt,
  updatedAt: s.updatedAt,
  blocked: s.blocked === true,
  expiresAt: s.expiresAt ?? null,
  maxOpens: s.maxOpens ?? null,
  opens: s.opens ?? 0,
  receivedAt: s.receivedAt ?? null,
  transit: s.transit === true,
});

function checkShareId(shareId: string): void {
  if (!SHARE_ID.test(shareId)) throw new SyncError('invalid-name', 'a share id is 32 lowercase hex');
}

const TAKEN_DOWN = () => new SyncError('taken-down', 'Tiamat took this share down under its copyright policy', 451);
const ENDED = () => new SyncError('not-shared', 'this link has ended', 410);

/** Runs a task with an access token for the account server. */
export type Signed = <T>(task: (token: string) => Promise<T>) => Promise<T>;

/** The open side of one share, signed in (`signed`) for an account share or not for a link. */
function shareAccess(call: Call, origin: string, shareId: string, fileId: string, fileKey: Uint8Array, signed: Signed | null): Pick<SyncSharedFile, 'read' | 'received' | 'card' | 'report'> {
  const ask = (url: string, init: RequestInit & { headers?: Record<string, string> }, handled: readonly number[] = []) =>
    signed ? signed((token) => call(url, { ...init, headers: { ...init.headers, ...bearer(token) } }, handled)) : call(url, init, handled);
  const read: SyncSharedFile['read'] = async (name) => {
    // The server refuses these too, with an answer that reads as a share that may be gone.
    if (name.split('/').some((part) => part === '' || part === '.' || part === '..')) throw new SyncError('invalid-name', `${JSON.stringify(name.slice(0, 40))} is not a name inside a file`);
    const res = await ask(`${origin}/v1/shares/${shareId}/o/${encodeURIComponent(`files/${fileId}/${name}`)}`, {}, [404, 410, 451]);
    if (res.status === 451) throw TAKEN_DOWN();
    if (res.status === 410) throw ENDED();
    if (res.status === 404) {
      const said = (await res.json().catch(() => null)) as { error?: unknown } | null;
      if (said?.error === 'no_object') return null;
      // A server that does not tell a missing object from a revoked share answers both alike; the share itself says which.
      const share = await ask(`${origin}/v1/shares/${shareId}`, {}, [404, 410, 451]);
      if (share.status === 451) throw TAKEN_DOWN();
      if (share.status === 410) throw ENDED();
      if (share.status === 404) throw new SyncError('not-shared', 'this share was revoked', 404);
      return null;
    }
    return new Uint8Array(await res.arrayBuffer());
  };
  return {
    read,
    async card() {
      const bytes = await read('card');
      return bytes && openShareCard({ fileId, fileKey, bytes });
    },
    async received() {
      // Already ended, revoked or taken down: there is no one left to tell.
      await ask(`${origin}/v1/shares/${shareId}/received`, { method: 'POST' }, [404, 410, 451]);
    },
    async report(reason, detail) {
      const body = JSON.stringify(reportBody(reason, detail));
      await ask(`${origin}/v1/shares/${shareId}/report`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    },
  };
}

/**
 * Runs a call to the account server with the sync's access token. The sync's own token access, where there is one,
 * proves this device to a locked store that refuses the sign-in and asks again. A credential-only provider's token is
 * never a bearer token for anything else, so it goes through `accessToken`'s refusal.
 */
export function signedBy(sync: Sync): Signed {
  const own = (() => {
    try {
      const i = internalsOf(sync);
      return i.provider.credentialOnly ? null : i.withToken;
    } catch {
      return null;
    }
  })();
  return own ?? (async (task) => task(await sync.accessToken()));
}

/**
 * Sharing for the files of one Tiamat account. `sync` is a paired sync over {@link tiamat}: its access token signs
 * the server calls, and its account key derives the sharing key, so every paired device can share and open shares.
 * Only files stored on Tiamat Drive can be shared, since the server serves a share from the owner's store. SPEC.md
 * "Sharing files" is the format.
 * @public
 */
export function fileShares(sync: Sync, options: SyncFileSharesOptions = {}): SyncFileShares {
  const { origin = ORIGIN, fetch: fetchFn = (...a) => fetch(...a), linkBase, ...request } = options;
  const call = lockAware(caller(fetchFn, request));
  const withToken = signedBy(sync);
  const json = (method: string, path: string, body?: unknown, handled: readonly number[] = []) =>
    withToken((token) => call(`${origin}${path}`, { method, headers: { ...bearer(token), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, handled));
  const needBase = (): string => {
    if (!linkBase) throw new TypeError('fileShares needs `linkBase` to make or show a link');
    return linkBase;
  };
  // Retired keys open what was sealed before a rotation; a missing or altered retired-keys file only loses those.
  const accountKeys = async (): Promise<Uint8Array[]> => {
    const current = await sync.accountKey();
    const retired = await sync.retiredKeys().then(
      (r) => r.keys.map((k) => k.accountKey),
      () => [],
    );
    return [current, ...retired.reverse()];
  };
  const publishKey = async () => {
    const { publicKey } = await shareKeyOf(await sync.accountKey());
    const res = await json('GET', '/v1/share-key', undefined, [404]);
    if (res.status === 200 && ((await res.json()) as { publicKey?: unknown }).publicKey === publicKey) return;
    await json('PUT', '/v1/share-key', { publicKey });
  };
  const listRaw = async (fileId?: string): Promise<ServerShare[]> => {
    if (fileId !== undefined) checkFileId(fileId);
    const res = await json('GET', fileId === undefined ? '/v1/shares' : `/v1/shares?fileId=${fileId}`);
    return ((await res.json()) as { shares: ServerShare[] }).shares;
  };
  const created = async (body: Record<string, unknown>): Promise<SyncShare> => {
    const res = await json('POST', '/v1/shares', body);
    const { id } = (await res.json()) as { id: string };
    const share = (await listRaw(body.fileId as string)).find((s) => s.id === id);
    if (!share) throw new SyncError('http', 'Tiamat lost a share it had just made');
    return toShare(share);
  };

  const lookUp = async (email: string): Promise<{ accountId: string; publicKey: string }> => {
    const found = await json('POST', '/v1/share-key/lookup', { email }, [404]);
    if (found.status === 404) throw new SyncError('not-shared', 'no Tiamat account with that email has turned on sharing', 404);
    return (await found.json()) as { accountId: string; publicKey: string };
  };
  const ownKey = async () => (await shareKeyOf(await sync.accountKey())).publicKey;
  const codeOf = (email: string, theirs: SyncShareKey, mine: string, checkedAt: number | null): SyncSafetyCode => ({
    email: pinEmail(email),
    code: sharingSafetyCode(mine, theirs.publicKey),
    theirs: { account: theirs.account, publicKey: theirs.publicKey },
    mine,
    checkedAt,
  });

  const api: SyncFileShares = {
    publishKey,
    async shareWithAccount({ fileId, fileKey, email }) {
      checkFileId(fileId);
      checkFileKey(fileKey);
      await publishKey();
      const { accountId, publicKey } = await lookUp(email);
      await holdToPin(sync, email, { account: accountId, publicKey });
      const envelope = await sealToAccount({ fileId, fileKey, to: publicKey });
      const share = await created({ fileId, kind: 'account', recipientId: accountId, envelope });
      // The copy names the share's id, which exists only now. Until it is stored, a re-seal reports the share.
      const ownerCopy = await sealRecipientCopy({ fileId, shareId: share.id, recipientId: accountId, recipientKey: publicKey, accountKey: await sync.accountKey() });
      await json('PUT', `/v1/shares/${share.id}`, { envelope, ownerCopy });
      return share;
    },
    acceptNewKey: (change) => acceptKeyChange(sync, change),
    async safetyCode(email) {
      let pin = await pinnedKey(sync, email);
      if (!pin) {
        await publishKey();
        const { accountId, publicKey } = await lookUp(email);
        await holdToPin(sync, email, { account: accountId, publicKey });
        pin = await pinnedKey(sync, email);
        if (!pin) throw new SyncError('conflict', 'the pin for this email was taken away while it was being made');
      }
      const mine = await ownKey();
      return codeOf(email, pin.key, mine, pin.checked?.mine === mine ? pin.checked.at : null);
    },
    async keyChangeSafetyCode(change) {
      return codeOf(change.email, change.offered, await ownKey(), null);
    },
    async markSafetyCodeChecked(code) {
      if ((await ownKey()) !== code.mine) throw new SyncError('conflict', 'this account\'s sharing key changed since this code was made; show the code again');
      await markPinChecked(sync, code.email, code.theirs, code.mine);
    },
    async createLink({ fileId, fileKey, expiresAt, maxOpens, transit }) {
      const base = needBase();
      checkFileId(fileId);
      checkFileKey(fileKey);
      const linkKey = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
      const share = await created({
        fileId,
        kind: 'link',
        envelope: await sealUnderLink({ fileId, fileKey, linkKey }),
        ownerCopy: await sealOwnerCopy({ fileId, linkKey, accountKey: await sync.accountKey() }),
        ...(expiresAt === undefined ? {} : { expiresAt }),
        ...(maxOpens === undefined ? {} : { maxOpens }),
        ...(transit ? { transit: true } : {}),
      });
      return { share, link: formatShareLink(base, share.id, linkKey) };
    },
    async shareFile(source, { name, type = 'application/octet-stream', from = null, expiresAt, maxOpens, keep = false, chunkBytes, onProgress, signal }) {
      const fileId = hex(crypto.getRandomValues(new Uint8Array(16)));
      const version = hex(crypto.getRandomValues(new Uint8Array(16)));
      const fileKey = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
      const card: SyncShareCard = { name, type, size: source instanceof Uint8Array ? source.length : source.size, from };
      // Sealed first, so a name or type that cannot go on a card is refused before the server is asked for a link.
      await sealShareCard({ fileId, fileKey, card });
      signal?.throwIfAborted();
      // The link first: the server's refusals (links off, too many links) then leave nothing stored.
      let head: SyncFileHead;
      const { share, link } = await api.createLink({ fileId, fileKey, ...(expiresAt === undefined ? {} : { expiresAt }), ...(maxOpens === undefined ? {} : { maxOpens }), transit: !keep });
      try {
        await sync.setFileCard(fileId, fileKey, card);
        // The head names the version before its chunks exist, so whoever opens the link starts waiting for them at once.
        head = await sync.setFileHead(fileId, fileKey, version);
        // An abort while the link was being made must not leave a link to a file that will never be uploaded.
        signal?.throwIfAborted();
      } catch (e) {
        // A link to a file with no head opens nothing, so it is taken back; the first failure is the one reported.
        await api.revoke(share.id).catch(() => {});
        throw e;
      }
      const uploaded = sync.uploadFileVersion(fileId, fileKey, source, { version, ...(chunkBytes === undefined ? {} : { chunkBytes }), ...(onProgress ? { onProgress } : {}), ...(signal ? { signal } : {}) });
      // A caller that only shows the link never awaits the upload; its failure must not count as unhandled.
      uploaded.catch(() => {});
      return { fileId, fileKey, version, share, link, card, head, chunkBytes: chunkBytes ?? SYNC_FILE_CHUNK_BYTES, uploaded };
    },
    async linkOf(shareId) {
      const base = needBase();
      checkShareId(shareId);
      const share = (await listRaw()).find((s) => s.id === shareId);
      if (share?.kind !== 'link' || !share.ownerCopy) return null;
      const linkKey = await openOwnerCopy({ fileId: share.fileId, copy: share.ownerCopy, accountKeys: await accountKeys() });
      return linkKey ? formatShareLink(base, shareId, linkKey) : null;
    },
    list: async (fileId) => (await listRaw(fileId)).map(toShare),
    async revoke(shareId) {
      checkShareId(shareId);
      // 404: already revoked.
      await json('DELETE', `/v1/shares/${shareId}`, undefined, [404]);
    },
    async reseal({ fileId, fileKey }) {
      checkFileKey(fileKey);
      const shares = await listRaw(fileId);
      const keys = await accountKeys();
      const current = keys[0] as Uint8Array;
      const resealed: string[] = [];
      const failed: string[] = [];
      for (const s of shares) {
        let body: Record<string, string> | null = null;
        if (s.kind === 'account' && s.ownerCopy && s.recipientId) {
          const approved = await openRecipientCopy({ fileId, shareId: s.id, recipientId: s.recipientId, copy: s.ownerCopy, accountKeys: keys });
          // A key the server lists now but this account never approved could be the server's own; that share is
          // reported rather than sealed to, and the owner shares again if the friend really changed keys.
          if (approved && approved === s.recipientPublicKey) {
            body = { envelope: await sealToAccount({ fileId, fileKey, to: approved }), ownerCopy: await sealRecipientCopy({ fileId, shareId: s.id, recipientId: s.recipientId, recipientKey: approved, accountKey: current }) };
          }
        } else if (s.kind === 'link' && s.ownerCopy) {
          const linkKey = await openOwnerCopy({ fileId, copy: s.ownerCopy, accountKeys: keys });
          // The copy moves to the current account key, so a later reseal does not depend on a retired one.
          if (linkKey) body = { envelope: await sealUnderLink({ fileId, fileKey, linkKey }), ownerCopy: await sealOwnerCopy({ fileId, linkKey, accountKey: current }) };
        }
        if (!body) {
          failed.push(s.id);
          continue;
        }
        const res = await json('PUT', `/v1/shares/${s.id}`, body, [404]);
        // 404: revoked meanwhile, which is what a re-seal would have been for.
        if (res.status !== 404) resealed.push(s.id);
      }
      return { resealed, failed };
    },
    async inbox(onUnreadable) {
      await publishKey();
      const keys = await Promise.all((await accountKeys()).map(shareKeyOf));
      const res = await json('GET', '/v1/shares/inbox');
      const shares = ((await res.json()) as { shares: { id: string; fileId: string; ownerEmail: string | null; envelope: string; expiresAt?: number | null }[] }).shares;
      const out: SyncSharedFile[] = [];
      for (const s of shares) {
        const opened = FILE_ID.test(s.fileId) ? await openFromAccount({ fileId: s.fileId, envelope: s.envelope, keys }) : null;
        if (!opened) {
          onUnreadable?.(s.id);
          continue;
        }
        out.push({ shareId: s.id, fileId: s.fileId, fileKey: opened.fileKey, keyId: opened.keyId, from: s.ownerEmail ?? null, expiresAt: s.expiresAt ?? null, ...shareAccess(call, origin, s.id, s.fileId, opened.fileKey, withToken) });
      }
      return out;
    },
    async moveToNewKey({ fileId, fileKey, onNewKey }) {
      checkFileId(fileId);
      checkFileKey(fileKey);
      const head = await sync.fileHead(fileId, fileKey);
      if (!head) throw new SyncError('unreadable', `${fileId} has no head to move`);
      const info = await sync.fileVersionInfo(fileId, fileKey, head.version);
      if (!info) throw new SyncError('unreadable', `version ${head.version} of ${fileId} has no index`);
      // Read a chunk at a time with the old chunking, so each piece fetches one stored chunk and no file is held whole.
      const source = {
        size: info.size,
        read: async (start: number, end: number) => {
          const bytes = await sync.readFileVersion(fileId, fileKey, head.version, { start, end });
          if (!bytes) throw new SyncError('unreadable', `version ${head.version} of ${fileId} lost its index`);
          return bytes;
        },
      };
      // Read before anything moves, so a card that cannot be read stops the move while the old key still opens everything.
      const card = await sync.fileCard(fileId, fileKey);
      const newKey = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
      const uploaded = await sync.uploadFileVersion(fileId, newKey, source, { chunkBytes: info.chunkBytes });
      // The app keeps the file's key; losing the new one after the head moves would lose the file.
      await onNewKey(newKey);
      const { failed } = await api.reseal({ fileId, fileKey: newKey });
      await sync.setFileHead(fileId, newKey, uploaded.version, fileKey);
      // After the head, so a reader still on the old key keeps its card until the head sends it to the new one.
      if (card) await sync.setFileCard(fileId, newKey, card);
      await sync.removeFileVersion(fileId, head.version);
      return { fileKey: newKey, version: uploaded.version, failed };
    },
  };
  return api;
}

/**
 * Opens a share link with no sign-in: fetches the share's envelope and opens it with the key after `#`. Each call
 * uses one of the link's opens. Rejects with `invalid-name` for a link that carries no share, `not-shared` when the
 * share was revoked, has ended or has no opens left (status 410 for the last two) or the link's key does not open
 * it, and `taken-down` when Tiamat took it down.
 * @public
 */
export async function openShareLink(link: string, options: Omit<SyncFileSharesOptions, 'linkBase'> = {}): Promise<SyncSharedFile> {
  const parsed = parseShareLink(link);
  if (!parsed) throw new SyncError('invalid-name', 'this is not a Tiamat share link');
  const { origin = ORIGIN, fetch: fetchFn = (...a) => fetch(...a), ...request } = options;
  const call = caller(fetchFn, request);
  const res = await call(`${origin}/v1/shares/${parsed.shareId}`, { headers: {} }, [404, 410, 451]);
  if (res.status === 451) throw TAKEN_DOWN();
  if (res.status === 410) throw ENDED();
  if (res.status === 404) throw new SyncError('not-shared', 'this link was revoked, or never was one', 404);
  const share = (await res.json()) as { fileId?: unknown; kind?: unknown; envelope?: unknown; expiresAt?: unknown };
  if (typeof share.fileId !== 'string' || !FILE_ID.test(share.fileId) || share.kind !== 'link' || typeof share.envelope !== 'string') throw new SyncError('not-shared', 'this link does not open a file');
  const opened = await openUnderLink({ fileId: share.fileId, envelope: share.envelope, linkKey: parsed.linkKey });
  if (!opened) throw new SyncError('not-shared', "this link's key does not open its file");
  return { shareId: parsed.shareId, fileId: share.fileId, fileKey: opened.fileKey, keyId: opened.keyId, from: null, expiresAt: typeof share.expiresAt === 'number' ? share.expiresAt : null, ...shareAccess(call, origin, parsed.shareId, share.fileId, opened.fileKey, null) };
}
