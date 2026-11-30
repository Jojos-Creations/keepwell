/** Automerge documents through the account folder: real automerge-repo Repos on two devices over one folder. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as A from '@automerge/automerge';
import { type AutomergeUrl, type DocHandle, Repo } from '@automerge/automerge-repo';
import { automergeStorage, createSync, memorySyncProvider } from '../src/index.js';
import type { SyncKv, SyncProvider, SyncStorageAdapter, SyncStorageKey } from '../src/index.js';

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;

/** A device's own storage, in memory, with automerge-repo's key semantics. */
const memoryStorage = (): SyncStorageAdapter & { data: Map<string, Uint8Array> } => {
  const data = new Map<string, Uint8Array>();
  const starts = (key: SyncStorageKey, prefix: SyncStorageKey) => prefix.every((p, i) => key[i] === p);
  return {
    data,
    load: async (key) => data.get(JSON.stringify(key)),
    save: async (key, value) => void data.set(JSON.stringify(key), value.slice()),
    remove: async (key) => void data.delete(JSON.stringify(key)),
    loadRange: async (prefix) =>
      [...data].flatMap(([k, v]) => {
        const key = JSON.parse(k) as SyncStorageKey;
        return starts(key, prefix) ? [{ key, data: v }] : [];
      }),
    removeRange: async (prefix) => {
      for (const k of [...data.keys()]) if (starts(JSON.parse(k) as SyncStorageKey, prefix)) data.delete(k);
    },
  };
};

/** A provider that refuses every call while `offline` is set, as a device with no network. */
const switchable = (provider: SyncProvider) => {
  const state = { offline: false, uploadsFail: false };
  const gate = <T extends unknown[], R>(f: (...a: T) => Promise<R>, upload = false) => async (...a: T): Promise<R> => {
    if (state.offline || (upload && state.uploadsFail)) throw new TypeError('fetch failed');
    return f(...a);
  };
  const wrapped: SyncProvider = { ...provider, list: gate(provider.list), read: gate(provider.read), write: gate(provider.write, true), remove: gate(provider.remove) };
  return Object.assign(wrapped, { state });
};

async function signedIn(provider: SyncProvider, name: string) {
  const kv = memoryKv();
  await kv.set(`sync:${provider.id}:device`, name);
  const sync = createSync({ provider, kv, redirectUri: 'https://app.example/cb', fetch: tokenFetch });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

async function device(provider: SyncProvider, name: string, options: { key?: Uint8Array; local?: ReturnType<typeof memoryStorage> } = {}) {
  const sync = await signedIn(provider, name);
  const local = options.local ?? memoryStorage();
  const errors: unknown[] = [];
  const storage = automergeStorage(sync, { local, ...(options.key ? { key: options.key } : {}), onError: (e) => errors.push(e) });
  const repo = new Repo({ storage, network: [] });
  return { sync, local, storage, repo, errors };
}

type Doc = { title?: string; note?: string; panels?: string[] };
const pullInto = async (d: Awaited<ReturnType<typeof device>>, handle: DocHandle<Doc>) => {
  for (const bytes of await d.storage.pull(handle.documentId)) handle.update((doc) => A.loadIncremental(doc, bytes));
  await d.repo.flush();
};
const plain = (h: DocHandle<Doc>) => JSON.parse(JSON.stringify(h.doc())) as Doc;
const devicesWriting = (provider: ReturnType<typeof memorySyncProvider>) => new Set([...provider.files.keys()].filter((n) => n.startsWith('streams/')).map((n) => n.split('/')[2]));

test('a document made on one device opens on another from the folder alone', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, 'mac');
  const h = a.repo.create<Doc>({ title: 'Work', panels: ['inbox'] });
  await a.repo.flush();
  const b = await device(provider, 'ipad');
  const there = await b.repo.find<Doc>(h.url as AutomergeUrl);
  assert.deepEqual(plain(there), { title: 'Work', panels: ['inbox'] });
  assert.deepEqual(a.errors, []);
  assert.deepEqual(b.errors, []);
});

