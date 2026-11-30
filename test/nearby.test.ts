import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, downloadFile, nearbyShare, openNearbyLink } from '../src/index.js';
import type { SyncNearbyShare } from '../src/index.js';
import { serveNearbyOnLan } from '../src/node.js';
import { b64url, fields, fromB64url, hex, sha256 } from '../src/bytes.js';
import { newSigningKey, signAsDevice } from '../src/deviceSign.js';
import { fileKeyId } from '../src/files.js';
import { formatShareLink, parseShareLink, sealHead } from '../src/shares.js';
import { verifyDeviceSignature } from '../src/deviceSign.js';

const FILE = 'a'.repeat(32);
const VERSION = 'b'.repeat(32);
const SHARE = 'c'.repeat(32);
const CHUNK = 65_536;
const CARD = { name: 'photo.jpg', type: 'image/jpeg', size: 200_000, from: 'Joe' };
const key = () => crypto.getRandomValues(new Uint8Array(32));
const bytesOf = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7919) % 251);
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;

async function sender(content = bytesOf(200_000)) {
  const fileKey = key();
  const linkKey = key();
  const link = formatShareLink('https://share.trytiamat.com/', SHARE, linkKey);
  const head = { version: VERSION, keyId: await fileKeyId(fileKey), counter: 1234 };
  const nearby = await nearbyShare({ fileId: FILE, fileKey, version: VERSION, link, card: { ...CARD, size: content.length }, head, chunkBytes: CHUNK }, content);
  return { fileKey, linkKey, link, nearby, content };
}

/** A fetch that hands each request to `nearby`, as a listener at 192.168.1.20:47200 would. */
function lan(nearby: SyncNearbyShare, o: { down?: boolean; tamper?: (object: string, res: Response) => Promise<Response> } = {}) {
  const asked: string[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (o.down || url.host !== '192.168.1.20:47200') throw new TypeError('fetch failed');
    const auth = new Headers(init?.headers).get('authorization');
    const a = await nearby.answer(init?.method ?? 'GET', url.pathname, auth);
    asked.push(url.pathname.split('/').slice(3).join('/'));
    const res = new Response(a.body && a.status !== 204 ? (a.body as Uint8Array<ArrayBuffer>) : null, { status: a.status, headers: a.headers });
    return o.tamper ? o.tamper(url.pathname.split('/').slice(3).join('/'), res) : res;
  }) as typeof fetch;
  return { fetch: f, asked };
}
const ADDR = [{ address: '192.168.1.20', port: 47200 }];

test('a QR link opens through the sender device alone, and the whole file comes from it', async () => {
  const { nearby, content, fileKey } = await sender();
  const qr = nearby.link(ADDR);
  assert.ok(qr.startsWith(`https://share.trytiamat.com/${SHARE}#`));
  assert.equal(parseShareLink(qr)?.shareId, SHARE, 'the QR link still opens online');
  const net = lan(nearby);
  const opened = await openNearbyLink(qr, { fetch: net.fetch });
  assert.ok(opened);
  assert.equal(opened.fileId, FILE);
  assert.deepEqual(opened.fileKey, fileKey);
  assert.deepEqual(opened.card, CARD);
  const out = new Uint8Array(content.length);
  let head = 0;
  // The index is worked out from the source after the first ask, so the download waits for it once.
  await downloadFile([opened.route], opened, { write: async (at, b) => void out.set(b, at), onHead: (h) => void (head = h.counter), waitMs: 10_000 });
  assert.deepEqual(out, content);
  assert.equal(head, 1234, 'the head served nearby carries the counter of the head the sender wrote');
});

test('a link with no hint is not nearby, and the plain link carries none', async () => {
  const { link } = await sender();
  assert.equal(await openNearbyLink(link), null);
  assert.equal(parseShareLink(link)?.nearby, null);
});

