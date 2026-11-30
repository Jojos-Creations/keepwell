/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * The client for shared collections on Tiamat Drive: making one, inviting, answering an invite, reading and adding
 * entries, and changing who is in it. The formats and checks are in collections.ts; SPEC.md "Shared collections" holds
 * the rules, and the account server's README the routes.
 */
import type { CollectionPerson, CollectionRecord, CollectionRole, CollectionWrite } from './collectionCheck.js';
import { entryHash, parseRecord } from './collectionCheck.js';
import { updateNeeded } from './formats.js';
import {
  acceptEntry,
  type CollectionInvite,
  type CollectionKind,
  collectionKeyId,
  matchGrant,
  newCollectionId,
  newCollectionSigner,
  newReadingKey,
  type NumberedKey,
  type OpenedGrant,
  openEarlier,
  openEntry,
  openGrant,
  readRecord,
  sealEarlier,
  sealEntry,
  sealGrant,
  type SigningPair,
  signRecord,
  signWrite,
} from './collections.js';
import type { Sync } from './engine.js';
import { hex, sha256, utf8 } from './bytes.js';
import { bearer, caller, pageLimit, type SyncRequestOptions } from './http.js';
import { collectionPins, noteEntries, pinCollection, seenEntries } from './collectionPins.js';
import { holdToPin } from './sharePins.js';
import { fileShares, shareKeyOf, signedBy } from './shares.js';
import { lockAware } from './tiamat.js';
import { SyncError } from './types.js';

const ORIGIN = 'https://account.trytiamat.com';
const MAX_KEPT = 10_000;

/**
 * What the account remembers of a collection one of its devices has taken a record of: the owner key, and the
 * generation below which it takes no record (its floor).
 * @public
 */
export interface SyncCollectionPin {
  readonly ownerKey: string;
  readonly floor: number;
}

/**
 * A store of {@link SyncCollectionPin}s an app kept itself. The client keeps its pins sealed in the account's own
 * folder, shared by every device of the account; a pin found here and not there is taken as one this device made
 * before, and each pin is still written here.
 * @public
 */
export interface SyncCollectionPins {
  get(id: string): Promise<SyncCollectionPin | null> | SyncCollectionPin | null;
  set(id: string, pin: SyncCollectionPin): Promise<void> | void;
}

/**
 * Options for {@link sharedCollections}.
 * @public
 */
export interface SyncCollectionsOptions extends SyncRequestOptions {
  /** The account server's origin, default `https://account.trytiamat.com`. */
  readonly origin?: string;
  /** Replaces the global `fetch`, for tests. */
  readonly fetch?: typeof fetch;
  /**
   * Pins this app kept itself, read as pins this device took before.
   * @deprecated The client keeps pins in the account's folder; this is read only to carry older pins over.
   */
  readonly pins?: SyncCollectionPins;
}

/**
 * Where an account stands with a collection it was invited to: `later` is "Not now", which keeps the invite.
 * @public
 */
export type SyncCollectionStatus = 'invited' | 'later' | 'joined' | 'declined' | 'left';

/**
 * An invite waiting for this account's answer.
 * @public
 */
export interface SyncCollectionInviteCard {
  readonly id: string;
  readonly role: CollectionRole;
  readonly status: 'invited' | 'later';
  /** The owner's email as Tiamat knows it, or null for an account with none. The one thing here Tiamat vouches for. */
  readonly ownerEmail: string | null;
  /** What the owner said about it, signed by the owner key; null while its grant is not there or does not open. */
  readonly invite: CollectionInvite | null;
}

/**
 * One account in a collection, as its owner sees it.
 * @public
 */
export interface SyncCollectionMember {
  readonly account: string;
  readonly email: string | null;
  readonly role: CollectionRole;
  readonly status: SyncCollectionStatus;
  /** When it last answered, epoch ms; 0 before it has. */
  readonly changedAt: number;
}

/**
 * One entry of a collection, opened.
 * @public
 */
export interface SyncCollectionEntry {
  /** Its name in the collection, `e/` and the hash of its bytes. */
  readonly name: string;
  readonly body: Uint8Array;
}

/**
 * The collections this account owns and those it has joined.
 * @public
 */
export interface SyncCollectionList {
  readonly owned: readonly { readonly id: string; readonly generation: number; readonly limit: number; readonly used: number }[];
  readonly joined: readonly { readonly id: string; readonly generation: number; readonly role: CollectionRole; readonly ownerEmail: string | null }[];
}