test('edits made on two devices at once both survive, and both devices end with the same document', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, 'mac');
  const ha = a.repo.create<Doc>({ title: 'Work', panels: ['inbox'] });
  await a.repo.flush();
  const b = await device(provider, 'ipad');
  const hb = await b.repo.find<Doc>(ha.url as AutomergeUrl);

  // Neither device has seen the other's edit: different fields, one shared list, and one field both set.
  ha.change((d) => {
    d.note = 'from the Mac';
    d.panels?.push('calendar');
    d.title = 'Work (Mac)';
  });
  hb.change((d) => {
    d.panels?.push('notes');
    d.title = 'Work (iPad)';
  });
  await a.repo.flush();
  await b.repo.flush();
  await pullInto(a, ha);
  await pullInto(b, hb);

  assert.deepEqual(plain(ha), plain(hb));
  const merged = plain(ha);
  assert.equal(merged.note, 'from the Mac');
  assert.deepEqual([...(merged.panels ?? [])].sort(), ['calendar', 'inbox', 'notes']);
  assert.ok(merged.title === 'Work (Mac)' || merged.title === 'Work (iPad)');
  // The value that lost is kept, readable as a conflict on both devices.
  assert.deepEqual(Object.values(A.getConflicts(ha.doc() as Doc, 'title') ?? {}).sort(), ['Work (Mac)', 'Work (iPad)']);
  assert.deepEqual(new Set(['mac', 'ipad']), devicesWriting(provider));
});

test('the merge does not depend on the order chunks arrive in or on any clock', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, 'mac');
  const ha = a.repo.create<Doc>({ panels: [] });
  await a.repo.flush();
  const b = await device(provider, 'ipad');
  const c = await device(provider, 'phone');
  const hb = await b.repo.find<Doc>(ha.url as AutomergeUrl);
  const hc = await c.repo.find<Doc>(ha.url as AutomergeUrl);
  hb.change((d) => void d.panels?.push('b'));
  hc.change((d) => void d.panels?.push('c'));
  await b.repo.flush();
  await c.repo.flush();
  // Each device pulls at a different moment and so meets the other edits in a different order.
  await pullInto(b, hb);
  await pullInto(a, ha);
  await pullInto(c, hc);
  await pullInto(b, hb);
  assert.deepEqual(plain(ha), plain(hb));
  assert.deepEqual(plain(hb), plain(hc));
  assert.deepEqual([...(plain(ha).panels ?? [])].sort(), ['b', 'c']);
});

test('offline, edits stay on the device and the document reopens; the next pull uploads them', async () => {
  const shared = memorySyncProvider();
  const flaky = switchable(shared);
  const local = memoryStorage();
  const a = await device(flaky, 'mac', { local });
  const ha = a.repo.create<Doc>({ title: 'Work' });
  await a.repo.flush();
  flaky.state.offline = true;
  ha.change((d) => void (d.note = 'written offline'));
  await a.repo.flush();
  assert.ok(a.errors.length > 0, 'the host hears that the folder could not be reached');

  // A restart while still offline opens the document from the device's own storage.
  const again = await device(flaky, 'mac', { local });
  assert.equal(plain(await again.repo.find<Doc>(ha.url as AutomergeUrl)).note, 'written offline');

  const b = await device(shared, 'ipad');
  assert.equal(plain(await b.repo.find<Doc>(ha.url as AutomergeUrl)).note, undefined, 'not in the folder yet');
  flaky.state.offline = false;
  await again.storage.pull(ha.documentId);
  const hb = await b.repo.find<Doc>(ha.url as AutomergeUrl);
  await pullInto(b, hb);
  assert.equal(plain(hb).note, 'written offline');
});

test('compaction replaces chunks with a snapshot, and deletes folder chunks only once the snapshot is there', async () => {
  const shared = memorySyncProvider();
  const flaky = switchable(shared);
  const a = await device(flaky, 'mac');
  const ha = a.repo.create<Doc>({ panels: [] });
  await a.repo.flush();
  const b = await device(shared, 'ipad');
  const hb = await b.repo.find<Doc>(ha.url as AutomergeUrl);
  for (let i = 0; i < 40; i++) {
    hb.change((d) => void d.panels?.push(`b${i}`));
    await b.repo.flush();
  }
  const ipadChunks = () => [...shared.files.keys()].filter((n) => n.includes('/ipad/'));
  assert.ok(ipadChunks().length >= 1);

  // The Mac loads the iPad's chunks, then compacts while uploads fail but deletes would go through: nothing leaves
  // the folder, because the snapshot that holds those chunks is not there yet.
  const reopened = await device(flaky, 'mac', { local: a.local });
  const hr = await reopened.repo.find<Doc>(ha.url as AutomergeUrl);
  const before = new Set(shared.files.keys());
  flaky.state.uploadsFail = true;
  for (let i = 0; i < 40; i++) {
    hr.change((d) => void d.panels?.push(`a${i}`));
    await reopened.repo.flush();
  }
  const snapshotKeys = [...reopened.local.data.keys()].filter((k) => k.includes('"snapshot"'));
  assert.ok(snapshotKeys.length >= 1, 'the repo compacted on this device');
  for (const name of before) assert.ok(shared.files.has(name), `${name} stays while the snapshot cannot be uploaded`);

  flaky.state.uploadsFail = false;
  await reopened.storage.pull(ha.documentId);
  const macSnapshots = [...shared.files.keys()].filter((n) => n.includes('/mac/snapshot/'));
  assert.ok(macSnapshots.length >= 1, 'the snapshot was uploaded');
  assert.ok([...before].some((name) => name.includes('/ipad/') && !shared.files.has(name)), 'chunks it replaced left the folder');

  // Whatever was deleted, a fresh device still reads every edit from what is left.
  const c = await device(shared, 'phone');
  const hc = await c.repo.find<Doc>(ha.url as AutomergeUrl);
  await pullInto(b, hb);
  await pullInto(c, hc);
  assert.equal(plain(hc).panels?.length, 80);
  assert.deepEqual(plain(hc), plain(hb));
});

