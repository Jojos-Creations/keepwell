/** Watching the folder: the engine's waitForChange, and a session that pulls on each change while in front. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, createSyncSession, memorySyncProvider } from '../src/index.js';
import type { SyncKv, SyncProvider, SyncTimers } from '../src/index.js';

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const settle = () => new Promise((r) => setTimeout(r, 5));

/** A memory provider that can watch: every write or delete moves its version and wakes the waits. */
function watchable(options: { backoffMs?: number } = {}) {
  const base = memorySyncProvider();
  let version = 0;
  const waiting = new Set<() => void>();
  const counts = { cursors: 0, waits: 0 };
  const bump = () => {
    version++;
    for (const wake of [...waiting]) wake();
  };
  const provider: SyncProvider & { files: typeof base.files } = {
    ...base,
    files: base.files,
    async write(token, name, bytes, ifRev, at) {
      const rev = await base.write(token, name, bytes, ifRev, at);
      bump();
      return rev;
    },
    async remove(token, name) {
      await base.remove(token, name);
      bump();
    },
    async changeCursor() {
      counts.cursors++;
      return String(version);
    },
    waitForChange(cursor, signal) {
      counts.waits++;
      return new Promise((resolve, reject) => {
        const answer = { changed: true, backoffMs: options.backoffMs ?? 0 };
        if (cursor !== String(version)) return resolve(answer);
        const wake = () => {
          waiting.delete(wake);
          resolve(answer);
        };
        waiting.add(wake);
        signal?.addEventListener('abort', () => {
          waiting.delete(wake);
          reject(signal.reason);
        }, { once: true });
      });
    },
  };
  return { provider, counts, waiting: () => waiting.size, bump };
}

