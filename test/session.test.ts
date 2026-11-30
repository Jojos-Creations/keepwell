/** The sync session: timed pushes and pulls, the join rule, held changes, and selective sync. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSyncSession, memorySyncProvider } from '../src/index.js';
import type { SyncDoc, SyncKv, SyncProvider, SyncPushDoc, SyncSessionOptions, SyncTimers } from '../src/index.js';

const memoryKv = (): SyncKv & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;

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
  const settle = () => new Promise((r) => setTimeout(r, 5));
  return {
    timers,
    pending: () => due.size,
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

/** Waits until `done` holds, polling the real event loop; gives up after about ten seconds so a real failure still fails. */
const until = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 2000 && !done(); i++) await new Promise((r) => setTimeout(r, 5));
};

/** One app on one device: its documents in a map, and a session over `provider`. */
function app(provider: SyncProvider, extra: Partial<SyncSessionOptions> = {}, kv = memoryKv()) {
  const docs = new Map<string, string>();
  const applied: SyncDoc[] = [];
  const clock = fakeTimers();
  const session = createSyncSession({
    kv,
    providers: { memory: () => provider, missing: () => null },
    sync: { redirectUri: 'https://app.example/cb', fetch: tokenFetch },
    host: {
      localDocs: async () => [...docs].map(([name, text]): SyncPushDoc => ({ name, text, updatedAt: 1_000_000 })),
      apply: async (d) => {
        applied.push(d);
        if (d.deleted) docs.delete(d.name);
        else docs.set(d.name, d.text);
      },
    },
    timers: clock.timers,
    now: () => 100_000_000,
    startupWaitMs: 100,
    ...extra,
  });
  const signIn = async () => {
    const url = new URL(await session.signInUrl('memory'));
    await session.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  };
  return { session, docs, applied, clock, signIn, kv };
}

const text = (provider: ReturnType<typeof memorySyncProvider>, file: string): string => Buffer.from(provider.files.get(file)?.bytes ?? new Uint8Array()).toString();
const docFiles = (provider: ReturnType<typeof memorySyncProvider>) => [...provider.files.keys()].filter((f) => !f.includes('/')).sort();

/** A provider whose document writes fail while `down.on` is set, as an outage would. */
function flaky(base: ReturnType<typeof memorySyncProvider>) {
  const down = { on: false };
  const provider: SyncProvider = { ...base, write(token, name, bytes, ifRev, at) {
      if (down.on && !name.includes('/')) return Promise.reject(new SyncError('http', 'unavailable', 503));
      return base.write(token, name, bytes, ifRev, at);
    },
  };
  return { provider, down };
}
const copies = (provider: ReturnType<typeof memorySyncProvider>, name: string) =>
  [...provider.files.keys()].filter((f) => f.startsWith(`${encodeURIComponent(name).replace(/[A-Z*._]/g, (m) => `%${m.charCodeAt(0).toString(16).toUpperCase()}`)}%20(conflicted`)).map((f) => text(provider, f));

test('a device that never signs in runs no timer and stays signed out', async () => {
  const a = app(memorySyncProvider());
  await a.session.start();
  assert.equal(a.session.get().status, 'signed-out');
  assert.equal(a.clock.pending(), 0);
});

test('signing out cancels a sign-in that was started and not finished', async () => {
  const a = app(memorySyncProvider());
  const url = new URL(await a.session.signInUrl('memory'));
  await a.session.signOut();
  await assert.rejects(a.session.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`), (e: unknown) => e instanceof SyncError && e.code === 'sign-in-failed');
  assert.equal(a.session.get().status, 'signed-out');
  assert.equal(a.session.sync(), null);
});

test('a sign-in whose code the provider refuses leaves the session signed in as it was', async () => {
  let refuse = false;
  const fetchFn = (async () => (refuse ? Response.json({ error: 'invalid_grant' }, { status: 400 }) : Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 }))) as typeof fetch;
  const a = app(memorySyncProvider(), { sync: { redirectUri: 'https://app.example/cb', fetch: fetchFn } });
  await a.signIn();
  refuse = true;
  const url = new URL(await a.session.signInUrl('memory'));
  await assert.rejects(a.session.finishSignIn(`https://app.example/cb?code=late&state=${url.searchParams.get('state')}`), (e: unknown) => e instanceof SyncError && e.code === 'sign-in-failed');
  assert.equal(a.session.get().status, 'ready');
  assert.equal(await a.session.sync()?.status(), 'ready');
});

test('the first device fills an empty account; a joining device keeps both sides', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  a.docs.set('notes', 'from a');
  await a.signIn();
  assert.equal(text(provider, 'notes'), 'from a');
  assert.equal(a.session.get().status, 'ready');
  assert.equal(a.session.get().provider, 'memory');

  const b = app(provider);
  b.docs.set('notes', 'from b');
  b.docs.set('todo', 'only b');
  await b.signIn();
  // Same edit time on both sides: the joining push wins the tie, and a's edit is kept as a copy.
  assert.equal(text(provider, 'notes'), 'from b');
  assert.equal(text(provider, 'todo'), 'only b');
  assert.equal(docFiles(provider).length, 3, 'notes, todo and one conflict copy');
  assert.ok([...b.docs.keys()].some((n) => n.startsWith('notes (conflicted copy')), 'b applied the copy it pulled');
  assert.equal(b.docs.get('notes'), 'from b');
});

