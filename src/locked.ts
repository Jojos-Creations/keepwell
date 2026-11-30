/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Locked spaces: one document whose content opens only with the vault key, and whose name opens on any paired device. */
import { b64url, fields, fromB64url, fromUtf8, hkdf, sha256, utf8 } from './bytes.js';
import { keyIdOf, type SyncRetiredKey, type SyncRetiredKeys } from './account.js';
import { vaultIdOf } from './vault.js';
import { isRetired } from './retiredIds.js';
import { isNewer, updateNeeded } from './formats.js';
import { SyncError } from './types.js';

// "KWL" and the envelope version.
const MAGIC = new Uint8Array([0x4b, 0x57, 0x4c, 0x01]);
// Names and bodies are padded to a multiple of these before sealing, so the folder cannot read a name's length or
// see a small edit in a body's size.
const NAME_BLOCK = 32;
const BODY_BLOCK = 4096;

/**
 * An unlocked space, held in memory only. `sealLockedSpace` uses it to write new content without the PIN again.
 * @public
 */
export interface SyncLockedSpace {
  /** The app's id for the space, bound into every part of the file. */
  readonly spaceId: string;
  /** The version of the last file read or written; the next seal writes one more. */
  readonly version: number;
  /** The key for this space's streams (history, sessions): pass it as a stream's `key`. */
  readonly streamKey: Uint8Array;
}

/**
 * What a paired device reads from a locked space without its PIN.
 * @public
 */
export interface SyncLockedCard {
  /** The app's id for the space. */
  readonly spaceId: string;
  /** Goes up by one on every save; lower than one this device saw before means the file was rolled back. */
  readonly version: number;
  /** The numbers the app chose to leave readable, such as a panel count and a size. Visible to anyone with the folder. */
  readonly card: Readonly<Record<string, number>>;
  /** The space's name, encrypted in the folder. */
  readonly name: string;
  /** The key for this space's streams. */
  readonly streamKey: Uint8Array;
  /** True when `version` is below the `seenVersion` passed in. */
  readonly rolledBack: boolean;
  /**
   * True when the space opened under a retired key: a revoked device may still read it, so re-key it with
   * {@link rekeyLockedSpace} before saving it again, and write its streams under the new `streamKey`.
   */
  readonly retired: boolean;
}

interface Box {
  nonce: string;
  sealed: string;
}
interface Header {
  format: 1;
  manifest: string;
  keyId: string;
  vaultId: string;
  space: Box;
  content: Box;
  name: Box;
  body: { nonce: string };
}
interface Manifest {
  format: 1;
  spaceId: string;
  version: number;
  card: Record<string, number>;
}

type Space = SyncLockedSpace & {
  readonly keyId: string;
  readonly vaultId: string;
  readonly spaceSecret: Uint8Array<ArrayBuffer>;
  readonly contentKey: Uint8Array<ArrayBuffer>;
  readonly wrapped: Pick<Header, 'space' | 'content'>;
  readonly retired: boolean;
};
const inner = new WeakMap<SyncLockedSpace, Space>();
const own = (space: SyncLockedSpace): Space => {
  const s = inner.get(space);
  if (!s) throw new TypeError('not a space made by createLockedSpace or unlockLockedSpace');
  return s;
};

const unreadable = (why: string) => new SyncError('unreadable', `locked space: ${why}`);

async function seal(key: Uint8Array<ArrayBuffer>, plain: Uint8Array, aad: Uint8Array<ArrayBuffer>, nonce: Uint8Array<ArrayBuffer>): Promise<Box> {
  const k = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, k, new Uint8Array(plain)));
  return { nonce: b64url(nonce), sealed: b64url(sealed) };
}
async function open(key: Uint8Array<ArrayBuffer>, box: Box, aad: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const k = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(box.nonce), additionalData: aad }, k, fromB64url(box.sealed)));
  } catch {
    return null;
  }
}

