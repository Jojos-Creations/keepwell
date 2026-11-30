/** People: a device's link to a person, who may sign one, and what a device refuses to take as one. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, createSync, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { SyncKv, SyncPerson, SyncProvider } from '../src/index.js';
import { b64url, fields } from '../src/bytes.js';
import { importSigningKey, signAsDevice } from '../src/deviceSign.js';

const DAY = 86_400_000;
const memoryKv = () => {
  const map = new Map<string, string>();
  return { map, get: async (k: string) => map.get(k), set: async (k: string, v: string) => void map.set(k, v) } satisfies SyncKv & { map: Map<string, string> };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
type Memory = ReturnType<typeof memorySyncProvider>;
const json = (p: Memory, name: string) => JSON.parse(Buffer.from(p.files.get(name)?.bytes ?? new Uint8Array()).toString());
const put = (p: Memory, name: string, text: string) => p.write('t', name, new TextEncoder().encode(text), p.files.get(name)?.rev ?? null, 1);
const refused = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;
const names = (p: Memory, pattern: RegExp) => [...p.files.keys()].filter((n) => pattern.test(n)).sort();

async function device(provider: SyncProvider, clock: { t: number }) {
  const keyStore = memoryKeyStore();
  const kv = memoryKv();
  const sync = createSync({ provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return { sync, keyStore, kv, id: '' };
}
type Device = Awaited<ReturnType<typeof device>>;

/** An account founded by a, with b a basic member, c a sub-admin, d an admin, and e paired but no member. */
async function account(sealed = false) {
  const provider = sealed ? Object.assign(memorySyncProvider(), { sealed: true as const }) : memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const a = await device(provider, clock);
  await a.sync.setUpAccountKey('Founder phone');
  const join = async (name: string) => {
    clock.t += 1000;
    const d = await device(provider, clock);
    const { code } = await d.sync.requestPairing(name);
    await a.sync.approvePairing(code);
    await d.sync.checkPairing();
    return d;
  };
  const all = { a, b: await join('B'), c: await join('C'), d: await join('D'), e: await join('E') };
  for (const d of Object.values(all)) d.id = (await d.sync.devices()).find((e) => e.thisDevice)!.deviceId;
  for (const d of Object.values(all)) await d.sync.devices();
  const { founderCode } = await a.sync.foundMembership();
  await a.sync.admitMember(all.b.id, 'basic');
  await a.sync.admitMember(all.c.id, 'sub-admin');
  await a.sync.admitMember(all.d.id, 'admin');
  // Each member publishes the public key area keys are sealed to.
  for (const d of [all.a, all.b, all.c, all.d]) await d.sync.syncAreas();
  clock.t += 1000;
  return { provider, clock, founderCode, ...all };
}
const groupOf = (p: Memory): string => json(p, 'members/founder.json').group;
const signerOf = async (p: Memory, x: Device) => importSigningKey((await x.keyStore.get(`sign:${x.id}`))!, json(p, `devices/${x.id}.json`).sig);

const ADA: SyncPerson = { provider: 'google', subject: 'g-123', label: 'ada@example.com' };
const BOB: SyncPerson = { provider: 'tiamat', subject: 'acct-9', label: 'Bob' };
const path = (device: Device, by: Device) => `members/person-${device.id}.${by.id}.json`;
const linked = async (reader: Device) => Object.fromEntries((await reader.sync.people()).links.map((l) => [l.deviceId, l.person.subject]));

/** A statement file as `as` signs it, with whatever `over` changes after or before signing. */
async function forged(p: Memory, device: Device, by: Device, over: { as?: Device; person?: SyncPerson; version?: number; group?: string; sig?: string; extra?: object; format?: number } = {}) {
  const person = over.person ?? ADA;
  const r = { group: over.group ?? groupOf(p), deviceId: device.id, sig: over.sig ?? json(p, `devices/${device.id}.json`).sig, by: by.id, version: over.version ?? 1_767_225_700_000, ...person };
  const signature = b64url(await signAsDevice(await signerOf(p, over.as ?? by), fields('member person', 1, r.group, r.deviceId, r.sig, r.by, r.version, r.provider, r.subject, r.label)));
  return JSON.stringify({ format: over.format ?? 1, ...r, signature, ...over.extra });
}

