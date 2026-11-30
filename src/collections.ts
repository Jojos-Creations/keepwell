/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Shared collections: a folder, Space or playlist one account shares with others, to read or to edit. Each collection
 * has a reading key, a write key whose public half the store checks every write against, and an owner key that signs
 * the record of keys and people. The keys reach another account sealed to its sharing key. This file holds the
 * formats and checks; SPEC.md "Shared collections" holds the rules.
 */
import { b64url, fields, fromB64url, fromHex, fromUtf8, hex, hkdf, randomBytes, same, sha256, utf8 } from './bytes.js';
import { type CollectionRecord, type CollectionRole, type CollectionWrite, COLLECTION_FORMAT, checkRecord, entryHash, recordBytes, writeBytes } from './collectionCheck.js';
import { importSigningKey, newSigningKey, signAsDevice, verifyDeviceSignature } from './deviceSign.js';
import { updateNeeded } from './formats.js';
import { ENC_BYTES, openFrom, sealTo } from './hpke.js';
import { cardName, isPersonName } from './shares.js';

/**
 * What kind of thing a collection is, so the guest's app knows where to show it.
 * @public
 */
export type CollectionKind = 'folder' | 'space' | 'playlist';

/**
 * What an invite tells the guest before they accept, signed by the owner key and sealed so the store cannot read it.
 * @public
 */
export interface CollectionInvite {
  /** The owner's name for themselves, as they wrote it, or null. Never proof of who they are. */
  readonly from: string | null;
  /** The collection's name. */
  readonly name: string;
  readonly kind: CollectionKind;
  /** How many items it holds, for showing. */
  readonly count: number;
}

/** A numbered 32-byte key. */
export interface NumberedKey {
  readonly generation: number;
  readonly key: Uint8Array;
}

/** A P-256 signing key: its 32-byte private scalar and its public half, base64url. */
export interface SigningPair {
  readonly d: Uint8Array;
  readonly key: string;
}

/** What one grant hands its account, once opened. */
export interface OpenedGrant {
  readonly id: string;
  readonly generation: number;
  readonly role: CollectionRole | 'owner';
  readonly to: string;
  /** The owner key's public half. */
  readonly owner: string;
  readonly reading: NumberedKey;
  /** The write key, for an editor or the owner. */
  readonly writing?: SigningPair & { readonly generation: number };
  /** The owner key's private scalar, for the owner's own account only. */
  readonly ownerD?: Uint8Array;
  readonly invite?: CollectionInvite;
}

const KEY_BYTES = 32;
const NONCE = 12;
const GRANT_INFO = utf8('keepwell collection v1');
/** Most bytes of an entry's body. */
export const ENTRY_MAX_BODY = 64 * 1024;
const ID = /^[0-9a-f]{32}$/;
const SHARE_KEY = /^[A-Za-z0-9_-]{43}$/;
const SIG_KEY = /^[A-Za-z0-9_-]{87}$/;
const KINDS: readonly CollectionKind[] = ['folder', 'space', 'playlist'];
const LIMIT = Number.MAX_SAFE_INTEGER;

