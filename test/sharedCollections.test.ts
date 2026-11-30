/** keepwell shared collections, the client: create, invite, answer, read and add entries, and change who is in it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, fileShares, memoryKeyStore, sharedCollections, tiamat } from '../src/index.js';
import type { Sync, SyncRetiredKeys } from '../src/index.js';
import { checkRecord, checkWrite, type CollectionRecord, entryHash, followsRecord, parseRecord } from '../src/collectionCheck.js';
import { fromUtf8, hex, sha256 } from '../src/bytes.js';
import { tiamatServer } from './tiamatServer.js';
import { shareKeyOf } from '../src/shares.js';
import { collectionKeyId, newCollectionSigner, sealEarlier, sealGrant, signRecord } from '../src/collections.js';
import { type PinFile, usePinFile } from '../src/sharePins.js';
import { memoryPinFile } from './helpers/pinFile.js';
import { COLLECTION_PINS_PATH, collectionPins, useSeenKv } from '../src/collectionPins.js';

import type { SyncKv } from '../src/index.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

const ORIGIN = 'https://account.trytiamat.com';
const key = () => crypto.getRandomValues(new Uint8Array(32));
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const text = (b: Uint8Array) => new TextDecoder().decode(b);
const bytes = (s: string) => new TextEncoder().encode(s);

type Status = 'invited' | 'later' | 'joined' | 'declined' | 'left';
interface Coll {
  id: string;
  owner: string;
  ownerKey: string;
  record: string;
  parsed: CollectionRecord;
  people: Map<string, { role: 'view' | 'edit'; status: Status }>;
  grants: Map<string, string>;
  objects: Map<string, { rev: string; bytes: Uint8Array; by: string }>;
}

/** The account server's collection and share-key routes, as its README describes them, checked with keepwell's own code. */
function collectionServer() {
  const accounts = new Map<string, { id: string; email: string; publicKey?: string }>();
  const colls = new Map<string, Coll>();
  // As the server: one limit per owner for what editors write across all that owner's collections together.
  const ownerLimits = new Map<string, number>();
  const DEFAULT_LIMIT = 1_000_000_000;
  const editorBytes = (c: Coll) => [...c.objects.values()].filter((o) => o.by !== c.owner).reduce((n, o) => n + o.bytes.length, 0);
  const usedBy = (owner: string) => [...colls.values()].filter((c) => c.owner === owner).reduce((n, c) => n + editorBytes(c), 0);
  const limitOf = (owner: string) => ownerLimits.get(owner) ?? DEFAULT_LIMIT;
  let rev = 0;
  const log: string[] = [];
  const refuse = { record: false, object: false, notAdmin: new Set<'post' | 'record' | 'grant' | 'limit' | 'delete'>() };
  // As the server: a locked account takes share changes only from an admin or the founder, and says so after it has
  // found the collection and checked the caller owns it.
  const notAdmin = (route: 'post' | 'record' | 'grant' | 'limit' | 'delete') => (refuse.notAdmin.has(route) ? json({ error: 'not_admin' }, 403) : null);
  const add = (token: string, email: string) => accounts.set(token, { id: `acct-${email.split('@')[0]}`, email });
  const emailOf = (id: string) => [...accounts.values()].find((a) => a.id === id)?.email ?? null;
  const json = (v: unknown, status = 200) => Response.json(v, { status });
  const syncPeople = (c: Coll) => {
    for (const a of [...c.people.keys()]) if (!c.parsed.people.some((p) => p.account === a)) c.people.delete(a);
    // As the server: an account the record drops is handed nothing more, its grants included.
    for (const name of [...c.grants.keys()]) if (!c.people.has(name.split('/')[1] as string) && name.split('/')[1] !== c.owner) c.grants.delete(name);
    for (const p of c.parsed.people) {
      const was = c.people.get(p.account);
      c.people.set(p.account, { role: p.role, status: was?.status ?? 'invited' });
    }
  };
  const fetchFn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    const me = accounts.get((headers.get('authorization') ?? '').replace(/^Bearer /, ''));
    if (!me) return new Response('', { status: 401 });
    const raw = init.body === undefined || init.body === null ? '' : typeof init.body === 'string' ? init.body : fromUtf8(init.body as Uint8Array);
    const body = () => JSON.parse(raw) as Record<string, unknown>;
    const path = url.pathname;
    log.push(`${method} ${path.replace(/^\/v1\/collections\/[0-9a-f]{32}/, '')}`);
    if (path === '/v1/share-key') {
      if (method === 'PUT') me.publicKey = body().publicKey as string;
      return method === 'PUT' ? new Response(null, { status: 204 }) : me.publicKey ? json({ publicKey: me.publicKey }) : json({ error: 'not_found' }, 404);
    }
    if (path === '/v1/share-key/lookup') {
      const found = [...accounts.values()].find((a) => a.email === body().email && a.publicKey);
      return found ? json({ accountId: found.id, publicKey: found.publicKey }) : json({ error: 'not_found' }, 404);
    }
    if (path === '/v1/collections' && method === 'GET') {
      const owned = [...colls.values()].filter((c) => c.owner === me.id).map((c) => ({ id: c.id, generation: c.parsed.generation, limit: limitOf(c.owner), used: editorBytes(c) }));
      const shared = [...colls.values()].flatMap((c) => {
        const p = c.people.get(me.id);
        return p && p.status !== 'declined' && p.status !== 'left' ? [{ id: c.id, generation: c.parsed.generation, owner: c.owner, ownerEmail: emailOf(c.owner), role: p.role, status: p.status }] : [];
      });
      return json({ account: me.id, owned, shared, sharedLimit: { limit: limitOf(me.id), used: usedBy(me.id) } });
    }
    if (path === '/v1/collections/limit' && method === 'PUT') {
      const refused = notAdmin('limit');
      if (refused) return refused;
      ownerLimits.set(me.id, body().limit as number);
      return json({ limit: limitOf(me.id) });
    }
    if (path === '/v1/collections' && method === 'POST') {
      const refused = notAdmin('post');
      if (refused) return refused;
      const b = body();
      const shape = parseRecord(b.record as string);
      if (!shape || 'newer' in shape) return json({ error: 'bad_record' }, 400);
      const r = await checkRecord(b.record as string, shape.id, shape.owner.key);
      if (!r || 'newer' in r || r.owner.account !== me.id) return json({ error: 'bad_record' }, 400);
      const c: Coll = { id: r.id, owner: me.id, ownerKey: r.owner.key, record: b.record as string, parsed: r, people: new Map(), grants: new Map(), objects: new Map() };
      syncPeople(c);
      colls.set(c.id, c);
      return json({ id: c.id, generation: r.generation }, 201);
    }
    const m = /^\/v1\/collections\/([0-9a-f]{32})(?:\/(.*))?$/.exec(path);
    const c = m ? colls.get(m[1] as string) : undefined;
    const p = c?.people.get(me.id);
    const owner = c?.owner === me.id;
    if (!c || (!owner && (!p || p.status === 'declined' || p.status === 'left'))) return json({ error: 'not_found' }, 404);
    const part = m?.[2] ?? '';
    const moves: Record<string, [Status[], Status]> = { accept: [['invited', 'later', 'joined'], 'joined'], later: [['invited', 'later'], 'later'], decline: [['invited', 'later'], 'declined'], leave: [['joined'], 'left'] };
    if (Object.hasOwn(moves, part) && method === 'POST') {
      const [from, to] = moves[part] as [Status[], Status];
      if (!p || !from.includes(p.status)) return json({ error: 'not_now' }, 409);
      p.status = to;
      return json({ status: to });
    }
    if (part === '' && method === 'GET') {
      const base = { record: c.record, role: owner ? 'owner' : p?.role, limit: limitOf(c.owner), used: editorBytes(c) };
      if (!owner) return json({ ...base, status: p?.status, ownerEmail: emailOf(c.owner) });
      return json({ ...base, people: [...c.people].map(([account, x]) => ({ account, role: x.role, status: x.status, changedAt: 0, email: emailOf(account) })) });
    }
    if (part === '' && method === 'DELETE' && owner) {
      const refused = notAdmin('delete');
      if (refused) return refused;
      colls.delete(c.id);
      return new Response(null, { status: 204 });
    }
    if (part === 'record' && method === 'PUT' && owner) {
      const refused = notAdmin('record');
      if (refused) return refused;
      if (refuse.record) return json({ error: 'stale' }, 409);
      // As the server: the record names the owner grant stored ahead for it.
      const nextGen = (JSON.parse(raw) as { generation: number }).generation;
      const ownGrant = c.grants.get(`${nextGen}/${c.owner}`);
      if (!ownGrant || hex(await sha256(bytes(ownGrant))) !== headers.get('x-owner-grant')) return json({ error: 'stale' }, 409);
      const next = await checkRecord(raw, c.id, c.ownerKey);
      if (!next || 'newer' in next) return json({ error: 'bad_record' }, 400);
      if (followsRecord(c.parsed, next)) return json({ error: 'stale' }, 409);
      c.record = raw;
      c.parsed = next;
      syncPeople(c);
      return json({ generation: next.generation });
    }
    if (part === 'limit' && method === 'PUT' && owner) {
      const refused = notAdmin('limit');
      if (refused) return refused;
      // As the server: a per-collection limit is accepted and does nothing.
      return json({ limit: limitOf(c.owner) });
    }
    const g = /^grants\/(\d+)\/(.+)$/.exec(part);
    if (g) {
      const name = `${g[1]}/${g[2]}`;
      if (method === 'PUT' && owner) {
        const refused = notAdmin('grant');
        if (refused) return refused;
        // As the server: a grant is for the current record, or the owner's own for the one about to follow it.
        if (Number(g[1]) > c.parsed.generation + (g[2] === me.id ? 1 : 0)) return json({ error: 'bad_generation' }, 400);
        if (g[2] === me.id && Number(g[1]) <= c.parsed.generation && c.grants.has(name) && c.grants.get(name) !== raw) return json({ error: 'stale' }, 409);
        c.grants.set(name, raw);
        return new Response(null, { status: 204 });
      }
      if (method === 'GET' && (owner || g[2] === me.id)) return c.grants.has(name) ? new Response(c.grants.get(name)) : json({ error: 'not_found' }, 404);
      return json({ error: 'not_found' }, 404);
    }
    if (!owner && p?.status !== 'joined') return json({ error: 'not_joined' }, 403);
    if (part === 'o' && method === 'GET') return json({ objects: [...c.objects.keys()].sort().map((name) => ({ name, rev: c.objects.get(name)?.rev })) });
    const o = /^o\/(.+)$/.exec(part);
    if (o) {
      const name = decodeURIComponent(o[1] as string);
      if (method === 'GET') {
        const found = c.objects.get(name);
        return found ? new Response(new Uint8Array(found.bytes)) : json({ error: 'not_found' }, 404);
      }
      if (!owner && p?.role !== 'edit') return json({ error: 'read_only' }, 403);
      const body = new Uint8Array(init.body as Uint8Array);
      const write = { id: c.id, generation: Number(headers.get('x-collection-generation')), op: 'put' as const, name, hash: hex(await sha256(body)), rev: '' };
      // As the server: the write is checked against the current record, so an old write key is a bad write.
      const ok = await checkWrite(c.parsed, write, headers.get('x-collection-signature') ?? '', body);
      if (!ok.ok) return json({ error: 'bad_write', reason: ok.reason }, 403);
      if (refuse.object) {
        refuse.object = false;
        return json({ error: 'stale', reason: 'record changed' }, 409);
      }
      if (c.objects.has(name)) return json({ error: 'conflict' }, 412);
      if (!owner && usedBy(c.owner) + body.length > limitOf(c.owner)) return json({ error: 'quota' }, 507);
      c.objects.set(name, { rev: String(++rev), bytes: body, by: me.id });
      return json({ rev: String(rev) });
    }
    return json({ error: 'not_found' }, 404);
  }) as typeof fetch;
  return { fetch: fetchFn, add, colls, log, refuse };
}