/**
 * How much editors of all of one owner's shared collections together may write, and how much they have.
 * @public
 */
export interface SyncSharedLimit {
  /** Bytes editors may fill across every collection this account owns. */
  readonly limit: number;
  /** Bytes editors have written across them so far. The owner's own writes count only against its space. */
  readonly used: number;
}

/**
 * One collection, opened by its owner or by an account that joined it. The owner's calls reject with `unauthorized`
 * for a guest.
 * @public
 */
export interface SyncCollection {
  readonly id: string;
  readonly role: CollectionRole | 'owner';
  /** The record's generation when this was opened. */
  readonly generation: number;
  /** The name, kind and sender the owner gave it, signed by the owner key; null when the grant carries none. */
  readonly about: CollectionInvite | null;
  /** Every entry the record takes, opened. Entries that fail their checks or do not open are left out. */
  entries(): Promise<SyncCollectionEntry[]>;
  /**
   * Adds an entry, at most 64 KiB, and resolves its name. Rejects with `unauthorized` for a viewer, `conflict` when
   * the keys changed since this was opened (open it again), and `quota` when the space the owner allows editors across
   * all its shared collections, or the owner's own space, is full.
   */
  add(body: Uint8Array): Promise<string>;
  /** The owner only: every listed account with its status and email. */
  people(): Promise<SyncCollectionMember[]>;
  /**
   * The owner only: invites the account with `email`. One that declined or left is taken off and invited again as new.
   * Rejects with `not-shared` when no account has that email or it has never turned on sharing, `conflict` when it is
   * already listed and has not declined or left, `key-changed` as {@link SyncFileShares.shareWithAccount}
   * does for a key other than the one pinned for `email`, and `unauthorized` when the account is locked and this
   * device is not an admin or the founder.
   */
  invite(options: { email: string; role: CollectionRole }): Promise<void>;
  /**
   * The owner only: takes an account off, with new keys so nothing written from now on opens with what it held. An
   * account that declined or left stays listed, with that status in {@link SyncCollection.people}, until the owner
   * takes it off here: the account server's word alone takes nobody off. Rejects with `unauthorized` when the account
   * is locked and this device is not an admin or the founder.
   */
  remove(account: string): Promise<void>;
  /**
   * The owner only: changes an account's role. Making an editor a viewer gives the collection a new write key. Rejects
   * with `unauthorized` when the account is locked and this device is not an admin or the founder.
   */
  setRole(account: string, role: CollectionRole): Promise<void>;
  /**
   * The owner only: still sent, but the account server keeps one limit for all of an owner's shared collections and
   * ignores this.
   * @deprecated Use {@link SyncCollections.setSharedLimit}.
   */
  setLimit(bytes: number): Promise<void>;
  /**
   * The owner only: removes the collection and everything in it. Rejects with `unauthorized` when the account is
   * locked and this device is not an admin or the founder.
   */
  delete(): Promise<void>;
}

/**
 * Shared collections for one Tiamat account.
 * @public
 */