const whole = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n < LIMIT;
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const obj = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const parse = (text: string): Record<string, unknown> | null => {
  try {
    return obj(JSON.parse(text));
  } catch {
    return null;
  }
};
const bytesOf = (s: unknown, n?: number): Uint8Array<ArrayBuffer> | null => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) return null;
  const b = fromB64url(s);
  return n === undefined || b.length === n ? b : null;
};
const aes = async (ikm: Uint8Array, info: string) => crypto.subtle.importKey('raw', await hkdf(ikm, info), 'AES-GCM', false, ['encrypt', 'decrypt']);
async function open(key: CryptoKey, nonce: Uint8Array, sealed: Uint8Array, aad: Uint8Array<ArrayBuffer>): Promise<Uint8Array | null> {
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(nonce), additionalData: aad }, key, new Uint8Array(sealed)));
  } catch {
    return null;
  }
}
const checkId = (id: string) => {
  if (!ID.test(id)) throw new TypeError('a collection id is 32 lowercase hex');
};
const checkKey = (k: NumberedKey) => {
  if (!whole(k.generation) || k.key.length !== KEY_BYTES) throw new TypeError(`a reading key is ${KEY_BYTES} bytes with a whole number from 1`);
};
const sign = async (pair: SigningPair, data: Uint8Array) => b64url(await signAsDevice(await importSigningKey(pair.d, pair.key), data));
// P-256's group order. A signature (r, s) also verifies as (r, n - s), so an entry is signed with the lower s and a
// reader takes no other: otherwise one entry has two encodings, and so two names.
const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const HALF = ORDER >> 1n;
const sOf = (sig: Uint8Array) => BigInt(`0x${hex(sig.slice(32))}`);
const lowS = (sig: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> => {
  const s = sOf(sig);
  if (s <= HALF) return sig;
  const out = sig.slice();
  out.set(fromHex((ORDER - s).toString(16).padStart(64, '0')), 32);
  return out;
};
// A scalar that does not belong to its public key would sign what nobody can check, so it is refused on arrival.
const pairs = async (d: Uint8Array, key: string): Promise<boolean> => {
  try {
    const probe = utf8('keepwell collection v1 pair');
    return await verifyDeviceSignature(key, await signAsDevice(await importSigningKey(d, key), probe), probe);
  } catch {
    return false;
  }
};

/** A new collection id: 16 random bytes in lowercase hex. */
export const newCollectionId = (): string => hex(randomBytes(16));

/** A new reading key: 32 random bytes. */
export const newReadingKey = (): Uint8Array<ArrayBuffer> => randomBytes(KEY_BYTES);

/** A new owner or write key. */
export async function newCollectionSigner(): Promise<SigningPair> {
  const { d, sig } = await newSigningKey();
  return { d, key: sig };
}

/** A reading key's id: it names the key in the record without revealing it. */
export const collectionKeyId = async (key: Uint8Array): Promise<string> => hex((await hkdf(key, 'keepwell collection v1 id')).slice(0, 16));

const earlierAad = (id: string, generation: number, keyId: string) => fields('collection earlier', COLLECTION_FORMAT, id, generation, keyId);

/** Every earlier reading key, sealed under the current one for the record. */
export async function sealEarlier(id: string, current: NumberedKey, earlier: readonly NumberedKey[]): Promise<{ nonce: string; sealed: string }> {
  checkId(id);
  checkKey(current);
  const plain = new Uint8Array(earlier.length * (8 + KEY_BYTES));
  const view = new DataView(plain.buffer);
  earlier.forEach((k, i) => {
    checkKey(k);
    if (k.generation >= current.generation) throw new TypeError('an earlier key is numbered under the current one');
    view.setBigUint64(i * 40, BigInt(k.generation));
    plain.set(k.key, i * 40 + 8);
  });
  const nonce = randomBytes(NONCE);
  const aad = earlierAad(id, current.generation, await collectionKeyId(current.key));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, await aes(current.key, 'keepwell collection v1 earlier'), plain));
  return { nonce: b64url(nonce), sealed: b64url(sealed) };
}

/** The earlier reading keys a record carries, opened with its current reading key; null when they do not open. */
export async function openEarlier(record: CollectionRecord, current: Uint8Array): Promise<NumberedKey[] | null> {
  if ((await collectionKeyId(current)) !== record.reading.keyId) return null;
  const nonce = bytesOf(record.earlier.nonce, NONCE);
  const sealed = bytesOf(record.earlier.sealed);
  if (!nonce || !sealed) return null;
  const plain = await open(await aes(current, 'keepwell collection v1 earlier'), nonce, sealed, earlierAad(record.id, record.reading.generation, record.reading.keyId));
  if (!plain || plain.length % 40 !== 0) return null;
  const view = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
  const out: NumberedKey[] = [];
  for (let at = 0; at < plain.length; at += 40) {
    const generation = Number(view.getBigUint64(at));
    if (!whole(generation) || generation >= record.reading.generation) return null;
    out.push({ generation, key: plain.slice(at + 8, at + 40) });
  }
  return out;
}

