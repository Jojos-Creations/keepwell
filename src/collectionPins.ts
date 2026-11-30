/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * What the account remembers of each shared collection it holds: the owner key and the floor, in one file sealed under
 * the account key in the account's own folder, so every device of the account holds the same pins. And, per device,
 * the entries it has taken in the collections it owns, so a key change keeps them whatever the store lists then.
 * SPEC.md "Pinned collections".
 */
import { internalsOf, type Sync } from './engine.js';
import { type PinCounter, type PinIo, readPins, resealPinFile, SHARE_PINS, type SealedPins, updatePins, whole } from './sharePins.js';
import { SyncError, type SyncKv } from './types.js';

export const COLLECTION_PINS_PATH = 'share-keys/collections.json';
const ID = /^[0-9a-f]{32}$/;
const SIG_KEY = /^[A-Za-z0-9_-]{87}$/;
const HASH = /^[0-9a-f]{64}$/;
// The most a record's `kept` holds; a device that has taken more cannot list them all at a key change anyway.
const MAX_SEEN = 10_000;

/** One collection's pin: the owner key its records must be signed by, and the generation below which none is taken. */
export interface CollectionPin {
  readonly ownerKey: string;
  readonly floor: number;
}
interface Stored extends CollectionPin {
  readonly at: number;
}

export const COLLECTION_PINS: SealedPins<Map<string, Stored>> = {
  path: COLLECTION_PINS_PATH,
  format: 'collection-pins',
  info: 'keepwell collection pins v1',
  label: 'collection pins',
  counterKey: 'collectionPins',
  empty: () => new Map(),
  read: (d) => {
    if (!Array.isArray(d.collections)) return null;
    const pins = new Map<string, Stored>();
    for (const c of d.collections as unknown[]) {
      const e = c as { id?: unknown; ownerKey?: unknown; floor?: unknown; at?: unknown } | null;
      if (!e || typeof e.id !== 'string' || !ID.test(e.id) || typeof e.ownerKey !== 'string' || !SIG_KEY.test(e.ownerKey) || !whole(e.floor) || !whole(e.at)) return null;
      pins.set(e.id, { ownerKey: e.ownerKey, floor: e.floor, at: e.at });
    }
    return pins;
  },
  write: (pins) => ({ collections: [...pins].map(([id, p]) => ({ id, ownerKey: p.ownerKey, floor: p.floor, at: p.at })) }),
};

/**
 * Seals both pin files of the account again under `newKey`, for a rotation that retires `oldKey`. With `last`, the
 * counters this device read, the caller took the new key from another device and each file is sealed again only when
 * it is the one that device last read.
 */
export async function resealPins(io: PinIo, newKey: Uint8Array, oldKey: Uint8Array, last?: Readonly<Record<'sharePins' | 'collectionPins', PinCounter>>): Promise<void> {
  await resealPinFile(io, SHARE_PINS, newKey, oldKey, last?.sharePins);
  await resealPinFile(io, COLLECTION_PINS, newKey, oldKey, last?.collectionPins);
}

const otherOwner = (id: string) => new SyncError('unreadable', `shared collection ${id} is signed by another owner key than this account pinned for it`);

/** Every collection this account pinned, read fresh from the store. */
export async function collectionPins(sync: Sync): Promise<ReadonlyMap<string, CollectionPin>> {
  return readPins(sync, COLLECTION_PINS);
}

/**
 * Pins `pin.ownerKey` for `id` when it has none, and raises its floor to `pin.floor`. Rejects with `unreadable` when
 * `id` is pinned to another owner key. A pin is never taken off: a collection the listing leaves out is held to it
 * again if it comes back.
 */
export async function pinCollection(sync: Sync, id: string, pin: CollectionPin): Promise<void> {
  await updatePins(sync, COLLECTION_PINS, (pins) => {
    const was = pins.get(id);
    if (was && was.ownerKey !== pin.ownerKey) throw otherOwner(id);
    if (was && was.floor >= pin.floor) return false;
    pins.set(id, { ownerKey: pin.ownerKey, floor: pin.floor, at: was?.at ?? Date.now() });
    return true;
  });
}

const kvGiven = new WeakMap<Sync, SyncKv>();
const queues = new WeakMap<Sync, Promise<unknown>>();

/** Puts `kv` in place of the device's own storage for what `sync` remembers of entries, for a sync not made by `createSync`. */
export const useSeenKv = (sync: Sync, kv: SyncKv): void => void kvGiven.set(sync, kv);

function seenStore(sync: Sync): { kv: SyncKv; key: string } {
  const kv = kvGiven.get(sync);
  if (kv) return { kv, key: 'collectionseen' };
  const internals = internalsOf(sync);
  return { kv: internals.kv, key: internals.keys.collectionSeen };
}

async function readSeen(store: { kv: SyncKv; key: string }): Promise<Record<string, string[]>> {
  const text = await store.kv.get(store.key);
  if (!text) return {};
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const out: Record<string, string[]> = {};
    for (const [id, hashes] of Object.entries(v)) if (ID.test(id) && Array.isArray(hashes)) out[id] = hashes.filter((h): h is string => typeof h === 'string' && HASH.test(h));
    return out;
  } catch {
    return {};
  }
}

// Two views of one sync note entries at once; one at a time, so neither write drops the other's.
function serial<T>(sync: Sync, run: () => Promise<T>): Promise<T> {
  const next = (queues.get(sync) ?? Promise.resolve()).then(run, run);
  queues.set(
    sync,
    next.catch(() => undefined),
  );
  return next;
}

/** The hashes of entries this device has taken in collection `id`, less those `kept` already lists. */
export async function seenEntries(sync: Sync, id: string, kept: readonly string[]): Promise<string[]> {
  const listed = new Set(kept);
  return ((await readSeen(seenStore(sync)))[id] ?? []).filter((h) => !listed.has(h));
}

/** Notes that this device took the entries `hashes` in collection `id`; those `kept` already lists are let go. */
export async function noteEntries(sync: Sync, id: string, hashes: readonly string[], kept: readonly string[]): Promise<void> {
  const store = seenStore(sync);
  await serial(sync, async () => {
    const all = await readSeen(store);
    const was = all[id] ?? [];
    const listed = new Set(kept);
    const next = [...new Set([...was, ...hashes])].filter((h) => !listed.has(h)).slice(0, MAX_SEEN);
    if (next.length === was.length && next.every((h, i) => h === was[i])) return;
    all[id] = next;
    await store.kv.set(store.key, JSON.stringify(all));
  });
}
