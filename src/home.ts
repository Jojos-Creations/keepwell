/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** The device side of a home computer: the user's always-on computer as storage, at home or through the Tiamat relay. */
import { b64, fromB64url, fromUtf8, hex, utf8 } from './bytes.js';
import { checkFolder } from './folder.js';
import { type SyncFormat, type SyncSpeaks, readSpeaks, syncReads, syncSpeaks } from './formats.js';
import { importHomeKeyPair, newHomeKeyPair, requestIdOf, SessionUnknownError, sealRequest, type HomeKeyPair, type HomeSessionKey } from './homeChannel.js';
import { DirectRequests, type HomeDirectRtc, type HomeMailbox, mailboxRequest, openDirect } from './homeDirect.js';
import { readHomeInvite } from './homeHost.js';
import { homeLockBinding } from './homeLock.js';
import { capped } from './http.js';
import { groupsForWriteNew, PART_BYTES, readRangeInParts, readWhole, writeWhole } from './homeParts.js';
import { verifyRekey } from './homeRekey.js';
import { TICKET_PROTOCOL_PREFIX, ticketExpiry } from './homeTicket.js';
import { SyncError, isSyncErrorCode, type SyncProvider, type SyncRemoteEntry, type SyncStoreLock, type SyncStoreLockStatus, type SyncTokens } from './types.js';

export const RELAY_PROTOCOL = 'keepwell-home-relay';
// Long enough for a computer on the same network to answer, short enough that a phone away from home soon tries the relay.
const LAN_TIMEOUT_MS = 1500;
const REQUEST_TIMEOUT_MS = 60_000;
// The Tiamat relay's limit for one message; the home network takes far more.
const RELAY_MAX_BYTES = 8 * 1024 * 1024;
const WATCH_MS = 25_000;
// Leaving should not hold a sign-out for long when the computer is off; the device's key is forgotten either way.
const UNPAIR_TIMEOUT_MS = 5_000;
// After the relay answers, the home network is tried again only after this, in case the device has come home.
const LAN_RETRY_MS = 60_000;
// A ticket is renewed this long before it runs out, so a device that is offline for days still joins the relay.
const RENEW_AHEAD_MS = 7 * 24 * 60 * 60_000;
// Renewal also brings the computer's partners, which a device must have stored to find one after an app restart.
const RENEW_EVERY_MS = 24 * 60 * 60_000;
// Without a ticket the home network still works; the relay is tried again with a new ticket after this.
const RENEW_RETRY_MS = 60 * 60_000;
// Renewal rides on an ordinary pull; it should not hold one for a full request timeout when the computer is off.
const RENEW_TIMEOUT_MS = 15_000;
// Setting up a direct connection is tried at most this often per home computer, since each try costs a slow round trip.
const DIRECT_RETRY_MS = 60_000;
// A drive mailbox answers within its provider's change signal, up to Google Drive's and OneDrive's 15 s poll and more.
const MAILBOX_TIMEOUT_MS = 45_000;
// A room with a partner's room still to try gets this long, so a computer that left the relay costs seconds, not the whole wait.
const ROOM_TIMEOUT_MS = 15_000;

/**
 * Options for {@link home}.
 * @public
 */
export interface HomeOptions {
  /** The app's own folder on the home computer, with the same rules as a drive provider's `folder`. */
  readonly folder?: string;
  /** This device's name as the home computer lists it. */
  readonly deviceName?: string;
  /** Replaces the global `fetch`, for tests. */
  readonly fetch?: typeof fetch;
  /** Opens a WebSocket in place of the global `WebSocket`, for tests and runtimes without one. */
  readonly webSocket?: (url: string, protocols: string[]) => WebSocket;
  /**
   * The largest file the home computer may say it holds when this device reads it: a bigger one is refused with an
   * `http` {@link SyncError} before any memory is set aside. Default 512 MiB, what a home computer takes unless its
   * own app says otherwise; raise it to match a computer set up for more.
   */
  readonly maxFileBytes?: number;
  /** The most bytes read from one answer of the home computer on the home network. Default 64 MiB. */
  readonly maxAnswerBytes?: number;
  /**
   * Asked before a private pairing ({@link HomeHost.invite} with `private`) starts using the Tiamat relay, after the
   * home network and a direct connection failed. Resolving true allows the relay until the home computer next answers
   * directly; after that, the next time the relay is needed it is asked again. It is asked on every request that would
   * need the relay while it resolves false, so resolve at once (show the question without waiting for it) and let sync
   * retry: such a request fails with `relay-not-allowed`, nothing reaches the relay, and the direct routes are tried
   * again on the next request. Pairings that are not private ignore it. Default: never allowed.
   */
  readonly allowRelay?: () => boolean | Promise<boolean>;
  /**
   * WebRTC for direct connections to the home computer when the home network does not reach it, set up through the
   * `mailbox` or the relay. Default the runtime's own `RTCPeerConnection` where there is one; false turns them off.
   */
  readonly direct?: HomeDirectRtc | false;
  /**
   * A place in the user's own drive both this device and the home computer can reach, such as {@link syncMailbox},
   * used to set up a direct connection, learn the computer's current addresses, and as a last, slow route that
   * never involves Tiamat. The home computer must serve the same mailbox ({@link serveHomeMailbox}).
   */
  readonly mailbox?: HomeMailbox;
  /**
   * Addresses found on the home network for the home computer with this public key (the invite's `home`, as base64),
   * such as `findHomes(...).urlsFor` from `@jojos-creations/keepwell/node`. They are tried each time a request goes
   * out, after the addresses the computer last gave and before the ones paired with, so a computer whose address
   * changed is reached again with no drive or relay.
   */
  readonly discovered?: (home: string) => readonly string[];
  /**
   * Called each time the home computer answers this device's hello, once per run and computer, with what it says it
   * runs; null from a home computer on a version before 0.8, which says nothing.
   */
  readonly onSpeaks?: (speaks: SyncSpeaks | null) => void;
  /** Epoch ms, for tests. */
  readonly now?: () => number;
}