const spaceAad = (spaceId: string) => utf8(`keepwell locked v1 space\n${spaceId}`);
const contentAad = (spaceId: string, vaultId: string) => utf8(`keepwell locked v1 content\n${spaceId}\n${vaultId}`);
const wrapKey = (accountKey: Uint8Array) => hkdf(accountKey, 'keepwell locked v1 space');
const nameKey = (spaceSecret: Uint8Array) => hkdf(spaceSecret, 'keepwell locked v1 name');
const streamKeyOf = (spaceSecret: Uint8Array) => hkdf(spaceSecret, 'keepwell locked v1 stream');
// The vault key alone opens nothing: the space secret, which needs the account key, is mixed in.
const contentWrapKey = (vaultKey: Uint8Array, spaceSecret: Uint8Array) => hkdf(vaultKey, 'keepwell locked v1 content', spaceSecret);

// ISO/IEC 7816-4 padding: a 0x80 marker, then zeros to the block.
const pad = (raw: Uint8Array, block: number): Uint8Array => {
  const out = new Uint8Array(Math.ceil((raw.length + 1) / block) * block);
  out.set(raw);
  out[raw.length] = 0x80;
  return out;
};
const unpad = (padded: Uint8Array, block: number): Uint8Array | null => {
  if (padded.length === 0 || padded.length % block !== 0) return null;
  let end = padded.length - 1;
  while (end > 0 && padded[end] === 0) end--;
  return padded[end] === 0x80 ? padded.slice(0, end) : null;
};
// The name is opened first on every paired device, so binding the whole header to it makes any edit fail there,
// before a wrap is trusted.
const nameAad = (h: Pick<Header, 'format' | 'manifest' | 'keyId' | 'vaultId' | 'space' | 'content'>) =>
  fields('keepwell locked v1 name', h.format, h.manifest, h.keyId, h.vaultId, h.space.nonce, h.space.sealed, h.content.nonce, h.content.sealed);

const checkSpaceId = (spaceId: string) => {
  if (spaceId === '' || spaceId.length > 128) throw new TypeError('a space id is 1 to 128 characters');
};
const keysOf = (...keys: Uint8Array[]) => {
  for (const k of keys) if (k.length !== 32) throw new TypeError(`an account or vault key is 32 bytes, not ${k.length}`);
};

async function make(fields: Omit<Space, 'streamKey'>): Promise<SyncLockedSpace> {
  const space: Space = { ...fields, streamKey: await streamKeyOf(fields.spaceSecret) };
  const handle: SyncLockedSpace = Object.freeze({ spaceId: space.spaceId, version: space.version, streamKey: space.streamKey.slice() });
  inner.set(handle, space);
  return handle;
}

function assemble(header: Header, body: Uint8Array): Uint8Array<ArrayBuffer> {
  const headerBytes = utf8(JSON.stringify(header));
  const out = new Uint8Array(8 + headerBytes.length + body.length);
  out.set(MAGIC);
  new DataView(out.buffer).setUint32(4, headerBytes.length);
  out.set(headerBytes, 8);
  out.set(body, 8 + headerBytes.length);
  return out;
}

