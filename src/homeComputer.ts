/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/// <reference types="node" />
/**
 * A whole home computer in one call, for a process with no window: the files in a folder, the key and paired devices
 * in a file beside them, the listener for the home network, and the relay once the computer is signed in to Tiamat.
 */
import { chmod, mkdir, readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { join } from 'node:path';
import writeFileAtomic from 'write-file-atomic';
import { createSync, type Sync } from './engine.js';
import { homeDirectAcceptor, type HomeDirectRtc } from './homeDirect.js';
import { createHomeHost, type HomeHost, type HomeMirror } from './homeHost.js';
import type { HomeAdvertisement, LanTransport } from './homeLan.js';
import type { HomeListenerLimits } from './homeLanServer.js';
import { connectHomeRelay, type HomeRelayConnection } from './homeRelay.js';
import { folderFiles, serveHomeOnLan } from './node.js';
import { tiamat } from './tiamat.js';
import { SyncError, type SyncKv } from './types.js';

const STATE_FILE = 'state.json';
const FILES_DIR = 'files';
// The redirect a sign-in started without one names; refreshing a sign-in never uses it.
const LOOPBACK_REDIRECT = 'http://127.0.0.1/oauth/callback';

/**
 * A {@link SyncKv} in one JSON file, readable by its owner only, since a home computer's key is in it. Each `set`
 * replaces the file whole, so a crash leaves the old file or the new one. One process at a time may use a file.
 * @public
 */
export async function fileKv(path: string): Promise<SyncKv> {
  let map: Record<string, string> = {};
  try {
    map = JSON.parse(await readFile(path, 'utf8')) as Record<string, string>;
  } catch (e) {
    // A file that is there but does not read must not be replaced by an empty one: it holds the computer's key.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new SyncError('http', `${path} could not be read: ${e instanceof Error ? e.message : String(e)}`);
  }
  let queue: Promise<void> = Promise.resolve();
  const write = () => {
    const text = JSON.stringify(map);
    queue = queue
      .catch(() => undefined)
      .then(() => writeFileAtomic(path, text, { mode: 0o600 }));
    return queue;
  };
  return {
    get: async (key) => map[key],
    async set(key, value) {
      map[key] = value;
      await write();
    },
  };
}

/**
 * Options for {@link startHomeComputer}.
 * @public
 */
export interface HomeComputerOptions {
  /** The folder this computer keeps everything in: the files under `files`, its key and paired devices in `state.json`. Made when missing. */
  readonly dir: string;
  /** The port for the home network. Default 47100. */
  readonly port?: number;
  /** The address to listen on. Default every interface. */
  readonly hostname?: string;
  /**
   * Announces the computer on the home network, as {@link serveHomeOnLan} does. Default true, which needs the optional
   * package `bonjour-service` and carries on without announcing when it is not installed.
   */
  readonly advertise?: boolean | LanTransport;
  /** As {@link HomeLanOptions.limits}. */
  readonly limits?: HomeListenerLimits;
  /**
   * The Tiamat relay, for devices away from home: the account server's origin and this app's client id there. The
   * relay is joined once the computer is signed in ({@link HomeComputer.signInUrl}). False never uses it.
   */
  readonly relay?: false | { readonly clientId?: string; readonly origin?: string };
  /**
   * WebRTC for direct connections from devices away from home, such as the package `werift`. Default: `werift` when
   * it is installed, else none.
   */
  readonly direct?: HomeDirectRtc | false;
  /** As {@link HomeHostOptions.maxFileBytes}. */
  readonly maxFileBytes?: number;
  /** Called with a line for each thing worth telling a person: a relay state, a partner state. */
  readonly log?: (line: string) => void;
  /** Replaces the global `fetch`, for tests. */
  readonly fetch?: typeof fetch;
  /** Opens a WebSocket in place of the global `WebSocket`, for tests. */
  readonly webSocket?: (url: string, protocols: string[]) => WebSocket;
}

/**
 * A running home computer, from {@link startHomeComputer}.
 * @public
 */
export interface HomeComputer {
  /** The store itself, for anything not offered here: devices, removal, addresses. */
  readonly host: HomeHost;
  /** This computer's addresses on the home network, as invites carry them. */
  readonly urls: readonly string[];
  /** The port the listener took. */
  readonly port: number;
  /** A one-time invite carrying this computer's addresses; see {@link HomeHost.invite}. */
  invite(options?: { readonly private?: boolean; readonly partner?: boolean }): Promise<string>;
  /** `signed-out`, or the relay connection's latest state; `off` when the relay is not used. */
  relayState(): 'off' | 'signed-out' | 'connecting' | 'connected' | 'waiting';
  /**
   * The Tiamat sign-in page for this computer, to open in any browser. `redirectUri` is where the browser is sent
   * afterwards, a loopback address the caller listens on; give the address it lands on to `finishSignIn`.
   */
  signInUrl(redirectUri?: string): Promise<string>;
  /** Completes the sign-in and joins the relay. */
  finishSignIn(callbackUrl: string): Promise<void>;
  /** Leaves the relay and forgets the Tiamat sign-in. Paired devices stay paired. */
  signOut(): Promise<void>;
  /** Makes this computer a partner of the one that made `invite` and starts mirroring; see {@link HomeHost.joinPartner}. */
  joinPartner(invite: string): Promise<void>;
  /** `none` for a computer that joined no other, else the mirror's latest state. */
  partnerState(): 'none' | 'starting' | 'synced' | 'unreachable' | 'removed';
  /** Stops listening, mirroring and the relay connection. */
  close(): Promise<void>;
}

async function optionalRtc(): Promise<HomeDirectRtc | undefined> {
  // By variable, so a bundler does not demand a package that is only used when installed.
  const name = 'werift';
  try {
    const { RTCPeerConnection } = (await import(name)) as { RTCPeerConnection: HomeDirectRtc['RTCPeerConnection'] };
    return { RTCPeerConnection };
  } catch {
    return undefined;
  }
}

/**
 * Starts a home computer that needs no window: it keeps its files and its key under `dir`, listens on the home
 * network, mirrors with its partner when it has one, and joins the Tiamat relay when it is signed in. Run it from a
 * service or a login item; the `keepwell-home` command is this call with a command line around it.
 * @public
 */
export async function startHomeComputer(options: HomeComputerOptions): Promise<HomeComputer> {
  const { dir, port = 47100, hostname, advertise = true, relay = {}, log = () => undefined, limits } = options;
  await mkdir(join(dir, FILES_DIR), { recursive: true });
  // The folder holds the computer's key and every file of the account.
  await chmod(dir, 0o700).catch(() => log(`Could not make ${dir} readable by you alone; check who else can open it.`));
  const kv = await fileKv(join(dir, STATE_FILE));
  const origin = relay === false ? undefined : relay.origin;
  const host = createHomeHost({ files: folderFiles(join(dir, FILES_DIR)), kv, ...(origin ? { relayOrigin: origin } : {}), ...(options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }) });

  let served: { server: Server; urls: string[]; advertisement?: HomeAdvertisement };
  try {
    served = await serveHomeOnLan(host, { port, ...(hostname === undefined ? {} : { hostname }), advertise, ...(limits ? { limits } : {}) });
  } catch (e) {
    // Announcing is an extra; a computer without the mDNS package is still found at the addresses it paired with.
    if (advertise !== true || !(e instanceof SyncError)) throw e;
    log('Not announcing on the home network: the optional package bonjour-service is not installed.');
    served = await serveHomeOnLan(host, { port, ...(hostname === undefined ? {} : { hostname }), ...(limits ? { limits } : {}) });
  }
  const { server } = served;
  const address = server.address();
  const listening = typeof address === 'object' && address ? address.port : port;
  // Listening on one address, only that one answers; every other interface's address would be a wrong lead in an invite.
  const single = hostname !== undefined && hostname !== '0.0.0.0' && hostname !== '::';
  const urls = single ? [`http://${hostname.includes(':') ? `[${hostname}]` : hostname}:${listening}`] : served.urls;
  if (urls.length > 0) host.setAddresses(urls);

  const rtc = options.direct === false ? undefined : (options.direct ?? (await optionalRtc()));
  if (rtc) host.acceptDirect(homeDirectAcceptor({ ...rtc, handle: (bytes) => host.handle(bytes) }));

  const transport = { ...(options.fetch ? { fetch: options.fetch } : {}), ...(options.webSocket ? { webSocket: options.webSocket } : {}) };
  const account = (redirectUri: string): Sync | null =>
    // Unsealed: the sign-in is only for a token to join the relay with; this computer reads nothing from Tiamat Drive,
    // so it needs no account key.
    relay === false ? null : createSync({ provider: { ...tiamat({ clientId: relay.clientId ?? 'keepwell-home', ...(origin ? { origin } : {}), ...transport }), sealed: false }, kv, redirectUri, prefix: 'keepwell-home:tiamat:', ...(options.fetch ? { fetch: options.fetch } : {}) });
  const signedIn = account(LOOPBACK_REDIRECT);
  let pending: Sync | null = null;
  let connection: HomeRelayConnection | null = null;
  let relayState: ReturnType<HomeComputer['relayState']> = relay === false ? 'off' : 'signed-out';
  const joinRelay = () => {
    if (!signedIn || connection) return;
    connection = connectHomeRelay(host, {
      token: () => signedIn.accessToken(),
      ...(origin ? { origin } : {}),
      ...(options.webSocket ? { webSocket: options.webSocket } : {}),
      onState(state) {
        if (state !== relayState) log(state === 'connected' ? 'Reachable away from home through the Tiamat relay.' : state === 'waiting' ? 'The Tiamat relay is not reachable; trying again.' : 'Joining the Tiamat relay.');
        relayState = state;
      },
    });
  };
  const leaveRelay = () => {
    connection?.close();
    connection = null;
    if (relay !== false) relayState = 'signed-out';
  };
  if (signedIn && (await signedIn.status()) === 'ready') joinRelay();

  let mirror: HomeMirror | null = null;
  let partnerState: ReturnType<HomeComputer['partnerState']> = 'none';
  const startMirror = async () => {
    mirror?.stop();
    partnerState = 'starting';
    mirror = await host.mirror({
      ...transport,
      ...(rtc ? { direct: rtc } : { direct: false }),
      onState(state) {
        if (state !== partnerState) log(state === 'synced' ? 'In step with the partner home computer.' : state === 'unreachable' ? 'The partner home computer is not reachable; trying again.' : 'The partner home computer removed this one; mirroring stopped.');
        partnerState = state;
      },
    });
  };
  try {
    await startMirror();
  } catch (e) {
    if (!(e instanceof SyncError && e.code === 'not-paired')) throw e;
    partnerState = 'none';
  }

  return {
    host,
    urls,
    port: listening,
    invite: (inviteOptions = {}) => host.invite({ urls, ...inviteOptions }),
    relayState: () => relayState,
    async signInUrl(redirectUri = LOOPBACK_REDIRECT) {
      pending = account(redirectUri);
      if (!pending) throw new SyncError('sign-in-failed', 'this home computer was started without the Tiamat relay');
      return pending.signInUrl();
    },
    async finishSignIn(callbackUrl) {
      if (!pending) throw new SyncError('sign-in-failed', 'no sign-in was started; ask for the sign-in page first');
      await pending.finishSignIn(callbackUrl);
      pending = null;
      leaveRelay();
      joinRelay();
    },
    async signOut() {
      leaveRelay();
      await signedIn?.signOut();
    },
    async joinPartner(invite) {
      await host.joinPartner(invite, { ...transport, ...(rtc ? { direct: rtc } : { direct: false }) });
      await startMirror();
    },
    partnerState: () => partnerState,
    async close() {
      mirror?.stop();
      connection?.close();
      host.acceptDirect(null);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