interface Credential {
  pkcs8: string;
  pub: string;
  home: string;
  room: string;
  relay: string;
  /** A private pairing: the relay is used only once {@link HomeOptions.allowRelay} says so. */
  private?: boolean;
  urls: string[];
  /** Admits this device to the relay room; absent until the home computer has issued one. */
  ticket?: string;
  /** The computer's partners, which hold the same files and answer for it, as of the last renewal. */
  homes?: HomeElsewhere[];
  /** The key that signs a change of the computer's key, kept from the first answer that named it. */
  rot?: string;
  /** The count of the last change of key this device followed, so an earlier one is never followed again. */
  gen?: number;
}

/** A partner home computer: its relay room and its home-network addresses. */
interface HomeElsewhere {
  readonly room: string;
  readonly urls: string[];
}

/** The partners an answer lists, or undefined when it lists none (a computer older than partners). */
function homesOf(reply: Record<string, unknown>): HomeElsewhere[] | undefined {
  if (!Array.isArray(reply.homes)) return undefined;
  const out: HomeElsewhere[] = [];
  for (const h of reply.homes as { room?: unknown; urls?: unknown }[]) {
    if (typeof h?.room !== 'string' || !Array.isArray(h.urls)) continue;
    out.push({ room: h.room, urls: h.urls.filter((u): u is string => typeof u === 'string') });
  }
  return out;
}


function credentialOf(token: string): Credential {
  try {
    return JSON.parse(token) as Credential;
  } catch {
    throw new SyncError('signed-out', 'this device holds no home computer pairing');
  }
}

/**
 * A {@link SyncProvider} over the user's own always-on computer, which runs {@link createHomeHost}. A device pairs with
 * an invite from that computer through {@link Sync.signInWithCode}; there is no OAuth sign-in. Requests go straight to
 * the computer on the home network and, when it does not answer there, through the Tiamat relay, which passes the
 * sealed bytes along without being able to read them. Files are stored as plain files on the home computer, as on a
 * drive.
 * @public
 */
export function home(options: HomeOptions = {}): SyncProvider {
  return homeProvider(options, newTransport(options), options.folder);
}

