/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Moving an account from one storage to another, every app's files and keepwell's own, without a round trip through the app. */
import { b64url, bare, fromUtf8, same, sha256, utf8 } from './bytes.js';
import { DEVICE_STATE, type Sync, type SyncInternals, MOVED_NOTE, internalsOf, isWithdrawnNote, movedAtOf, movedError, noteWithdrawn, withdrawnFloor } from './engine.js';
import { RESERVED_FOLDERS } from './folder.js';
import { SyncError, type SyncRemoteEntry, type SyncRemoteFile } from './types.js';

/**
 * Options for {@link moveAccount}.
 * @public
 */
export interface SyncMoveOptions {
  /** The name the note left in the old storage gives the new one, shown to the user's other devices. Default: the new provider's id. */
  readonly movedTo?: string;
  /** Called after each file, with how many are done of how many there are. */
  readonly onProgress?: (progress: SyncMoveProgress) => void;
  /**
   * Signs `from` out when the copy is done, as `signOut` does, but leaves the keys in the key store: `to` holds the same
   * account and uses them. Default: false, and `from` stays signed in. An app that signs out of `from` with `signOut()`
   * after a move deletes the account key `to` needs.
   */
  readonly leave?: boolean;
}

/**
 * How far a move has got.
 * @public
 */
export interface SyncMoveProgress {
  /** Files copied, or found already there. */
  readonly done: number;
  /** Files to copy. */
  readonly total: number;
}

/**
 * What a finished move did.
 * @public
 */
export interface SyncMoveResult {
  /** Files the new storage now holds from the old one, those already there with the same content included. */
  readonly copied: number;
  /** Files the new storage already held with a later edit than the old one's, which it kept. */
  readonly kept: number;
}

const ACCOUNT = 'keys/account.json';
const PARALLEL = 4;
// A chunk's name is its content's hash, so a chunk already there is the same chunk.
export const CHUNK = /^([^/]+\/)?streams\/[^/]+\/[^/]+\/(incremental|snapshot)\/[0-9a-f]{64}$/;
export const LOG = /^([^/]+\/)?tombstones\/[^/]+\.jsonl$/;
// Device state that belongs to the account, not the storage: the device's id and key pairs, what it has pinned, the
// keys it knows retired, and its unlocks. Sign-in tokens, revisions and counters are the storage's and start fresh.
// The signing key's public half travels because the member records name it and its private half in the key store is
// found by the device id; a device that made a new one on the new storage would hold no role.
const CARRIED = ['device', 'devicePub', 'deviceSig', 'deviceIds', 'pins', 'retired', 'held', 'biometric', 'rotation'] as const;

export const isNote = (name: string) => name === MOVED_NOTE || (name.endsWith(`/${MOVED_NOTE}`) && name.split('/').length === 3);
// Pairing files last ten minutes and name the storage they were made in.
const moves = (name: string) => !name.startsWith('pairing/') && !isNote(name);
const seconds = (ms: number) => Math.floor(ms / 1000);
const hashOf = async (bytes: Uint8Array) => b64url(await sha256(new Uint8Array(bytes)));
// The account file goes first: a store that seals files reads the account key from it before it can take any other.
const rank = (name: string) => (name === ACCOUNT ? 0 : name.startsWith('keys/') ? 1 : name.startsWith('devices/') ? 2 : 3);

export function keyIdOf(file: SyncRemoteFile): unknown {
  try {
    return (JSON.parse(fromUtf8(file.bytes)) as { keyId?: unknown }).keyId;
  } catch {
    return undefined;
  }
}

/** Every line of both delete logs once: a reader takes the newest delete per name, so a union loses none. */
export function unionOfLogs(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const lines = new Set([...fromUtf8(a).split('\n'), ...fromUtf8(b).split('\n')].filter((l) => l !== ''));
  return utf8([...lines].join('\n'));
}

/**
 * Copies this device's account state from one sync to another on the same device: its id, device and signing keys, pins,
 * retired keys and unlocks, which belong to the account rather than the storage.
 */
export async function carryDeviceState(from: Sync, to: Sync): Promise<void> {
  await (await stageDeviceState(from, to)).commit();
}

/**
 * Writes `from`'s device state over `to`'s storage key, keeping what it replaced until `commit`: the entries, so
 * `undo` puts them back, and the keys they named, which `commit` deletes. One account per storage key, so whatever
 * `to` held there, such as another account's kept keys, goes; the keys `from` names may be the same ones and stay.
 */
async function stageDeviceState(from: Sync, to: Sync): Promise<{ commit: () => Promise<void>; undo: () => Promise<void> }> {
  const src = internalsOf(from);
  const dst = internalsOf(to);
  const saved = new Map<string, string>();
  for (const name of DEVICE_STATE) saved.set(dst.keys[name], (await dst.kv.get(dst.keys[name])) ?? '');
  const undo = async () => {
    for (const [key, value] of saved) await dst.kv.set(key, value);
  };
  // From the `kv` first: asking for key ids would give a fresh target a device id, and so a state to forget.
  const holds = (await dst.ownerKey()) !== null || !!saved.get(dst.keys.device) || !!saved.get(dst.keys.deviceIds);
  const spare = await src.keyIds();
  const replaced = holds ? [...(await dst.keyIds())].filter((id) => !spare.has(id)) : [];
  try {
    if (holds) await dst.forgetDeviceState();
    for (const k of CARRIED) {
      const value = await src.kv.get(src.keys[k]);
      if (value) await dst.kv.set(dst.keys[k], value);
    }
  } catch (e) {
    await undo().catch(() => undefined);
    throw e;
  }
  return { commit: async () => (holds ? dst.dropKeys(replaced) : undefined), undo };
}

