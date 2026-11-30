/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Trusted accounts: who may send this account files, and who it can send to. Two accounts get onto each other's
 * lists by passing a code in person or by message; nothing is addressed by email, so a stranger has nothing to aim
 * at. SPEC.md "Trusted accounts" has the formats.
 */
import { keyIdOf } from './account.js';
import { aesKey, b64url, fields, fromB64url, fromUtf8, hex, hkdf, randomBytes, sha256, utf8 } from './bytes.js';
import type { Sync } from './engine.js';
import { isNewer, updateNeeded } from './formats.js';
import { bearer, caller, type SyncRequestOptions } from './http.js';
import { isPersonName, signedBy } from './shares.js';
import { lockAware } from './tiamat.js';
import { SyncError } from './types.js';

const ORIGIN = 'https://account.trytiamat.com';
const FORMAT = 1;
const KEY_BYTES = 32;
const CODE_BYTES = 16;
const NONCE = 12;
const CODE = /^[A-Za-z0-9_-]{22}$/;
const B64URL_KEY = /^[A-Za-z0-9_-]{43}$/;
const ID = /^[0-9a-f]{32}$/;

/**
 * One entry of an account's trusted list.
 * @public
 */
export interface SyncTrusted {
  /** The entry's id, for {@link SyncTrustedAccounts.remove}. */
  readonly id: string;
  /** `sender`: they may send this account files. `destination`: this account can send files to them. */
  readonly kind: 'sender' | 'destination';
  /** The name this account saved them under. Show it as text. */
  readonly name: string;
  /** Epoch ms the entry was added. */
  readonly createdAt: number;
  /** Epoch ms the entry stops working; null for one with no end. */
  readonly expiresAt: number | null;
}

/**
 * What the other side of an exchange has said so far.
 * @public
 */
export interface SyncTrustAnswer {
  /** What they call themselves, or null while they have said nothing. It is their claim: the person who handed over or took the code is who it speaks for. */
  readonly name: string | null;
  /** Whether they have answered, with or without letting this account send to them. The maker of a code is asked first, so for the one who joined this is whether the maker answered back. */
  readonly answered: boolean;
  /** The entry that lets this account send to them, saved as soon as their answer carrying it is read; null when they have not let it, or their grant has ended. */
  readonly destination: SyncTrusted | null;
}

/**
 * An exchange between two accounts under one code, as one of the two sees it.
 * @public
 */
export interface SyncTrustExchange {
  /** The code to show as a QR code or pass by message. Whoever holds it can take part, so hand it to one person. */
  readonly code: string;
  /** Reads what the other side has said, and saves the entry that lets this account send to them when they allowed it. */
  check(): Promise<SyncTrustAnswer>;
  /**
   * Lets the other side send this account files: saves them as a sender under `name` (what they call themselves when
   * left out) until `expiresAt` (no end when left out), and tells them. Rejects with `conflict` when this side has
   * already answered, and with a `TypeError` while the other side's name is not known and none is given.
   */
  allow(options?: { name?: string; expiresAt?: number }): Promise<SyncTrusted>;
  /** Answers without letting the other side send, so they stop waiting. Rejects with `conflict` when this side has already answered. */
  decline(): Promise<void>;
}

/**
 * The trusted accounts of one Tiamat account, from {@link trustedAccounts}.
 * @public
 */
export interface SyncTrustedAccounts {
  /** Every entry still in force, oldest first. An entry sealed under a key this device does not hold is left out. Rejects with `update-needed` for an entry in a later format. */
  list(): Promise<SyncTrusted[]>;
  /** Removes an entry at once. Removing a sender stops their sends; removing a destination only forgets how to send to them. */
  remove(id: string): Promise<void>;
  /** Starts an exchange and returns its code. `name` is what this account calls itself to the other side. The code works for 24 hours. */
  invite(options: { name: string }): Promise<SyncTrustExchange>;
  /** The exchange of a code this account made with {@link SyncTrustedAccounts.invite}, for an app that was closed in between. */
  resume(code: string, options: { name: string }): SyncTrustExchange;
  /** Joins the exchange of a code someone else made. Rejects with `not-shared` when the code is unknown or has ended, and `invalid-name` when it is not a code. */
  join(code: string, options: { name: string }): Promise<SyncTrustExchange>;
}