/** One account's own folder and one device's storage, as a sync made by `createSync` would have them. */
function accountStore() {
  return { pins: memoryPinFile(), collections: memoryPinFile() };
}

function fakeSync(token: string, account: { key: Uint8Array }, pinFile?: PinFile, store = accountStore(), seen: SyncKv = memoryKv()): Sync {
  const sync = {
    accessToken: async () => token,
    accountKey: async () => account.key,
    retiredKeys: async (): Promise<SyncRetiredKeys> => ({ keys: [], lockedFiles: new Set<string>() }),
  } as unknown as Sync;
  usePinFile(sync, pinFile ?? store.pins);
  usePinFile(sync, store.collections, COLLECTION_PINS_PATH);
  useSeenKv(sync, seen);
  return sync;
}

test('a collection reaches each invited account only once it joins, and every entry reads back for owner and guests', async () => {
  const { owner, editor, viewer } = await setupPair();

  const made = await owner.create({ kind: 'space', name: 'Trip', from: 'Joe', limit: 1_000_000, people: [{ email: 'editor@example.com', role: 'edit' }, { email: 'viewer@example.com', role: 'view' }] });
  assert.equal(made.role, 'owner');
  assert.deepEqual(made.about, { from: 'Joe', name: 'Trip', kind: 'space', count: 0 });
  const first = await made.add(bytes('owner wrote'));

  const cards = await viewer.invites();
  assert.deepEqual(cards.map((c) => [c.id, c.role, c.status, c.ownerEmail, c.invite?.name]), [[made.id, 'view', 'invited', 'owner@example.com', 'Trip']]);
  await assert.rejects(viewer.open(made.id), isCode('not-shared'), 'nothing opens before the invite is answered');
  await viewer.later(made.id);
  assert.equal((await viewer.invites())[0]?.status, 'later', 'Not now keeps the invite');

  const asEditor = await editor.accept(made.id);
  assert.equal(asEditor.role, 'edit');
  await asEditor.add(bytes('editor wrote'));
  const asViewer = await viewer.accept(made.id);
  await assert.rejects(asViewer.add(bytes('x')), isCode('unauthorized'));
  for (const c of [made, asEditor, asViewer]) assert.deepEqual((await c.entries()).map((e) => text(e.body)).sort(), ['editor wrote', 'owner wrote']);
  assert.ok((await asViewer.entries()).some((e) => e.name === first));
  assert.deepEqual((await made.people()).map((p) => [p.email, p.status]).sort(), [['editor@example.com', 'joined'], ['viewer@example.com', 'joined']]);
  await assert.rejects(asEditor.people(), isCode('unauthorized'));
  assert.deepEqual((await editor.list()).joined.map((j) => j.id), [made.id]);
});