/** The keys, routes and relay sockets one `home()` and its account-level provider share, so a device opens one relay connection per home. */
export interface Transport {
  readonly call: (token: string, op: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>;
  /** Closes this device's direct connection and relay socket to the computer `token` names. */
  readonly close: (token: string) => void;
  /** `token` with what this process learned since it was stored, such as the computer's new key; the one to store next. */
  readonly current: (token: string) => string;
  /** Whether the computer `token` names reads version 1 of `format`; undefined until it has answered this process once. */
  readonly reads: (token: string, format: SyncFormat) => boolean | undefined;
  account?: SyncProvider;
}

const runtimeRtc = (): HomeDirectRtc | undefined => {
  const ctor = (globalThis as { RTCPeerConnection?: HomeDirectRtc['RTCPeerConnection'] }).RTCPeerConnection;
  return ctor ? { RTCPeerConnection: ctor } : undefined;
};

/**
 * `self` is the relay room of the partner computer using this transport, which must never reach itself as its partner.
 * With `exact` a request goes only to the credential's own addresses: no partner's, no relay, no direct connection.
 */
export function newTransport({ fetch: fetchFn = (...a) => fetch(...a), webSocket = (url, protocols) => new WebSocket(url, protocols), allowRelay = () => false, direct, mailbox, discovered, onSpeaks, now = Date.now, maxAnswerBytes = 64 * 1024 * 1024 }: HomeOptions, self?: string, exact = false): Transport {
  const rtc = direct === false ? undefined : (direct ?? runtimeRtc());
  const keys = new Map<string, Promise<{ device: HomeKeyPair; home: Uint8Array<ArrayBuffer> }>>();
  // Keyed by the device key and the computer's, which a ticket renewal keeps while it rewrites the credential.
  const keysOf = (c: Credential) => {
    const id = `${c.pub} ${c.home}`;
    let k = keys.get(id);
    if (!k) {
      k = importHomeKeyPair(fromB64url(c.pkcs8), fromB64url(c.pub)).then((device) => ({ device, home: fromB64url(c.home) }));
      keys.set(id, k);
    }
    return k;
  };
  // What this process learned that a stored credential does not hold yet, by the device key and the computer's key the
  // credential names: the key that signs changes, and the computer's new key once it changed.
  const learned = new Map<string, Partial<Credential>>();
  const learn = (c: Credential, more: Partial<Credential>) => learned.set(`${c.pub} ${c.home}`, { ...learned.get(`${c.pub} ${c.home}`), ...more });
  const current = (stored: Credential): Credential => {
    let c = stored;
    // One step per change of key the credential is behind.
    for (let step = 0; step < 64; step++) {
      const more = learned.get(`${c.pub} ${c.home}`);
      if (!more) break;
      const next = { ...c, ...more };
      if (next.home === c.home) return next;
      c = next;
    }
    return c;
  };

  /**
   * The credential for the key the computer changed to, from an answer that carried a signed change. A device holding
   * the signing key follows only a change that key signed, so a removed partner, which still holds the old key, cannot
   * lead it anywhere. A device that was given no signing key when it paired follows nothing: the answer comes sealed
   * under the old key, which the removed partner holds too, so a signing key taken from it could be the partner's own.
   */
  async function follow(c: Credential, reply: Record<string, unknown>): Promise<Credential> {
    const rot = c.rot;
    if (rot === undefined) throw new SyncError('signed-out', 'the home computer changed its key after a partner computer was removed, and this device paired before it could check such a change; pair it with the home computer again');
    const rekey = await verifyRekey(rot, reply.rekey);
    if (!rekey || rekey.n <= (c.gen ?? 0) || rekey.home === c.home) throw new SyncError('http', 'the home computer answered with a change of key this device could not check');
    const ticket = typeof reply.ticket === 'string' && ticketExpiry(reply.ticket) !== null ? reply.ticket : c.ticket;
    const more: Partial<Credential> = { home: rekey.home, gen: rekey.n, rot, ticket, ...(homesOf(reply) ? { homes: homesOf(reply) } : {}) };
    learn(c, more);
    sessions.delete(c.home);
    return { ...c, ...more };
  }

  // Per home: the address that answered last, tried first, and until when to skip the home network after the relay answered.
  // `relayAllowed`: a private pairing's user said yes to the relay, until the home computer next answers directly.
  // `direct`: an open direct connection; `learned`: addresses the computer gave since pairing, newest first.
  interface Route {
    lan: string | null;
    skipLanUntil: number;
    relayAllowed?: boolean;
    direct?: DirectRequests;
    directTried?: number;
    connecting?: Promise<void>;
    learned?: string[];
    /** Partners the computer listed since this process started, newer than the credential's. */
    homes?: HomeElsewhere[];
    /** The relay room that answered last, tried first. */
    relayRoom?: string;
  }
  const routes = new Map<string, Route>();
  // Per home: the time of the latest request sealed, which the next must pass, and the changes in line.
  const lastSealed = new Map<string, number>();
  const changing = new Map<string, Promise<unknown>>();
  const stamp = (home: string): number => {
    const t = Math.max(now(), (lastSealed.get(home) ?? Number.NEGATIVE_INFINITY) + 1);
    lastSealed.set(home, t);
    return t;
  };
  const relays = new Map<string, RelaySocket>();

  type Sealed = Awaited<ReturnType<typeof sealRequest>>;
  type Carrier = (request: Sealed) => Promise<Uint8Array>;

  // Per home, in memory only: the session key its answers last carried, which later requests are encrypted to.
  const sessions = new Map<string, HomeSessionKey>();
  const hellos = new Map<string, Promise<HomeSessionKey>>();
  // Homes this device has said hello to and not yet told what it runs.
  const unsaid = new Set<string>();
  // What each home computer last said it runs; null from one on a release before statements. Read after `sessionOf`.
  const spoken = new Map<string, SyncSpeaks | null>();

  /** The home's session key, asked for with an empty request, a hello, when this process has none yet. */
  function sessionOf(c: Credential, timeoutMs: number): Promise<HomeSessionKey> {
    const known = sessions.get(c.home);
    if (known) return Promise.resolve(known);
    let pending = hellos.get(c.home);
    if (!pending) {
      pending = hello(c, timeoutMs).finally(() => hellos.delete(c.home));
      hellos.set(c.home, pending);
    }
    return pending;
  }

  async function hello(c: Credential, timeoutMs: number): Promise<HomeSessionKey> {
    const k = await keysOf(c);
    const learn = (s: HomeSessionKey) => sessions.set(c.home, s);
    // Never moves to a direct connection: that would send a request that waits for this session key.
    const reply = JSON.parse(fromUtf8(await sendSealed(c, () => sealRequest(k.device, k.home, new Uint8Array(), now(), { onSession: learn }), timeoutMs, false))) as { error?: { message?: string }; speaks?: unknown };
    const session = sessions.get(c.home);
    if (reply.error || !session) throw new SyncError('http', `home computer: ${reply.error?.message ?? 'sent no session key'}`);
    // The computer has said what it runs, so this device owes it the same on its next request.
    unsaid.add(c.home);
    const speaks = readSpeaks(reply.speaks);
    spoken.set(c.home, speaks);
    try {
      onSpeaks?.(speaks);
    } catch {
      // The app's callback is not part of the exchange.
    }
    return session;
  }

  /** `send` with a session key sealed in, run again once if the computer answered that it does not hold the key; the answer gave the key to use. */
  async function withSession<T>(c: Credential, timeoutMs: number, send: (seal: (body: Uint8Array) => (() => Promise<Sealed>)) => Promise<T>): Promise<T> {
    const k = await keysOf(c);
    const attempt = async () => {
      const session = await sessionOf(c, timeoutMs);
      return send((body) => () => sealRequest(k.device, k.home, body, stamp(c.home), { session, onSession: (s) => sessions.set(c.home, s) }));
    };
    try {
      return await attempt();
    } catch (e) {
      if (!(e instanceof SessionUnknownError)) throw e;
      return attempt();
    }
  }

  /** One request over `carrier`, opened and read as JSON; a refusal from the computer rejects. */
  async function exchange(c: Credential, op: Record<string, unknown>, carrier: Carrier): Promise<Record<string, unknown>> {
    const body = utf8(JSON.stringify(op));
    const reply = await withSession(c, REQUEST_TIMEOUT_MS, async (seal) => {
      const request = await seal(body)();
      return JSON.parse(fromUtf8(await request.open(await carrier(request)))) as Record<string, unknown> & { error?: { message?: string } };
    });
    if (reply.error) throw new SyncError('http', `home computer: ${reply.error.message ?? 'refused'}`);
    return reply;
  }

  /** Sets up a direct connection, with the offer and answer carried by a slow route; resolves once it is open. */
  function connectDirect(c: Credential, route: Route, carrier: Carrier): Promise<void> {
    if (!rtc || route.connecting) return route.connecting ?? Promise.resolve();
    route.directTried = now();
    route.connecting = openDirect(rtc, async (offer) => {
      const reply = await exchange(c, { op: 'direct', sdp: offer }, carrier);
      if (Array.isArray(reply.urls)) route.learned = reply.urls.filter((u): u is string => typeof u === 'string' && !c.urls.includes(u));
      if (typeof reply.sdp !== 'string') throw new SyncError('http', 'the home computer takes no direct connections');
      return reply.sdp;
    })
      .then((channel) => {
        route.direct = new DirectRequests(channel);
        channel.onClose(() => {
          if (route.direct?.channel === channel) route.direct = undefined;
        });
      })
      .finally(() => {
        route.connecting = undefined;
      });
    return route.connecting;
  }
  // The computer sets up direct connections only for paired devices, so a pairing request never asks for one.
  const directDue = (route: Route, paired: boolean) => paired && rtc !== undefined && !route.direct && now() - (route.directTried ?? Number.NEGATIVE_INFINITY) >= DIRECT_RETRY_MS;
  // Sealed afresh for the relay: a request the home network delivered late was seen there, and its id would be a replay.
  const routeOf = (c: Credential): Route => {
    const route: Route = routes.get(c.room) ?? { lan: null, skipLanUntil: 0 };
    routes.set(c.room, route);
    return route;
  };
  const partnersOf = (c: Credential, route: Route) => (exact ? [] : (route.homes ?? c.homes ?? []).filter((h) => h.room !== c.room && h.room !== self));
  const dropRelays = (c: Credential, route: Route) => {
    for (const room of [c.room, ...partnersOf(c, route).map((h) => h.room)]) {
      relays.get(room)?.close();
      relays.delete(room);
    }
  };
  async function sendSealed(c: Credential, seal: () => Promise<Sealed>, timeoutMs: number, paired = true): Promise<Uint8Array> {
    const route = routeOf(c);
    const partners = partnersOf(c, route);
    // A partner shares the computer's key, so its addresses answer the same sealed request; they come after the computer's own.
    const known = [...new Set([...(route.learned ?? []), ...(discovered?.(c.home) ?? []), ...c.urls, ...partners.flatMap((h) => h.urls)])];
    const order = now() < route.skipLanUntil ? [] : route.lan ? [route.lan, ...known.filter((u) => u !== route.lan)] : known;
    const lanRequest = order.length > 0 ? await seal() : null;
    // A route may answer that one side needs an update. Another route, such as a partner computer, may still
    // answer the request, so that is thrown only when none does.
    let outdated: SyncError | undefined;
    const note = (e: unknown) => {
      if (e instanceof SyncError && e.code === 'update-needed') outdated ??= e;
    };
    for (const url of order) {
      try {
        // An address not known to answer gets a short wait, so being away from home costs little before the relay.
        const wait = url === route.lan ? timeoutMs : Math.min(timeoutMs, LAN_TIMEOUT_MS);
        const at = `${url.replace(/\/$/, '')}/keepwell-home`;
        const res = capped(await fetchFn(at, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: lanRequest?.bytes, signal: AbortSignal.timeout(wait) }), at, { maxBodyBytes: maxAnswerBytes });
        if (!res.ok) {
          // A computer that does not open this version of the messages says so in the body of its 400.
          if (res.status === 400) await lanRequest?.open(new Uint8Array(await res.arrayBuffer())).catch(note);
          continue;
        }
        route.lan = url;
        const out = await lanRequest!.open(new Uint8Array(await res.arrayBuffer()));
        if (c.private && route.relayAllowed) {
          route.relayAllowed = false;
          dropRelays(c, route);
        }
        return out;
      } catch (e) {
        if (e instanceof SessionUnknownError) throw e;
        note(e);
        // Not on the home network, or the computer is off: try the next address, then the relay.
      }
    }
    route.lan = null;
    if (exact) throw new SyncError('http', 'nothing answered at that address');
    const directly = async (): Promise<Uint8Array | null> => {
      const via = route.direct;
      if (!via || via.channel.closed) return null;
      try {
        const request = await seal();
        const out = await request.open(await via.send(request.bytes, request.requestId, timeoutMs));
        if (c.private && route.relayAllowed) {
          route.relayAllowed = false;
          dropRelays(c, route);
        }
        return out;
      } catch (e) {
        if (e instanceof SessionUnknownError) throw e;
        note(e);
        via.channel.close();
        return null;
      }
    };
    const viaDirect = await directly();
    if (viaDirect) return viaDirect;
    if (mailbox) {
      const carrier: Carrier = (request) => mailboxRequest(mailbox, request.bytes, request.requestId, MAILBOX_TIMEOUT_MS);
      if (directDue(route, paired)) {
        try {
          await connectDirect(c, route, carrier);
          const out = await directly();
          if (out) return out;
        } catch {
          // No direct path this time; the drive itself still carries the request.
        }
      }
      try {
        const request = await seal();
        return await request.open(await carrier(request));
      } catch (e) {
        if (e instanceof SessionUnknownError) throw e;
        note(e);
        // The drive did not answer in time either.
      }
    }
    if (c.private && c.relay === '') throw new SyncError('relay-not-allowed', 'the home computer did not answer directly, and this pairing has no relay to fall back on');
    // A callback that throws counts as a no, so a broken prompt can never open the relay.
    if (c.private && !route.relayAllowed) route.relayAllowed = await Promise.resolve().then(allowRelay).then((yes) => yes === true, () => false);
    if (c.private && !route.relayAllowed && outdated) throw outdated;
    if (c.private && !route.relayAllowed) throw new SyncError('relay-not-allowed', 'the home computer did not answer directly, and this private pairing may not use the Tiamat relay until its user allows it');
    // The computer's own room first, then each partner's: a partner joins the relay in its own room, under the same gate.
    const rooms = [c.room, ...partners.map((h) => h.room)];
    const ordered = route.relayRoom && rooms.includes(route.relayRoom) ? [route.relayRoom, ...rooms.filter((r) => r !== route.relayRoom)] : rooms;
    let failure: unknown;
    for (const room of ordered) {
      let relay = relays.get(room);
      if (!relay || relay.closed || relay.ticket !== c.ticket) {
        relay?.close();
        relay = new RelaySocket(webSocket, `${c.relay.replace(/^http/, 'ws').replace(/\/$/, '')}/v1/relay/${encodeURIComponent(room)}`, c.ticket);
        relays.set(room, relay);
      }
      let out: Uint8Array;
      try {
        const request = await seal();
        const last = room === ordered[ordered.length - 1];
        out = await request.open(await relay.send(request.bytes, request.requestId, last ? timeoutMs : Math.min(timeoutMs, ROOM_TIMEOUT_MS)));
      } catch (e) {
        if (e instanceof SessionUnknownError) {
          // This room's computer answered, so the retry goes to it first.
          route.relayRoom = room;
          throw e;
        }
        note(e);
        failure = e;
        continue;
      }
      route.relayRoom = room;
      route.skipLanUntil = now() + LAN_RETRY_MS;
      // Over the relay, also try to move to a direct connection, so the relay carries only the setup.
      const viaRelay = relay;
      if (directDue(route, paired)) {
        void connectDirect(c, route, (r) => viaRelay.send(r.bytes, r.requestId, REQUEST_TIMEOUT_MS)).catch(() => undefined);
      }
      return out;
    }
    throw outdated ?? failure;
  }