function parse(bytes: Uint8Array): { header: Header; manifest: Manifest; body: Uint8Array<ArrayBuffer> } {
  if (bytes.length >= 8 && MAGIC.every((b, i) => i === 3 || bytes[i] === b) && isNewer('locked-space', bytes[3])) throw updateNeeded('locked-space', bytes[3], 'this locked space');
  if (bytes.length < 8 || MAGIC.some((b, i) => bytes[i] !== b)) throw unreadable('not a version 1 locked file');
  const length = new DataView(bytes.buffer, bytes.byteOffset + 4, 4).getUint32(0);
  const headerBytes = bytes.slice(8, 8 + length);
  let header: Header;
  let manifest: Manifest;
  try {
    header = JSON.parse(fromUtf8(headerBytes));
    manifest = JSON.parse(header.manifest);
  } catch {
    throw unreadable('the header is not JSON');
  }
  if (typeof header !== 'object' || header === null || typeof manifest !== 'object' || manifest === null) throw unreadable('the header is not an object');
  for (const stated of [header.format, manifest.format] as unknown[]) if (isNewer('locked-space', stated)) throw updateNeeded('locked-space', stated, 'this locked space');
  if (header.format !== 1 || manifest.format !== 1 || typeof manifest.spaceId !== 'string' || !Number.isInteger(manifest.version)) throw unreadable('not a version 1 locked file');
  const box = (b: unknown, sealed: boolean) => typeof b === 'object' && b !== null && typeof (b as Box).nonce === 'string' && (!sealed || typeof (b as Box).sealed === 'string');
  if (typeof header.keyId !== 'string' || typeof header.vaultId !== 'string' || !box(header.space, true) || !box(header.content, true) || !box(header.name, true) || !box(header.body, false)) throw unreadable('its header lacks a part');
  if (typeof manifest.card !== 'object' || manifest.card === null || Object.values(manifest.card).some((v) => typeof v !== 'number')) throw unreadable('its card holds something other than numbers');
  return { header, manifest, body: bytes.slice(8 + length) };
}

/**
 * The space secret, from a file and this device's account key, or the retired key its header names. `retired` is the
 * retired key used, if any.
 */
async function spaceSecretOf(header: Header, manifest: Manifest, accountKey: Uint8Array, bytes: Uint8Array, retiredKeys?: SyncRetiredKeys): Promise<{ secret: Uint8Array<ArrayBuffer>; retired: SyncRetiredKey | undefined }> {
  keysOf(accountKey);
  const retired = header.keyId === (await keyIdOf(accountKey)) ? undefined : retiredKeys?.keys.find((r) => r.keyId === header.keyId);
  if (retired && (await keyIdOf(retired.accountKey)) !== retired.keyId) throw new TypeError('a retired key does not match its id');
  const hash = retired && Array.from(await sha256(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, '0')).join('');
  // The revoked device still holds the retired key, so only a file that was in the folder when it retired is trusted.
  if (hash && !retiredKeys?.lockedFiles.has(hash)) throw unreadable('it is under a retired key but was not in the folder when that key retired');
  const key = retired?.accountKey ?? accountKey;
  const secret = await open(await wrapKey(key), header.space, spaceAad(manifest.spaceId));
  // A wrap that opens under this key while naming another is an altered file, not another account's.
  if (header.keyId !== (await keyIdOf(key))) throw secret ? unreadable('its key id was altered') : new SyncError('not-paired', 'this locked space belongs to another account key');
  if (secret?.length !== 32) throw unreadable('its space secret does not open');
  return { secret, retired };
}

async function cardOf(header: Header, manifest: Manifest, spaceSecret: Uint8Array, seenVersion: number | undefined, retired: boolean): Promise<SyncLockedCard> {
  const padded = await open(await nameKey(spaceSecret), header.name, nameAad(header));
  const name = padded && unpad(padded, NAME_BLOCK);
  if (!name) throw unreadable('its name does not open');
  return { spaceId: manifest.spaceId, version: manifest.version, card: manifest.card, name: fromUtf8(name), streamKey: await streamKeyOf(spaceSecret), rolledBack: seenVersion !== undefined && manifest.version < seenVersion, retired };
}

/**
 * Makes a new locked space under the account key and the vault key. Nothing is written: seal it and push the bytes as
 * a document, under a name that does not reveal the space (such as its id).
 * @public
 */
export async function createLockedSpace(options: { accountKey: Uint8Array; vaultKey: Uint8Array; spaceId: string }): Promise<SyncLockedSpace> {
  const { accountKey, vaultKey, spaceId } = options;
  keysOf(accountKey, vaultKey);
  checkSpaceId(spaceId);
  const spaceSecret = crypto.getRandomValues(new Uint8Array(32));
  const contentKey = crypto.getRandomValues(new Uint8Array(32));
  const vaultId = await vaultIdOf(vaultKey);
  const space = await seal(await wrapKey(accountKey), spaceSecret, spaceAad(spaceId), crypto.getRandomValues(new Uint8Array(12)));
  const content = await seal(await contentWrapKey(vaultKey, spaceSecret), contentKey, contentAad(spaceId, vaultId), crypto.getRandomValues(new Uint8Array(12)));
  return make({ spaceId, version: 0, keyId: await keyIdOf(accountKey), vaultId, spaceSecret, contentKey, wrapped: { space, content }, retired: false });
}