test('an account with no membership has no people, and links nobody', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  const a = await device(provider, clock);
  await a.sync.setUpAccountKey('Phone');
  a.id = (await a.sync.devices())[0]!.deviceId;
  assert.deepEqual(await a.sync.people(), { links: [], claims: [], people: [] });
  await assert.rejects(a.sync.linkPerson(a.id, ADA), refused('not-member'));
  await assert.rejects(a.sync.claimPerson(ADA), refused('not-member'));
});

test('a member above a device links it to a person, every device reads the link, and a person holds the highest role of their devices', async () => {
  const { provider, a, b, c, d, e } = await account();
  await a.sync.linkPerson(b.id, ADA);
  await a.sync.linkPerson(d.id, { ...ADA, label: 'Ada L.' });
  await d.sync.linkPerson(c.id, BOB);
  assert.deepEqual(names(provider, /person-/), [path(b, a), path(c, d), path(d, a)].sort());
  for (const reader of [a, b, c, d, e]) {
    const seen = await reader.sync.people();
    assert.deepEqual(seen.links, [
      { deviceId: b.id, person: ADA, statedBy: a.id, role: 'basic', expired: false },
      { deviceId: c.id, person: BOB, statedBy: d.id, role: 'sub-admin', expired: false },
      { deviceId: d.id, person: { ...ADA, label: 'Ada L.' }, statedBy: a.id, role: 'admin', expired: false },
    ].sort((x, y) => (x.deviceId < y.deviceId ? -1 : 1)));
    assert.deepEqual(seen.claims, []);
    assert.deepEqual(seen.people.map((p) => [p.person.subject, p.role, [...p.deviceIds].sort()]), [['g-123', 'admin', [b.id, d.id].sort()], ['acct-9', 'sub-admin', [c.id]]]);
  }
});

test('a person whose devices have all lapsed has no role', async () => {
  const { clock, a, b } = await account();
  await a.sync.linkPerson(b.id, ADA);
  clock.t += 91 * DAY;
  const seen = await a.sync.people();
  assert.equal(seen.links[0]?.expired, true);
  assert.deepEqual(seen.people.map((p) => p.role), [undefined]);
});

test('only a member above a device links it; the founder links itself; nobody links a device that is no member', async () => {
  const { provider, a, b, c, d, e } = await account();
  await d.sync.linkPerson(b.id, ADA);
  await c.sync.linkPerson(b.id, BOB);
  for (const [who, target] of [[d, d], [d, a], [c, d], [c, c], [b, b], [b, c], [e, b]] as const) {
    await assert.rejects(who.sync.linkPerson(target.id, ADA), refused('not-member'), `${who.id} on ${target.id}`);
  }
  await assert.rejects(a.sync.linkPerson(e.id, ADA), refused('not-member'));
  await assert.rejects(a.sync.linkPerson('No Such', ADA), refused('invalid-name'));
  await a.sync.linkPerson(a.id, ADA);
  assert.equal((await b.sync.people()).links.find((l) => l.deviceId === a.id)?.statedBy, a.id);
  assert.equal(names(provider, /person-/).length, 3);
});

test('a later statement replaces an earlier one whoever signed it, and null takes a link back', async () => {
  const { clock, a, b, c, d } = await account();
  await c.sync.linkPerson(b.id, ADA);
  clock.t += 1000;
  await d.sync.linkPerson(b.id, BOB);
  assert.deepEqual(await linked(a), { [b.id]: 'acct-9' });
  // The sub-admin's clock is behind the admin's statement, and its next one is still numbered above it.
  clock.t -= 5000;
  await c.sync.linkPerson(b.id, ADA);
  assert.deepEqual(await linked(a), { [b.id]: 'g-123' });
  clock.t += 10_000;
  await d.sync.linkPerson(b.id, null);
  for (const reader of [a, b, c]) assert.deepEqual(await reader.sync.people(), { links: [], claims: [], people: [] });
});

