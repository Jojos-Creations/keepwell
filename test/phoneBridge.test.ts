/** The phone pieces: keepwell in a web view, reaching the phone's files, keys and network through the app's bridge. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { build } from 'esbuild';
import { HOME_LOCAL_URL, SyncError, createHomeHost, createSync, home, localHome } from '../src/index.js';
import { hex, sha256Sync } from '../src/bytes.js';
import { answerHome, MAX_REQUEST_BYTES } from '../src/homeListener.js';
import { folderFiles } from '../src/node.js';
import { serveHomeOnLan } from '../src/node.js';
import { advertiseHome, findHomes, homeTag, phoneFetch, phoneFiles, phoneKeyStore, phoneKv, phoneLan, servePhone } from '../src/phone.js';
import type { PhoneBridge } from '../src/phone.js';

type Json = Record<string, unknown>;
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const unb64 = (s: unknown) => new Uint8Array(Buffer.from(String(s), 'base64'));
const text = (s: string) => new TextEncoder().encode(s);

/** One Wi-Fi network, and phones on it whose apps answer the bridge as SPEC.md "Phone bridge" says. */
function wifi() {
  const listening = new Map<string, (request: Json) => Promise<Json>>();
  const announced = new Map<string, Json>();
  const browsing = new Set<(event: string, data: Json) => void>();
  let nextPort = 50000;
  const phone = (address: string, { refuseLan = false } = {}) => {
    const files = new Map<string, string>();
    const kv = new Map<string, string>();
    const keys = new Map<string, string>();
    const calls: string[] = [];
    const listeners = new Map<string, Set<(data: unknown) => void>>();
    const waiting = new Map<number, (answer: Json) => void>();
    const emit = (event: string, data: Json) => {
      for (const l of [...(listeners.get(event) ?? [])]) l(JSON.parse(JSON.stringify(data)));
    };
    let port = 0;
    let requests = 0;
    let browser: ((event: string, data: Json) => void) | null = null;
    const answer = async (name: string, a: Json): Promise<unknown> => {
      switch (name) {
        case 'kv.get':
          return kv.get(a.key as string) ?? null;
        case 'kv.set':
          return void (a.value === '' ? kv.delete(a.key as string) : kv.set(a.key as string, a.value as string));
        case 'keys.get':
          return keys.get(a.id as string) ?? null;
        case 'keys.set':
          return void keys.set(a.id as string, a.key as string);
        case 'keys.delete':
          return void keys.delete(a.id as string);
        case 'files.list':
          return [...files.keys()];
        case 'files.read': {
          const held = files.get(a.key as string);
          if (held === undefined) return null;
          return typeof a.start === 'number' ? b64(unb64(held).slice(a.start, a.end as number)) : held;
        }
        case 'files.write':
          return void files.set(a.key as string, a.bytes as string);
        case 'files.remove':
          return void files.delete(a.key as string);
        case 'http.fetch': {
          const url = new URL(a.url as string);
          const to = listening.get(url.host);
          if (!to) throw new Error('connection refused');
          return to({ method: a.method, path: url.pathname, ...(a.body === undefined ? {} : { body: a.body }) });
        }
        case 'listen.start':
          port = (a.port as number) || nextPort++;
          listening.set(`${address}:${port}`, (request) => new Promise((resolve) => {
            const id = ++requests;
            waiting.set(id, resolve);
            emit('listen.request', { id, ...request });
          }));
          return { port, addresses: ['fe80::1', '2001:db8::7', address] };
        case 'listen.answer':
          waiting.get(a.id as number)?.({ status: a.status, headers: a.headers, ...(a.body === undefined ? {} : { body: a.body }) });
          return void waiting.delete(a.id as number);
        case 'listen.stop':
          return void listening.delete(`${address}:${port}`);
        case 'lan.publish':
          if (refuseLan) throw new Error('the local network is not allowed');
          announced.set(a.instance as string, { instance: a.instance, addresses: [address], port: a.port, txt: a.txt });
          for (const b of browsing) b('lan.up', announced.get(a.instance as string) as Json);
          return;
        case 'lan.unpublish':
          announced.delete(a.instance as string);
          for (const b of browsing) b('lan.down', { instance: a.instance });
          return;
        case 'lan.browse':
          if (refuseLan) throw new Error('the local network is not allowed');
          browser = emit;
          browsing.add(emit);
          for (const s of announced.values()) emit('lan.up', s);
          return;
        case 'lan.stopBrowse':
          return void (browser && browsing.delete(browser));
        default:
          throw new Error(`no such call: ${name}`);
      }
    };
    const bridge: PhoneBridge = {
      // Through JSON both ways, as a web view's message channel carries it.
      async call(name, args) {
        calls.push(name);
        const out = await answer(name, JSON.parse(JSON.stringify(args)) as Json);
        return out === undefined ? null : JSON.parse(JSON.stringify(out));
      },
      on(event, listener) {
        const set = listeners.get(event) ?? new Set();
        listeners.set(event, set);
        set.add(listener);
        return () => void set.delete(listener);
      },
    };
    return { bridge, files, kv, keys, calls, emit, address, listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0) };
  };
  return { phone, listening, announced, browsing };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const noRelay = (): WebSocket => {
  throw new SyncError('http', 'no relay');
};