test('a device that holds the link but not the signing key cannot pass off its own file', async () => {
  const { nearby, fileKey } = await sender();
  const qr = nearby.link(ADDR);
  const impostor = await newSigningKey();
  // Re-signs every signed object with its own key, as a second link holder on the network could.
  const resign = async (object: string, res: Response) => {
    if (!res.headers.has('X-Keepwell-Key')) return res;
    const body = new Uint8Array(await res.arrayBuffer());
    const sig = await signAsDevice(impostor.privateKey, fields('lan files', 1, SHARE, object, hex(await sha256(body))));
    return new Response(body, { status: 200, headers: { 'X-Keepwell-Key': impostor.sig, 'X-Keepwell-Signature': b64url(sig) } });
  };
  await assert.rejects(openNearbyLink(qr, { fetch: lan(nearby, { tamper: resign }).fetch }), isCode('unreadable'));
  // A head of its own, sealed under the file key every link holder has, signed by nothing the link names.
  const forged = async (object: string, res: Response) =>
    object === 'head' ? new Response(await sealHead({ fileId: FILE, fileKey, version: 'd'.repeat(32), counter: 9e12 }), { status: 200, headers: Object.fromEntries(res.headers) }) : res;
  const opened = await openNearbyLink(qr, { fetch: lan(nearby, { tamper: forged }).fetch });
  assert.ok(opened);
  await assert.rejects(opened.route.read('head'), isCode('unreadable'));
  // Unsigned answers are refused too.
  const strip = async (object: string, res: Response) => (object === 'card' ? new Response(await res.arrayBuffer(), { status: 200 }) : res);
  await assert.rejects(openNearbyLink(qr, { fetch: lan(nearby, { tamper: strip }).fetch }), isCode('unreadable'));
});

test('a chunk needs no signature: the index the link vouches for names it', async () => {
  const { nearby } = await sender();
  const qr = nearby.link(ADDR);
  const garble = async (object: string, res: Response) => {
    if (!/\/\d+\./.test(object) || res.status !== 200) return res;
    const body = new Uint8Array(await res.arrayBuffer());
    body[body.length - 1] = (body[body.length - 1] as number) ^ 1;
    return new Response(body, { status: 200 });
  };
  const opened = await openNearbyLink(qr, { fetch: lan(nearby, { tamper: garble }).fetch });
  assert.ok(opened);
  await assert.rejects(
    downloadFile([opened.route], opened, { write: async () => {}, waitMs: 10_000 }),
    isCode('unreadable'),
  );
});

test('only a request carrying the link\'s access value is served, and only for this share', async () => {
  const { nearby } = await sender();
  const path = `/keepwell-nearby/${SHARE}/head`;
  assert.equal((await nearby.answer('GET', path, null)).status, 404);
  assert.equal((await nearby.answer('GET', path, 'Bearer nope')).status, 404);
  const net = lan(nearby);
  const opened = await openNearbyLink(nearby.link(ADDR), { fetch: net.fetch });
  assert.ok(opened);
  // assert.ok rather than equal: a failing equal on a 64 KiB array builds a diff that can take gigabytes.
  assert.ok((await opened.route.read('../head')) === null);
  assert.ok((await opened.route.read(`${'d'.repeat(32)}/index`)) === null, 'another version is not served');
  assert.ok((await opened.route.read(`${VERSION}/0.${'0'.repeat(32)}`)) === null, 'a chunk under a wrong tag is not served');
  assert.equal((await nearby.answer('GET', `/keepwell-nearby/${'d'.repeat(32)}/head`, 'Bearer x')).status, 404);
  assert.equal((await nearby.answer('OPTIONS', path, null)).status, 204, 'a browser preflight is answered');
  assert.equal((await nearby.answer('POST', path, null)).status, 404);
});

test('an address that does not answer is passed over, and none answering is `http`', async () => {
  const { nearby } = await sender();
  const qr = nearby.link([{ address: '10.0.0.9', port: 1 }, ...ADDR]);
  const opened = await openNearbyLink(qr, { fetch: lan(nearby).fetch });
  assert.equal(opened?.fileId, FILE);
  await assert.rejects(openNearbyLink(qr, { fetch: lan(nearby, { down: true }).fetch }), isCode('http'));
});