test('with a key, the folder holds no document content', async () => {
  const provider = memorySyncProvider();
  const key = crypto.getRandomValues(new Uint8Array(32));
  const a = await device(provider, 'mac', { key });
  const h = a.repo.create<Doc>({ title: 'Secret plans' });
  await a.repo.flush();
  for (const [name, f] of provider.files) {
    if (!name.startsWith('streams/')) continue;
    assert.ok(!Buffer.from(f.bytes).includes('Secret plans'), name);
  }
  const b = await device(provider, 'ipad', { key });
  assert.equal(plain(await b.repo.find<Doc>(h.url as AutomergeUrl)).title, 'Secret plans');
});

test('only document chunks reach the folder; repo bookkeeping stays on the device', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, 'mac');
  a.repo.create<Doc>({ title: 'x' });
  await a.repo.flush();
  await a.storage.save(['storage-adapter-id'], new TextEncoder().encode('id'));
  await a.storage.save(['some-doc', 'sync-state', 'peer'], new Uint8Array([1]));
  for (const name of provider.files.keys()) assert.match(name, /^(streams\/automerge%3A[^/]+\/mac\/(incremental|snapshot)\/[0-9a-f]{64}|README.*)$/, name);
  assert.ok(await a.local.load(['storage-adapter-id']));
});

test('deleting a document on one device leaves it in the folder for the others', async () => {
  const provider = memorySyncProvider();
  const a = await device(provider, 'mac');
  const h = a.repo.create<Doc>({ title: 'Keep me' });
  await a.repo.flush();
  const before = [...provider.files.keys()];
  a.repo.delete(h.url as AutomergeUrl);
  await a.repo.flush();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([...provider.files.keys()], before);
  const b = await device(provider, 'ipad');
  assert.equal(plain(await b.repo.find<Doc>(h.url as AutomergeUrl)).title, 'Keep me');
});

test('a device that joins the account in a new storage resends the chunks that storage lacks', async () => {
  const old = memorySyncProvider();
  const a = await device(old, 'mac');
  const h = a.repo.create<Doc>({ title: 'Work', panels: ['inbox'] });
  const other = a.repo.create<Doc>({ title: 'Home' });
  await a.repo.flush();
  // The account moves while the Mac is away: the new storage holds what the old one held then.
  const next = Object.assign(memorySyncProvider(), { id: 'next' });
  for (const [name, f] of old.files) await next.write('t', name, new Uint8Array(f.bytes), null, f.modifiedAt);
  // The Mac's next edit still goes to the old storage, before it hears of the move.
  h.change((d) => {
    d.note = 'made after the move';
  });
  other.change((d) => {
    d.note = 'also after the move';
  });
  await a.repo.flush();
  const onNext = automergeStorage(await signedIn(next, 'mac'), { local: a.local });
  assert.equal(await onNext.resend(h.documentId), 1, 'the one document named');
  assert.equal(await onNext.resend(), 1, 'every other document this device holds');
  assert.equal(await onNext.resend(h.documentId), 0, 'nothing twice');
  assert.equal(await onNext.resend(), 0, 'nothing twice');
  const b = await device(next, 'ipad');
  assert.equal(plain(await b.repo.find<Doc>(h.url as AutomergeUrl)).note, 'made after the move');
  assert.equal(plain(await b.repo.find<Doc>(other.url as AutomergeUrl)).note, 'also after the move');
});
