/** keepwell file sharing: envelopes to an account and under a link, the head, re-sealing after a new key, revoking. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SHARE_REPORT_REASONS, SYNC_FILE_CHUNK_BYTES, SyncError, createSync, describeSyncError, downloadFile, fileShares, memoryKeyStore, memorySyncProvider, nearbyShare, openNearbyLink, openShareLink, readFileVersion } from '../src/index.js';
import type { Sync, SyncRetiredKeys } from '../src/index.js';
import { fields, hkdf } from '../src/bytes.js';
import { fileKeyId } from '../src/files.js';
import { formatShareLink, headKeyId, openFromAccount, openHead, openOwnerCopy, openShareCard, openUnderLink, parseShareLink, sealHead, sealOwnerCopy, sealShareCard, sealToAccount, sealUnderLink, shareKeyOf } from '../src/shares.js';
import { type PinFile, usePinFile } from '../src/sharePins.js';
import { memoryPinFile } from './helpers/pinFile.js';

const ORIGIN = 'https://account.trytiamat.com';
const FILE = '0123456789abcdef0123456789abcdef';
const V1 = 'aa'.repeat(16);
const V2 = 'bb'.repeat(16);
const key = () => crypto.getRandomValues(new Uint8Array(32));
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const str = (b: Uint8Array | null) => (b === null ? null : new TextDecoder().decode(b));

/** The account server's share routes as SPEC.md "Sharing files" describes them, for accounts signed in by token. */
function shareServer({ linksOn = true, tellsNoObject = false } = {}) {
  const clock = { now: 1_000_000 };
  const requests: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const reports: { path: string; signedIn: boolean; body: unknown }[] = [];
  const accounts = new Map<string, { id: string; email: string; publicKey?: string; objects: Map<string, Uint8Array>; read?: (name: string) => Uint8Array | undefined }>();
  const shares = new Map<string, { id: string; owner: string; fileId: string; kind: 'account' | 'link'; recipient: string | null; envelope: string; ownerCopy: string | null; createdAt: number; updatedAt: number; blocked: boolean; expiresAt: number | null; maxOpens: number | null; opens: number; receivedAt: number | null; transit: boolean }>();
  let next = 1;
  const add = (token: string, email: string) => accounts.set(token, { id: `acct-${email}`, email, objects: new Map() });
  const byId = (id: string) => [...accounts.values()].find((a) => a.id === id);
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    requests.push(`${method} ${url.pathname}`);
    const auth = new Headers(init.headers).get('authorization');
    const me = auth ? accounts.get(auth.replace(/^Bearer /, '')) : undefined;
    if (auth && !me) return new Response('', { status: 401 });
    const body: { fileId?: string; kind?: string; recipientId?: string; envelope?: string; ownerCopy?: string; publicKey?: string; email?: string; expiresAt?: number; maxOpens?: number; transit?: boolean } = init.body ? JSON.parse(String(init.body)) : {};
    if (init.body) bodies.push(body);
    if (method === 'POST' && /^\/v1\/shares\/[0-9a-f]{32}\/report$/.test(url.pathname)) {
      // As the account server does: a link's report is kept, an account share's only from its recipient, and every report is answered alike.
      const s = shares.get(url.pathname.split('/')[3] as string);
      if (s && (s.kind === 'link' || (me !== undefined && s.recipient === me.id))) reports.push({ path: url.pathname, signedIn: auth !== null, body });
      return new Response(null, { status: 204 });
    }
    const read = /^\/v1\/shares\/([0-9a-f]{32})(?:\/(o\/[^/]+|received))?$/.exec(url.pathname);
    if (read && (method === 'GET' || read[2] === 'received')) {
      const s = shares.get(read[1] as string);
      const allowed = s && (s.kind === 'link' ? linksOn : me && (me.id === s.recipient || me.id === s.owner));
      if (!s || !allowed) return Response.json({ error: 'not_found' }, { status: 404 });
      if (s.blocked) return Response.json({ error: 'taken_down' }, { status: 451 });
      if (s.expiresAt !== null && s.expiresAt <= clock.now) return s.kind === 'link' ? Response.json({ error: 'ended' }, { status: 410 }) : Response.json({ error: 'not_found' }, { status: 404 });
      if (read[2] === 'received') {
        if (me?.id !== s.owner) s.receivedAt ??= clock.now;
        return new Response(null, { status: 204 });
      }
      if (!read[2]) {
        if (s.kind === 'link' && me?.id !== s.owner) {
          if (s.maxOpens !== null && s.opens >= s.maxOpens) return Response.json({ error: 'ended' }, { status: 410 });
          s.opens++;
        }
        return Response.json({ id: s.id, fileId: s.fileId, kind: s.kind, envelope: s.envelope, expiresAt: s.expiresAt });
      }
      const name = decodeURIComponent(read[2].slice(2));
      const owner = byId(s.owner);
      const bytes = name.startsWith(`files/${s.fileId}/`) ? (owner?.read?.(name) ?? owner?.objects.get(name)) : undefined;
      return bytes ? new Response(new Uint8Array(bytes)) : Response.json({ error: tellsNoObject ? 'no_object' : 'not_found' }, { status: 404 });
    }
    if (!me) return new Response('', { status: 401 });
    if (url.pathname === '/v1/share-key') {
      if (method === 'PUT') {
        me.publicKey = body.publicKey;
        return new Response(null, { status: 204 });
      }
      return me.publicKey ? Response.json({ publicKey: me.publicKey }) : Response.json({ error: 'not_found' }, { status: 404 });
    }
    if (url.pathname === '/v1/share-key/lookup') {
      // As the account server does, the email is trimmed and lowercased before it is looked up.
      const found = [...accounts.values()].find((a) => a.email === body.email?.trim().toLowerCase() && a.publicKey);
      return found ? Response.json({ accountId: found.id, publicKey: found.publicKey }) : Response.json({ error: 'not_found' }, { status: 404 });
    }
    if (url.pathname === '/v1/shares' && method === 'POST') {
      if (body.kind === 'link' && !linksOn) return Response.json({ error: 'links_off' }, { status: 403 });
      const id = (next++).toString(16).padStart(32, '0');
      shares.set(id, { id, owner: me.id, fileId: body.fileId as string, kind: body.kind as 'account' | 'link', recipient: body.recipientId ?? null, envelope: body.envelope as string, ownerCopy: body.ownerCopy ?? null, createdAt: next, updatedAt: next, blocked: false, expiresAt: body.expiresAt ?? (body.kind === 'link' ? clock.now + 7 * 86_400_000 : null), maxOpens: body.maxOpens ?? (body.kind === 'link' ? 20 : null), opens: 0, receivedAt: null, transit: body.transit === true });
      return Response.json({ id });
    }
    if (url.pathname === '/v1/shares' && method === 'GET') {
      const fileId = url.searchParams.get('fileId');
      const mine = [...shares.values()].filter((s) => s.owner === me.id && (fileId === null || s.fileId === fileId));
      return Response.json({
        shares: mine.map((s) => ({ id: s.id, fileId: s.fileId, kind: s.kind, recipientId: s.recipient, recipientEmail: s.recipient ? byId(s.recipient)?.email : null, recipientPublicKey: s.recipient ? (byId(s.recipient)?.publicKey ?? null) : null, envelope: s.envelope, ownerCopy: s.ownerCopy, createdAt: s.createdAt, updatedAt: s.updatedAt, blocked: s.blocked, expiresAt: s.expiresAt, maxOpens: s.maxOpens, opens: s.opens, receivedAt: s.receivedAt, transit: s.transit })),
      });
    }
    if (url.pathname === '/v1/shares/inbox') {
      const mine = [...shares.values()].filter((s) => s.recipient === me.id && !s.blocked);
      return Response.json({ shares: mine.map((s) => ({ id: s.id, fileId: s.fileId, ownerId: s.owner, ownerEmail: byId(s.owner)?.email ?? null, envelope: s.envelope, createdAt: s.createdAt, updatedAt: s.updatedAt, expiresAt: s.expiresAt })) });
    }
    const one = /^\/v1\/shares\/([0-9a-f]{32})$/.exec(url.pathname);
    const s = one ? shares.get(one[1] as string) : undefined;
    if (!s || s.owner !== me.id) return Response.json({ error: 'not_found' }, { status: 404 });
    if (method === 'PUT') {
      s.envelope = body.envelope as string;
      if (body.ownerCopy !== undefined) s.ownerCopy = body.ownerCopy;
      s.updatedAt = next++;
      return new Response(null, { status: 204 });
    }
    if (method === 'DELETE') {
      shares.delete(s.id);
      return new Response(null, { status: 204 });
    }
    return new Response('', { status: 405 });
  }) as typeof fetch;
  return { fetch: fetchFn, add, accounts, shares, clock, requests, bodies, reports };
}

