/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * The sharing keys this account pinned for the people it shares with: the first key the account server gave for an
 * email is kept, sealed under the account key in the account's own folder, and every later share to that email
 * must get the same key back, or it stops until the app accepts the change. SPEC.md "Pinned sharing keys".
 */
import { keyIdOf } from './account.js';
import { b64url, fields, fromB64url, fromUtf8, hkdf, sha256, utf8 } from './bytes.js';
import { internalsOf, type Sync } from './engine.js';
import { isNewer, updateNeeded } from './formats.js';
import { SyncError, type SyncKeyChange, type SyncProvider, type SyncShareKey } from './types.js';

export const PINS_PATH = 'share-keys/pins.json';
const B64URL_KEY = /^[A-Za-z0-9_-]{43}$/;
const NONCE = 12;
// Another device writing at the same moment costs one more read; more than this in a row is a store that never settles.
const ATTEMPTS = 4;

/** Where one sync keeps a pin file: the file, and the highest counter this device has read or written in it. */
export interface PinFile {
  read(): Promise<{ bytes: Uint8Array; rev: string } | null>;
  /** Rejects with `conflict` when the file's revision is not `ifRev`; null means it must not exist yet. */
  write(bytes: Uint8Array, ifRev: string | null): Promise<void>;
  seen(): Promise<number>;
  /** Remembers the counter, and the digest of the bytes read or written at it when a file keeps one. */
  note(counter: number, digest?: string): Promise<void>;
  /** The digest noted with the counter; undefined when none was kept, as for a counter an earlier build wrote. */
  digest?(): Promise<string | undefined>;
}

/**
 * One file of pins in the account folder, sealed under the account key, with a counter each device remembers. `T` is
 * what the sealed JSON holds beside `counter`.
 */
export interface SealedPins<T> {
  readonly path: string;
  readonly format: 'share-pins' | 'collection-pins';
  /** The HKDF info and the first MAC field of the associated data. */
  readonly info: string;
  readonly label: string;
  /** The device key, under the sync's prefix, that keeps the highest counter seen. */
  readonly counterKey: 'sharePins' | 'collectionPins';
  empty(): T;
  /** Null when what the file holds is not a `T`. */
  read(plain: Record<string, unknown>): T | null;
  write(value: T): Record<string, unknown>;
}

interface Loaded<T> {
  readonly counter: number;
  readonly value: T;
  readonly rev: string | null;
}

const given = new WeakMap<Sync, Map<string, PinFile>>();

/** Puts `file` in place of the account folder as where `sync` keeps the pin file at `path`, for a sync not made by `createSync`. */
export const usePinFile = (sync: Sync, file: PinFile, path: string = PINS_PATH): void => {
  const files = given.get(sync) ?? new Map<string, PinFile>();
  files.set(path, file);
  given.set(sync, files);
};

function pinFileOf(sync: Sync, spec: SealedPins<unknown>): PinFile {
  const file = given.get(sync)?.get(spec.path);
  if (file) return file;
  const { root, withToken, kv, keys, now } = internalsOf(sync);
  return {
    read: () => withToken((token) => root.read(token, spec.path)),
    write: async (bytes, ifRev) => void (await withToken((token) => root.write(token, spec.path, new Uint8Array(bytes), ifRev, now()))),
    seen: async () => seenOf(await kv.get(keys[spec.counterKey])).counter,
    digest: async () => seenOf(await kv.get(keys[spec.counterKey])).digest,
    note: (counter, digest) => kv.set(keys[spec.counterKey], seenText(counter, digest)),
  };
}

/** What a device remembers of a pin file: the highest counter, and the digest of the bytes it last read or wrote at it. */
export function seenOf(text: string | undefined): { counter: number; digest?: string } {
  if (text?.startsWith('{')) {
    try {
      const v = JSON.parse(text) as { counter?: unknown; digest?: unknown };
      if (whole(v.counter)) return typeof v.digest === 'string' ? { counter: v.counter, digest: v.digest } : { counter: v.counter };
    } catch {}
    return { counter: 0 };
  }
  return { counter: Number(text ?? 0) || 0 };
}

/** The device entry for a counter, as a bare number while no digest goes with it. */
export const seenText = (counter: number, digest?: string): string => (digest === undefined ? String(counter) : JSON.stringify({ counter, digest }));

/** A digest of the bytes of a pin file as stored, so a file rewritten at the same counter is told from the one this device read. */
export const digestOf = async (bytes: Uint8Array): Promise<string> => b64url(await sha256(new Uint8Array(bytes)));

