/** Pool settings shared by every device, sealed on each drive, and balancing on a timer. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, autoBalance, memorySyncProvider, pool, poolFromSettings, readPoolSettings } from '../src/index.js';
import type { SyncPool, SyncPoolSettings, SyncProvider, SyncTimers } from '../src/index.js';

const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const key = new Uint8Array(32).fill(7);
const drive = (id: string) => Object.assign(memorySyncProvider(), { id });
type Drive = ReturnType<typeof drive>;
const signedIn = (d: Drive) => ({ provider: d as SyncProvider, token: async () => 't' });
const settings = (updatedAt: number, copies = 1): SyncPoolSettings => ({
  drives: [
    { id: 'home', provider: 'home', limitBytes: 1000 },
    { id: 'dropbox', provider: 'dropbox', limitBytes: 2000, maxFileBytes: 500 },
    { id: 'google', provider: 'google-drive', limitBytes: 3000, balancing: false },
  ],
  copies,
  balanceEveryMs: 3_600_000,
  updatedAt,
});

test('settings saved by one device are read, sealed, from any one drive by another', async () => {
  const [a, b, c] = [drive('home'), drive('dropbox'), drive('google')];
  const p = poolFromSettings(settings(1), (d) => signedIn({ home: a, dropbox: b, google: c }[d.id] as Drive));
  assert.equal(await p.saveSettings(key, settings(1)), 3);
  for (const d of [a, b, c]) {
    const raw = d.files.get('pool/settings.sealed');
    assert.ok(raw && !new TextDecoder().decode(raw.bytes).includes('dropbox'), 'sealed');
  }
  assert.deepEqual(await readPoolSettings([signedIn(c)], key), settings(1));
  await assert.rejects(readPoolSettings([signedIn(c)], new Uint8Array(32)), isCode('unreadable'));
  assert.equal(await readPoolSettings([signedIn(drive('empty'))], key), null);
});

test('of two copies of the settings the later wins, and saving older settings over newer ones is refused', async () => {
  const [a, b, c] = [drive('home'), drive('dropbox'), drive('google')];
  const all = { home: a, dropbox: b, google: c } as Record<string, Drive>;
  const p = poolFromSettings(settings(1), (d) => signedIn(all[d.id] as Drive));
  await p.saveSettings(key, settings(5, 2));
  const onlyHome = poolFromSettings(settings(1), (d) => (d.id === 'home' ? signedIn(a) : undefined));
  await assert.rejects(onlyHome.saveSettings(key, settings(3)), isCode('conflict'));
  assert.equal((await readPoolSettings([signedIn(a)], key))?.copies, 2);
  await onlyHome.saveSettings(key, settings(9, 3));
  assert.equal((await readPoolSettings([signedIn(b), signedIn(a)], key))?.updatedAt, 9);
});

test('a drive this device has not signed in to stays in the pool, offline, and takes nothing new', async () => {
  const [a, b] = [drive('home'), drive('dropbox')];
  const p = poolFromSettings(settings(1), (d) => (d.id === 'google' ? undefined : signedIn(d.id === 'home' ? a : b)), { });
  await p.list('t');
  const google = p.status().drives[2];
  assert.equal(google?.online, false);
  assert.equal(google?.provider, 'google-drive');
  assert.ok(isCode('signed-out')(google?.error));
  await p.write('t', 'doc', new Uint8Array(600), null, 1);
  assert.ok(a.files.has('doc'), 'too big for dropbox, google not signed in: home takes it');
});

test('autoBalance balances on its timer, skips quietly while another device balances, and stops', async () => {
  const a = drive('home');
  const p = pool({ drives: [{ provider: a, token: async () => 't', limitBytes: 1000 }] });
  let tick: (() => void) | undefined;
  let cleared = false;
  const timers: SyncTimers = {
    setTimeout: () => 0,
    clearTimeout: () => undefined,
    setInterval: (run) => {
      tick = run;
      return 1;
    },
    clearInterval: () => {
      cleared = true;
    },
  };
  const results: unknown[] = [];
  const errors: unknown[] = [];
  const auto = autoBalance(p, { device: 'Mac', everyMs: 60_000, timers, onResult: (r) => results.push(r), onError: (e) => errors.push(e) });
  tick?.();
  await auto.runNow();
  assert.equal(results.length, 1);
  await a.write('t', 'pool/lease.json', new TextEncoder().encode(JSON.stringify({ device: 'PC', until: Date.now() + 60_000 })), null, 1);
  await auto.runNow();
  assert.deepEqual([results.length, errors.length], [1, 0]);
  auto.stop();
  assert.ok(cleared);
  assert.throws(() => autoBalance(p, { device: 'Mac', everyMs: 1000 }), TypeError);
});

test('stopping autoBalance aborts the run in progress and reports nothing after', async () => {
  let seen: AbortSignal | undefined;
  let release: () => void = () => undefined;
  const stub = {
    balance: ({ signal }: { signal?: AbortSignal }) =>
      new Promise((_, reject) => {
        seen = signal;
        release = () => reject(new Error('aborted'));
      }),
  } as unknown as SyncPool;
  const timers: SyncTimers = { setTimeout: () => 0, clearTimeout: () => undefined, setInterval: () => 1, clearInterval: () => undefined };
  const reported: unknown[] = [];
  const auto = autoBalance(stub, { device: 'Mac', everyMs: 60_000, timers, onResult: (r) => reported.push(r), onError: (e) => reported.push(e) });
  const run = auto.runNow();
  assert.equal(auto.runNow(), run, 'a second call joins the run going');
  auto.stop();
  assert.equal(seen?.aborted, true);
  release();
  await run;
  assert.deepEqual(reported, []);
  await auto.runNow();
  assert.deepEqual(reported, [], 'nothing runs once stopped');
});

/** Seals any JSON the way the settings are sealed, so a payload that opens but is malformed can be tried. */
async function sealRaw(value: unknown): Promise<Uint8Array<ArrayBuffer>> {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', key, 'HKDF', false, ['deriveKey']);
  const k = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: enc.encode('keepwell pool settings v1') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode('pool/settings.sealed') }, k, enc.encode(JSON.stringify(value))));
  const out = new Uint8Array(12 + body.length);
  out.set(iv);
  out.set(body, 12);
  return out;
}