test('quick successive changes push once, with the last content and the time of that change', async () => {
  const base = memorySyncProvider();
  const writes: string[] = [];
  const provider: SyncProvider = { ...base, write(token, name, bytes, ifRev, at) {
      if (!name.includes('/')) writes.push(Buffer.from(bytes).toString());
      return base.write(token, name, bytes, ifRev, at);
    },
  };
  let now = 10_000_000;
  const a = app(provider, { now: () => now });
  await a.signIn();
  a.session.changed({ name: 'doc', text: 'one' });
  await a.clock.advance(500);
  a.session.changed({ name: 'doc', text: 'two' });
  now = 10_400_000;
  a.session.changed({ name: 'doc', text: 'three' });
  await a.clock.advance(1499);
  assert.deepEqual(writes, [], 'nothing pushed inside the quiet time');
  now = 99_000_000;
  await a.clock.advance(1);
  assert.deepEqual(writes, ['three']);
  assert.equal(base.files.get('doc')?.modifiedAt, 10_400_000);
  assert.equal(a.session.get().lastSyncedAt, 99_000_000);
});

test('background pulls apply another device\'s change live by default', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  const b = app(provider);
  await a.signIn();
  await b.signIn();
  a.session.changed({ name: 'doc', text: 'hello' });
  await a.clock.advance(1500);
  await b.clock.advance(59_999);
  assert.equal(b.docs.has('doc'), false);
  await b.clock.advance(1);
  assert.equal(b.docs.get('doc'), 'hello');
});

test('with applyLive off, changes pulled after startup wait for applyIncoming, and survive a restart', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  await a.signIn();
  const kv = memoryKv();
  const b = app(provider, { applyLive: false }, kv);
  await b.signIn();
  await b.session.start();
  a.session.changed({ name: 'doc', text: 'v1' });
  await a.clock.advance(1500);
  await b.session.pullNow();
  assert.equal(b.docs.has('doc'), false);
  assert.deepEqual(b.session.get().incoming, ['doc']);
  // A reload: a new session over the same store applies the held change before its own pull.
  const restarted = app(provider, { applyLive: false }, kv);
  await restarted.session.start();
  assert.equal(restarted.docs.get('doc'), 'v1');
  assert.deepEqual(restarted.session.get().incoming, []);
});

test('a local edit drops the held copy it replaces', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  await a.signIn();
  const b = app(provider, { applyLive: false });
  await b.signIn();
  a.session.changed({ name: 'doc', text: 'theirs' });
  await a.clock.advance(1500);
  await b.session.pullNow();
  assert.deepEqual(b.session.get().incoming, ['doc']);
  b.session.changed({ name: 'doc', text: 'mine', updatedAt: 100_001_000 });
  await b.clock.advance(1500);
  assert.deepEqual(b.session.get().incoming, []);
  assert.equal(text(provider, 'doc'), 'mine');
  assert.deepEqual(copies(provider, 'doc'), ['theirs'], 'the held change it replaced is kept as a copy');
});

test('startup applies a pull that lands within the wait, and holds one that lands after it', async () => {
  for (const [delay, appliedAtStart] of [[10, true], [300, false]] as const) {
    const base = memorySyncProvider();
    const a = app(base);
    await a.signIn();
    a.session.changed({ name: 'doc', text: 'x' });
    await a.clock.advance(1500);
    let slow = false;
    const provider: SyncProvider = { ...base, async list(token) {
        if (slow) await new Promise((r) => setTimeout(r, delay));
        return base.list(token);
      },
    };
    const kv = memoryKv();
    const b = app(provider, { applyLive: false, startupWaitMs: 50 }, kv);
    await b.signIn();
    b.docs.clear();
    await kv.set('sync:memory:revs', '');
    await kv.set('sync:memory:hashes', '');
    slow = true;
    // The wait runs on real time here, so the fake timers drive only the race's timeout.
    const restarted = app(provider, { applyLive: false, startupWaitMs: 50, timers: { ...b.clock.timers, setTimeout: (run, ms) => setTimeout(run, ms) } }, kv);
    await restarted.session.start();
    assert.equal(restarted.docs.has('doc'), appliedAtStart, `pull taking ${delay} ms`);
    await new Promise((r) => setTimeout(r, delay + 20));
    assert.deepEqual(restarted.session.get().incoming, appliedAtStart ? [] : ['doc']);
  }
});

