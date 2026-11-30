/** The mDNS transport over real multicast: what goes on the wire, and that stopping releases the sockets. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostname, networkInterfaces } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHomeHost } from '../src/index.js';
import { advertiseHome, findHomes, folderFiles, homeTag } from '../src/node.js';

interface Answer {
  name: string;
  type: string;
  data: unknown;
}
interface Mdns {
  on(event: 'response', listener: (r: { answers: Answer[]; additionals: Answer[] }) => void): void;
  query(questions: { name: string; type: string }[]): void;
  destroy(callback?: () => void): void;
}

// By variable, since the package ships no types.
const MDNS = 'multicast-dns';
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const udpOpen = () => process.getActiveResourcesInfo().filter((r) => r === 'UDPWrap').length;
async function until(done: () => boolean, ms: number) {
  for (let t = 0; t < ms && !done(); t += 50) await wait(50);
}

async function homeHost(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-lan-real-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const map = new Map<string, string>();
  return createHomeHost({ files: folderFiles(dir), kv: { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) } });
}

const hasExternalAddress = Object.values(networkInterfaces()).some((list) => list?.some((a) => !a.internal));

test('on the wire the announcement never carries the operating system host name, and its address records answer under the neutral one', { skip: !hasExternalAddress && 'no network interface to announce on' }, async (t) => {
  const host = await homeHost(t);
  const tag = homeTag(await host.publicKey());
  const prefix = `keepwell-${tag.slice(0, 12)}-`;
  const ad = await advertiseHome(host, { port: 47100 });
  const { default: mdns } = (await import(MDNS)) as unknown as { default: () => Mdns };
  const client = mdns();
  const seen: Answer[] = [];
  client.on('response', (r) => seen.push(...r.answers, ...r.additionals));
  t.after(async () => {
    ad.stop();
    await new Promise<void>((resolve) => client.destroy(resolve));
  });
  // The name ends in characters made for this announcement, so it is read from the wire first.
  const named = () => seen.map((a) => a.name).find((n) => n.startsWith(prefix) && n.endsWith('._keepwell-home._tcp.local'));
  client.query([{ name: '_keepwell-home._tcp.local', type: 'PTR' }]);
  await until(() => named() !== undefined || seen.some((a) => a.type === 'PTR' && String(a.data).startsWith(prefix)), 4000);
  const instance = (named() ?? String(seen.find((a) => a.type === 'PTR' && String(a.data).startsWith(prefix))?.data)).split('.')[0] as string;
  assert.match(instance, new RegExp(`^${prefix}[0-9a-f]{6}$`));
  const neutral = `${instance}.local`;
  client.query([{ name: `${instance}._keepwell-home._tcp.local`, type: 'SRV' }]);
  await until(() => seen.some((a) => a.type === 'SRV') && seen.some((a) => a.type === 'A' || a.type === 'AAAA'), 4000);

  const text = (a: Answer) => JSON.stringify([a.name, a.type, Buffer.isBuffer(a.data) ? a.data.toString() : Array.isArray(a.data) ? a.data.map(String) : a.data]);
  const mine = seen.filter((a) => a.name.includes(tag.slice(0, 12)) || a.name === neutral);
  assert.ok(mine.some((a) => a.type === 'SRV' && (a.data as { target: string }).target === neutral), 'the SRV record points at the neutral name');
  assert.ok(mine.some((a) => (a.type === 'A' || a.type === 'AAAA') && a.name === neutral), 'an address record answers under the neutral name');
  const addresses = new Set(Object.values(networkInterfaces()).flatMap((list) => list?.map((a) => a.address) ?? []));
  for (const a of mine.filter((x) => x.type === 'A' || x.type === 'AAAA')) assert.ok(addresses.has(String(a.data)), `${a.data} is an address of this machine`);
  // Whole labels, so a short host name cannot match inside an unrelated word.
  const labels = new Set(mine.flatMap((a) => text(a).toLowerCase().split(/[^a-z0-9-]+/)));
  assert.ok(!labels.has(hostname().toLowerCase()) && !labels.has(hostname().toLowerCase().split('.')[0] ?? ''), 'no record of this announcement holds the host name');
  assert.ok(labels.has(instance), 'positive control: the label search sees the neutral name');
});

test('after both stop, no UDP socket is left open', { skip: !hasExternalAddress && 'no network interface to announce on' }, async (t) => {
  const host = await homeHost(t);
  const before = udpOpen();
  const ad = await advertiseHome(host, { port: 47100 });
  const finder = await findHomes();
  await until(() => finder.urlsFor('x').length > 0, 200);
  assert.ok(udpOpen() > before, 'the sockets are open while running (control)');
  ad.stop();
  finder.stop();
  await until(() => udpOpen() <= before, 3000);
  assert.equal(udpOpen(), before);
});

test('a finder drops the sighting soon after the announcement stops, because the goodbye goes out before the sockets close', { skip: !hasExternalAddress && 'no network interface to announce on' }, async (t) => {
  const host = await homeHost(t);
  const key = await host.publicKey();
  const ad = await advertiseHome(host, { port: 47100 });
  const finder = await findHomes();
  t.after(() => {
    ad.stop();
    finder.stop();
  });
  await until(() => finder.urlsFor(key).length > 0, 5000);
  assert.ok(finder.urlsFor(key).length > 0, 'seen while announcing (control)');
  ad.stop();
  await until(() => finder.urlsFor(key).length === 0, 4000);
  assert.deepEqual(finder.urlsFor(key), []);
});