/** The slice of a paired {@link Sync} that sharing uses, over a fixed account key and retired keys. */
function fakeSync(token: string, account: { key: Uint8Array; retired?: Uint8Array[] }, pinFile?: PinFile): Sync {
  const sync = {
    accessToken: async () => token,
    accountKey: async () => account.key,
    retiredKeys: async (): Promise<SyncRetiredKeys> => ({ keys: (account.retired ?? []).map((k) => ({ keyId: '', accountKey: k, vaultKey: undefined })), lockedFiles: new Set<string>() }),
  } as unknown as Sync;
  usePinFile(sync, pinFile ?? memoryPinFile());
  return sync;
}

function setup(o: { linksOn?: boolean; tellsNoObject?: boolean } = {}) {
  const server = shareServer(o);
  server.add('owner', 'owner@example.com');
  server.add('friend', 'friend@example.com');
  server.add('stranger', 'stranger@example.com');
  const ownerAccount = { key: key(), retired: [] as Uint8Array[] };
  const friendAccount = { key: key(), retired: [] as Uint8Array[] };
  const opts = { origin: ORIGIN, fetch: server.fetch, linkBase: 'https://trytiamat.com/s/', retries: 0 };
  const ownerPins = memoryPinFile();
  const owner = fileShares(fakeSync('owner', ownerAccount, ownerPins), opts);
  const friend = fileShares(fakeSync('friend', friendAccount), opts);
  const objects = server.accounts.get('owner')?.objects as Map<string, Uint8Array>;
  return { server, owner, friend, ownerAccount, friendAccount, ownerPins, opts, objects };
}

test('an account envelope opens only with the recipient sharing key and only for its file', async () => {
  const fileKey = key();
  const friend = await shareKeyOf(key());
  const other = await shareKeyOf(key());
  const envelope = await sealToAccount({ fileId: FILE, fileKey, to: friend.publicKey });
  const opened = await openFromAccount({ fileId: FILE, envelope, keys: [other, friend] });
  assert.deepEqual(opened?.fileKey, fileKey);
  assert.equal(opened?.keyId, await fileKeyId(fileKey));
  assert.equal(await openFromAccount({ fileId: FILE, envelope, keys: [other] }), null);
  assert.equal(await openFromAccount({ fileId: 'f'.repeat(32), envelope, keys: [friend] }), null, 'moved to another file');
  const e = JSON.parse(envelope) as Record<string, string>;
  assert.equal(await openFromAccount({ fileId: FILE, envelope: JSON.stringify({ ...e, to: other.publicKey }), keys: [other, friend] }), null, 'relabeled to another recipient');
  assert.equal(await openFromAccount({ fileId: FILE, envelope: JSON.stringify({ ...e, keyId: '0'.repeat(32) }), keys: [friend] }), null);
  assert.equal(await openFromAccount({ fileId: FILE, envelope: 'not json', keys: [friend] }), null);
  assert.ok(!envelope.includes(Buffer.from(fileKey).toString('base64url')), 'the key is not in the clear');
});

test('the sharing key is the same on every device holding the account key and changes with it', async () => {
  const k = key();
  assert.equal((await shareKeyOf(k)).publicKey, (await shareKeyOf(new Uint8Array(k))).publicKey);
  assert.notEqual((await shareKeyOf(k)).publicKey, (await shareKeyOf(key())).publicKey);
  assert.match((await shareKeyOf(k)).publicKey, /^[A-Za-z0-9_-]{43}$/);
});

test('a link envelope and the owner copy open only with their own keys', async () => {
  const fileKey = key();
  const linkKey = key();
  const accountKey = key();
  const envelope = await sealUnderLink({ fileId: FILE, fileKey, linkKey });
  assert.deepEqual((await openUnderLink({ fileId: FILE, envelope, linkKey }))?.fileKey, fileKey);
  assert.equal(await openUnderLink({ fileId: FILE, envelope, linkKey: key() }), null);
  assert.equal(await openUnderLink({ fileId: 'f'.repeat(32), envelope, linkKey }), null);
  const copy = await sealOwnerCopy({ fileId: FILE, linkKey, accountKey });
  assert.deepEqual(await openOwnerCopy({ fileId: FILE, copy, accountKeys: [key(), accountKey] }), linkKey);
  assert.equal(await openOwnerCopy({ fileId: FILE, copy, accountKeys: [key()] }), null);
  assert.equal(await openOwnerCopy({ fileId: 'f'.repeat(32), copy, accountKeys: [accountKey] }), null);
});

test('a head names its key in the clear and opens only with that key and file', async () => {
  const fileKey = key();
  const head = await sealHead({ fileId: FILE, fileKey, version: V1, counter: 7 });
  assert.equal(headKeyId(head), await fileKeyId(fileKey));
  assert.deepEqual(await openHead({ fileId: FILE, fileKey, bytes: head }), { version: V1, keyId: await fileKeyId(fileKey), counter: 7 });
  assert.equal(await openHead({ fileId: FILE, fileKey: key(), bytes: head }), null);
  assert.equal(await openHead({ fileId: 'f'.repeat(32), fileKey, bytes: head }), null);
  const flipped = new Uint8Array(head);
  flipped[flipped.length - 1] = (flipped.at(-1) ?? 0) ^ 1;
  assert.equal(await openHead({ fileId: FILE, fileKey, bytes: flipped }), null);
  await assert.rejects(sealHead({ fileId: FILE, fileKey, version: 'nope', counter: 1 }), isCode('invalid-name'));
});

test('a share link carries its id in the path and its key after #, and parses back', () => {
  const linkKey = key();
  const id = 'c'.repeat(32);
  const link = formatShareLink('https://trytiamat.com/s', id, linkKey);
  assert.equal(link.split('#')[0], `https://trytiamat.com/s/${id}`);
  assert.deepEqual(parseShareLink(link), { shareId: id, linkKey, nearby: null });
  assert.equal(parseShareLink('https://trytiamat.com/s/abc#xyz'), null);
  assert.equal(parseShareLink('not a url'), null);
});

test('a friend opens a file shared with their account and reads only its objects through the share', async () => {
  const { owner, friend, objects } = setup();
  const fileKey = key();
  objects.set(`files/${FILE}/head`, await sealHead({ fileId: FILE, fileKey, version: V1, counter: 1 }));
  objects.set(`files/${FILE}/${V1}/index`, new TextEncoder().encode('index'));
  objects.set('sealed-doc', new TextEncoder().encode('private'));

  await assert.rejects(owner.shareWithAccount({ fileId: FILE, fileKey, email: 'friend@example.com' }), isCode('not-shared'), 'the friend has not turned sharing on');
  await friend.publishKey();
  const share = await owner.shareWithAccount({ fileId: FILE, fileKey, email: 'friend@example.com' });
  assert.equal(share.kind, 'account');
  assert.equal(share.recipientEmail, 'friend@example.com');

  const [got, ...rest] = await friend.inbox();
  assert.equal(rest.length, 0);
  assert.ok(got);
  assert.deepEqual(got.fileKey, fileKey);
  assert.equal(got.from, 'owner@example.com');
  const head = await openHead({ fileId: FILE, fileKey: got.fileKey, bytes: (await got.read('head')) as Uint8Array });
  assert.equal(head?.version, V1);
  assert.equal(str(await got.read(`${V1}/index`)), 'index');
  assert.equal(await got.read(`${V1}/missing`), null);
  for (const name of ['../sealed-doc', '', '/head', 'head/', `${V1}//index`, './head']) await assert.rejects(got.read(name), isCode('invalid-name'), name);

  await owner.revoke(share.id);
  await assert.rejects(got.read('head'), isCode('not-shared'));
  assert.equal((await friend.inbox()).length, 0);
  await owner.revoke(share.id);
});

test('a link opens with no sign-in, can be shown again, and stops when revoked', async () => {
  const { owner, objects, opts } = setup();
  const fileKey = key();
  objects.set(`files/${FILE}/head`, await sealHead({ fileId: FILE, fileKey, version: V1, counter: 1 }));
  const { share, link } = await owner.createLink({ fileId: FILE, fileKey });
  assert.equal(share.kind, 'link');
  assert.equal(await owner.linkOf(share.id), link);

  const opened = await openShareLink(link, { origin: ORIGIN, fetch: opts.fetch });
  assert.deepEqual(opened.fileKey, fileKey);
  assert.equal(opened.from, null);
  assert.ok(await opened.read('head'));

  const wrongKey = formatShareLink('https://trytiamat.com/s/', share.id, key());
  await assert.rejects(openShareLink(wrongKey, { origin: ORIGIN, fetch: opts.fetch }), isCode('not-shared'));
  await assert.rejects(openShareLink('https://trytiamat.com/s/nothing', { origin: ORIGIN, fetch: opts.fetch }), isCode('invalid-name'));

  await owner.revoke(share.id);
  await assert.rejects(openShareLink(link, { origin: ORIGIN, fetch: opts.fetch }), isCode('not-shared'));
  await assert.rejects(opened.read('head'), isCode('not-shared'));
});