  async function callOnce(token: string, op: Record<string, unknown>, timeoutMs: number) {
    let c = current(credentialOf(token));
    type Reply = Record<string, unknown> & { error?: { code?: string; message?: string; outdated?: string; lock?: unknown } };
    const send = async (to: Credential) => {
      // Built once the hello is done, so the first request after it, and every pairing, says what this device runs.
      let said = false;
      const body = () => {
        said = op.op === 'pair' || unsaid.has(to.home);
        return utf8(JSON.stringify(said ? { ...op, speaks: syncSpeaks() } : op));
      };
      const answered = JSON.parse(fromUtf8(await withSession(to, timeoutMs, (seal) => sendSealed(to, seal(body()), timeoutMs, op.op !== 'pair')))) as Reply;
      // An error may have been answered before the computer kept the statement, so it is owed again.
      if (said && !answered.error) unsaid.delete(to.home);
      return answered;
    };
    let reply = await send(c);
    // The computer changed its key while this device was away: the request was not served, and is sent again to the new key.
    if (reply.error && reply.rekey !== undefined) {
      c = await follow(c, reply);
      reply = await send(c);
    }
    if (reply.error?.code === 'update-needed') throw new SyncError('update-needed', `home computer: ${reply.error.message ?? 'refused'}`, undefined, undefined, reply.error.outdated === 'device' ? 'this-device' : 'other-device');
    // Status 403 only on the lock's own refusal, which is what has a device prove itself and ask again.
    if (reply.error) throw new SyncError(isSyncErrorCode(reply.error.code) ? reply.error.code : 'http', `home computer: ${reply.error.message ?? 'refused'}`, reply.error.code === 'not-member' && reply.error.lock === true ? 403 : undefined);
    // Only pairing gives the signing key: the invite named the key that sealed this answer, and no later answer is
    // known to come from a computer still in the group.
    if (op.op === 'pair' && typeof reply.rot === 'string' && c.rot === undefined) learn(c, { rot: reply.rot });
    if (typeof reply.gen === 'number' && Number.isSafeInteger(reply.gen) && reply.gen > (c.gen ?? 0)) learn(c, { gen: reply.gen });
    const homes = homesOf(reply);
    if (homes) routeOf(c).homes = homes;
    return reply;
  }