/** One email as every device pins it, so the address a person typed twice in two ways is one pin. */
export const pinEmail = (email: string): string => email.trim().toLowerCase();

const FORMAT = 1;
const aesKey = async (accountKey: Uint8Array, info: string) => crypto.subtle.importKey('raw', await hkdf(accountKey, info), 'AES-GCM', false, ['encrypt', 'decrypt']);
export const whole = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
const damaged = (spec: SealedPins<unknown>) => new SyncError('unreadable', `${spec.path}, which this account's pins are kept in, does not open with this account's key`);

async function accountKeys(sync: Sync): Promise<Uint8Array[]> {
  const retired = await sync.retiredKeys().then(
    (r) => r.keys.map((k) => k.accountKey),
    () => [],
  );
  return [await sync.accountKey(), ...retired.reverse()];
}

function readPlain<T>(spec: SealedPins<T>, plain: Uint8Array): { counter: number; value: T } | null {
  let v: unknown;
  try {
    v = JSON.parse(fromUtf8(plain));
  } catch {
    return null;
  }
  const d = v as Record<string, unknown> | null;
  if (!d || typeof d !== 'object' || Array.isArray(d) || !whole(d.counter)) return null;
  const value = spec.read(d);
  return value === null ? null : { counter: d.counter, value };
}

async function load<T>(sync: Sync, spec: SealedPins<T>, file: PinFile): Promise<Loaded<T>> {
  const [found, seen, lastDigest] = await Promise.all([file.read(), file.seen(), file.digest?.()]);
  // The account's own devices never delete the file, so a device that has seen one and now finds none was handed
  // a store that dropped it, which would make every pin a first sight again.
  if (!found) {
    if (seen > 0) throw new SyncError('rolled-back', `${spec.path} is gone from the store, and this device has seen it`);
    return { counter: 0, value: spec.empty(), rev: null };
  }
  let e: { format?: unknown; account?: unknown; nonce?: unknown; sealed?: unknown } | null;
  try {
    e = JSON.parse(fromUtf8(found.bytes)) as typeof e;
  } catch {
    throw damaged(spec);
  }
  if (!e || typeof e !== 'object') throw damaged(spec);
  if (isNewer(spec.format, e.format)) throw updateNeeded(spec.format, e.format, spec.path);
  if (e.format !== FORMAT || typeof e.account !== 'string' || typeof e.nonce !== 'string' || typeof e.sealed !== 'string') throw damaged(spec);
  const keys = await accountKeys(sync);
  for (const [index, key] of keys.entries()) {
    if ((await keyIdOf(key)) !== e.account) continue;
    let plain: Uint8Array;
    try {
      plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(e.nonce), additionalData: fields(spec.label, FORMAT, e.account) }, await aesKey(key, spec.info), fromB64url(e.sealed)));
    } catch {
      throw damaged(spec);
    }
    const read = readPlain(spec, plain);
    if (!read) throw damaged(spec);
    if (read.counter < seen) throw new SyncError('rolled-back', `${spec.path} in the store is older than a copy this device has already seen`);
    // A rotation seals the file again under the new key, so one still under a retired key is either untouched since
    // this device read it or written by whoever still holds that key.
    // The counter alone does not tell it from a rewrite at the same counter, which the retired key's holder can make.
    const digest = await digestOf(found.bytes);
    if (index > 0 && (read.counter !== seen || (lastDigest !== undefined && lastDigest !== digest))) throw new SyncError('unreadable', `${spec.path} is sealed under an account key that was replaced, and is not the file this device last read`);
    if (read.counter > seen || (index === 0 && file.digest && lastDigest !== digest)) await file.note(read.counter, digest);
    return { ...read, rev: found.rev };
  }
  throw damaged(spec);
}

async function save<T>(sync: Sync, spec: SealedPins<T>, file: PinFile, state: Loaded<T>): Promise<void> {
  const counter = Math.max(state.counter, await file.seen()) + 1;
  const accountKey = await sync.accountKey();
  const account = await keyIdOf(accountKey);
  const plain = utf8(JSON.stringify({ counter, ...spec.write(state.value) }));
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: fields(spec.label, FORMAT, account) }, await aesKey(accountKey, spec.info), plain));
  const bytes = utf8(JSON.stringify({ format: FORMAT, account, nonce: b64url(nonce), sealed: b64url(sealed) }));
  await file.write(bytes, state.rev);
  await file.note(counter, await digestOf(bytes));
}