/**
 * Gives a space a new space secret and content key under the current account and vault keys, keeping its id and
 * version. Use it on a space opened under a retired key before saving it: the next seal then opens only with the
 * current keys. The space's `streamKey` changes too, so the app writes the space's streams under the new one; chunks
 * already written stay readable under the old.
 * @public
 */
export async function rekeyLockedSpace(space: SyncLockedSpace, keys: { accountKey: Uint8Array; vaultKey: Uint8Array }): Promise<SyncLockedSpace> {
  const s = own(space);
  const fresh = await createLockedSpace({ ...keys, spaceId: s.spaceId });
  return make({ ...own(fresh), version: s.version });
}

/**
 * Writes the space's content as one file's bytes, with the next version. `card` holds only numbers, which anyone with
 * the folder can read; `name` and `body` are encrypted. Pass the account's `current` keys so a space held across a
 * rotation, or opened under a retired key, is re-keyed under them first, as {@link rekeyLockedSpace} does: the
 * returned `space` then has a new `streamKey`. Without them, a space opened under a retired key, or held under a key
 * a rotation on this device or seen by this device has since retired, throws a `TypeError`.
 * @public
 */
export async function sealLockedSpace(space: SyncLockedSpace, content: { name: string; card: Readonly<Record<string, number>>; body: Uint8Array }, current?: { accountKey: Uint8Array; vaultKey: Uint8Array }): Promise<{ bytes: Uint8Array<ArrayBuffer>; space: SyncLockedSpace }> {
  let s = own(space);
  if (current && (s.retired || s.keyId !== (await keyIdOf(current.accountKey)) || s.vaultId !== (await vaultIdOf(current.vaultKey)))) s = own(await rekeyLockedSpace(space, current));
  // Saving under a retired key would hand new content to a revoked device that still holds it.
  if (s.retired || isRetired(s.keyId)) throw new TypeError('this space is under a retired key: pass the current keys, or re-key it with rekeyLockedSpace, before saving');
  for (const [k, v] of Object.entries(content.card)) if (typeof v !== 'number' || !Number.isFinite(v)) throw new TypeError(`card field ${k} is not a number`);
  const version = s.version + 1;
  const manifest = JSON.stringify({ format: 1, spaceId: s.spaceId, version, card: content.card } satisfies Manifest);
  const bound = { format: 1 as const, manifest, keyId: s.keyId, vaultId: s.vaultId, ...s.wrapped };
  const name = await seal(await nameKey(s.spaceSecret), pad(utf8(content.name), NAME_BLOCK), nameAad(bound), crypto.getRandomValues(new Uint8Array(12)));
  const bodyNonce = crypto.getRandomValues(new Uint8Array(12));
  const body = fromB64url((await seal(s.contentKey, pad(content.body, BODY_BLOCK), utf8(manifest), bodyNonce)).sealed);
  return { bytes: assemble({ ...bound, name, body: { nonce: b64url(bodyNonce) } }, body), space: await make({ ...s, version }) };
}

/**
 * Reads a locked space's card and name on a paired device, without its PIN. With `retired` (from
 * {@link Sync.retiredKeys}), a space still under a retired key opens too, with `retired: true`. Rejects with
 * `not-paired` for another account's key and `unreadable` for a damaged or altered file.
 * @public
 */
