/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Two partner home computers keeping the same files: one pass compares both listings with the last pass and copies what changed. */
import { bare, same } from './bytes.js';
import type { Transport } from './home.js';
import { readWhole, writeWhole } from './homeParts.js';
import type { HomeFiles, HomeMirror, HomeMirrorOptions } from './homeHost.js';
import { ticketExpiry } from './homeTicket.js';
import { SyncError, type SyncRemoteEntry } from './types.js';

// The partner's watch holds a request open at most this long, as a device's does.
const WATCH_MS = 25_000;
// Even with no change signal, a pass runs this often, so a missed wake costs at most this delay.
const IDLE_MS = 60_000;
// A local change waits this long before its pass, so a burst of writes from a device goes over in one.
const SETTLE_MS = 1_500;
// As a device's: renewed a week before the partner's ticket runs out.
const RENEW_AHEAD_MS = 7 * 24 * 60 * 60_000;

/** Per file name, the revision each side had when the two last matched. */
export type Base = Record<string, { l: string; r: string }>;

export interface MirrorContext {
  readonly files: HomeFiles;
  readonly transport: Transport;
  readonly link: { token: string; base?: Base };
  readonly saveLink: () => Promise<void>;
  /** Takes the partner's answer to `partner`: its state, and its key when it changed. True when this computer's key changed with it. */
  readonly exchange: (reply: Record<string, unknown>) => Promise<boolean>;
  readonly mine: () => unknown;
  /** This computer's lock as partners compare it, sent with each pass. */
  readonly mineLock: () => Promise<unknown>;
  /** This computer's public key, so the partner can tell when it is behind a change. */
  readonly key: () => string;
  readonly writeLocal: (name: string, bytes: Uint8Array, ifRev: string | null, modifiedAt: number) => Promise<string>;
  readonly removeLocal: (name: string) => Promise<void>;
  readonly onLocalChange: (wake: () => void) => () => void;
  readonly renew: (token: string, reply: Record<string, unknown>) => string;
  readonly now: () => number;
  readonly options: HomeMirrorOptions;
}