/** The highest counter this device has read or written in a pin file. */
export interface PinCounter {
  seen(): Promise<number>;
  /** The digest of the bytes noted with the counter; undefined when none was kept. */
  digest?(): Promise<string | undefined>;
  note(counter: number, digest?: string): Promise<void>;
}

/**
 * Seals the pin file at `spec.path` again under `newKey` when it is under `oldKey`, with the counter one higher. Leaves
 * a file that is missing, under another key or damaged as it is.
 *
 * Without `last` the caller is the device that made the rotation and so knows the file was written before it, and a
 * write another device got in first is given up on. With `last` the caller took the new key from another device and
 * the file may have been written under the retired key after the rotation, so it is sealed again only when it is the
 * one this device last read (its counter and, where one was kept, its digest), and a lost write race is read again.
 */
export async function resealPinFile<T>(io: PinIo, spec: SealedPins<T>, newKey: Uint8Array, oldKey: Uint8Array, last?: PinCounter): Promise<void> {
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const found = await io.withToken((token) => io.root.read(token, spec.path));
    if (!found) return;
    let e: { format?: unknown; account?: unknown; nonce?: unknown; sealed?: unknown } | null;
    try {
      e = JSON.parse(fromUtf8(found.bytes)) as typeof e;
    } catch {
      return;
    }
    if (!e || e.format !== FORMAT || typeof e.nonce !== 'string' || typeof e.sealed !== 'string' || e.account !== (await keyIdOf(oldKey))) return;
    let plain: Record<string, unknown>;
    try {
      plain = JSON.parse(fromUtf8(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(e.nonce), additionalData: fields(spec.label, FORMAT, e.account) }, await aesKey(oldKey, spec.info), fromB64url(e.sealed)))));
    } catch {
      return;
    }
    if (!whole(plain.counter)) return;
    if (last) {
      const seen = await last.seen();
      if (seen === 0 || plain.counter !== seen) return;
      const read = await last.digest?.();
      if (read !== undefined && read !== (await digestOf(found.bytes))) return;
    }
    const account = await keyIdOf(newKey);
    const nonce = crypto.getRandomValues(new Uint8Array(NONCE));
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: fields(spec.label, FORMAT, account) }, await aesKey(newKey, spec.info), utf8(JSON.stringify({ ...plain, counter: plain.counter + 1 }))));
    const bytes = utf8(JSON.stringify({ format: FORMAT, account, nonce: b64url(nonce), sealed: b64url(sealed) }));
    try {
      await io.withToken((token) => io.root.write(token, spec.path, bytes, found.rev, io.now()));
    } catch (error) {
      if (!(error instanceof SyncError && error.code === 'conflict')) throw error;
      if (last) continue;
      return;
    }
    if (last) await last.note(plain.counter + 1, await digestOf(bytes));
    return;
  }
}

/** What a pin file is read and written through, where a rotation has no {@link Sync} to ask. */
export interface PinIo {
  readonly root: SyncProvider;
  readonly withToken: <T>(task: (token: string) => Promise<T>) => Promise<T>;
  readonly now: () => number;
}

/** What the pin file at `spec.path` holds now, read fresh from the store. */
export async function readPins<T>(sync: Sync, spec: SealedPins<T>): Promise<T> {
  return (await load(sync, spec, pinFileOf(sync, spec as SealedPins<unknown>))).value;
}

/** Runs `change` on the pins, read fresh, until a write lands or `change` has nothing to write. */
export async function updatePins<T>(sync: Sync, spec: SealedPins<T>, change: (value: T) => boolean): Promise<void> {
  const file = pinFileOf(sync, spec as SealedPins<unknown>);
  for (let attempt = 1; ; attempt++) {
    const state = await load(sync, spec, file);
    if (!change(state.value)) return;
    try {
      return await save(sync, spec, file, state);
    } catch (e) {
      if (!(e instanceof SyncError && e.code === 'conflict') || attempt >= ATTEMPTS) throw e;
    }
  }
}

interface Pin {
  readonly account: string;
  readonly key: string;
  readonly at: number;
  /** When the user confirmed the safety code in person, and this account's own sharing key in that code. */
  readonly checked?: PinChecked;
}

/** A pin's checked mark. It lives only on the pin it was made for, so a key change drops it. */
export interface PinChecked {
  readonly at: number;
  readonly mine: string;
}


// A mark that does not read is shown as not checked, which only asks the user to compare again.
function checkedOf(v: unknown): { checked?: PinChecked } {
  const c = v as { at?: unknown; mine?: unknown } | null | undefined;
  return c && typeof c === 'object' && whole(c.at) && typeof c.mine === 'string' && B64URL_KEY.test(c.mine) ? { checked: { at: c.at, mine: c.mine } } : {};
}