test('excluded names are neither pushed nor applied', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  const b = app(provider);
  await a.signIn();
  await b.signIn();
  await a.session.exclude(['private']);
  a.session.changed({ name: 'private', text: 'stays here' });
  await a.clock.advance(1500);
  assert.equal(provider.files.has('private'), false);
  await b.session.exclude(['shared-off']);
  a.session.changed({ name: 'shared-off', text: 'x' });
  await a.clock.advance(1500);
  await b.session.pullNow();
  assert.equal(b.docs.has('shared-off'), false);
  assert.deepEqual(b.session.get().excluded, ['shared-off']);
});

test('a delete reaches the other device as a deleted document', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  const b = app(provider);
  a.docs.set('doc', 'x');
  await a.signIn();
  await b.signIn();
  assert.equal(b.docs.get('doc'), 'x');
  await a.session.removed('doc');
  await b.session.pullNow();
  assert.equal(b.docs.has('doc'), false);
  assert.equal(b.applied.at(-1)?.deleted, true);
});

test('a failure is reported by code and cleared by the next success', async () => {
  const base = memorySyncProvider();
  let broken = false;
  const provider: SyncProvider = { ...base, list: (token) => (broken ? Promise.reject(new SyncError('http', 'down', 503)) : base.list(token)) };
  const a = app(provider);
  await a.signIn();
  broken = true;
  await assert.rejects(a.session.pullNow());
  assert.equal(a.session.get().error, 'http');
  broken = false;
  await a.session.pullNow();
  assert.equal(a.session.get().error, null);
});

test('signing out stops the timers and forgets the sign-in and held changes', async () => {
  const provider = memorySyncProvider();
  const a = app(provider, { applyLive: false });
  await a.signIn();
  a.session.changed({ name: 'doc', text: 'queued' });
  assert.ok(a.clock.pending() > 0);
  await a.session.signOut();
  assert.equal(a.clock.pending(), 0);
  assert.equal(a.session.get().status, 'signed-out');
  assert.equal(a.session.get().provider, null);
  await a.clock.advance(5000);
  assert.equal(provider.files.has('doc'), false, 'a queued push is dropped');
  const restarted = app(provider, {}, a.kv);
  await restarted.session.start();
  assert.equal(restarted.session.get().status, 'signed-out', 'and stays signed out on the next start');
  assert.equal(restarted.session.get().provider, null);
});

test('a provider the app has not configured fails sign-in', async () => {
  const a = app(memorySyncProvider());
  await assert.rejects(a.session.signInUrl('missing'), (e: unknown) => e instanceof SyncError && e.code === 'sign-in-failed');
});

test('a held delete is applied as a delete after a restart', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  a.docs.set('doc', 'x');
  await a.signIn();
  const kv = memoryKv();
  const b = app(provider, { applyLive: false }, kv);
  await b.signIn();
  await a.session.removed('doc');
  await b.session.pullNow();
  assert.deepEqual(b.session.get().incoming, ['doc']);
  const restarted = app(provider, { applyLive: false }, kv);
  restarted.docs.set('doc', 'x');
  await restarted.session.start();
  assert.equal(restarted.docs.has('doc'), false);
  assert.equal(restarted.applied[0]?.deleted, true);
});

test('a newer edit that a push runs into is applied', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  const b = app(provider);
  a.docs.set('doc', 'base');
  await a.signIn();
  await b.signIn();
  a.session.changed({ name: 'doc', text: 'a newer', updatedAt: 9_000_000 });
  await a.clock.advance(1500);
  b.session.changed({ name: 'doc', text: 'b older', updatedAt: 8_000_000 });
  await b.clock.advance(1500);
  assert.equal(b.docs.get('doc'), 'a newer');
});

test('a pull inside the push delay pushes the waiting change first, so a newer remote edit is not overwritten', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  const b = app(provider);
  a.docs.set('x', 'base');
  await a.signIn();
  await b.signIn();
  a.session.changed({ name: 'x', text: 'A-edit', updatedAt: 20_000_000 });
  b.session.changed({ name: 'x', text: 'B-edit', updatedAt: 30_000_000 });
  await b.clock.advance(1500);
  await a.session.pullNow();
  await a.clock.advance(1500);
  assert.equal(text(provider, 'x'), 'B-edit');
  assert.equal(a.docs.get('x'), 'B-edit', 'the device shows what the account holds');
  assert.deepEqual(copies(provider, 'x'), ['A-edit']);
  assert.deepEqual(a.session.get().unsent, []);
});