test('removing an editor gives new keys: it keeps nothing new, and what was written before still reads', async () => {
  const s = await setupPair();
  const { server, owner } = s;
  const made = await owner.create({ kind: 'playlist', name: 'Mix', limit: 1_000_000, people: [{ email: 'editor@example.com', role: 'edit' }, { email: 'viewer@example.com', role: 'view' }] });
  const asEditor = await s.editor.accept(made.id);
  const asViewer = await s.viewer.accept(made.id);
  await asEditor.add(bytes('before'));
  const before = server.colls.get(made.id)?.parsed as CollectionRecord;

  await made.remove('acct-editor');
  const after = server.colls.get(made.id)?.parsed as CollectionRecord;
  assert.equal(after.generation, before.generation + 1);
  assert.ok(after.reading.generation > before.reading.generation, 'a new reading key');
  assert.ok(after.writing.generation > before.writing.generation, 'a new write key, since an editor left');
  assert.equal(after.kept.length, 1, 'the entry written under the old write key stays taken');
  // The removed editor still holds the old write key, and the store refuses it.
  await assert.rejects(asEditor.add(bytes('after')), (e) => e instanceof SyncError);
  await made.add(bytes('owner after'));
  const reopened = await s.viewer.open(made.id);
  assert.deepEqual((await reopened.entries()).map((e) => text(e.body)).sort(), ['before', 'owner after']);
  assert.equal(asViewer.generation, before.generation, 'an open collection keeps the record it opened');
  await assert.rejects(s.editor.open(made.id), isCode('not-shared'));
});

test('a viewer made editor writes; an editor made viewer loses the write key; adding someone keeps the keys', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'folder', name: 'Docs', limit: 1_000_000, people: [{ email: 'viewer@example.com', role: 'view' }] });
  await s.viewer.accept(made.id);
  const g1 = s.server.colls.get(made.id)?.parsed as CollectionRecord;
  await made.invite({ email: 'editor@example.com', role: 'edit' });
  const g2 = s.server.colls.get(made.id)?.parsed as CollectionRecord;
  assert.equal(g2.reading.keyId, g1.reading.keyId);
  assert.equal(g2.writing.key, g1.writing.key);
  await assert.rejects(made.invite({ email: 'editor@example.com', role: 'view' }), isCode('conflict'));
  await assert.rejects(made.invite({ email: 'nobody@example.com', role: 'view' }), isCode('not-shared'));

  await made.setRole('acct-viewer', 'edit');
  const promoted = await s.viewer.open(made.id);
  assert.equal(promoted.role, 'edit');
  await promoted.add(bytes('now I write'));
  await made.setRole('acct-viewer', 'view');
  const g4 = s.server.colls.get(made.id)?.parsed as CollectionRecord;
  assert.notEqual(g4.writing.key, g2.writing.key, 'a new write key once an editor becomes a viewer');
  const demoted = await s.viewer.open(made.id);
  assert.equal(demoted.role, 'view');
  assert.deepEqual((await demoted.entries()).map((e) => text(e.body)), ['now I write']);
});