  return {
    current: (token) => JSON.stringify(current(credentialOf(token))),
    close(token) {
      const c = current(credentialOf(token));
      const route = routeOf(c);
      route.direct?.channel.close();
      sessions.delete(c.home);
      dropRelays(c, route);
      routes.delete(c.room);
    },
    reads(token, format) {
      const said = spoken.get(current(credentialOf(token)).home);
      // A computer that stated nothing is on a release before statements, and reads nothing introduced since.
      return said === undefined ? undefined : syncReads(said, format, 1, 0);
    },
    call(token, op, timeoutMs = REQUEST_TIMEOUT_MS) {
      if (!changesFiles(op)) return callOnce(token, op, timeoutMs);
      // One change at a time per computer, each sealed after the last: a copy of an earlier change that a route held back
      // then carries an older time than any change the computer applied since, and it refuses that copy.
      const home = current(credentialOf(token)).home;
      const run = (changing.get(home) ?? Promise.resolve()).then(() => callOnce(token, op, timeoutMs));
      changing.set(home, run.catch(() => undefined));
      return run;
    },
  };
}

/**
 * The credential with its ticket and the partners the answer listed, renewed again in a day or when the ticket is due,
 * whichever is sooner; without a ticket, soon, so renewal is tried again.
 */
function ticketed(c: Credential, reply: Record<string, unknown>, now: number): SyncTokens {
  const { ticket } = reply;
  const exp = typeof ticket === 'string' ? ticketExpiry(ticket) : null;
  const homes = homesOf(reply) ?? c.homes;
  const credential: Credential = { ...c, ticket: typeof ticket === 'string' && exp !== null ? ticket : undefined, ...(homes ? { homes } : {}) };
  return { access: JSON.stringify(credential), refresh: '', expiresAt: exp === null ? now + RENEW_RETRY_MS : Math.min(exp - RENEW_AHEAD_MS, now + RENEW_EVERY_MS) };
}

