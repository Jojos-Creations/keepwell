/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** A home computer's side of the store lock (SPEC.md "Locking a home computer"): the Drive lock's checks over this computer's own copy. */
import { hex, sha256, utf8 } from './bytes.js';
import { SYNC_KEEPWELL_VERSION } from './formats.js';
import {
  LOCK_OFFER_FILES,
  type LockChange,
  type LockFile,
  type LockJoinPass,
  type LockShelf,
  type LockState,
  checkLockChange,
  checkLockJoinPass,
  checkLockJoining,
  checkLockProof,
  checkLockRelease,
  lockAdmits,
  lockOffer,
  lockOnIf,
  lockState,
  lockTrial,
} from './lock.js';
import { SyncError, type SyncKv } from './types.js';

/** What a home proof is bound to: the device's public key on this computer, marked so it can never be read as an access token. */
export const homeLockBinding = (devicePublicHex: string): string => `keepwell-home-lock:${devicePublicHex}`;

/** The names a device the lock does not serve may still read: what pairing into the account needs before any pass. */
export const LOCK_OPEN_READ = /^keys\/(account\.json|recovery\.sealed|retired\/[0-9a-f]{32}\.json|handover\/[0-9a-f]{32}\/[a-z0-9_-]{1,64}\.json)$/;
/** The names such a device may also write and remove: its pairing request and the grant it waits for. */
export const LOCK_OPEN_PAIRING = /^pairing\/(invite-)?[0-9a-f]{16}\.(req|grant)$/;
/** The largest file such a device may write, and how many pairing files the computer holds for them at once. */
export const LOCK_OPEN_BYTES = 8192;
export const LOCK_OPEN_PAIRINGS = 64;

const PROOF_MS = 2 * 3_600_000;
const MAX_PASSES = 64;
// A pass is kept, serving nobody, from the end of its day to its signed end, so the same pass sent again is not served
// a second day.
const remembered = (p: Pass, t: number) => Math.max(p.until, p.pass?.until ?? 0) > t;
const serving = (passes: Record<string, Pass>, t: number) => Object.values(passes).filter((p) => p.until > t).length;
// Every request of a locked computer asks the lock, so the membership is read again at most this often between changes.
const STATE_MS = 60_000;

/** What partners compare on each mirror: the latest change, the copy by hash, and the passes. */
export interface HomeLockSummary {
  readonly n: number;
  readonly change: LockChange | null;
  readonly files: readonly { readonly name: string; readonly hash: string }[];
  /** Each pass with the key that first used it and the end it serves to. */
  readonly passes: readonly { readonly pass: LockJoinPass; readonly sig: string | null; readonly until: number }[];
  /** Per pass hash, when a pass two partners held bound to different keys ends: refused until then everywhere. */
  readonly dropped: Readonly<Record<string, number>>;
}

/** The lock of one home computer, kept in its `kv` under `prefix`. */
export interface HomeLock {
  locked(): Promise<boolean>;
  /** True when the computer serves this device: not locked, or the device proved itself as a member or on a pass. */
  serves(deviceId: string): Promise<boolean>;
  /**
   * Answers one `lock` operation from `deviceId`. `partners` says whether the computer's partners can carry a lock:
   * `ready` when every one states it reads `home-lock` 1, `behind` when one does not, `none` with no partner, and
   * `unsupported` for a group that copies by holders on one network. `partner` is true when the asker is a partner.
   */
  run(op: Record<string, unknown>, deviceId: string, partners: 'none' | 'ready' | 'behind' | 'unsupported', partner: boolean): Promise<Record<string, unknown>>;
  /** Forgets a removed device's proof. */
  forget(deviceId: string): void;
  summary(): Promise<HomeLockSummary>;
  /** The copy's files, the founder's record first, as a partner is handed them. */
  files(): Promise<LockFile[]>;
  /** Takes what a partner holds: a later signed change, files of the copy, passes. True when anything changed. */
  adopt(change: unknown, files: readonly LockFile[], passes: unknown, dropped?: unknown): Promise<boolean>;
}

type Pass = { until: number; sig: string | null; pass?: LockJoinPass };
interface Kept {
  readonly names: string[];
  readonly passes: Record<string, Pass>;
  /** The count of the last change applied and that change; both outlive an unlock, so no change applies twice. */
  readonly n: number;
  readonly change: LockChange | null;
  readonly dropped: Record<string, number>;
}

const readFiles = (files: unknown): LockFile[] =>
  (Array.isArray(files) ? (files as (Partial<LockFile> | null)[]) : []).filter((f): f is LockFile => typeof f?.name === 'string' && typeof f.text === 'string').slice(0, LOCK_OFFER_FILES);