test('a guest takes no record from another owner key once it has joined', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'space', name: 'Home', limit: 1, people: [{ email: 'viewer@example.com', role: 'view' }] });
  await s.viewer.accept(made.id);
  // The store swaps in a record and grant under the same id from an owner key of its own, at a higher generation.
  const c = s.server.colls.get(made.id) as Coll;
  const to = c.parsed.people[0]?.to as string;
  const ownerKey = await newCollectionSigner();
  const writing = { generation: 5, ...(await newCollectionSigner()) };
  const reading = { generation: 5, key: key() };
  const unsigned = {
    id: made.id,
    generation: 5,
    owner: { account: 'acct-owner', key: ownerKey.key },
    reading: { generation: 5, keyId: await collectionKeyId(reading.key) },
    earlier: await sealEarlier(made.id, reading, []),
    writing: { generation: 5, key: writing.key },
    people: [{ account: 'acct-viewer', role: 'view' as const, to }],
    kept: [],
  };
  c.record = await signRecord(unsigned, ownerKey);
  c.grants.set('5/acct-viewer', await sealGrant({ id: made.id, generation: 5, role: 'view', to, owner: ownerKey, reading }));
  // Control: a device with no pin for it takes the swapped collection, so only the pin stops it.
  assert.equal((await sharedCollections(fakeSync('viewer', { key: s.keys.viewer }), s.opts).open(made.id)).generation, 5);
  await assert.rejects(s.viewer.open(made.id), isCode('unreadable'));
});

test('the owner stores its own grant before each new record, so a refused record leaves the collection as it was', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'space', name: 'Home', limit: 1, people: [{ email: 'editor@example.com', role: 'edit' }] });
  await made.add(bytes('kept'));
  s.server.log.length = 0;
  s.server.refuse.record = true;
  await assert.rejects(made.remove('acct-editor'), isCode('conflict'));
  assert.deepEqual(s.server.log.filter((l) => l.startsWith('PUT')), ['PUT /grants/2/acct-owner', 'PUT /record']);
  s.server.refuse.record = false;
  s.server.log.length = 0;
  await made.remove('acct-editor');
  const puts = s.server.log.filter((l) => l.startsWith('PUT'));
  assert.deepEqual(puts.slice(0, 2), ['PUT /grants/2/acct-owner', 'PUT /record']);
  const again = await s.owner.open(made.id);
  assert.equal(again.generation, 2);
  assert.deepEqual((await again.entries()).map((e) => text(e.body)), ['kept']);
});

test('an editor whose keys are out of date is told to open again, and one at the limit is told so', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'space', name: 'Home', people: [{ email: 'editor@example.com', role: 'edit' }, { email: 'second@example.com', role: 'edit' }] });
  await s.owner.setSharedLimit(400);
  const stale = await s.editor.accept(made.id);
  await s.second.accept(made.id);
  await made.remove('acct-second');
  await assert.rejects(stale.add(bytes('old keys')), isCode('conflict'));
  const fresh = await s.editor.open(made.id);
  await fresh.add(bytes('new keys'));
  await assert.rejects(fresh.add(new Uint8Array(500)), (e: unknown) => isCode('quota')(e) && /across their shared collections/.test((e as Error).message));
});

test('one limit covers an owner\'s collections together: what editors write to either counts against it', async () => {
  const s = await setupPair();
  const a = await s.owner.create({ kind: 'space', name: 'A', people: [{ email: 'editor@example.com', role: 'edit' }] });
  const b = await s.owner.create({ kind: 'space', name: 'B', people: [{ email: 'editor@example.com', role: 'edit' }] });
  const editA = await s.editor.accept(a.id);
  const editB = await s.editor.accept(b.id);
  await editA.add(bytes('aaaaa'));
  await a.add(new Uint8Array(5000));
  const one = (await s.owner.sharedLimit()).used;
  assert.ok(one > 0 && one < 1000, 'only the editor\'s entry counts; the owner\'s 5000 bytes do not');
  await s.owner.setSharedLimit(2 * one);
  await editB.add(bytes('bbbbb'));
  assert.equal((await s.owner.sharedLimit()).used, 2 * one);
  await assert.rejects(editA.add(bytes('ccccc')), isCode('quota'), 'A is refused for what B used');
  await assert.rejects(editB.add(bytes('ddddd')), isCode('quota'));
  await s.owner.setSharedLimit(3 * one);
  await editA.add(bytes('eeeee'));
});

test('sharedLimit reads the account\'s limit and use, and setSharedLimit changes it', async () => {
  const s = await setupPair();
  const before = await s.owner.sharedLimit();
  assert.equal(before.used, 0);
  await s.owner.setSharedLimit(12_345);
  assert.deepEqual(await s.owner.sharedLimit(), { limit: 12_345, used: 0 });
  assert.equal((await s.editor.sharedLimit()).limit, before.limit, 'another account\'s limit is its own');
});

test('sharedLimit rejects when the server reports none', async () => {
  const s = await setupPair();
  const quiet = sharedCollections(fakeSync('owner', { key: s.keys.owner }), { ...s.opts, fetch: (async (i: string | URL | Request, init?: RequestInit) => {
    const res = await s.server.fetch(i, init);
    if (new URL(String(i)).pathname !== '/v1/collections' || init?.method !== 'GET') return res;
    const { sharedLimit: _gone, ...rest } = (await res.json()) as Record<string, unknown>;
    return Response.json(rest);
  }) as typeof fetch });
  await assert.rejects(quiet.sharedLimit(), isCode('unreadable'));
});