test('a change pulled while a local one waits is not applied, and the two settle as a conflict', async () => {
  const base = memorySyncProvider();
  const { provider, down } = flaky(base);
  const a = app(provider);
  const b = app(base);
  a.docs.set('x', 'base');
  await a.signIn();
  await b.signIn();
  b.session.changed({ name: 'x', text: 'B-edit', updatedAt: 20_000_000 });
  await b.clock.advance(1500);
  a.session.changed({ name: 'x', text: 'A-edit', updatedAt: 30_000_000 });
  down.on = true;
  await assert.rejects(a.session.pullNow());
  assert.equal(a.docs.get('x'), 'base', 'nothing pulled while the change could not go');
  assert.deepEqual(a.session.get().unsent, ['x']);
  down.on = false;
  await a.session.pullNow();
  assert.equal(text(base, 'x'), 'A-edit');
  assert.deepEqual(copies(base, 'x'), ['B-edit']);
});

test('a held change replaced by a local one whose push fails is still kept as a copy', async () => {
  const base = memorySyncProvider();
  const { provider, down } = flaky(base);
  const a = app(provider, { applyLive: false });
  const b = app(base);
  a.docs.set('x', 'base');
  await a.signIn();
  await b.signIn();
  b.session.changed({ name: 'x', text: 'B-edit', updatedAt: 20_000_000 });
  await b.clock.advance(1500);
  await a.session.pullNow();
  assert.deepEqual(a.session.get().incoming, ['x']);
  down.on = true;
  a.session.changed({ name: 'x', text: 'A-edit', updatedAt: 30_000_000 });
  await a.clock.advance(1500);
  assert.equal(text(base, 'x'), 'B-edit');
  down.on = false;
  a.session.changed({ name: 'x', text: 'A-edit2', updatedAt: 40_000_000 });
  await a.clock.advance(1500);
  assert.equal(text(base, 'x'), 'A-edit2');
  assert.deepEqual(copies(base, 'x'), ['B-edit']);
});

test('after a restart inside the push delay, a held change does not replace the newer local one', async () => {
  const provider = memorySyncProvider();
  const kv = memoryKv();
  const a = app(provider, { applyLive: false }, kv);
  const b = app(provider);
  a.docs.set('x', 'base');
  await a.signIn();
  await b.signIn();
  b.session.changed({ name: 'x', text: 'B-edit', updatedAt: 20_000_000 });
  await b.clock.advance(1500);
  await a.session.pullNow();
  await a.session.changed({ name: 'x', text: 'A-edit', updatedAt: 30_000_000 });
  a.session.stop();
  const restarted = app(provider, { applyLive: false }, kv);
  restarted.docs.set('x', 'A-edit');
  await restarted.session.start();
  assert.equal(restarted.docs.get('x'), 'A-edit');
  assert.equal(text(provider, 'x'), 'A-edit');
  assert.deepEqual(copies(provider, 'x'), ['B-edit']);
  assert.deepEqual(restarted.session.get().incoming, []);
});

test('excluding a name cancels its waiting change, and removing an excluded name deletes nothing remotely', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  a.docs.set('x', 'shared');
  await a.signIn();
  a.session.changed({ name: 'y', text: 'about to be private' });
  await a.session.exclude(['y', 'x']);
  await a.clock.advance(1500);
  await a.session.pullNow();
  assert.equal(provider.files.has('y'), false);
  assert.deepEqual(a.session.get().unsent, []);
  await a.session.removed('x');
  assert.equal(text(provider, 'x'), 'shared', 'a local-only delete stays local');
});

test('a name taken off the excluded list goes back as a change, keeping the edit the account got meanwhile', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  const b = app(provider);
  a.docs.set('x', 'base');
  await a.signIn();
  await b.signIn();
  await a.session.exclude(['x']);
  a.docs.set('x', 'A-local');
  b.session.changed({ name: 'x', text: 'B-edit', updatedAt: 30_000_000 });
  await b.clock.advance(1500);
  await a.session.pullNow();
  assert.equal(a.docs.get('x'), 'A-local');
  await a.session.exclude([]);
  const kept = [text(provider, 'x'), ...copies(provider, 'x')].sort();
  assert.deepEqual(kept, ['A-local', 'B-edit']);
});

test('a join whose push fails pulls nothing over the unsent document, and settles it once the push goes', async () => {
  const base = memorySyncProvider();
  const first = app(base);
  first.docs.set('x', 'account');
  await first.signIn();
  const { provider, down } = flaky(base);
  const a = app(provider);
  a.docs.set('x', 'A-local');
  down.on = true;
  await assert.rejects(a.signIn());
  assert.equal(a.session.get().status, 'ready', 'the sign-in itself stands');
  assert.deepEqual(a.session.get().unsent, ['x']);
  await a.clock.advance(60_000);
  assert.equal(a.docs.get('x'), 'A-local', 'the background pull did not overwrite it');
  down.on = false;
  await a.clock.advance(60_000);
  // The retried push runs in the background: wait for its effect, not for a length of time.
  await until(() => a.session.get().unsent.length === 0);
  assert.deepEqual([text(base, 'x'), ...copies(base, 'x')].sort(), ['A-local', 'account']);
  assert.deepEqual(a.session.get().unsent, []);
});

