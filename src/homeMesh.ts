/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Several holders of one account's files on one network, each pair kept the same: who is here, who copies, and when. */
import { b64url, randomBytes } from './bytes.js';
import type { Transport } from './home.js';
import type { HomeFiles, HomeMesh, HomeMeshOptions, HomeMeshPeer } from './homeHost.js';
import { type Base, copyBothWays } from './homeMirror.js';
import { SyncError } from './types.js';

// As the mirror's: a peer's watch is held at most this long, a round runs at least this often, and a local change
// waits this long so a burst of writes goes over in one.
const WATCH_MS = 25_000;
const IDLE_MS = 60_000;
const SETTLE_MS = 1_500;
// A relay room as a holder makes it; anything else is not used as part of a storage key.
const ROOM = /^[A-Za-z0-9_-]{1,64}$/;

/** What a peer says of itself in the state it shares. */
export interface MeshPeerEntry {
  /** The room of the holder it joined, empty when it joined none; absent when it does not mesh. */
  readonly joined?: string;
  /** True when this holder lists the peer's own device as a partner. */
  readonly partner: boolean;
}

export interface MeshContext {
  readonly files: HomeFiles;
  /** This holder's relay room, its name in the group. */
  readonly room: string;
  /** The room of the holder this one joined, empty when it joined none. */
  readonly joined: string;
  /** A transport that reaches only `url`, as this holder's device. */
  readonly transportTo: (url: string) => { transport: Transport; token: string };
  readonly mine: () => unknown;
  /** The group's key as this holder holds it, so a holder ahead of a change of key hands over the new one. */
  readonly key: () => string;
  /**
   * Checks the answer to `partner` proves its device for `nonce`, then takes its shared state, and resolves what the
   * holder in `room` says of itself; `partner` is false when the proof fails.
   */
  readonly exchange: (room: string, reply: Record<string, unknown>, nonce: string) => Promise<MeshPeerEntry>;
  readonly ownAddresses: () => readonly string[];
  /** Per room, the addresses the group last heard for it. */
  readonly known: () => ReadonlyMap<string, readonly string[]>;
  readonly found: () => readonly string[];
  readonly onFound: (wake: () => void) => () => void;
  readonly loadBase: (room: string) => Promise<Base>;
  readonly saveBase: (room: string, base: Base) => Promise<void>;
  readonly writeLocal: (name: string, bytes: Uint8Array, ifRev: string | null, modifiedAt: number) => Promise<string>;
  readonly removeLocal: (name: string) => Promise<void>;
  readonly onLocalChange: (wake: () => void) => () => void;
  readonly options: HomeMeshOptions;
}

/**
 * Of two holders exactly one copies, so one record of their last match exists and no two passes cross: the one that
 * joined the other, else the one whose room sorts first. Both sides work it out from the same two facts.
 */
export function drives(mine: { room: string; joined: string }, theirs: { room: string; joined: string }): boolean {
  const iJoined = mine.joined === theirs.room;
  const theyJoined = theirs.joined === mine.room;
  return iJoined !== theyJoined ? iJoined : mine.room < theirs.room;
}

