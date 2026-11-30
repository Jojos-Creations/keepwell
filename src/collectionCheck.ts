/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * The parts of a shared collection that a store checks: the owner's signed record of keys and people, and the write
 * key's signature on each object written. A store that runs this needs no key that opens anything. Rules: SPEC.md
 * "Shared collections".
 */
import { fields, fromB64url, hex, sha256 } from './bytes.js';
import { verifyDeviceSignature } from './deviceSign.js';

/**
 * What a guest may do in a shared collection.
 * @public
 */
export type CollectionRole = 'view' | 'edit';

/**
 * One account a collection is shared with, as its record lists it.
 * @public
 */
export interface CollectionPerson {
  /** The account's id on the server. */
  readonly account: string;
  readonly role: CollectionRole;
  /** The sharing public key the owner sealed the collection's keys to, base64url. */
  readonly to: string;
}

/**
 * A collection's record of keys and people, signed by its owner key. A later record has a higher `generation`.
 * @public
 */
export interface CollectionRecord {
  readonly id: string;
  readonly generation: number;
  /** The owner's account id, and the owner key's public half (P-256, uncompressed, base64url). */
  readonly owner: { readonly account: string; readonly key: string };
  /** The number and id of the current reading key. The key itself is never in the record. */
  readonly reading: { readonly generation: number; readonly keyId: string };
  /** Every earlier reading key, sealed under the current one. */
  readonly earlier: { readonly nonce: string; readonly sealed: string };
  /** The number and public half of the current write key. */
  readonly writing: { readonly generation: number; readonly key: string };
  /** The accounts it is shared with, ordered by account, the owner not among them. */
  readonly people: readonly CollectionPerson[];
  /** The names' hashes (lowercase hex SHA-256) of entries taken under earlier write keys, ordered. */
  readonly kept: readonly string[];
  readonly signature: string;
}

/**
 * One write to a collection's objects, as its signature covers it.
 * @public
 */
export interface CollectionWrite {
  readonly id: string;
  /** The write key's number the signature is by. */
  readonly generation: number;
  readonly op: 'put' | 'delete';
  /** The object's name inside the collection. */
  readonly name: string;
  /** Lowercase hex SHA-256 of the body for `put`; empty for `delete`. */
  readonly hash: string;
  /** The revision the write replaces; empty for a create. */
  readonly rev: string;
}

/**
 * The record's format version this build writes and reads.
 * @public
 */
export const COLLECTION_FORMAT = 1;
/**
 * Most accounts a collection is shared with.
 * @public
 */
export const COLLECTION_MAX_PEOPLE = 50;
/**
 * Most entries a record keeps from earlier write keys. Past it the owner writes the collection again under the
 * current key before changing it.
 * @public
 */
export const COLLECTION_MAX_KEPT = 10_000;

const ID = /^[0-9a-f]{32}$/;
const ACCOUNT = /^[A-Za-z0-9_-]{1,64}$/;
const KEY_ID = /^[0-9a-f]{32}$/;
const HASH = /^[0-9a-f]{64}$/;
const B64 = /^[A-Za-z0-9_-]*$/;
const SIG_KEY = /^[A-Za-z0-9_-]{87}$/;
const SHARE_KEY = /^[A-Za-z0-9_-]{43}$/;
const REV = /^[A-Za-z0-9._:-]{0,128}$/;
const ENTRY = /^e\/([0-9a-f]{64})$/;
const SEGMENT = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;
const LIMIT = Number.MAX_SAFE_INTEGER;

const whole = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n < LIMIT;
const isRole = (r: unknown): r is CollectionRole => r === 'view' || r === 'edit';
const str = (v: unknown, re: RegExp): v is string => typeof v === 'string' && re.test(v);
const obj = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** The bytes the owner key signs for a record. */
export const recordBytes = (r: Omit<CollectionRecord, 'signature'>): Uint8Array<ArrayBuffer> =>
  fields('collection record', COLLECTION_FORMAT, r.id, r.generation, r.owner.account, r.owner.key, r.reading.generation, r.reading.keyId, r.earlier.nonce, r.earlier.sealed, r.writing.generation, r.writing.key, r.people.length, ...r.people.flatMap((p) => [p.account, p.role, p.to]), r.kept.length, ...r.kept);

/** The bytes the write key signs for one write. */
export const writeBytes = (w: CollectionWrite): Uint8Array<ArrayBuffer> => fields('collection write', COLLECTION_FORMAT, w.id, w.generation, w.op, w.name, w.hash, w.rev);

/** True when every item is above the one before, so the list is ordered and holds no repeat. */
const ordered = (list: readonly string[]) => list.every((x, i) => i === 0 || list[i - 1]! < x);

/**
 * A record's text read for its shape alone, signature unchecked; null when it is not a record. A `format` above this
 * build's comes back as `{ newer }`, which a reader reports as an update to make, not as damage.
 */