export interface SyncCollections {
  /**
   * Makes a collection owned by this account, inviting `people` (at most 50). `limit` is ignored by the account
   * server and may be left out; {@link SyncCollections.setSharedLimit} sets what editors may fill. `from` is what the owner calls themselves on the
   * invite. Rejects with `not-shared` for an email no account with sharing turned on has, `key-changed` as
   * {@link SyncFileShares.shareWithAccount} does, before anything is stored, and `unauthorized` when the account is
   * locked and this device is not an admin or the founder.
   */
  create(options: { kind: CollectionKind; name: string; /** @deprecated The account server ignores it; use {@link SyncCollections.setSharedLimit}. */ limit?: number; from?: string | null; people?: readonly { email: string; role: CollectionRole }[] }): Promise<SyncCollection>;
  /** The collections this account owns and those it joined. */
  list(): Promise<SyncCollectionList>;
  /**
   * What editors may write across all the collections this account owns together, and what they have written. Rejects
   * with `unreadable` when the account server does not report it.
   */
  sharedLimit(): Promise<SyncSharedLimit>;
  /**
   * Sets how many bytes editors may write across all the collections this account owns together. Rejects with
   * `unauthorized` when the account is locked and this device is not an admin or the founder.
   */
  setSharedLimit(bytes: number): Promise<void>;
  /** The invites waiting for an answer, Not now ones included. */
  invites(): Promise<SyncCollectionInviteCard[]>;
  /**
   * Opens a collection this account owns or joined. The first record a device of the account takes for a collection
   * it joined pins the owner key for every device of the account; a collection this account makes is pinned to its
   * own owner key when it is made. Rejects with `not-shared` when it cannot, `unreadable` when its record or grant
   * does not check, is signed by another owner key than the one pinned, or gives this account the owner's keys for a
   * collection it did not pin when making it, `rolled-back` when the store serves an earlier record than the account
   * has taken or drops or rolls back the file the pins are kept in, and `update-needed` when that file is in a later
   * format.
   */
  open(id: string): Promise<SyncCollection>;
  /**
   * Opens a collection this account owns that it has no pin for, which is every one made before pins were kept in the
   * account's folder, and pins the owner key the store now serves, so that this and every other device opens it with
   * {@link SyncCollections.open} from then on. Nothing before this call vouches for that key: call it once per
   * collection, only after the user has confirmed the collection is theirs, never on the store's word alone. Rejects
   * with `unreadable` for a collection this account does not own, whose record names another owner, or that is already
   * pinned to another owner key, and with `not-shared` and the other codes of {@link SyncCollections.open}. For a
   * collection already pinned to the key served it is the same as `open`.
   */
  adopt(id: string): Promise<SyncCollection>;
  /** Joins, from an invite or Not now, and opens it. */
  accept(id: string): Promise<SyncCollection>;
  /** Not now: keeps the invite for later. */
  later(id: string): Promise<void>;
  /** Turns an invite down; the collection is then gone from this account. */
  decline(id: string): Promise<void>;
  /** Leaves a collection this account joined. */
  leave(id: string): Promise<void>;
}

interface ServerCollection {
  record: string;
  role: CollectionRole | 'owner';
  limit: number;
  used: number;
  status?: SyncCollectionStatus;
  ownerEmail?: string | null;
  people?: SyncCollectionMember[];
}

interface ServerList {
  account: string;
  owned: SyncCollectionList['owned'];
  sharedLimit?: { limit?: unknown; used?: unknown };
  shared: { id: string; generation: number; owner: string; ownerEmail: string | null; role: CollectionRole; status: SyncCollectionStatus }[];
}

/** The keys a device holds for a collection once its grant and record check. */
interface Held {
  record: CollectionRecord;
  grant: OpenedGrant;
  /** The current reading key first, then every earlier one. */
  readingKeys: NumberedKey[];
}

const notOwner = () => new SyncError('unauthorized', 'only the owner changes a shared collection');
const unreadable = (why: string) => new SyncError('unreadable', `a shared collection's ${why} does not check`);
const checkCollectionId = (id: string) => {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new SyncError('invalid-name', 'a collection id is 32 lowercase hex');
};

/**
 * Shared collections for the Tiamat account `sync` is paired with. Its account key derives the sharing key the keys
 * are sealed to, so every paired device can open what the account was given. SPEC.md "Shared collections" is the format.
 * @public
 */