test('a device says who carries it, a member above it confirms, and a claim is never a link', async () => {
  const { clock, a, b, d } = await account();
  await b.sync.claimPerson(ADA);
  await d.sync.claimPerson(BOB);
  let seen = await a.sync.people();
  assert.deepEqual(seen.links, []);
  assert.deepEqual(seen.people, []);
  assert.deepEqual(seen.claims.map((c) => [c.deviceId, c.person.subject, c.statedBy]).sort(), [[b.id, 'g-123', b.id], [d.id, 'acct-9', d.id]].sort());
  await a.sync.linkPerson(b.id, seen.claims.find((c) => c.deviceId === b.id)!.person);
  seen = await d.sync.people();
  assert.deepEqual(await linked(d), { [b.id]: 'g-123' });
  assert.deepEqual(seen.claims.map((c) => c.deviceId), [d.id], 'a claim the link already answers asks nothing');
  // A claim of someone else beside a link shows as a claim and changes no link.
  clock.t += 1000;
  await b.sync.claimPerson(BOB);
  seen = await a.sync.people();
  assert.deepEqual(await linked(a), { [b.id]: 'g-123' });
  assert.deepEqual(seen.claims.map((c) => [c.deviceId, c.person.subject]).sort(), [[b.id, 'acct-9'], [d.id, 'acct-9']].sort());
  clock.t += 1000;
  await b.sync.claimPerson(null);
  await d.sync.claimPerson(null);
  assert.deepEqual((await a.sync.people()).claims, []);
});

test('the founder’s claim is its link, and a device that is no current member claims nothing', async () => {
  const { clock, a, b, e } = await account();
  await a.sync.claimPerson(ADA);
  assert.deepEqual(await linked(b), { [a.id]: 'g-123' });
  assert.deepEqual((await b.sync.people()).claims, []);
  await assert.rejects(e.sync.claimPerson(ADA), refused('not-member'));
  clock.t += 91 * DAY;
  await assert.rejects(b.sync.claimPerson(ADA), refused('not-member'));
  await assert.rejects(a.sync.linkPerson(b.id, ADA), refused('not-member'), 'a lapsed founder signs nothing');
});

test('a claim dated far ahead does not stand in the way of a link', async () => {
  const { provider, clock, a, b, c } = await account();
  await put(provider, path(b, b), await forged(provider, b, b, { version: clock.t + 300 * DAY, person: BOB }));
  assert.deepEqual((await a.sync.people()).claims.map((x) => x.person.subject), ['acct-9']);
  await a.sync.linkPerson(b.id, ADA);
  assert.equal(json(provider, path(b, a)).version, clock.t);
  assert.deepEqual(await linked(c), { [b.id]: 'g-123' });
});

test('a statement is refused when its signer is not above the device, its signature is another’s, or its file is not exactly one', async () => {
  const { provider, clock, a, b, c, d, e } = await account();
  const refusedFiles: [string, string, string][] = [
    ['signed by a basic member in the founder’s name', path(c, a), await forged(provider, c, a, { as: b })],
    ['signed by a basic member for a sub-admin', path(c, b), await forged(provider, c, b)],
    ['signed by an admin for another admin’s rank', path(a, d), await forged(provider, a, d)],
    ['signed by a paired device that is no member', path(b, e), await forged(provider, b, e)],
    ['for a device that is no member', path(e, a), await forged(provider, e, a)],
    ['of another membership', path(b, a), await forged(provider, b, a, { group: 'f'.repeat(32) })],
    ['numbered more than a year ahead', path(b, a), await forged(provider, b, a, { version: clock.t + 367 * DAY })],
    ['naming a signing key the device does not sign with', path(b, a), await forged(provider, b, a, { sig: json(provider, `devices/${c.id}.json`).sig })],
    ['with a key this version does not know', path(b, a), await forged(provider, b, a, { extra: { note: 'x' } })],
    ['of a later format', path(b, a), await forged(provider, b, a, { format: 2 })],
    ['with a provider that is not a name', path(b, a), await forged(provider, b, a, { person: { provider: 'Google', subject: 's', label: '' } })],
    ['with no subject', path(b, a), await forged(provider, b, a, { person: { provider: 'google', subject: '', label: '' } })],
    ['with a control character in its label', path(b, a), await forged(provider, b, a, { person: { provider: 'google', subject: 's', label: 'a‮\u0007b' } })],
    ['under another device’s path', path(c, a), await forged(provider, b, a)],
    ['under another signer’s path', path(b, d), await forged(provider, b, a)],
  ];
  for (const [what, name, text] of refusedFiles) {
    await put(provider, name, text);
    for (const reader of [a, b, c]) assert.deepEqual((await reader.sync.people()).links, [], what);
    assert.deepEqual((await a.sync.people()).claims, [], what);
    await provider.remove('t', name);
  }
  // An admin's word on itself is a claim, never a link.
  await put(provider, path(d, d), await forged(provider, d, d));
  assert.deepEqual((await a.sync.people()).links, []);
  assert.deepEqual((await a.sync.people()).claims.map((x) => x.deviceId), [d.id]);
  // The control: the same forger, signing as the founder may, is read.
  await put(provider, path(b, a), await forged(provider, b, a));
  assert.deepEqual(await linked(c), { [b.id]: 'g-123' });
});

