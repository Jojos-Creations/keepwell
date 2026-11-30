/** Finding a home computer on the home network: what it announces, who can match it, and a device reaching it at a new address. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SyncError, createHomeHost, createSync, home } from '../src/index.js';
import type { SyncKv } from '../src/index.js';
import { advertiseHome, findHomes, folderFiles, homeTag, serveHomeOnLan } from '../src/node.js';
import type { LanRecord, LanSighting, LanTransport } from '../src/node.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tempDir = async (t: { after: (fn: () => Promise<void>) => void }) => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-lan-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

/** An in-memory network: what any publisher announces, every browser sees, with the publisher's addresses. */
function network() {
  const live = new Map<string, LanSighting>();
  const browsers = new Set<{ up(s: LanSighting): void; down(i: string): void }>();
  const sighted = (record: LanRecord, addresses: readonly string[]): LanSighting => ({ instance: record.instance, addresses, port: record.port, txt: { ...record.txt } });
  return {
    live,
    on(addresses: readonly string[]): LanTransport {
      return {
        publish(record) {
          const show = (r: LanRecord) => {
            live.set(r.instance, sighted(r, addresses));
            for (const b of browsers) b.up(sighted(r, addresses));
          };
          show(record);
          let current = record.instance;
          return {
            update: (next) => show(next),
            stop() {
              live.delete(current);
              for (const b of browsers) b.down(current);
              current = '';
            },
          };
        },
        browse(listener) {
          browsers.add(listener);
          for (const s of live.values()) listener.up(s);
          return { stop: () => void browsers.delete(listener) };
        },
      };
    },
  };
}

const hostOf = async (t: { after: (fn: () => Promise<void>) => void }) => createHomeHost({ files: folderFiles(await tempDir(t)), kv: memoryKv() });

test('a device holding the key matches the announcement and gets the address; a stranger gets nothing', async (t) => {
  const net = network();
  const host = await hostOf(t);
  const other = await hostOf(t);
  await advertiseHome(host, { port: 47100, transport: net.on(['192.168.1.20', 'fe80::1', '2001:db8::5']) });
  await advertiseHome(other, { port: 47100, transport: net.on(['192.168.1.30']) });
  const finder = await findHomes({ transport: net.on([]) });

  assert.deepEqual(finder.urlsFor(await host.publicKey()), ['http://192.168.1.20:47100', 'http://[2001:db8::5]:47100'], 'IPv4 first, link-local left out');
  assert.deepEqual(finder.urlsFor(await other.publicKey()), ['http://192.168.1.30:47100']);
  const stranger = await hostOf(t);
  assert.deepEqual(finder.urlsFor(await stranger.publicKey()), [], 'a key that matches no announcement finds nothing');
  assert.deepEqual(finder.urlsFor('AAAA'), []);
});