test('settings that open but are malformed are unreadable, never a crash or a pool that cannot work', async () => {
  const good = { format: 1, ...settings(1) };
  const bad: unknown[] = [
    null,
    [],
    { ...good, drives: [null] },
    { ...good, drives: [...good.drives, null] },
    { ...good, copies: 0 },
    { ...good, copies: 1.5 },
    { ...good, drives: [good.drives[0], good.drives[0]] },
    { ...good, drives: [{ ...good.drives[0], balancing: 'yes' }] },
    { ...good, drives: [{ ...good.drives[0], removing: 1 }] },
    { ...good, format: 0 },
  ];
  for (const value of bad) {
    const d = drive('home');
    await d.write('t', 'pool/settings.sealed', await sealRaw(value), null, 1);
    await assert.rejects(readPoolSettings([signedIn(d)], key), isCode('unreadable'), JSON.stringify(value));
  }
  // A format above the one this build reads was saved by a newer keepwell, which is not damage.
  const newer = drive('home');
  await newer.write('t', 'pool/settings.sealed', await sealRaw({ ...good, format: 2 }), null, 1);
  await assert.rejects(readPoolSettings([signedIn(newer)], key), isCode('update-needed'));
  const d = drive('home');
  await d.write('t', 'pool/settings.sealed', await sealRaw(good), null, 1);
  assert.deepEqual(await readPoolSettings([signedIn(d)], key), settings(1), 'the control opens');
});

test('a copies rule by size is kept in the settings and builds the same pool', async () => {
  const [a, b, c] = [drive('home'), drive('dropbox'), drive('google')];
  const all = { home: a, dropbox: b, google: c } as Record<string, Drive>;
  const rule = { ...settings(4), copies: { smallCopies: 3, largeCopies: 1, largeFromBytes: 1_000_000 } };
  const p = poolFromSettings(rule, (d) => signedIn(all[d.id] as Drive));
  await p.saveSettings(key, rule);
  const read = await readPoolSettings([signedIn(b)], key);
  assert.deepEqual(read, rule);
  assert.deepEqual(poolFromSettings(read as SyncPoolSettings, (d) => signedIn(all[d.id] as Drive)).status().copiesBySize, rule.copies);
  const d = drive('home');
  await d.write('t', 'pool/settings.sealed', await sealRaw({ format: 1, ...settings(1), copies: { smallCopies: 0, largeCopies: 1, largeFromBytes: 5 } }), null, 1);
  await assert.rejects(readPoolSettings([signedIn(d)], key), isCode('unreadable'));
});