export function runMesh(ctx: MeshContext): HomeMesh {
  const { options } = ctx;
  const watchMs = Math.min(WATCH_MS, options.watchMs ?? WATCH_MS);
  const links = new Map<string, { transport: Transport; token: string }>();
  const to = (url: string) => {
    const known = links.get(url);
    if (known) return known;
    const link = ctx.transportTo(url);
    links.set(url, link);
    return link;
  };
  const call = (url: string, op: Record<string, unknown>, timeoutMs?: number) => to(url).transport.call(to(url).token, op, timeoutMs);
  // Where each peer this holder copies with answered last, and its version then, for the watch between rounds.
  let driven = new Map<string, { url: string; version: string }>();
  let stopped = false;

  async function round(): Promise<HomeMeshPeer[]> {
    const own = new Set(ctx.ownAddresses());
    // Addresses that answer as this holder, as a finder that hears its own announcement lists them. Found afresh each
    // round, since an address can pass to another phone.
    const self = new Set<string>();
    const known = ctx.known();
    const urls = [...new Set([...ctx.found(), ...[...known.values()].flat()])].filter((u) => !own.has(u) && !self.has(u));
    const peers = new Map<string, HomeMeshPeer['state']>();
    const next = new Map<string, { url: string; version: string }>();
    for (const url of urls) {
      if (stopped) break;
      let room = '';
      try {
        const nonce = b64url(randomBytes(16));
        const reply = await call(url, { op: 'partner', state: ctx.mine(), key: ctx.key(), nonce });
        // A holder that names no room is older than the mesh; its own mirror, if it runs one, is all that copies with it.
        if (typeof reply.room !== 'string' || !ROOM.test(reply.room)) continue;
        room = reply.room;
        if (room === ctx.room) {
          self.add(url);
          continue;
        }
        // One holder at two addresses is met once a round.
        if (peers.has(room) && peers.get(room) !== 'unreachable') continue;
        const entry = await ctx.exchange(room, reply, nonce);
        if (entry.joined === undefined || !entry.partner) {
          peers.set(room, 'refused');
          continue;
        }
        if (!drives({ room: ctx.room, joined: ctx.joined }, { room, joined: entry.joined })) {
          peers.set(room, 'waiting');
          continue;
        }
        const version = await copyBothWays({
          files: ctx.files,
          call: (op) => call(url, op),
          base: await ctx.loadBase(room),
          keep: (base) => ctx.saveBase(room, base),
          writeLocal: ctx.writeLocal,
          removeLocal: ctx.removeLocal,
          stopped: () => stopped,
          room,
        });
        next.set(room, { url, version });
        peers.set(room, 'synced');
      } catch (e) {
        // Refused: the holder there does not list this one, or not yet. An address that answers nothing names no one.
        const refused = e instanceof SyncError && e.code === 'signed-out';
        if (room !== '') peers.set(room, refused ? 'refused' : 'unreachable');
        else if (refused) for (const [r, at] of known) if (at.includes(url) && !peers.has(r)) peers.set(r, 'refused');
      }
    }
    for (const r of known.keys()) if (!peers.has(r)) peers.set(r, 'unreachable');
    driven = next;
    const out = [...peers].map(([room, state]): HomeMeshPeer => ({ room, state })).sort((a, b) => (a.room < b.room ? -1 : 1));
    options.onPeers?.(out);
    return out;
  }

  let running: Promise<unknown> = Promise.resolve();
  const sync = () => {
    const done = running.then(round);
    running = done.catch(() => undefined);
    return done;
  };

  let wake: (() => void) | null = null;
  let localChange = false;
  let foundChange = false;
  const offLocal = ctx.onLocalChange(() => {
    localChange = true;
    wake?.();
  });
  const offFound = ctx.onFound(() => {
    foundChange = true;
    wake?.();
  });

  async function loop() {
    while (!stopped) {
      foundChange = false;
      await sync().catch(() => undefined);
      if (stopped) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, options.idleMs ?? IDLE_MS);
        function done() {
          clearTimeout(timer);
          wake = null;
          resolve();
        }
        wake = done;
        if (localChange || foundChange) return done();
        // A change on a peer this holder copies with ends its watch early; a failed watch leaves the idle timer.
        for (const { url, version } of driven.values()) {
          const watch = () => {
            if (wake !== done) return;
            call(url, { op: 'watch', since: version, waitMs: watchMs }, watchMs + 10_000).then(
              (reply) => (String(reply.version) !== version ? done() : watch()),
              () => undefined,
            );
          };
          watch();
        }
      });
      // A burst of local writes, or a finder that reports many changes at once, gives one round.
      if ((localChange || foundChange) && !stopped) {
        localChange = false;
        await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      }
    }
  }

  void loop();
  return {
    sync,
    stop() {
      stopped = true;
      offLocal();
      offFound();
      wake?.();
      for (const { transport, token } of links.values()) transport.close(token);
    },
  };
}