test('a phone keeps files in its own folder: written, read whole and in part, listed, replaced only at the revision read, removed', async (t) => {
  const a = wifi().phone('192.168.1.5');
  const files = phoneFiles(a.bridge);
  assert.deepEqual(await files.list(), []);
  assert.equal(await files.read('x'), null);
  assert.equal(await files.readRange('x', 0, 4), null);
  const rev = await files.write('docs/Notes one.txt', text('hello phone'), null, 1000);
  assert.deepEqual(await files.list(), [{ name: 'docs/Notes one.txt', rev, modifiedAt: 1000 }]);
  assert.deepEqual(await files.read('docs/Notes one.txt'), { name: 'docs/Notes one.txt', rev, modifiedAt: 1000, bytes: text('hello phone') });
  assert.deepEqual(await files.readRange('docs/Notes one.txt', 6, 11), text('phone'));
  assert.deepEqual(await files.readRange('docs/Notes one.txt', 6, 99), text('phone'));
  await assert.rejects(files.write('docs/Notes one.txt', text('again'), null, 2000), (e: unknown) => e instanceof SyncError && e.code === 'conflict');
  await assert.rejects(files.write('new', text('x'), 'c0', 2000), (e: unknown) => e instanceof SyncError && e.code === 'conflict');
  await assert.rejects(files.write('', text('x'), null, 2000), SyncError);
  const next = await files.write('docs/Notes one.txt', text('again'), rev, 2000);
  assert.notEqual(next, rev);
  assert.ok([...a.files.keys()].every((k) => /^[0-9a-f]{64}\.(meta|bin)$/.test(k)), 'no name reaches the file system');

  // The same content and time give the revision a computer's folder gives, so a device moving between them re-reads nothing.
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-phone-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(await folderFiles(dir).write('docs/Notes one.txt', text('again'), null, 2000), next);

  // After a restart the folder is read again, and listing costs the app nothing more once it has been.
  const restarted = phoneFiles(a.bridge);
  assert.deepEqual(await restarted.list(), [{ name: 'docs/Notes one.txt', rev: next, modifiedAt: 2000 }]);
  const before = a.calls.length;
  await restarted.list();
  await restarted.list();
  assert.equal(a.calls.length, before);

  // Data whose record never landed, and a record under a key that is not its name's, are not files.
  const [metaKey] = [...a.files.keys()].filter((k) => k.endsWith('.meta')) as [string];
  a.files.set(`${'0'.repeat(64)}.bin`, b64(text('orphan')));
  a.files.set(`${'1'.repeat(64)}.meta`, b64(text(JSON.stringify({ ...JSON.parse(Buffer.from(a.files.get(metaKey) as string, 'base64').toString()), name: 'elsewhere' }))));
  a.files.set(`${createHash('sha256').update('ghost').digest('hex')}.bin`, b64(text('no record')));
  a.files.set(`${'2'.repeat(64)}.meta`, b64(text('not json')));
  assert.deepEqual((await phoneFiles(a.bridge).list()).map((f) => f.name), ['docs/Notes one.txt']);
  assert.equal(await phoneFiles(a.bridge).readRange('ghost', 0, 2), null);

  await restarted.remove('docs/Notes one.txt');
  assert.deepEqual(await restarted.list(), []);
  assert.equal(await restarted.read('docs/Notes one.txt'), null);
  assert.equal(a.files.has(metaKey), false);
});

test('settings and keys live with the app: an empty setting clears it, and a key comes back as the bytes stored', async () => {
  const a = wifi().phone('192.168.1.5');
  const kv = phoneKv(a.bridge);
  assert.equal(await kv.get('k'), undefined);
  await kv.set('k', 'v');
  assert.equal(await kv.get('k'), 'v');
  await kv.set('k', '');
  assert.equal(await kv.get('k'), undefined);
  assert.equal(await phoneKv({ ...a.bridge, call: async () => '' }).get('k'), undefined, 'an app that answers an empty string holds nothing');
  const keys = phoneKeyStore(a.bridge);
  const key = crypto.getRandomValues(new Uint8Array(32));
  assert.equal(await keys.get('account'), undefined);
  await keys.set('account', key);
  assert.deepEqual(await keys.get('account'), key);
  assert.deepEqual([...a.kv.keys(), ...a.files.keys()], [], 'a key goes nowhere but the key store');
  await keys.delete('account');
  assert.equal(await keys.get('account'), undefined);
});

