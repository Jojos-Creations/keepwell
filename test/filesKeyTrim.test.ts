/** A Files key change keeps the earlier keys while a record it could not seal again is still under one. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSync, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { Sync, SyncKv, SyncProvider } from '../src/index.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 't', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
async function device(provider: SyncProvider, clock: { t: number }): Promise<Sync> {
  const sync = createSync({ provider, kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const state = new URL(await sync.signInUrl()).searchParams.get('state');
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${state}`);
  return sync;
}
const generationOf = (drive: ReturnType<typeof memorySyncProvider>, name: string) => {
  const bytes = (drive.files.get(name) as { bytes: Uint8Array }).bytes;
  return new DataView(Uint8Array.from(bytes).buffer).getUint32(1);
};

async function withLaterRecord() {
  const clock = { t: 1_767_225_600_000 };
  const drive = memorySyncProvider();
  const sync = await device(drive, clock);
  await sync.setUpAccountKey('This');
  const list = sync.filesList();
  await list.addFile({ fileId: 'a'.repeat(32), fileKey: new Uint8Array(32).fill(1), name: 'ordinary', size: 1 });
  await list.addFile({ fileId: 'b'.repeat(32), fileKey: new Uint8Array(32).fill(2), name: 'from a later release', size: 1 });
  // The same sealed record with a format byte this build does not read, as a later release would write it.
  const name = `files-list/${'b'.repeat(32)}`;
  const record = drive.files.get(name) as { bytes: Uint8Array };
  record.bytes = Uint8Array.from(record.bytes);
  record.bytes[0] = 3;
  return { clock, drive, sync, list, name };
}

test('a rekey keeps the earlier Files keys while a record of a later format is still sealed under one', async () => {
  const { clock, drive, sync, list, name } = await withLaterRecord();
  const before = await sync.filesKey();
  assert.equal((await list.list()).skipped, 1);
  clock.t += 1000;
  const after = await sync.rekeyFilesKey();
  assert.equal(generationOf(drive, name), before.generation, 'this build cannot seal the later record again');
  assert.ok(after.generation > before.generation);
  assert.ok((await sync.filesKey()).earlier.some((k) => k.generation === before.generation), 'the key the later record is under is still held');
  assert.ok(after.earlier.some((k) => k.generation === before.generation));
});

test('reseal keeps the earlier keys while a later-format record is under one, and trims once nothing is left behind', async () => {
  const { clock, drive, sync, list, name } = await withLaterRecord();
  const before = await sync.filesKey();
  clock.t += 1000;
  await sync.rekeyFilesKey();
  const result = await list.reseal();
  assert.equal(result.skipped, 1);
  assert.ok((await sync.filesKey()).earlier.length > 0);
  // The record is gone (for instance, a later release removed it): the next pass has nothing to keep keys for.
  await drive.remove('t', name);
  await list.reseal();
  assert.equal((await sync.filesKey()).earlier.length, 0);
  assert.ok(before.generation < (await sync.filesKey()).generation);
});

test('a rekey still trims when every record opened (positive control)', async () => {
  const clock = { t: 1_767_225_600_000 };
  const drive = memorySyncProvider();
  const sync = await device(drive, clock);
  await sync.setUpAccountKey('This');
  await sync.filesList().addFile({ fileId: 'a'.repeat(32), fileKey: new Uint8Array(32).fill(1), name: 'ordinary', size: 1 });
  clock.t += 1000;
  const after = await sync.rekeyFilesKey();
  assert.equal(after.earlier.length, 0);
  assert.equal((await sync.filesKey()).earlier.length, 0);
  assert.equal(generationOf(drive, `files-list/${'a'.repeat(32)}`), after.generation);
});
