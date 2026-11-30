/** keepwell: a home computer's remove names the revision it deletes, and a device's changes arrive in the order it sent them. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SyncError, createHomeHost, home } from '../src/index.js';
import type { SyncKv } from '../src/index.js';
import { folderFiles, serveHomeOnLan } from '../src/node.js';
import { newHomeKeyPair } from '../src/homeChannel.js';
import { syncSpeaks } from '../src/formats.js';
import { sealRequest } from './helpers/kwh2.js';
import { readHomeInvite } from '../src/homeHost.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const text = (b: Uint8Array) => new TextDecoder().decode(b);

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-remove-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = folderFiles(dir);
  const clock = { t: 9_000_000 };
  const host = createHomeHost({ files, kv: memoryKv(), now: () => clock.t });
  const invite = readHomeInvite(await host.invite({ urls: [] }));
  const homeKey = Uint8Array.from(atob(invite.home), (c) => c.charCodeAt(0));
  const device = await newHomeKeyPair();
  const seal = (op: object, sentAt: number) => sealRequest(device, homeKey, new TextEncoder().encode(JSON.stringify(op)), sentAt);
  const deliver = async (r: Awaited<ReturnType<typeof seal>>) => JSON.parse(text(await r.open((await host.handle(r.bytes))!)));
  const send = async (op: object, sentAt: number) => deliver(await seal(op, sentAt));
  return { files, clock, host, invite, send, seal, deliver };
}

const put = (files: ReturnType<typeof folderFiles>, name: string, body: string, at: number) => files.write(name, new TextEncoder().encode(body), null, at);

test('a remove held back and delivered after a newer write leaves the newer file', async (t) => {
  const { files, clock, invite, send, seal, deliver } = await setup(t);
  await send({ op: 'pair', secret: invite.secret, deviceName: 'Phone' }, clock.t);
  const first = await put(files, 'song', 'v1', 1);
  // Two sealed copies of one remove, as a device that retried by another route sends; the first is held back.
  const held = await seal({ op: 'remove', name: 'song', ifRev: first }, clock.t + 1);
  const retry = await seal({ op: 'remove', name: 'song', ifRev: first }, clock.t + 2);
  assert.equal((await deliver(retry)).ok, true);
  assert.equal(await files.read('song'), null);
  await put(files, 'song', 'v2', 2);
  const late = await deliver(held);
  assert.equal(late.error?.code, 'conflict');
  assert.equal(text((await files.read('song'))!.bytes), 'v2', 'the file made after the delete survives the delayed copy');
});

test('a remove that names the revision deletes it, and one that names none deletes what is there', async (t) => {
  const { files, clock, invite, send } = await setup(t);
  await send({ op: 'pair', secret: invite.secret, deviceName: 'Phone' }, clock.t);
  const rev = await put(files, 'a', 'x', 1);
  assert.equal((await send({ op: 'remove', name: 'a', ifRev: rev }, clock.t + 1)).ok, true);
  assert.equal(await files.read('a'), null);
  await put(files, 'b', 'x', 1);
  assert.equal((await send({ op: 'remove', name: 'b' }, clock.t + 2)).ok, true, 'a device from before the revision still deletes as it did');
  assert.equal(await files.read('b'), null);
  assert.equal((await send({ op: 'remove', name: 'a', ifRev: rev }, clock.t + 3)).ok, true, 'a file that is already gone is gone');
});

test('a device that sends its changes in order is refused a copy older than a change the computer applied', async (t) => {
  const { files, clock, invite, send } = await setup(t);
  const speaks = syncSpeaks();
  await send({ op: 'pair', secret: invite.secret, deviceName: 'Phone', speaks }, clock.t);
  await put(files, 'song', 'v1', 1);
  assert.equal((await send({ op: 'write', name: 'other', body: btoa('x'), ifRev: null, modifiedAt: 1 }, clock.t + 10)).ok, true);
  // Sealed before the write above and never answered; a remove with no revision names nothing to compare.
  const stale = await send({ op: 'remove', name: 'song' }, clock.t + 5);
  assert.match(stale.error.message, /before one this home computer has applied/);
  assert.equal(text((await files.read('song'))!.bytes), 'v1');
  assert.equal((await send({ op: 'remove', name: 'song' }, clock.t + 11)).ok, true);
});

test('a device that does not state the order is not refused for it', async (t) => {
  const { files, clock, invite, send } = await setup(t);
  await send({ op: 'pair', secret: invite.secret, deviceName: 'Old phone' }, clock.t);
  await put(files, 'song', 'v1', 1);
  assert.equal((await send({ op: 'write', name: 'other', body: btoa('x'), ifRev: null, modifiedAt: 1 }, clock.t + 10)).ok, true);
  assert.equal((await send({ op: 'remove', name: 'song' }, clock.t + 5)).ok, true);
});

test('the home provider sends the revision with a remove and refuses a moved file, and parallel changes all arrive', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-remove-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = folderFiles(dir);
  const host = createHomeHost({ files, kv: memoryKv() });
  const { server } = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1' });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const provider = home({ deviceName: 'Phone', direct: false });
  const { access } = await provider.signInWithCode!(await host.invite({ urls: [url] }));
  const first = await provider.write(access, 'doc', new TextEncoder().encode('v1'), null, 1);
  await provider.write(access, 'doc', new TextEncoder().encode('v2'), first, 2);
  await assert.rejects(provider.remove(access, 'doc', first), (e: unknown) => e instanceof SyncError && e.code === 'conflict');
  assert.equal(text((await provider.read(access, 'doc'))!.bytes), 'v2');
  // Many changes at once: each is sealed after the one before, so none is taken for a held-back copy.
  await Promise.all(Array.from({ length: 12 }, (_, i) => provider.write(access, `n${i}`, new TextEncoder().encode('x'), null, 1)));
  assert.equal((await provider.list(access)).length, 13);
  const now = (await provider.read(access, 'doc'))!;
  await provider.remove(access, 'doc', now.rev);
  assert.equal(await provider.read(access, 'doc'), null);
});