test('create leaves limit out of the request when none is given, and still sends one when it is', async () => {
  const s = await setupPair();
  const sent: unknown[] = [];
  const spy = sharedCollections(fakeSync('owner', { key: s.keys.owner }), { ...s.opts, fetch: (async (i: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(i)).pathname === '/v1/collections' && init?.method === 'POST') sent.push(Object.keys(JSON.parse(String(init.body))));
    return s.server.fetch(i, init);
  }) as typeof fetch });
  await spy.create({ kind: 'space', name: 'Plain' });
  await spy.create({ kind: 'space', name: 'Old', limit: 5 });
  assert.deepEqual(sent, [['record'], ['record', 'limit']]);
});

test('setLimit on one collection changes nothing about the joint limit', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'space', name: 'A' });
  await s.owner.setSharedLimit(777);
  await made.setLimit(5);
  assert.equal((await s.owner.sharedLimit()).limit, 777);
});

test('the store\'s refusals of an entry map to the code the caller can act on', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'space', name: 'Home', limit: 1_000_000, people: [{ email: 'editor@example.com', role: 'edit' }] });
  const stale = await s.editor.accept(made.id);

  await made.setRole('acct-editor', 'view');
  await assert.rejects(stale.add(bytes('x')), isCode('unauthorized'), 'read_only');

  await made.remove('acct-editor');
  await made.invite({ email: 'editor@example.com', role: 'edit' });
  await assert.rejects(stale.add(bytes('x')), isCode('not-shared'), 'not_joined');

  const joined = await s.editor.accept(made.id);
  s.server.refuse.object = true;
  await assert.rejects(joined.add(bytes('x')), isCode('conflict'), 'the record moved between check and write');
  assert.equal(s.server.refuse.object, false, 'the hook fired');
  await joined.add(bytes('x'));
});

test('a guest that declined or left stays listed until the owner takes it off, and can be invited again', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'space', name: 'Home', limit: 1_000_000, people: [{ email: 'editor@example.com', role: 'edit' }, { email: 'viewer@example.com', role: 'view' }] });
  await s.editor.accept(made.id);
  await s.editor.leave(made.id);
  await s.viewer.decline(made.id);
  const g1 = s.server.colls.get(made.id)?.parsed as CollectionRecord;
  await made.invite({ email: 'second@example.com', role: 'view' });
  const g2 = s.server.colls.get(made.id)?.parsed as CollectionRecord;
  assert.deepEqual(g2.people.map((p) => p.account), ['acct-editor', 'acct-second', 'acct-viewer'], 'nobody is taken off on the server\'s word');
  assert.equal(g2.reading.keyId, g1.reading.keyId, 'an invite alone keeps the keys');
  assert.deepEqual((await made.people()).map((p) => [p.account, p.status]).sort(), [['acct-editor', 'left'], ['acct-second', 'invited'], ['acct-viewer', 'declined']]);
  await made.remove('acct-editor');
  const g3 = s.server.colls.get(made.id)?.parsed as CollectionRecord;
  assert.deepEqual(g3.people.map((p) => p.account), ['acct-second', 'acct-viewer']);
  assert.notEqual(g3.reading.keyId, g1.reading.keyId, 'a new reading key once the owner takes someone off');
  assert.notEqual(g3.writing.key, g1.writing.key, 'a new write key, since an editor was taken off');
  assert.ok(![...(s.server.colls.get(made.id) as Coll).grants.keys()].some((g) => g.endsWith('/acct-editor')), 'a removed account keeps no grants');
  await made.invite({ email: 'viewer@example.com', role: 'view' });
  assert.deepEqual((await s.viewer.invites()).map((c) => c.id), [made.id], 'one that declined is invited again as new');
  await assert.rejects(made.invite({ email: 'second@example.com', role: 'view' }), isCode('conflict'), 'one still invited is already listed');
});

test('an owner change keeps a guest the server falsely reports as gone, with the same keys', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'space', name: 'Home', limit: 1_000_000, people: [{ email: 'editor@example.com', role: 'edit' }] });
  await s.editor.accept(made.id);
  const before = s.server.colls.get(made.id)?.parsed as CollectionRecord;
  // The store says the editor left, which it did not.
  (s.server.colls.get(made.id) as Coll).people.set('acct-editor', { role: 'edit', status: 'left' });
  await made.invite({ email: 'viewer@example.com', role: 'view' });
  const after = s.server.colls.get(made.id)?.parsed as CollectionRecord;
  assert.deepEqual(after.people.map((p) => p.account), ['acct-editor', 'acct-viewer']);
  assert.equal(after.reading.keyId, before.reading.keyId);
  assert.equal(after.writing.key, before.writing.key);
});

/** As a dishonest store: replaces the record and `account`'s grant with ones under owner keys of its own. */
async function swapOwner(c: Coll, account: string, role: 'owner' | 'view', to: string, recordOwner = c.owner) {
  const ownerKey = await newCollectionSigner();
  const writing = { generation: 5, ...(await newCollectionSigner()) };
  const reading = { generation: 5, key: key() };
  const unsigned = {
    id: c.id,
    generation: 5,
    owner: { account: recordOwner, key: ownerKey.key },
    reading: { generation: 5, keyId: await collectionKeyId(reading.key) },
    earlier: await sealEarlier(c.id, reading, []),
    writing: { generation: 5, key: writing.key },
    people: role === 'owner' ? [] : [{ account, role, to }],
    kept: [],
  };
  c.record = await signRecord(unsigned, ownerKey);
  c.parsed = (await checkRecord(c.record, c.id, ownerKey.key)) as CollectionRecord;
  c.ownerKey = ownerKey.key;
  c.grants.set(`5/${account}`, await sealGrant({ id: c.id, generation: 5, role, to, owner: ownerKey, reading, ...(role === 'owner' ? { writing } : {}) }));
}

