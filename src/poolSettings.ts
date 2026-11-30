/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** A pool's settings, kept sealed on its drives so every device builds the same pool, and balancing on a timer. */
import { type SyncPool, type SyncPoolCopies, type SyncPoolDrive, type SyncPoolOptions, pool } from './pool.js';
import { SETTINGS_FILE, openSettings } from './poolSeal.js';
import type { SyncTimers } from './session.js';
import { SyncError, type SyncProvider } from './types.js';

const MIN_EVERY_MS = 60_000;

/**
 * One drive as a pool's settings name it: everything but the sign-in, which each device keeps for itself.
 * @public
 */
export interface SyncPoolSettingsDrive {
  /** The drive's id in the pool. */
  readonly id: string;
  /** The service, as its provider names itself (`dropbox`, `google-drive`, ...), so a device knows which to sign in to. */
  readonly provider: string;
  /** As {@link SyncPoolDrive.limitBytes}. */
  readonly limitBytes: number;
  /** As {@link SyncPoolDrive.balancing}. */
  readonly balancing?: boolean;
  /** As {@link SyncPoolDrive.removing}. */
  readonly removing?: boolean;
  /** As {@link SyncPoolDrive.maxFileBytes}. */
  readonly maxFileBytes?: number;
}

/**
 * A pool's settings, the same on every device of the account.
 * @public
 */
export interface SyncPoolSettings {
  /** The drives, the home drive first. */
  readonly drives: readonly SyncPoolSettingsDrive[];
  /** As {@link SyncPoolOptions.copies}: one number for every file, or a rule by file size. */
  readonly copies: number | SyncPoolCopies;
  /** How often devices balance the pool on their own, in ms, or absent for never. */
  readonly balanceEveryMs?: number;
  /** Epoch ms of the change; of two copies that differ, the later one is the settings. */
  readonly updatedAt: number;
}

/**
 * Reads a pool's settings from whichever of `drives` this device can reach, the latest of any copies that differ, so a
 * new device signed in to any one drive of the pool learns the rest. Resolves null when none of them holds settings,
 * and rejects with `unreadable` when the settings are not sealed under `accountKey`.
 * @public
 */
export async function readPoolSettings(drives: readonly { readonly provider: SyncProvider; readonly token: () => Promise<string> }[], accountKey: Uint8Array): Promise<SyncPoolSettings | null> {
  let best: SyncPoolSettings | null = null;
  let failure: unknown;
  let answered = false;
  for (const d of drives) {
    const raw = d.provider.account ?? d.provider;
    try {
      const f = await raw.read(await d.token(), SETTINGS_FILE);
      answered = true;
      if (!f) continue;
      const s = await openSettings(accountKey, f.bytes);
      if (!best || s.updatedAt > best.updatedAt) best = s;
    } catch (e) {
      if (e instanceof SyncError && (e.code === 'unreadable' || e.code === 'update-needed')) throw e;
      failure ??= e;
    }
  }
  if (!answered && failure !== undefined) throw failure;
  return best;
}

/** A drive this device has not signed in to: never reachable, so its files and room count as offline. */
function absentDrive(id: string): SyncProvider {
  const refuse = async (): Promise<never> => {
    throw new SyncError('signed-out', `this device is not signed in to ${id}`);
  };
  return { id, oauth: { authorizeUrl: 'https://pool.invalid/authorize', tokenUrl: 'https://pool.invalid/token', clientId: id }, list: refuse, read: refuse, write: refuse, remove: refuse };
}

/**
 * Builds the pool that `settings` describe. `signedIn` gives this device's sign-in for a drive, or undefined where it
 * has none yet: such a drive is in the pool but offline here, so its files wait until the device signs in to it, and
 * nothing new goes to it. `status().drives` lists it with `online` false, so the app can ask the person to sign in.
 * @public
 */
export function poolFromSettings(
  settings: SyncPoolSettings,
  signedIn: (drive: SyncPoolSettingsDrive) => { readonly provider: SyncProvider; readonly token: () => Promise<string> } | undefined,
  options: { readonly folder?: string; readonly now?: () => number } = {},
): SyncPool {
  const drives: SyncPoolDrive[] = settings.drives.map((d) => {
    const here = signedIn(d);
    return {
      id: d.id,
      provider: here?.provider ?? absentDrive(d.provider),
      token: here?.token ?? (async () => ''),
      limitBytes: d.limitBytes,
      ...(d.balancing === undefined ? {} : { balancing: d.balancing }),
      ...(d.removing === undefined ? {} : { removing: d.removing }),
      ...(d.maxFileBytes === undefined ? {} : { maxFileBytes: d.maxFileBytes }),
    };
  });
  return pool({ drives, copies: settings.copies, ...options });
}

/**
 * What {@link autoBalance} takes.
 * @public
 */
export interface SyncAutoBalanceOptions {
  /** Names this device in the pool's lease. */
  readonly device: string;
  /** How often to balance, in ms; at least one minute. */
  readonly everyMs: number;
  /** Timers, for tests; default the global ones. */
  readonly timers?: SyncTimers;
  /** Called with what each balance did. */
  readonly onResult?: (result: Awaited<ReturnType<SyncPool['balance']>>) => void;
  /** Called when a balance fails for any reason but another device balancing at the time. */
  readonly onError?: (error: unknown) => void;
}

/**
 * Balances `pool` every `everyMs` until stopped, as the pool's `balanceEveryMs` setting asks. The first run comes after
 * `everyMs`; `runNow()` starts one at once and resolves when it ends, or joins the run already going. A run never
 * starts while one is going, and a run that finds another device balancing is skipped quietly; that device does the
 * work. `stop()` cancels the timer and aborts a run in progress, which stops before its next file; nothing is reported
 * after it. Throws a `TypeError` when `everyMs` is under one minute.
 * @public
 */
export function autoBalance(target: SyncPool, options: SyncAutoBalanceOptions): { stop(): void; runNow(): Promise<void> } {
  const { device, everyMs, onResult, onError } = options;
  if (!(everyMs >= MIN_EVERY_MS)) throw new TypeError(`autoBalance needs everyMs of at least ${MIN_EVERY_MS}`);
  const timers: SyncTimers = options.timers ?? {
    setTimeout: (run, ms) => setTimeout(run, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    setInterval: (run, ms) => setInterval(run, ms),
    clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  };
  let running: Promise<void> | null = null;
  let stopped = false;
  const controller = new AbortController();
  const runNow = (): Promise<void> => {
    if (stopped) return Promise.resolve();
    running ??= (async () => {
      try {
        onResult?.(await target.balance({ device, signal: controller.signal }));
      } catch (e) {
        if (!(e instanceof SyncError && e.code === 'conflict') && !stopped) onError?.(e);
      } finally {
        running = null;
      }
    })();
    return running;
  };
  const handle = timers.setInterval(() => void runNow(), everyMs);
  return {
    stop() {
      stopped = true;
      timers.clearInterval(handle);
      controller.abort();
    },
    runNow,
  };
}