export function parseRecord(text: string): CollectionRecord | { readonly newer: number } | null {
  let v: Record<string, unknown> | null;
  try {
    v = obj(JSON.parse(text));
  } catch {
    return null;
  }
  if (!v) return null;
  if (whole(v.format) && v.format > COLLECTION_FORMAT) return { newer: v.format };
  if (v.format !== COLLECTION_FORMAT) return null;
  const owner = obj(v.owner);
  const reading = obj(v.reading);
  const earlier = obj(v.earlier);
  const writing = obj(v.writing);
  if (!str(v.id, ID) || !whole(v.generation) || !owner || !str(owner.account, ACCOUNT) || !str(owner.key, SIG_KEY)) return null;
  if (!reading || !whole(reading.generation) || reading.generation > v.generation || !str(reading.keyId, KEY_ID)) return null;
  if (!earlier || !str(earlier.nonce, B64) || !str(earlier.sealed, B64)) return null;
  if (!writing || !whole(writing.generation) || writing.generation > v.generation || !str(writing.key, SIG_KEY)) return null;
  if (!Array.isArray(v.people) || v.people.length > COLLECTION_MAX_PEOPLE || !Array.isArray(v.kept) || v.kept.length > COLLECTION_MAX_KEPT || typeof v.signature !== 'string') return null;
  const people: CollectionPerson[] = [];
  for (const item of v.people) {
    const p = obj(item);
    if (!p || !str(p.account, ACCOUNT) || !isRole(p.role) || !str(p.to, SHARE_KEY) || p.account === owner.account) return null;
    people.push({ account: p.account, role: p.role, to: p.to });
  }
  const kept: string[] = [];
  for (const h of v.kept) {
    if (!str(h, HASH)) return null;
    kept.push(h);
  }
  if (!ordered(people.map((p) => p.account)) || !ordered(kept)) return null;
  return {
    id: v.id,
    generation: v.generation,
    owner: { account: owner.account, key: owner.key },
    reading: { generation: reading.generation, keyId: reading.keyId },
    earlier: { nonce: earlier.nonce, sealed: earlier.sealed },
    writing: { generation: writing.generation, key: writing.key },
    people,
    kept,
    signature: v.signature,
  };
}

const signedBy = async (key: string, signature: string, data: Uint8Array): Promise<boolean> => {
  try {
    return await verifyDeviceSignature(key, fromB64url(signature), data);
  } catch {
    return false;
  }
};

/**
 * The record in `text` when its owner key is `ownerKey` and its signature checks, for collection `id`; null
 * otherwise, and `{ newer }` for a format above this build's. The owner key is the one remembered from the first
 * record or invite: a record signed by any other key is not the owner's, whoever wrote it.
 */
export async function checkRecord(text: string, id: string, ownerKey: string): Promise<CollectionRecord | { readonly newer: number } | null> {
  const r = parseRecord(text);
  if (!r || 'newer' in r) return r;
  if (r.id !== id || r.owner.key !== ownerKey) return null;
  return (await signedBy(ownerKey, r.signature, recordBytes(r))) ? r : null;
}

/**
 * Why `next` may not follow `prev`, or null when it may: it is later, by the same owner, and moves no key backward or
 * to another key under the same number.
 */
export function followsRecord(prev: CollectionRecord, next: CollectionRecord): string | null {
  if (next.id !== prev.id || next.owner.account !== prev.owner.account || next.owner.key !== prev.owner.key) return 'another collection or owner';
  if (next.generation <= prev.generation) return 'not later';
  if (next.reading.generation < prev.reading.generation || (next.reading.generation === prev.reading.generation && next.reading.keyId !== prev.reading.keyId)) return 'reading key moved back';
  if (next.writing.generation < prev.writing.generation || (next.writing.generation === prev.writing.generation && next.writing.key !== prev.writing.key)) return 'write key moved back';
  return null;
}

/** The hash an entry's name carries, or null when `name` is not an entry's. */
export const entryHash = (name: string): string | null => ENTRY.exec(name)?.[1] ?? null;

/**
 * True when `name` may be the name of an object in a collection: slash-separated parts of letters, digits, `.`, `_`
 * and `-`, none starting with `.`, at most 512 characters. The record and grants are not objects.
 */
export function isObjectName(name: string): boolean {
  if (name.length > 512) return false;
  const parts = name.split('/');
  if (parts[0] === 'record' || parts[0] === 'grants') return false;
  return parts.every((p) => SEGMENT.test(p));
}

/**
 * Whether a store takes one write to a collection's objects: the signature is the current write key's over exactly
 * this write, the name is an object's, and an entry is only ever created, under the hash of its own body. `record` is
 * the collection's current record as the store keeps it. Without `body` the hash is not checked here: a store that
 * streams the body checks it as it arrives.
 */
export async function checkWrite(record: CollectionRecord, write: CollectionWrite, signature: string, body?: Uint8Array<ArrayBuffer>): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (write.id !== record.id) return { ok: false, reason: 'another collection' };
  if (write.generation !== record.writing.generation) return { ok: false, reason: 'not the current write key' };
  if (write.op !== 'put' && write.op !== 'delete') return { ok: false, reason: 'unknown op' };
  if (!isObjectName(write.name) || !REV.test(write.rev)) return { ok: false, reason: 'bad name' };
  if (write.op === 'put') {
    if (!HASH.test(write.hash)) return { ok: false, reason: 'bad hash' };
    if (body && hex(await sha256(body)) !== write.hash) return { ok: false, reason: 'body does not match its hash' };
  } else if (write.hash !== '') return { ok: false, reason: 'a delete has no hash' };
  const entry = entryHash(write.name);
  if (entry !== null && (write.op !== 'put' || write.rev !== '' || write.hash !== entry)) return { ok: false, reason: 'an entry is only created, under its own hash' };
  if (!(await signedBy(record.writing.key, signature, writeBytes(write)))) return { ok: false, reason: 'not signed by the write key' };
  return { ok: true };
}