test('two phones on one Wi-Fi: one holds the files, the other pairs with it, finds it by its tag and syncs through the apps', async () => {
  const net = wifi();
  const a = net.phone('192.168.1.5');
  const b = net.phone('192.168.1.6');
  const host = createHomeHost({ files: phoneFiles(a.bridge), kv: phoneKv(a.bridge) });
  const listener = await servePhone(a.bridge, host);
  assert.deepEqual(listener.urls, [`http://192.168.1.5:${listener.port}`, `http://[2001:db8::7]:${listener.port}`], 'IPv4 first, link-local left out');
  const ad = await advertiseHome(host, { port: listener.port, transport: phoneLan(a.bridge) });
  await settle();
  assert.deepEqual(Object.keys((net.announced.values().next().value as Json).txt as Json).sort(), ['id', 'v'], 'no name, device or key is announced');

  const finder = findHomes({ transport: phoneLan(b.bridge) });
  await settle();
  assert.deepEqual(finder.urlsFor(await host.publicKey()), [`http://192.168.1.5:${listener.port}`]);
  // Paired with an address that answers nothing now: only the announcement leads to the phone.
  const sync = createSync({ provider: home({ direct: false, webSocket: noRelay, fetch: phoneFetch(b.bridge), discovered: finder.urlsFor }), kv: phoneKv(b.bridge), keyStore: phoneKeyStore(b.bridge), redirectUri: 'https://app.example/cb' });
  await sync.signInWithCode(await host.invite({ urls: ['http://192.168.1.99:1'] }));
  await sync.push({ name: 'list', text: 'milk' });
  assert.equal((await host.devices()).length, 1);
  assert.ok(a.files.size >= 2, 'the file is in the first phone\'s folder');
  assert.ok(b.calls.includes('http.fetch') && a.calls.includes('listen.answer'));

  // The first phone's app restarts: the same folder and settings answer the same pairing.
  await listener.stop();
  assert.equal(net.listening.size, 0);
  const again = createHomeHost({ files: phoneFiles(a.bridge), kv: phoneKv(a.bridge) });
  const second = await servePhone(a.bridge, again, { port: listener.port });
  const c = net.phone('192.168.1.7');
  const third = createSync({ provider: home({ direct: false, webSocket: noRelay, fetch: phoneFetch(c.bridge) }), kv: phoneKv(c.bridge), keyStore: phoneKeyStore(c.bridge), redirectUri: 'https://app.example/cb' });
  await third.signInWithCode(await again.invite({ urls: second.urls }));
  assert.deepEqual((await third.pull()).map((d) => [d.name, d.text]), [['list', 'milk']]);
  await sync.push({ name: 'list2', text: 'eggs' });

  ad.stop();
  await settle();
  assert.deepEqual(finder.urlsFor(await host.publicKey()), []);
  finder.stop();
  await settle();
  assert.equal(net.browsing.size, 0);
  await second.stop();
  await second.stop();
  assert.equal(a.listenerCount() + b.listenerCount(), 0, 'nothing is left listening to the bridge');
});

