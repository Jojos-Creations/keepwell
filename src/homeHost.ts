/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** The home-computer side: an always-on computer holds the account's files for the user's other devices. */
import { b64, b64url, bare, concat, fromB64url, fromHex, fromUtf8, hex, randomBytes, sha256, utf8 } from './bytes.js';
import { ANSWER_OVERHEAD, HomeSessions, holderProof, importHomeKeyPair, newHomeKeyPair, openRequest, requestDeviceOf, type HomeKeyPair } from './homeChannel.js';
import { SYNC_KEEPWELL_VERSION, type SyncSpeaks, isNewer, readSpeaks, speaksText, syncReads, syncSpeaks, updateNeeded } from './formats.js';
import { type HomeLock, type HomeLockSummary, LOCK_OPEN_BYTES, LOCK_OPEN_PAIRING, LOCK_OPEN_PAIRINGS, LOCK_OPEN_READ, homeLockOf } from './homeLock.js';
import { GATE_BYTES, signTicket, TICKET_MS } from './homeTicket.js';
import { credentialFromInvite, newTransport, renewedCredential, type HomeOptions } from './home.js';
import type { HomeFinder } from './lan.js';
import { runMesh } from './homeMesh.js';
import { type Base, runMirror } from './homeMirror.js';
import { MAX_UPLOAD_BYTES, PART_BYTES, Uploads } from './homeParts.js';
import { newRotationKey, signRekey, verifyRekey, type Rekey, type RotationKey } from './homeRekey.js';
import { SyncError, type SyncKv, type SyncRemoteEntry, type SyncRemoteFile } from './types.js';

const INVITE_MS = 10 * 60_000;
// A request older or newer than this is refused, so a recorded one cannot be replayed later.
const CLOCK_SKEW_MS = 5 * 60_000;
// The longest a request id is remembered. A request stating a time more than this less the window ahead is refused,
// and could be served if sent again once this computer's clock reached that time.
const SEEN_MAX_MS = 60 * 60_000;
const MAX_WATCH_MS = 25_000;
// 64 bits, as keepwell's pairing codes: out of reach of a search within the invite's ten minutes.
const SECRET_BYTES = 8;
const HOME_INVITE_PREFIX = 'keepwell-home:';
const STATE_KEY = 'keepwell-home:state';
const PARTNER_KEY = 'keepwell-home:partner';
const MESH_KEY = 'keepwell-home:mesh';
// The relay reads this many gates given up besides the current one; a home that changed its key more often in a
// ticket's lifetime shows the newest.
const MAX_EARLIER_GATES = 4;
const KEY_CHANGED = 'this home computer changed its key after a partner computer was removed; update this app, or pair this device with it again';

/**
 * Where a home computer keeps the files it holds. Revisions follow {@link SyncProvider}: `write` rejects with a
 * `conflict` {@link SyncError} when the stored revision is not `ifRev`, and null means the file must not exist yet.
 * @public
 */
export interface HomeFiles {
  list(): Promise<SyncRemoteEntry[]>;
  read(name: string): Promise<SyncRemoteFile | null>;
  /** Bytes `start` up to but not including `end`, or null when the file does not exist. */
  readRange(name: string, start: number, end: number): Promise<Uint8Array | null>;
  write(name: string, bytes: Uint8Array, ifRev: string | null, modifiedAt: number): Promise<string>;
  remove(name: string): Promise<void>;
  /**
   * A file's revision, edit time and size in bytes without reading it, or null when it does not exist. Optional: a
   * home computer without it reads the whole file to learn the same, once for each part of a big file a device asks for.
   */
  stat?(name: string): Promise<{ readonly rev: string; readonly modifiedAt: number; readonly size: number } | null>;
}

/**
 * A device paired with a home computer.
 * @public
 */
export interface HomeDevice {
  /** The device's public key in hex, its id on this home computer. */
  readonly id: string;
  readonly name: string;
  readonly pairedAt: number;
  /** True when the device paired with a private invite, so it uses the relay only once its user allows it. */
  readonly private?: boolean;
  /** True for a partner home computer ({@link HomeHost.joinPartner}): it holds the same files and answers for this one. */
  readonly partner?: boolean;
  /**
   * What the device last said it runs: its keepwell version and the formats it reads. Absent for a device on a
   * version before 0.8, which says nothing.
   */
  readonly speaks?: SyncSpeaks;
}

/**
 * Options for {@link createHomeHost}.
 * @public
 */
export interface HomeHostOptions {
  /** Where the files live, such as {@link folderFiles} from `@jojos-creations/keepwell/node`. */
  readonly files: HomeFiles;
  /** Keeps the home computer's key, its relay room and its paired devices across restarts. */
  readonly kv: SyncKv;
  /** The Tiamat account server's origin, put in invites so devices can reach this computer away from home. Default `https://account.trytiamat.com`. */
  readonly relayOrigin?: string;
  /**
   * The largest file, in bytes, a device may send in parts; a bigger one is refused. Parts wait in this computer's
   * memory until the last arrives, and all the files arriving at one moment share this allowance. Default 512 MiB.
   */
  readonly maxFileBytes?: number;
  /** Epoch ms, for tests. */
  readonly now?: () => number;
}

/**
 * A home computer's store. It answers sealed requests, from the home network ({@link serveHomeOnLan}) or through the
 * Tiamat relay ({@link connectHomeRelay}), only from devices paired with an invite.
 * @public
 */
export interface HomeHost {
  /**
   * A one-time invite, valid ten minutes, for a device to pair with {@link Sync.signInWithCode}. Show it as a QR code
   * or let the user copy it; it carries a secret, so it must not be posted anywhere. `urls` are this computer's
   * addresses on the home network, such as `http://192.168.1.20:47100`. With `private`, the device it pairs reaches
   * this computer only at `urls` and directly, and contacts the Tiamat relay only once its app allows it
   * ({@link HomeOptions.allowRelay}).
   * With `partner`, the invite is for a second home computer to open with {@link HomeHost.joinPartner}, not for a device;
   * `private` is then ignored.
   */
  invite(options: { readonly urls: readonly string[]; readonly private?: boolean; readonly partner?: boolean }): Promise<string>;
  /**
   * Opens one sealed request and resolves the sealed answer, or null for anything this computer drops unanswered. An
   * answer that would be longer than `maxAnswerBytes` is replaced by an error saying so.
   */
  handle(bytes: Uint8Array, options?: { readonly maxAnswerBytes?: number }): Promise<Uint8Array | null>;
  /**
   * Who a sealed request says it comes from, read from its first bytes ({@link HOME_REQUEST_HEAD_BYTES}) without
   * opening it: `paired` when it names a device or partner paired with this computer, `stranger` for any other
   * request, such as a pairing, and null when the bytes start no request this computer opens. The claim is proved only
   * when {@link HomeHost.handle} opens the request, so use it to decide how much of a request to read, never what to
   * answer.
   */
  senderOf(head: Uint8Array): Promise<'paired' | 'stranger' | null>;
  /** The relay room this computer listens on. */
  room(): Promise<string>;
  /**
   * This computer's public key in base64, the `home` of its invites, which every device paired with it holds. It is
   * not secret from them, and a stranger holding it could tell this computer's network advertisement from others, so
   * keep it as private as an invite's contents.
   */
  publicKey(): Promise<string>;
  /**
   * The room's gate: the secret this computer signs device tickets with, which {@link connectHomeRelay} shows the relay
   * so it admits only ticketed devices. It never leaves this computer except to the relay.
   */
  gate(): Promise<string>;
  /**
   * Gates this computer gave up when its key changed, newest last, which {@link connectHomeRelay} also shows the relay
   * so a device that has not yet been issued a ticket under the new gate still gets in. One is dropped once every
   * paired device holds a newer ticket, and after 30 days at the latest. Empty when the key never changed.
   */
  earlierGates(): Promise<string[]>;
  /**
   * Calls `listener` after this computer's key or gates changed: a partner was removed, this computer took its
   * partner's new key, or an earlier gate was dropped. {@link connectHomeRelay} and {@link advertiseHome} listen, so
   * the relay connection and the network announcement follow by themselves. Returns a function that stops the calls.
   */
  onKeyChange(listener: () => void): () => void;
  devices(): Promise<HomeDevice[]>;
  /**
   * Takes direct connections from paired devices with `accept`, such as {@link homeDirectAcceptor}; null stops taking
   * new ones. Until then a device asking for one is told the computer takes none.
   */
  acceptDirect(accept: ((offer: string) => Promise<string>) | null): void;
  /**
   * This computer's current addresses, handed to devices that set up a direct connection or ask through the mailbox, so
   * a device whose pairing named an old address finds it again. Each invite also sets them.
   */
  setAddresses(urls: readonly string[]): void;
  /**
   * Unpairs a device: its next request is refused with `signed-out`. A device that signs out unpairs itself the same way.
   * Partner computers learn of the removal on their next mirror, and refuse the device from then on.
   *
   * Removing a partner computer also changes the key: the group takes a new key and gate that the removed computer
   * never receives, so it can no longer answer as the home computer, open what devices send, or get into the relay
   * room once the earlier gate is dropped. Paired devices and remaining partners follow by themselves the next time
   * they reach a computer of the group, and no device pairs again. Only the computer the group started on can change
   * the key; removing a partner on a computer that joined is passed to it on the next mirror, and it changes the key
   * then. A removed computer keeps the files it already held. If it is signed in to the same Tiamat account, sign
   * it out there too, or it can still claim this computer's relay room.
   */
  removeDevice(id: string): Promise<void>;
  /**
   * Makes this computer a partner of the one that made `invite` (its {@link HomeHost.invite} with `partner`): it takes
   * that computer's key, relay gate and paired devices, so every device paired with either one reaches both, at their
   * home-network addresses and through each one's relay room. Files are merged by {@link HomeHost.mirror}. Rejects with
   * `already-set-up` when this computer has paired devices of its own, since they are paired with a key it would give
   * up. Afterwards set this computer's addresses ({@link HomeHost.setAddresses}) and reconnect its relay
   * ({@link connectHomeRelay}), which must join with the shared gate.
   */
  joinPartner(invite: string, options?: HomeMirrorOptions): Promise<void>;
  /**
   * Keeps this computer's files and paired devices the same as its partner's, both ways, after {@link HomeHost.joinPartner}:
   * at once, then whenever either side changes, and at least once a minute. When both changed one file while they
   * could not reach each other, the later edit wins, as on a drive. A file too big for the relay is mirrored only
   * when the two reach each other on the home network or directly. Rejects with `not-paired` when this computer is no
   * partner. Pass the same transport options as to `joinPartner`.
   */
  mirror(options?: HomeMirrorOptions): Promise<HomeMirror>;
  /**
   * Keeps this holder's files the same as those of every other holder of the group it can reach at an address on the
   * network it is on, such as phones on one Wi-Fi: at once, then whenever a holder appears or one's files change, and
   * at least once a minute. The group is the one made with {@link HomeHost.joinPartner}; this holder may also be the
   * one the others joined. Each pair is copied by one of the two (the one that joined the other, else the one whose
   * room sorts first), and when both changed one file apart the later edit wins, as with {@link HomeHost.mirror}.
   * Only holders that run `mesh` themselves are copied with, and only once each lists the other, which a holder
   * learns from any holder that already does. It uses neither the relay nor a direct connection. Run it in place of
   * `mirror`, not beside it.
   */
  mesh(options?: HomeMeshOptions): Promise<HomeMesh>;
}