test('the store cannot swap in its own owner key at create: the pin is the key just made', async () => {
  const s = await setupPair();
  const to = (await shareKeyOf(s.keys.owner)).publicKey;
  let swapped = false;
  const lying = (async (i: string | URL | Request, init?: RequestInit) => {
    const res = await s.server.fetch(i, init);
    const path = new URL(String(i)).pathname;
    if (path === '/v1/collections' && init?.method === 'POST') {
      const { id } = (await res.clone().json()) as { id: string };
      await swapOwner(s.server.colls.get(id) as Coll, 'acct-owner', 'owner', to);
      swapped = true;
    }
    return res;
  }) as typeof fetch;
  const owner = sharedCollections(fakeSync('owner', { key: s.keys.owner }), { ...s.opts, fetch: lying });
  await assert.rejects(owner.create({ kind: 'space', name: 'Home' }), isCode('unreadable'));
  assert.ok(swapped, 'the store swapped the collection');
});

test('every device of the owner\'s account holds the pin, so a swapped record and owner grant open on none', async () => {
  const s = await setupPair();
  const store = accountStore();
  const first = sharedCollections(fakeSync('owner', { key: s.keys.owner }, undefined, store), s.opts);
  const made = await first.create({ kind: 'space', name: 'Home' });
  await made.add(bytes('real'));
  const second = () => sharedCollections(fakeSync('owner', { key: s.keys.owner }, undefined, store), s.opts);
  // Control: another device, or the same app after a restart, opens the real collection.
  assert.deepEqual((await (await second().open(made.id)).entries()).map((e) => text(e.body)), ['real']);
  await swapOwner(s.server.colls.get(made.id) as Coll, 'acct-owner', 'owner', (await shareKeyOf(s.keys.owner)).publicKey);
  await assert.rejects(second().open(made.id), isCode('unreadable'), 'a device that never opened it before');
  await assert.rejects(first.open(made.id), isCode('unreadable'));
  // A device whose account folder holds no pin for it takes no owner grant either: the account made no such collection.
  await assert.rejects(sharedCollections(fakeSync('owner', { key: s.keys.owner }), s.opts).open(made.id), (e: unknown) => isCode('unreadable')(e) && /no pin/.test((e as Error).message));
});

test('a guest\'s other devices hold the owner key its first device took', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'space', name: 'Home', people: [{ email: 'viewer@example.com', role: 'view' }] });
  const store = accountStore();
  const viewer = () => sharedCollections(fakeSync('viewer', { key: s.keys.viewer }, undefined, store), s.opts);
  await viewer().accept(made.id);
  const c = s.server.colls.get(made.id) as Coll;
  await swapOwner(c, 'acct-viewer', 'view', c.parsed.people[0]?.to as string);
  await assert.rejects(viewer().open(made.id), isCode('unreadable'));
  const cards = await viewer().invites();
  assert.deepEqual(cards, [], 'nothing is waiting');
});

test('a store that drops the collection pins, once a device has seen them, is refused', async () => {
  const s = await setupPair();
  const store = accountStore();
  const owner = sharedCollections(fakeSync('owner', { key: s.keys.owner }, undefined, store), s.opts);
  const made = await owner.create({ kind: 'space', name: 'Home' });
  assert.ok(store.collections.file, 'the pins were written');
  store.collections.file = null;
  await assert.rejects(owner.open(made.id), isCode('rolled-back'));
});

test('a pin the app kept is carried over to the account, and one naming another owner key is refused', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'space', name: 'Home', people: [{ email: 'viewer@example.com', role: 'view' }] });
  await s.viewer.accept(made.id);
  const c = s.server.colls.get(made.id) as Coll;
  const real = c.ownerKey;
  const kept = new Map([[made.id, { ownerKey: real, floor: 1 }]]);
  const legacy = { get: (id: string) => kept.get(id) ?? null, set: (id: string, pin: { ownerKey: string; floor: number }) => void kept.set(id, pin) };
  const store = accountStore();
  const viewer = (pins?: typeof legacy) => sharedCollections(fakeSync('viewer', { key: s.keys.viewer }, undefined, store), { ...s.opts, ...(pins ? { pins } : {}) });
  await viewer(legacy).open(made.id);
  assert.equal((await collectionPins(fakeSync('viewer', { key: s.keys.viewer }, undefined, store))).get(made.id)?.ownerKey, real, 'the account now holds the pin');
  await swapOwner(c, 'acct-viewer', 'view', c.parsed.people[0]?.to as string);
  await assert.rejects(viewer().open(made.id), isCode('unreadable'), 'held with no pins from the app');
  kept.set(made.id, { ownerKey: c.ownerKey, floor: 1 });
  await assert.rejects(viewer(legacy).open(made.id), (e: unknown) => isCode('unreadable')(e) && /pin/.test((e as Error).message), 'two pins that disagree');
});

test('a key change keeps an entry this owner device took, though the store leaves it out of the listing then', async () => {
  const s = await setupPair();
  let hide: string | null = null;
  const withholding = (async (i: string | URL | Request, init?: RequestInit) => {
    const res = await s.server.fetch(i, init);
    const url = new URL(String(i));
    if (hide === null || !url.pathname.endsWith('/o') || (init?.method ?? 'GET') !== 'GET') return res;
    const page = (await res.json()) as { objects: { name: string }[] };
    return Response.json({ ...page, objects: page.objects.filter((o) => o.name !== hide) });
  }) as typeof fetch;
  const store = accountStore();
  const seen = memoryKv();
  const owner = () => sharedCollections(fakeSync('owner', { key: s.keys.owner }, undefined, store, seen), { ...s.opts, fetch: withholding });
  const made = await owner().create({ kind: 'space', name: 'Home', people: [{ email: 'editor@example.com', role: 'edit' }, { email: 'second@example.com', role: 'edit' }] });
  const editor = await s.editor.accept(made.id);
  const name = await editor.add(bytes('by the editor'));
  await (await s.second.accept(made.id)).add(bytes('by the second'));
  // The owner's app reads the collection, in a run before the key change.
  assert.equal((await (await owner().open(made.id)).entries()).length, 2);
  hide = name;
  await (await owner().open(made.id)).remove('acct-second');
  hide = null;
  const record = s.server.colls.get(made.id)?.parsed as CollectionRecord;
  assert.ok(record.kept.includes(entryHash(name) as string), 'the held-back entry stays taken');
  assert.deepEqual((await (await s.editor.open(made.id)).entries()).map((e) => text(e.body)).sort(), ['by the editor', 'by the second']);
});