test('a link carries its end, its opens and whether its file is stored only for it, and the owner sees it received', async () => {
  const { owner, server, objects, opts } = setup();
  const fileKey = key();
  objects.set(`files/${FILE}/head`, await sealHead({ fileId: FILE, fileKey, version: V1, counter: 1 }));
  const expiresAt = server.clock.now + 600_000;
  const { share, link } = await owner.createLink({ fileId: FILE, fileKey, expiresAt, maxOpens: 2, transit: true });
  assert.deepEqual([share.expiresAt, share.maxOpens, share.opens, share.receivedAt, share.transit], [expiresAt, 2, 0, null, true]);

  const opened = await openShareLink(link, { origin: ORIGIN, fetch: opts.fetch });
  assert.equal(opened.expiresAt, expiresAt);
  server.clock.now += 5;
  await opened.received();
  await opened.received();
  const [listed] = await owner.list(FILE);
  assert.deepEqual([listed?.opens, listed?.receivedAt], [1, server.clock.now]);

  const plain = await owner.createLink({ fileId: 'f'.repeat(32), fileKey });
  assert.deepEqual([plain.share.maxOpens, plain.share.transit], [20, false], 'absent options are left to the server');
});

test('a link with no opens left, or past its end, is not-shared with status 410, and a download in progress still reads', async () => {
  const { owner, server, objects, opts } = setup();
  const fileKey = key();
  objects.set(`files/${FILE}/head`, await sealHead({ fileId: FILE, fileKey, version: V1, counter: 1 }));
  const { link } = await owner.createLink({ fileId: FILE, fileKey, maxOpens: 1 });
  const ended = (e: unknown) => e instanceof SyncError && e.code === 'not-shared' && e.status === 410;
  const opened = await openShareLink(link, { origin: ORIGIN, fetch: opts.fetch });
  await assert.rejects(openShareLink(link, { origin: ORIGIN, fetch: opts.fetch }), ended);
  assert.ok(await opened.read('head'), 'whoever holds the envelope keeps reading');
  server.clock.now += 8 * 86_400_000;
  await assert.rejects(opened.read('head'), ended);
  await assert.rejects(openShareLink(link, { origin: ORIGIN, fetch: opts.fetch }), ended);
  await opened.received();
});

test('a missing object costs one request when the server names it, so waiting on a chunk uses no opens', async () => {
  const { owner, server, objects, opts } = setup({ tellsNoObject: true });
  const fileKey = key();
  objects.set(`files/${FILE}/head`, await sealHead({ fileId: FILE, fileKey, version: V1, counter: 1 }));
  const { share, link } = await owner.createLink({ fileId: FILE, fileKey });
  const opened = await openShareLink(link, { origin: ORIGIN, fetch: opts.fetch });
  server.requests.length = 0;
  assert.equal(await opened.read(`${V1}/7.abc`), null);
  assert.equal(await opened.read(`${V1}/7.abc`), null);
  assert.equal(server.requests.length, 2);
  assert.equal((await owner.list(FILE))[0]?.opens, 1);
  await owner.revoke(share.id);
  await assert.rejects(opened.read(`${V1}/7.abc`), isCode('not-shared'));
});

test('a link made with no rules sends none, so a server keeps its own', async () => {
  const { owner, server } = setup();
  await owner.createLink({ fileId: FILE, fileKey: key() });
  const sent = server.bodies.find((b) => b.kind === 'link');
  assert.ok(sent);
  assert.deepEqual(Object.keys(sent).sort(), ['envelope', 'fileId', 'kind', 'ownerCopy']);
});

test('an inbox share carries its end', async () => {
  const { owner, friend, server } = setup();
  await friend.publishKey();
  const share = await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  assert.equal((await friend.inbox())[0]?.expiresAt, null);
  const stored = server.shares.get(share.id);
  assert.ok(stored);
  stored.expiresAt = server.clock.now + 5000;
  assert.equal((await friend.inbox())[0]?.expiresAt, server.clock.now + 5000);
});

test('a server that does not name a missing object is asked about the share, and an ended link is told from a missing object', async () => {
  const { owner, server, opts } = setup();
  const { link } = await owner.createLink({ fileId: FILE, fileKey: key(), expiresAt: 1 + server.clock.now });
  const opened = await openShareLink(link, { origin: ORIGIN, fetch: opts.fetch });
  // An object read that answers a plain 404 leaves only the share itself to say that the link ended.
  const plain = server.fetch;
  const fetch404 = (async (input: string | URL | Request, init?: RequestInit) =>
    new URL(String(input)).pathname.includes('/o/') ? Response.json({ error: 'not_found' }, { status: 404 }) : plain(input, init)) as typeof fetch;
  const viaOld = await openShareLink(link, { origin: ORIGIN, fetch: fetch404 });
  assert.equal(await viaOld.read(`${V1}/index`), null);
  server.clock.now += 1;
  await assert.rejects(viaOld.read(`${V1}/index`), (e: unknown) => e instanceof SyncError && e.code === 'not-shared' && e.status === 410);
  await assert.rejects(opened.read(`${V1}/index`), isCode('not-shared'));
});

test('a link is refused while the server has links off', async () => {
  const { owner } = setup({ linksOn: false });
  await assert.rejects(owner.createLink({ fileId: FILE, fileKey: key() }), (e: unknown) => e instanceof SyncError && e.code === 'http' && e.status === 403);
});

test('a taken-down share says so', async () => {
  const { owner, server, opts, objects } = setup();
  const fileKey = key();
  objects.set(`files/${FILE}/head`, await sealHead({ fileId: FILE, fileKey, version: V1, counter: 1 }));
  const { share, link } = await owner.createLink({ fileId: FILE, fileKey });
  const opened = await openShareLink(link, { origin: ORIGIN, fetch: opts.fetch });
  (server.shares.get(share.id) as { blocked: boolean }).blocked = true;
  await assert.rejects(opened.read('head'), isCode('taken-down'));
  await assert.rejects(openShareLink(link, { origin: ORIGIN, fetch: opts.fetch }), isCode('taken-down'));
  assert.equal((await owner.list(FILE))[0]?.blocked, true);
});

test('after a revoke and a new key, the remaining shares open the new key and the revoked one opens nothing new', async () => {
  const { owner, friend, server, objects, opts } = setup();
  server.add('third', 'third@example.com');
  const third = fileShares(fakeSync('third', { key: key() }), opts);
  await friend.publishKey();
  await third.publishKey();
  const oldKey = key();
  objects.set(`files/${FILE}/head`, await sealHead({ fileId: FILE, fileKey: oldKey, version: V1, counter: 1 }));
  const toFriend = await owner.shareWithAccount({ fileId: FILE, fileKey: oldKey, email: 'friend@example.com' });
  await owner.shareWithAccount({ fileId: FILE, fileKey: oldKey, email: 'third@example.com' });
  const { share: linkShare, link } = await owner.createLink({ fileId: FILE, fileKey: oldKey });
  const friendCopy = (await friend.inbox())[0];

  await owner.revoke(toFriend.id);
  const newKey = key();
  const result = await owner.reseal({ fileId: FILE, fileKey: newKey });
  assert.equal(result.failed.length, 0);
  assert.equal(result.resealed.length, 2);
  objects.set(`files/${FILE}/head`, await sealHead({ fileId: FILE, fileKey: newKey, version: V2, counter: 2 }));

  const thirdNow = (await third.inbox())[0];
  assert.deepEqual(thirdNow?.fileKey, newKey);
  assert.equal((await openHead({ fileId: FILE, fileKey: newKey, bytes: (await thirdNow?.read('head')) as Uint8Array }))?.version, V2);
  const viaLink = await openShareLink(link, { origin: ORIGIN, fetch: opts.fetch });
  assert.deepEqual(viaLink.fileKey, newKey, 'the same link opens the new key');
  assert.equal(await owner.linkOf(linkShare.id), link);

  assert.equal((await friend.inbox()).length, 0);
  await assert.rejects(friendCopy?.read('head') as Promise<unknown>, isCode('not-shared'));
  assert.equal(await openHead({ fileId: FILE, fileKey: oldKey, bytes: objects.get(`files/${FILE}/head`) as Uint8Array }), null, 'the old key opens nothing new');
});

test('shares made before a rotation still open, and a re-seal moves the link copy to the new account key', async () => {
  const { owner, friend, ownerAccount, friendAccount, objects } = setup();
  const fileKey = key();
  objects.set(`files/${FILE}/head`, await sealHead({ fileId: FILE, fileKey, version: V1, counter: 1 }));
  await friend.publishKey();
  await owner.shareWithAccount({ fileId: FILE, fileKey, email: 'friend@example.com' });
  const { share: linkShare, link } = await owner.createLink({ fileId: FILE, fileKey });

  // Both accounts rotate their account keys.
  const oldFriendKey = friendAccount.key;
  friendAccount.retired = [friendAccount.key];
  friendAccount.key = key();
  const oldOwnerKey = ownerAccount.key;
  ownerAccount.retired = [oldOwnerKey];
  ownerAccount.key = key();

  assert.deepEqual((await friend.inbox())[0]?.fileKey, fileKey, 'opens with the retired key');
  assert.equal(await owner.linkOf(linkShare.id), link, 'the owner copy opens with the retired key');

  const newKey = key();
  const accountShare = (await owner.list(FILE)).find((s) => s.kind === 'account');
  assert.deepEqual((await owner.reseal({ fileId: FILE, fileKey: newKey })).failed, [accountShare?.id], 'the friend now lists a key the owner never approved');
  ownerAccount.retired = [];
  friendAccount.retired = [oldFriendKey];
  assert.equal(await owner.linkOf(linkShare.id), link, 'now under the current account key alone');
  assert.deepEqual((await friend.inbox())[0]?.fileKey, fileKey, 'the unapproved key got nothing new');
});