test('signing out drops held and unsent changes', async () => {
  const provider = memorySyncProvider();
  const kv = memoryKv();
  const a = app(provider, { applyLive: false }, kv);
  const b = app(provider);
  await a.signIn();
  await b.signIn();
  b.session.changed({ name: 'x', text: 'B' });
  await b.clock.advance(1500);
  await a.session.pullNow();
  a.session.changed({ name: 'y', text: 'unsent' });
  await a.session.signOut();
  assert.deepEqual([a.session.get().incoming, a.session.get().unsent], [[], []]);
  const restarted = app(provider, { applyLive: false }, kv);
  await restarted.session.start();
  assert.deepEqual(restarted.applied, []);
  assert.equal(provider.files.has('y'), false);
});

test('a change made while a pull runs is not overwritten by what that pull brings', async () => {
  const base = memorySyncProvider();
  let during: (() => void) | null = null;
  const provider: SyncProvider = { ...base, list(token) {
      during?.();
      during = null;
      return base.list(token);
    },
  };
  const a = app(provider);
  const b = app(base);
  a.docs.set('x', 'base');
  await a.signIn();
  await b.signIn();
  b.session.changed({ name: 'x', text: 'B-edit', updatedAt: 90_000_000 });
  await b.clock.advance(1500);
  during = () => {
    a.docs.set('x', 'A-edit');
    a.session.changed({ name: 'x', text: 'A-edit', updatedAt: 95_000_000 });
  };
  await a.session.pullNow();
  assert.equal(a.docs.get('x'), 'A-edit', 'the pulled copy did not replace the newer local edit');
  await a.clock.advance(1500);
  assert.equal(text(base, 'x'), 'A-edit');
  assert.deepEqual(copies(base, 'x'), ['B-edit'], 'the account copy it skipped is kept');
});

test('a change made while its earlier version is being pushed is pushed too', async () => {
  const base = memorySyncProvider();
  let during: (() => void) | null = null;
  const provider: SyncProvider = { ...base, write(token, name, bytes, ifRev, at) {
      if (name === 'x') {
        during?.();
        during = null;
      }
      return base.write(token, name, bytes, ifRev, at);
    },
  };
  const a = app(provider);
  await a.signIn();
  during = () => a.session.changed({ name: 'x', text: 'second', updatedAt: 96_000_000 });
  a.session.changed({ name: 'x', text: 'first', updatedAt: 95_000_000 });
  await a.clock.advance(1500);
  assert.deepEqual(a.session.get().unsent, ['x']);
  await a.clock.advance(1500);
  assert.equal(text(base, 'x'), 'second');
  assert.deepEqual(a.session.get().unsent, []);
});

test('a pull whose apply fails returns the documents it did not apply on the next pull', async () => {
  const provider = memorySyncProvider();
  const b = app(provider);
  await b.signIn();
  const a = app(provider);
  await a.signIn();
  b.session.changed({ name: 'x', text: 'B-x', updatedAt: 90_000_000 });
  b.session.changed({ name: 'y', text: 'B-y', updatedAt: 90_000_000 });
  await b.clock.advance(1500);
  let full = true;
  const original = a.docs.set.bind(a.docs);
  a.docs.set = (k: string, v: string) => {
    if (full) throw new Error('disk full');
    return original(k, v);
  };
  await assert.rejects(a.session.pullNow(), /disk full/);
  full = false;
  await a.session.pullNow();
  assert.deepEqual([a.docs.get('x'), a.docs.get('y')], ['B-x', 'B-y']);
  // Saving y now is an edit on top of B's, so it overwrites with no copy.
  a.session.changed({ name: 'y', text: 'A-y', updatedAt: 95_000_000 });
  await a.clock.advance(1500);
  assert.equal(text(provider, 'y'), 'A-y');
  assert.deepEqual(copies(provider, 'y'), []);
});

test('an upload the provider refuses stays waiting without stopping other uploads or pulls', async () => {
  const base = memorySyncProvider();
  const provider: SyncProvider = { ...base, write(token, name, bytes, ifRev, at) {
      if (name === 'huge') return Promise.reject(new SyncError('http', 'too large', 413));
      return base.write(token, name, bytes, ifRev, at);
    },
  };
  const a = app(provider);
  const b = app(base);
  await a.signIn();
  await b.signIn();
  a.session.changed({ name: 'huge', text: 'x'.repeat(10) });
  a.session.changed({ name: 'small', text: 'goes' });
  b.session.changed({ name: 'y', text: 'from b' });
  await b.clock.advance(1500);
  await assert.rejects(a.session.pullNow(), (e: unknown) => e instanceof SyncError && e.status === 413);
  assert.equal(text(base, 'small'), 'goes');
  assert.equal(a.docs.get('y'), 'from b', 'the pull still ran');
  assert.deepEqual(a.session.get().unsent, ['huge']);
  assert.equal(a.session.get().error, 'http');
});