test('the hint holds at most four IPv4 or IPv6 addresses and nothing else, and a later format asks for an update', async () => {
  const { nearby, link } = await sender();
  const qr = nearby.link([
    { address: '192.168.1.20', port: 47200 },
    { address: 'fd00::1:2', port: 47200 },
    { address: '10.0.0.2', port: 9 },
    { address: '10.0.0.3', port: 9 },
    { address: '10.0.0.4', port: 9 },
  ]);
  const hint = fromB64url(parseShareLink(qr)?.nearby ?? '');
  assert.equal(hint.length, 1 + 16 + 7 + 19 + 7 + 7, 'the fifth address is left out');
  assert.throws(() => nearby.link([]), TypeError);
  assert.throws(() => nearby.link([{ address: 'printer.local', port: 1 }]), TypeError);
  assert.throws(() => nearby.link([{ address: '300.1.1.1', port: 1 }]), TypeError);
  assert.throws(() => nearby.link([{ address: '10.0.0.1', port: 0 }]), TypeError);
  const later = new Uint8Array(hint);
  later[0] = 2;
  const base = link.split('#')[0];
  const keyPart = parseShareLink(link) as { linkKey: Uint8Array };
  await assert.rejects(openNearbyLink(`${base}#${b64url(keyPart.linkKey)}.${b64url(later)}`), isCode('update-needed'));
  await assert.rejects(openNearbyLink(`${base}#${b64url(keyPart.linkKey)}.${b64url(hint.slice(0, 20))}`), isCode('invalid-name'));
  assert.equal(parseShareLink(`${qr}.more`), null);
});

test('on Node the share is served over real HTTP', async () => {
  const content = bytesOf(150_000);
  const { nearby } = await sender(content);
  const served = await serveNearbyOnLan(nearby, { hostname: '127.0.0.1' });
  try {
    assert.deepEqual(served.addresses.map((a) => a.address), ['127.0.0.1']);
    const opened = await openNearbyLink(served.link);
    assert.ok(opened);
    const out = new Uint8Array(content.length);
    await downloadFile([opened.route], opened, { write: async (at, b) => void out.set(b, at), waitMs: 10_000 });
    assert.deepEqual(out, content);
  } finally {
    await new Promise<void>((resolve) => served.server.close(() => resolve()));
  }
});

const fromSender = (a: { status: number; headers: Readonly<Record<string, string>>; body?: Uint8Array }) => new Response(a.body ? (a.body as Uint8Array<ArrayBuffer>) : null, { status: a.status, headers: a.headers });
const objectOf = (input: string | URL | Request) => new URL(String(input)).pathname.split('/').slice(3).join('/');

test('a second link holder that serves its own index and chunks gets nothing of its file written', async () => {
  const fileKey = key();
  const linkKey = key();
  const link = formatShareLink('https://share.trytiamat.com/', SHARE, linkKey);
  const head = { version: VERSION, keyId: await fileKeyId(fileKey), counter: 7 };
  const real = bytesOf(200_000);
  const fake = real.map((b) => b ^ 0x5a);
  const make = (content: Uint8Array) => nearbyShare({ fileId: FILE, fileKey, version: VERSION, link, card: CARD, head, chunkBytes: CHUNK }, content);
  const sender = await make(real);
  const forger = await make(fake);
  const impostor = await newSigningKey();
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const object = objectOf(input);
    const auth = new Headers(init?.headers).get('authorization');
    // The real share and head, which it could have watched go by, and the rest its own, the index signed by itself.
    const own = object.endsWith('/index') || /\/\d+\./.test(object);
    const a = await (own ? forger : sender).answer('GET', new URL(String(input)).pathname, auth);
    if (own && object.endsWith('/index') && a.body) {
      const sig = await signAsDevice(impostor.privateKey, fields('lan files', 1, SHARE, object, hex(await sha256(new Uint8Array(a.body)))));
      return new Response(a.body as Uint8Array<ArrayBuffer>, { status: 200, headers: { 'X-Keepwell-Key': impostor.sig, 'X-Keepwell-Signature': b64url(sig) } });
    }
    return fromSender(a);
  }) as typeof fetch;
  const opened = await openNearbyLink(sender.link(ADDR), { fetch: f });
  assert.ok(opened);
  const out = new Uint8Array(real.length);
  let wrote = 0;
  await assert.rejects(
    downloadFile([opened.route], opened, { write: async (at, b) => {
        out.set(b, at);
        wrote++;
      },
      waitMs: 6_000 }),
    isCode('unreadable'),
  );
  assert.equal(wrote, 0);
});