test('the announcement holds only the tag, the port and a version: no name, device, room or key', async (t) => {
  const net = network();
  const host = await hostOf(t);
  await host.invite({ urls: ['http://192.168.1.20:47100'] });
  await advertiseHome(host, { port: 47100, transport: net.on(['192.168.1.20']) });
  const [seen] = [...net.live.values()];
  assert.ok(seen);
  const key = await host.publicKey();
  assert.deepEqual(Object.keys(seen.txt).sort(), ['id', 'v']);
  assert.equal(seen.txt.id, homeTag(key));
  const wire = JSON.stringify(seen);
  for (const secret of [key, key.replace(/=+$/, ''), await host.room(), await host.gate()]) assert.ok(!wire.includes(secret), 'nothing but the tag derives from the key');
  // Positive control: the check can see a key when one is there.
  assert.ok(JSON.stringify({ x: key }).includes(key));
  assert.equal(homeTag(key), homeTag(key.replace(/\+/g, '-').replace(/\//g, '_')), 'the key in either base64 alphabet gives one tag');
});

test('a name is announced only while the computer is in pairing mode, and only then listed for pairing', async (t) => {
  const net = network();
  const host = await hostOf(t);
  const ad = await advertiseHome(host, { port: 47100, transport: net.on(['192.168.1.20']) });
  const finder = await findHomes({ transport: net.on([]) });
  const txt = () => [...net.live.values()][0]?.txt ?? {};
  assert.equal('name' in txt() || 'pairing' in txt(), false);
  assert.deepEqual(finder.pairing(), []);

  ad.setPairing('  Den\u0000 PC\n');
  assert.deepEqual(txt(), { v: '1', id: homeTag(await host.publicKey()), pairing: '1', name: 'Den PC' });
  assert.deepEqual(finder.pairing(), [{ name: 'Den PC', urls: ['http://192.168.1.20:47100'] }]);

  ad.setPairing('x'.repeat(200));
  assert.equal(txt().name?.length, 63);
  ad.setPairing('   ');
  assert.equal('name' in txt(), false, 'an empty name announces none');
  assert.deepEqual(finder.pairing(), []);

  ad.setPairing('Den PC');
  ad.setPairing(null);
  assert.equal('name' in txt() || 'pairing' in txt(), false, 'leaving pairing mode withdraws the name');
  assert.deepEqual(finder.pairing(), []);
});

test('onChange fires as announcements come and go, a stopped advertisement disappears, and foreign records are ignored', async (t) => {
  const net = network();
  const host = await hostOf(t);
  const finder = await findHomes({ transport: net.on([]) });
  let changes = 0;
  const off = finder.onChange(() => changes++);
  const ad = await advertiseHome(host, { port: 47100, transport: net.on(['192.168.1.20']) });
  assert.equal(changes, 1);
  assert.equal(finder.urlsFor(await host.publicKey()).length, 1);
  ad.stop();
  ad.stop();
  assert.equal(changes, 2);
  assert.deepEqual(finder.urlsFor(await host.publicKey()), []);

  // Another service's record under the same type, with no version or id, is not a home computer.
  const foreign = net.on(['10.0.0.9']).publish({ instance: 'foreign', host: 'foreign.local', port: 1, txt: { id: homeTag(await host.publicKey()) } });
  assert.deepEqual(finder.urlsFor(await host.publicKey()), []);
  foreign.stop();
  off();
});

test('serveHomeOnLan announces when asked, with the port it really listens on, and withdraws when it closes', async (t) => {
  const net = network();
  const host = await hostOf(t);
  const quiet = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1' });
  assert.equal(quiet.advertisement, undefined);
  await new Promise<void>((resolve) => quiet.server.close(() => resolve()));
  assert.equal(net.live.size, 0);

  const { server, advertisement } = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1', advertise: net.on(['127.0.0.1']) });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  assert.ok(advertisement);
  assert.equal([...net.live.values()][0]?.port, port);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  assert.equal(net.live.size, 0);
});

test('a device whose home computer changed address reaches it through the discovered address, and without discovery does not', async (t) => {
  const net = network();
  const host = await hostOf(t);
  const { server } = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1', advertise: net.on(['127.0.0.1']) });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  // Paired when the computer was elsewhere: the address in the invite answers nothing now.
  const stale = 'http://127.0.0.1:1';
  const noRelay = (): WebSocket => {
    throw new SyncError('http', 'no relay');
  };
  // The same pairing with only the stale address, as after the move.
  const moved = await host.invite({ urls: [stale] });
  const fetchStale = (input: RequestInfo | URL, init?: RequestInit) => (String(input).startsWith(stale) ? Promise.reject(new TypeError('fetch failed')) : fetch(input, init));
  const without = createSync({ provider: home({ direct: false, webSocket: noRelay, fetch: fetchStale }), kv: memoryKv(), redirectUri: 'https://app.example/cb' });
  await assert.rejects(without.signInWithCode(moved), (e: unknown) => e instanceof SyncError, 'the stale address alone reaches nothing');

  const finder = await findHomes({ transport: net.on([]) });
  const withFinder = createSync({ provider: home({ direct: false, webSocket: noRelay, fetch: fetchStale, discovered: finder.urlsFor }), kv: memoryKv(), redirectUri: 'https://app.example/cb' });
  await withFinder.signInWithCode(await host.invite({ urls: [stale] }));
  await withFinder.push({ name: 'a', text: 'hello' });
  assert.deepEqual((await host.devices()).length, 1);
});