export async function readLockedCard(bytes: Uint8Array, accountKey: Uint8Array, seenVersion?: number, retired?: SyncRetiredKeys): Promise<SyncLockedCard> {
  const { header, manifest } = parse(bytes);
  const opened = await spaceSecretOf(header, manifest, accountKey, bytes, retired);
  return cardOf(header, manifest, opened.secret, seenVersion, opened.retired !== undefined);
}

/**
 * Opens a locked space with the vault key. With `retired` (from {@link Sync.retiredKeys}, vault unlocked), a space
 * still under a retired key opens too, with `retired: true`, and its handle must be re-keyed with
 * {@link rekeyLockedSpace} before it is sealed again. Rejects with `not-paired` for another account's key and
 * `unreadable` for another vault's key or a damaged or altered file.
 * @public
 */
export async function unlockLockedSpace(
  bytes: Uint8Array,
  options: { accountKey: Uint8Array; vaultKey: Uint8Array; seenVersion?: number; retired?: SyncRetiredKeys },
): Promise<SyncLockedCard & { body: Uint8Array; space: SyncLockedSpace }> {
  const { header, manifest, body } = parse(bytes);
  keysOf(options.vaultKey);
  const { secret: spaceSecret, retired } = await spaceSecretOf(header, manifest, options.accountKey, bytes, options.retired);
  const card = await cardOf(header, manifest, spaceSecret, options.seenVersion, retired !== undefined);
  const vaultKey = retired ? retired.vaultKey : options.vaultKey;
  if (!vaultKey) throw new SyncError('locked', 'this space is under a retired key whose vault key needs the vault unlocked');
  const contentKey = await open(await contentWrapKey(vaultKey, spaceSecret), header.content, contentAad(manifest.spaceId, header.vaultId));
  if (!contentKey) throw unreadable('its content key does not open');
  const padded = await open(contentKey, { nonce: header.body.nonce, sealed: b64url(body) }, utf8(header.manifest));
  const plain = padded && unpad(padded, BODY_BLOCK);
  if (!plain) throw unreadable('its content does not open');
  const space = await make({ spaceId: manifest.spaceId, version: manifest.version, keyId: header.keyId, vaultId: header.vaultId, spaceSecret, contentKey, wrapped: { space: header.space, content: header.content }, retired: retired !== undefined });
  return { ...card, body: plain, space };
}

/**
 * Moves a locked space from one account to another, as when two accounts merge: the space secret and the content key
 * are rewrapped under the other account's keys, the name is sealed again for the new header, and the body stays as
 * it is.
 * @public
 */
export async function rewrapLockedSpace(bytes: Uint8Array, from: { accountKey: Uint8Array; vaultKey: Uint8Array }, to: { accountKey: Uint8Array; vaultKey: Uint8Array }): Promise<Uint8Array<ArrayBuffer>> {
  const { header, manifest, body } = parse(bytes);
  keysOf(from.vaultKey, to.accountKey, to.vaultKey);
  const { secret: spaceSecret } = await spaceSecretOf(header, manifest, from.accountKey, bytes);
  const card = await cardOf(header, manifest, spaceSecret, undefined, false);
  const contentKey = await open(await contentWrapKey(from.vaultKey, spaceSecret), header.content, contentAad(manifest.spaceId, header.vaultId));
  if (!contentKey) throw unreadable('its content key does not open');
  const vaultId = await vaultIdOf(to.vaultKey);
  const space = await seal(await wrapKey(to.accountKey), spaceSecret, spaceAad(manifest.spaceId), crypto.getRandomValues(new Uint8Array(12)));
  const content = await seal(await contentWrapKey(to.vaultKey, spaceSecret), contentKey, contentAad(manifest.spaceId, vaultId), crypto.getRandomValues(new Uint8Array(12)));
  const bound = { format: 1 as const, manifest: header.manifest, keyId: await keyIdOf(to.accountKey), vaultId, space, content };
  const name = await seal(await nameKey(spaceSecret), pad(utf8(card.name), NAME_BLOCK), nameAad(bound), crypto.getRandomValues(new Uint8Array(12)));
  return assemble({ ...bound, name, body: header.body }, body);
}