test('after the owner rotates, a re-seal still reaches the recipient it approved, through the retired key', async () => {
  const { owner, friend, ownerAccount } = setup();
  await friend.publishKey();
  const share = await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  ownerAccount.retired = [ownerAccount.key];
  ownerAccount.key = key();
  const newKey = key();
  assert.deepEqual(await owner.reseal({ fileId: FILE, fileKey: newKey }), { resealed: [share.id], failed: [] });
  ownerAccount.retired = [];
  const again = key();
  assert.deepEqual(await owner.reseal({ fileId: FILE, fileKey: again }), { resealed: [share.id], failed: [] }, 'the copy moved to the current account key');
  assert.deepEqual((await friend.inbox())[0]?.fileKey, again);
});

test('a server that swaps in its own key for a recipient gets nothing on a re-seal', async () => {
  const { owner, friend, server } = setup();
  await friend.publishKey();
  const share = await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  const serverKey = await shareKeyOf(key());
  (server.accounts.get('friend') as { publicKey?: string }).publicKey = serverKey.publicKey;
  const before = (server.shares.get(share.id) as { envelope: string }).envelope;
  const newKey = key();
  assert.deepEqual(await owner.reseal({ fileId: FILE, fileKey: newKey }), { resealed: [], failed: [share.id] });
  const after = (server.shares.get(share.id) as { envelope: string }).envelope;
  assert.equal(after, before, 'the envelope was not rewritten');
  assert.equal(await openFromAccount({ fileId: FILE, envelope: after, keys: [serverKey] }), null);
});

test('a recipient copy moved to another share, or a share pointed at another account, is not re-sealed', async () => {
  const { owner, friend, server, opts } = setup();
  server.add('third', 'third@example.com');
  const third = fileShares(fakeSync('third', { key: key() }), opts);
  await friend.publishKey();
  await third.publishKey();
  const toFriend = await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  const toThird = await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'third@example.com' });
  const rows = server.shares as Map<string, { recipient: string | null; ownerCopy: string | null }>;
  const friendRow = rows.get(toFriend.id) as { recipient: string | null; ownerCopy: string | null };
  const thirdRow = rows.get(toThird.id) as { recipient: string | null; ownerCopy: string | null };
  // The server revokes the friend's share in name but grafts its approval and recipient onto the third's share.
  await owner.revoke(toFriend.id);
  thirdRow.ownerCopy = friendRow.ownerCopy;
  thirdRow.recipient = friendRow.recipient;
  assert.deepEqual(await owner.reseal({ fileId: FILE, fileKey: key() }), { resealed: [], failed: [toThird.id] });
});

test('an account share with no recipient copy is not re-sealed', async () => {
  const { owner, friend, server } = setup();
  await friend.publishKey();
  const share = await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  (server.shares.get(share.id) as { ownerCopy: string | null }).ownerCopy = null;
  assert.deepEqual(await owner.reseal({ fileId: FILE, fileKey: key() }), { resealed: [], failed: [share.id] });
});

test('a share whose recipient has no sharing key is reported, not dropped', async () => {
  const { owner, friend, server } = setup();
  await friend.publishKey();
  const share = await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  (server.accounts.get('friend') as { publicKey?: string }).publicKey = undefined;
  assert.deepEqual(await owner.reseal({ fileId: FILE, fileKey: key() }), { resealed: [], failed: [share.id] });
});

test('an inbox envelope that opens with no key of this account is reported and left out', async () => {
  const { owner, friend, server } = setup();
  await friend.publishKey();
  const share = await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  (server.shares.get(share.id) as { envelope: string }).envelope = await sealToAccount({ fileId: FILE, fileKey: key(), to: (await shareKeyOf(key())).publicKey });
  const unreadable: string[] = [];
  assert.equal((await friend.inbox((id) => unreadable.push(id))).length, 0);
  assert.deepEqual(unreadable, [share.id]);
});

test('moving a file to a new key after a revoke: the remaining friend reads the new version, the old version is gone', async () => {
  const { server, friend, opts } = setup();
  const provider = memorySyncProvider();
  const kv = new Map<string, string>();
  const tokenFetch = (async () => Response.json({ access_token: 'owner', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
  const sync = createSync({ provider, kv: { get: async (k) => kv.get(k), set: async (k, v) => void kv.set(k, v) }, keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  await sync.setUpAccountKey('Mac');
  (server.accounts.get('owner') as { read?: (n: string) => Uint8Array | undefined }).read = (name) => provider.files.get(name)?.bytes;
  const owner = fileShares(sync, opts);
  server.add('third', 'third@example.com');
  const third = fileShares(fakeSync('third', { key: key() }), opts);
  await friend.publishKey();
  await third.publishKey();

  const fileKey = key();
  const content = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 7919) % 251);
  const v1 = await sync.uploadFileVersion(FILE, fileKey, content, { chunkBytes: 65_536 });
  await sync.setFileHead(FILE, fileKey, v1.version);
  assert.equal((await sync.fileHead(FILE, fileKey))?.version, v1.version);
  const toFriend = await owner.shareWithAccount({ fileId: FILE, fileKey, email: 'friend@example.com' });
  await owner.shareWithAccount({ fileId: FILE, fileKey, email: 'third@example.com' });
  const friendCopy = (await friend.inbox())[0];
  assert.ok(friendCopy);

  await owner.revoke(toFriend.id);
  const stored: Uint8Array[] = [];
  // The order is the promise: the new key is kept before anyone gets it, and every share has it before the head moves.
  const steps: string[] = [];
  const realFetch = opts.fetch;
  const watched = fileShares(sync, {
    ...opts,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === 'PUT' && String(input).includes('/v1/shares/')) steps.push('reseal');
      return realFetch(input, init);
    }) as typeof fetch,
  });
  const realWrite = provider.write.bind(provider);
  const realRemove = provider.remove.bind(provider);
  provider.write = async (token, name, ...rest) => {
    if (name.endsWith('/head')) steps.push('head');
    else if (name.startsWith(`files/${FILE}/`) && name.endsWith('/index')) steps.push('upload');
    return realWrite(token, name, ...rest);
  };
  provider.remove = async (token, name) => {
    if (name.startsWith(`files/${FILE}/`) && !steps.includes('remove')) steps.push('remove');
    return realRemove(token, name);
  };
  const realRead = sync.readFileVersion;
  const ranges: (number | undefined)[][] = [];
  sync.readFileVersion = (id, k, version, options) => {
    ranges.push([options?.start, options?.end]);
    return realRead(id, k, version, options);
  };
  const moved = await watched.moveToNewKey({
    fileId: FILE,
    fileKey,
    onNewKey: async (k) => {
      steps.push('keep');
      stored.push(k);
    },
  });
  assert.deepEqual(steps, ['upload', 'keep', 'reseal', 'head', 'remove']);
  // Never the whole file at once: one stored chunk per read, in the old chunking.
  assert.deepEqual(ranges.sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0)), [[0, 65_536], [65_536, 131_072], [131_072, 196_608], [196_608, 200_000]]);
  assert.equal((await sync.fileVersionInfo(FILE, moved.fileKey, moved.version))?.chunkBytes, 65_536);
  assert.deepEqual(stored, [moved.fileKey]);
  assert.deepEqual(moved.failed, []);
  assert.notEqual(moved.version, v1.version);
  await assert.rejects(sync.fileHead(FILE, fileKey), isCode('unreadable'), 'the old key no longer opens the head');
  assert.deepEqual((await sync.listFileVersions(FILE)).map((v) => v.version), [moved.version]);

  const got = (await third.inbox())[0];
  assert.ok(got);
  const head = await openHead({ fileId: FILE, fileKey: got.fileKey, bytes: (await got.read('head')) as Uint8Array });
  assert.equal(head?.version, moved.version);
  assert.ok((head?.counter ?? 0) > 0);
  assert.deepEqual(await readFileVersion(got.read, FILE, got.fileKey, moved.version), content);
  await assert.rejects(friendCopy.read('head'), isCode('not-shared'));
  assert.equal(await openHead({ fileId: FILE, fileKey, bytes: provider.files.get(`files/${FILE}/head`)?.bytes as Uint8Array }), null);
});