test('a name the engine refuses is dropped from the waiting changes, and the rest still go', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  await a.signIn();
  a.session.changed({ name: 'bad\uD800', text: 'never' });
  a.session.changed({ name: 'fine', text: 'goes' });
  await assert.rejects(a.session.pullNow(), (e: unknown) => e instanceof SyncError && e.code === 'invalid-name');
  assert.deepEqual(a.session.get().unsent, []);
  assert.equal(text(provider, 'fine'), 'goes');
  await a.session.pullNow();
  assert.equal(a.session.get().error, null);
});

test('waiting changes are saved in the order made, however the store orders its writes', async () => {
  const map = new Map<string, string>();
  let first = true;
  const kv: SyncKv & { map: Map<string, string> } = {
    map,
    get: async (k) => map.get(k),
    async set(k, v) {
      // The first outbox write is slow, so a store that does not wait for it would land it last.
      if (k === 'session:outbox' && first) {
        first = false;
        await new Promise((r) => setTimeout(r, 30));
      }
      map.set(k, v);
    },
  };
  const provider = memorySyncProvider();
  const a = app(provider, {}, kv);
  await a.signIn();
  void a.session.changed({ name: 'doc', text: 'one' });
  await a.session.changed({ name: 'doc', text: 'two' });
  const saved = () => (JSON.parse(map.get('session:outbox') ?? '{}') as Record<string, { text: string }>).doc?.text;
  assert.equal(saved(), 'two', 'saved by the time changed resolves');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(saved(), 'two', 'and not replaced by the older write');
});

test('an excluded document the account changed is downloaded once, not on every pull', async () => {
  const base = memorySyncProvider();
  const reads: string[] = [];
  const provider: SyncProvider = { ...base, read(token, name) {
      reads.push(name);
      return base.read(token, name);
    },
  };
  const a = app(provider);
  const b = app(base);
  await a.signIn();
  await b.signIn();
  await a.session.exclude(['x']);
  b.session.changed({ name: 'x', text: 'B' });
  await b.clock.advance(1500);
  for (let i = 0; i < 3; i++) await a.session.pullNow();
  assert.equal(reads.filter((n) => n === 'x').length, 1);
});

test('a delete in a pull whose apply failed still reaches the device', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  const b = app(provider);
  a.docs.set('y', 'old');
  await a.signIn();
  await b.signIn();
  await b.session.removed('y');
  b.session.changed({ name: 'x', text: 'new', updatedAt: 90_000_000 });
  await b.clock.advance(1500);
  let full = true;
  const original = a.docs.set.bind(a.docs);
  a.docs.set = (k: string, v: string) => {
    if (full) throw new Error('disk full');
    return original(k, v);
  };
  await assert.rejects(a.session.pullNow(), /disk full/);
  full = false;
  await a.session.pullNow();
  assert.equal(a.docs.get('x'), 'new');
  assert.equal(a.docs.has('y'), false, 'the delete was not lost');
});

test('documents a failed apply left behind survive a restart', async () => {
  const provider = memorySyncProvider();
  const kv = memoryKv();
  const a = app(provider, {}, kv);
  const b = app(provider);
  await a.signIn();
  await b.signIn();
  b.session.changed({ name: 'x', text: 'new', updatedAt: 90_000_000 });
  await b.clock.advance(1500);
  a.docs.set = () => {
    throw new Error('disk full');
  };
  await assert.rejects(a.session.pullNow());
  const restarted = app(provider, {}, kv);
  await restarted.session.start();
  assert.equal(restarted.docs.get('x'), 'new');
});

test('an excluded name the account changed is settled as a conflict when included again after a restart', async () => {
  const provider = memorySyncProvider();
  const kv = memoryKv();
  const a = app(provider, {}, kv);
  const b = app(provider);
  a.docs.set('x', 'base');
  await a.signIn();
  await b.signIn();
  await a.session.exclude(['x']);
  b.session.changed({ name: 'x', text: 'B-edit', updatedAt: 90_000_000 });
  await b.clock.advance(1500);
  await a.session.pullNow();
  const restarted = app(provider, {}, kv);
  restarted.docs.set('x', 'A-local');
  await restarted.session.start();
  await restarted.session.exclude([]);
  assert.deepEqual([text(provider, 'x'), ...copies(provider, 'x')].sort(), ['A-local', 'B-edit']);
});