/** A record signed by the owner key, as the text the store keeps. */
export async function signRecord(unsigned: Omit<CollectionRecord, 'signature'>, owner: SigningPair): Promise<string> {
  if (owner.key !== unsigned.owner.key) throw new TypeError('the record names another owner key');
  const r = { ...unsigned, people: [...unsigned.people].sort((a, b) => (a.account < b.account ? -1 : 1)), kept: [...new Set(unsigned.kept)].sort() };
  const signature = await sign(owner, recordBytes(r));
  return JSON.stringify({ format: COLLECTION_FORMAT, ...r, signature });
}

/**
 * The record in `text` as a device reads it: signed by `ownerKey`, the key it remembered on accepting, for collection
 * `id`. Null when it is not. A record in a later format stops this collection with `update-needed`.
 */
export async function readRecord(text: string, id: string, ownerKey: string): Promise<CollectionRecord | null> {
  const r = await checkRecord(text, id, ownerKey);
  if (r && 'newer' in r) throw updateNeeded('collection', r.newer, 'a shared collection');
  return r;
}

/** The write key's signature over one write, as the store checks it. */
export const signWrite = (write: CollectionWrite, writing: SigningPair): Promise<string> => sign(writing, writeBytes(write));

/** One entry as stored, after its checks. */
export interface CollectionEntry {
  readonly id: string;
  /** The write key's number it was signed under. */
  readonly w: number;
  /** The reading key's number it is sealed under. */
  readonly r: number;
  readonly nonce: string;
  readonly sealed: string;
  readonly signature: string;
}

const entryAad = (id: string, w: number, r: number) => fields('collection entry', COLLECTION_FORMAT, id, w, r);
const entrySigned = (e: Omit<CollectionEntry, 'signature'>) => fields('collection entry', COLLECTION_FORMAT, e.id, e.w, e.r, e.nonce, e.sealed);
// The one encoding of an entry: its name is the hash of these bytes, so any other encoding would be a second entry.
const entryText = (e: CollectionEntry) => JSON.stringify({ format: COLLECTION_FORMAT, id: e.id, w: e.w, r: e.r, nonce: e.nonce, sealed: e.sealed, signature: e.signature });

/**
 * One change sealed under the reading key and signed by the write key, with the name it is stored under: `e/` and the
 * SHA-256 of its bytes, so it can be created and never replaced.
 */
export async function sealEntry(o: { id: string; writing: SigningPair & { generation: number }; reading: NumberedKey; body: Uint8Array }): Promise<{ name: string; bytes: Uint8Array<ArrayBuffer> }> {
  checkId(o.id);
  checkKey(o.reading);
  if (!whole(o.writing.generation)) throw new TypeError('a write key is numbered from 1');
  if (o.body.length > ENTRY_MAX_BODY) throw new TypeError(`an entry is at most ${ENTRY_MAX_BODY} bytes`);
  const nonce = randomBytes(NONCE);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: entryAad(o.id, o.writing.generation, o.reading.generation) }, await aes(o.reading.key, 'keepwell collection v1 entry'), new Uint8Array(o.body)));
  const unsigned = { id: o.id, w: o.writing.generation, r: o.reading.generation, nonce: b64url(nonce), sealed: b64url(sealed) };
  const signature = b64url(lowS(await signAsDevice(await importSigningKey(o.writing.d, o.writing.key), entrySigned(unsigned))));
  const bytes = utf8(entryText({ ...unsigned, signature }));
  return { name: `e/${hex(await sha256(bytes))}`, bytes };
}

/**
 * The entry stored as `name`, when the record takes it: its bytes hash to its name, and it is signed by the record's
 * current write key or is one the record keeps from an earlier key. Null otherwise, and for an entry in a later
 * format, which is left out so one new entry cannot stop an older device.
 */