/**
 * Options for {@link trustedAccounts}.
 * @public
 */
export interface SyncTrustedAccountsOptions extends SyncRequestOptions {
  /** The account server. Default `https://account.trytiamat.com`. */
  readonly origin?: string;
  /** Replaces the global `fetch`, for tests. */
  readonly fetch?: typeof fetch;
}

/** What an entry holds sealed: the saved name, the key the two accounts share and, for a destination, the token a send carries. */
export interface TrustSecret {
  readonly name: string;
  readonly pairKey: Uint8Array;
  readonly token: Uint8Array | null;
}
/** An entry with what it holds sealed, for the code that sends and receives. */
export interface TrustEntry extends SyncTrusted {
  readonly secret: TrustSecret;
}

type Kind = SyncTrusted['kind'];
type Slot = 'hello' | 'a' | 'b';
interface Grant {
  readonly token: Uint8Array;
  readonly pairKey: Uint8Array;
  readonly expiresAt: number | null;
}
interface Message {
  readonly name: string;
  readonly grant: Grant | null;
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
const keyOf = (v: unknown): Uint8Array | null => (str(v) && B64URL_KEY.test(v) ? fromB64url(v) : null);
const endOf = (v: unknown): number | null | undefined => (v === null || v === undefined ? null : typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : undefined);
const derived = async (key: Uint8Array, info: string) => aesKey(await hkdf(key, info));

async function seal(key: CryptoKey, plain: unknown, aad: Uint8Array<ArrayBuffer>): Promise<{ nonce: string; sealed: string }> {
  const nonce = randomBytes(NONCE);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, key, utf8(JSON.stringify(plain))));
  return { nonce: b64url(nonce), sealed: b64url(sealed) };
}
async function open(key: CryptoKey, e: Record<string, unknown>, aad: Uint8Array<ArrayBuffer>): Promise<Record<string, unknown> | null> {
  if (!str(e.nonce) || !str(e.sealed)) return null;
  try {
    return parse(fromUtf8(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(e.nonce), additionalData: aad }, key, fromB64url(e.sealed)))));
  } catch {
    return null;
  }
}

// The id and the kind are bound in, so the server cannot hand a sender's key back as a destination's or move it to another entry.
const entryAad = (id: string, kind: Kind, account: string) => fields('trust entry', FORMAT, id, kind, account);

/** An entry's sealed part: its secret under the account key, naming which account key sealed it. */
export async function sealTrustEntry(o: { id: string; kind: Kind; secret: TrustSecret; accountKey: Uint8Array }): Promise<string> {
  const account = await keyIdOf(o.accountKey);
  const plain = { name: o.secret.name, pairKey: b64url(o.secret.pairKey), ...(o.secret.token ? { token: b64url(o.secret.token) } : {}) };
  return JSON.stringify({ format: FORMAT, account, ...(await seal(await derived(o.accountKey, 'keepwell trust v1 entry'), plain, entryAad(o.id, o.kind, account))) });
}

/**
 * The secret in an entry's sealed part, opened with whichever of `accountKeys` sealed it; null when none does or it
 * is not an entry of this kind. Rejects with `update-needed` for a later format.
 */