test('a busy or failing service stops the uploads for this pull, to be tried again later', async () => {
  for (const status of [429, 503]) {
    const base = memorySyncProvider();
    let refuse = true;
    const provider: SyncProvider = { ...base, write(token, name, bytes, ifRev, at) {
        if (refuse && name === 'a') return Promise.reject(new SyncError('http', 'busy', status));
        return base.write(token, name, bytes, ifRev, at);
      },
    };
    const a = app(provider);
    await a.signIn();
    a.session.changed({ name: 'a', text: '1' });
    a.session.changed({ name: 'b', text: '2' });
    await assert.rejects(a.session.pullNow());
    assert.equal(base.files.has('b'), false, `${status}: the rest wait rather than meet the same answer`);
    refuse = false;
    await a.session.pullNow();
    assert.deepEqual(a.session.get().unsent, [], `${status}: and go on the next try`);
  }
});

test('a change stuck behind a refused upload does not download the account copy on every pull', async () => {
  const base = memorySyncProvider();
  const reads: string[] = [];
  let refuse = false;
  const provider: SyncProvider = {
    ...base,
    read(token, name) {
      reads.push(name);
      return base.read(token, name);
    },
    write(token, name, bytes, ifRev, at) {
      if (refuse && name === 'x') return Promise.reject(new SyncError('http', 'too large', 413));
      return base.write(token, name, bytes, ifRev, at);
    },
  };
  const a = app(provider);
  const b = app(base);
  a.docs.set('x', 'base');
  await a.signIn();
  await b.signIn();
  refuse = true;
  a.session.changed({ name: 'x', text: 'A-stuck', updatedAt: 90_000_000 });
  b.session.changed({ name: 'x', text: 'B-newer', updatedAt: 95_000_000 });
  await b.clock.advance(1500);
  reads.length = 0;
  for (let i = 0; i < 3; i++) await assert.rejects(a.session.pullNow());
  assert.equal(reads.filter((n) => n === 'x').length, 1, 'read once by the pull, then left alone');
  assert.equal(a.docs.get('x'), 'base');
  refuse = false;
  await a.session.pullNow();
  assert.equal(text(base, 'x'), 'B-newer');
  assert.deepEqual(copies(base, 'x'), ['A-stuck']);
  assert.equal(a.docs.get('x'), 'B-newer');
  // Once settled, an edit on top of what A now shows is an ordinary push.
  a.session.changed({ name: 'x', text: 'A-next', updatedAt: 99_000_000 });
  await a.clock.advance(1500);
  assert.equal(text(base, 'x'), 'A-next');
  assert.deepEqual(copies(base, 'x'), ['A-stuck']);
});

test('a pull still running when the device signs out applies nothing', async () => {
  const base = memorySyncProvider();
  let release: () => void = () => {};
  let slow = false;
  const provider: SyncProvider = { ...base, async list(token) {
      if (slow) await new Promise<void>((r) => (release = r));
      return base.list(token);
    },
  };
  const a = app(provider);
  const b = app(base);
  await a.signIn();
  await b.signIn();
  b.session.changed({ name: 'x', text: 'B' });
  await b.clock.advance(1500);
  slow = true;
  const pulling = a.session.pullNow().catch(() => undefined);
  await new Promise((r) => setTimeout(r, 5));
  // Sign-out waits for the engine call in flight, so the pull is released while it waits.
  const signingOut = a.session.signOut();
  release();
  await Promise.all([pulling, signingOut]);
  assert.equal(a.docs.has('x'), false);
  assert.equal(a.session.get().status, 'signed-out');
});

test('a crash while redelivering loses none of the documents being redelivered', async () => {
  const provider = memorySyncProvider();
  const kv = memoryKv();
  const a = app(provider, {}, kv);
  const b = app(provider);
  a.docs.set('y', 'old');
  await a.signIn();
  await b.signIn();
  await b.session.removed('y');
  b.session.changed({ name: 'x', text: 'new', updatedAt: 90_000_000 });
  await b.clock.advance(1500);
  a.docs.set = () => {
    throw new Error('disk full');
  };
  await assert.rejects(a.session.pullNow());
  // The next run hangs in apply, as a process killed mid-apply would.
  const hung = app(provider, { host: { localDocs: async () => [], apply: () => new Promise(() => {}) } }, kv);
  void hung.session.start();
  await new Promise((r) => setTimeout(r, 20));
  const restarted = app(provider, {}, kv);
  restarted.docs.set('y', 'old');
  await restarted.session.start();
  assert.equal(restarted.docs.get('x'), 'new');
  assert.equal(restarted.docs.has('y'), false, 'the delete still arrives');
});