export async function acceptEntry(record: CollectionRecord, name: string, bytes: Uint8Array<ArrayBuffer>): Promise<CollectionEntry | null> {
  const hash = entryHash(name);
  if (hash === null || hex(await sha256(bytes)) !== hash) return null;
  const v = parse(fromUtf8(bytes));
  if (!v || v.format !== COLLECTION_FORMAT || v.id !== record.id || !whole(v.w) || !whole(v.r) || typeof v.nonce !== 'string' || typeof v.sealed !== 'string' || typeof v.signature !== 'string') return null;
  const e: CollectionEntry = { id: v.id, w: v.w, r: v.r, nonce: v.nonce, sealed: v.sealed, signature: v.signature };
  if (!same(bytes, utf8(entryText(e))) || e.r > record.reading.generation) return null;
  if (e.w === record.writing.generation) {
    const sig = bytesOf(e.signature, 64);
    if (!sig || b64url(sig) !== e.signature || sOf(sig) > HALF) return null;
    try {
      return (await verifyDeviceSignature(record.writing.key, sig, entrySigned(e))) ? e : null;
    } catch {
      return null;
    }
  }
  return e.w < record.writing.generation && record.kept.includes(hash) ? e : null;
}

/** An accepted entry's body, opened with the reading key it names; null when that key is not given or it does not open. */
export async function openEntry(entry: CollectionEntry, keys: readonly NumberedKey[]): Promise<Uint8Array | null> {
  const k = keys.find((x) => x.generation === entry.r);
  const nonce = bytesOf(entry.nonce, NONCE);
  const sealed = bytesOf(entry.sealed);
  if (!k || !nonce || !sealed) return null;
  return open(await aes(k.key, 'keepwell collection v1 entry'), nonce, sealed, entryAad(entry.id, entry.w, entry.r));
}

const grantAad = (id: string, generation: number, role: string, to: string) => fields('collection grant', COLLECTION_FORMAT, id, generation, role, to);
const inviteBytes = (id: string, generation: number, role: string, to: string, i: CollectionInvite) => fields('collection invite', COLLECTION_FORMAT, id, generation, role, to, i.from ?? '', i.from === null ? 0 : 1, i.name, i.kind, i.count);
const isInvite = (i: Record<string, unknown>): boolean => (i.from === null || isPersonName(i.from)) && cardName(i.name) && KINDS.includes(i.kind as CollectionKind) && count(i.count);

/** Where a grant is stored inside the collection. */
export const grantName = (generation: number, account: string): string => `grants/${generation}/${account}`;
/** Where a record is stored inside the collection. */
export const recordName = (generation: number): string => `record/${generation}`;

/**
 * The collection's keys for one account, sealed to its sharing key (HPKE base mode). An invite, when given, is signed
 * by the owner key and sealed with them.
 */
export async function sealGrant(o: {
  id: string;
  generation: number;
  role: CollectionRole | 'owner';
  to: string;
  owner: SigningPair;
  reading: NumberedKey;
  writing?: SigningPair & { generation: number };
  invite?: CollectionInvite;
  ephemeral?: CryptoKeyPair;
}): Promise<string> {
  checkId(o.id);
  checkKey(o.reading);
  if (!whole(o.generation) || !SHARE_KEY.test(o.to)) throw new TypeError('a grant names a generation and a sharing key');
  if ((o.role === 'view') !== (o.writing === undefined)) throw new TypeError('an editor and the owner get the write key, a viewer does not');
  if (o.invite && !isInvite(o.invite as unknown as Record<string, unknown>)) throw new TypeError('an invite has a name, a kind, a count, and a sender name or null');
  const plain: Record<string, unknown> = { owner: o.owner.key, reading: { generation: o.reading.generation, key: b64url(o.reading.key) } };
  if (o.writing) plain.writing = { generation: o.writing.generation, d: b64url(o.writing.d), key: o.writing.key };
  if (o.role === 'owner') plain.ownerD = b64url(o.owner.d);
  if (o.invite) plain.invite = { ...o.invite, signature: await sign(o.owner, inviteBytes(o.id, o.generation, o.role, o.to, o.invite)) };
  const sender = await sealTo({ to: fromB64url(o.to), info: GRANT_INFO, ...(o.ephemeral ? { ephemeral: o.ephemeral } : {}) });
  const sealed = await sender.seal(utf8(JSON.stringify(plain)), grantAad(o.id, o.generation, o.role, o.to));
  return JSON.stringify({ format: COLLECTION_FORMAT, id: o.id, generation: o.generation, role: o.role, to: o.to, enc: b64url(sender.enc), sealed: b64url(sealed) });
}