/** Whether `to` holds the account whose key `from` holds, so signing out of `from` must not delete keys `to` uses. False when either cannot be read. */
export async function sharesAccountKey(from: Sync, to: Sync): Promise<boolean> {
  try {
    const src = internalsOf(from);
    const dst = internalsOf(to);
    const held = await src.kv.get(src.keys.held);
    if (!held) return false;
    const account = await dst.withToken((t) => dst.root.read(t, ACCOUNT));
    return account !== null && keyIdOf(account) === held;
  } catch {
    return false;
  }
}

/** A name relative to a sync's own app folder, or null when it lies outside it. */
function inFolder(side: SyncInternals, name: string): string | null {
  const folder = side.provider.folder;
  if (folder === undefined) return name;
  return name.startsWith(`${folder}/`) ? name.slice(folder.length + 1) : null;
}

/**
 * Moves the account `from` holds to the storage `to` is signed in to: every app's documents, delete logs and streams,
 * and the account key, devices and recovery files, so devices that hold the key need no pairing on the new storage
 * and this device keeps its place in the account. Both must be signed in, from one app on this device. A store that
 * seals files, such as Tiamat Drive, takes only an account with a key: set one up first, or this rejects with
 * `not-paired`.
 *
 * The new storage may already hold this account, as when the user moves back: a file there with a later edit stays,
 * delete logs are joined, and everything else is replaced. One holding another account, or an account key where
 * `from` has none, is refused with `already-set-up` before anything is written. On this device, what `to`'s storage
 * held before, such as keys another account kept there at sign-out, is forgotten once the move is done, as a default
 * sign-out would; a move that is refused or fails, also at the note it leaves last, leaves it as it was. Until the copy is done the old
 * storage is untouched, so a move that fails part way is safe to run again. At the end it leaves a note in the old
 * storage, and other devices still signed in there are refused with a `moved` {@link SyncError} on their next pull.
 * The old copy stays where it was. `from` and `to` stay signed in unless `leave` is set; the app then syncs on `to`. Do not
 * call `from.signOut()` after a move, or `to.signOut()` after a move that failed: either deletes the account key and the
 * device's keys, which the two share. Pass `leave: true` to sign out of `from` and keep them.
 * @public
 */