export function sharedCollections(sync: Sync, options: SyncCollectionsOptions = {}): SyncCollections {
  const { origin = ORIGIN, fetch: fetchFn = (...a) => fetch(...a), pins: legacy, ...request } = options;
  const call = lockAware(caller(fetchFn, request));
  const withToken = signedBy(sync);
  const shares = fileShares(sync, { origin, fetch: fetchFn, ...request });
  const ask = (method: string, path: string, init: { body?: string | Uint8Array; headers?: Record<string, string> } = {}, handled: readonly number[] = []) =>
    withToken((token) => call(`${origin}${path}`, { method, headers: { ...bearer(token), ...init.headers }, ...(init.body === undefined ? {} : { body: init.body as BodyInit }) }, handled));
  const askJson = (method: string, path: string, body: unknown, handled: readonly number[] = []) =>
    ask(method, path, { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }, handled);
  const base = (id: string) => `/v1/collections/${id}`;

  // Retired account keys open grants sealed before a rotation.
  const myKeys = async () => {
    const retired = await sync.retiredKeys().then(
      (r) => r.keys.map((k) => k.accountKey),
      () => [],
    );
    return Promise.all([await sync.accountKey(), ...retired.reverse()].map((k) => shareKeyOf(k)));
  };
  const listRaw = async (): Promise<ServerList> => (await (await ask('GET', '/v1/collections')).json()) as ServerList;
  const lookup = async (email: string): Promise<{ account: string; to: string }> => {
    const found = await askJson('POST', '/v1/share-key/lookup', { email }, [404]);
    if (found.status === 404) throw new SyncError('not-shared', 'no Tiamat account with that email has turned on sharing', 404);
    const { accountId, publicKey } = (await found.json()) as { accountId: string; publicKey: string };
    return { account: accountId, to: publicKey };
  };
  const fetchCollection = async (id: string): Promise<ServerCollection> => {
    const res = await ask('GET', base(id), {}, [404]);
    if (res.status === 404) throw new SyncError('not-shared', 'this collection is not shared with this account', 404);
    return (await res.json()) as ServerCollection;
  };
  const fetchGrant = async (id: string, generation: number, account: string): Promise<string | null> => {
    const res = await ask('GET', `${base(id)}/grants/${generation}/${account}`, {}, [404]);
    return res.status === 404 ? null : res.text();
  };

  /** The keys for `id` at its current record, held to the pin; the pin then moves up to that record. */
  /** The pin for `id`: the account's, at the higher floor of it and one the app kept, which must name the same owner key. */
  const pinOf = async (id: string): Promise<SyncCollectionPin | null> => {
    const [stored, local] = await Promise.all([collectionPins(sync).then((p) => p.get(id) ?? null), legacy ? legacy.get(id) : null]);
    if (stored && local && stored.ownerKey !== local.ownerKey) throw unreadable('pin');
    if (!stored || !local) return stored ?? local;
    return { ownerKey: stored.ownerKey, floor: Math.max(stored.floor, local.floor) };
  };
  const hold = async (id: string, me: string, server: ServerCollection, adopting = false): Promise<Held | null> => {
    const pin = await pinOf(id);
    const shown = pin ? await readRecord(server.record, id, pin.ownerKey) : null;
    if (pin && !shown) throw unreadable('record');
    if (pin && shown && shown.generation < pin.floor) throw new SyncError('rolled-back', `the store served an earlier record of shared collection ${id} than this device has taken`);
    const shape = shown ?? parseRecord(server.record);
    if (shape && 'newer' in shape) throw updateNeeded('collection', shape.newer, 'a shared collection');
    if (!shape || shape.id !== id) throw unreadable('record');
    const generation = shape.generation;
    const text = await fetchGrant(id, generation, me);
    if (text === null) return null;
    const grant = await openGrant({ text, id, keys: await myKeys() });
    if (!grant) throw unreadable('grant');
    // An owner grant is taken only for a collection this account pinned when it made it: anyone can seal a grant to
    // the sharing key, so one that names a fresh owner key proves nothing. `adopt` is the one way to pin an older one.
    if (!pin && grant.role === 'owner' && !adopting) throw new SyncError('unreadable', `an owner grant for shared collection ${id}, which this account has no pin for; adopt it once the user confirms it is theirs`);
    const record = await matchGrant(grant, server.record);
    if (adopting && (grant.role !== 'owner' || record?.owner.account !== me)) throw unreadable('record');
    if (!record || (pin && (record.owner.key !== pin.ownerKey || grant.owner !== pin.ownerKey))) throw unreadable('record');
    const earlier = await openEarlier(record, grant.reading.key);
    if (!earlier) throw unreadable('record');
    await pinCollection(sync, id, { ownerKey: record.owner.key, floor: record.generation });
    await legacy?.set(id, { ownerKey: record.owner.key, floor: record.generation });
    return { record, grant, readingKeys: [grant.reading, ...earlier] };
  };

  type Keys = { id: string; generation: number; owner: SigningPair; reading: NumberedKey; writing: SigningPair & { generation: number }; invite: CollectionInvite | undefined };
  /** Stores one grant and resolves its text. */
  const putGrant = async (held: Keys, account: string, role: CollectionRole | 'owner', to: string): Promise<string> => {
    const text = await sealGrant({ id: held.id, generation: held.generation, role, to, owner: held.owner, reading: held.reading, ...(role === 'view' ? {} : { writing: held.writing }), ...(held.invite ? { invite: held.invite } : {}) });
    const res = await ask('PUT', `${base(held.id)}/grants/${held.generation}/${account}`, { body: text }, [409]);
    if (res.status === 409) throw new SyncError('conflict', 'the collection changed on another device; open it again');
    return text;
  };
  const ownShareKey = async () => (await shareKeyOf(await sync.accountKey())).publicKey;

  // Only the owner makes a key change, so only the owner's devices keep what they took.
  const noteTaken = async (held: Held, hashes: readonly string[]) => {
    if (held.grant.role === 'owner' && hashes.length > 0) await noteEntries(sync, held.record.id, hashes, held.record.kept);
  };
  const entriesOf = async (held: Held): Promise<SyncCollectionEntry[]> => {
    const out: SyncCollectionEntry[] = [];
    let after = '';
    const counted = pageLimit(request, 'the collection');
    for (;;) {
      const page = (await (await ask('GET', `${base(held.record.id)}/o?after=${encodeURIComponent(after)}`)).json()) as { objects: { name: string }[]; after?: string };
      counted(page.objects.length);
      for (const o of page.objects) {
        if (entryHash(o.name) === null) continue;
        const res = await ask('GET', `${base(held.record.id)}/o/${encodeURIComponent(o.name)}`, {}, [404]);
        if (res.status === 404) continue;
        const entry = await acceptEntry(held.record, o.name, new Uint8Array(await res.arrayBuffer()));
        const body = entry && (await openEntry(entry, held.readingKeys));
        if (body) out.push({ name: o.name, body });
      }
      if (!page.after) {
        await noteTaken(held, out.map((e) => entryHash(e.name) as string));
        return out;
      }
      after = page.after;
    }
  };

  const view = (id: string, me: string, held: Held): SyncCollection => {
    let current = held;
    const owner = () => {
      if (current.grant.role !== 'owner' || !current.grant.ownerD || !current.grant.writing) throw notOwner();
      return { d: current.grant.ownerD, key: current.grant.owner, writing: current.grant.writing };
    };
    /**
     * Signs and stores the next record, with new keys where `edit` says, then grants to everyone it lists. Nobody is
     * taken off on the account server's word that they declined or left: only `edit` decides who is listed.
     */
    const change = async (edit: (people: readonly CollectionPerson[]) => { people: readonly CollectionPerson[]; rotate: { reading: boolean; writing: boolean } }) => {
      const o = owner();
      const prev = current.record;
      const { people, rotate } = edit(prev.people);
      const generation = prev.generation + 1;
      const reading = rotate.reading ? { generation, key: newReadingKey() } : current.grant.reading;
      const earlierKeys = current.readingKeys.slice(1);
      const writing = rotate.writing ? { generation, ...(await newCollectionSigner()) } : o.writing;
      let kept = prev.kept;
      if (rotate.writing) {
        // Entries taken under the old write key stay taken; the new key's are checked by signature. What this device took
        // before counts as well as what the store lists now, so an entry the store holds back here is not lost for good.
        const names = (await entriesOf(current)).map((e) => entryHash(e.name) as string);
        kept = [...new Set([...prev.kept, ...names, ...(await seenEntries(sync, id, prev.kept))])];
        if (kept.length > MAX_KEPT) throw new SyncError('conflict', `a shared collection keeps at most ${MAX_KEPT} entries across a key change`);
      }
      const earlier = rotate.reading ? await sealEarlier(id, reading, [...earlierKeys, current.grant.reading]) : prev.earlier;
      const unsigned = {
        id,
        generation,
        owner: prev.owner,
        reading: { generation: reading.generation, keyId: await collectionKeyId(reading.key) },
        earlier,
        writing: { generation: writing.generation, key: writing.key },
        people: [...people].sort((a, b) => (a.account < b.account ? -1 : 1)),
        kept: [...kept].sort(),
      };
      const text = await signRecord(unsigned, { d: o.d, key: o.key });
      const keys: Keys = { id, generation, owner: { d: o.d, key: o.key }, reading, writing, invite: current.grant.invite };
      // The owner's own grant goes in before the record, which names it: it is the only copy of the keys this record
      // makes, and the store takes the record only beside it, so another of the owner's devices cannot strand them.
      const own = await putGrant(keys, me, 'owner', await ownShareKey());
      const named = hex(await sha256(utf8(own)));
      const res = await ask('PUT', `${base(id)}/record`, { body: text, headers: { 'Content-Type': 'application/json', 'x-owner-grant': named } }, [409]);
      if (res.status === 409) throw new SyncError('conflict', 'the collection changed on another device; open it again');
      for (const p of unsigned.people) await putGrant(keys, p.account, p.role, p.to);
      const next = await hold(id, me, await fetchCollection(id));
      if (!next) throw unreadable('grant');
      current = next;
    };
    return {
      id,
      get role() {
        return current.grant.role;
      },
      get generation() {
        return current.record.generation;
      },
      get about() {
        return current.grant.invite ?? null;
      },
      entries: () => entriesOf(current),
      async add(body) {
        const writing = current.grant.writing;
        if (!writing) throw new SyncError('unauthorized', 'a viewer cannot add to a shared collection');
        const { name, bytes } = await sealEntry({ id, writing, reading: current.grant.reading, body });
        const write: CollectionWrite = { id, generation: writing.generation, op: 'put', name, hash: entryHash(name) as string, rev: '' };
        const headers = { 'x-collection-signature': await signWrite(write, writing), 'x-collection-generation': String(writing.generation), 'x-modified-at': String(Date.now()), 'If-None-Match': '*' };
        // 412: the same entry is already there, which is what was asked.
        const res = await ask('PUT', `${base(id)}/o/${encodeURIComponent(name)}`, { body: bytes, headers }, [403, 409, 412, 507]);
        if (res.status === 507) throw new SyncError('quota', 'the owner\'s space for editors across their shared collections is full, or the owner is out of space', 507);
        if (res.status === 403) {
          const said = (await res.json().catch(() => null)) as { error?: unknown; reason?: unknown } | null;
          // An old write key is refused as a bad write: the keys changed since this was opened.
          if (said?.error === 'bad_write' && said.reason === 'not the current write key') throw new SyncError('conflict', 'the collection changed keys; open it again', 403);
          if (said?.error === 'read_only') throw new SyncError('unauthorized', 'this account may only view this collection', 403);
          if (said?.error === 'not_joined') throw new SyncError('not-shared', 'this collection is waiting for an answer to its invite', 403);
          throw new SyncError('http', `the store refused an entry: ${String(said?.error)} ${String(said?.reason ?? '')}`.trim(), 403);
        }
        if (res.status === 409) throw new SyncError('conflict', 'the collection changed keys; open it again', 409);
        await noteTaken(current, [write.hash]);
        return name;
      },
      async people() {
        owner();
        return (await fetchCollection(id)).people ?? [];
      },
      async invite({ email, role }) {
        owner();
        const found = await lookup(email);
        if (found.account === me) throw new SyncError('conflict', 'the owner is already in this collection');
        await holdToPin(sync, email, { account: found.account, publicKey: found.to });
        const listed = current.record.people.find((p) => p.account === found.account);
        if (listed) {
          const status = ((await fetchCollection(id)).people ?? []).find((p) => p.account === found.account)?.status;
          if (status !== 'declined' && status !== 'left') throw new SyncError('conflict', 'that account is already in this collection');
          // The account server keeps a listed account's answer, so one asked again is taken off and then listed as new.
          await change((people) => ({ people: people.filter((p) => p.account !== found.account), rotate: { reading: false, writing: false } }));
        }
        await change((people) => {
          if (people.some((p) => p.account === found.account)) throw new SyncError('conflict', 'that account is already in this collection');
          return { people: [...people, { account: found.account, role, to: found.to }], rotate: { reading: false, writing: false } };
        });
      },
      async remove(account) {
        owner();
        const gone = current.record.people.find((p) => p.account === account);
        if (!gone) return;
        await change((people) => ({ people: people.filter((p) => p.account !== account), rotate: { reading: true, writing: gone.role === 'edit' } }));
      },
      async setRole(account, role) {
        owner();
        const p = current.record.people.find((x) => x.account === account);
        if (!p) throw new SyncError('not-shared', 'that account is not in this collection');
        if (p.role === role) return;
        await change((people) => ({ people: people.map((x) => (x.account === account ? { ...x, role } : x)), rotate: { reading: false, writing: p.role === 'edit' } }));
      },
      async setLimit(bytes) {
        owner();
        await askJson('PUT', `${base(id)}/limit`, { limit: bytes });
      },
      async delete() {
        owner();
        await ask('DELETE', base(id), {}, [404]);
      },
    };
  };

  const open = async (id: string, adopting = false): Promise<SyncCollection> => {
    checkCollectionId(id);
    const [{ account: me }, server] = await Promise.all([listRaw(), fetchCollection(id)]);
    if (server.status !== undefined && server.status !== 'joined') throw new SyncError('not-shared', 'this collection is waiting for an answer to its invite', 403);
    const held = await hold(id, me, server, adopting);
    if (!held) throw new SyncError('not-shared', 'this account has no keys for this collection yet', 404);
    return view(id, me, held);
  };

  const answer = async (id: string, verb: 'accept' | 'later' | 'decline' | 'leave') => {
    checkCollectionId(id);
    const res = await ask('POST', `${base(id)}/${verb}`, {}, [404, 409]);
    if (res.status === 404) throw new SyncError('not-shared', 'this collection is not shared with this account', 404);
    if (res.status === 409) throw new SyncError('conflict', `cannot ${verb} from where this account stands`, 409);
  };

  return {
    async create({ kind, name, limit, from = null, people = [] }) {
      await shares.publishKey();
      const { account: me } = await listRaw();
      const listed: CollectionPerson[] = [];
      for (const p of people) {
        const found = await lookup(p.email);
        if (found.account === me || listed.some((x) => x.account === found.account)) continue;
        await holdToPin(sync, p.email, { account: found.account, publicKey: found.to });
        listed.push({ account: found.account, role: p.role, to: found.to });
      }
      const id = newCollectionId();
      const owner = await newCollectionSigner();
      const writing = { generation: 1, ...(await newCollectionSigner()) };
      const reading = { generation: 1, key: newReadingKey() };
      const invite: CollectionInvite = { from, name, kind, count: 0 };
      const unsigned = {
        id,
        generation: 1,
        owner: { account: me, key: owner.key },
        reading: { generation: 1, keyId: await collectionKeyId(reading.key) },
        earlier: await sealEarlier(id, reading, []),
        writing: { generation: 1, key: writing.key },
        people: listed,
        kept: [],
      };
      const record = await signRecord(unsigned, owner);
      // The grant is sealed before anything is stored, so a name an invite cannot carry is refused first.
      await sealGrant({ id, generation: 1, role: 'owner', to: await ownShareKey(), owner, reading, writing, invite });
      // Pinned from the key just made, before the store is asked anything, so no answer of the store's can set it.
      await pinCollection(sync, id, { ownerKey: owner.key, floor: 1 });
      await askJson('POST', '/v1/collections', limit === undefined ? { record } : { record, limit });
      const keys: Keys = { id, generation: 1, owner, reading, writing, invite };
      // Should this stop before the owner's grant is in, the collection has no keys and is only good for `delete`.
      await putGrant(keys, me, 'owner', await ownShareKey());
      for (const p of listed) await putGrant(keys, p.account, p.role, p.to);
      return open(id);
    },
    async list() {
      const l = await listRaw();
      return { owned: l.owned, joined: l.shared.filter((s) => s.status === 'joined').map((s) => ({ id: s.id, generation: s.generation, role: s.role, ownerEmail: s.ownerEmail })) };
    },
    async sharedLimit() {
      const { limit, used } = (await listRaw()).sharedLimit ?? {};
      if (typeof limit !== 'number' || typeof used !== 'number') throw new SyncError('unreadable', 'the account server did not report a shared limit');
      return { limit, used };
    },
    async setSharedLimit(bytes) {
      await askJson('PUT', '/v1/collections/limit', { limit: bytes });
    },
    async invites() {
      const l = await listRaw();
      const keys = await myKeys();
      const pinned = await collectionPins(sync);
      const out: SyncCollectionInviteCard[] = [];
      for (const s of l.shared) {
        if (s.status !== 'invited' && s.status !== 'later') continue;
        let invite: CollectionInvite | null = null;
        const text = await fetchGrant(s.id, s.generation, l.account);
        const opened = text === null ? null : await openGrant({ text, id: s.id, keys });
        const pin = pinned.get(s.id);
        const grant = opened && (!pin || opened.owner === pin.ownerKey) ? opened : null;
        if (grant) {
          const server = await fetchCollection(s.id);
          // An invite counts only with a record from the same owner key that lists this account in that role.
          if (await matchGrant(grant, server.record)) invite = grant.invite ?? null;
        }
        out.push({ id: s.id, role: s.role, status: s.status, ownerEmail: s.ownerEmail, invite });
      }
      return out;
    },
    open: (id) => open(id),
    adopt: (id) => open(id, true),
    async accept(id) {
      await answer(id, 'accept');
      return open(id);
    },
    later: (id) => answer(id, 'later'),
    decline: (id) => answer(id, 'decline'),
    leave: (id) => answer(id, 'leave'),
  };
}