test('switching a head refuses one another device switched first', async () => {
  const provider = memorySyncProvider();
  const kv = new Map<string, string>();
  const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
  const sync = createSync({ provider, kv: { get: async (k) => kv.get(k), set: async (k, v) => void kv.set(k, v) }, redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  const fileKey = key();
  const first = await sync.setFileHead(FILE, fileKey, V1);
  const second = await sync.setFileHead(FILE, fileKey, V2);
  assert.ok(second.counter > first.counter);
  await assert.rejects(sync.setFileHead(FILE, key(), V1), isCode('unreadable'));
  assert.equal(await sync.fileHead('f'.repeat(32), fileKey), null);
  const realWrite = provider.write.bind(provider);
  let raced = false;
  provider.write = async (token, name, bytes, ifRev, modifiedAt) => {
    if (!raced && name.endsWith('/head')) {
      raced = true;
      await realWrite(token, name, await sealHead({ fileId: FILE, fileKey, version: V1, counter: 1 }), ifRev, modifiedAt);
    }
    return realWrite(token, name, bytes, ifRev, modifiedAt);
  };
  await assert.rejects(sync.setFileHead(FILE, fileKey, V1), isCode('conflict'));
});

test('an upload refuses a range source that gives the wrong number of bytes', async () => {
  const provider = memorySyncProvider();
  const kv = new Map<string, string>();
  const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
  const sync = createSync({ provider, kv: { get: async (k) => kv.get(k), set: async (k, v) => void kv.set(k, v) }, redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  const short = { size: 100_000, read: async (start: number, end: number) => new Uint8Array(Math.max(0, end - start - 1)) };
  await assert.rejects(sync.uploadFileVersion(FILE, key(), short, { chunkBytes: 65_536 }), isCode('unreadable'));
  const whole = { size: 100_000, read: async (start: number, end: number) => new Uint8Array(end - start).fill(start % 251) };
  const v = await sync.uploadFileVersion(FILE, key(), whole, { chunkBytes: 65_536 });
  assert.equal(v.size, 100_000);
});

const CARD = { name: 'Holiday photo.jpg', type: 'image/jpeg', size: 1234, from: 'Joe' };

test('a card opens only under its file key and for its file, and holds what was sealed', async () => {
  const fileKey = key();
  const bytes = await sealShareCard({ fileId: FILE, fileKey, card: CARD });
  assert.deepEqual(await openShareCard({ fileId: FILE, fileKey, bytes }), CARD);
  assert.equal(await openShareCard({ fileId: FILE, fileKey: key(), bytes }), null);
  assert.equal(await openShareCard({ fileId: 'f'.repeat(32), fileKey, bytes }), null);
  const bent = bytes.slice();
  bent[bent.length - 1] = (bent.at(-1) as number) ^ 1;
  assert.equal(await openShareCard({ fileId: FILE, fileKey, bytes: bent }), null);
  assert.equal(await openShareCard({ fileId: FILE, fileKey, bytes: bytes.subarray(0, 20) }), null);
  assert.ok(!new TextDecoder().decode(bytes).includes('Holiday'), 'the name is not in the clear');
  const anonymous = await sealShareCard({ fileId: FILE, fileKey, card: { ...CARD, from: null, size: 0 } });
  assert.deepEqual(await openShareCard({ fileId: FILE, fileKey, bytes: anonymous }), { ...CARD, from: null, size: 0 });
});

test('a card of a later format says update, not damaged', async () => {
  const fileKey = key();
  const bytes = await sealShareCard({ fileId: FILE, fileKey, card: CARD });
  bytes[0] = 2;
  await assert.rejects(openShareCard({ fileId: FILE, fileKey, bytes }), isCode('update-needed'));
  bytes[0] = 0;
  assert.equal(await openShareCard({ fileId: FILE, fileKey, bytes }), null);
});

test('a card refuses a name that is a path or hides characters, a type that is not one, and a size that is not a count', async () => {
  const fileKey = key();
  const bad = [
    { name: '' },
    { name: 'a/b.txt' },
    { name: 'a\\b.txt' },
    { name: '..' },
    { name: 'line\nbreak.txt' },
    { name: 'x'.repeat(256) },
    { type: 'jpeg' },
    { type: 'image/jpeg; charset=x' },
    { size: -1 },
    { size: 1.5 },
    { from: '' },
    { from: 'x'.repeat(65) },
    { from: 'tab\there' },
    { name: 'photo\u202egpj.exe' },
    { name: '\u2066photo.jpg' },
    { from: 'Joe\u202e' },
    { name: 'a\u0085b' },
    { name: 'a\u009bb' },
    { name: 'a\u200bb' },
    { name: 'a\ufeffb' },
    { name: 'a\u2028b' },
    { name: 'a\ud800b' },
    { name: 'a\ue000b' },
    { name: '\u200fholiday.jpg\u200f.exe' },
    { name: 'a\u200eb' },
    { name: '\u{1f600}'.repeat(64) },
    { from: 'a\u200bb' },
    { from: '\ud800' },
    { from: '\u{1f600}'.repeat(65) },
  ];
  for (const change of bad) await assert.rejects(sealShareCard({ fileId: FILE, fileKey, card: { ...CARD, ...change } }), TypeError, JSON.stringify(change));
  assert.ok(await sealShareCard({ fileId: FILE, fileKey, card: { ...CARD, name: 'x'.repeat(255), from: 'x'.repeat(64) } }));
  assert.ok(await sealShareCard({ fileId: FILE, fileKey, card: { ...CARD, name: '\u05e9\u05dc\u05d5\u05dd.txt', from: '\u0646\u0627\u0645\u200c\u0647' } }), 'right-to-left text and its joiner stay');
  assert.ok(await sealShareCard({ fileId: FILE, fileKey, card: { ...CARD, name: 'a\u{378}b' } }), 'a code point no one has assigned yet is not for this build to refuse');
  assert.ok(await sealShareCard({ fileId: FILE, fileKey, card: { ...CARD, name: '\u{1f468}\u200d\u{1f469}\u200d\u{1f467}.png', from: '\u{1f600}'.repeat(64) } }), 'joined emoji stay');
});

/** A card sealed as SPEC.md says, around whatever JSON a hostile sender chose. */
async function forgedCard(fileKey: Uint8Array, json: string, o: { format?: number; pad?: number } = {}): Promise<Uint8Array> {
  const cardKey = await crypto.subtle.importKey('raw', await hkdf(fileKey, 'keepwell share v1 card'), 'AES-GCM', false, ['encrypt']);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(json + ' '.repeat(o.pad ?? 0));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: fields('card', 1, FILE, await fileKeyId(fileKey)) }, cardKey, plain));
  return Uint8Array.from([o.format ?? 1, ...nonce, ...sealed]);
}

test('a card someone else sealed opens only if it is one this build would write', async () => {
  const fileKey = key();
  const opens = async (card: unknown, o?: { pad?: number }) => openShareCard({ fileId: FILE, fileKey, bytes: await forgedCard(fileKey, typeof card === 'string' ? card : JSON.stringify(card), o) });
  assert.deepEqual(await opens(CARD), CARD, 'the forger seals as the spec says');
  assert.deepEqual(await opens({ name: 'a.txt', type: 'text/plain', size: 3 }), { name: 'a.txt', type: 'text/plain', size: 3, from: null });
  const hostile: unknown[] = [
    { ...CARD, name: 'a/b' },
    { ...CARD, name: 'a\\b' },
    { ...CARD, name: '..' },
    { ...CARD, name: '' },
    { ...CARD, name: 'line\nbreak' },
    { ...CARD, name: 'holiday\u202egpj.exe' },
    { ...CARD, name: 'a\u009bb' },
    { ...CARD, name: 'a\u200bb' },
    { ...CARD, name: '\u200fholiday.jpg\u200f.exe' },
    { ...CARD, name: 'x'.repeat(256) },
    { ...CARD, name: ['a.txt'] },
    { ...CARD, name: 7 },
    { ...CARD, type: 'image/jpeg; charset=x' },
    { ...CARD, type: 'jpeg' },
    { ...CARD, type: 7 },
    { ...CARD, size: '1234' },
    { ...CARD, size: -1 },
    { ...CARD, size: 1.5 },
    { ...CARD, size: 1e300 },
    { ...CARD, from: 7 },
    { ...CARD, from: '' },
    { ...CARD, from: 'tab\there' },
    { ...CARD, from: 'Joe\u202e' },
    { ...CARD, from: 'x'.repeat(65) },
    [CARD],
    'null',
    '{"name":',
    '"a.txt"',
  ];
  for (const card of hostile) assert.equal(await opens(card), null, JSON.stringify(card));
  // A lone surrogate cannot ride in UTF-8, so it arrives as a JSON escape.
  assert.equal(await opens(`{"name":"a\\ud800b","type":"image/jpeg","size":1,"from":null}`), null);
  assert.equal(await opens(`{"name":"a.txt","type":"image/jpeg","size":1,"from":"\\udc00"}`), null);
  assert.ok(await opens(CARD, { pad: 3900 }), 'padding up to the limit is read');
  assert.equal(await opens(CARD, { pad: 4100 }), null, 'a card over 4096 bytes is not read');
  assert.equal(await openShareCard({ fileId: FILE, fileKey, bytes: new Uint8Array(0) }), null);
  assert.equal(await openShareCard({ fileId: FILE, fileKey, bytes: await forgedCard(fileKey, JSON.stringify(CARD), { format: 0 }) }), null);
});

/** An owner over a real sync, whose store the fake server serves shares from. */
async function realOwner(o: { linksOn?: boolean } = {}) {
  const made = setup({ ...o, tellsNoObject: true });
  const provider = memorySyncProvider();
  const kv = new Map<string, string>();
  const tokenFetch = (async () => Response.json({ access_token: 'owner', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
  const sync = createSync({ provider, kv: { get: async (k) => kv.get(k), set: async (k, v) => void kv.set(k, v) }, keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  await sync.setUpAccountKey('Mac');
  (made.server.accounts.get('owner') as { read?: (n: string) => Uint8Array | undefined }).read = (name) => provider.files.get(name)?.bytes;
  return { ...made, provider, sync, owner: fileShares(sync, made.opts) };
}
const stored = (provider: ReturnType<typeof memorySyncProvider>) => [...provider.files.keys()].filter((name) => name.startsWith('files/'));
const bytesOf = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 7919) % 251);

test('a file is stored with its card through the sync, and the card is replaced in place', async () => {
  const { sync } = await realOwner();
  const fileKey = key();
  assert.equal(await sync.fileCard(FILE, fileKey), null);
  await sync.setFileCard(FILE, fileKey, CARD);
  assert.deepEqual(await sync.fileCard(FILE, fileKey), CARD);
  await sync.setFileCard(FILE, fileKey, { ...CARD, name: 'renamed.jpg' });
  assert.equal((await sync.fileCard(FILE, fileKey))?.name, 'renamed.jpg');
  assert.equal(await sync.fileCard(FILE, key()), null);
  assert.deepEqual(await sync.listFileVersions(FILE), [], 'a card is no version');
});

test('one call shares a file: the link opens to its card and its bytes, and the file is stored only for the link', async () => {
  const { owner, server, opts, provider } = await realOwner();
  const content = bytesOf(200_000);
  const progress: number[] = [];
  const shared = await owner.shareFile(content, { name: 'Holiday photo.jpg', type: 'image/jpeg', from: 'Joe', chunkBytes: 65_536, onProgress: (p) => progress.push(p.doneBytes) });
  assert.deepEqual(shared.card, { name: 'Holiday photo.jpg', type: 'image/jpeg', size: 200_000, from: 'Joe' });
  assert.equal(shared.share.transit, true);
  assert.equal(shared.share.kind, 'link');
  const info = await shared.uploaded;
  assert.deepEqual([info.fileId, info.version, info.size], [shared.fileId, shared.version, 200_000]);
  assert.equal(progress.at(-1), 200_000);

  const opened = await openShareLink(shared.link, { origin: ORIGIN, fetch: opts.fetch });
  assert.deepEqual(await opened.card(), shared.card);
  const out = new Uint8Array(200_000);
  await downloadFile([{ name: 'web', read: opened.read }], opened, { write: async (offset, bytes) => void out.set(bytes, offset) });
  assert.deepEqual(out, content);
  assert.ok(stored(provider).every((name) => name.startsWith(`files/${shared.fileId}/`)));
  assert.equal(server.shares.size, 1);
});

test('the link is good before the upload ends: a download begun at once waits for the chunks and finishes', async () => {
  const { owner, opts } = await realOwner();
  const content = bytesOf(300_000);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The source hands over its first bytes only when the test lets it, so the link exists while nothing is uploaded.
  const source = {
    size: content.length,
    read: async (start: number, end: number) => {
      await gate;
      return content.subarray(start, end);
    },
  };
  const shared = await owner.shareFile(source, { name: 'big.bin', chunkBytes: 65_536 });
  assert.equal(shared.card.type, 'application/octet-stream');
  assert.equal(shared.card.from, null);
  const opened = await openShareLink(shared.link, { origin: ORIGIN, fetch: opts.fetch });
  assert.deepEqual(await opened.card(), shared.card, 'the card is there before any chunk');
  const out = new Uint8Array(content.length);
  let waited = 0;
  const download = downloadFile([{ name: 'web', read: opened.read }], opened, { write: async (offset, bytes) => void out.set(bytes, offset), onWaiting: () => waited++, waitMs: 20_000 });
  setTimeout(release, 100);
  await download;
  await shared.uploaded;
  assert.deepEqual(out, content);
  assert.ok(waited > 0);
});

test('a download from the QR link starts on the sender device nearby and finishes on the web when it goes', async () => {
  const { owner, opts } = await realOwner();
  const content = bytesOf(400_000);
  const shared = await owner.shareFile(content, { name: 'clip.mp4', type: 'video/mp4', chunkBytes: 65_536 });
  await shared.uploaded;
  const nearby = await nearbyShare(shared, content);
  const qr = nearby.link([{ address: '192.168.1.20', port: 47200 }]);
  let chunks = 0;
  const lanFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    // The sender walks away after handing over two chunks.
    if (chunks >= 2) throw new TypeError('fetch failed');
    if (/\/\d+\.[0-9a-f]{32}$/.test(url.pathname)) chunks++;
    const a = await nearby.answer('GET', url.pathname, new Headers(init?.headers).get('authorization'));
    return new Response(a.body ? (a.body as Uint8Array<ArrayBuffer>) : null, { status: a.status, headers: a.headers });
  }) as typeof fetch;
  const near = await openNearbyLink(qr, { fetch: lanFetch });
  assert.ok(near);
  const web = await openShareLink(qr, { origin: ORIGIN, fetch: opts.fetch });
  assert.equal(web.fileId, near.fileId, 'the QR link opens online too');
  const out = new Uint8Array(content.length);
  const routes = new Set<string>();
  await downloadFile([near.route, { name: 'web', read: web.read }], near, { write: async (at, b) => void out.set(b, at), onProgress: (p) => void routes.add(p.route), retryMs: 60_000 });
  assert.deepEqual(out, content);
  assert.deepEqual([...routes].sort(), ['nearby', 'web']);
});

test('`keep` leaves the file as the account stores any other, and the rules of the link are passed on', async () => {
  const { owner, server } = await realOwner();
  const expiresAt = server.clock.now + 600_000;
  const shared = await owner.shareFile(bytesOf(10), { name: 'note.txt', type: 'text/plain', keep: true, expiresAt, maxOpens: 3 });
  assert.equal(shared.chunkBytes, SYNC_FILE_CHUNK_BYTES, 'the default chunk size is the one reported');
  await shared.uploaded;
  assert.deepEqual([shared.share.transit, shared.share.expiresAt, shared.share.maxOpens], [false, expiresAt, 3]);
});

test('a share the server refuses, or a name no card takes, stores nothing', async () => {
  const off = await realOwner({ linksOn: false });
  await assert.rejects(off.owner.shareFile(bytesOf(10), { name: 'note.txt' }), isCode('http'));
  assert.deepEqual(stored(off.provider), []);
  const on = await realOwner();
  on.server.requests.length = 0;
  await assert.rejects(on.owner.shareFile(bytesOf(10), { name: '../note.txt' }), TypeError);
  assert.deepEqual(stored(on.provider), []);
  assert.equal(on.server.requests.length, 0, 'the server was not asked');
  assert.equal(on.server.shares.size, 0);
});

test('a link whose card or head cannot be stored is taken back', async () => {
  const { owner, server, provider } = await realOwner();
  const write = provider.write.bind(provider);
  provider.write = async (token, name, ...rest) => {
    if (name.endsWith('/head')) throw new SyncError('quota', 'the store is full');
    return write(token, name, ...rest);
  };
  await assert.rejects(owner.shareFile(bytesOf(10), { name: 'note.txt' }), isCode('quota'));
  assert.equal(server.shares.size, 0);
});

test('an upload that fails rejects `uploaded` and nothing else, and an abort stops it', async () => {
  const { owner } = await realOwner();
  const source = {
    size: 100_000,
    read: async () => {
      throw new Error('the file was moved');
    },
  };
  const shared = await owner.shareFile(source, { name: 'gone.bin', chunkBytes: 65_536 });
  await assert.rejects(shared.uploaded, /the file was moved/);
  const stop = new AbortController();
  stop.abort(new Error('changed my mind'));
  await assert.rejects(owner.shareFile(bytesOf(10), { name: 'note.txt', signal: stop.signal }), /changed my mind/);
});

test('stopping while the link is being made takes the link back', async () => {
  const made = await realOwner();
  const stop = new AbortController();
  const watched = fileShares(made.sync, {
    ...made.opts,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await made.opts.fetch(input, init);
      if ((init?.method ?? 'GET') === 'POST' && new URL(String(input)).pathname === '/v1/shares') stop.abort(new Error('changed my mind'));
      return res;
    }) as typeof fetch,
  });
  await assert.rejects(watched.shareFile(bytesOf(100_000), { name: 'note.txt', chunkBytes: 65_536, signal: stop.signal }), /changed my mind/);
  assert.equal(made.server.shares.size, 0, 'no link is left to a file that will never be there');
  assert.ok(stored(made.provider).every((name) => !/\/\d+\.[0-9a-f]+$/.test(name)), 'no chunk was uploaded');
});