test('two phones that each hold the files: an edit in one app reaches the other app, with no computer and no relay', async () => {
  const net = wifi();
  const up = async (address: string) => {
    const p = net.phone(address);
    const host = createHomeHost({ files: phoneFiles(p.bridge), kv: phoneKv(p.bridge) });
    const listener = await servePhone(p.bridge, host);
    host.setAddresses(listener.urls);
    return { ...p, host, listener };
  };
  const a = await up('192.168.1.5');
  const b = await up('192.168.1.6');
  await b.host.joinPartner(await a.host.invite({ urls: a.listener.urls, partner: true }), { fetch: phoneFetch(b.bridge), webSocket: noRelay, direct: false, name: 'Second phone' });
  const stops: (() => void)[] = [];
  const start = async (p: typeof a) => {
    // Announced after joining: the tag is of the key the group shares.
    const lan = phoneLan(p.bridge);
    const ad = await advertiseHome(p.host, { port: p.listener.port, transport: lan });
    const finder = findHomes({ transport: lan });
    const mesh = await p.host.mesh({ fetch: phoneFetch(p.bridge), finder, watchMs: 200, idleMs: 3_600_000 });
    stops.push(() => {
      mesh.stop();
      ad.stop();
      finder.stop();
    });
    const app = createSync({ provider: home({ fetch: localHome(p.host, phoneFetch(p.bridge)), webSocket: noRelay, direct: false }), kv: phoneKv(p.bridge), keyStore: phoneKeyStore(p.bridge), redirectUri: 'https://app.example/cb' });
    return { mesh, app, finder };
  };
  const onA = await start(a);
  const onB = await start(b);
  await settle();
  assert.equal(onB.finder.urlsFor(await b.host.publicKey()).length, 2, 'each phone sees both announcements, its own among them');
  await onA.app.signInWithCode(await a.host.invite({ urls: [HOME_LOCAL_URL] }));
  await onA.app.setUpAccountKey('First phone');
  const { code } = await (async () => {
    await onB.app.signInWithCode(await b.host.invite({ urls: [HOME_LOCAL_URL] }));
    for (const m of [onA.mesh, onB.mesh, onA.mesh]) await m.sync();
    return onB.app.requestPairing('Second phone');
  })();
  for (const m of [onA.mesh, onB.mesh, onA.mesh]) await m.sync();
  await onA.app.approvePairing(code);
  for (const m of [onA.mesh, onB.mesh, onA.mesh]) await m.sync();
  await onB.app.checkPairing();

  await onA.app.push({ name: 'list', text: 'milk' });
  for (const m of [onA.mesh, onB.mesh]) await m.sync();
  assert.deepEqual((await onB.app.pull()).map((d) => [d.name, d.text]), [['list', 'milk']]);
  await onB.app.push({ name: 'list', text: 'milk, eggs' });
  for (const m of [onA.mesh, onB.mesh]) await m.sync();
  assert.deepEqual((await onA.app.pull()).map((d) => [d.name, d.text]), [['list', 'milk, eggs']]);
  assert.ok(a.files.size > 0 && a.files.size === b.files.size, 'both folders hold the files');
  assert.equal([...a.calls, ...b.calls].filter((c) => c === 'http.fetch').length > 0, true);

  for (const stop of stops) stop();
  await a.listener.stop();
  await b.listener.stop();
});

test('a phone\'s listener answers only sealed requests for it, as a computer\'s does', async () => {
  const net = wifi();
  const a = net.phone('192.168.1.5');
  const host = createHomeHost({ files: phoneFiles(a.bridge), kv: phoneKv(a.bridge) });
  const listener = await servePhone(a.bridge, host, { port: 47100 });
  assert.equal(listener.port, 47100);
  const ask = net.listening.get('192.168.1.5:47100') as (request: Json) => Promise<Json>;
  assert.equal((await ask({ method: 'GET', path: '/keepwell-home' })).status, 404);
  assert.equal((await ask({ method: 'POST', path: '/elsewhere', body: b64(text('x')) })).status, 404);
  assert.equal((await ask({ method: 'POST', path: '/keepwell-home', body: b64(text('not a sealed request')) })).status, 400);
  assert.equal((await ask({ method: 'POST', path: '/keepwell-home' })).status, 400);
  assert.equal((await answerHome(host, 'POST', '/keepwell-home', new Uint8Array(MAX_REQUEST_BYTES + 1))).status, 413);
  const preflight = await ask({ method: 'OPTIONS', path: '/keepwell-home' });
  assert.equal(preflight.status, 204);
  assert.equal((preflight.headers as Json)['Access-Control-Allow-Methods'], 'POST');
  // What the app sends that is no request is answered so the connection is not left open.
  const answers: Json[] = [];
  const realCall = a.bridge.call.bind(a.bridge);
  a.bridge.call = async (name, args) => {
    if (name === 'listen.answer') answers.push(args as Json);
    return realCall(name, args);
  };
  a.emit('listen.request', { id: 900, method: 7, path: '/keepwell-home' });
  a.emit('listen.request', { method: 'POST', path: '/keepwell-home' });
  await settle();
  assert.deepEqual(answers.map((x) => [x.id, x.status]), [[900, 400]]);

  await assert.rejects(servePhone(net.phone('192.168.1.8').bridge, host, { port: 70000 }), SyncError, 'a port the app made up');
  const deaf = net.phone('192.168.1.9');
  deaf.bridge.call = async () => {
    throw new Error('not allowed');
  };
  await assert.rejects(servePhone(deaf.bridge, host), /not allowed/);
  assert.equal(deaf.listenerCount(), 0);
});