test('each signature covers the share id, the object name and the bytes, as SPEC.md says', async () => {
  const { nearby } = await sender();
  const qr = nearby.link(ADDR);
  const access = `Bearer ${b64url((await (await import('../src/bytes.js')).hkdf(parseShareLink(qr)?.linkKey as Uint8Array, 'keepwell lan files v1 access')).slice(0, 16))}`;
  const a = await nearby.answer('GET', `/keepwell-nearby/${SHARE}/head`, access);
  const body = a.body as Uint8Array;
  const sig = fromB64url(a.headers['X-Keepwell-Signature'] as string);
  const keyText = a.headers['X-Keepwell-Key'] as string;
  const over = async (share: string, object: string) => verifyDeviceSignature(keyText, sig, fields('lan files', 1, share, object, hex(await sha256(new Uint8Array(body)))));
  assert.equal(await over(SHARE, 'head'), true);
  assert.equal(await over('d'.repeat(32), 'head'), false);
  assert.equal(await over(SHARE, 'card'), false);
  // The same signed bytes under another object's name are refused.
  const swap = (async (input: string | URL | Request, init?: RequestInit) => {
    const object = objectOf(input);
    const path = object === 'card' ? `/keepwell-nearby/${SHARE}/head` : new URL(String(input)).pathname;
    return fromSender(await nearby.answer('GET', path, new Headers(init?.headers).get('authorization')));
  }) as typeof fetch;
  await assert.rejects(openNearbyLink(qr, { fetch: swap }), isCode('unreadable'));
});

test('a share the link holder signed itself is refused even when everything else is real', async () => {
  const { nearby } = await sender();
  const impostor = await newSigningKey();
  const net = lan(nearby, {
    tamper: async (object, res) => {
      if (object !== 'share') return res;
      const body = new Uint8Array(await res.arrayBuffer());
      const sig = await signAsDevice(impostor.privateKey, fields('lan files', 1, SHARE, object, hex(await sha256(body))));
      return new Response(body, { status: 200, headers: { 'X-Keepwell-Key': impostor.sig, 'X-Keepwell-Signature': b64url(sig) } });
    },
  });
  await assert.rejects(openNearbyLink(nearby.link(ADDR), { fetch: net.fetch }), isCode('unreadable'));
});

test('a reader refuses a hint with five addresses, bytes after the last one, or port 0', async () => {
  const { nearby, link } = await sender();
  const hint = fromB64url(parseShareLink(nearby.link(ADDR))?.nearby ?? '');
  const base = `${link.split('#')[0]}#${b64url((parseShareLink(link) as { linkKey: Uint8Array }).linkKey)}`;
  const entry = hint.slice(17);
  const with_ = (bytes: Uint8Array) => openNearbyLink(`${base}.${b64url(bytes)}`, { fetch: lan(nearby).fetch });
  const join = (...parts: Uint8Array[]) => Uint8Array.from(parts.flatMap((p) => [...p]));
  assert.ok(await with_(join(hint.slice(0, 17), entry, entry, entry, entry)), 'four is the most');
  await assert.rejects(with_(join(hint.slice(0, 17), entry, entry, entry, entry, entry)), isCode('invalid-name'));
  await assert.rejects(with_(join(hint, Uint8Array.of(0))), isCode('invalid-name'));
  const port0 = new Uint8Array(hint);
  port0[port0.length - 1] = 0;
  port0[port0.length - 2] = 0;
  await assert.rejects(with_(port0), isCode('invalid-name'));
  await assert.rejects(with_(hint.slice(0, 17)), isCode('invalid-name'), 'no address at all');
  assert.throws(() => nearby.link([{ address: '01.2.3.4', port: 1 }]), TypeError);
  assert.throws(() => nearby.link([{ address: '::', port: 1 }]), TypeError);
  assert.throws(() => nearby.link([{ address: '0.0.0.0', port: 1 }]), TypeError);
});