/**
 * Options for {@link HomeHost.mesh}.
 * @public
 */
export interface HomeMeshOptions extends Pick<HomeOptions, 'fetch'> {
  /**
   * Where holders announce themselves, such as {@link findHomes}: its addresses for this group are tried along with
   * those the group last heard, and a change in what it sees starts a round.
   */
  readonly finder?: Pick<HomeFinder, 'urlsFor' | 'onChange'>;
  /** This holder's name as the others list it, when it is the one the others joined. */
  readonly name?: string;
  /** Called after each round with every other holder of the group and how it stands. */
  readonly onPeers?: (peers: readonly HomeMeshPeer[]) => void;
  /** How long one wait for a holder's next change lasts, in ms, up to 25000. For tests. */
  readonly watchMs?: number;
  /** How long a round waits for a change before it runs anyway, in ms. Default 60000. For tests. */
  readonly idleMs?: number;
}

/**
 * Another holder of the group, as of the last round of {@link HomeHost.mesh}.
 * @public
 */
export interface HomeMeshPeer {
  /** The holder's relay room, its name in the group. */
  readonly room: string;
  /**
   * `synced`: this holder copied with it and the two matched. `waiting`: it answered, and it is the one that copies.
   * `refused`: one of the two does not list the other as a holder, or it does not run `mesh`. `unreachable`: nothing
   * answered at its addresses.
   */
  readonly state: 'synced' | 'waiting' | 'refused' | 'unreachable';
}

/**
 * A running {@link HomeHost.mesh}.
 * @public
 */
export interface HomeMesh {
  /** Runs one round now, resolving how each other holder stands. */
  sync(): Promise<HomeMeshPeer[]>;
  /** Stops it. */
  stop(): void;
}

/**
 * Options for {@link HomeHost.joinPartner} and {@link HomeHost.mirror}: how this computer reaches its partner, as a
 * device reaches a home computer.
 * @public
 */
export interface HomeMirrorOptions extends Pick<HomeOptions, 'fetch' | 'webSocket' | 'direct' | 'mailbox'> {
  /** This computer's name as its partner lists it. */
  readonly name?: string;
  /**
   * Called after each pass: `synced` when the two match, `unreachable` when the partner did not answer (the pass is
   * tried again within a minute), and `removed` when the partner unpaired this computer, after which mirroring stops.
   */
  readonly onState?: (state: 'synced' | 'unreachable' | 'removed') => void;
  /** How long one wait for the partner's next change lasts, in ms, up to 25000. For tests. */
  readonly watchMs?: number;
}

/**
 * A running mirror between two partner home computers.
 * @public
 */
export interface HomeMirror {
  /** Runs one pass now, resolving once it is done; rejects with the reason the partner could not be reached. */
  sync(): Promise<void>;
  /** Stops mirroring. */
  stop(): void;
}

interface HostState {
  pkcs8: string;
  pub: string;
  room: string;
  /** Absent in state written before tickets existed; made on the next load. */
  gate?: string;
  devices: HomeDevice[];
  /** Per device id, the send time of the latest change it made, so a recorded change cannot replay after a restart. */
  changes?: Record<string, number>;
  /** Per device id, when it was removed, so a partner that still lists it drops it too. */
  removed?: Record<string, number>;
  /** Per relay room, the computer in this partner group that listens there: its addresses, when it set them, and its device id on the computer it joined. */
  homes?: Record<string, PartnerHome>;
  /** Only on the computer the group started on: the key that signs a change of key. A partner is never handed it. */
  rot?: RotationKey;
  /** The public half of that key, which every partner and device holds from pairing on. */
  rotPub?: string;
  /** The latest change of key; absent until the first. */
  rekey?: Rekey;
  /** Keys given up, kept only to tell a device that was away of the change. */
  retired?: { pkcs8: string; pub: string }[];
  /** Gates given up with a key, shown to the relay until `until` or until every device holds a ticket under the current gate. */
  earlierGates?: { gate: string; until: number }[];
  /** Per device id, the count of the key change its latest ticket was issued under. */
  tickets?: Record<string, number>;
}

interface PartnerHome {
  urls: string[];
  at: number;
  device?: string;
  /** Set by a computer that meshes: the room of the one it joined, empty when it joined none. */
  joined?: string;
}

/** What partners exchange on each mirror: everything but the key, which they already share. */
interface Shared {
  devices: HomeDevice[];
  changes: Record<string, number>;
  removed: Record<string, number>;
  homes: Record<string, PartnerHome>;
  /** Absent from a partner on a release before key changes. */
  tickets?: Record<string, number>;
}

/** The fields an invite carries, read back on the device. */
export interface HomeInvite {
  readonly home: string;
  readonly room: string;
  readonly relay: string;
  /** True for a private invite: the device uses the relay only once its user allows it. */
  readonly private?: boolean;
  readonly urls: string[];
  readonly secret: string;
  /** Admits the pairing device to the relay for the invite's ten minutes; absent from an invite made before tickets existed. */
  readonly ticket?: string;
  /** True for an invite to a second home computer, opened with {@link HomeHost.joinPartner}. */
  readonly partner?: boolean;
}


export function readHomeInvite(invite: string): HomeInvite {
  const text = invite.trim();
  if (!text.startsWith(HOME_INVITE_PREFIX)) throw new SyncError('wrong-code', 'this is not a home computer invite');
  let parsed: Partial<HomeInvite> & { v?: unknown };
  try {
    parsed = JSON.parse(fromUtf8(fromB64url(text.slice(HOME_INVITE_PREFIX.length)))) as typeof parsed;
  } catch {
    throw new SyncError('wrong-code', 'this home computer invite is damaged');
  }
  const { home, room, relay, urls, secret, ticket, private: isPrivate, partner, v } = parsed;
  if (isNewer('home-invite', v)) throw updateNeeded('home-invite', v, 'this home computer invite');
  if (v !== 1 || typeof home !== 'string' || typeof room !== 'string' || typeof relay !== 'string' || typeof secret !== 'string' || !Array.isArray(urls) || !urls.every((u) => typeof u === 'string')) {
    throw new SyncError('wrong-code', 'this home computer invite is damaged');
  }
  const read: HomeInvite = typeof ticket === 'string' ? { home, room, relay, urls, secret, ticket } : { home, room, relay, urls, secret };
  if (partner === true) return { ...read, partner: true };
  return isPrivate === true ? { ...read, private: true } : read;
}