test('a changed label under the old signature is refused', async () => {
  const { provider, a, b, c } = await account();
  await a.sync.linkPerson(b.id, ADA);
  const file = json(provider, path(b, a));
  await put(provider, path(b, a), JSON.stringify({ ...file, label: 'mallory@example.com' }));
  assert.deepEqual((await c.sync.people()).links, []);
  await put(provider, path(b, a), JSON.stringify({ ...file, subject: 'g-999' }));
  assert.deepEqual((await c.sync.people()).links, []);
});

test('of two statements with one number every device takes the lower signer id', async () => {
  const { provider, a, b, c, d } = await account();
  const [low, high] = [a, d].sort((x, y) => (x.id < y.id ? -1 : 1)) as [Device, Device];
  await put(provider, path(b, high), await forged(provider, b, high, { person: BOB }));
  assert.deepEqual(await linked(c), { [b.id]: 'acct-9' }, 'c reads the higher signer id first');
  await put(provider, path(b, low), await forged(provider, b, low, { person: ADA }));
  for (const reader of [a, b, c, d]) assert.deepEqual(await linked(reader), { [b.id]: 'g-123' });
});

test('a link falls when its signer is removed or is no longer above the device', async () => {
  const { a, b, c, d } = await account();
  await d.sync.linkPerson(b.id, ADA);
  await d.sync.linkPerson(c.id, BOB);
  assert.deepEqual(Object.keys(await linked(a)).sort(), [b.id, c.id].sort());
  await a.sync.admitMember(d.id, 'sub-admin');
  // Lowered to sub-admin, the signer is still above the basic member and no longer above its equal.
  assert.deepEqual(await linked(a), { [b.id]: 'g-123' });
  await a.sync.removeMember(d.id);
  assert.deepEqual(await linked(a), {});
  assert.deepEqual(await linked(c), {});
});

test('a device keeps the link it read when the file is deleted or an earlier one is put back', async () => {
  const { provider, clock, a, b, c, d } = await account();
  await a.sync.linkPerson(b.id, ADA);
  const first = Buffer.from(provider.files.get(path(b, a))!.bytes).toString();
  clock.t += 1000;
  await a.sync.linkPerson(b.id, BOB);
  assert.deepEqual(await linked(c), { [b.id]: 'acct-9' });
  await put(provider, path(b, a), first);
  assert.deepEqual(await linked(c), { [b.id]: 'acct-9' }, 'c read the later one');
  assert.deepEqual(await linked(d), { [b.id]: 'g-123' }, 'd reads for the first time and has only the folder');
  await provider.remove('t', path(b, a));
  assert.deepEqual(await linked(c), { [b.id]: 'acct-9' });
  // What it kept still falls with its signer.
  clock.t += 1000;
  await a.sync.linkPerson(b.id, null);
  assert.deepEqual(await linked(c), {});
});

test('a person out of range is a mistake in the call, and nothing is written', async () => {
  const { provider, a, b } = await account();
  const bad: unknown[] = [{ provider: 'Google', subject: 's', label: '' }, { provider: '', subject: '', label: '' }, { provider: 'google', subject: '', label: '' }, { provider: 'google', subject: 'x'.repeat(256), label: '' }, { provider: 'google', subject: 's', label: 'x'.repeat(129) }, { provider: 'google', subject: 's\n', label: '' }, { provider: 'google', subject: 5, label: '' }];
  for (const person of bad) {
    await assert.rejects(a.sync.linkPerson(b.id, person as SyncPerson), TypeError, JSON.stringify(person));
    await assert.rejects(b.sync.claimPerson(person as SyncPerson), TypeError, JSON.stringify(person));
  }
  assert.deepEqual(names(provider, /person-/), []);
  await a.sync.linkPerson(b.id, { provider: 'my-app', subject: 'user 7', label: undefined as unknown as string });
  assert.equal((await a.sync.people()).links[0]?.person.label, '');
});