test('each address gets its own deadline, and an answer that is not the device does not end the open', async () => {
  const { nearby } = await sender();
  const qr = nearby.link([{ address: '10.0.0.9', port: 1 }, ...ADDR]);
  const silent = lan(nearby);
  const stalls = (async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input)).host === '10.0.0.9:1')
      // Gives up by itself after 3 s, so a missing deadline fails the test rather than hanging it.
      return new Promise<Response>((_, reject) => {
        const t = setTimeout(() => reject(new TypeError('fetch failed')), 3_000);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            reject(init.signal?.reason);
          },
          { once: true },
        );
      });
    return silent.fetch(input, init);
  }) as typeof fetch;
  const started = Date.now();
  // AbortSignal.timeout does not hold the process open, and nothing else here would.
  const alive = setInterval(() => {}, 50);
  const opened = await openNearbyLink(qr, { fetch: stalls, probeMs: 200 }).finally(() => clearInterval(alive));
  assert.equal(opened?.fileId, FILE);
  assert.ok(Date.now() - started < 2_000);
  const stranger = (async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input)).host === '10.0.0.9:1') return new Response(null, { status: 404 });
    return silent.fetch(input, init);
  }) as typeof fetch;
  assert.equal((await openNearbyLink(qr, { fetch: stranger }))?.fileId, FILE, 'a 404 from something else is passed over');
  const liar = (async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input)).host === '10.0.0.9:1') return new Response('x', { status: 200 });
    return silent.fetch(input, init);
  }) as typeof fetch;
  assert.equal((await openNearbyLink(qr, { fetch: liar }))?.fileId, FILE, 'unsigned bytes from something else are passed over');
});

test('a source that fails is answered 500 and read again on the next ask; at most four chunks are sealed at once', async () => {
  const content = bytesOf(10 * CHUNK);
  let broken = true;
  let reading = 0;
  let most = 0;
  const source = {
    size: content.length,
    read: async (start: number, end: number) => {
      reading++;
      most = Math.max(most, reading);
      await new Promise((r) => setTimeout(r, 5));
      reading--;
      if (broken) throw new Error('disk gone');
      return content.subarray(start, end);
    },
  };
  const fileKey = key();
  const linkKey = key();
  const link = formatShareLink('https://share.trytiamat.com/', SHARE, linkKey);
  const nearby = await nearbyShare({ fileId: FILE, fileKey, version: VERSION, link, card: CARD, head: { version: VERSION, keyId: await fileKeyId(fileKey), counter: 1 }, chunkBytes: CHUNK }, source);
  const access = `Bearer ${b64url((await (await import('../src/bytes.js')).hkdf(linkKey, 'keepwell lan files v1 access')).slice(0, 16))}`;
  const index = `/keepwell-nearby/${SHARE}/${VERSION}/index`;
  assert.equal((await nearby.answer('GET', index, access)).status, 404, 'not yet');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await nearby.answer('GET', index, access)).status, 500);
  broken = false;
  assert.equal((await nearby.answer('GET', index, access)).status, 404, 'working it out again');
  for (let i = 0; i < 100 && (await nearby.answer('GET', index, access)).status !== 200; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal((await nearby.answer('GET', index, access)).status, 200);
  const opened = await openNearbyLink(nearby.link(ADDR), { fetch: lan(nearby).fetch });
  assert.ok(opened);
  const out = new Uint8Array(content.length);
  await downloadFile([opened.route], opened, { write: async (at, b) => void out.set(b, at), waitMs: 6_000 });
  assert.deepEqual(out, content);
  const tagNames: string[] = [];
  const { openFileVersion } = await import('../src/files.js');
  const v = await openFileVersion((await opened.route.read(`${VERSION}/index`)) as Uint8Array, FILE, fileKey, VERSION);
  for (let n = 0; n < 10; n++) tagNames.push(v.nameOf(n));
  most = 0;
  // Twice, so a slot handed to a waiter is not also given back.
  for (let burst = 0; burst < 2; burst++) {
    const answers = await Promise.all([...tagNames, ...tagNames].map((name) => nearby.answer('GET', `/keepwell-nearby/${SHARE}/${name}`, access)));
    assert.ok(answers.every((a) => a.status === 200));
  }
  assert.ok(most <= 4, `at most four reads at once, not ${most}`);
});