export const SHARE_PINS: SealedPins<Map<string, Pin>> = {
  path: PINS_PATH,
  format: 'share-pins',
  info: 'keepwell share pins v1',
  label: 'share pins',
  counterKey: 'sharePins',
  empty: () => new Map(),
  read: (d) => {
    if (!Array.isArray(d.pins)) return null;
    const pins = new Map<string, Pin>();
    for (const p of d.pins as unknown[]) {
      const e = p as { email?: unknown; account?: unknown; key?: unknown; at?: unknown } | null;
      if (!e || typeof e.email !== 'string' || typeof e.account !== 'string' || typeof e.key !== 'string' || !B64URL_KEY.test(e.key) || !whole(e.at)) return null;
      pins.set(e.email, { account: e.account, key: e.key, at: e.at, ...checkedOf((p as { checked?: unknown }).checked) });
    }
    return pins;
  },
  write: (pins) => ({ pins: [...pins].map(([email, p]) => ({ email, account: p.account, key: p.key, at: p.at, ...(p.checked ? { checked: { at: p.checked.at, mine: p.checked.mine } } : {}) })) }),
};
const update = (sync: Sync, change: (pins: Map<string, Pin>) => boolean) => updatePins(sync, SHARE_PINS, change);

const sameKey = (pin: Pin, key: SyncShareKey) => pin.account === key.account && pin.key === key.publicKey;
const keyOf = (pin: Pin): SyncShareKey => ({ account: pin.account, publicKey: pin.key });

/**
 * Holds the key the account server gave for `email` to the one pinned for it: pins it when there is none, resolves
 * when it is the same, and rejects with `key-changed` when it is not, before anything is sealed to it.
 */
export async function holdToPin(sync: Sync, email: string, offered: SyncShareKey): Promise<void> {
  if (typeof offered.account !== 'string' || offered.account === '' || !B64URL_KEY.test(offered.publicKey)) throw new SyncError('http', 'the account server answered a sharing key lookup with no account or key');
  const at = pinEmail(email);
  await update(sync, (pins) => {
    const pin = pins.get(at);
    if (!pin) {
      pins.set(at, { account: offered.account, key: offered.publicKey, at: Date.now() });
      return true;
    }
    if (sameKey(pin, offered)) return false;
    const change: SyncKeyChange = { email: at, pinned: keyOf(pin), offered: { account: offered.account, publicKey: offered.publicKey } };
    throw new SyncError('key-changed', `the sharing key Tiamat gives for ${at} is not the one this account pinned for them`, undefined, undefined, undefined, change);
  });
}

/** Moves the pin for `change.email` from `change.pinned` to `change.offered`. */
export async function acceptKeyChange(sync: Sync, change: SyncKeyChange): Promise<void> {
  if (!B64URL_KEY.test(change.offered.publicKey) || change.offered.account === '') throw new TypeError('a sharing key is an account id and 43 characters of base64url');
  const at = pinEmail(change.email);
  await update(sync, (pins) => {
    const pin = pins.get(at);
    if (pin && sameKey(pin, change.offered)) return false;
    if (!pin || !sameKey(pin, change.pinned)) throw new SyncError('conflict', `the key pinned for ${at} is no longer the one this change replaces; share again to see what it is now`);
    pins.set(at, { account: change.offered.account, key: change.offered.publicKey, at: Date.now() });
    return true;
  });
}

/** The key pinned for `email` and its checked mark, read fresh; null when the account has none for it. */
export async function pinnedKey(sync: Sync, email: string): Promise<{ key: SyncShareKey; checked: PinChecked | null } | null> {
  const pin = (await readPins(sync, SHARE_PINS)).get(pinEmail(email));
  return pin ? { key: keyOf(pin), checked: pin.checked ?? null } : null;
}

/**
 * Marks the pin for `email` checked against this account's sharing key `mine`, only while it is still `theirs`:
 * rejects with `conflict` when it is not, so a mark never lands on a key the user did not compare.
 */
export async function markPinChecked(sync: Sync, email: string, theirs: SyncShareKey, mine: string): Promise<void> {
  const at = pinEmail(email);
  await update(sync, (pins) => {
    const pin = pins.get(at);
    if (!pin || !sameKey(pin, theirs)) throw new SyncError('conflict', `the key pinned for ${at} is no longer the one this code was made with; show the code again`);
    if (pin.checked?.mine === mine) return false;
    pins.set(at, { ...pin, checked: { at: Date.now(), mine } });
    return true;
  });
}