test('a request through the app fails as fetch does: nothing answering, a made-up answer, and a signal that fires', async () => {
  const net = wifi();
  const b = net.phone('192.168.1.6');
  const viaApp = phoneFetch(b.bridge);
  await assert.rejects(viaApp('http://192.168.1.77:1/keepwell-home', { method: 'POST', body: text('x') }), TypeError);
  const answerWith = (value: unknown) => {
    b.bridge.call = async () => value;
  };
  for (const bad of [null, {}, { status: 'ok' }, { status: 99 }, { status: 200, body: 5 }]) {
    answerWith(bad);
    await assert.rejects(viaApp('http://192.168.1.5:1/'), TypeError);
  }
  answerWith({ status: 200, body: b64(text('fine')) });
  const res = await viaApp(new URL('http://192.168.1.5:1/'), { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'hi' });
  assert.deepEqual([res.ok, await res.text()], [true, 'fine']);
  answerWith({ status: 204 });
  assert.equal((await viaApp('http://192.168.1.5:1/')).status, 204);
  answerWith({ status: 404 });
  assert.equal((await viaApp('http://192.168.1.5:1/')).ok, false);
  await assert.rejects(viaApp('http://192.168.1.5:1/', { body: new Blob(['x']) as never }), TypeError);

  b.bridge.call = () => new Promise(() => {});
  const stop = new AbortController();
  setTimeout(() => stop.abort(new DOMException('too slow', 'TimeoutError')), 5);
  await assert.rejects(viaApp('http://192.168.1.5:1/', { signal: stop.signal }), (e: unknown) => e instanceof DOMException && e.name === 'TimeoutError');
  await assert.rejects(viaApp('http://192.168.1.5:1/', { signal: AbortSignal.abort() }), (e: unknown) => e instanceof DOMException && e.name === 'AbortError');
});

test('a phone not allowed on the local network is not found and finds no one, and says so once asked', async () => {
  const net = wifi();
  const a = net.phone('192.168.1.5');
  const shut = net.phone('192.168.1.6', { refuseLan: true });
  const host = createHomeHost({ files: phoneFiles(a.bridge), kv: phoneKv(a.bridge) });
  await advertiseHome(host, { port: 47100, transport: phoneLan(a.bridge) });
  const errors: unknown[] = [];
  const finder = findHomes({ transport: phoneLan(shut.bridge, { onError: (e) => errors.push(e) }) });
  const ad = await advertiseHome(host, { port: 47100, transport: phoneLan(shut.bridge, { onError: (e) => errors.push(e) }) });
  await settle();
  assert.equal(errors.length, 2);
  assert.deepEqual(finder.urlsFor(await host.publicKey()), []);
  ad.stop();
  finder.stop();
  findHomes({ transport: phoneLan(shut.bridge) }).stop();
  await settle();

  // An update reaches the app after the announcement it changes, and sightings that are not announcements are dropped.
  const order: string[] = [];
  const slow = net.phone('192.168.1.7');
  const real = slow.bridge.call.bind(slow.bridge);
  slow.bridge.call = async (name, args) => {
    if (name === 'lan.publish') await new Promise((resolve) => setTimeout(resolve, order.length === 0 ? 20 : 0));
    order.push(`${name}:${'pairing' in ((args.txt ?? {}) as Json)}`);
    return real(name, args);
  };
  const named = await advertiseHome(host, { port: 47100, transport: phoneLan(slow.bridge) });
  named.setPairing('Kitchen phone');
  named.stop();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(order, ['lan.publish:false', 'lan.publish:true', 'lan.unpublish:false']);
  const direct = phoneLan(slow.bridge).publish({ instance: 'i', host: 'i.local', port: 1, txt: {} });
  direct.stop();
  direct.update({ instance: 'i', host: 'i.local', port: 2, txt: {} });
  direct.stop();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order.slice(3), ['lan.publish:false', 'lan.unpublish:false'], 'a withdrawn announcement is not announced again');

  await advertiseHome(host, { port: 47100, transport: phoneLan(a.bridge) });
  const seen = findHomes({ transport: phoneLan(a.bridge) });
  await settle();
  const tag = homeTag(await host.publicKey());
  for (const junk of [null, 'x', { instance: 5 }, { instance: 'i', port: '1', addresses: [] }, { instance: 'i', port: 1, addresses: 'a' }]) a.emit('lan.up', junk as Json);
  a.emit('lan.up', { instance: 'odd', port: 9, addresses: ['10.0.0.9', 7], txt: { v: '1', id: tag, extra: 5 } });
  assert.deepEqual(seen.urlsFor(await host.publicKey()), ['http://192.168.1.5:47100', 'http://10.0.0.9:9']);
  a.emit('lan.down', { instance: 'odd' });
  a.emit('lan.down', { instance: 9 });
  assert.deepEqual(seen.urlsFor(await host.publicKey()), ['http://192.168.1.5:47100']);
  seen.stop();
});