/**
 * `invite` rewritten so the device it pairs never reaches the Tiamat relay: no relay address, no relay ticket, and
 * marked private. Use it for devices whose sync must stay on the home network even if their app would allow the relay.
 * The rewritten invite pairs the same way and runs out at the same time. Throws a `wrong-code` {@link SyncError} for
 * anything that is not a readable home computer invite, and leaves an invite for a second home computer as it is,
 * since partners reach each other through the relay.
 * @public
 */
export function relayFreeInvite(invite: string): string {
  if (readHomeInvite(invite).partner) return invite.trim();
  const body = JSON.parse(fromUtf8(fromB64url(invite.trim().slice(HOME_INVITE_PREFIX.length)))) as Record<string, unknown>;
  const { ticket: _ticket, ...rest } = body;
  return HOME_INVITE_PREFIX + b64url(utf8(JSON.stringify({ ...rest, relay: '', private: true })));
}

/**
 * The mark a removal leaves. Partners write shared state, pairing times included, so a mark that a later pairing time
 * beat would let a partner put itself, or a device it paired, back after the removal. Any mark is final, and this
 * value is written so that a partner on a release that still compares times agrees.
 */
export const REMOVED_FOR_GOOD = Number.MAX_SAFE_INTEGER;

/**
 * Two partners' shared state as one: every device either lists unless removed since it paired, each device's latest
 * change, and each room's newest addresses. The same on both sides whichever merges, so the pair settle on one state.
 */
export function mergeShared(a: Shared, b: Shared): Shared {
  const removed: Record<string, number> = { ...a.removed };
  for (const [id, at] of Object.entries(b.removed)) removed[id] = Math.max(removed[id] ?? 0, at);
  const byId = new Map<string, HomeDevice>();
  for (const d of [...a.devices, ...b.devices]) {
    const had = byId.get(d.id);
    if (!had || d.pairedAt > had.pairedAt) byId.set(d.id, d);
  }
  // Removed is removed, whatever pairing time the record states: a partner writes that time, and every pairing has a
  // new id, so nothing honest ever needs to come back under an old one.
  const devices = [...byId.values()].filter((d) => removed[d.id] === undefined).sort((x, y) => x.pairedAt - y.pairedAt || (x.id < y.id ? -1 : 1));
  const changes: Record<string, number> = { ...a.changes };
  for (const [id, at] of Object.entries(b.changes)) changes[id] = Math.max(changes[id] ?? 0, at);
  for (const id of Object.keys(changes)) if (!devices.some((d) => d.id === id)) delete changes[id];
  const homes: Record<string, PartnerHome> = { ...a.homes };
  for (const [room, h] of Object.entries(b.homes)) {
    const had = homes[room];
    if (!had || h.at > had.at) homes[room] = h;
  }
  for (const [room, h] of Object.entries(homes)) if (h.device !== undefined && removed[h.device] !== undefined) delete homes[room];
  const tickets: Record<string, number> = { ...a.tickets };
  for (const [id, n] of Object.entries(b.tickets ?? {})) tickets[id] = Math.max(tickets[id] ?? 0, n);
  for (const id of Object.keys(tickets)) if (!devices.some((d) => d.id === id)) delete tickets[id];
  return { devices, changes, removed, homes, tickets };
}

/** A partner's shared state as sent, with anything malformed left out. */
export function readShared(value: unknown): Shared {
  const v = (value ?? {}) as Partial<Record<keyof Shared, unknown>>;
  const numbers = (x: unknown): Record<string, number> => Object.fromEntries(Object.entries((x ?? {}) as Record<string, unknown>).filter((e): e is [string, number] => typeof e[1] === 'number'));
  const devices = (Array.isArray(v.devices) ? v.devices : [])
    .filter((d): d is HomeDevice => typeof d?.id === 'string' && typeof d.name === 'string' && Number.isSafeInteger(d.pairedAt))
    .map(({ speaks, ...d }): HomeDevice => {
      const stated = readSpeaks(speaks);
      return stated ? { ...d, speaks: stated } : d;
    });
  const homes: Record<string, PartnerHome> = {};
  for (const [room, h] of Object.entries((v.homes ?? {}) as Record<string, Partial<PartnerHome>>)) {
    if (!Array.isArray(h?.urls) || typeof h.at !== 'number') continue;
    homes[room] = { urls: h.urls.filter((u): u is string => typeof u === 'string'), at: h.at, ...(typeof h.device === 'string' ? { device: h.device } : {}), ...(typeof h.joined === 'string' ? { joined: h.joined } : {}) };
  }
  return { devices, changes: numbers(v.changes), removed: numbers(v.removed), homes, tickets: numbers(v.tickets) };
}

/** A partner reaches the computer it joined as a device would, and may always use the relay. */
const transportOptions = ({ fetch, webSocket, direct, mailbox }: HomeMirrorOptions): HomeOptions => ({ fetch, webSocket, direct, mailbox, allowRelay: () => true });

const answer = (value: unknown): Uint8Array => utf8(JSON.stringify(value));
/** What a holder's proof covers: the asker's challenge and device, and the answerer's room and device. */
export const proofText = (nonce: string, asker: string, room: string, device: string) => `${nonce}\n${asker}\n${room}\n${device}`;
// `outdated` goes with `update-needed`, from the home computer's side: `home` when it is the one to update, `device` when the asker is.
const failure = (code: string, message: string, outdated?: 'home' | 'device'): Uint8Array => answer({ error: { code, message, ...(outdated ? { outdated } : {}) } });
// Marked, so a device proves itself only on the lock's own refusal and not on another `not-member`.
const notServed = (): Uint8Array => answer({ error: { code: 'not-member', message: "this home computer is locked to the account's members, and this device has not proved it is one", lock: true } });
const LOCKED_JOIN = 'this home computer is locked to the account\'s members; unlock it before it joins another computer';
const LOCKED_MESH = 'this home computer is locked to the account\'s members, and holders on one network do not carry the lock: unlock it first';
const PARTNER_BEHIND = 'this home computer is locked to the account\'s members, and a partner computer on a keepwell without the lock would not keep it: update the app on that computer';
const CATCHING_UP = 'this home computer is catching up with its partner after a restart; try again in a moment';
// How long a locked computer that copies with a partner waits for its first pass after a start before it serves on its own copy.
const CATCH_UP_MS = 30_000;

type GatedState = HostState & { gate: string };
type Invite = { until: number; private: boolean; partner: boolean };

/** What the request handlers share with the host that made them. */
interface Host {
  readonly files: HomeFiles;
  serial<T>(task: () => Promise<T>): Promise<T>;
  changed(byMirror?: boolean): void;
  version(): string;
  readonly waiters: Set<() => void>;
  addresses(): string[];
  direct(): ((offer: string) => Promise<string>) | null;
  shared(state: HostState): Shared;
  takeShared(state: HostState, theirs: Shared): Promise<void>;
  homesList(state: HostState): { room: string; urls: string[] }[];
  /** A ticket for a paired device under the current gate, noted as the device's latest. */
  ticketFor(state: GatedState, deviceId: string, t: number): Promise<string>;
  readonly uploads: Uploads;
  /** This holder's own device key and id once it meshes. */
  meshKey(): { readonly pair: HomeKeyPair; readonly device: string } | null;
  readonly lock: HomeLock;
  /** A partner called with its lock: a computer waiting for it after a start stops once it holds nothing newer. */
  heardPartner(theirs: unknown): Promise<void>;
  /** Whether this computer's partners can carry a lock (see {@link HomeLock.run}). */
  partners(state: HostState): Promise<'none' | 'ready' | 'behind' | 'unsupported'>;
}

/** What a device keeps to check a later change of key by: the key that signs changes, and how many there have been. */
const keyFacts = (state: HostState): { rot?: string; gen?: number } => ({ ...(state.rotPub ? { rot: state.rotPub } : {}), ...(state.rekey ? { gen: state.rekey.n } : {}) });