export function homeLockOf(kv: SyncKv, prefix: string, now: () => number): HomeLock {
  const keptKey = `${prefix}lock`;
  const fileKey = (name: string) => `${prefix}lock:f:${name}`;
  const memoryKey = `${prefix}lock:m`;
  const kept = async (): Promise<Kept> => {
    try {
      const k = JSON.parse((await kv.get(keptKey)) || '{}') as Partial<Kept>;
      return {
        names: Array.isArray(k.names) ? k.names.filter((n): n is string => typeof n === 'string') : [],
        passes: k.passes && typeof k.passes === 'object' ? k.passes : {},
        n: typeof k.n === 'number' && Number.isSafeInteger(k.n) ? k.n : 0,
        change: k.change ?? null,
        dropped: k.dropped && typeof k.dropped === 'object' ? k.dropped : {},
      };
    } catch {
      return { names: [], passes: {}, n: 0, change: null, dropped: {} };
    }
  };
  // Bumped by every write, so a read that a write overtook is never cached.
  let generation = 0;
  let cached: { state: LockState; at: number } | null = null;
  const touched = () => {
    generation++;
    cached = null;
  };
  const keep = (k: Kept) => {
    touched();
    return kv.set(keptKey, JSON.stringify(k));
  };
  const shelf: LockShelf = {
    list: async () => (await kept()).names.map((name) => ({ name })),
    read: async (name) => ((await kept()).names.includes(name) ? ((await kv.get(fileKey(name))) ?? null) : null),
    async put(name, text) {
      touched();
      await kv.set(fileKey(name), text);
      const k = await kept();
      if (!k.names.includes(name)) await keep({ ...k, names: [...k.names, name] });
    },
    async drop(name) {
      touched();
      await kv.set(fileKey(name), '');
      const k = await kept();
      await keep({ ...k, names: k.names.filter((n) => n !== name) });
    },
    load: async () => (await kv.get(memoryKey)) || undefined,
    save: (text) => {
      touched();
      return kv.set(memoryKey, text);
    },
    now,
  };
  // In memory only: after a restart a device proves itself again.
  const proofs = new Map<string, { member: string | null; pass: string | null; until: number }>();
  // One lock call at a time, since an offer reads the copy, checks it and writes it back.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  };

  const current = async (): Promise<LockState> => {
    if (cached && now() - cached.at < STATE_MS) return cached.state;
    const was = generation;
    // An empty copy has no founder, which is what not locked is.
    const state = (await kept()).names.length === 0 ? { group: null, members: {} } : await lockState(shelf);
    if (was === generation) cached = { state, at: now() };
    return state;
  };
  const servedAs = async (deviceId: string): Promise<{ member: string | null; joining: boolean }> => {
    const p = proofs.get(deviceId);
    const t = now();
    if (!p || t > p.until) return { member: null, joining: false };
    const member = p.member !== null && lockAdmits(await current(), p.member, t) ? p.member : null;
    const pass = p.pass === null ? undefined : (await kept()).passes[p.pass];
    return { member, joining: pass !== undefined && t < pass.until };
  };
  const locked = async () => (await current()).group !== null;
  const hash = async (text: string) => hex(await sha256(utf8(text)));
  /** Forgets the copy and everything kept with it, keeping only the count of changes and the last one. */
  const forgetAll = async (n: number, change: LockChange | null) => {
    const k = await kept();
    for (const name of k.names) await kv.set(fileKey(name), '');
    await keep({ names: [], passes: {}, n, change, dropped: {} });
    await kv.set(memoryKey, '');
    proofs.clear();
  };
  const counted = async (n: number, change: LockChange) => keep({ ...(await kept()), n, change });

  /**
   * Takes passes that check against the copy now. A pass two partners hold bound to different keys is dropped, and
   * its hash is kept until the pass would have ended, so neither takes it back from the other.
   */
  const mergePasses = async (theirs: unknown, theirDropped: unknown): Promise<boolean> => {
    const state = await current();
    if (state.group === null) return false;
    const t = now();
    const k = await kept();
    const dropped: Record<string, number> = Object.fromEntries(Object.entries(k.dropped).filter(([, until]) => until > t));
    for (const [h, until] of Object.entries(theirDropped && typeof theirDropped === 'object' ? (theirDropped as Record<string, unknown>) : {})) {
      if (/^[0-9a-f]{64}$/.test(h) && typeof until === 'number' && until > t && until <= t + 7 * 86_400_000) dropped[h] = Math.max(dropped[h] ?? 0, until);
    }
    const passes: Record<string, Pass> = Object.fromEntries(Object.entries(k.passes).filter(([h, p]) => remembered(p, t) && !(h in dropped)));
    const drop = (h: string, until: number) => {
      delete passes[h];
      dropped[h] = Math.max(dropped[h] ?? 0, until);
      for (const [id, p] of proofs) if (p.pass === h) proofs.delete(id);
    };
    for (const entry of (Array.isArray(theirs) ? theirs : []).slice(0, MAX_PASSES) as { pass?: unknown; sig?: unknown; until?: unknown }[]) {
      const found = await checkLockJoinPass(state, entry?.pass, t);
      if (!found || found.hash in dropped) continue;
      // The day a pass serves runs from when the first computer took it, not from each partner that hears of it.
      const checked = typeof entry.until === 'number' && entry.until < found.until ? { ...found, until: entry.until } : found;
      if (checked.until <= t) continue;
      const sig = typeof entry.sig === 'string' ? entry.sig : null;
      const mine = passes[checked.hash];
      if (!mine) {
        if (serving(passes, t) < MAX_PASSES) passes[checked.hash] = { until: checked.until, sig, pass: entry.pass as LockJoinPass };
      } else if (sig !== null && mine.sig !== null && sig !== mine.sig) drop(checked.hash, Math.max(mine.until, checked.until));
      else if (sig !== null && mine.sig === null) passes[checked.hash] = { ...mine, sig };
    }
    const next = { ...k, passes, dropped };
    if (JSON.stringify(next) === JSON.stringify(k)) return false;
    for (const id of [...proofs.keys()]) if (proofs.get(id)?.pass && !(proofs.get(id)?.pass as string in passes)) proofs.delete(id);
    await keep(next);
    return true;
  };

  const adopt = async (change: unknown, files: readonly LockFile[], passes: unknown, dropped: unknown): Promise<boolean> => {
    const k = await kept();
    const t = now();
    const c = (change ?? null) as Partial<LockChange> | null;
    let changed = false;
    if (c && typeof c.n === 'number' && c.n > k.n) {
      const state = await current();
      if (c.on === true) {
        // The same membership locked again: the files are an offer onto the copy, which keeps what it remembers.
        const same = state.group === null ? null : await checkLockChange(state, c, k.n, t);
        if (same?.on) {
          await lockOffer(shelf, files);
          await counted(same.n, same);
          changed = true;
        } else {
          // Another lock: checked apart first, so a change that does not hold leaves the copy as it is.
          const trial = await lockTrial(files, t);
          const fresh = await checkLockChange(trial, c, k.n, t);
          if (fresh?.on) {
            if (state.group !== null) await forgetAll(k.n, k.change);
            const on = await lockOnIf(shelf, files, async (s) => (await checkLockChange(s, c, k.n, t))?.on === true);
            if (typeof on !== 'string') {
              await counted(fresh.n, fresh);
              changed = true;
            }
          }
        }
      } else if (c.on === false) {
        if (state.group !== null) {
          const checked = await checkLockChange(state, c, k.n, t);
          if (checked && !checked.on) {
            await forgetAll(checked.n, checked);
            changed = true;
          }
        } else if (Number.isSafeInteger(c.n)) {
          // Already unlocked, with no copy to check it by: the count moves, so no earlier lock applies later, and the
          // change is passed on as heard, for a partner that holds a copy to check.
          await keep({ ...k, n: c.n, change: c as LockChange });
          changed = true;
        }
      }
    } else if (c && c.n === k.n && files.length > 0 && (await locked())) {
      const before = (await kept()).names.length;
      const { kept: took } = await lockOffer(shelf, files);
      changed = took.length > 0 || (await kept()).names.length !== before;
    }
    return (await mergePasses(passes, dropped)) || changed;
  };

  return {
    locked,
    async serves(deviceId) {
      if (!(await locked())) return true;
      const s = await servedAs(deviceId);
      return s.member !== null || s.joining;
    },
    forget: (deviceId) => void proofs.delete(deviceId),
    summary: () =>
      serial(async () => {
        const k = await kept();
        const files = await Promise.all([...k.names].sort().map(async (name) => ({ name, hash: await hash((await shelf.read(name)) ?? '') })));
        const passes = Object.values(k.passes).flatMap((p) => (p.pass && p.until > now() ? [{ pass: p.pass, sig: p.sig, until: p.until }] : []));
        return { n: k.n, change: k.change, files, passes, dropped: Object.fromEntries(Object.entries(k.dropped).filter(([, until]) => until > now())) };
      }),
    adopt: (change, files, passes, dropped) => serial(() => adopt(change, files, passes, dropped)),
    files: () =>
      serial(async () => {
        const names = [...(await kept()).names].sort((a, b) => Number(b === 'members/founder.json') - Number(a === 'members/founder.json') || (a < b ? -1 : 1));
        return Promise.all(names.map(async (name) => ({ name, text: (await shelf.read(name)) ?? '' })));
      }),
    run: (op, deviceId, partners, partner) =>
      serial(async (): Promise<Record<string, unknown>> => {
        const binding = homeLockBinding(deviceId);
        const state = await lockState(shelf);
        const k = await kept();
        switch (op.do) {
          case 'status': {
            if (state.group === null) return { locked: false, group: null, member: null, joining: false, files: [], changes: k.n };
            const s = await servedAs(deviceId);
            const files = await Promise.all([...k.names].sort().map(async (name) => ({ name, hash: await hash((await shelf.read(name)) ?? '') })));
            return { locked: true, group: state.group, member: s.member, joining: s.member === null && s.joining, files, changes: k.n };
          }
          case 'files': {
            const from = Math.max(0, Math.trunc(Number(op.from)) || 0);
            const names = [...k.names].sort();
            const page = names.slice(from, from + LOCK_OFFER_FILES);
            return { files: await Promise.all(page.map(async (name) => ({ name, text: (await shelf.read(name)) ?? '' }))), ...(from + page.length < names.length ? { next: from + page.length } : {}) };
          }
          case 'offer':
            if (state.group === null) return { notLocked: true };
            return { kept: (await lockOffer(shelf, op.files as never)).kept };
          case 'on': {
            if (state.group !== null) return { result: 'already-locked' };
            // A partner that does not carry the lock would go on serving every device.
            if (partners === 'unsupported') return { result: 'has-partners' };
            if (partners === 'behind') return { result: 'partners-behind' };
            let change: LockChange | null = null;
            const on = await lockOnIf(shelf, readFiles(op.files), async (trial) => {
              if ((await checkLockProof(trial, op.proof, binding, now()))?.role !== 'founder') return false;
              change = await checkLockChange(trial, op.change, k.n, now());
              return change?.on === true;
            });
            if (typeof on === 'string') return { result: on === 'locked' ? 'already-locked' : on };
            await counted((change as unknown as LockChange).n, change as unknown as LockChange);
            return { result: 'locked' };
          }
          case 'prove': {
            if (state.group === null) return { served: false };
            const t = now();
            if (op.proof !== undefined) {
              const member = await checkLockProof(state, op.proof, binding, t);
              if (!member) return { served: false };
              proofs.set(deviceId, { member: member.deviceId, pass: null, until: t + PROOF_MS });
              return { served: true };
            }
            const joining = await checkLockJoining(state, op.joining, binding);
            const pass = joining ? k.passes[joining.hash] : undefined;
            if (!joining || !pass || pass.until <= t || (pass.sig !== null && pass.sig !== joining.sig)) return { served: false };
            // Kept with the pass, so a restart does not free a pass for another key.
            if (pass.sig === null) await keep({ ...k, passes: { ...k.passes, [joining.hash]: { ...pass, sig: joining.sig } } });
            proofs.set(deviceId, { member: null, pass: joining.hash, until: t + PROOF_MS });
            return { served: true };
          }
          case 'join': {
            if (state.group === null) return { taken: false };
            const t = now();
            const pass = await checkLockJoinPass(state, op.pass, t);
            if (!pass || (k.dropped[pass.hash] ?? 0) > t) return { taken: false };
            const passes = Object.fromEntries(Object.entries(k.passes).filter(([, p]) => remembered(p, t)));
            if (!(pass.hash in passes) && serving(passes, t) >= MAX_PASSES) return { taken: false, full: true };
            if (!(pass.hash in passes)) passes[pass.hash] = { until: pass.until, sig: null, pass: op.pass as LockJoinPass };
            await keep({ ...k, passes });
            return { taken: true };
          }
          case 'off': {
            if (state.group === null) return { released: true };
            const t = now();
            const change = await checkLockChange(state, op.change, k.n, t);
            if (!(await checkLockRelease(state, op.release, binding, t)) || change?.on !== false) return { released: false };
            await forgetAll(change.n, change);
            return { released: true };
          }
          case 'adopt':
            // Only a partner hands this computer what it holds; a device gets the same by the calls above.
            if (!partner) return { adopted: false };
            return { adopted: await adopt(op.change, readFiles(op.files), op.passes, op.dropped) };
          default:
            throw new SyncError('update-needed', `this home computer runs keepwell ${SYNC_KEEPWELL_VERSION}, which does not know the lock call ${JSON.stringify(String(op.do)).slice(0, 80)}: update the app on the home computer`);
        }
      }),
  };
}