test('the folder holds up when the app fails halfway, answers too much, or two writes race', async () => {
  const a = wifi().phone('192.168.1.5');
  const real = a.bridge.call.bind(a.bridge);
  let fail: ((name: string, args: Json) => boolean) | null = null;
  const guarded: PhoneBridge['call'] = async (name, args) => {
    if (fail?.(name, args as Json)) throw new Error('the app refused');
    return real(name, args);
  };
  a.bridge.call = guarded;
  // A first listing the app refuses is asked for again, not remembered as an empty folder.
  fail = (name) => name === 'files.list';
  const files = phoneFiles(a.bridge);
  await assert.rejects(files.list(), /refused/);
  fail = null;
  assert.deepEqual(await files.list(), []);

  const rev = await files.write('doc', text('one'), null, 1);
  // The record's write is refused after the data's: the old revision is not served with the new bytes.
  fail = (name, args) => name === 'files.write' && String(args.key).endsWith('.meta');
  await assert.rejects(files.write('doc', text('two'), rev, 2), /refused/);
  fail = null;
  for (const f of [files, phoneFiles(a.bridge)]) {
    assert.equal((await f.list())[0]?.rev, rev);
    await assert.rejects(f.read('doc'), (e: unknown) => e instanceof SyncError && e.code === 'http');
  }
  const next = await files.write('doc', text('two'), rev, 2);
  assert.deepEqual((await files.read('doc'))?.bytes, text('two'));

  // Of two writes that read the same revision, one lands and the other is told so.
  const raced = await Promise.allSettled([files.write('doc', text('three'), next, 3), files.write('doc', text('four'), next, 3)]);
  assert.deepEqual(raced.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.deepEqual((await files.read('doc'))?.bytes, text('three'));
  const fresh = await Promise.allSettled([files.write('new', text('x'), null, 3), files.write('new', text('y'), null, 3)]);
  assert.deepEqual(fresh.map((r) => r.status), ['fulfilled', 'rejected']);

  // A read that lands between a write's data and its record waits for the write, and gets what it wrote.
  let release = (): void => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  a.bridge.call = async (name, args) => {
    if (name === 'files.write' && String((args as Json).key).endsWith('.meta')) await held;
    return real(name, args);
  };
  const three = (await files.list()).find((f) => f.name === 'doc')?.rev as string;
  const writing = files.write('doc', text('three and a half'), three, 4);
  while (!Buffer.from(unb64([...a.files.entries()].find(([k]) => k.endsWith('.bin') && a.files.has(k.replace('.bin', '.meta')) && unb64(a.files.get(k)).length === 16)?.[1] ?? '')).equals(Buffer.from('three and a half'))) await settle();
  const reading = files.read('doc');
  await settle();
  release();
  assert.deepEqual((await reading)?.bytes, text('three and a half'));
  await writing;
  a.bridge.call = guarded;
  await files.write('doc', text('three'), (await reading)?.rev as string, 3);

  // An app that answers more than the part asked for does not widen it.
  a.bridge.call = async (name, args) => (name === 'files.read' && 'start' in args ? b64(text('threeXYZ')) : real(name, args));
  assert.deepEqual(await files.readRange('doc', 1, 3), text('th'));
  a.bridge.call = guarded;

  // A remove the app refuses halfway leaves nothing listed, and the name can be written again.
  fail = (name, args) => name === 'files.remove' && String(args.key).endsWith('.bin');
  await assert.rejects(files.remove('doc'), /refused/);
  fail = null;
  assert.equal(await files.read('doc'), null);
  assert.equal([...a.files.keys()].some((k) => k.endsWith('.bin')), true);
  await files.write('doc', text('again'), null, 4);
  assert.deepEqual((await phoneFiles(a.bridge).read('doc'))?.bytes, text('again'));
  await files.remove('doc');
  await files.remove('new');
  assert.deepEqual([...a.files.keys()], []);
});

test('the listener and the request through the app keep to what was asked of them', async () => {
  const net = wifi();
  const a = net.phone('192.168.1.5');
  const host = createHomeHost({ files: phoneFiles(a.bridge), kv: phoneKv(a.bridge) });
  const said: [string, Json][] = [];
  const real = a.bridge.call.bind(a.bridge);
  a.bridge.call = async (name, args) => {
    said.push([name, args as Json]);
    return real(name, args);
  };
  const answersTo = (id: unknown) => said.filter(([name, args]) => name === 'listen.answer' && args.id === id).map(([, args]) => args.status);

  const listener = await servePhone(a.bridge, host);
  a.emit('listen.request', { id: 'bad-body', method: 'POST', path: '/keepwell-home', body: '!!not base64!!' });
  a.emit('listen.request', { id: 'elsewhere', method: 'POST', path: '/nowhere' });
  await settle();
  assert.deepEqual(answersTo('bad-body'), [400]);
  assert.deepEqual(answersTo('elsewhere'), [404]);
  const elsewhere = said.find(([name, args]) => name === 'listen.answer' && args.id === 'elsewhere')?.[1] ?? {};
  assert.equal((elsewhere.headers as Json)['Access-Control-Allow-Origin'], '*');
  await listener.stop();
  await listener.stop();
  assert.equal(said.filter(([name]) => name === 'listen.stop').length, 1);
  a.emit('listen.request', { id: 'late', method: 'POST', path: '/keepwell-home' });
  await settle();
  assert.deepEqual(answersTo('late'), []);

  // An app that names no real port is told to stop listening, and nothing is left subscribed.
  for (const port of [0, 70000, '4000', null]) {
    said.length = 0;
    a.bridge.call = async (name, args) => {
      said.push([name, args as Json]);
      return name === 'listen.start' ? { port, addresses: [] } : null;
    };
    await assert.rejects(servePhone(a.bridge, host), SyncError);
    assert.deepEqual(said.map(([name]) => name), ['listen.start', 'listen.stop']);
    assert.equal(a.listenerCount(), 0);
  }

  // A host that fails is a 500, a request of exactly the limit is read, and one byte more is not.
  const failing = { handle: async () => Promise.reject(new Error('disk')) } as unknown as typeof host;
  assert.equal((await answerHome(failing, 'POST', '/keepwell-home', new Uint8Array(1))).status, 500);
  assert.equal((await answerHome(host, 'POST', '/keepwell-home', new Uint8Array(MAX_REQUEST_BYTES))).status, 400);

  // The request carries its headers to the app, and only a status a response can have comes back.
  const b = net.phone('192.168.1.6');
  let sent: Json = {};
  let answer: unknown = { status: 200 };
  b.bridge.call = async (_name, args) => {
    sent = args as Json;
    return answer;
  };
  const viaApp = phoneFetch(b.bridge);
  await viaApp('http://192.168.1.5:1/keepwell-home', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: text('x') });
  assert.deepEqual([sent.method, sent.headers, sent.body], ['POST', { 'content-type': 'application/octet-stream' }, b64(text('x'))]);
  for (const status of [100, 199, 600, 999, 200.5]) {
    answer = { status };
    await assert.rejects(viaApp('http://192.168.1.5:1/'), TypeError, String(status));
  }
  for (const status of [204, 205, 304]) {
    answer = { status, body: b64(text('ignored')) };
    assert.equal(await (await viaApp('http://192.168.1.5:1/')).text(), '', String(status));
  }
  // A signal that never fires is let go of once the answer is in.
  const stop = new AbortController();
  let held = 0;
  const add = stop.signal.addEventListener.bind(stop.signal);
  const drop = stop.signal.removeEventListener.bind(stop.signal);
  stop.signal.addEventListener = ((...x: Parameters<typeof add>) => {
    held++;
    add(...x);
  }) as typeof add;
  stop.signal.removeEventListener = ((...x: Parameters<typeof drop>) => {
    held--;
    drop(...x);
  }) as typeof drop;
  answer = { status: 200 };
  await viaApp('http://192.168.1.5:1/', { signal: stop.signal });
  await settle();
  assert.equal(held, 0);
});