/** A new device key pair and the credential an invite gives it, before pairing. */
export async function credentialFromInvite(invite: string): Promise<{ credential: string; secret: string }> {
  const read = readHomeInvite(invite);
  const pair = await newHomeKeyPair();
  const c: Credential = { pkcs8: b64(pair.pkcs8), pub: b64(pair.publicKey), home: read.home, room: read.room, relay: read.relay, urls: read.urls, ticket: read.ticket, ...(read.private ? { private: true } : {}) };
  return { credential: JSON.stringify(c), secret: read.secret };
}

/** The credential `token` with what a pairing or renewal answered, as a device or a partner computer keeps it. */
export function renewedCredential(token: string, reply: Record<string, unknown>, now: number): SyncTokens {
  return ticketed(credentialOf(token), reply, now);
}

/** True for the requests the computer counts as changes: what a device must send in order. */
const changesFiles = (op: Record<string, unknown>): boolean => op.op === 'write' || op.op === 'writeNew' || op.op === 'remove' || (op.op === 'lock' && ['on', 'offer', 'join', 'off', 'adopt'].includes(String(op.do)));

function homeProvider(options: HomeOptions, transport: Transport, folder: string | undefined): SyncProvider {
  const { deviceName = 'Device', now = Date.now } = options;
  const prefix = checkFolder(folder) === undefined ? '' : `${folder}/`;
  const { call } = transport;
  const strip = (name: string) => name.slice(prefix.length);
  const watching = new Map<string, string>();
  let serial = 0;

  return {
    folder,
    get account() {
      if (folder === undefined) return undefined;
      transport.account ??= homeProvider(options, transport, undefined);
      return transport.account;
    },
    id: 'home',
    credentialOnly: true,
    oauth: { authorizeUrl: 'https://keepwell-home.invalid/authorize', tokenUrl: 'https://keepwell-home.invalid/token', clientId: 'keepwell-home' },
    async signInWithCode(code) {
      if (readHomeInvite(code).partner) throw new SyncError('wrong-code', 'this invite is for a second home computer; open it there');
      const { credential, secret } = await credentialFromInvite(code);
      const reply = await call(credential, { op: 'pair', secret, deviceName });
      return renewedCredential(transport.current(credential), reply, now());
    },
    async refresh(tokens) {
      try {
        const reply = await call(tokens.access, { op: 'ticket' }, RENEW_TIMEOUT_MS);
        // With what the answer taught: the key that signs changes, and the computer's new key when it changed.
        return renewedCredential(transport.current(tokens.access), reply, now());
      } catch (e) {
        if (e instanceof SyncError && e.code === 'signed-out') throw e;
        // The computer is off, or too old to issue tickets: keep the pairing, and the home network with it.
        return { ...tokens, expiresAt: now() + RENEW_RETRY_MS };
      }
    },
    async signOut(token) {
      // Short: the computer may be off, and the device forgets its key either way.
      try {
        await call(token, { op: 'unpair' }, UNPAIR_TIMEOUT_MS);
      } finally {
        transport.close(token);
      }
    },
    async list(token) {
      const reply = await call(token, { op: 'list' });
      return (reply.files as SyncRemoteEntry[]).filter((f) => f.name.startsWith(prefix)).map((f) => ({ ...f, name: strip(f.name) }));
    },
    async read(token, name) {
      const f = await readWhole((op) => call(token, op), prefix + name, options.maxFileBytes);
      return f ? { name, ...f } : null;
    },
    readRange: (token, name, start, end) => readRangeInParts((op) => call(token, op), prefix + name, start, end),
    write: (token, name, bytes, ifRev, modifiedAt) => writeWhole((op) => call(token, op), prefix + name, bytes, ifRev, modifiedAt, () => transport.reads(token, 'home-parts')),
    async writeNew(token, files) {
      for (const group of groupsForWriteNew(files)) {
        const only = group[0];
        if (group.length === 1 && only && only.bytes.length > PART_BYTES) {
          try {
            await writeWhole((op) => call(token, op), prefix + only.name, only.bytes, null, only.modifiedAt, () => transport.reads(token, 'home-parts'));
          } catch (e) {
            // Create-only: a taken name is left as it is.
            if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
          }
        } else await call(token, { op: 'writeNew', files: group.map((f) => ({ name: prefix + f.name, body: b64(f.bytes), modifiedAt: f.modifiedAt })) });
      }
    },
    async remove(token, name, ifRev) {
      await call(token, { op: 'remove', name: prefix + name, ...(ifRev === undefined ? {} : { ifRev }) });
    },
    storeLock(token): SyncStoreLock {
      const lock = (body: Record<string, unknown>) => call(token, { op: 'lock', ...body });
      return {
        binds: homeLockBinding(hex(fromB64url(credentialOf(transport.current(token)).pub))),
        format: 'home-lock',
        async status() {
          try {
            return (await lock({ do: 'status' })) as unknown as SyncStoreLockStatus;
          } catch (e) {
            // A computer on a release before the lock does not know the call, and nothing there is locked.
            if (e instanceof SyncError && e.code === 'update-needed' && e.outdated === 'other-device') return { locked: false, group: null, member: null, joining: false, files: [] };
            throw e;
          }
        },
        files: async () => (await lock({ do: 'files' })).files as { name: string; text: string }[],
        async offer(files) {
          const reply = await lock({ do: 'offer', files });
          return reply.notLocked === true ? null : (reply.kept as string[]);
        },
        async on(files, proof, change) {
          const { result } = await lock({ do: 'on', files, proof, change });
          if (result === 'has-partners') throw new SyncError('already-set-up', 'home computer: it copies with holders on one network, which do not keep the lock; stop them, then lock');
          if (result === 'partners-behind') throw new SyncError('update-needed', 'home computer: a partner computer runs a keepwell without the lock, and would not keep it; update the app on it, then lock', undefined, undefined, 'other-device');
          return result as 'locked' | 'already-locked' | 'not-founder';
        },
        prove: async (body) => (await lock({ do: 'prove', ...body })).served === true,
        join: async (pass) => (await lock({ do: 'join', pass })).taken === true,
        off: async (release, change) => (await lock({ do: 'off', release, change })).released === true,
      };
    },
    async changeCursor(token) {
      const reply = await call(token, { op: 'list' });
      const cursor = `${String(reply.version)} ${++serial}`;
      watching.set(cursor, token);
      for (const old of watching.keys()) if (watching.size > 4) watching.delete(old);
      return cursor;
    },
    async waitForChange(cursor, signal) {
      const token = watching.get(cursor);
      if (token === undefined) throw new SyncError('http', 'this watch cursor came from another home provider or has been dropped');
      signal?.throwIfAborted();
      const since = cursor.slice(0, cursor.lastIndexOf(' '));
      const asked = call(token, { op: 'watch', since, waitMs: WATCH_MS }, WATCH_MS + 10_000);
      const aborted = new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
      const reply = await Promise.race([asked, aborted]);
      return { changed: String(reply.version) !== since, backoffMs: 0 };
    },
  };
}