test('a device takes no earlier record than it has already taken', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'space', name: 'Home', limit: 1, people: [{ email: 'viewer@example.com', role: 'view' }] });
  await s.viewer.accept(made.id);
  const c = s.server.colls.get(made.id) as Coll;
  const first = c.record;
  await made.invite({ email: 'editor@example.com', role: 'view' });
  assert.equal((await s.viewer.open(made.id)).generation, 2);
  // The store serves generation 1 again, signed by the same owner key, with its grant still there.
  c.record = first;
  await assert.rejects(s.viewer.open(made.id), isCode('rolled-back'));
  // Control: a device that never took generation 2 opens it.
  assert.equal((await sharedCollections(fakeSync('viewer', { key: s.keys.viewer }), s.opts).open(made.id)).generation, 1);
});

test('declining or leaving ends access, and the owner sees it', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'space', name: 'Home', limit: 1, people: [{ email: 'viewer@example.com', role: 'view' }, { email: 'editor@example.com', role: 'edit' }] });
  await s.viewer.decline(made.id);
  assert.deepEqual(await s.viewer.invites(), []);
  await assert.rejects(s.viewer.accept(made.id), isCode('not-shared'));
  await s.editor.accept(made.id);
  await s.editor.leave(made.id);
  await assert.rejects(s.editor.leave(made.id), isCode('not-shared'));
  assert.deepEqual((await made.people()).map((p) => [p.account, p.status]).sort(), [['acct-editor', 'left'], ['acct-viewer', 'declined']]);
  await made.remove('acct-viewer');
  await made.remove('acct-editor');
  assert.deepEqual(await made.people(), []);
  await made.delete();
  assert.equal(s.server.colls.size, 0);
});

test('an entry the store forges, or one from a removed key, is left out', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'space', name: 'Home', limit: 1, people: [{ email: 'viewer@example.com', role: 'view' }] });
  const asViewer = await s.viewer.accept(made.id);
  await made.add(bytes('real'));
  const c = s.server.colls.get(made.id) as Coll;
  const forged = bytes('{"format":1}');
  c.objects.set(`e/${hex(await sha256(forged))}`, { rev: 'x', by: c.owner, bytes: forged });
  c.objects.set(`e/${'00'.repeat(32)}`, { rev: 'y', by: c.owner, bytes: (c.objects.values().next().value as { bytes: Uint8Array }).bytes });
  assert.deepEqual((await asViewer.entries()).map((e) => text(e.body)), ['real']);
  assert.ok([...c.objects.keys()].every((n) => n.startsWith('e/') && entryHash(n) !== null));
});

const NOT_ADMIN = (e: unknown) => e instanceof SyncError && e.code === 'unauthorized' && e.status === 403;

test('each owner share change is refused as unauthorized by whichever route the store refuses, and entries still add', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'space', name: 'Home', limit: 1_000_000, people: [{ email: 'editor@example.com', role: 'edit' }] });
  const calls: Record<string, () => Promise<unknown>> = {
    create: () => s.owner.create({ kind: 'space', name: 'Two', limit: 1 }),
    invite: () => made.invite({ email: 'viewer@example.com', role: 'view' }),
    remove: () => made.remove('acct-editor'),
    setRole: () => made.setRole('acct-editor', 'view'),
    setLimit: () => made.setLimit(5),
    setSharedLimit: () => s.owner.setSharedLimit(5),
    delete: () => made.delete(),
  };
  const refusing: Record<'post' | 'record' | 'grant' | 'limit' | 'delete', string[]> = {
    post: ['create'],
    grant: ['create', 'invite', 'remove', 'setRole'],
    record: ['invite', 'remove', 'setRole'],
    limit: ['setLimit', 'setSharedLimit'],
    delete: ['delete'],
  };
  for (const [route, names] of Object.entries(refusing) as [keyof typeof refusing, string[]][]) {
    for (const name of names) {
      s.server.refuse.notAdmin.clear();
      s.server.refuse.notAdmin.add(route);
      await assert.rejects((calls[name] as () => Promise<unknown>)(), NOT_ADMIN, `${name} when only ${route} is refused`);
    }
  }
  s.server.refuse.notAdmin.clear();
  for (const route of ['post', 'record', 'grant', 'limit', 'delete'] as const) s.server.refuse.notAdmin.add(route);
  await made.add(bytes('still adds'));
  s.server.refuse.notAdmin.clear();
  assert.deepEqual((await made.entries()).map((e) => text(e.body)), ['still adds']);
  await made.delete();
});

test('a refusal as not an admin reaches the app at once: one request, no token refresh', async () => {
  const drive = tiamatServer();
  const server = collectionServer();
  server.add('a', 'owner@example.com');
  const seen: string[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    seen.push(`${init?.method ?? 'GET'} ${path.replace(/[0-9a-f]{32}/, ':id')}`);
    return /^\/v1\/(collections|share-key)/.test(path) ? server.fetch(input, init) : drive.fetch(input, init);
  }) as typeof fetch;
  const kv = new Map<string, string>();
  const provider = tiamat({ clientId: 'app', folder: 'app', fetch: fetchFn });
  const sync = createSync({ provider, kv: { get: async (k) => kv.get(k), set: async (k, v) => void kv.set(k, v) }, keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: fetchFn });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  await sync.setUpAccountKey('Mac');
  const made = await sharedCollections(sync, { fetch: fetchFn, retries: 0 }).create({ kind: 'space', name: 'Home', limit: 1 });
  server.refuse.notAdmin.add('limit');
  seen.length = 0;
  await assert.rejects(made.setLimit(5), NOT_ADMIN);
  assert.deepEqual(seen, ['PUT /v1/collections/:id/limit']);
  seen.length = 0;
  await assert.rejects(sharedCollections(sync, { fetch: fetchFn, retries: 0 }).setSharedLimit(5), NOT_ADMIN);
  assert.deepEqual(seen, ['PUT /v1/collections/limit']);
});

