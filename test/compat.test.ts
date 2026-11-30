/**
 * Every published keepwell against this tree: an older release and this build share one account, a home computer or a
 * file, in both directions, and what happens is held to a table. A release that changes what an older one sees
 * changes the table in the same pull request, so nothing breaks unrecorded. From `SAFE_SINCE` on, the only outcomes
 * allowed are that it works or that the older side is told to update.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as main from '../src/index.js';
import { folderFiles } from '../src/node.js';
import type { Sync, SyncKv, SyncProvider } from '../src/index.js';
import { tiamatServer } from './tiamatServer.js';

type Keepwell = typeof main;
type Outcome = string;

/** Every release on npm, oldest first. `test/compat.test.ts` fails until a new one is listed here with its row. */
const PUBLISHED = ['0.1.0', '0.2.0', '0.3.0', '0.4.0', '0.4.1', '0.4.2', '0.5.0', '0.6.0', '0.7.0', '0.8.0', '0.9.0', '0.10.0', '0.11.0', '0.12.0', '0.13.0', '0.14.0'] as const;
type Version = (typeof PUBLISHED)[number];
/** The first release whose readers tell a newer format from damage. No release older than it can be held to that. */
const SAFE_SINCE = '0.8.0';

const WORKS = 'works';
/** The release has no such feature. */
const ABSENT = 'absent';

class Absent extends Error {}
class Silent extends Error {}
/** Fails the cell as a wrong result nobody was told about, the worst outcome there is. */
const expectSame = (actual: unknown, expected: unknown, what: string) => {
  try {
    assert.deepEqual(actual, expected);
  } catch {
    throw new Silent(`${what}: got ${JSON.stringify(actual)}`);
  }
};
const need = (owner: object, name: string) => {
  if (typeof (owner as Record<string, unknown>)[name] !== 'function') throw new Absent(name);
};

/** What one direction of a scenario came to: `works`, `absent`, a SyncError code, or `silent: ...` for a wrong result with no error. */
async function outcome(run: () => Promise<void>): Promise<Outcome> {
  try {
    await run();
    return WORKS;
  } catch (e) {
    if (e instanceof Absent) return ABSENT;
    if (e instanceof Silent) return `silent: ${e.message}`;
    // Each release has its own SyncError class, so the name is what they share.
    if (e instanceof Error && e.name === 'SyncError' && typeof (e as { code?: unknown }).code === 'string') {
      const { code, outdated } = e as unknown as { code: string; outdated?: string };
      return code === 'update-needed' ? `${code}, ${outdated}` : code;
    }
    throw e;
  }
}

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 't', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const bytes = (text: string) => new TextEncoder().encode(text);
const str = (b: Uint8Array | null | undefined) => (b ? new TextDecoder().decode(b) : null);
const START = 1_767_225_600_000;