type Stat = { rev: string; modifiedAt: number; size: number };
const statOf = async (files: HomeFiles, name: string): Promise<Stat | null> => {
  if (files.stat) return files.stat(name);
  const f = await files.read(name);
  return f ? { rev: f.rev, modifiedAt: f.modifiedAt, size: f.bytes.length } : null;
};
/** How many bytes of a file an answer may carry, from what the device asked: never more than a part. */
const partLimit = (asked: unknown): number => Math.min(PART_BYTES, Math.max(1, Math.trunc(Number(asked)) || PART_BYTES));

/**
 * The computer's saved state, made on first start, given a gate when saved before gates existed, and given the key
 * that signs key changes when saved before those existed, unless it joined another computer, which holds that key.
 */
async function loadState(kv: SyncKv): Promise<GatedState> {
  const text = await kv.get(STATE_KEY);
  if (!text) {
    const pair = await newHomeKeyPair();
    const rot = await newRotationKey();
    const state: GatedState = { pkcs8: b64(pair.pkcs8), pub: b64(pair.publicKey), room: b64url(randomBytes(16)), gate: b64url(randomBytes(GATE_BYTES)), devices: [], rot, rotPub: rot.pub };
    await kv.set(STATE_KEY, JSON.stringify(state));
    return state;
  }
  const state = JSON.parse(text) as HostState;
  let changed = false;
  if (!state.gate) {
    state.gate = b64url(randomBytes(GATE_BYTES));
    changed = true;
  }
  if (!state.rotPub && !(await kv.get(PARTNER_KEY))) {
    state.rot = await newRotationKey();
    state.rotPub = state.rot.pub;
    changed = true;
  }
  if (changed) await kv.set(STATE_KEY, JSON.stringify(state));
  return state as GatedState;
}

async function runOp(host: Host, op: Record<string, unknown>, state: GatedState, deviceId: string, t: number): Promise<unknown> {
  const { files, serial, changed, version, waiters, shared, takeShared, homesList, ticketFor, uploads } = host;
  const name = typeof op.name === 'string' ? op.name : '';
  switch (op.op) {
    case 'ticket':
      return { ticket: await ticketFor(state, deviceId, t), homes: homesList(state), ...keyFacts(state) };
    case 'list':
      return { files: await files.list(), version: version(), homes: homesList(state), room: state.room };
    case 'read': {
      if (op.max !== undefined) {
        const max = partLimit(op.max);
        // In the write queue, so the revision and the bytes named with it are one file's.
        const head = await serial(async () => {
          const s = files.stat ? await files.stat(name) : null;
          if (s && s.size > max) return { s, bytes: await files.readRange(name, 0, max) };
          const f = await files.read(name);
          if (!f) return null;
          return { s: { rev: f.rev, modifiedAt: f.modifiedAt, size: f.bytes.length }, bytes: f.bytes.length > max ? f.bytes.subarray(0, max) : f.bytes };
        });
        if (!head?.bytes) return { missing: true };
        return { name, rev: head.s.rev, modifiedAt: head.s.modifiedAt, body: b64(head.bytes), ...(head.s.size > head.bytes.length ? { size: head.s.size } : {}) };
      }
      const f = await files.read(name);
      return f ? { name: f.name, rev: f.rev, modifiedAt: f.modifiedAt, body: b64(f.bytes) } : { missing: true };
    }
    case 'readPart': {
      const start = Number(op.start);
      const end = Number(op.end);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) throw new SyncError('http', 'a part must be whole byte offsets, start before end');
      return serial(async () => {
        const s = await statOf(files, name);
        if (!s) return { missing: true };
        if (s.rev !== op.rev) return { changed: true };
        const bytes = await files.readRange(name, start, Math.min(end, start + PART_BYTES));
        return bytes ? { body: b64(bytes) } : { missing: true };
      });
    }
    case 'writePart': {
      const at = Number(op.at);
      if (typeof op.upload !== 'string' || op.upload === '' || !Number.isSafeInteger(at) || at < 0) throw new SyncError('http', 'a part needs its upload and the byte it starts at');
      return uploads.add(`${deviceId} ${op.upload}`, at, fromB64url(String(op.body ?? '')), t) ? {} : { again: true };
    }
    case 'readRange': {
      const start = Number(op.start);
      const end = Number(op.end);
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) throw new SyncError('http', 'a range must be whole byte offsets, start before end');
      const bytes = await files.readRange(name, start, end);
      return bytes ? { body: b64(bytes) } : { missing: true };
    }
    case 'write': {
      const sent = typeof op.upload === 'string' ? uploads.take(`${deviceId} ${op.upload}`, Number(op.size)) : fromB64url(String(op.body ?? ''));
      // The parts are not here, as after a restart: the device sends the file again.
      if (!sent) return { again: true };
      const rev = await serial(() => files.write(name, sent, typeof op.ifRev === 'string' ? op.ifRev : null, Number(op.modifiedAt) || 0));
      changed();
      return { rev };
    }
    case 'writeNew': {
      const list = Array.isArray(op.files) ? (op.files as { name?: unknown; body?: unknown; modifiedAt?: unknown }[]) : [];
      await serial(async () => {
        for (const f of list) {
          try {
            await files.write(String(f.name), fromB64url(String(f.body ?? '')), null, Number(f.modifiedAt) || 0);
          } catch (e) {
            if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
          }
        }
      });
      changed();
      return {};
    }
    case 'remove': {
      const ifRev = typeof op.ifRev === 'string' ? op.ifRev : null;
      // A request that names a revision deletes that one: a copy held back and delivered after a newer write finds the file moved on.
      const moved = await serial(async () => {
        if (ifRev !== null) {
          const there = await statOf(files, name);
          if (there !== null && there.rev !== ifRev) return true;
        }
        await files.remove(name);
        return false;
      });
      if (moved) throw new SyncError('conflict', 'the file changed since this device last read it');
      changed();
      return {};
    }
    case 'watch': {
      const since = String(op.since ?? '');
      if (since !== version()) return { version: version() };
      const waitMs = Math.min(MAX_WATCH_MS, Math.max(0, Number(op.waitMs) || MAX_WATCH_MS));
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        waiters.add(done);
      });
      return { version: version() };
    }
    case 'direct': {
      const direct = host.direct();
      if (!direct) return { urls: host.addresses(), homes: homesList(state) };
      return { sdp: await direct(String(op.sdp ?? '')), urls: host.addresses(), homes: homesList(state) };
    }
    case 'addresses':
      return { urls: host.addresses(), homes: homesList(state) };
    case 'partner': {
      if (!state.devices.some((d) => d.id === deviceId && d.partner)) throw new SyncError('http', 'only a partner home computer may ask for this');
      await takeShared(state, readShared(op.state));
      await host.heardPartner(op.lock);
      // A partner still answering with a key this group gave up is handed the current one, with the signed change to check it by.
      const behind = typeof op.key === 'string' && op.key !== state.pub && state.rekey !== undefined;
      const key = host.meshKey();
      const nonce = typeof op.nonce === 'string' ? op.nonce.slice(0, 64) : null;
      // Every holder can open a request sealed to the shared home key, so a holder says which one it is by proving its own.
      const proof = key && nonce !== null ? { device: key.device, proof: await holderProof(key.pair.privateKey, fromHex(deviceId), proofText(nonce, deviceId, state.room, key.device)) } : {};
      return {
        state: shared(state),
        room: state.room,
        ...(state.rotPub ? { rot: state.rotPub } : {}),
        ...(behind ? { identity: { pkcs8: state.pkcs8, pub: state.pub, gate: state.gate }, rekey: state.rekey } : {}),
        ...proof,
        lock: await host.lock.summary(),
      };
    }
    case 'devices':
      return { devices: state.devices };
    case 'lock': {
      const result = await host.lock.run(op, deviceId, await host.partners(state), state.devices.some((d) => d.id === deviceId && d.partner));
      // A partner watching this computer copies the change over at once.
      if (['on', 'off', 'offer', 'join'].includes(String(op.do)) || (op.do === 'adopt' && result.adopted === true)) changed();
      if (op.do === 'adopt' && state.devices.some((d) => d.id === deviceId && d.partner)) await host.heardPartner(null);
      return result;
    }
    default:
      // A request this build has no name for comes from a device on a later keepwell.
      throw new SyncError('update-needed', `this home computer runs keepwell ${SYNC_KEEPWELL_VERSION}, which does not know the request ${JSON.stringify(String(op.op)).slice(0, 80)}: update the app on the home computer`);
  }
}