/** What one pass of copying needs: this side's files, a way to ask the other side, and the record of the last match. */
export interface CopyContext {
  readonly files: HomeFiles;
  readonly call: (op: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly base: Base;
  /** Given the record as the pass leaves it, also when the pass fails partway. */
  readonly keep: (base: Base) => Promise<void>;
  readonly writeLocal: (name: string, bytes: Uint8Array, ifRev: string | null, modifiedAt: number) => Promise<string>;
  readonly removeLocal: (name: string) => Promise<void>;
  readonly stopped: () => boolean;
  /**
   * The relay room of the holder copied with. Every request names it, and a holder that is not it refuses; a listing
   * that names another room ends the pass.
   */
  readonly room?: string;
}

// A revision made from the content and time alone: two sides showing the same one hold the same file.
const CONTENT_REV = /^c[0-9a-f]{32}$/;

/**
 * Compares both listings with the last match and copies what changed, either way. Resolves the other side's version
 * as of its listing, for a watch to wait on.
 */
export async function copyBothWays(ctx: CopyContext): Promise<string> {
  const { files } = ctx;
  const call = ctx.room === undefined ? ctx.call : (op: Record<string, unknown>) => ctx.call({ ...op, to: ctx.room });
  const readRemote = (name: string) => readWhole(call, name);
  const listed = await call({ op: 'list' });
  if (ctx.room !== undefined && listed.room !== ctx.room) throw new SyncError('http', 'another computer answered at this address');
  const remote = new Map((listed.files as SyncRemoteEntry[]).map((f) => [f.name, f]));
  const local = new Map((await files.list()).map((f) => [f.name, f]));
  // A file may have any name, `constructor` among them.
  const base = bare(ctx.base);
  const toLocal = async (name: string, ifRev: string | null) => {
    const f = await readRemote(name);
    if (!f) return;
    base[name] = { l: await ctx.writeLocal(name, f.bytes, ifRev, f.modifiedAt), r: f.rev };
  };
  const toRemote = async (name: string, ifRev: string | null) => {
    const f = await files.read(name);
    if (!f) return;
    base[name] = { l: f.rev, r: await writeWhole(call, name, f.bytes, ifRev, f.modifiedAt) };
  };
  try {
    for (const name of new Set([...local.keys(), ...remote.keys(), ...Object.keys(base)])) {
      if (ctx.stopped()) break;
      const l = local.get(name);
      const r = remote.get(name);
      const was = base[name];
      try {
        if (l && r) {
          if (was?.l === l.rev && was.r === r.rev) continue;
          // Both took the same file from a third: nothing to read, only to record.
          if (l.rev === r.rev && CONTENT_REV.test(l.rev)) base[name] = { l: l.rev, r: r.rev };
          else if (was?.l === l.rev) await toLocal(name, l.rev);
          else if (was?.r === r.rev) await toRemote(name, r.rev);
          else {
            // Both changed since they last matched, or neither has a record: the same bytes need nothing, else the later edit wins.
            const [mineNow, theirs] = await Promise.all([files.read(name), readRemote(name)]);
            if (!mineNow || !theirs) continue;
            if (same(mineNow.bytes, theirs.bytes)) base[name] = { l: mineNow.rev, r: theirs.rev };
            else if (mineNow.modifiedAt > theirs.modifiedAt) await toRemote(name, theirs.rev);
            else base[name] = { l: await ctx.writeLocal(name, theirs.bytes, mineNow.rev, theirs.modifiedAt), r: theirs.rev };
          }
        } else if (l) {
          // Unchanged here and gone there: removed there. Otherwise new here, or edited after the removal, which beats it.
          if (was?.l === l.rev) {
            await ctx.removeLocal(name);
            delete base[name];
          } else await toRemote(name, null);
        } else if (r) {
          if (was?.r === r.rev) {
            await call({ op: 'remove', name });
            delete base[name];
          } else await toLocal(name, null);
        } else delete base[name];
      } catch (e) {
        // A file that changed again mid-pass, or is bigger than the other side takes, is tried again on the next pass.
        if (e instanceof SyncError && e.code === 'signed-out') throw e;
      }
    }
  } finally {
    await ctx.keep(base);
  }
  return String(listed.version);
}

export function runMirror(ctx: MirrorContext): HomeMirror {
  const { files, transport, link, now, options } = ctx;
  const watchMs = Math.min(WATCH_MS, options.watchMs ?? WATCH_MS);
  const call = (op: Record<string, unknown>, timeoutMs?: number) => transport.call(link.token, op, timeoutMs);
  let remoteVersion = '';
  let stopped = false;

  async function renew() {
    const reply = await call({ op: 'ticket' });
    link.token = ctx.renew(transport.current(link.token), reply);
  }

  async function renewIfDue() {
    const ticket = (JSON.parse(link.token) as { ticket?: string }).ticket;
    const exp = ticket === undefined ? null : ticketExpiry(ticket);
    if (exp !== null && exp - RENEW_AHEAD_MS > now()) return;
    await renew();
  }

  async function pass() {
    await renewIfDue();
    const shared = await call({ op: 'partner', state: ctx.mine(), key: ctx.key(), lock: await ctx.mineLock() });
    // After a change of key the partner drops the gate it gave up once this computer holds a ticket under the new one.
    if (await ctx.exchange(shared)) await renew();
    // What the transport learned on the way, such as the partner's new key, is kept with the link.
    link.token = transport.current(link.token);
    remoteVersion = await copyBothWays({
      files,
      call,
      base: link.base ?? {},
      keep: async (base) => {
        link.base = base;
        await ctx.saveLink();
      },
      writeLocal: ctx.writeLocal,
      removeLocal: ctx.removeLocal,
      stopped: () => stopped,
    });
  }

  let running: Promise<void> = Promise.resolve();
  const sync = () => {
    const next = running.then(pass);
    running = next.catch(() => undefined);
    return next;
  };

  let wake: (() => void) | null = null;
  let localChange = false;
  const unsubscribe = ctx.onLocalChange(() => {
    localChange = true;
    wake?.();
  });

  async function loop() {
    while (!stopped) {
      let reached = false;
      try {
        await sync();
        reached = true;
        options.onState?.('synced');
      } catch (e) {
        if (stopped) return;
        if (e instanceof SyncError && e.code === 'signed-out') {
          options.onState?.('removed');
          stop();
          return;
        }
        options.onState?.('unreachable');
      }
      if (stopped) return;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, IDLE_MS);
        function done() {
          clearTimeout(timer);
          wake = null;
          resolve();
        }
        wake = done;
        if (localChange) done();
        // A change on the partner ends its watch early; a failed watch leaves the idle timer.
        else if (reached) {
          const watch = () => {
            if (wake !== done) return;
            call({ op: 'watch', since: remoteVersion, waitMs: watchMs }, watchMs + 10_000).then(
              (reply) => (String(reply.version) !== remoteVersion ? done() : watch()),
              () => undefined,
            );
          };
          watch();
        }
      });
      if (localChange && !stopped) {
        localChange = false;
        await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
      }
    }
  }

  function stop() {
    stopped = true;
    unsubscribe();
    wake?.();
    transport.close(link.token);
  }

  void loop();
  return { sync, stop };
}