test('a file moved to a new key takes its card along', async () => {
  const { owner, sync } = await realOwner();
  const shared = await owner.shareFile(bytesOf(70_000), { name: 'note.txt', type: 'text/plain', keep: true, chunkBytes: 65_536 });
  await shared.uploaded;
  let kept: Uint8Array | null = null;
  const moved = await owner.moveToNewKey({ fileId: shared.fileId, fileKey: shared.fileKey, onNewKey: async (k) => void (kept = k) });
  assert.deepEqual(kept, moved.fileKey);
  assert.deepEqual(await sync.fileCard(shared.fileId, moved.fileKey), shared.card);
  assert.equal(await sync.fileCard(shared.fileId, shared.fileKey), null);
});

test('whoever opened a share can report it, signed in only for an account share, and only for a reason the server takes', async () => {
  const { owner, friend, server, opts, objects } = setup();
  const fileKey = key();
  objects.set(`files/${FILE}/head`, await sealHead({ fileId: FILE, fileKey, version: 'a'.repeat(32), counter: 1 }));
  const { link, share } = await owner.createLink({ fileId: FILE, fileKey });
  const opened = await openShareLink(link, { origin: ORIGIN, fetch: opts.fetch });
  await opened.report('malware');
  await opened.report('other', 'it asks for a password');
  assert.deepEqual(server.reports, [
    { path: `/v1/shares/${share.id}/report`, signedIn: false, body: { reason: 'malware' } },
    { path: `/v1/shares/${share.id}/report`, signedIn: false, body: { reason: 'other', detail: 'it asks for a password' } },
  ]);
  await assert.rejects(opened.report('boring' as 'other'), TypeError);
  await assert.rejects(opened.report('other', 'x'.repeat(501)), TypeError);
  assert.equal(server.reports.length, 2);

  await friend.publishKey();
  await owner.shareWithAccount({ fileId: FILE, fileKey, email: 'friend@example.com' });
  const mine = (await friend.inbox())[0];
  assert.ok(mine);
  await mine.report('abuse', 'not what it said');
  assert.deepEqual(server.reports[2], { path: `/v1/shares/${mine.shareId}/report`, signedIn: true, body: { reason: 'abuse', detail: 'not what it said' } }, 'a share from the inbox is reported signed in as its recipient');
  await assert.rejects(mine.report('boring' as 'other'), TypeError);
  assert.equal(server.reports.length, 3);
  objects.set(`files/${FILE}/card`, await sealShareCard({ fileId: FILE, fileKey, card: CARD }));
  assert.deepEqual(await mine.card(), CARD, 'a share from the inbox opens its card under the key its envelope held');
  assert.deepEqual(await opened.card(), CARD);
  assert.deepEqual(SHARE_REPORT_REASONS, ['malware', 'illegal', 'copyright', 'abuse', 'other']);
});