async function setupPair() {
  const server = collectionServer();
  for (const who of ['owner', 'editor', 'viewer', 'second']) server.add(who, `${who}@example.com`);
  const opts = { origin: ORIGIN, fetch: server.fetch, retries: 0 };
  const keys = { owner: key(), editor: key(), viewer: key(), second: key() };
  const mk = (who: keyof typeof keys) => sharedCollections(fakeSync(who, { key: keys[who] }), opts);
  for (const who of ['editor', 'viewer', 'second'] as const) await fileShares(fakeSync(who, { key: keys[who] }), opts).publishKey();
  return { server, opts, keys, owner: mk('owner'), editor: mk('editor'), viewer: mk('viewer'), second: mk('second') };
}


test('an invite to an email whose sharing key changed since it was pinned stores nothing', async () => {
  const s = await setupPair();
  const made = await s.owner.create({ kind: 'folder', name: 'Docs', people: [{ email: 'editor@example.com', role: 'edit' }] });
  await made.remove('acct-editor');
  // The editor's key is now another one, as a server answering with its own key would make it.
  await fileShares(fakeSync('editor', { key: key() }), s.opts).publishKey();
  const count = s.server.colls.size;
  const generation = made.generation;
  await assert.rejects(s.owner.create({ kind: 'folder', name: 'Again', people: [{ email: 'editor@example.com', role: 'view' }] }), isCode('key-changed'));
  assert.equal(s.server.colls.size, count, 'no collection was made');
  await assert.rejects(made.invite({ email: 'editor@example.com', role: 'view' }), isCode('key-changed'));
  assert.equal(made.generation, generation, 'no record was signed');
  await made.invite({ email: 'viewer@example.com', role: 'view' });
});

test('a collection its owner made on 0.14.0 opens for the owner once adopted, and on every device after', async () => {
  const old = await import('keepwell-0.14.0');
  const s = await setupPair();
  // 0.14.0 kept collection pins in memory unless the app passed `pins`; nothing went to the account folder.
  const before = old.sharedCollections(fakeSync('owner', { key: s.keys.owner }) as never, s.opts);
  const made = await before.create({ kind: 'space', name: 'Family', people: [{ email: 'editor@example.com', role: 'edit' }] });
  await made.add(bytes('photos from before the update'));

  const store = accountStore();
  const after = () => sharedCollections(fakeSync('owner', { key: s.keys.owner }, undefined, store), s.opts);
  assert.deepEqual((await after().list()).owned.map((o) => o.id), [made.id], 'the listing still names it');
  await assert.rejects(after().open(made.id), (e: unknown) => isCode('unreadable')(e) && /adopt/.test((e as Error).message), 'no pin yet, and the error says how to get one');

  const adopted = await after().adopt(made.id);
  assert.equal(adopted.role, 'owner');
  assert.deepEqual((await adopted.entries()).map((e) => text(e.body)), ['photos from before the update']);
  await adopted.invite({ email: 'viewer@example.com', role: 'view' });
  await adopted.add(bytes('and after'));

  // The pin is in the account folder now: another device of the account opens it with no further step.
  const another = await after().open(made.id);
  assert.deepEqual((await another.entries()).map((e) => text(e.body)).sort(), ['and after', 'photos from before the update']);
  // The 0.14.0 editor reads what the adopted owner wrote.
  const editor = await sharedCollections(fakeSync('editor', { key: s.keys.editor }), s.opts).accept(made.id);
  assert.equal((await editor.entries()).length, 2);
});

test('adopt refuses what the owner never made: another owner key, a joined collection, a pinned one the store swapped', async () => {
  const s = await setupPair();
  const store = accountStore();
  const mine = () => sharedCollections(fakeSync('owner', { key: s.keys.owner }, undefined, store), s.opts);
  const made = await mine().create({ kind: 'space', name: 'Home', people: [{ email: 'viewer@example.com', role: 'view' }] });
  await s.viewer.accept(made.id);
  await assert.rejects(s.viewer.adopt(made.id), isCode('unreadable'), 'a guest is not the owner');
  // A collection the account never made, planted as an owner grant: no pin, and adopt names the account the record says owns it.
  const c = s.server.colls.get(made.id) as Coll;
  await swapOwner(c, 'acct-owner', 'owner', (await shareKeyOf(s.keys.owner)).publicKey);
  await assert.rejects(mine().open(made.id), isCode('unreadable'));
  await assert.rejects(mine().adopt(made.id), isCode('unreadable'), 'the pin made at create still holds');
  const fresh = sharedCollections(fakeSync('owner', { key: s.keys.owner }), s.opts);
  await assert.rejects(fresh.adopt('f'.repeat(32)), isCode('not-shared'), 'no such collection');
  await assert.rejects(fresh.adopt('nope'), isCode('invalid-name'));
});

test('adopt takes an owner grant only with a record that names this account as the owner', async () => {
  const s = await setupPair();
  const to = (await shareKeyOf(s.keys.owner)).publicKey;
  const made = await s.owner.create({ kind: 'space', name: 'Home' });
  const c = s.server.colls.get(made.id) as Coll;
  const fresh = () => sharedCollections(fakeSync('owner', { key: s.keys.owner }), s.opts);
  await swapOwner(c, 'acct-owner', 'owner', to, 'acct-second');
  await assert.rejects(fresh().adopt(made.id), isCode('unreadable'));
  // Control: the same planted keys, with the record naming this account, are what adopt takes.
  await swapOwner(c, 'acct-owner', 'owner', to);
  assert.equal((await fresh().adopt(made.id)).role, 'owner');
});