/**
 * A grant opened with whichever of `keys` it was sealed to (the account's sharing key, or one from a retired account
 * key). Null when none opens it, when what it holds does not fit its role, or when its invite's signature fails. A
 * grant in a later format is left out the same way.
 */
export async function openGrant(o: { text: string; id: string; keys: readonly { privateKey: CryptoKey; publicKey: string }[] }): Promise<OpenedGrant | null> {
  const g = parse(o.text);
  if (!g || g.format !== COLLECTION_FORMAT || g.id !== o.id || !whole(g.generation) || !(g.role === 'view' || g.role === 'edit' || g.role === 'owner') || typeof g.to !== 'string') return null;
  const own = o.keys.find((k) => k.publicKey === g.to);
  const enc = bytesOf(g.enc, ENC_BYTES);
  const sealed = bytesOf(g.sealed);
  if (!own || !enc || !sealed) return null;
  const role = g.role;
  const ctx = await openFrom({ own: own.privateKey, enc, info: GRANT_INFO });
  const opened = await ctx?.open(sealed, grantAad(o.id, g.generation, role, g.to));
  const p = opened ? parse(fromUtf8(opened)) : null;
  const reading = obj(p?.reading);
  if (!p || typeof p.owner !== 'string' || !SIG_KEY.test(p.owner) || !reading || !whole(reading.generation)) return null;
  const readingKey = bytesOf(reading.key, KEY_BYTES);
  if (!readingKey) return null;
  let writing: OpenedGrant['writing'];
  if (role !== 'view') {
    const w = obj(p.writing);
    const d = bytesOf(w?.d, KEY_BYTES);
    if (!w || !d || !whole(w.generation) || typeof w.key !== 'string' || !SIG_KEY.test(w.key) || !(await pairs(d, w.key))) return null;
    writing = { generation: w.generation, d, key: w.key };
  } else if (p.writing !== undefined) return null;
  let ownerD: Uint8Array | undefined;
  if (role === 'owner') {
    const d = bytesOf(p.ownerD, KEY_BYTES);
    if (!d || !(await pairs(d, p.owner))) return null;
    ownerD = d;
  } else if (p.ownerD !== undefined) return null;
  let invite: CollectionInvite | undefined;
  if (p.invite !== undefined) {
    const i = obj(p.invite);
    if (!i || !isInvite(i) || typeof i.signature !== 'string') return null;
    invite = { from: i.from as string | null, name: i.name as string, kind: i.kind as CollectionKind, count: i.count as number };
    const sig = bytesOf(i.signature);
    if (!sig || !(await verifyDeviceSignature(p.owner, sig, inviteBytes(o.id, g.generation, role, g.to, invite)))) return null;
  }
  return { id: o.id, generation: g.generation, role, to: g.to, owner: p.owner, reading: { generation: reading.generation, key: readingKey }, ...(writing ? { writing } : {}), ...(ownerD ? { ownerD } : {}), ...(invite ? { invite } : {}) };
}

/**
 * The record a grant belongs with, checked against it: signed by the grant's owner key, at or after the grant's
 * generation, holding the grant's reading key (and write key, for an editor) as current, and listing the grant's
 * account with its role. Null when any of that fails. The record's generation is the floor the device then keeps: it
 * takes no record below it. This checks against the grant's own owner key, so for a collection the device already
 * holds the caller also compares that key with the one it pinned.
 */
export async function matchGrant(grant: OpenedGrant, recordText: string): Promise<CollectionRecord | null> {
  const r = await readRecord(recordText, grant.id, grant.owner);
  if (!r || r.generation < grant.generation) return null;
  if (r.reading.generation !== grant.reading.generation || r.reading.keyId !== (await collectionKeyId(grant.reading.key))) return null;
  if (grant.writing && (r.writing.generation !== grant.writing.generation || r.writing.key !== grant.writing.key)) return null;
  if (grant.role === 'owner') return r;
  const person = r.people.find((p) => p.to === grant.to);
  return person && person.role === grant.role ? r : null;
}