export async function openTrustEntry(o: { id: string; kind: Kind; sealed: string; accountKeys: readonly Uint8Array[] }): Promise<TrustSecret | null> {
  const e = parse(o.sealed);
  if (e && isNewer('trusted-accounts', e.format)) throw updateNeeded('trusted-accounts', e.format, `trusted entry ${o.id}`);
  if (!e || e.format !== FORMAT || !str(e.account)) return null;
  for (const accountKey of o.accountKeys) {
    if ((await keyIdOf(accountKey)) !== e.account) continue;
    const plain = await open(await derived(accountKey, 'keepwell trust v1 entry'), e, entryAad(o.id, o.kind, e.account));
    const pairKey = keyOf(plain?.pairKey);
    const token = plain?.token === undefined ? null : keyOf(plain.token);
    // A destination is of no use without its token, and a sender's entry never holds one.
    if (!plain || !isPersonName(plain.name) || !pairKey || (o.kind === 'destination' ? !token : plain.token !== undefined)) return null;
    return { name: plain.name, pairKey, token };
  }
  return null;
}

/** What a code stands for: where on the server its messages are left, and the key they are sealed under. */
export async function trustCodeKeys(code: string): Promise<{ id: string; key: CryptoKey }> {
  if (!CODE.test(code)) throw new SyncError('invalid-name', 'this is not a trusted account code');
  const secret = fromB64url(code);
  return { id: hex((await hkdf(secret, 'keepwell trust v1 exchange id')).subarray(0, 16)), key: await derived(secret, 'keepwell trust v1 exchange') };
}

const messageAad = (id: string, slot: Slot) => fields('trust exchange', FORMAT, id, slot);

/** One message of an exchange, sealed under the code's key for its slot, so it cannot be replayed into another slot or exchange. */
export async function sealTrustMessage(o: { id: string; key: CryptoKey; slot: Slot; message: Message }): Promise<string> {
  const { name, grant } = o.message;
  const plain = { name, grant: grant && { token: b64url(grant.token), pairKey: b64url(grant.pairKey), expiresAt: grant.expiresAt } };
  return JSON.stringify({ format: FORMAT, ...(await seal(o.key, plain, messageAad(o.id, o.slot))) });
}

/** The message in a slot, or null when it does not open under the code or is not one this build would write. Rejects with `update-needed` for a later format. */
export async function openTrustMessage(o: { id: string; key: CryptoKey; slot: Slot; sealed: string }): Promise<Message | null> {
  const e = parse(o.sealed);
  if (e && isNewer('trusted-accounts', e.format)) throw updateNeeded('trusted-accounts', e.format, `trusted account exchange ${o.id}`);
  if (!e || e.format !== FORMAT) return null;
  const plain = await open(o.key, e, messageAad(o.id, o.slot));
  if (!plain || !isPersonName(plain.name)) return null;
  if (plain.grant === null || plain.grant === undefined) return { name: plain.name, grant: null };
  const g = plain.grant as Record<string, unknown>;
  const token = keyOf(g.token);
  const pairKey = keyOf(g.pairKey);
  const expiresAt = endOf(g.expiresAt);
  // The first message only greets: a grant there would let anyone who saw the code send to its maker.
  if (o.slot === 'hello' || typeof g !== 'object' || !token || !pairKey || expiresAt === undefined) return null;
  return { name: plain.name, grant: { token, pairKey, expiresAt } };
}

// Both ids come from the token through a one-way step with its own label, so the server cannot match one account's
// sender entry to the other's destination entry, and saving the same grant twice is one entry.
export const entryId = async (token: Uint8Array, kind: Kind) => hex((await hkdf(token, `keepwell trust v1 ${kind} id`)).subarray(0, 16));

interface ServerTrust {
  id?: unknown;
  kind?: unknown;
  sealed?: unknown;
  createdAt?: unknown;
  expiresAt?: unknown;
}

