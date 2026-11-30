/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** The sync session: one app's provider choice, timed pushes and pulls, and what waits for a reload. */
import { type Sync, type SyncDoc, type SyncOptions, type SyncPushDoc, createSync, defaultPrefix, internalsOf } from './engine.js';
import { type SyncMoveProgress, carryDeviceState, moveAccount, sharesAccountKey } from './move.js';
import { SyncError, type SyncErrorCode, type SyncIdentity, type SyncKv, type SyncProvider } from './types.js';

/**
 * What a session needs from the app: its documents, and a way to apply one that another device changed.
 * @public
 */
export interface SyncSessionHost {
  /**
   * The documents this device holds that are worth keeping, read when this device first signs in. Leave out
   * untouched defaults: each one that differs from the account's copy is kept as a conflict copy.
   */
  localDocs(): Promise<readonly SyncPushDoc[]>;
  /** Applies a document another device changed, or deletes it when `doc.deleted`. */
  apply(doc: SyncDoc): Promise<void>;
  /**
   * Optional: called after each pull that finished, before it counts as synced, such as to re-read handoff states.
   * A rejection fails that pull like any other error.
   */
  pulled?(): void | Promise<void>;
}

/**
 * Options for {@link createSyncSession}.
 * @public
 */
export interface SyncSessionOptions {
  /** Where the session keeps its own state (keys starting `session:`) and the engine's (`sync:`), on this device. */
  readonly kv: SyncKv;
  /** The providers this app offers, by an id the app chooses; null when one is not configured. */
  readonly providers: Readonly<Record<string, () => SyncProvider | null | Promise<SyncProvider | null>>>;
  /** Passed to {@link createSync} for each provider, apart from `provider` and `kv`. */
  readonly sync: Omit<SyncOptions, 'provider' | 'kv'>;
  /** The app's side: its documents and how to apply a change. */
  readonly host: SyncSessionHost;
  /**
   * Default true: a change from another device is applied as soon as it is pulled. False holds changes pulled
   * after startup in {@link SyncSessionState.incoming} until {@link SyncSession.applyIncoming}, for an app whose
   * running state would otherwise save straight over them.
   */
  readonly applyLive?: boolean;
  /** Quiet time after a change before it is pushed; quick successive changes send only the last. Default 1500 ms. */
  readonly pushDelayMs?: number;
  /** Time between background pulls while signed in. Default 60 s; 0 turns them off. */
  readonly pullEveryMs?: number;
  /**
   * Time between pulls while the app is in front ({@link SyncSession.setForeground}) and the provider cannot signal a
   * change. Default 15 s; 0 leaves only the background pulls.
   */
  readonly foregroundPullEveryMs?: number;
  /** How long {@link SyncSession.start} waits for the first pull before letting the app go on. Default 4 s. */
  readonly startupWaitMs?: number;
  /** Replaces the global timers, for tests. */
  readonly timers?: SyncTimers;
  /** Epoch ms, for edit times and `lastSyncedAt`. */
  readonly now?: () => number;
}

/**
 * The timer functions a session uses.
 * @public
 */
export interface SyncTimers {
  /** Runs `run` once after `ms`; returns a handle for `clearTimeout`. */
  setTimeout(run: () => void, ms: number): unknown;
  /** Cancels a `setTimeout` handle; ignores undefined. */
  clearTimeout(handle: unknown): void;
  /** Runs `run` every `ms`; returns a handle for `clearInterval`. */
  setInterval(run: () => void, ms: number): unknown;
  /** Cancels a `setInterval` handle. */
  clearInterval(handle: unknown): void;
}

/**
 * Where a session stands, for the app's settings screen.
 * @public
 */
export interface SyncSessionState {
  /** The chosen provider's id, or null when signed out. */
  readonly provider: string | null;
  /** `ready` once signed in. */
  readonly status: 'signed-out' | 'ready';
  /** True while a sign-in, sign-out or sync the user asked for runs. */
  readonly busy: boolean;
  /** Epoch ms of the last pull or push that finished, or null. */
  readonly lastSyncedAt: number | null;
  /** The last failure's code, cleared by the next success. `signed-out` means the provider ended the sign-in. */
  readonly error: SyncErrorCode | 'failed' | null;
  /** Names of the changes held for {@link SyncSession.applyIncoming}. */
  readonly incoming: readonly string[];
  /** Names of local changes not pushed yet. They are kept on the device, so a restart or a failed push loses none. */
  readonly unsent: readonly string[];
  /** Names this device does not sync. */
  readonly excluded: readonly string[];
  /**
   * Set when another device moved the account to another storage: the id it gave the new one, such as `dropbox`, or
   * an empty string when its note names none.
   * The app offers to sign in there; this device's own changes wait and go to the new storage when it does.
   */
  readonly movedTo: string | null;
  /** How far a move this device runs has got, or null when none is running. */
  readonly moving: SyncMoveProgress | null;
}