test('fileShares never sends a credential-only provider\'s stored credential as a bearer token', async () => {
  const map = new Map<string, string>();
  const kv = { get: async (k: string) => map.get(k), set: async (k: string, v: string) => void map.set(k, v) };
  const provider = { ...memorySyncProvider(), credentialOnly: true as const, signInWithCode: async () => ({ access: '{"pkcs8":"secret"}', refresh: '', expiresAt: Number.MAX_SAFE_INTEGER }) };
  const sync = createSync({ provider, kv, redirectUri: 'https://app.example/cb' });
  await sync.signInWithCode('invite');
  const sent: string[] = [];
  const fetch = (async (_i: string | URL | Request, init?: RequestInit) => {
    sent.push(String((init?.headers as Record<string, string> | undefined)?.Authorization ?? ''));
    return Response.json({ shares: [] });
  }) as typeof globalThis.fetch;
  const err = await fileShares(sync, { fetch }).list().then(() => null, (e: unknown) => e);
  assert.ok(err instanceof SyncError && err.code === 'sign-in-failed', String(err));
  assert.deepEqual(sent, []);
});

const changeOf = (e: unknown) => (e instanceof SyncError && e.code === 'key-changed' ? e.keyChange : undefined);

test('the first share to an email pins its key, and a later share with the same key goes through', async () => {
  const { owner, friend, ownerPins, server } = setup();
  await friend.publishKey();
  assert.equal(ownerPins.file, null);
  await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  const pinned = ownerPins.file;
  assert.ok(pinned, 'the first share wrote a pin');
  await owner.shareWithAccount({ fileId: V1, fileKey: key(), email: ' Friend@Example.com ' });
  assert.equal(ownerPins.file, pinned, 'the same key, under the same email in other case, writes nothing');
  assert.equal(server.shares.size, 2);
  assert.equal((await friend.inbox()).length, 2);
});

test('a server that swaps a pinned key between two shares is caught before anything is sealed to it', async () => {
  const { owner, friend, server } = setup();
  await friend.publishKey();
  await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  const friendKey = (server.accounts.get('friend') as { publicKey?: string }).publicKey as string;
  const serverKey = await shareKeyOf(key());
  (server.accounts.get('friend') as { publicKey?: string }).publicKey = serverKey.publicKey;
  const bodies = server.bodies.length;
  const err = await owner.shareWithAccount({ fileId: V1, fileKey: key(), email: 'friend@example.com' }).then(() => null, (e: unknown) => e);
  assert.deepEqual(changeOf(err), { email: 'friend@example.com', pinned: { account: 'acct-friend@example.com', publicKey: friendKey }, offered: { account: 'acct-friend@example.com', publicKey: serverKey.publicKey } });
  assert.equal(server.shares.size, 1, 'no share was made');
  assert.equal(server.bodies.slice(bodies).filter((b) => b.envelope !== undefined).length, 0, 'no envelope went to the server');
});

test('an email the server points at another account is a changed key too', async () => {
  const { owner, friend, server, opts } = setup();
  await friend.publishKey();
  await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  await fileShares(fakeSync('stranger', { key: key() }), opts).publishKey();
  (server.accounts.get('friend') as { email: string }).email = 'gone@example.com';
  (server.accounts.get('stranger') as { email: string }).email = 'friend@example.com';
  const err = await owner.shareWithAccount({ fileId: V1, fileKey: key(), email: 'friend@example.com' }).then(() => null, (e: unknown) => e);
  assert.equal(changeOf(err)?.offered.account, 'acct-stranger@example.com');
  assert.equal(server.shares.size, 1);
});

test('a changed key is accepted only explicitly, then pinned for the next share', async () => {
  const { owner, friend, friendAccount, server } = setup();
  await friend.publishKey();
  await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  // The friend reset their account: a new account key, so a new sharing key.
  friendAccount.key = key();
  await friend.publishKey();
  const err = await owner.shareWithAccount({ fileId: V1, fileKey: key(), email: 'friend@example.com' }).then(() => null, (e: unknown) => e);
  const change = changeOf(err);
  assert.ok(change);
  await assert.rejects(owner.shareWithAccount({ fileId: V1, fileKey: key(), email: 'friend@example.com' }), isCode('key-changed'), 'still refused until accepted');
  await owner.acceptNewKey(change);
  await owner.acceptNewKey(change);
  const fileKey = key();
  await owner.shareWithAccount({ fileId: V1, fileKey, email: 'friend@example.com' });
  assert.deepEqual((await friend.inbox()).find((s) => s.fileId === V1)?.fileKey, fileKey);
  assert.equal(server.shares.size, 2);
  // A change that no longer starts from the pinned key is refused rather than applied over it.
  await assert.rejects(owner.acceptNewKey({ ...change, offered: { account: change.offered.account, publicKey: (await shareKeyOf(key())).publicKey } }), isCode('conflict'));
});

test('the pin is the account\'s: another device of it catches the swap, and one key change is described for the user', async () => {
  const { owner, friend, ownerAccount, ownerPins, server, opts } = setup();
  await friend.publishKey();
  await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  const phone = fileShares(fakeSync('owner', ownerAccount, ownerPins), opts);
  (server.accounts.get('friend') as { publicKey?: string }).publicKey = (await shareKeyOf(key())).publicKey;
  const err = await phone.shareWithAccount({ fileId: V1, fileKey: key(), email: 'friend@example.com' }).then(() => null, (e: unknown) => e);
  assert.ok(changeOf(err));
  assert.match(describeSyncError(err), /sharing key changed/);
});