test('several browsers share one watch on the Wi-Fi, and only what can be an announcement reaches them', async () => {
  const a = wifi().phone('192.168.1.5');
  const lan = phoneLan(a.bridge);
  const seen: string[] = [];
  const listener = { up: (s: { instance: string; port: number; txt: Record<string, string> }) => void seen.push(`up ${s.instance} ${s.port} ${JSON.stringify(s.txt)}`), down: (i: string) => void seen.push(`down ${i}`) };
  const first = lan.browse(listener);
  const second = lan.browse(listener);
  await settle();
  assert.deepEqual(a.calls.filter((c) => c.startsWith('lan.')), ['lan.browse']);
  for (const port of [-3, 0, 1.5, 65536]) a.emit('lan.up', { instance: 'bad', port, addresses: [] });
  a.emit('lan.up', { instance: 'ok', port: 80, addresses: [], txt: { v: '1', n: 5, o: {} } });
  a.emit('lan.down', { instance: 'ok' });
  a.emit('lan.down', {});
  assert.deepEqual(seen, ['up ok 80 {"v":"1"}', 'up ok 80 {"v":"1"}', 'down ok', 'down ok'], 'each browser hears it once');
  first.stop();
  first.stop();
  await settle();
  assert.deepEqual(a.calls.filter((c) => c.startsWith('lan.')), ['lan.browse'], 'still watched for the other');
  seen.length = 0;
  a.emit('lan.up', { instance: 'ok', port: 80, addresses: [] });
  assert.equal(seen.length, 1);
  // A browser whose listener throws does not keep the sighting from the next, and the error is the caller's to see.
  const errors: unknown[] = [];
  const loud = phoneLan(a.bridge, { onError: (e) => errors.push(e) });
  const broken = loud.browse({ up: () => { throw new Error('up broke'); }, down: () => { throw new Error('down broke'); } });
  const heard: string[] = [];
  const after = loud.browse({ up: (s) => void heard.push(s.instance), down: (i) => void heard.push(i) });
  a.emit('lan.up', { instance: 'ok', port: 80, addresses: [] });
  a.emit('lan.down', { instance: 'ok' });
  assert.deepEqual(heard, ['ok', 'ok']);
  assert.deepEqual(errors.map((e) => (e as Error).message), ['up broke', 'down broke']);
  broken.stop();
  after.stop();
  await settle();
  a.calls.length = 0;
  seen.length = 1;
  second.stop();
  await settle();
  assert.deepEqual(a.calls.filter((c) => c.startsWith('lan.')), ['lan.stopBrowse']);
  assert.equal(a.listenerCount(), 0);
  a.emit('lan.up', { instance: 'ok', port: 80, addresses: [] });
  assert.equal(seen.length, 1);
});