/**
 * One app's sync session on one device.
 * @public
 */
export interface SyncSession {
  /** The current state. */
  get(): SyncSessionState;
  /** Calls `listener` after every state change; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /**
   * Restores the session, applies any held changes, and pulls. Resolves when that pull lands or after
   * `startupWaitMs`, whichever is first, so an offline device still opens; a pull landing later is applied or held
   * as `applyLive` says.
   */
  start(): Promise<void>;
  /**
   * The provider's sign-in page for `provider`. The app opens it and hands the redirect's URL to `finishSignIn`.
   * `options.nonce` is passed to {@link Sync.signInUrl}.
   */
  signInUrl(provider: string, options?: { readonly nonce?: string }): Promise<string>;
  /**
   * Who is signed in, as {@link Sync.identity} resolves it, or null when this device is signed out. Rejects with
   * `signed-out` when the provider has ended the sign-in and the session has not yet synced to find out.
   */
  identity(): Promise<SyncIdentity | null>;
  /**
   * Completes a sign-in, or the move {@link SyncSession.moveUrl} started. Joining keeps both sides: this device's documents are queued and pushed before anything is
   * pulled, so one that differs from the account's copy is settled as a conflict and the loser kept as a copy. A push
   * that fails stays queued, and no pull runs until it has gone. Signing in while signed in to another storage signs
   * this device out of that one; signing in again to the storage in use keeps this device's place in the account.
   */
  finishSignIn(callbackUrl: string): Promise<void>;
  /**
   * Signs in to `provider` with a code instead of a sign-in page, such as a home computer's invite
   * ({@link Sync.signInWithCode}). Joins the account as {@link SyncSession.finishSignIn} does. Rejects with
   * `sign-in-failed` for a provider that signs in through its own page.
   */
  signInWithCode(provider: string, code: string): Promise<void>;
  /**
   * Starts moving the account to `provider`: its sign-in page, which the app opens and hands the redirect's URL to
   * {@link SyncSession.finishSignIn}. There the session signs in to `provider`, copies the account over with
   * {@link moveAccount}, leaves a note in the old storage and syncs on the new one, signed out of the old. Rejects with
   * `signed-out` when this device is not signed in.
   */
  moveUrl(provider: string): Promise<string>;
  /** Moves the account to `provider`, signing in with a code as {@link SyncSession.signInWithCode} does. */
  moveWithCode(provider: string, code: string): Promise<void>;
  /**
   * Forgets the sign-in, held changes and unsent changes on this device, and what the device remembered in order to
   * refuse an older copy (see {@link Sync.signOut}). By default it also takes the account key and the pairing and
   * signing keys of every device id it recorded out of the key store, so the next sign-in has to pair again or
   * recover; on a device that is the account's only one, with no recovery code saved, the saved data cannot be opened
   * again. The account's files stay.
   *
   * With `keepKeys: true` the account key and this device's own keys stay in the key store, with the device's id and
   * what it pinned, so signing in to the same account on this device again needs no recovery code and no pairing, and
   * the device returns as the same listed device with its role, also after a move between two storages of one kind.
   * Anyone who can use this device's key store can then sign back in without a code, so offer it for a personal
   * device, not a shared computer. They belong to one account: another account of the same provider reads as on a
   * new device, and setting up, pairing or recovering there, or moving the account onto that provider, forgets them
   * first; a move that fails leaves them (see {@link Sync.signOut}). The session
   * remembers which storage the kept keys belong to: `signOut()` with no options, also while signed out, deletes them
   * from this device, also for a provider the app no longer configures, and the state reads `signed-out` only once
   * they are gone. It rejects, after the rest is done, if the key store refuses.
   */
  signOut(options?: { keepKeys?: boolean }): Promise<void>;
  /**
   * Records a changed document on the device and pushes it after `pushDelayMs`; quick successive changes send only
   * the last. Every pull pushes waiting changes first, and a failed push is retried before the next pull. A change
   * replaces a held change of the same name, and the two are settled as a conflict. Ignored while signed out or for
   * an excluded name. Resolves once the change is saved on the device; a change not yet saved when the process ends
   * is lost.
   */
  changed(doc: SyncPushDoc): Promise<void>;
  /** Deletes a document on every device. For an excluded name, it only drops what this device has queued. */
  removed(name: string): Promise<void>;
  /** Pulls now, as on focus or a "sync now" button. */
  pullNow(): Promise<void>;
  /** Applies the held changes, except those a local change replaced; call at reload, before the app reads its documents. */
  applyIncoming(): Promise<void>;
  /**
   * Sets the names this device does not push or apply. Held and unsent changes for them are dropped. A name taken off
   * the list is pushed again from {@link SyncSessionHost.localDocs}, and settled against the account's copy as a
   * conflict.
   */
  exclude(names: readonly string[]): Promise<void>;
  /**
   * Tells the session whether the app is in front. In front, it pulls at once and then whenever the folder changes,
   * where the provider can signal one ({@link Sync.waitForChange}), or every `foregroundPullEveryMs` where it cannot.
   * Behind, only the background pulls run. Default behind.
   */
  setForeground(foreground: boolean): void;
  /** The signed-in {@link Sync}, for an app's own streams and handoff; null while signed out. */
  sync(): Sync | null;
  /** Stops the timers and any watching. Unsent changes stay on the device and are pushed by the next `start`. */
  stop(): void;
}

