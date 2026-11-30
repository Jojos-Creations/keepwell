/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Storage limits and placement for phones that hold an account's files: which devices keep a copy of a file, and how
 * much each one takes. Pure functions, so every device works out the same answer from the same facts.
 */
import type { HomeFiles } from './homeHost.js';
import type { SyncPlacement } from './policy.js';
import { SyncError } from './types.js';

/**
 * One device that may hold a copy, as the placement sees it.
 * @public
 */
export interface PlacementHolder {
  /** The device's id; the same on every device, and the tie-break when two have the same room. */
  readonly id: string;
  /** False when the device cannot be reached now. It keeps what it holds and takes nothing new. */
  readonly online: boolean;
  /** Bytes this device holds now, of every file. */
  readonly usedBytes: number;
  /** The most bytes this device lets keepwell store: its own GB limit. */
  readonly limitBytes: number;
  /** True when this device already holds a copy of the file. */
  readonly holds: boolean;
}

/**
 * Which devices keep a copy of one file, and how many copies the placement asked for that could not be found room for.
 * @public
 */
export interface PlacementChoice {
  /** The devices that should hold a copy: those already holding one first, then the rest by room left. */
  readonly holders: readonly string[];
  /** Copies the placement asks for beyond the devices that can hold one. Zero when the placement is met. */
  readonly short: number;
}

/**
 * Chooses the devices that keep a copy of a file of `bytes` bytes under `placement`.
 *
 * `every-device` wants a copy wherever the device has room, so it is short for each device with none. `spread` wants
 * `copies` copies, capped at the number of devices. A device that already holds a copy keeps its place before any new
 * one is picked, so a file does not move about as devices come and go. A device that holds a copy counts toward the
 * number even when it is offline, since its copy still exists; a device without one must be online and have room for
 * the file under its own limit.
 * @public
 */
export function placeCopies(placement: SyncPlacement, bytes: number, holders: readonly PlacementHolder[]): PlacementChoice {
  const wanted = placement.on === 'every-device' ? holders.length : Math.min(placement.copies, holders.length);
  const kept = holders.filter((h) => h.holds).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const room = (h: PlacementHolder) => h.limitBytes - h.usedBytes;
  const fresh = holders
    .filter((h) => !h.holds && h.online && room(h) >= bytes)
    .sort((a, b) => room(b) - room(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const chosen = [...kept, ...fresh].slice(0, wanted).map((h) => h.id);
  return { holders: chosen, short: Math.max(0, wanted - chosen.length) };
}

/**
 * Wraps a device's files so it refuses to store more than `limitBytes` bytes. A write that makes the total larger
 * than the limit is refused with a `quota` {@link SyncError}; a write that shrinks a file, or keeps it the same size,
 * always goes through, so lowering the limit never locks a device out of its own files.
 *
 * The total is read from the listing once and then kept up to date by this wrapper's own writes and removals, so the
 * wrapper must be the only writer of the files for the total to stay right.
 * @public
 */
export function limitedFiles(files: HomeFiles, limitBytes: number): HomeFiles {
  let sizes: Promise<Map<string, number>> | undefined;
  const current = (): Promise<Map<string, number>> => {
    // A failed listing is not kept, so the next write or remove asks again instead of failing for good.
    sizes ??= files
      .list()
      .then(async (entries) => {
        const map = new Map<string, number>();
        for (const e of entries) map.set(e.name, e.size ?? (await files.read(e.name))?.bytes.byteLength ?? 0);
        return map;
      })
      .catch((error: unknown) => {
        sizes = undefined;
        throw error;
      });
    return sizes;
  };
  // Writes and removals run one at a time, so each check sees the total the one before it left.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };
  return {
    list: () => files.list(),
    read: (name) => files.read(name),
    readRange: (name, start, end) => files.readRange(name, start, end),
    ...(files.stat ? { stat: (name: string) => files.stat?.(name) ?? Promise.resolve(null) } : {}),
    write: (name, bytes, ifRev, modifiedAt) =>
      serial(async () => {
        const map = await current();
        const before = map.get(name) ?? 0;
        const total = [...map.values()].reduce((sum, n) => sum + n, 0);
        if (bytes.byteLength > before && total - before + bytes.byteLength > limitBytes) {
          throw new SyncError('quota', `this device keeps at most ${limitBytes} bytes and ${name} would take it past that`, 507);
        }
        const rev = await files.write(name, bytes, ifRev, modifiedAt);
        map.set(name, bytes.byteLength);
        return rev;
      }),
    remove: (name) =>
      serial(async () => {
        await files.remove(name);
        (await current()).delete(name);
      }),
  };
}