async function signedIn(provider: SyncProvider) {
  const sync = createSync({ provider, kv: memoryKv(), redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

test('waitForChange resolves true on another device write, and the next call waits again', async () => {
  const { provider, counts } = watchable();
  const a = await signedIn(provider);
  const b = await signedIn(provider);
  const first = a.waitForChange();
  await settle();
  await b.push({ name: 'doc', text: 'hello' });
  assert.equal(await first, true);
  assert.equal(counts.cursors, 2, 'a fresh cursor is taken before it resolves');
  let second: boolean | null | undefined;
  void a.waitForChange().then((r) => {
    second = r;
  });
  await settle();
  assert.equal(second, undefined, 'nothing changed since, so it waits');
  await b.push({ name: 'doc', text: 'again' });
  await settle();
  assert.equal(second, true);
});

test('a change made between the wake and the next call still wakes the next call', async () => {
  const { provider, bump } = watchable();
  const a = await signedIn(provider);
  const first = a.waitForChange();
  await settle();
  bump();
  assert.equal(await first, true);
  bump();
  assert.equal(await a.waitForChange(), true);
});

test('waitForChange is null for a provider that cannot watch, and rejects when aborted', async () => {
  assert.equal(await (await signedIn(memorySyncProvider())).waitForChange(), null);
  const { provider, waiting } = watchable();
  const a = await signedIn(provider);
  const control = new AbortController();
  const waited = a.waitForChange({ signal: control.signal });
  await settle();
  assert.equal(waiting(), 1);
  control.abort(new Error('left'));
  await assert.rejects(waited, /left/);
  assert.equal(waiting(), 0);
});

test('a cursor the service refuses is dropped, and the next call takes a new one', async () => {
  const { provider, counts } = watchable();
  let refuse = true;
  const failing: SyncProvider = { ...provider, waitForChange: (cursor, signal) => (refuse ? Promise.reject(new SyncError('http', 'reset', 409)) : (provider.waitForChange?.(cursor, signal) as ReturnType<NonNullable<SyncProvider['waitForChange']>>)) };
  const a = await signedIn(failing);
  await assert.rejects(a.waitForChange(), (e: unknown) => e instanceof SyncError && e.status === 409);
  refuse = false;
  const next = a.waitForChange();
  await settle();
  assert.equal(counts.cursors, 2);
  await (await signedIn(failing)).push({ name: 'x', text: 'y' });
  assert.equal(await next, true);
});

test('the service backoff is waited out before resolving', async () => {
  const { provider, bump } = watchable({ backoffMs: 40 });
  const a = await signedIn(provider);
  const started = Date.now();
  const waited = a.waitForChange();
  await settle();
  bump();
  assert.equal(await waited, true);
  assert.ok(Date.now() - started >= 40, `${Date.now() - started} ms`);
});

/** Timers that run only when the test advances them. */
function fakeTimers() {
  let t = 0;
  let next = 1;
  const due = new Map<number, { at: number; run: () => void; every?: number }>();
  const add = (job: { at: number; run: () => void; every?: number }) => {
    due.set(next, job);
    return next++;
  };
  const timers: SyncTimers = {
    setTimeout: (run, ms) => add({ at: t + ms, run }),
    clearTimeout: (h) => void due.delete(h as number),
    setInterval: (run, ms) => add({ at: t + ms, run, every: ms }),
    clearInterval: (h) => void due.delete(h as number),
  };
  return {
    timers,
    async advance(ms: number) {
      const end = t + ms;
      for (;;) {
        const [id, job] = [...due].filter(([, j]) => j.at <= end).sort((a, b) => a[1].at - b[1].at)[0] ?? [];
        if (id === undefined || !job) break;
        t = job.at;
        if (job.every) job.at += job.every;
        else due.delete(id);
        job.run();
        await settle();
      }
      t = end;
      await settle();
    },
  };
}

function app(provider: SyncProvider) {
  const docs = new Map<string, string>();
  let pulls = 0;
  const clock = fakeTimers();
  const session = createSyncSession({
    kv: memoryKv(),
    providers: { p: () => provider },
    sync: { redirectUri: 'https://app.example/cb', fetch: tokenFetch },
    host: {
      localDocs: async () => [],
      apply: async (d) => void docs.set(d.name, d.text),
      pulled: () => {
        pulls++;
      },
    },
    timers: clock.timers,
    pullEveryMs: 60_000,
    foregroundPullEveryMs: 10_000,
  });
  const signIn = async () => {
    const url = new URL(await session.signInUrl('p'));
    await session.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  };
  return { session, docs, clock, signIn, pulls: () => pulls };
}

test('in front, a session pulls as soon as another device changes something, and stops watching behind', async () => {
  const { provider, waiting } = watchable();
  const a = app(provider);
  const b = app(provider);
  await a.signIn();
  await b.signIn();
  assert.ok(a.session.sync(), 'the signed-in Sync is reachable for handoff');
  a.session.setForeground(true);
  await settle();
  const before = a.pulls();
  assert.ok(before >= 1, 'coming to the front pulls at once');
  await b.session.changed({ name: 'notes', text: 'from b' });
  await b.clock.advance(1500);
  await settle();
  assert.equal(a.docs.get('notes'), 'from b', 'no timer moved on a, so the change woke it');
  assert.ok(a.pulls() > before, 'the pulled hook ran');
  a.session.setForeground(false);
  await settle();
  assert.equal(waiting(), 0, 'behind, nothing waits on the folder');
});

test('in front with a provider that cannot watch, the session polls fast, and behind it slows down again', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  const b = app(provider);
  await a.signIn();
  await b.signIn();
  a.session.setForeground(true);
  await settle();
  await b.session.changed({ name: 'notes', text: 'one' });
  await b.clock.advance(1500);
  await a.clock.advance(10_000);
  assert.equal(a.docs.get('notes'), 'one', 'polled within the foreground interval');
  a.session.setForeground(false);
  await b.session.changed({ name: 'notes', text: 'two' });
  await b.clock.advance(1500);
  await a.clock.advance(10_000);
  assert.equal(a.docs.get('notes'), 'one', 'behind, the fast poll is gone');
  await a.clock.advance(50_000);
  assert.equal(a.docs.get('notes'), 'two', 'the background pull still runs');
});

test('a session that is stopped or signed out stops watching', async () => {
  const { provider, waiting } = watchable();
  const a = app(provider);
  await a.signIn();
  a.session.setForeground(true);
  await settle();
  assert.equal(waiting(), 1);
  a.session.stop();
  await settle();
  assert.equal(waiting(), 0);
  a.session.setForeground(true);
  await settle();
  await a.session.signOut();
  await settle();
  assert.equal(waiting(), 0);
  assert.equal(a.session.sync(), null);
});

test('a failing watch is reported and retried only after the foreground interval, never in a tight loop', async () => {
  const { provider } = watchable();
  let waits = 0;
  const failing: SyncProvider = { ...provider, waitForChange: () => {
      waits++;
      return Promise.reject(new SyncError('http', 'down', 503));
    },
  };
  const a = app(failing);
  await a.signIn();
  a.session.setForeground(true);
  await settle();
  assert.equal(waits, 1);
  await a.clock.advance(9_999);
  assert.equal(waits, 1, 'still backing off');
  await a.clock.advance(1);
  assert.equal(waits, 2);
  a.session.stop();
});