const NATIVE_TIMERS: SyncTimers = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  setInterval: (run, ms) => setInterval(run, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

type Stored = { text?: string; bytes?: number[]; updatedAt: number; deleted?: true };

const storedPush = (doc: SyncPushDoc, updatedAt: number): Stored => (doc.bytes === undefined ? { text: doc.text, updatedAt } : { bytes: [...doc.bytes], updatedAt });
const storedPulled = (doc: SyncDoc): Stored => ({ bytes: [...doc.bytes], updatedAt: doc.updatedAt, ...(doc.deleted ? { deleted: true as const } : {}) });

const K = { provider: 'session:provider', prefix: 'session:prefix', pending: 'session:pending', incoming: 'session:incoming', outbox: 'session:outbox', excluded: 'session:excluded', missed: 'session:missed', retry: 'session:retry', kept: 'session:kept' };

/** One session's settings and mutable state, shared by the functions below. */
interface Session {
  readonly options: SyncSessionOptions;
  readonly kv: SyncKv;
  readonly host: SyncSessionHost;
  readonly applyLive: boolean;
  readonly pushDelayMs: number;
  readonly pullEveryMs: number;
  readonly foregroundPullEveryMs: number;
  readonly startupWaitMs: number;
  readonly timers: SyncTimers;
  readonly now: () => number;
  state: SyncSessionState;
  sync: Sync | null;
  interval: unknown;
  foreground: boolean;
  watching: AbortController | null;
  fastInterval: unknown;
  // True only while the app is still reading its documents: during startup's wait and a sign-in.
  live: boolean;
  moving: boolean;
  // Kept in memory and written through, so a change is visible to a pull already running.
  readonly outbox: Map<string, Stored>;
  readonly held: Map<string, Stored>;
  excluded: Set<string>;
  // Names whose account copy the engine saw but the app never took: excluded, or replaced by a waiting change. This
  // device pushes one as unseen, so the push is settled against that copy as a conflict.
  readonly missed: Set<string>;
  // Pulled documents, deletes included, that the app failed to take: the engine will not hand a delete over twice.
  readonly retry: Map<string, Stored>;
  readonly timersByName: Map<string, unknown>;
  readonly listeners: Set<() => void>;
  // Writes go out in the order made, so an older snapshot never lands after a newer one.
  writing: Promise<unknown>;
  // The prefix of the sync in use, which differs from its provider's default only after a sign-in beside another sync
  // on that same default.
  prefix: string;
}

const saveMissed = (s: Session) => s.kv.set(K.missed, s.missed.size ? JSON.stringify([...s.missed]) : '');
const set = (s: Session, patch: Partial<SyncSessionState>) => {
  s.state = { ...s.state, ...patch };
  for (const l of s.listeners) l();
};
const save = (s: Session, key: string, map: Map<string, Stored>): Promise<unknown> => {
  const value = map.size ? JSON.stringify(Object.fromEntries(map)) : '';
  if (key === K.outbox) set(s, { unsent: [...map.keys()] });
  else if (key === K.incoming) set(s, { incoming: [...map.keys()] });
  const saved = s.writing.then(() => s.kv.set(key, value));
  // A save that fails rejects for its own caller only: the next one still runs.
  s.writing = saved.catch(() => undefined);
  return saved;
};
const load = async (s: Session, key: string, map: Map<string, Stored>) => {
  map.clear();
  for (const [name, d] of Object.entries(JSON.parse((await s.kv.get(key)) || '{}') as Record<string, Stored>)) map.set(name, d);
};

const providerOf = async (s: Session, id: string) => {
  const make = s.options.providers[id];
  const provider = make ? await make() : null;
  if (!provider) throw new SyncError('sign-in-failed', `no ${id} provider is configured`);
  return provider;
};
const syncFor = async (s: Session, id: string, at = ''): Promise<Sync> =>
  createSync({ ...s.options.sync, now: s.options.sync.now ?? s.now, provider: await providerOf(s, id), kv: s.kv, ...(at ? { prefix: at } : {}) });
/** The storage keys the sync in use keeps its state under, or null while there is none. */
const inUse = async (s: Session): Promise<string | null> =>
  s.sync === null ? null : s.prefix || (s.options.sync.prefix ?? defaultPrefix(await providerOf(s, s.state.provider ?? '')));
/**
 * Where a new sign-in to `id` keeps its state. Signing in again to the storage in use keeps its keys, so the device
 * keeps its id and pins. A sign-in to another storage of the same kind, as a move from one home computer to another
 * or following one, goes beside it, so neither clears the other's state.
 */
const prefixFor = async (s: Session, id: string, elsewhere: boolean): Promise<string> => {
  const base = s.options.sync.prefix ?? defaultPrefix(await providerOf(s, id));
  const current = await inUse(s);
  // Signed out, a sign-in goes back to where kept keys wait, so a device that moved between two storages of one kind
  // comes back with its id.
  if (current === null && !elsewhere) {
    const here = (await keptOf(s)).filter((k) => k.id === id && (k.prefix === '' || k.prefix === `${base}moved:`));
    return here[here.length - 1]?.prefix ?? '';
  }
  const sameKind = current === base || current === `${base}moved:`;
  if (!sameKind) return '';
  if (!elsewhere) return current === base ? '' : (current as string);
  return current === base ? `${base}moved:` : '';
};
const fail = (s: Session, e: unknown) => {
  const code = e instanceof SyncError ? e.code : 'failed';
  if (code === 'signed-out') set(s, { status: 'signed-out', error: code });
  // A note naming no storage still means the account moved; the app then names none.
  else if (code === 'moved') set(s, { error: code, movedTo: (e as SyncError).movedTo ?? '' });
  else set(s, { error: code });
};
const synced = (s: Session) => set(s, { lastSyncedAt: s.now(), error: null });
const docOf = (name: string, d: Stored): SyncDoc => {
  const bytes = d.bytes ? new Uint8Array(d.bytes) : new TextEncoder().encode(d.text ?? '');
  return { name, text: d.text ?? new TextDecoder().decode(bytes), bytes, updatedAt: d.updatedAt, ...(d.deleted ? { deleted: true as const } : {}) };
};
const pushDoc = (name: string, d: Stored): SyncPushDoc => (d.bytes ? { name, bytes: new Uint8Array(d.bytes), updatedAt: d.updatedAt } : { name, text: d.text ?? '', updatedAt: d.updatedAt });

/**
 * Applies documents a pull or push handed back, or holds them. One the app will not take now, because it is
 * excluded or has a newer local change waiting, is noted in `missed`, so that change meets it as a conflict. One
 * whose apply fails is kept, with the rest of the batch, for the next pull.
 */
const deliver = async (s: Session, docs: readonly SyncDoc[]) => {
  for (const [i, d] of docs.entries()) {
    if (s.excluded.has(d.name) || s.outbox.has(d.name)) {
      if (!s.missed.has(d.name)) {
        s.missed.add(d.name);
        await saveMissed(s);
      }
      continue;
    }
    try {
      if (s.live || s.applyLive) await s.host.apply(d);
      else {
        s.held.set(d.name, storedPulled(d));
        await save(s, K.incoming, s.held);
      }
      // The app now has the account's copy, so an edit on top of it is an ordinary push.
      if (s.missed.delete(d.name)) await saveMissed(s);
    } catch (e) {
      for (const rest of docs.slice(i)) s.retry.set(rest.name, storedPulled(rest));
      await save(s, K.retry, s.retry);
      throw e;
    }
  }
};
// Each entry leaves the store only once the app has it, so a crash mid-way loses none.
const redeliver = async (s: Session) => {
  for (const [name, d] of [...s.retry]) {
    await deliver(s, [docOf(name, d)]);
    s.retry.delete(name);
    await save(s, K.retry, s.retry);
  }
};
/**
 * Pushes every waiting change. A change the provider refuses outright (a 4xx other than 408 or 429) stays waiting
 * and the rest still go; any other failure stops the flush. Either way it rejects, leaving the failed ones waiting.
 */
const flush = async (s: Session) => {
  // During a move a change waits, so it goes to the new storage rather than only to the one being left.
  if (s.moving) return;
  let refused: unknown = null;
  for (const name of [...s.outbox.keys()]) {
    const entry = s.outbox.get(name);
    if (!s.sync || !entry) continue;
    // The engine saw an account copy this change replaces, so the two must be settled as a conflict.
    const unseen = s.held.has(name) || s.missed.has(name);
    let back: SyncDoc | null;
    try {
      back = await s.sync.push({ ...pushDoc(name, entry), unseen });
    } catch (e) {
      if (!(e instanceof SyncError)) throw e;
      const status = e.status ?? 0;
      if (e.code !== 'invalid-name' && !(status >= 400 && status < 500 && status !== 408 && status !== 429)) throw e;
      refused ??= e;
      // A name the engine refuses can never go; a refused upload may, after the app changes it again.
      if (e.code !== 'invalid-name') continue;
      back = null;
    }
    if (unseen) {
      s.held.delete(name);
      s.missed.delete(name);
      await save(s, K.incoming, s.held);
      await saveMissed(s);
    }
    if (s.outbox.get(name) === entry) {
      s.outbox.delete(name);
      await save(s, K.outbox, s.outbox);
    }
    if (back) await deliver(s, [back]);
  }
  if (refused) throw refused;
};
const pull = async (s: Session) => {
  const current = s.sync;
  if (!current || s.state.status !== 'ready') return;
  // Waiting changes go first. One that cannot go does not stop the pull: deliver notes any name still waiting, so
  // the change meets the account's copy as a conflict when it does go.
  let failure: { error: unknown } | null = null;
  await flush(s).catch((error: unknown) => {
    failure = { error };
  });
  await redeliver(s);
  let docs: SyncDoc[];
  try {
    docs = await current.pull();
  } catch (e) {
    // A pull on a storage this device moved away from meanwhile finds the move's own note; that is not news.
    if (s.sync !== current) return;
    throw e;
  }
  // Signed out meanwhile: what this pull found belongs to an account the device has left.
  if (s.sync !== current) return;
  await deliver(s, docs);
  if (failure) throw (failure as { error: unknown }).error;
  await s.host.pulled?.();
  synced(s);
};
const background = (s: Session) => void pull(s).catch((e) => fail(s, e));
const startTimer = (s: Session) => {
  if (s.interval !== null || s.pullEveryMs <= 0) return;
  s.interval = s.timers.setInterval(() => background(s), s.pullEveryMs);
};
const stopForeground = (s: Session) => {
  s.watching?.abort();
  s.watching = null;
  if (s.fastInterval !== null) s.timers.clearInterval(s.fastInterval);
  s.fastInterval = null;
};
const pollFast = (s: Session) => {
  if (s.fastInterval === null && s.foregroundPullEveryMs > 0) s.fastInterval = s.timers.setInterval(() => background(s), s.foregroundPullEveryMs);
};
/** In front and signed in: pulls on each change the provider signals, or polls fast where it signals none. */
const startForeground = (s: Session) => {
  const current = s.sync;
  if (!s.foreground || !current || s.state.status !== 'ready' || s.watching || s.fastInterval !== null) return;
  const control = new AbortController();
  s.watching = control;
  const watchable = () => !control.signal.aborted && s.sync === current && s.state.status === 'ready';
  void (async () => {
    while (watchable()) {
      let changed: boolean | null;
      try {
        changed = await current.waitForChange({ signal: control.signal });
      } catch (e) {
        if (!watchable()) return;
        fail(s, e);
        // A failing watch must not spin: it waits as long as a poll would before trying again.
        await new Promise<void>((r) => s.timers.setTimeout(() => r(), Math.max(1000, s.foregroundPullEveryMs || s.pullEveryMs)));
        continue;
      }
      if (!watchable()) return;
      if (changed === null) {
        s.watching = null;
        pollFast(s);
        return;
      }
      if (changed) await pull(s).catch((e) => fail(s, e));
    }
  })();
};
const stopTimers = (s: Session) => {
  stopForeground(s);
  if (s.interval !== null) s.timers.clearInterval(s.interval);
  s.interval = null;
  for (const t of s.timersByName.values()) s.timers.clearTimeout(t);
  s.timersByName.clear();
};
const cancel = (s: Session, name: string) => {
  s.timers.clearTimeout(s.timersByName.get(name));
  s.timersByName.delete(name);
};
const busy = async (s: Session, task: () => Promise<void>) => {
  set(s, { busy: true });
  try {
    await task();
  } catch (e) {
    fail(s, e);
    throw e;
  } finally {
    set(s, { busy: false });
  }
};
const applyIncoming = async (s: Session) => {
  // A held change that a local one replaced stays, so the push of that change knows to settle the two.
  for (const [name, d] of [...s.held]) {
    if (s.outbox.has(name)) continue;
    await s.host.apply(docOf(name, d));
    s.held.delete(name);
  }
  await save(s, K.incoming, s.held);
};
const enqueue = (s: Session, doc: SyncPushDoc): Promise<unknown> => {
  s.outbox.set(doc.name, storedPush(doc, doc.updatedAt ?? s.now()));
  return save(s, K.outbox, s.outbox);
};

/** Makes a signed-in sync the session's: signs out of the one before, as after another device moved the account. */
const adopt = async (s: Session, id: string, at: string, next: Sync, following: boolean, moving = false) => {
  const was = s.sync;
  const wasAt = await inUse(s);
  stopTimers(s);
  await s.kv.set(K.provider, id);
  await s.kv.set(K.prefix, at);
  // Signed in to it again, its keys are in use rather than left behind.
  await saveKept(s, (await keptOf(s)).filter((k) => k.id !== id || k.prefix !== at));
  s.prefix = at;
  s.sync = next;
  set(s, { provider: id, status: 'ready', movedTo: null, error: null });
  if (!was || was === next) return;
  // The same storage signed in again shares its keys with `next`: signing it out would clear the new sign-in.
  if (wasAt === (at || (s.options.sync.prefix ?? defaultPrefix(await providerOf(s, id))))) return;
  // A device that signs in to the storage the account moved to before it heard of the move is a follower too.
  const sameAccount = moving || following || (await sharesAccountKey(was, next));
  // A follower keeps its place in the account it already belongs to.
  if (following || (sameAccount && !moving)) await carryDeviceState(was, next);
  // The new storage holds the same account and uses the same keys, so leaving it must not delete them.
  // Best effort: a home computer that is off still lets the device go.
  await (sameAccount ? internalsOf(was).leave() : was.signOut()).catch(() => undefined);
};
/** Makes a signed-in sync the session's, and joins its account keeping both sides. */
const join = async (s: Session, id: string, at: string, next: Sync, following: boolean) => {
  await adopt(s, id, at, next, following);
  // Queued before anything is pulled: a pull first would record the account's copies as seen.
  for (const doc of await s.host.localDocs()) if (!s.excluded.has(doc.name) && !s.outbox.has(doc.name)) enqueue(s, doc);
  startTimer(s);
  startForeground(s);
  // The host is reading its own documents now, so whatever comes back applies at once.
  const wasLive = s.live;
  s.live = true;
  try {
    await pull(s);
  } finally {
    s.live = wasLive;
  }
};

/** Copies the account to `next`, signed in already, then syncs there. A failed copy leaves the session as it was. */
const move = async (s: Session, id: string, at: string, next: Sync) => {
  const from = s.sync;
  if (!from || s.state.status !== 'ready') {
    await internalsOf(next).drop().catch(() => undefined);
    throw new SyncError('signed-out', 'sign in before moving the account');
  }
  stopTimers(s);
  // Changes waiting go first, so the copy carries them; one that cannot go waits and goes to the new storage.
  await flush(s).catch(() => undefined);
  s.moving = true;
  set(s, { moving: { done: 0, total: 0 } });
  try {
    await moveAccount(from, next, { movedTo: id, onProgress: (p) => set(s, { moving: p }) });
  } catch (e) {
    // A full sign-out would delete keys the session's own sync still uses once the copy gave `next` the same ids, and
    // leaving would clear the entries that name what `next` held before, such as kept keys, while the keys stay.
    await internalsOf(next).drop().catch(() => undefined);
    throw e;
  } finally {
    s.moving = false;
    set(s, { moving: null });
    startTimer(s);
    startForeground(s);
  }
  await adopt(s, id, at, next, false, true);
  startTimer(s);
  startForeground(s);
  await pull(s);
};
const pendingOf = (text: string | undefined): { id: string; prefix: string; move: boolean; follow: boolean } | null => {
  if (!text) return null;
  try {
    const p = JSON.parse(text) as { id?: unknown; prefix?: unknown; move?: unknown; follow?: unknown };
    if (typeof p.id === 'string') return { id: p.id, prefix: typeof p.prefix === 'string' ? p.prefix : '', move: p.move === true, follow: p.follow === true };
  } catch {}
  // The plain provider id an earlier build left here, still pending across an upgrade.
  return { id: text, prefix: '', move: false, follow: false };
};
const startSignIn = async (s: Session, id: string, isMove: boolean, nonce?: string): Promise<string> => {
  if (isMove && (!s.sync || s.state.status !== 'ready')) throw new SyncError('signed-out', 'sign in before moving the account');
  // Kept with the pending sign-in, since the page may reload before it finishes and forget the move it followed.
  const follow = !isMove && s.state.movedTo !== null;
  const at = await prefixFor(s, id, isMove || follow);
  const next = await syncFor(s, id, at);
  await s.kv.set(K.pending, JSON.stringify({ id, prefix: at, move: isMove, follow }));
  return next.signInUrl(nonce === undefined ? undefined : { nonce });
};

const start = async (s: Session) => {
  await load(s, K.outbox, s.outbox);
  await load(s, K.incoming, s.held);
  await load(s, K.retry, s.retry);
  s.excluded = new Set(JSON.parse((await s.kv.get(K.excluded)) || '[]') as string[]);
  s.missed.clear();
  for (const name of JSON.parse((await s.kv.get(K.missed)) || '[]') as string[]) s.missed.add(name);
  set(s, { excluded: [...s.excluded], unsent: [...s.outbox.keys()], incoming: [...s.held.keys()] });
  await applyIncoming(s);
  const id = await s.kv.get(K.provider);
  if (!id) return;
  s.prefix = (await s.kv.get(K.prefix)) ?? '';
  try {
    s.sync = await syncFor(s, id, s.prefix);
  } catch (e) {
    return fail(s, e);
  }
  set(s, { provider: id, status: await s.sync.status() });
  startTimer(s);
  startForeground(s);
  // Past the wait the app has read its documents, so a pull that lands later is held unless applyLive.
  s.live = true;
  const first = pull(s).catch((e) => fail(s, e));
  await Promise.race([first, new Promise<void>((r) => s.timers.setTimeout(r, s.startupWaitMs))]);
  s.live = false;
};
const finishSignIn = async (s: Session, callbackUrl: string) => {
  const pending = pendingOf(await s.kv.get(K.pending));
  if (!pending) throw new SyncError('sign-in-failed', 'no sign-in was started on this device');
  const next = await syncFor(s, pending.id, pending.prefix);
  await next.finishSignIn(callbackUrl);
  await s.kv.set(K.pending, '');
  if (pending.move) await move(s, pending.id, pending.prefix, next);
  else await join(s, pending.id, pending.prefix, next, pending.follow);
};
const signInWithCode = async (s: Session, provider: string, code: string) => {
  const at = await prefixFor(s, provider, s.state.movedTo !== null);
  const next = await syncFor(s, provider, at);
  await next.signInWithCode(code);
  await join(s, provider, at, next, s.state.movedTo !== null);
};
const moveWithCode = async (s: Session, provider: string, code: string) => {
  if (!s.sync || s.state.status !== 'ready') throw new SyncError('signed-out', 'sign in before moving the account');
  const at = await prefixFor(s, provider, true);
  const next = await syncFor(s, provider, at);
  await next.signInWithCode(code);
  await move(s, provider, at, next);
};
// `keys` is the storage key in full, so the keys can be forgotten from this device alone once the app no longer
// configures the provider that would name it.
type Kept = { id: string; prefix: string; keys?: string };
// The storages whose keys a keep-keys sign-out left on the device, so a later sign-out can still delete them.
const keptOf = async (s: Session): Promise<Kept[]> => {
  try {
    const list = JSON.parse((await s.kv.get(K.kept)) || '[]') as unknown;
    return Array.isArray(list) ? list.filter((k): k is Kept => !!k && typeof (k as Kept).id === 'string' && typeof (k as Kept).prefix === 'string' && ['string', 'undefined'].includes(typeof (k as Kept).keys)) : [];
  } catch {
    return [];
  }
};
const saveKept = (s: Session, list: Kept[]) => s.kv.set(K.kept, list.length ? JSON.stringify(list) : '');
// A default sign-out also takes the keys an earlier keep-keys sign-out left, so signing out while signed out is how an
// app erases them. One that cannot be reached stays listed and the first failure is thrown after the rest.
const forgetKept = async (s: Session) => {
  let failure: unknown;
  const left: Kept[] = [];
  for (const k of await keptOf(s)) {
    try {
      await (await keptSync(s, k)).signOut();
    } catch (e) {
      left.push(k);
      failure ??= e;
    }
  }
  await saveKept(s, left);
  if (failure !== undefined) throw failure;
};
// Kept keys are on this device: forgetting them reads the `kv` and the key store and sends nothing, so a provider the
// app no longer configures is stood in for by one that refuses every request.
const keptSync = async (s: Session, k: Kept): Promise<Sync> => {
  try {
    return await syncFor(s, k.id, k.prefix);
  } catch (e) {
    if (!k.keys) throw e;
    const refuse = async (): Promise<never> => Promise.reject(new SyncError('sign-in-failed', `no ${k.id} provider is configured`));
    const provider: SyncProvider = { id: k.id, oauth: { authorizeUrl: 'about:blank', tokenUrl: 'about:blank', clientId: '' }, list: refuse, read: refuse, write: refuse, remove: refuse };
    return createSync({ ...s.options.sync, now: s.options.sync.now ?? s.now, provider, kv: s.kv, prefix: k.keys });
  }
};
const signOut = async (s: Session, keepKeys: boolean) => {
  stopTimers(s);
  const was = s.sync;
  const wasKeys = await inUse(s).catch(() => null);
  s.sync = null;
  const wasId = (await s.kv.get(K.provider)) ?? '';
  const wasPrefix = s.prefix;
  await was?.signOut({ keepKeys });
  if (keepKeys && was && wasId) await saveKept(s, [...(await keptOf(s)).filter((k) => k.id !== wasId || k.prefix !== wasPrefix), { id: wasId, prefix: wasPrefix, ...(wasKeys ? { keys: wasKeys } : {}) }]);
  await s.kv.set(K.provider, '');
  await s.kv.set(K.prefix, '');
  // A sign-in started before signing out must not finish after it.
  await s.kv.set(K.pending, '');
  s.prefix = '';
  s.outbox.clear();
  s.held.clear();
  s.missed.clear();
  s.retry.clear();
  await save(s, K.retry, s.retry);
  await save(s, K.outbox, s.outbox);
  await save(s, K.incoming, s.held);
  await saveMissed(s);
  // Reported only once it is true: an app that signs in again on this change must find nothing left to clear.
  try {
    if (!keepKeys) await forgetKept(s);
  } finally {
    set(s, { provider: null, status: 'signed-out', lastSyncedAt: null, error: null, movedTo: null });
  }
};
const changed = async (s: Session, doc: SyncPushDoc) => {
  if (s.state.status !== 'ready' || !s.sync || s.excluded.has(doc.name)) return;
  // The edit time is when the app changed it, not when the delayed push runs.
  const saved = enqueue(s, { ...doc, updatedAt: doc.updatedAt ?? s.now() });
  cancel(s, doc.name);
  s.timersByName.set(
    doc.name,
    s.timers.setTimeout(() => {
      s.timersByName.delete(doc.name);
      void flush(s).then(
        () => synced(s),
        (e) => fail(s, e),
      );
    }, s.pushDelayMs),
  );
  await saved;
};
const removed = async (s: Session, name: string) => {
  cancel(s, name);
  if (s.outbox.delete(name)) await save(s, K.outbox, s.outbox);
  if (s.held.delete(name)) await save(s, K.incoming, s.held);
  if (!s.sync || s.state.status !== 'ready' || s.excluded.has(name)) return;
  try {
    await (s.sync as Sync).remove(name);
    synced(s);
  } catch (e) {
    fail(s, e);
    throw e;
  }
};
const exclude = async (s: Session, names: readonly string[]) => {
  const next = new Set(names);
  const returning = [...s.excluded].filter((n) => !next.has(n));
  s.excluded = next;
  await s.kv.set(K.excluded, next.size ? JSON.stringify([...next]) : '');
  set(s, { excluded: [...next] });
  for (const name of next) {
    cancel(s, name);
    s.outbox.delete(name);
    s.held.delete(name);
  }
  await save(s, K.outbox, s.outbox);
  await save(s, K.incoming, s.held);
  if (!s.sync || returning.length === 0) return;
  // A name the account changed while excluded stays in `missed`, so its push below is settled as a conflict.
  for (const doc of await s.host.localDocs()) if (returning.includes(doc.name) && !s.outbox.has(doc.name)) enqueue(s, doc);
  await flush(s).then(
    () => synced(s),
    (e) => fail(s, e),
  );
};
const setForeground = (s: Session, next: boolean) => {
  s.foreground = next;
  stopForeground(s);
  if (!next || !s.sync || s.state.status !== 'ready') return;
  // The watch takes its cursor before the pull lists the folder, so nothing lands unseen between the two.
  startForeground(s);
  background(s);
};

/**
 * Creates a sync session. It needs no DOM: the app calls {@link SyncSession.pullNow} on focus itself.
 * @public
 */
export function createSyncSession(options: SyncSessionOptions): SyncSession {
  const { kv, host, applyLive = true, pushDelayMs = 1500, pullEveryMs = 60_000, foregroundPullEveryMs = 15_000, startupWaitMs = 4000 } = options;
  const s: Session = {
    options,
    kv,
    host,
    applyLive,
    pushDelayMs,
    pullEveryMs,
    foregroundPullEveryMs,
    startupWaitMs,
    timers: options.timers ?? NATIVE_TIMERS,
    now: options.now ?? Date.now,
    state: { provider: null, status: 'signed-out', busy: false, lastSyncedAt: null, error: null, incoming: [], unsent: [], excluded: [], movedTo: null, moving: null },
    sync: null,
    interval: null,
    foreground: false,
    watching: null,
    fastInterval: null,
    live: false,
    moving: false,
    outbox: new Map(),
    held: new Map(),
    excluded: new Set(),
    missed: new Set(),
    retry: new Map(),
    timersByName: new Map(),
    listeners: new Set(),
    writing: Promise.resolve(),
    prefix: '',
  };
  return {
    get: () => s.state,
    subscribe(listener) {
      s.listeners.add(listener);
      return () => s.listeners.delete(listener);
    },
    start: () => start(s),
    signInUrl: (provider, options) => startSignIn(s, provider, false, options?.nonce),
    identity: async () => (s.sync && s.state.status === 'ready' ? s.sync.identity() : null),
    moveUrl: (provider) => startSignIn(s, provider, true),
    finishSignIn: (callbackUrl) => busy(s, () => finishSignIn(s, callbackUrl)),
    signInWithCode: (provider, code) => busy(s, () => signInWithCode(s, provider, code)),
    moveWithCode: (provider, code) => busy(s, () => moveWithCode(s, provider, code)),
    signOut: (options) => busy(s, () => signOut(s, options?.keepKeys === true)),
    changed: (doc) => changed(s, doc),
    removed: (name) => removed(s, name),
    pullNow: () => busy(s, () => pull(s)),
    applyIncoming: () => applyIncoming(s),
    exclude: (names) => exclude(s, names),
    setForeground: (next) => setForeground(s, next),
    sync: () => s.sync,
    stop: () => stopTimers(s),
  };
}