test('the pins are sealed under the account key: the store cannot read, rewrite, drop or roll them back', async () => {
  const { owner, friend, ownerAccount, ownerPins, server, opts } = setup();
  await friend.publishKey();
  await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  const first = ownerPins.file as { bytes: Uint8Array; rev: string };
  assert.ok(!str(first.bytes)?.includes('friend'), 'no email in what the store holds');
  server.add('third', 'third@example.com');
  await fileShares(fakeSync('third', { key: key() }), opts).publishKey();
  await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'third@example.com' });
  const second = ownerPins.file as { bytes: Uint8Array; rev: string };
  const share = () => owner.shareWithAccount({ fileId: V1, fileKey: key(), email: 'friend@example.com' });

  // A pin file the store wrote itself, sealed under a key of its own, does not open.
  const forged = memoryPinFile();
  await fileShares(fakeSync('owner', { key: key() }, forged), opts).shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  ownerPins.file = { bytes: (forged.file as { bytes: Uint8Array }).bytes, rev: 'x' };
  await assert.rejects(share(), isCode('unreadable'));
  const flipped = new Uint8Array(second.bytes);
  flipped[flipped.length - 5] = (flipped[flipped.length - 5] as number) ^ 1;
  ownerPins.file = { bytes: flipped, rev: 'y' };
  await assert.rejects(share(), isCode('unreadable'));
  ownerPins.file = first;
  await assert.rejects(share(), isCode('rolled-back'), 'an older copy than this device has seen');
  ownerPins.file = null;
  await assert.rejects(share(), isCode('rolled-back'), 'a dropped file would make every person a first share again');
  ownerPins.file = second;
  await share();

  // After a rotation the pins still open, under the retired key, and move to the current one on the next write.
  ownerAccount.retired = [ownerAccount.key];
  ownerAccount.key = key();
  await owner.shareWithAccount({ fileId: V1, fileKey: key(), email: 'friend@example.com' });
  server.add('fourth', 'fourth@example.com');
  await fileShares(fakeSync('fourth', { key: key() }), opts).publishKey();
  await owner.shareWithAccount({ fileId: V1, fileKey: key(), email: 'fourth@example.com' });
  ownerAccount.retired = [];
  await owner.shareWithAccount({ fileId: V2, fileKey: key(), email: 'third@example.com' });
});

test('a pin file of a later format says update, not damaged', async () => {
  const { owner, friend, ownerPins } = setup();
  await friend.publishKey();
  await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  const later = JSON.parse(str((ownerPins.file as { bytes: Uint8Array }).bytes) as string) as Record<string, unknown>;
  ownerPins.file = { bytes: new TextEncoder().encode(JSON.stringify({ ...later, format: 2 })), rev: 'z' };
  await assert.rejects(owner.shareWithAccount({ fileId: V1, fileKey: key(), email: 'friend@example.com' }), isCode('update-needed'));
});

test('a sync keeps its pins in its account folder at share-keys/pins.json, and remembers having seen them', async () => {
  const { server, friend, opts } = setup();
  const provider = memorySyncProvider();
  const kv = new Map<string, string>();
  const tokenFetch = (async () => Response.json({ access_token: 'owner', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
  const sync = createSync({ provider, kv: { get: async (k) => kv.get(k), set: async (k, v) => void kv.set(k, v) }, keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  await sync.setUpAccountKey('Mac');
  const owner = fileShares(sync, opts);
  await friend.publishKey();
  await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  const stored = provider.files.get('share-keys/pins.json');
  assert.ok(stored);
  assert.equal(JSON.parse(str(stored.bytes) as string).format, 1);
  assert.deepEqual(await sync.pull(), [], 'the pins are no document of the app');
  (server.accounts.get('friend') as { publicKey?: string }).publicKey = (await shareKeyOf(key())).publicKey;
  await assert.rejects(owner.shareWithAccount({ fileId: V1, fileKey: key(), email: 'friend@example.com' }), isCode('key-changed'));
  await provider.remove('owner', 'share-keys/pins.json');
  await assert.rejects(owner.shareWithAccount({ fileId: V1, fileKey: key(), email: 'friend@example.com' }), isCode('rolled-back'));
});

test('both people see the same safety code, from the pins, without the network once pinned', async () => {
  const { owner, friend, server, ownerAccount, friendAccount } = setup();
  await owner.publishKey();
  await friend.publishKey();
  await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  const requests = server.requests.length;
  const mine = await owner.safetyCode(' Friend@Example.com ');
  assert.equal(server.requests.length, requests, 'a pinned person needs no lookup');
  assert.equal(mine.email, 'friend@example.com');
  assert.match(mine.code, /^\d{5}( \d{5}){11}$/);
  assert.equal(mine.mine, (await shareKeyOf(ownerAccount.key)).publicKey);
  assert.deepEqual(mine.theirs, { account: 'acct-friend@example.com', publicKey: (await shareKeyOf(friendAccount.key)).publicKey });
  assert.equal(mine.checkedAt, null);
  // The friend never shared back: the first code looks the owner up and pins them, as a first share would.
  const theirs = await friend.safetyCode('owner@example.com');
  assert.equal(theirs.code, mine.code);
  assert.equal(server.shares.size, 1, 'showing a code shares nothing');
  await assert.rejects(friend.safetyCode('nobody@example.com'), isCode('not-shared'));
});

test('a key change has a code of its own: the one the person sees with their new key, and it is only marked checked once accepted', async () => {
  const { owner, friend, friendAccount, ownerPins } = setup();
  await owner.publishKey();
  await friend.publishKey();
  await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  const before = await owner.safetyCode('friend@example.com');
  friendAccount.key = key();
  await friend.publishKey();
  const change = changeOf(await owner.shareWithAccount({ fileId: V1, fileKey: key(), email: 'friend@example.com' }).then(() => null, (e: unknown) => e));
  assert.ok(change);
  const pinsBefore = ownerPins.file;
  const offered = await owner.keyChangeSafetyCode(change);
  assert.equal(ownerPins.file, pinsBefore, 'showing a key change pins nothing');
  assert.notEqual(offered.code, before.code);
  assert.deepEqual(offered.theirs, change.offered);
  assert.equal(offered.checkedAt, null);
  assert.equal((await owner.safetyCode('friend@example.com')).code, before.code, 'until accepted, the code is still the pinned key\'s');
  await assert.rejects(owner.markSafetyCodeChecked(offered), isCode('conflict'), 'not the pinned key yet');
  await owner.acceptNewKey(change);
  const now = await owner.safetyCode('friend@example.com');
  assert.equal(now.code, offered.code);
  // The friend's device, with its new key, shows the same code once it has pinned the owner.
  assert.equal((await friend.safetyCode('owner@example.com')).code, offered.code);
  await owner.markSafetyCodeChecked(offered);
  assert.ok(typeof (await owner.safetyCode('friend@example.com')).checkedAt === 'number');
});

test('a checked mark is the account\'s, sealed, and drops when either key changes', async () => {
  const { owner, friend, friendAccount, ownerAccount, ownerPins, opts } = setup();
  await owner.publishKey();
  await friend.publishKey();
  await owner.shareWithAccount({ fileId: FILE, fileKey: key(), email: 'friend@example.com' });
  const code = await owner.safetyCode('friend@example.com');
  const at = Date.now();
  await owner.markSafetyCodeChecked(code);
  const marked = ownerPins.file;
  await owner.markSafetyCodeChecked(code);
  assert.equal(ownerPins.file, marked, 'marking again writes nothing');
  assert.ok(!str(marked?.bytes ?? null)?.includes('checked'), 'the mark is inside the seal');
  const phone = fileShares(fakeSync('owner', ownerAccount, ownerPins), opts);
  const seen = await phone.safetyCode('friend@example.com');
  assert.ok((seen.checkedAt as number) >= at, 'another device of the account sees the mark');
  assert.equal(seen.code, code.code);
  // A later share to the same key keeps the mark.
  await owner.shareWithAccount({ fileId: V1, fileKey: key(), email: 'friend@example.com' });
  assert.equal((await owner.safetyCode('friend@example.com')).checkedAt, seen.checkedAt);

  // This account's own key changes in a rotation: the code changes, so the mark no longer applies to it.
  ownerAccount.retired = [ownerAccount.key];
  ownerAccount.key = key();
  const rotated = await owner.safetyCode('friend@example.com');
  assert.notEqual(rotated.code, code.code);
  assert.equal(rotated.checkedAt, null);
  await assert.rejects(owner.markSafetyCodeChecked(code), isCode('conflict'), 'a code made with the old key is not marked');
  await owner.markSafetyCodeChecked(rotated);
  assert.ok(typeof (await owner.safetyCode('friend@example.com')).checkedAt === 'number');

  // Their key changes and the change is accepted: the new pin starts unchecked.
  await owner.publishKey();
  friendAccount.key = key();
  await friend.publishKey();
  const change = changeOf(await owner.shareWithAccount({ fileId: V2, fileKey: key(), email: 'friend@example.com' }).then(() => null, (e: unknown) => e));
  assert.ok(change);
  await owner.acceptNewKey(change);
  assert.equal((await owner.safetyCode('friend@example.com')).checkedAt, null);
  await assert.rejects(owner.markSafetyCodeChecked(rotated), isCode('conflict'), 'a code of the replaced pin is not marked');
});
