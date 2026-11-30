/** What a paired device is told when the home computer's own disk fails: no path from the owner's folders. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SyncError, createHomeHost, createSync, home } from '../src/index.js';
import type { SyncKv } from '../src/index.js';
import { folderFiles, serveHomeOnLan } from '../src/node.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

test('a disk error on the home computer reaches a paired device without the path it names', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-home-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const SECRET = '/home/joe-the-owner/Documents/private';
  const files = { ...folderFiles(dir), list: async () => Promise.reject(new Error(`EACCES: permission denied, scandir '${SECRET}'`)) };
  const host = createHomeHost({ files, kv: memoryKv() });
  const { server } = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1' });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const device = createSync({ provider: home({ folder: 'app', deviceName: 'Phone' }), kv: memoryKv(), redirectUri: 'https://app.example/cb' });
  await device.signInWithCode(await host.invite({ urls: [url] }));
  const failure = await device.pull().then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(failure instanceof SyncError, `pull rejected with ${String(failure)}`);
  assert.doesNotMatch(failure.message, /joe-the-owner|EACCES/);
});