test('a computer\'s listener refuses a request over the limit while it arrives, to any origin', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'keepwell-phone-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const map = new Map<string, string>();
  const host = createHomeHost({ files: folderFiles(dir), kv: { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) } });
  const { server } = await serveHomeOnLan(host, { port: 0, hostname: '127.0.0.1' });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  const url = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  const over = await fetch(`${url}/keepwell-home`, { method: 'POST', body: new Uint8Array(MAX_REQUEST_BYTES + 1) }).then((r) => [r.status, r.headers.get('access-control-allow-origin')], () => 'reset');
  // The server may close the connection before the client has finished sending; either way nothing was read whole.
  assert.ok(over === 'reset' || (over[0] === 413 && over[1] === '*'), JSON.stringify(over));
  const missing = await fetch(`${url}/nowhere`, { method: 'POST', body: 'x' });
  assert.deepEqual([missing.status, missing.headers.get('access-control-allow-origin')], [404, '*']);
});

test('a tag is the start of SHA-256 over a fixed label and the key, worked out without waiting', () => {
  for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000]) {
    const bytes = new Uint8Array(randomBytes(n));
    assert.equal(hex(sha256Sync(bytes)), createHash('sha256').update(bytes).digest('hex'), `${n} bytes`);
  }
  const key = randomBytes(32);
  const tag = createHash('sha256').update('keepwell home lan v1\n').update(key).digest('hex').slice(0, 32);
  assert.equal(homeTag(key.toString('base64')), tag);
  assert.equal(homeTag(key.toString('base64url')), tag);
  // ASCII text that is no key still gives the tag Node's forgiving decoder gave, and matches nothing.
  for (const odd of ['', 'x', 'not a key!', 'AAAA=AAAA', 'ab\ncd', 'A-_/+=']) {
    assert.equal(homeTag(odd), createHash('sha256').update('keepwell home lan v1\n').update(Buffer.from(odd.replace(/-/g, '+').replace(/_/g, '/'), 'base64')).digest('hex').slice(0, 32), JSON.stringify(odd));
  }
});

test('the phone entry bundles for a web view with nothing from Node in it', async () => {
  const entry = fileURLToPath(new URL('../src/phone.ts', import.meta.url));
  const result = await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser', target: ['safari17', 'chrome120'], write: false, logLevel: 'silent' });
  const code = result.outputFiles[0]?.text ?? '';
  assert.ok(code.includes('keepwell-home'));
  assert.equal(/\bnode:|bonjour-service|\bBuffer\b|process\.pid/.test(code), false);
  // The Node entry does not bundle for a browser, so the check above can fail.
  await assert.rejects(build({ entryPoints: [fileURLToPath(new URL('../src/node.ts', import.meta.url))], bundle: true, format: 'esm', platform: 'browser', write: false, logLevel: 'silent' }));
});