export async function moveAccount(from: Sync, to: Sync, options: SyncMoveOptions = {}): Promise<SyncMoveResult> {
  const src = internalsOf(from);
  const dst = internalsOf(to);
  if (src.kv === dst.kv && src.keys.tokens === dst.keys.tokens) throw new TypeError('moveAccount needs two different storages');
  const movedTo = options.movedTo ?? dst.provider.id;
  const result = await src.serial(() =>
    dst.serial(async () => {
      const list = (side: SyncInternals) => side.withToken((t) => side.root.list(t));
      const read = (side: SyncInternals, name: string) => side.withToken((t) => side.root.read(t, name));
      const write = (side: SyncInternals, name: string, bytes: Uint8Array, ifRev: string | null, at: number) => side.withToken((t) => side.root.write(t, name, new Uint8Array(bytes), ifRev, at));

      const fromEntries = await list(src);
      // An old storage that a move already left holds a copy that may be stale.
      // The listing only says a note may be there: it counts once its body has been read and opened, and not when this
      // device saw it withdrawn.
      const left = fromEntries.some((e) => e.name === MOVED_NOTE) ? await read(src, MOVED_NOTE) : null;
      if (left && !(await isWithdrawnNote(src, left))) throw await movedError(left);
      const toEntries = await list(dst);
      const there = new Map(toEntries.map((e) => [e.name, e]));
      const fromAccount = fromEntries.some((e) => e.name === ACCOUNT) ? await read(src, ACCOUNT) : null;
      const toAccount = there.has(ACCOUNT) ? await read(dst, ACCOUNT) : null;
      if (toAccount && (!fromAccount || keyIdOf(toAccount) !== keyIdOf(fromAccount))) throw new SyncError('already-set-up', 'that storage already holds another account');
      if (!fromAccount && dst.provider.sealed) throw new SyncError('not-paired', 'set up the account key before moving to a store that keeps only sealed files');

      const work = fromEntries.filter((e) => moves(e.name)).sort((a, b) => rank(a.name) - rank(b.name));
      const total = work.length;
      let done = 0;
      let kept = 0;
      const placed = new Map<string, { rev: string; bytes: Uint8Array; asFrom: boolean; fromRev: string }>();

      /** Puts one file in the new storage, settling it against a copy already there. */
      const place = async (entry: SyncRemoteEntry) => {
        const file = await read(src, entry.name);
        if (!file) return;
        let current = there.has(entry.name) ? await read(dst, entry.name) : null;
        for (let attempt = 0; attempt < 3; attempt++) {
          let bytes: Uint8Array = file.bytes;
          let at = file.modifiedAt;
          if (current) {
            if (same(current.bytes, file.bytes) || CHUNK.test(entry.name)) {
              placed.set(entry.name, { rev: current.rev, bytes: current.bytes, asFrom: true, fromRev: file.rev });
              return;
            }
            if (LOG.test(entry.name)) {
              bytes = unionOfLogs(current.bytes, file.bytes);
              at = Math.max(current.modifiedAt, file.modifiedAt);
            } else if (seconds(file.modifiedAt) <= seconds(current.modifiedAt)) {
              kept++;
              placed.set(entry.name, { rev: current.rev, bytes: current.bytes, asFrom: false, fromRev: file.rev });
              return;
            }
          }
          try {
            const rev = await write(dst, entry.name, bytes, current?.rev ?? null, at);
            placed.set(entry.name, { rev, bytes, asFrom: same(bytes, file.bytes), fromRev: file.rev });
            return;
          } catch (e) {
            if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
            current = await read(dst, entry.name);
          }
        }
        throw new SyncError('conflict', `${entry.name} kept changing in the new storage during the move`);
      };
      const step = async (entry: SyncRemoteEntry) => {
        await place(entry);
        done++;
        options.onProgress?.({ done, total });
      };
      const first = work.filter((e) => e.name === ACCOUNT);
      const rest = work.filter((e) => e.name !== ACCOUNT);
      for (const e of first) await step(e);
      let next = 0;
      let failure: { error: unknown } | null = null;
      const worker = async () => {
        while (next < rest.length && !failure) {
          const entry = rest[next++] as SyncRemoteEntry;
          await step(entry).catch((error: unknown) => {
            failure ??= { error };
          });
        }
      };
      // Every worker settles before the move rejects, so no write outlives the queue slot it ran in.
      await Promise.all(Array.from({ length: Math.min(PARALLEL, rest.length) }, worker));
      if (failure) throw (failure as { error: unknown }).error;
      // A note from an earlier move away from the new storage: it holds the account again.
      for (const e of toEntries) {
        if (!isNote(e.name)) continue;
        // Remembered before the note goes, so a copy of it the storage serves later is not taken for a move.
        const held = await read(dst, e.name).catch(() => null);
        const at = held ? movedAtOf(held.bytes) : undefined;
        if (at !== undefined) await noteWithdrawn(dst, at);
        await dst.withToken((t) => dst.root.remove(t, e.name));
      }
      // Undone if the move stops before its note is written, so the target's storage key is then as it was, with
      // whatever another account kept there; what it replaces is deleted only once the move is done.
      const staged = await stageDeviceState(from, to);
      try {
        // What this device already has stays seen, so the first pull on the new storage hands the app nothing it holds.
        const fromRevs = bare(JSON.parse((await src.kv.get(src.keys.revs)) || '{}') as Record<string, string>);
        const fromHashes = bare(JSON.parse((await src.kv.get(src.keys.hashes)) || '{}') as Record<string, string>);
        const revs = bare<string>();
        const hashes = bare<string>();
        if (src.provider.folder === dst.provider.folder) {
          for (const [name, p] of placed) {
            const rel = inFolder(dst, name);
            if (rel === null || !p.asFrom) continue;
            if (!rel.includes('/')) {
              const hash = await hashOf(p.bytes);
              if (fromHashes[rel] !== hash) continue;
              revs[rel] = p.rev;
              hashes[rel] = hash;
            } else if (LOG.test(rel) && fromRevs[rel] === p.fromRev) revs[rel] = p.rev;
          }
        }
        await dst.kv.set(dst.keys.revs, JSON.stringify(revs));
        await dst.kv.set(dst.keys.hashes, JSON.stringify(hashes));
        const gone = await src.kv.get(src.keys.gone);
        if (gone) await dst.kv.set(dst.keys.gone, gone);
        const apps = new Set<string>();
        for (const e of fromEntries) {
          const [head, ...tail] = e.name.split('/');
          if (head && tail.length > 0 && !RESERVED_FOLDERS.includes(head)) apps.add(head);
        }
        // Above any note this device saw withdrawn from `from`, so a later move away is not taken for the copy of an earlier one.
        const movedAt = Math.max(Math.floor(src.now()), ((await withdrawnFloor(src)) ?? -1) + 1);
        const note = utf8(JSON.stringify({ format: 1, to: movedTo, movedAt }));
        for (const path of [...[...apps].map((app) => `${app}/${MOVED_NOTE}`), MOVED_NOTE]) {
          try {
            await write(src, path, note, null, src.now());
          } catch (e) {
            if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
            await write(src, path, note, (await read(src, path))?.rev ?? null, src.now());
          }
        }
      } catch (e) {
        await staged.undo().catch(() => undefined);
        throw e;
      }
      await staged.commit();
      return { copied: total - kept, kept };
    }),
  );
  if (options.leave) await src.leave();
  return result;
}
