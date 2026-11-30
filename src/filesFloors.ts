/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * The Files floors: the highest counter this device has seen of each Files list record, file head and file history,
 * and the highest Files key file generation, so the store cannot hand any of them back older. Kept in the app's `kv`,
 * loaded once and saved in order. SPEC.md "Files list" holds the rules a reader keeps.
 */
import { readJsonKv } from './auth.js';
import { SyncError, type SyncKv } from './types.js';

const VERSION = 1;

/** What a floor is kept for: a Files list record, a file's head, or a file's history, each by its id. */
export type FloorKind = 'list' | 'head' | 'history';

export interface KeyFloor {
  /** The highest key file generation seen. */
  readonly generation: number;
  /** The lowest Files key generation the newest key file seen still held: no record under an older one opens. */
  readonly lowest: number;
}

export interface FilesFloors {
  /** The key file floor, or null before this device has read a key file. */
  key(): Promise<KeyFloor | null>;
  /** Raises the key file floor; it never goes down. Saved by {@link FilesFloors.save}. */
  noteKey(generation: number, lowest: number): Promise<void>;
  /** The highest counter seen of `id`, or undefined when none is kept. */
  seen(kind: FloorKind, id: string): Promise<number | undefined>;
  /** Raises a floor; it never goes down. Saved by {@link FilesFloors.save}. */
  note(kind: FloorKind, id: string, counter: number): Promise<void>;
  /** Records whether the list record last accepted for `id` was in the bin, and since when. */
  noteBin(id: string, deletedAt: number | null): Promise<void>;
  /** The ids of every list floor, with when its last accepted record was trashed (null while listed). */
  listed(): Promise<ReadonlyMap<string, number | null>>;
  /** Drops every floor of `id`. Saved by {@link FilesFloors.save}. */
  forget(id: string): Promise<void>;
  /** Stores what changed since the last save, after any save already under way. */
  save(): Promise<void>;
  /** Waits for the last save to settle, failed or not. */
  settled(): Promise<void>;
  /** Drops what was loaded, so the next call reads the device again. */
  unload(): void;
}

type State = { key: KeyFloor | null; list: Map<string, number>; head: Map<string, number>; history: Map<string, number>; bin: Map<string, number> };

const whole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const mapOf = (v: unknown): Map<string, number> => {
  const out = new Map<string, number>();
  if (v && typeof v === 'object' && !Array.isArray(v)) for (const [k, n] of Object.entries(v)) if (whole(n)) out.set(k, n);
  return out;
};

function parse(stored: unknown): State {
  const s = (stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}) as Record<string, unknown>;
  // A value from a later build is read as empty rather than refused: an older build must still open Files.
  if (s.v !== VERSION) return { key: null, list: new Map(), head: new Map(), history: new Map(), bin: new Map() };
  const k = s.key as { generation?: unknown; lowest?: unknown } | null | undefined;
  const key = k && whole(k.generation) && whole(k.lowest) && k.lowest <= k.generation ? { generation: k.generation, lowest: k.lowest } : null;
  return { key, list: mapOf(s.list), head: mapOf(s.head), history: mapOf(s.history), bin: mapOf(s.bin) };
}

const text = (s: State) =>
  JSON.stringify({ v: VERSION, key: s.key, list: Object.fromEntries(s.list), head: Object.fromEntries(s.head), history: Object.fromEntries(s.history), bin: Object.fromEntries(s.bin) });

/** The Files floors kept in `kv` under `entry`. */
export function filesFloorsOf(kv: SyncKv, entry: string): FilesFloors {
  let load: Promise<State> | null = null;
  let saving: Promise<void> = Promise.resolve();
  let dirty = false;
  const state = (): Promise<State> => {
    load ??= readJsonKv<unknown>(kv, entry).then(parse);
    const pending = load;
    // A failed read is tried again on the next call rather than failing every Files call until sign-out.
    pending.catch(() => {
      if (load === pending) load = null;
    });
    return pending;
  };
  const mark = () => {
    dirty = true;
  };
  return {
    key: async () => (await state()).key,
    noteKey: async (generation, lowest) => {
      const s = await state();
      const next = { generation: Math.max(generation, s.key?.generation ?? 0), lowest: Math.max(lowest, s.key?.lowest ?? 0) };
      if (s.key && s.key.generation === next.generation && s.key.lowest === next.lowest) return;
      s.key = next;
      mark();
    },
    seen: async (kind, id) => (await state())[kind].get(id),
    note: async (kind, id, counter) => {
      const m = (await state())[kind];
      if ((m.get(id) ?? -1) >= counter) return;
      m.set(id, counter);
      mark();
    },
    noteBin: async (id, deletedAt) => {
      const bin = (await state()).bin;
      if (deletedAt === null ? !bin.has(id) : bin.get(id) === deletedAt) return;
      if (deletedAt === null) bin.delete(id);
      else bin.set(id, deletedAt);
      mark();
    },
    listed: async () => {
      const s = await state();
      return new Map([...s.list.keys()].map((id) => [id, s.bin.get(id) ?? null]));
    },
    forget: async (id) => {
      const s = await state();
      for (const m of [s.list, s.head, s.history, s.bin]) if (m.delete(id)) mark();
    },
    save: async () => {
      const s = await state();
      if (!dirty) return saving.catch(() => undefined);
      dirty = false;
      saving = saving
        .catch(() => undefined)
        .then(() => kv.set(entry, text(s)))
        .catch((e: unknown) => {
          dirty = true;
          throw e;
        });
      return saving;
    },
    settled: () => saving.catch(() => undefined),
    unload: () => {
      load = null;
      dirty = false;
    },
  };
}

/** The error for a record older than its floor. */
export const rolledBack = (what: string): SyncError => new SyncError('rolled-back', `the store handed back an older copy of ${what} than this device has already seen`);
