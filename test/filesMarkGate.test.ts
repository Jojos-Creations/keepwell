/** A file is marked important only once every device of the account reads the marked format of the Files list. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as old from 'keepwell-0.14.0';
import * as main from '../src/index.js';
import type { Sync, SyncKv, SyncProvider } from '../src/index.js';

type Keepwell = typeof main;
const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 't', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
async function device(kw: Keepwell, provider: SyncProvider, clock: { t: number }): Promise<Sync> {
  const sync = kw.createSync({ provider, kv: memoryKv(), keyStore: kw.memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const state = new URL(await sync.signInUrl()).searchParams.get('state');
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${state}`);
  return sync;
}
async function withOldDevice() {
  const clock = { t: 1_767_225_600_000 };
  const drive = main.memorySyncProvider();
  const newer = await device(main, drive, clock);
  const code = await newer.setUpAccountKey('New phone');
  const older = await device(old as unknown as Keepwell, drive, clock);
  await older.recoverAccountKey(code, 'Old phone');
  return { clock, drive, newer, older };
}
const filesListed = (drive: ReturnType<typeof main.memorySyncProvider>) => [...drive.files.keys()].filter((k) => k.startsWith('files-list/'));

test('marking a file waits while a 0.14.0 device is on the account, and writes nothing', async () => {
  const { drive, newer, older } = await withOldDevice();
  const files = main.box(newer);
  await files.save('plain.txt', 'a');
  const before = new Map(filesListed(drive).map((k) => [k, (drive.files.get(k) as { bytes: Uint8Array }).bytes[0]]));
  await assert.rejects(files.save('taxes.pdf', 'b', { important: true }), (e: unknown) => e instanceof main.SyncError && e.code === 'update-needed' && e.outdated === 'other-device' && /Old phone/.test(e.message));
  const [plain] = (await newer.filesList().list()).entries;
  assert.ok(plain);
  await assert.rejects(newer.filesList().setImportant(plain.id, true), (e: unknown) => e instanceof main.SyncError && e.code === 'update-needed');
  assert.equal((await newer.filesList().get(plain.id))?.important, false);
  // Nothing was stored for the refused save, and no record changed format.
  assert.deepEqual(await files.list().then((l) => l.map((f) => f.name)), ['plain.txt']);
  assert.deepEqual([...before.values()].filter((b) => b !== 1), []);
  assert.deepEqual((await older.filesList().list()).skipped, 0);
  assert.deepEqual(filesListed(drive).map((k) => (drive.files.get(k) as { bytes: Uint8Array }).bytes[0]), [1]);
});

test('clearing a mark is allowed while an old device is on the account, and the mark follows once it is removed', async () => {
  const { drive, newer } = await withOldDevice();
  const files = main.box(newer);
  const olderId = (await newer.devices()).find((d) => !d.thisDevice)?.deviceId as string;
  await newer.revokeDevices([olderId], {});
  await files.save('taxes.pdf', 'b', { important: true });
  assert.equal((await files.list())[0]?.important, true);
  assert.deepEqual(filesListed(drive).map((k) => (drive.files.get(k) as { bytes: Uint8Array }).bytes[0]), [2]);
  await files.save('taxes.pdf', 'c', { important: false });
  assert.equal((await files.list())[0]?.important, false);
});

test('two devices of this build mark freely (positive control)', async () => {
  const clock = { t: 1_767_225_600_000 };
  const drive = main.memorySyncProvider();
  const a = await device(main, drive, clock);
  const code = await a.setUpAccountKey('A');
  const b = await device(main, drive, clock);
  await b.recoverAccountKey(code, 'B');
  const files = main.box(a);
  const saved = await files.save('taxes.pdf', 'b', { important: true });
  assert.equal(saved.important, true);
  assert.deepEqual(filesListed(drive).map((k) => (drive.files.get(k) as { bytes: Uint8Array }).bytes[0]), [2]);
});