/** Pairs the device behind a request carrying an invite's secret, as a device or as a partner computer; the answer to seal. */
async function pairDevice(host: Host, invites: Map<string, Invite>, save: (state: HostState) => Promise<void>, state: GatedState, deviceId: string, op: Record<string, unknown>, t: number): Promise<Uint8Array> {
  const { homesList, shared, ticketFor } = host;
  const secret = String(op.secret ?? '');
  const invite = invites.get(secret);
  const used = () => failure('expired', 'this invite was used already or is more than ten minutes old; make a new one on the home computer');
  if (invite === undefined || invite.until < t) return used();
  if (state.removed?.[deviceId] !== undefined) return failure('signed-out', 'this device or computer was removed from the home computer; a computer joins again from a new folder');
  if (invite.partner && (await host.lock.locked()) && !syncReads(readSpeaks(op.speaks), 'home-lock', 1)) return failure('update-needed', PARTNER_BEHIND, 'device');
  // Another request with the same secret may have taken the invite while the lock was read.
  if (invites.get(secret) !== invite) return used();
  invites.delete(secret);
  const name = String(op.deviceName ?? '').slice(0, 80) || 'Device';
  const speaks = readSpeaks(op.speaks);
  const device: HomeDevice = { id: deviceId, name, pairedAt: t, ...(invite.partner ? { partner: true } : invite.private ? { private: true } : {}), ...(speaks ? { speaks } : {}) };
  state.devices = [...state.devices.filter((d) => d.id !== deviceId), device];
  if (invite.partner && typeof op.room === 'string' && op.room !== state.room) {
    const urls = Array.isArray(op.urls) ? op.urls.filter((u): u is string => typeof u === 'string') : [];
    state.homes = { ...state.homes, [op.room]: { urls, at: t, device: deviceId } };
  }
  await save(state);
  const ticket = await ticketFor(state, deviceId, t);
  // The key that signs a change of key, which the device holds from here on and checks every change against.
  const rot = keyFacts(state);
  if (!invite.partner) return answer({ ok: true, ticket, homes: homesList(state), ...rot });
  const lock = await host.lock.summary();
  // The partner takes this computer's key and gate, so a device paired with either is paired with both.
  return answer({ ok: true, ticket, homes: homesList(state), ...rot, identity: { pkcs8: state.pkcs8, pub: state.pub, gate: state.gate }, ...(state.rekey ? { rekey: state.rekey } : {}), state: shared(state), lock });
}

/**
 * A file's revision, from its content and time alone, so two hosts holding the same file report the same revision
 * and a device moving between them re-reads nothing.
 */
export async function contentRev(bytes: Uint8Array, modifiedAt: number): Promise<string> {
  return `c${hex(await sha256(concat(utf8(`${modifiedAt}\n`), bytes))).slice(0, 32)}`;
}

/**
 * A home computer's store over `files`.
 * @public
 */