/** The trusted list with its secrets, for the code that sends and receives. */
export function trustEntries(sync: Sync, options: SyncTrustedAccountsOptions = {}) {
  const { origin = ORIGIN, fetch: fetchFn = (...a) => fetch(...a), ...request } = options;
  const call = lockAware(caller(fetchFn, request));
  const signed = signedBy(sync);
  const json = (method: string, path: string, body?: unknown, handled: readonly number[] = []) =>
    signed((token) => call(`${origin}${path}`, { method, headers: { ...bearer(token), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, handled));
  // Retired keys open what was sealed before a rotation; a missing or altered retired-keys file only loses those.
  const accountKeys = async (): Promise<Uint8Array[]> => {
    const current = await sync.accountKey();
    const retired = await sync.retiredKeys().then(
      (r) => r.keys.map((k) => k.accountKey),
      () => [],
    );
    return [current, ...retired.reverse()];
  };
  return {
    json,
    async entries(): Promise<TrustEntry[]> {
      const res = await json('GET', '/v1/trust');
      const rows = ((await res.json()) as { trust?: ServerTrust[] }).trust ?? [];
      const keys = await accountKeys();
      const out: TrustEntry[] = [];
      for (const r of rows) {
        if (!str(r.id) || !ID.test(r.id) || (r.kind !== 'sender' && r.kind !== 'destination') || !str(r.sealed) || typeof r.createdAt !== 'number') continue;
        const secret = await openTrustEntry({ id: r.id, kind: r.kind, sealed: r.sealed, accountKeys: keys });
        if (secret) out.push({ id: r.id, kind: r.kind, name: secret.name, createdAt: r.createdAt, expiresAt: typeof r.expiresAt === 'number' ? r.expiresAt : null, secret });
      }
      return out;
    },
    /** Stores an entry under the id its token gives, and returns it as the list would. */
    async save(kind: Kind, token: Uint8Array, secret: TrustSecret, expiresAt: number | null): Promise<SyncTrusted> {
      const id = await entryId(token, kind);
      const sealed = await sealTrustEntry({ id, kind, secret, accountKey: await sync.accountKey() });
      const tokenHash = kind === 'sender' ? { tokenHash: hex(await sha256(new Uint8Array(token))) } : {};
      const res = await json('PUT', `/v1/trust/${id}`, { kind, ...tokenHash, sealed, ...(expiresAt === null ? {} : { expiresAt }) }, [409]);
      if (res.status === 409) {
        const said = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
        throw new SyncError('http', said === 'too_many' ? 'this account already holds as many trusted accounts as it can' : 'the server holds another entry under this id', 409);
      }
      const now = Date.now();
      return { id, kind, name: secret.name, createdAt: now, expiresAt };
    },
  };
}

/**
 * The trusted accounts of one Tiamat account. `sync` is a paired sync over {@link tiamat}: its access token signs
 * the requests, and its account key seals each entry, so the server sees no name, token or shared key. It does see which two accounts
 * wrote to one exchange, and when each then saved an entry.
 * Being trusted is one-way and each side's own choice: a sender entry lets someone send here, a destination entry
 * lets this account send there.
 * @public
 */
export function trustedAccounts(sync: Sync, options: SyncTrustedAccountsOptions = {}): SyncTrustedAccounts {
  const store = trustEntries(sync, options);
  const personName = (name: unknown, what: string): string => {
    if (!isPersonName(name)) throw new TypeError(`${what} is 1 to 64 characters with no control or hidden character`);
    return name;
  };

  const exchange = (code: string, id: string, key: CryptoKey, mine: Exclude<Slot, 'hello'>, myName: string): SyncTrustExchange => {
    const theirs: Slot = mine === 'a' ? 'b' : 'a';
    const read = async (): Promise<{ hello: Message | null; answer: Message | null }> => {
      const res = await store.json('GET', `/v1/trust/exchange/${id}`, undefined, [404]);
      if (res.status === 404) throw new SyncError('not-shared', 'this code is unknown or has ended', 404);
      const slots = ((await res.json()) as { slots?: Record<string, unknown> }).slots ?? {};
      const at = async (slot: Slot) => (str(slots[slot]) ? openTrustMessage({ id, key, slot, sealed: slots[slot] }) : null);
      // Answers outlive nothing: without a hello still there, the code has ended whatever else is left.
      const hello = await at('hello');
      if (!hello) throw new SyncError('not-shared', 'this code is unknown or has ended', 404);
      return { hello: mine === 'b' ? hello : null, answer: await at(theirs) };
    };
    const leave = async (slot: Slot, message: Message) => {
      const res = await store.json('PUT', `/v1/trust/exchange/${id}/${slot}`, { sealed: await sealTrustMessage({ id, key, slot, message }) }, [409, 429]);
      if (res.status === 409) throw new SyncError('conflict', 'this side of the exchange has already answered', 409);
      if (res.status === 429) throw new SyncError('http', 'this account has too many exchanges waiting; try again tomorrow', 429);
    };
    return {
      code,
      async check() {
        const { hello, answer } = await read();
        const name = answer?.name ?? hello?.name ?? null;
        // A grant whose end has passed lets nothing through, so it is not saved.
        const grant = answer?.grant && (answer.grant.expiresAt === null || answer.grant.expiresAt > Date.now()) ? answer.grant : null;
        // Saved under their own name; the app renames by removing and saving again if the person wants another.
        const destination = grant && answer ? await store.save('destination', grant.token, { name: answer.name, pairKey: grant.pairKey, token: grant.token }, grant.expiresAt) : null;
        return { name, answered: answer !== null, destination };
      },
      async allow({ name, expiresAt } = {}) {
        if (expiresAt !== undefined && (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())) throw new TypeError('a trusted account ends at a time still to come, in epoch ms');
        let label = name;
        if (label === undefined) {
          const { hello, answer } = await read();
          label = answer?.name ?? hello?.name;
        }
        if (label === undefined) throw new TypeError('the other side has not said its name yet, so give the name to save it under');
        personName(label, 'the name to save them under');
        const token = randomBytes(KEY_BYTES);
        const pairKey = randomBytes(KEY_BYTES);
        const end = expiresAt ?? null;
        const saved = await store.save('sender', token, { name: label, pairKey, token: null }, end);
        try {
          await leave(mine, { name: myName, grant: { token, pairKey, expiresAt: end } });
        } catch (e) {
          // The token never reached them, so the entry would only take a place in the list.
          await store.json('DELETE', `/v1/trust/${saved.id}`).catch(() => {});
          throw e;
        }
        return saved;
      },
      decline: () => leave(mine, { name: myName, grant: null }),
    };
  };

  return {
    list: async () => (await store.entries()).map(({ secret: _secret, ...entry }) => entry),
    async remove(id) {
      if (!ID.test(id)) throw new TypeError('a trusted entry id is 32 hex digits');
      await store.json('DELETE', `/v1/trust/${id}`);
    },
    async invite({ name }) {
      personName(name, 'your name');
      const code = b64url(randomBytes(CODE_BYTES));
      const { id, key } = await trustCodeKeys(code);
      const res = await store.json('PUT', `/v1/trust/exchange/${id}/hello`, { sealed: await sealTrustMessage({ id, key, slot: 'hello', message: { name, grant: null } }) }, [429]);
      if (res.status === 429) throw new SyncError('http', 'this account has too many exchanges waiting; try again tomorrow', 429);
      return exchange(code, id, key, 'a', name);
    },
    resume(code, { name }) {
      personName(name, 'your name');
      if (!CODE.test(code)) throw new SyncError('invalid-name', 'this is not a trusted account code');
      // The keys are worked out on first use, so resuming needs no request and no await.
      let keys: Promise<{ id: string; key: CryptoKey }> | null = null;
      const ready = () => (keys ??= trustCodeKeys(code));
      const made = async () => {
        const { id, key } = await ready();
        return exchange(code, id, key, 'a', name);
      };
      return { code, check: async () => (await made()).check(), allow: async (o) => (await made()).allow(o), decline: async () => (await made()).decline() };
    },
    async join(code, { name }) {
      personName(name, 'your name');
      const { id, key } = await trustCodeKeys(code);
      const joined = exchange(code, id, key, 'b', name);
      // Reading it now tells a mistyped or ended code from a good one before the person is asked anything.
      const { name: theirs } = await joined.check();
      if (theirs === null) throw new SyncError('not-shared', 'this code does not open its exchange');
      return joined;
    },
  };
}