/** A fetch for which 10.0.0.9:1 never answers, giving up by itself after 3 s, and every other address is `nearby`'s. */
function withSilent(nearby: SyncNearbyShare, silentOn: (object: string) => boolean = () => true) {
  const net = lan(nearby);
  const silentAsked: string[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const object = objectOf(input);
    const silent = new URL(String(input)).host === '10.0.0.9:1' || (new URL(String(input)).host === '192.168.1.20:47200' && silentOn(object) && object === 'card');
    if (!silent) return net.fetch(input, init);
    if (new URL(String(input)).host === '10.0.0.9:1') silentAsked.push(object);
    return new Promise<Response>((_, reject) => {
      const t = setTimeout(() => reject(new TypeError('fetch failed')), 3_000);
      init?.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          reject(init.signal?.reason);
        },
        { once: true },
      );
    });
  }) as typeof fetch;
  return { fetch: f, silentAsked };
}

test('a silent address after the device holds up no download', async () => {
  const { nearby, content } = await sender();
  const net = withSilent(nearby, () => false);
  const opened = await openNearbyLink(nearby.link([...ADDR, { address: '10.0.0.9', port: 1 }]), { fetch: net.fetch });
  assert.ok(opened);
  const out = new Uint8Array(content.length);
  const started = Date.now();
  await downloadFile([opened.route], opened, { write: async (at, b) => void out.set(b, at), waitMs: 10_000 });
  assert.deepEqual(out, content);
  assert.deepEqual(net.silentAsked, [], "the device's own \"not yet\" for the index is the answer");
  assert.ok(Date.now() - started < 2_900, `took ${Date.now() - started} ms`);
});

test('the open gives `http` when every address or the card stalls past its deadline', async () => {
  const { nearby } = await sender();
  const alive = setInterval(() => {}, 50);
  try {
    const allSilent = withSilent(nearby);
    await assert.rejects(openNearbyLink(nearby.link([{ address: '10.0.0.9', port: 1 }]), { fetch: allSilent.fetch, probeMs: 200 }), isCode('http'));
    const cardStalls = withSilent(nearby, (object) => object === 'card');
    const started = Date.now();
    await assert.rejects(openNearbyLink(nearby.link(ADDR), { fetch: cardStalls.fetch, probeMs: 200 }), isCode('http'));
    assert.ok(Date.now() - started < 1_500, 'the card has the same deadline as the share');
  } finally {
    clearInterval(alive);
  }
});

test('serveNearbyOnLan leaves nothing listening when it cannot make the link', async () => {
  const { nearby } = await sender();
  const port = 47_391;
  const NEARBY = `/keepwell-nearby/${SHARE}/head`;
  await assert.rejects(serveNearbyOnLan(nearby, { hostname: 'localhost', port }), TypeError);
  await assert.rejects(fetch(`http://localhost:${port}${NEARBY}`), TypeError, 'nothing answers on the port');
});

test('a value that differs from the access value anywhere, or in length, is refused', async () => {
  const { nearby } = await sender();
  let access = '';
  const net = lan(nearby);
  const seen = (async (input: string | URL | Request, init?: RequestInit) => {
    access = new Headers(init?.headers).get('authorization') ?? access;
    return net.fetch(input, init);
  }) as typeof fetch;
  assert.ok(await openNearbyLink(nearby.link(ADDR), { fetch: seen }));
  const path = `/keepwell-nearby/${SHARE}/head`;
  assert.equal((await nearby.answer('GET', path, access)).status, 200);
  const flip = (s: string, at: number) => s.slice(0, at) + (s[at] === 'A' ? 'B' : 'A') + s.slice(at + 1);
  for (const wrong of [flip(access, access.length - 1), flip(access, 'Bearer '.length), `${access}A`, access.slice(0, -1), access.toLowerCase(), '']) {
    assert.equal((await nearby.answer('GET', path, wrong)).status, 404, JSON.stringify(wrong));
  }
});