test('signing out drops documents waiting for redelivery', async () => {
  const provider = memorySyncProvider();
  const kv = memoryKv();
  const a = app(provider, {}, kv);
  const b = app(provider);
  await a.signIn();
  await b.signIn();
  b.session.changed({ name: 'x', text: 'new', updatedAt: 90_000_000 });
  await b.clock.advance(1500);
  a.docs.set = () => {
    throw new Error('disk full');
  };
  await assert.rejects(a.session.pullNow());
  await a.session.signOut();
  // Signing in to another account must not hand over what the old one left waiting.
  const other = app(memorySyncProvider(), {}, kv);
  await other.session.start();
  await other.signIn();
  assert.deepEqual(other.applied, []);
});

test('an excluded name included again and then pulled normally is pushed as an ordinary edit', async () => {
  const provider = memorySyncProvider();
  const a = app(provider);
  const b = app(provider);
  await a.signIn();
  await b.signIn();
  await a.session.exclude(['x']);
  b.session.changed({ name: 'x', text: 'B1', updatedAt: 90_000_000 });
  await b.clock.advance(1500);
  await a.session.pullNow();
  await a.session.exclude([]);
  b.session.changed({ name: 'x', text: 'B2', updatedAt: 91_000_000 });
  await b.clock.advance(1500);
  await a.session.pullNow();
  assert.equal(a.docs.get('x'), 'B2');
  a.session.changed({ name: 'x', text: 'A on B2', updatedAt: 92_000_000 });
  await a.clock.advance(1500);
  assert.equal(text(provider, 'x'), 'A on B2');
  assert.deepEqual(copies(provider, 'x'), [], 'no needless copy of what A already had');
});

test('a waiting change that wins its conflict leaves the next edit an ordinary push', async () => {
  const base = memorySyncProvider();
  let refuse = false;
  const provider: SyncProvider = { ...base, write(token, name, bytes, ifRev, at) {
      if (refuse && name === 'x') return Promise.reject(new SyncError('http', 'too large', 413));
      return base.write(token, name, bytes, ifRev, at);
    },
  };
  const a = app(provider);
  const b = app(base);
  a.docs.set('x', 'base');
  await a.signIn();
  await b.signIn();
  refuse = true;
  a.session.changed({ name: 'x', text: 'A-newer', updatedAt: 95_000_000 });
  b.session.changed({ name: 'x', text: 'B-older', updatedAt: 90_000_000 });
  await b.clock.advance(1500);
  await assert.rejects(a.session.pullNow());
  refuse = false;
  await a.session.pullNow();
  assert.equal(text(base, 'x'), 'A-newer');
  assert.deepEqual(copies(base, 'x'), ['B-older']);
  a.session.changed({ name: 'x', text: 'A-next', updatedAt: 96_000_000 });
  await a.clock.advance(1500);
  assert.equal(text(base, 'x'), 'A-next');
  assert.deepEqual(copies(base, 'x'), ['B-older'], 'no copy of A-newer, which A edited on top of');
});

test('a code sign-in joins the account as a page sign-in does, and a page-only provider refuses one', async () => {
  const base = memorySyncProvider();
  const provider: SyncProvider = { ...base, signInWithCode: async (code) => {
      if (code !== 'invite') throw new SyncError('sign-in-failed', 'unknown invite');
      return { access: 'a', refresh: 'r', expiresAt: Number.MAX_SAFE_INTEGER };
    },
  };
  const a = app(provider);
  a.docs.set('notes', 'from a');
  await assert.rejects(a.session.signInWithCode('memory', 'wrong'), (e: unknown) => e instanceof SyncError && e.code === 'sign-in-failed');
  assert.equal(a.session.get().status, 'signed-out');
  await a.session.signInWithCode('memory', 'invite');
  assert.equal(a.session.get().status, 'ready');
  assert.equal(a.session.get().provider, 'memory');
  assert.equal(text(base, 'notes'), 'from a', 'this device\'s documents go to the account it joined');

  const b = app(memorySyncProvider());
  await assert.rejects(b.session.signInWithCode('memory', 'invite'), (e: unknown) => e instanceof SyncError && e.code === 'sign-in-failed');
  assert.equal(b.session.get().status, 'signed-out');
});

test('one failed save to the device does not stop the saves after it', async () => {
  const kv = memoryKv();
  const fail = { on: false };
  const flakyKv: SyncKv & { map: Map<string, string> } = { map: kv.map, get: kv.get, set: (k, v) => (fail.on && k === 'session:outbox' ? Promise.reject(new Error('disk full')) : kv.set(k, v)) };
  const a = app(memorySyncProvider(), {}, flakyKv);
  await a.signIn();
  fail.on = true;
  await assert.rejects(a.session.changed({ name: 'doc', text: 'one' }), /disk full/);
  fail.on = false;
  await a.session.changed({ name: 'doc', text: 'two' });
  assert.match(kv.map.get('session:outbox') ?? '', /two/, 'the next change is saved');
});