/** A device of release `kw` signed in to `provider`. */
async function device(kw: Keepwell, provider: SyncProvider, clock: { t: number }, fetchFn: typeof fetch = tokenFetch): Promise<Sync> {
  const sync = kw.createSync({ provider, kv: memoryKv(), keyStore: kw.memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: fetchFn, now: () => clock.t });
  const state = new URL(await sync.signInUrl()).searchParams.get('state');
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${state}`);
  return sync;
}

interface Sides {
  /** The published release, and its version. */
  readonly old: Keepwell;
  readonly version: Version;
  readonly clock: { t: number };
  readonly after: (fn: () => Promise<void>) => void;
}
type Scenario = (sides: Sides) => Promise<Record<string, Outcome>>;

/** Two devices on one drive folder, each made by its own release. */
const onDrive = async ({ old, clock }: Sides) => {
  const drive = main.memorySyncProvider();
  return { drive, older: await device(old, drive, clock), newer: await device(main, drive, clock) };
};
/** Sets the account key up on `first` and brings `second` in with the recovery code, which every release reads. */
const shareKey = async (first: Sync, second: Sync) => {
  const code = await first.setUpAccountKey('First');
  await second.recoverAccountKey(code, 'Second');
};

const SCENARIOS: Record<string, Scenario> = {
  'documents on a drive': async (sides) => {
    const { older, newer } = await onDrive(sides);
    return {
      'old writes, main reads': await outcome(async () => {
        await older.push({ name: 'from-old.json', text: 'old' });
        expectSame((await newer.pull()).map((d) => [d.name, d.text]), [['from-old.json', 'old']], 'main pulled');
      }),
      'main writes, old reads': await outcome(async () => {
        await newer.push({ name: 'from-main.json', text: 'main' });
        expectSame((await older.pull()).map((d) => [d.name, d.text]).filter(([name]) => name === 'from-main.json'), [['from-main.json', 'main']], 'old pulled');
      }),
    };
  },

  'pairing on a drive': async (sides) => {
    const pair = async (approverOf: 'old' | 'main') => {
      const { older, newer } = await onDrive(sides);
      const [approver, joiner] = approverOf === 'old' ? [older, newer] : [newer, older];
      await approver.setUpAccountKey('Approver');
      const { code } = await joiner.requestPairing('Joiner');
      await approver.approvePairing(code);
      expectSame(await joiner.checkPairing(), 'paired', 'the joiner');
      expectSame(await joiner.accountKey(), await approver.accountKey(), 'the joined key');
      // Each release reads the other's roster entry as signed, whatever fields the other added to it.
      for (const d of [approver, joiner]) expectSame((await d.devices()).map((e) => e.signed), [true, true], 'the roster');
    };
    return { 'old approves main': await outcome(() => pair('old')), 'main approves old': await outcome(() => pair('main')) };
  },

  'recovery code on a drive': async (sides) => {
    const recover = async (ownerOf: 'old' | 'main') => {
      const { older, newer } = await onDrive(sides);
      const [owner, joiner] = ownerOf === 'old' ? [older, newer] : [newer, older];
      await shareKey(owner, joiner);
      expectSame(await joiner.accountKey(), await owner.accountKey(), 'the recovered key');
    };
    return { "old's code on main": await outcome(() => recover('old')), "main's code on old": await outcome(() => recover('main')) };
  },

  'encrypted stream on a drive': async (sides) => {
    const { older, newer } = await onDrive(sides);
    const key = new Uint8Array(32).fill(7);
    const carry = async (writer: Sync, reader: Sync, stream: string) => {
      await writer.appendChunks(stream, [bytes('chunk')], { key });
      const listed = await reader.listChunks(stream);
      expectSame(listed.length, 1, 'chunks listed');
      expectSame((await reader.readChunks(listed, { key })).map(str), ['chunk'], 'chunks read');
    };
    return { 'old writes, main reads': await outcome(() => carry(older, newer, 'from-old')), 'main writes, old reads': await outcome(() => carry(newer, older, 'from-main')) };
  },

  'locked space': async ({ old }) => {
    const keys = { accountKey: new Uint8Array(32).fill(1), vaultKey: new Uint8Array(32).fill(2) };
    const carry = async (writer: Keepwell, reader: Keepwell) => {
      const space = await writer.createLockedSpace({ ...keys, spaceId: 'space-1' });
      const sealed = await writer.sealLockedSpace(space, { name: 'Private', card: { panels: 3 }, body: bytes('secret') });
      expectSame((await reader.readLockedCard(sealed.bytes, keys.accountKey)).name, 'Private', 'the card');
      expectSame(str((await reader.unlockLockedSpace(sealed.bytes, keys)).body), 'secret', 'the body');
    };
    return { 'old seals, main opens': await outcome(() => carry(old, main)), 'main seals, old opens': await outcome(() => carry(main, old)) };
  },

  'documents in Tiamat Drive': async ({ old, clock }) => {
    const run = async (ownerOf: 'old' | 'main') => {
      const server = tiamatServer();
      const on = (kw: Keepwell) => device(kw, kw.tiamat({ clientId: 'app', folder: 'app', fetch: server.fetch }), clock, server.fetch);
      const [owner, joiner] = ownerOf === 'old' ? [await on(old), await on(main)] : [await on(main), await on(old)];
      const joined = await outcome(() => shareKey(owner, joiner));
      if (joined !== WORKS) return { reads: joined, writes: joined };
      // This build lists the account first, as an app that has just updated does on its next sync.
      await (ownerOf === 'old' ? joiner : owner).pull();
      return {
        reads: await outcome(async () => {
          await owner.push({ name: 'from-owner.json', text: 'owner' });
          expectSame((await joiner.pull()).map((d) => [d.name, d.text]), [['from-owner.json', 'owner']], 'the joiner pulled');
        }),
        writes: await outcome(async () => {
          clock.t += 1000;
          await joiner.push({ name: 'from-joiner.json', text: 'joiner' });
          expectSame((await owner.pull()).map((d) => [d.name, d.text]).filter(([name]) => name === 'from-joiner.json'), [['from-joiner.json', 'joiner']], 'the owner pulled');
        }),
      };
    };
    const [olds, mains] = [await run('old'), await run('main')];
    return { "old's account, main reads": olds.reads, "old's account, main writes": olds.writes, "main's account, old reads": mains.reads, "main's account, old writes": mains.writes };
  },

  'handoff on a drive': async (sides) => {
    const { old, clock } = sides;
    const carry = async (publisherOf: 'old' | 'main') => {
      need(old, 'handoff');
      const { older, newer } = await onDrive(sides);
      await shareKey(older, newer);
      // A record a reader cannot open is left out and handed to `onError`, which is how the app hears of it.
      const errors: unknown[] = [];
      const options = { name: 'tabs', now: () => clock.t, onError: (e: unknown) => void errors.push(e) };
      const [from, to] = publisherOf === 'old' ? [old.handoff(older, options), main.handoff(newer, options)] : [main.handoff(newer, options), old.handoff(older, options)];
      await from.publish(bytes('open tabs'));
      const states = (await to.states()).map((s) => str(s.state));
      if (states.length === 0 && errors.length > 0) throw errors[0];
      expectSame(states, ['open tabs'], 'states read');
    };
    return { 'old publishes, main reads': await outcome(() => carry('old')), 'main publishes, old reads': await outcome(() => carry('main')) };
  },

  'files on a drive': async (sides) => {
    const fileId = 'f'.repeat(32);
    const fileKey = new Uint8Array(32).fill(9);
    const carry = async (writerOf: 'old' | 'main') => {
      const { older, newer } = await onDrive(sides);
      need(older, 'uploadFileVersion');
      const [writer, reader] = writerOf === 'old' ? [older, newer] : [newer, older];
      const { version } = await writer.uploadFileVersion(fileId, fileKey, bytes('a file'));
      expectSame(str(await reader.readFileVersion(fileId, fileKey, version)), 'a file', 'the file read');
    };
    return { 'old uploads, main reads': await outcome(() => carry('old')), 'main uploads, old reads': await outcome(() => carry('main')) };
  },

  'files list on a drive': async (sides) => {
    const carry = async (what: 'old pulls' | 'main lists') => {
      const { older, newer } = await onDrive(sides);
      await shareKey(newer, older);
      await newer.filesList().addFile({ fileId: 'e'.repeat(32), fileKey: new Uint8Array(32).fill(5), name: 'in the list', size: 3 });
      expectSame((await newer.filesList().list()).entries.map((e) => e.name), ['in the list'], 'main listed');
      if (what === 'old pulls') {
        await newer.push({ name: 'from-main.json', text: 'main' });
        expectSame((await older.pull()).map((d) => [d.name, d.text]), [['from-main.json', 'main']], 'old pulled');
      } else {
        await older.push({ name: 'from-old.json', text: 'old' });
        expectSame((await newer.pull()).map((d) => [d.name, d.text]).filter(([name]) => name === 'from-old.json'), [['from-old.json', 'old']], 'main pulled');
        expectSame((await newer.filesList().list()).entries.map((e) => e.name), ['in the list'], 'main listed again');
      }
    };
    return { 'main lists, old pulls': await outcome(() => carry('old pulls')), 'old pushes, main lists': await outcome(() => carry('main lists')) };
  },

  'files key rekey on a drive': async (sides) => {
    const run = async (who: 'main' | 'old') => {
      const { older, newer } = await onDrive(sides);
      need(older, 'rekeyFilesKey');
      await shareKey(newer, older);
      await newer.filesList().addFile({ fileId: 'e'.repeat(32), fileKey: new Uint8Array(32).fill(5), name: 'in the list', size: 3 });
      const stale = await older.filesKey();
      if (who === 'main') {
        await newer.rekeyFilesKey();
        // Whoever kept the old key writes under it; the older release took the trimmed key file and opens none of it.
        await newer.filesList({ key: { ...stale, earlier: [] } }).addFile({ fileId: 'd'.repeat(32), fileKey: new Uint8Array(32).fill(6), name: 'planted', size: 1 });
        expectSame((await older.filesList().list()).entries.map((e) => e.name), ['in the list'], 'old listed');
        expectSame((await older.filesKey()).earlier.length, 0, 'old holds no earlier key');
      } else {
        // The older release keeps the earlier key; the next reseal here drops it, and the older release reads that.
        await older.rekeyFilesKey();
        expectSame((await older.filesKey()).earlier.length, 1, 'old kept the earlier key');
        expectSame(await newer.filesList().reseal(), { resealed: 0, skipped: 0 }, 'main resealed');
        expectSame((await newer.filesKey()).earlier.length, 0, 'main dropped the earlier key');
        expectSame((await older.filesKey()).earlier.length, 0, 'old reads the key file without it');
        expectSame((await older.filesList().list()).entries.map((e) => e.name), ['in the list'], 'old listed');
      }
    };
    return { 'main rekeys, old lists': await outcome(() => run('main')), 'old rekeys, main reseals': await outcome(() => run('old')) };
  },

  'home computer': async ({ old, version, clock, after }) => {
    const run = async (hostOf: 'old' | 'main') => {
      need(old, 'createHomeHost');
      const dir = await mkdtemp(join(tmpdir(), 'keepwell-compat-'));
      after(() => rm(dir, { recursive: true, force: true }));
      const [hostKw, deviceKw] = hostOf === 'old' ? [old, main] : [main, old];
      const files = hostOf === 'old' ? ((await import(`keepwell-${version}/node`)) as { folderFiles: typeof folderFiles }).folderFiles(dir) : folderFiles(dir);
      const host = hostKw.createHomeHost({ files, kv: memoryKv(), now: () => clock.t });
      // The home network, without a socket: the sealed request in, the sealed answer or a 400 out.
      const lan = (async (_url: string | URL | Request, init: RequestInit = {}) => {
        const answer = await host.handle(new Uint8Array(init.body as ArrayBuffer));
        return answer ? new Response(new Uint8Array(answer)) : new Response(null, { status: 400 });
      }) as typeof fetch;
      // No relay to fall back on: the join is refused as soon as it is tried.
      const webSocket = () => {
        const target = new EventTarget();
        setTimeout(() => target.dispatchEvent(new Event('error')), 0);
        return Object.assign(target, { binaryType: 'arraybuffer', readyState: 3, send: () => undefined, close: () => undefined }) as unknown as WebSocket;
      };
      const sync = deviceKw.createSync({ provider: deviceKw.home({ folder: 'app', deviceName: 'Phone', fetch: lan, webSocket, direct: false, now: () => clock.t }), kv: memoryKv(), redirectUri: 'https://app.example/cb', now: () => clock.t });
      await sync.signInWithCode(await host.invite({ urls: ['http://home.invalid'] }));
      await sync.push({ name: 'doc.json', text: 'kept at home' });
      expectSame((await host.devices()).map((d) => d.name), ['Phone'], 'the paired devices');
      expectSame(await sync.documents(), ['doc.json'], 'the documents kept');
    };
    return { 'old device, main home computer': await outcome(() => run('main')), 'main device, old home computer': await outcome(() => run('old')) };
  },
};

const BEFORE_HPKE = ['0.1.0', '0.2.0', '0.3.0', '0.4.0', '0.4.1', '0.4.2'] as const;
const BEFORE_FILES_KEY = PUBLISHED.filter((v) => v !== '0.14.0');
/**
 * Every cell that is not `works`, and the release note that owns the break. A cell not listed here is `works`.
 * `http` from a home computer is the silence this change ends for later releases: none of these can be told.
 */
const BREAKS: readonly { readonly scenario: string; readonly direction: string; readonly versions: readonly Version[]; readonly outcome: Outcome; readonly why: string }[] = [
  { scenario: 'pairing on a drive', direction: 'old approves main', versions: BEFORE_HPKE, outcome: 'wrong-code', why: '0.5.0 changed pairing to HPKE; the older approver refuses the request' },
  { scenario: 'pairing on a drive', direction: 'main approves old', versions: BEFORE_HPKE, outcome: 'update-needed, other-device', why: '0.5.0 changed pairing to HPKE; this build says the new device is the old one' },
  { scenario: 'encrypted stream on a drive', direction: 'main writes, old reads', versions: ['0.1.0', '0.2.0'], outcome: 'unreadable', why: '0.3.0 bound a chunk to its device folder (envelope version 2)' },
  { scenario: 'handoff on a drive', direction: 'old publishes, main reads', versions: ['0.1.0'], outcome: ABSENT, why: 'handoff came in 0.2.0' },
  { scenario: 'handoff on a drive', direction: 'main publishes, old reads', versions: ['0.1.0'], outcome: ABSENT, why: 'handoff came in 0.2.0' },
  { scenario: 'handoff on a drive', direction: 'main publishes, old reads', versions: ['0.2.0'], outcome: 'unreadable', why: 'handoff rides an encrypted stream, whose envelope 0.3.0 changed' },
  { scenario: 'documents in Tiamat Drive', direction: "old's account, main writes", versions: BEFORE_HPKE, outcome: 'unreadable', why: '0.5.0 changed sealed names and leaves a mark the older client fails closed on' },
  { scenario: 'documents in Tiamat Drive', direction: "main's account, old reads", versions: BEFORE_HPKE, outcome: 'unreadable', why: '0.5.0 changed sealed names and leaves a mark the older client fails closed on' },
  { scenario: 'files on a drive', direction: 'old uploads, main reads', versions: [...BEFORE_HPKE, '0.5.0'], outcome: ABSENT, why: 'Files came in 0.6.0' },
  { scenario: 'files on a drive', direction: 'main uploads, old reads', versions: [...BEFORE_HPKE, '0.5.0'], outcome: ABSENT, why: 'Files came in 0.6.0' },
  { scenario: 'files key rekey on a drive', direction: 'main rekeys, old lists', versions: BEFORE_FILES_KEY, outcome: ABSENT, why: 'the Files key came in 0.14.0' },
  { scenario: 'files key rekey on a drive', direction: 'old rekeys, main reseals', versions: BEFORE_FILES_KEY, outcome: ABSENT, why: 'the Files key came in 0.14.0' },
  { scenario: 'home computer', direction: 'old device, main home computer', versions: ['0.1.0', '0.2.0', '0.3.0'], outcome: ABSENT, why: 'home computers came in 0.4.0' },
  { scenario: 'home computer', direction: 'main device, old home computer', versions: ['0.1.0', '0.2.0', '0.3.0'], outcome: ABSENT, why: 'home computers came in 0.4.0' },
  { scenario: 'home computer', direction: 'old device, main home computer', versions: ['0.4.0', '0.4.1', '0.4.2'], outcome: 'http', why: '0.5.0 moved the sealed messages to kwh2 and stopped opening kwh1' },
  { scenario: 'home computer', direction: 'main device, old home computer', versions: ['0.4.0', '0.4.1', '0.4.2', '0.5.0', '0.6.0'], outcome: 'http', why: '0.7.0 devices send only kwh3, which a home computer before it drops unanswered' },
];
const expectedFor = (version: Version, scenario: string, direction: string): Outcome => BREAKS.find((b) => b.scenario === scenario && b.direction === direction && b.versions.includes(version))?.outcome ?? WORKS;

/** What is wrong with one cell's outcome; empty when it is the recorded one and an allowed one. */
function judge(version: string, scenario: string, direction: string, result: Outcome): string[] {
  const wrong: string[] = [];
  const expected = expectedFor(version as Version, scenario, direction);
  if (result !== expected) wrong.push(`${scenario}, ${direction}: ${result}, not ${expected}`);
  if (result.startsWith('silent')) wrong.push(`${scenario}, ${direction}: a wrong result with no error is never an accepted outcome`);
  if (compare(version, SAFE_SINCE) >= 0 && result !== WORKS && result !== ABSENT && !result.startsWith('update-needed')) wrong.push(`${scenario}, ${direction}: from ${SAFE_SINCE} on a break must say update-needed, not ${result}`);
  return wrong;
}

test('the judge refuses an unrecorded break, a silent wrong result, and a later release that breaks without saying update', () => {
  const cell = ['encrypted stream on a drive', 'main writes, old reads'] as const;
  assert.deepEqual(judge('0.2.0', ...cell, 'unreadable'), [], 'a recorded break passes');
  assert.equal(judge('0.7.0', ...cell, 'unreadable').length, 1, 'the same break in a release it is not recorded for');
  assert.equal(judge('0.2.0', ...cell, WORKS).length, 1, 'a recorded break that stopped happening must leave the table');
  assert.equal(judge('0.7.0', ...cell, 'silent: chunks read: got []').length, 2);
  assert.deepEqual(judge(SAFE_SINCE, ...cell, WORKS), []);
  assert.equal(judge(SAFE_SINCE, ...cell, 'unreadable').length, 2, 'unrecorded, and not an update-needed');
  assert.equal(judge('1.0.0', ...cell, 'update-needed, this-device').length, 1, 'allowed, but still to be recorded');
  assert.ok(compare('0.10.0', '0.8.0') > 0 && compare('0.7.0', '0.8.0') < 0 && compare('0.8.0', '0.8.0') === 0);
});

test('the list of releases is the changelog, and each one is installed at exactly its version', async () => {
  const changelog = await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string; devDependencies: Record<string, string> };
  // The tree's own version may have its heading before it is on npm, which is when a release is cut. It joins
  // PUBLISHED once it can be installed, and the next release's heading fails this until it has.
  const released = [...changelog.matchAll(/^## (\d+\.\d+\.\d+)\b/gm)].map((m) => m[1] as string).reverse();
  assert.ok(released.length >= PUBLISHED.length, 'the changelog was read');
  assert.deepEqual(released.filter((v) => v !== pkg.version || PUBLISHED.includes(v as Version)), [...PUBLISHED], 'CHANGELOG.md names a release this test does not run: add it to PUBLISHED and to devDependencies');
  for (const version of PUBLISHED) {
    assert.equal(pkg.devDependencies[`keepwell-${version}`], `npm:@jojos-creations/keepwell@${version}`, `${version} is pinned exactly`);
    const installed = JSON.parse(await readFile(new URL(`../node_modules/keepwell-${version}/package.json`, import.meta.url), 'utf8')) as { version: string };
    assert.equal(installed.version, version, `node_modules holds ${version}`);
  }
  assert.equal(main.SYNC_KEEPWELL_VERSION, pkg.version, 'the version this build states is the package version');
});

for (const version of PUBLISHED) {
  test(`keepwell ${version} against this tree`, async (t) => {
    const old = (await import(`keepwell-${version}`)) as Keepwell;
    const table: Record<string, Record<string, Outcome>> = {};
    let cells = 0;
    const wrong: string[] = [];
    for (const [name, scenario] of Object.entries(SCENARIOS)) {
      const got = await scenario({ old, version, clock: { t: START }, after: (fn) => t.after(fn) });
      table[name] = got;
      for (const [direction, result] of Object.entries(got)) {
        cells++;
        wrong.push(...judge(version, name, direction, result));
      }
    }
    assert.deepEqual(wrong, [], `keepwell ${version} against this tree`);
    // A scenario that returned no cells checked nothing.
    assert.equal(cells, CELLS, `${version} ran every cell`);
    for (const b of BREAKS) assert.ok(b.scenario in table && b.direction in (table[b.scenario] ?? {}), `the table names a cell that exists: ${b.scenario}, ${b.direction}`);
    t.diagnostic(JSON.stringify(table));
  });
}
const CELLS = 24;

function compare(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number)) as [number[], number[]];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
  return 0;
}