/** One WebSocket to the relay room, shared by every request; answers are matched to requests by their id. */
class RelaySocket {
  closed = false;
  private readonly ws: WebSocket;
  readonly ticket: string | undefined;
  private readonly open: Promise<void>;
  private readonly pending = new Map<string, { resolve: (b: Uint8Array) => void; reject: (e: unknown) => void }>();

  constructor(make: (url: string, protocols: string[]) => WebSocket, url: string, ticket: string | undefined) {
    this.ticket = ticket;
    this.ws = make(url, ticket === undefined ? [RELAY_PROTOCOL, 'client'] : [RELAY_PROTOCOL, 'client', `${TICKET_PROTOCOL_PREFIX}${ticket}`]);
    this.ws.binaryType = 'arraybuffer';
    this.open = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', () => {
        // A refused join may bring no `close`; the next request must open a new socket, with a renewed ticket if there is one.
        this.closed = true;
        reject(new SyncError('http', 'the Tiamat relay refused the connection'));
      }, { once: true });
    });
    this.open.catch(() => undefined);
    this.ws.addEventListener('message', (event) => {
      const data = (event as MessageEvent).data;
      if (!(data instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(data);
      const id = requestIdOf(bytes);
      const waiting = id === null ? undefined : this.pending.get(id);
      if (!waiting || id === null) return;
      this.pending.delete(id);
      waiting.resolve(bytes);
    });
    this.ws.addEventListener('close', () => {
      this.closed = true;
      for (const w of this.pending.values()) w.reject(new SyncError('http', 'the home computer is not reachable at home or through the relay'));
      this.pending.clear();
    });
  }

  close() {
    this.closed = true;
    this.ws.close();
  }

  async send(bytes: Uint8Array<ArrayBuffer>, requestId: string, timeoutMs: number): Promise<Uint8Array> {
    if (bytes.length > RELAY_MAX_BYTES) throw new SyncError('http', 'this file is too big to send to the home computer from away from home; try again on the home network');
    await this.open;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new SyncError('http', 'the home computer did not answer; it may be off or asleep'));
      }, timeoutMs);
      this.pending.set(requestId, {
        resolve: (b) => {
          clearTimeout(timer);
          resolve(b);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(bytes);
    });
  }
}