export function createHomeHost({ files, kv, relayOrigin = 'https://account.trytiamat.com', maxFileBytes = MAX_UPLOAD_BYTES, now = Date.now }: HomeHostOptions): HomeHost {
  type Loaded = { state: GatedState; keys: HomeKeyPair; retired: HomeKeyPair[] };
  let loaded: Promise<Loaded> | null = null;
  const sessions = new HomeSessions(now);
  const uploads = new Uploads(maxFileBytes);
  const keysOf = async (state: GatedState): Promise<Loaded> => ({
    state,
    keys: await importHomeKeyPair(fromB64url(state.pkcs8), fromB64url(state.pub)),
    retired: await Promise.all((state.retired ?? []).map((k) => importHomeKeyPair(fromB64url(k.pkcs8), fromB64url(k.pub)))),
  });
  const load = () =>
    (loaded ??= (async () => {
      const state = await loadState(kv);
      floors = { ...state.changes };
      // A partner may hold a removal made while this computer was off; it is heard on the partner's next call.
      if (state.devices.some((d) => d.partner) && (await lock.locked())) holdUntil = now() + CATCH_UP_MS;
      return keysOf(state);
    })());
  // Each device's latest change as of this start; anything not newer was applied, or refused, before the restart.
  let floors: Record<string, number> = {};
  // Each device's latest applied change while this process runs, which a device that sends its changes in order is held to.
  const applied: Record<string, number> = {};
  // One write at a time, each of the state as it is when its turn comes: a write that was slow to start must not put
  // back what a later change, such as a removal, has since replaced.
  let saving: Promise<void> = Promise.resolve();
  const save = (state: HostState): Promise<void> => {
    const run = saving.then(() => kv.set(STATE_KEY, JSON.stringify(state)));
    saving = run.catch(() => undefined);
    return run;
  };

  const invites = new Map<string, Invite>();
  const seen = new Map<string, number>();
  const lock = homeLockOf(kv, 'keepwell-home:', now);
  // A boot id in the version, so a counter that restarts at zero never repeats a cursor a device already holds.
  const boot = b64url(randomBytes(6));
  let counter = 0;
  const version = () => `${boot}.${counter}`;
  const waiters = new Set<() => void>();
  // The mirror's own writes wake device watches but not the mirror itself.
  const mirrorWakes = new Set<() => void>();
  const changed = (byMirror = false) => {
    counter++;
    for (const wake of [...waiters]) wake();
    if (!byMirror) for (const wake of [...mirrorWakes]) wake();
  };
  // One write at a time, so a revision check and the write it guards cannot interleave with another.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task);
    queue = run.catch(() => undefined);
    return run;
  };

  const keyListeners = new Set<() => void>();
  const keyChanged = () => {
    for (const listener of [...keyListeners]) {
      try {
        listener();
      } catch {
        // A listener's failure is its own; the others still hear of the change.
      }
    }
  };

  // One change of key at a time: each reads the count the last one wrote, and two at once would sign the same count,
  // which a device that followed the first could never follow past.
  let keyChanges: Promise<unknown> = Promise.resolve();
  const oneKeyChange = <T>(task: () => Promise<T>): Promise<T> => {
    const run = keyChanges.then(task);
    keyChanges = run.catch(() => undefined);
    return run;
  };

  /** Puts `next` in place of this computer's key and gate, keeping the old key to tell devices and the old gate for the relay. */
  const replaceKey = async (state: GatedState, next: { pkcs8: string; pub: string; gate: string }, rekey: Rekey) => {
    state.retired = [...(state.retired ?? []), { pkcs8: state.pkcs8, pub: state.pub }];
    state.earlierGates = [...(state.earlierGates ?? []), { gate: state.gate, until: rekey.at + TICKET_MS }].slice(-MAX_EARLIER_GATES);
    Object.assign(state, next, { rekey });
    await save(state);
    // An invite still out names the key given up; the device it would pair could not tell this computer from the removed one.
    invites.clear();
    loaded = keysOf(state);
    await loaded;
    keyChanged();
  };

  /** A new key and gate that no computer removed so far holds, signed by this computer; nothing on a computer that joined. */
  const changeKey = (state: GatedState) =>
    oneKeyChange(async () => {
      if (!state.rot) return;
      const pair = await newHomeKeyPair();
      const pub = b64(pair.publicKey);
      const rekey = await signRekey(state.rot, (state.rekey?.n ?? 0) + 1, pub, now());
      await replaceKey(state, { pkcs8: b64(pair.pkcs8), pub, gate: b64url(randomBytes(GATE_BYTES)) }, rekey);
    });

  /** Takes the key a partner changed to, once its signed change checks out; true when this computer's key changed. */
  const adoptKey = async (state: GatedState, reply: Record<string, unknown>): Promise<boolean> => {
    const identity = reply.identity as { pkcs8?: unknown; pub?: unknown; gate?: unknown } | undefined;
    if (typeof identity?.pkcs8 !== 'string' || typeof identity.pub !== 'string' || typeof identity.gate !== 'string' || identity.pub === state.pub) return false;
    const rekey = state.rotPub ? await verifyRekey(state.rotPub, reply.rekey) : null;
    if (!rekey || rekey.home !== identity.pub || rekey.n <= (state.rekey?.n ?? 0)) throw new SyncError('http', 'the partner home computer offered a new key without a change this computer can check');
    return oneKeyChange(async () => {
      if (identity.pub === state.pub || rekey.n <= (state.rekey?.n ?? 0)) return false;
      await replaceKey(state, { pkcs8: identity.pkcs8 as string, pub: identity.pub as string, gate: identity.gate as string }, rekey);
      return true;
    });
  };

  /** Drops gates given up that have run out or that no paired device still needs; true when any went. */
  const pruneGates = (state: HostState, t: number): boolean => {
    const before = state.earlierGates?.length ?? 0;
    if (before === 0) return false;
    const n = state.rekey?.n ?? 0;
    state.earlierGates = state.devices.every((d) => state.tickets?.[d.id] === n) ? [] : (state.earlierGates ?? []).filter((g) => g.until > t);
    return state.earlierGates.length !== before;
  };

  const removeDevice = async (state: GatedState, id: string) => {
    const wasPartner = state.devices.some((d) => d.id === id && d.partner);
    state.devices = state.devices.filter((d) => d.id !== id);
    if (state.changes) delete state.changes[id];
    if (state.tickets) delete state.tickets[id];
    state.removed = { ...state.removed, [id]: REMOVED_FOR_GOOD };
    for (const [room, h] of Object.entries(state.homes ?? {})) if (h.device === id) delete state.homes![room];
    uploads.drop(`${id} `);
    lock.forget(id);
    await save(state);
    if (wasPartner) await changeKey(state);
  };

  const forget = (t: number) => {
    for (const [id, until] of seen) if (until < t) seen.delete(id);
    for (const [secret, { until }] of invites) if (until < t) invites.delete(secret);
  };

  let direct: ((offer: string) => Promise<string>) | null = null;
  let addresses: string[] = [];
  let addressesAt = 0;
  const setAddresses = (urls: readonly string[]) => {
    addresses = [...urls];
    addressesAt = now();
  };

  // Once this computer meshes: its device among the group's, and the room of the one it joined.
  let meshed: { device?: string; joined?: string } = {};
  let meshKey: { pair: HomeKeyPair; device: string } | null = null;
  /** This computer's half of what partners share, its own room's current addresses included. */
  const shared = (state: HostState): Shared => ({
    devices: state.devices,
    changes: { ...state.changes },
    removed: { ...state.removed },
    homes: { ...state.homes, [state.room]: { urls: addresses, at: addressesAt, ...meshed } },
    tickets: { ...state.tickets },
  });
  /** Takes a partner's state into this computer's, keeping its own room's entry its own. */
  const takeShared = async (state: HostState, theirs: Shared) => {
    const partnersBefore = state.devices.filter((d) => d.partner).map((d) => d.id);
    const merged = mergeShared(shared(state), theirs);
    delete merged.homes[state.room];
    state.devices = merged.devices;
    state.changes = merged.changes;
    state.removed = merged.removed;
    state.homes = merged.homes;
    state.tickets = merged.tickets;
    // A change a partner applied must not apply here again from a recording of the same request.
    for (const [id, at] of Object.entries(merged.changes)) floors[id] = Math.max(floors[id] ?? Number.NEGATIVE_INFINITY, at);
    const dropped = pruneGates(state, now());
    // Decided before the save: a partner removed here while it is written has its change of key from that removal.
    const partnerGone = partnersBefore.some((id) => !state.devices.some((d) => d.id === id));
    await save(state);
    // A partner removed on another computer of the group still holds the key, until the computer that can sign changes it.
    if (partnerGone) await changeKey(state as GatedState);
    else if (dropped) keyChanged();
  };
  /** Every computer in the partner group, for devices to fall back on. */
  const homesList = (state: HostState) => Object.entries(shared(state).homes).map(([room, h]) => ({ room, urls: h.urls }));

  const ticketFor = async (state: GatedState, deviceId: string, t: number) => {
    // Only while a gate given up is still shown to the relay does it matter who holds a ticket under the new one.
    if ((state.earlierGates?.length ?? 0) > 0) {
      state.tickets = { ...state.tickets, [deviceId]: state.rekey?.n ?? 0 };
      const dropped = pruneGates(state, t);
      await save(state);
      if (dropped) keyChanged();
    }
    return signTicket(state.gate, deviceId, t + TICKET_MS);
  };

  const host: Host = {
    files,
    serial,
    changed,
    version,
    waiters,
    addresses: () => addresses,
    direct: () => direct,
    shared,
    takeShared,
    homesList,
    ticketFor,
    uploads,
    meshKey: () => meshKey,
    lock,
    heardPartner: async (theirs) => {
      if (holdUntil === 0) return;
      const told = summaryOf(theirs);
      const mine = await lock.summary();
      const held = new Map(mine.files.map((f) => [f.name, f.hash]));
      // Anything newer comes over as an `adopt` straight after this call, which ends the wait instead.
      if (told === null || (told.n <= mine.n && told.files.every((f) => held.get(f.name) === f.hash))) holdUntil = 0;
    },
    partners: async (state) => {
      if (meshKey !== null) return 'unsupported';
      const partnerDevices = state.devices.filter((d) => d.partner);
      const joined = Boolean(await kv.get(PARTNER_KEY));
      if (partnerDevices.length === 0 && !joined) return 'none';
      // The computer this one joined is no device here; what its answers state, as the mirror last heard, stands for it.
      const ready = partnerDevices.every((d) => syncReads(d.speaks ?? null, 'home-lock', 1)) && (!joined || linkedReads);
      return ready ? 'ready' : 'behind';
    },
  };

  let linkedReads = false;
  // Until then a locked computer that copies with a partner serves only partners, so a removal made while it was off reaches it first.
  let holdUntil = 0;

  /** Brings this computer's lock level with a partner's, both ways: `call` asks the partner. */
  const levelLock = async (call: (op: Record<string, unknown>) => Promise<Record<string, unknown>>, theirs: HomeLockSummary | null, push: boolean) => {
    if (theirs === null) return;
    const mine = await lock.summary();
    const held = new Map(mine.files.map((f) => [f.name, f.hash]));
    const lacking = theirs.files.some((f) => held.get(f.name) !== f.hash);
    const newlyDropped = Object.keys(theirs.dropped).some((h) => !(h in mine.dropped));
    if (theirs.n > mine.n || (theirs.n === mine.n && (lacking || theirs.passes.length > 0 || newlyDropped))) {
      const files: { name: string; text: string }[] = [];
      if (theirs.n > mine.n || lacking) {
        for (let from: number | undefined = 0; from !== undefined; ) {
          const page = await call({ op: 'lock', do: 'files', from });
          files.push(...((page.files as { name: string; text: string }[] | undefined) ?? []));
          from = typeof page.next === 'number' && page.next > from ? page.next : undefined;
        }
        files.sort((a, b) => Number(b.name === 'members/founder.json') - Number(a.name === 'members/founder.json'));
      }
      for (let i = 0; i === 0 || i < files.length; i += 256) if (await lock.adopt(theirs.change, files.slice(i, i + 256), i === 0 ? theirs.passes : [], i === 0 ? theirs.dropped : {})) changed(true);
    }
    if (!push) return;
    const now2 = await lock.summary();
    const told = new Map(theirs.files.map((f) => [f.name, f.hash]));
    const theyLack = now2.files.some((f) => told.get(f.name) !== f.hash);
    const passesTheyLack = now2.passes.some((p) => !theirs.passes.some((q) => q.pass.hash === p.pass.hash && q.sig === p.sig));
    const droppedTheyLack = Object.keys(now2.dropped).some((h) => !(h in theirs.dropped));
    if (now2.n > theirs.n || (now2.n === theirs.n && (theyLack || passesTheyLack || droppedTheyLack))) {
      const files = now2.n > theirs.n || theyLack ? await lock.files() : [];
      const change = now2.change ?? null;
      for (let i = 0; i === 0 || i < files.length; i += 256) await call({ op: 'lock', do: 'adopt', change, files: files.slice(i, i + 256), passes: i === 0 ? now2.passes : [], dropped: i === 0 ? now2.dropped : {} });
    }
  };
  const summaryOf = (value: unknown): HomeLockSummary | null => {
    const v = value as Partial<HomeLockSummary> | null | undefined;
    if (!v || typeof v.n !== 'number' || !Array.isArray(v.files) || !Array.isArray(v.passes)) return null;
    return {
      n: v.n,
      change: v.change ?? null,
      files: v.files.filter((f) => typeof f?.name === 'string' && typeof f.hash === 'string'),
      passes: v.passes.filter((p) => typeof p?.pass?.hash === 'string'),
      dropped: v.dropped && typeof v.dropped === 'object' ? v.dropped : {},
    };
  };

  /** Whether a device the lock does not serve may make this call: what pairing into the account needs, and no more. */
  const openWhileLocked = async (op: Record<string, unknown>): Promise<boolean> => {
    const name = typeof op.name === 'string' ? op.name : '';
    const small = (body: unknown) => {
      if (typeof body !== 'string' || body.length > Math.ceil(LOCK_OPEN_BYTES / 3) * 4) return false;
      try {
        return fromB64url(body).length <= LOCK_OPEN_BYTES;
      } catch {
        return false;
      }
    };
    const room = async (names: string[]) => {
      const held = new Set((await files.list()).map((f) => f.name).filter((n) => LOCK_OPEN_PAIRING.test(n)));
      return held.size + names.filter((n) => !held.has(n)).length <= LOCK_OPEN_PAIRINGS;
    };
    switch (op.op) {
      case 'ticket':
      case 'addresses':
      case 'direct':
        return true;
      case 'read':
        return LOCK_OPEN_READ.test(name) || LOCK_OPEN_PAIRING.test(name);
      case 'remove':
        return LOCK_OPEN_PAIRING.test(name);
      case 'write':
        return op.upload === undefined && LOCK_OPEN_PAIRING.test(name) && small(op.body) && (await room([name]));
      case 'writeNew': {
        const list = Array.isArray(op.files) ? (op.files as { name?: unknown; body?: unknown }[]) : [];
        const names = list.map((f) => (typeof f?.name === 'string' ? f.name : ''));
        return list.length > 0 && names.every((n) => LOCK_OPEN_PAIRING.test(n)) && list.every((f) => small(f?.body)) && (await room(names));
      }
      default:
        return false;
    }
  };

  return {
    async invite({ urls, private: wantsPrivate = false, partner = false }) {
      const { state } = await load();
      const secret = b64url(randomBytes(SECRET_BYTES));
      const until = now() + INVITE_MS;
      // A partner reaches this computer as any device does, relay included, so it never pairs as private.
      const isPrivate = wantsPrivate && !partner;
      invites.set(secret, { until, private: isPrivate, partner });
      // A loopback address only reaches this computer from itself, so it says nothing to another device.
      const reachable = urls.filter((u) => !/^https?:\/\/(127\.|localhost|\[::1\])/.test(u));
      if (reachable.length > 0) setAddresses(reachable);
      // The relay admits the pairing device on this ticket until the invite runs out; pairing then issues the device its own.
      const body = { v: 1, home: state.pub, room: state.room, relay: relayOrigin, urls: [...urls], secret, ticket: await signTicket(state.gate, 'invite', until), ...(isPrivate ? { private: true } : {}), ...(partner ? { partner: true } : {}) };
      return HOME_INVITE_PREFIX + b64url(utf8(JSON.stringify(body)));
    },
    acceptDirect(accept) {
      direct = accept;
    },
    setAddresses,
    async room() {
      return (await load()).state.room;
    },
    async publicKey() {
      return (await load()).state.pub;
    },
    async gate() {
      return (await load()).state.gate;
    },
    async earlierGates() {
      const { state } = await load();
      if (pruneGates(state, now())) await save(state);
      return (state.earlierGates ?? []).map((g) => g.gate);
    },
    onKeyChange(listener) {
      keyListeners.add(listener);
      return () => keyListeners.delete(listener);
    },
    async devices() {
      return [...(await load()).state.devices];
    },
    async removeDevice(id) {
      await removeDevice((await load()).state, id);
    },
    async joinPartner(invite, options = {}) {
      const { state } = await load();
      if (await lock.locked()) throw new SyncError('already-set-up', LOCKED_JOIN);
      if (state.devices.length > 0) throw new SyncError('already-set-up', 'this home computer has paired devices of its own; remove them before it becomes a partner');
      if (!readHomeInvite(invite).partner) throw new SyncError('wrong-code', 'this invite is for a device, not for a second home computer');
      const transport = newTransport(transportOptions(options), state.room);
      const { credential, secret } = await credentialFromInvite(invite);
      try {
        const reply = await transport.call(credential, { op: 'pair', secret, deviceName: options.name ?? 'Home computer', room: state.room, urls: addresses });
        const identity = reply.identity as { pkcs8?: unknown; pub?: unknown; gate?: unknown } | undefined;
        if (typeof identity?.pkcs8 !== 'string' || typeof identity.pub !== 'string' || typeof identity.gate !== 'string') throw new SyncError('wrong-code', 'the other home computer did not hand over its key; update it and make a new invite');
        await importHomeKeyPair(fromB64url(identity.pkcs8), fromB64url(identity.pub));
        // The link first: it marks this computer as one that joined, which never makes a key to sign changes with.
        const token = renewedCredential(transport.current(credential), reply, now()).access;
        await kv.set(PARTNER_KEY, JSON.stringify({ token }));
        const rekey = typeof reply.rot === 'string' ? await verifyRekey(reply.rot, reply.rekey) : null;
        Object.assign(state, { pkcs8: identity.pkcs8, pub: identity.pub, gate: identity.gate, devices: [], changes: {}, removed: {}, homes: {}, tickets: {}, retired: [], earlierGates: [] });
        // Its own signing key goes: the group has one signer, the computer it started on.
        delete state.rot;
        delete state.rotPub;
        delete state.rekey;
        if (typeof reply.rot === 'string') state.rotPub = reply.rot;
        if (rekey && rekey.home === identity.pub) state.rekey = rekey;
        await takeShared(state, readShared(reply.state));
        // Locked there: this computer takes the lock before it serves any of the devices it just took over.
        await levelLock((op) => transport.call(token, op), summaryOf(reply.lock), false);
        loaded = keysOf(state);
        await loaded;
        keyChanged();
      } finally {
        transport.close(credential);
      }
    },
    async mirror(options = {}) {
      const { state } = await load();
      const text = await kv.get(PARTNER_KEY);
      if (!text) throw new SyncError('not-paired', 'this home computer is not a partner of another; open a partner invite first');
      const link = JSON.parse(text) as { token: string; base?: Record<string, { l: string; r: string }> };
      const transport = newTransport(transportOptions(options), state.room);
      if (await lock.locked()) holdUntil = now() + CATCH_UP_MS;
      return runMirror({
        files,
        transport,
        link,
        saveLink: () => kv.set(PARTNER_KEY, JSON.stringify(link)),
        exchange: async (reply) => {
          const rekeyed = await adoptKey(state, reply);
          await takeShared(state, readShared(reply.state));
          linkedReads = transport.reads(link.token, 'home-lock') === true;
          await levelLock((op) => transport.call(link.token, op), summaryOf(reply.lock), true);
          return rekeyed;
        },
        mine: () => shared(state),
        mineLock: () => lock.summary(),
        key: () => state.pub,
        writeLocal: async (name, bytes, ifRev, modifiedAt) => {
          const rev = await serial(() => files.write(name, bytes, ifRev, modifiedAt));
          changed(true);
          return rev;
        },
        removeLocal: async (name) => {
          await serial(() => files.remove(name));
          changed(true);
        },
        onLocalChange: (wake) => {
          mirrorWakes.add(wake);
          return () => mirrorWakes.delete(wake);
        },
        renew: (token, reply) => renewedCredential(token, reply, now()).access,
        now,
        options: {
          ...options,
          onState: (s) => {
            holdUntil = 0;
            options.onState?.(s);
          },
        },
      });
    },
    async mesh(options = {}) {
      const { state } = await load();
      if (await lock.locked()) throw new SyncError('already-set-up', LOCKED_MESH);
      const linked = await kv.get(PARTNER_KEY);
      let identity: { pkcs8: string; pub: string };
      let joined = '';
      if (linked) {
        const c = JSON.parse((JSON.parse(linked) as { token: string }).token) as { pkcs8: string; pub: string; room: string };
        identity = { pkcs8: c.pkcs8, pub: c.pub };
        joined = c.room;
      } else {
        // The one the others joined paired with no one, so it has no device key the others know: it makes one and lists it.
        const kept = await kv.get(MESH_KEY);
        if (kept) identity = JSON.parse(kept) as { pkcs8: string; pub: string };
        else {
          const pair = await newHomeKeyPair();
          identity = { pkcs8: b64(pair.pkcs8), pub: b64(pair.publicKey) };
          await kv.set(MESH_KEY, JSON.stringify(identity));
        }
      }
      const device = hex(fromB64url(identity.pub));
      if (!linked && !state.devices.some((d) => d.id === device)) {
        state.devices = [...state.devices, { id: device, name: (options.name ?? 'Home computer').slice(0, 80), pairedAt: now(), partner: true }];
        await save(state);
      }
      const pair = await importHomeKeyPair(fromB64url(identity.pkcs8), fromB64url(identity.pub));
      meshed = { device, joined };
      meshKey = { pair, device };
      // With the signing key and the count of changes, a request sealed to a key the group gave up follows the change.
      const credential = (url: string) =>
        JSON.stringify({ pkcs8: identity.pkcs8, pub: identity.pub, home: state.pub, room: url, relay: '', urls: [url], ...(state.rotPub ? { rot: state.rotPub } : {}), ...(state.rekey ? { gen: state.rekey.n } : {}) });
      return runMesh({
        files,
        room: state.room,
        joined,
        transportTo: (url) => ({ transport: newTransport({ fetch: options.fetch, direct: false, now }, state.room, true), token: credential(url) }),
        mine: () => shared(state),
        key: () => state.pub,
        exchange: async (room, reply, nonce) => {
          // The answer proves which device it is before anything in it is taken: one removed from the group still holds
          // the shared key, and could otherwise answer as another.
          const claimed = typeof reply.device === 'string' && /^[0-9a-f]{64}$/.test(reply.device) ? reply.device : null;
          if (claimed === null || typeof reply.proof !== 'string') return { partner: false };
          if (reply.proof !== (await holderProof(pair.privateKey, fromHex(claimed), proofText(nonce, device, room, claimed)))) return { partner: false };
          if (state.removed?.[claimed] !== undefined && !state.devices.some((d) => d.id === claimed)) return { partner: false };
          // A key the group changed to reaches a holder from whichever holder it copies with, checked against the signing key.
          await adoptKey(state, reply);
          const read = readShared(reply.state);
          await takeShared(state, read);
          const entry = read.homes[room];
          const listed = state.devices.some((d) => d.id === claimed && d.partner === true);
          return { joined: entry?.device === claimed ? entry.joined : undefined, partner: listed };
        },
        ownAddresses: () => addresses,
        known: () => new Map(Object.entries(state.homes ?? {}).map(([room, h]) => [room, h.urls])),
        found: () => options.finder?.urlsFor(state.pub) ?? [],
        onFound: (wake) => options.finder?.onChange(wake) ?? (() => {}),
        loadBase: async (room) => bare(JSON.parse((await kv.get(`${MESH_KEY}:${room}`)) || '{}') as Base),
        saveBase: (room, base) => kv.set(`${MESH_KEY}:${room}`, JSON.stringify(base)),
        writeLocal: async (name, bytes, ifRev, modifiedAt) => {
          const rev = await serial(() => files.write(name, bytes, ifRev, modifiedAt));
          changed(true);
          return rev;
        },
        removeLocal: async (name) => {
          await serial(() => files.remove(name));
          changed(true);
        },
        onLocalChange: (wake) => {
          mirrorWakes.add(wake);
          return () => mirrorWakes.delete(wake);
        },
        options,
      });
    },
    async senderOf(head) {
      const device = requestDeviceOf(head);
      if (!device) return null;
      const id = hex(device);
      return (await load()).state.devices.some((d) => d.id === id) ? 'paired' : 'stranger';
    },
    async handle(bytes, { maxAnswerBytes } = {}) {
      const { state, keys, retired } = await load();
      let opened = await openRequest(keys, sessions, bytes);
      // Sealed to a key this computer gave up: opened only to tell the device of the change, never to serve it.
      let toRetiredKey = false;
      for (let i = retired.length - 1; i >= 0 && !opened; i--) {
        opened = await openRequest(retired[i]!, sessions, bytes);
        toRetiredKey = opened !== null;
      }
      if (!opened) return null;
      if (opened.sessionUnknown) return opened.seal(new Uint8Array());
      const request = {
        ...opened,
        seal: (body: Uint8Array) =>
          opened.seal(maxAnswerBytes !== undefined && body.length + ANSWER_OVERHEAD > maxAnswerBytes ? failure('http', 'the answer is too big to send through the relay; read the file in ranges, or on the home network') : body),
      };
      const t = now();
      forget(t);
      if (seen.has(request.requestId)) return null;
      // Kept until the time the request states is out of the window too, or one refused for a clock running fast
      // could be sent again, and served, once this computer's clock reached it; never past SEEN_MAX_MS, since that
      // time is the sender's to choose.
      seen.set(request.requestId, Math.min(Math.max(t, request.sentAt) + 2 * CLOCK_SKEW_MS, t + SEEN_MAX_MS));
      if (Math.abs(t - request.sentAt) > CLOCK_SKEW_MS) {
        return request.seal(failure('http', "this device's clock is more than five minutes off the home computer's; check the clock and try again"));
      }
      // An empty request only asks for the current session key, which every answer carries.
      if (request.body.length === 0) return request.seal(answer({ ok: true, speaks: syncSpeaks() }));
      const deviceId = hex(request.devicePublic);
      let parsed: unknown;
      try {
        parsed = JSON.parse(fromUtf8(request.body));
      } catch {
        return request.seal(failure('http', 'the request is not JSON'));
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return request.seal(failure('http', 'the request is not a JSON object'));
      const op = parsed as Record<string, unknown>;
      if (toRetiredKey && op.op === 'pair') return request.seal(failure('expired', 'this invite was made before the home computer changed its key; make a new one on the home computer'));
      if (op.op === 'pair') return request.seal(await pairDevice(host, invites, save, state, deviceId, op, t));
      if (!state.devices.some((d) => d.id === deviceId)) return request.seal(failure('signed-out', 'this device is not paired with the home computer'));
      if (toRetiredKey) {
        // A device that states what it reads, and not this, could do nothing with the signed change.
        const speaks = readSpeaks(op.speaks) ?? state.devices.find((d) => d.id === deviceId)?.speaks;
        if (speaks && !syncReads(speaks, 'home-rekey', 1)) return request.seal(failure('update-needed', KEY_CHANGED, 'device'));
        // The signed change and a ticket under the new gate: all a device needs to carry on, and nothing a computer that
        // only holds the old key could have made. A device on a release before key changes reads the message.
        return request.seal(answer({ error: { code: 'http', message: KEY_CHANGED }, rekey: state.rekey, ...keyFacts(state), ticket: await signTicket(state.gate, deviceId, t + TICKET_MS), homes: homesList(state) }));
      }
      // What the device says it runs is kept as it last said it; it says so again only after a hello.
      const said = readSpeaks(op.speaks);
      if (said && op.op !== 'unpair') {
        const told = speaksText(said);
        state.devices = state.devices.map((d) => (d.id === deviceId && (d.speaks === undefined || speaksText(d.speaks) !== told) ? { ...d, speaks: said } : d));
        if (state.devices.some((d) => d.id === deviceId && d.speaks === said)) await save(state);
      }
      if (op.op === 'unpair') {
        await removeDevice(state, deviceId);
        return request.seal(answer({ ok: true }));
      }
      // The replay cache dies with the process; a change recorded before a restart is caught by the device's floor instead,
      // and a replayed read is answered again, which only the device can open.
      // A holder copying with another names it, so an address that passed to a third holder mid-pass changes nothing there.
      if (typeof op.to === 'string' && op.to !== state.room) return request.seal(failure('http', 'this request is for another holder of the group'));
      // A partner holds the same files and the same lock, so it is served as the computer itself is.
      const partner = state.devices.some((d) => d.id === deviceId && d.partner);
      if (!partner && op.op !== 'lock') {
        if (holdUntil > t) return request.seal(failure('http', CATCHING_UP));
        if (!(await lock.serves(deviceId)) && !(await openWhileLocked(op))) return request.seal(notServed());
      }
      // A lock call that changes what is kept is held to the floor too: a replayed release or offer must not apply twice.
      const changes = op.op === 'write' || op.op === 'writeNew' || op.op === 'remove' || (op.op === 'lock' && ['on', 'offer', 'join', 'off', 'adopt'].includes(String(op.do)));
      if (changes && request.sentAt <= (floors[deviceId] ?? Number.NEGATIVE_INFINITY)) {
        return request.seal(failure('http', 'this change was sent before the home computer last started; it was applied then or not at all'));
      }
      // A device that states `home-order` sends one change at a time, each sealed after the last, so a copy of an earlier
      // change that arrives now was held back, and is refused.
      if (changes && request.sentAt <= (applied[deviceId] ?? Number.NEGATIVE_INFINITY) && syncReads(state.devices.find((d) => d.id === deviceId)?.speaks ?? null, 'home-order', 1)) {
        return request.seal(failure('http', 'this change was sent before one this home computer has applied from the same device'));
      }
      try {
        const result = (await runOp(host, op, state, deviceId, t)) as object;
        // Removed while the request ran: the answer may carry a ticket, or to a partner the key, made after the removal.
        if (!state.devices.some((d) => d.id === deviceId)) return request.seal(failure('signed-out', 'this device is not paired with the home computer'));
        if (changes) {
          applied[deviceId] = Math.max(applied[deviceId] ?? Number.NEGATIVE_INFINITY, request.sentAt);
          state.changes = { ...state.changes, [deviceId]: Math.max(state.changes?.[deviceId] ?? 0, request.sentAt) };
          await save(state);
        }
        return request.seal(answer({ ok: true, ...result }));
      } catch (e) {
        const code = e instanceof SyncError ? e.code : 'http';
        const outdated = e instanceof SyncError && e.outdated ? (e.outdated === 'this-device' ? 'home' : 'device') : undefined;
        // A file system error names a path under the owner's home folder, which a paired device must not learn.
        return request.seal(failure(code, e instanceof SyncError ? e.message : 'the home computer could not do that', outdated));
      }
    },
  };
}
