/** Shared collections: the owner's signed record, grants to other accounts, signed entries and the store's write check. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { b64url, fields, fromHex, hex, hkdf, randomBytes, sha256, utf8 } from '../src/bytes.js';
import { importSigningKey, signAsDevice, verifyDeviceSignature } from '../src/deviceSign.js';
import { openFrom, sealTo } from '../src/hpke.js';
import { shareKeyOf } from '../src/shares.js';
import { type CollectionRecord, type CollectionWrite, checkRecord, checkWrite, followsRecord, isObjectName, parseRecord } from '../src/collectionCheck.js';
import { type NumberedKey, type SigningPair, acceptEntry, collectionKeyId, matchGrant, newCollectionId, newCollectionSigner, newReadingKey, openEarlier, openEntry, openGrant, readRecord, sealEarlier, sealEntry, sealGrant, signRecord, signWrite } from '../src/collections.js';

type Writing = SigningPair & { generation: number };

async function setup() {
  const id = newCollectionId();
  const owner = await newCollectionSigner();
  const ownerShare = await shareKeyOf(randomBytes(32));
  const viewer = await shareKeyOf(randomBytes(32));
  const editor = await shareKeyOf(randomBytes(32));
  const writing: Writing = { ...(await newCollectionSigner()), generation: 1 };
  const reading: NumberedKey = { generation: 1, key: newReadingKey() };
  const people = [
    { account: 'editor', role: 'edit' as const, to: editor.publicKey },
    { account: 'viewer', role: 'view' as const, to: viewer.publicKey },
  ];
  const unsigned = { id, generation: 1, owner: { account: 'owner', key: owner.key }, reading: { generation: 1, keyId: await collectionKeyId(reading.key) }, earlier: await sealEarlier(id, reading, []), writing: { generation: 1, key: writing.key }, people, kept: [] };
  const text = await signRecord(unsigned, owner);
  const record = (await readRecord(text, id, owner.key))!;
  return { id, owner, ownerShare, viewer, editor, writing, reading, people, unsigned, text, record };
}

test('the vectors check by an independent reading of the format', async () => {
  const v = JSON.parse(readFileSync(new URL('./vectors/collections.json', import.meta.url), 'utf8'));
  const r = JSON.parse(v.record.text);
  const signed = (key: string, signature: string, data: Uint8Array) => verifyDeviceSignature(key, Buffer.from(signature, 'base64url'), data);
  const recordBytes = (x: typeof r) => fields('collection record', 1, x.id, x.generation, x.owner.account, x.owner.key, x.reading.generation, x.reading.keyId, x.earlier.nonce, x.earlier.sealed, x.writing.generation, x.writing.key, x.people.length, ...x.people.flatMap((p: { account: string; role: string; to: string }) => [p.account, p.role, p.to]), x.kept.length, ...x.kept);
  assert.equal(r.format, 1);
  assert.equal(v.record.path, `record/${r.generation}`);
  assert.equal(hex((await hkdf(fromHex(v.reading.key), 'keepwell collection v1 id')).slice(0, 16)), v.reading.keyId);
  assert.equal(r.reading.keyId, v.reading.keyId);
  assert.equal(await signed(v.owner.key, r.signature, recordBytes(r)), true);
  for (const change of [{ generation: r.generation + 1 }, { people: [] }, { kept: [] }, { writing: { ...r.writing, generation: 1 } }, { owner: { ...r.owner, account: 'someone' } }]) assert.equal(await signed(v.owner.key, r.signature, recordBytes({ ...r, ...change })), false, JSON.stringify(change));
  // The earlier reading keys open under the current one, bound to its number and id.
  const aes = await crypto.subtle.importKey('raw', await hkdf(fromHex(v.reading.key), 'keepwell collection v1 earlier'), 'AES-GCM', false, ['decrypt']);
  const earlier = (generation: number) => crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(r.earlier.nonce, 'base64url'), additionalData: fields('collection earlier', 1, r.id, generation, r.reading.keyId) }, aes, Buffer.from(r.earlier.sealed, 'base64url'));
  const plain = Buffer.from(await earlier(r.reading.generation));
  assert.equal(Number(plain.readBigUInt64BE(0)), v.earlier[0].generation);
  assert.equal(plain.subarray(8).toString('hex'), v.earlier[0].key);
  await assert.rejects(earlier(r.reading.generation + 1));
  // The entry is named by the hash of its bytes, signed by the write key and sealed under the reading key.
  const e = JSON.parse(v.entry.text);
  assert.equal(v.entry.path, `e/${hex(await sha256(utf8(v.entry.text)))}`);
  assert.equal(await signed(v.writing.key, e.signature, fields('collection entry', 1, e.id, e.w, e.r, e.nonce, e.sealed)), true);
  const entryKey = await crypto.subtle.importKey('raw', await hkdf(fromHex(v.reading.key), 'keepwell collection v1 entry'), 'AES-GCM', false, ['decrypt']);
  const body = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(e.nonce, 'base64url'), additionalData: fields('collection entry', 1, e.id, e.w, e.r) }, entryKey, Buffer.from(e.sealed, 'base64url'));
  assert.equal(Buffer.from(body).toString(), v.entry.body);
  // The write signature covers every field of the write.
  const w = v.write;
  const writeBytes = (x: typeof w) => fields('collection write', 1, x.id, x.generation, x.op, x.name, x.hash, x.rev);
  assert.equal(await signed(v.writing.key, w.signature, writeBytes(w)), true);
  for (const change of [{ id: 'ff'.repeat(16) }, { generation: 3 }, { op: 'delete' }, { name: 'e/00' }, { hash: '00'.repeat(32) }, { rev: '1' }]) assert.equal(await signed(v.writing.key, w.signature, writeBytes({ ...w, ...change })), false, JSON.stringify(change));
  // The grant opens with the guest's sharing key, and only as a grant of this collection, number, role and key.
  const g = JSON.parse(v.grant.text);
  assert.equal(v.grant.path, `grants/${g.generation}/guest-account`);
  const guest = await shareKeyOf(fromHex(v.accountKey));
  assert.equal(guest.publicKey, v.to);
  const open = async (id: string, generation: number, role: string, to: string) => (await openFrom({ own: guest.privateKey, enc: Buffer.from(g.enc, 'base64url'), info: utf8('keepwell collection v1') }))?.open(Buffer.from(g.sealed, 'base64url'), fields('collection grant', 1, id, generation, role, to));
  const inside = JSON.parse(Buffer.from((await open(g.id, g.generation, g.role, g.to))!).toString());
  assert.equal(inside.owner, v.owner.key);
  assert.equal(Buffer.from(inside.reading.key, 'base64url').toString('hex'), v.reading.key);
  assert.equal(inside.writing.key, v.writing.key);
  assert.equal(inside.ownerD, undefined);
  const i = inside.invite;
  assert.equal(await signed(v.owner.key, i.signature, fields('collection invite', 1, g.id, g.generation, g.role, g.to, i.from, 1, i.name, i.kind, i.count)), true);
  for (const wrong of [open('ff'.repeat(16), g.generation, g.role, g.to), open(g.id, g.generation + 1, g.role, g.to), open(g.id, g.generation, 'view', g.to), open(g.id, g.generation, g.role, v.owner.key.slice(0, 43))]) assert.equal(await wrong, null);
  // And keepwell itself reads all of it.
  const record = (await readRecord(v.record.text, v.id, v.owner.key))!;
  const opened = (await openGrant({ text: v.grant.text, id: v.id, keys: [guest] }))!;
  assert.deepEqual(opened.invite, { from: 'Joe', name: 'Trip ideas', kind: 'space', count: 12 });
  assert.equal(await matchGrant(opened, v.record.text).then((x) => x?.generation), 3);
  const entry = (await acceptEntry(record, v.entry.path, utf8(v.entry.text)))!;
  assert.equal(Buffer.from((await openEntry(entry, [opened.reading]))!).toString(), v.entry.body);
  assert.deepEqual((await openEarlier(record, opened.reading.key))!.map((k) => ({ generation: k.generation, key: hex(k.key) })), v.earlier);
  assert.deepEqual(await checkWrite(record, { id: w.id, generation: w.generation, op: w.op, name: w.name, hash: w.hash, rev: w.rev }, w.signature, utf8(v.entry.text)), { ok: true });
});

test('an editor and a viewer each open their grant and find it matches the record', async () => {
  const s = await setup();
  const invite = { from: null, name: 'Reading list', kind: 'playlist' as const, count: 0 };
  const forEditor = await sealGrant({ id: s.id, generation: 1, role: 'edit', to: s.editor.publicKey, owner: s.owner, reading: s.reading, writing: s.writing, invite });
  const forViewer = await sealGrant({ id: s.id, generation: 1, role: 'view', to: s.viewer.publicKey, owner: s.owner, reading: s.reading, invite });
  const forOwner = await sealGrant({ id: s.id, generation: 1, role: 'owner', to: s.ownerShare.publicKey, owner: s.owner, reading: s.reading, writing: s.writing });
  const editor = (await openGrant({ text: forEditor, id: s.id, keys: [s.editor] }))!;
  const viewer = (await openGrant({ text: forViewer, id: s.id, keys: [s.viewer] }))!;
  const owner = (await openGrant({ text: forOwner, id: s.id, keys: [s.ownerShare] }))!;
  assert.equal(editor.writing?.key, s.writing.key);
  assert.equal(viewer.writing, undefined);
  assert.deepEqual(viewer.invite, invite);
  assert.equal(owner.ownerD && b64url(owner.ownerD), b64url(s.owner.d));
  for (const g of [editor, viewer, owner]) assert.equal((await matchGrant(g, s.text))?.generation, 1);
  // A grant opens only for the account it was sealed to, and only for this collection.
  assert.equal(await openGrant({ text: forEditor, id: s.id, keys: [s.viewer] }), null);
  assert.equal(await openGrant({ text: forEditor, id: newCollectionId(), keys: [s.editor] }), null);
  // The role outside the seal is bound to it: a store that raises a viewer to editor gets nothing that opens.
  assert.equal(await openGrant({ text: JSON.stringify({ ...JSON.parse(forViewer), role: 'edit' }), id: s.id, keys: [s.viewer] }), null);
  // A record that lists the account with another role does not match its grant.
  const lowered = await signRecord({ ...s.unsigned, generation: 2, people: s.people.map((p) => ({ ...p, role: 'view' as const })) }, s.owner);
  assert.equal(await matchGrant(editor, lowered), null);
  // Nor does one signed by some other key, whoever wrote it.
  const stranger = await newCollectionSigner();
  assert.equal(await matchGrant(editor, await signRecord({ ...s.unsigned, owner: { account: 'owner', key: stranger.key } }, stranger)), null);
  await assert.rejects(sealGrant({ id: s.id, generation: 1, role: 'view', to: s.viewer.publicKey, owner: s.owner, reading: s.reading, writing: s.writing }), TypeError);
  await assert.rejects(sealGrant({ id: s.id, generation: 1, role: 'edit', to: s.editor.publicKey, owner: s.owner, reading: s.reading }), TypeError);
});

test('a removed editor cannot sign the next record with the old write key', async () => {
  const s = await setup();
  // The negative control: the same forgery signed with the owner key is taken, so the refusal below is the key's.
  const next = { ...s.unsigned, generation: 2, people: [...s.people, { account: 'friend', role: 'edit' as const, to: s.viewer.publicKey }] };
  assert.equal((await readRecord(await signRecord(next, s.owner), s.id, s.owner.key))?.generation, 2);
  const asWriter = await signRecord({ ...next, owner: { account: 'owner', key: s.writing.key } }, s.writing);
  assert.equal(await readRecord(asWriter, s.id, s.owner.key), null);
  // Nor by putting the owner's key in the record and the writer's signature on it.
  const swapped = { ...JSON.parse(asWriter), owner: { account: 'owner', key: s.owner.key } };
  assert.equal(await readRecord(JSON.stringify(swapped), s.id, s.owner.key), null);
});

test('after a key change only the entries the record keeps count under the old write key', async () => {
  const s = await setup();
  const oldA = await sealEntry({ id: s.id, writing: s.writing, reading: s.reading, body: utf8('a') });
  const oldB = await sealEntry({ id: s.id, writing: s.writing, reading: s.reading, body: utf8('b') });
  assert.ok(await acceptEntry(s.record, oldA.name, oldA.bytes));
  assert.ok(await acceptEntry(s.record, oldB.name, oldB.bytes));
  const writing: Writing = { ...(await newCollectionSigner()), generation: 2 };
  const reading: NumberedKey = { generation: 2, key: newReadingKey() };
  const text = await signRecord({ ...s.unsigned, generation: 2, reading: { generation: 2, keyId: await collectionKeyId(reading.key) }, earlier: await sealEarlier(s.id, reading, [s.reading]), writing: { generation: 2, key: writing.key }, people: s.people.filter((p) => p.account !== 'editor'), kept: [oldA.name.slice(2)] }, s.owner);
  const record = (await readRecord(text, s.id, s.owner.key))!;
  assert.equal(followsRecord(s.record, record), null);
  // The one it keeps is still taken, and the one it does not is refused: the removed editor holds the old key.
  assert.ok(await acceptEntry(record, oldA.name, oldA.bytes));
  assert.equal(await acceptEntry(record, oldB.name, oldB.bytes), null);
  const late = await sealEntry({ id: s.id, writing: s.writing, reading: s.reading, body: utf8('written after removal') });
  assert.equal(await acceptEntry(record, late.name, late.bytes), null);
  // Under the new write key, and readable with the earlier key the record carries.
  const fresh = await sealEntry({ id: s.id, writing, reading, body: utf8('c') });
  const entry = (await acceptEntry(record, fresh.name, fresh.bytes))!;
  assert.equal(Buffer.from((await openEntry(entry, [reading]))!).toString(), 'c');
  const keys = [reading, ...(await openEarlier(record, reading.key))!];
  assert.equal(Buffer.from((await openEntry((await acceptEntry(record, oldA.name, oldA.bytes))!, keys))!).toString(), 'a');
  // An entry is bound to the name it is stored under, and to its collection: an entry the record does not keep is
  // not taken under the name of one it does.
  assert.equal(await acceptEntry(record, oldA.name, oldB.bytes), null);
  assert.equal(await acceptEntry(record, fresh.name, oldA.bytes), null);
  const elsewhere = await sealEntry({ id: newCollectionId(), writing, reading, body: utf8('c') });
  assert.equal(await acceptEntry(record, elsewhere.name, elsewhere.bytes), null);
  // A new write key with no new number would let the old entries through unlisted, so a reader refuses it.
  assert.equal(followsRecord(record, { ...record, generation: 3, writing: { generation: 2, key: s.writing.key } }), 'write key moved back');
  assert.equal(followsRecord(record, { ...record, generation: 3, reading: { generation: 1, keyId: s.record.reading.keyId } }), 'reading key moved back');
  assert.equal(followsRecord(record, s.record), 'not later');
  assert.equal(followsRecord(record, { ...record, generation: 3, owner: { account: 'owner', key: s.writing.key } }), 'another collection or owner');
  assert.equal(followsRecord(record, { ...record }), 'not later');
});

test('the store takes a write only when the current write key signed exactly it', async () => {
  const s = await setup();
  const entry = await sealEntry({ id: s.id, writing: s.writing, reading: s.reading, body: utf8('x') });
  const put: CollectionWrite = { id: s.id, generation: 1, op: 'put', name: entry.name, hash: entry.name.slice(2), rev: '' };
  const ok = (w: CollectionWrite, by: SigningPair = s.writing, body?: Uint8Array<ArrayBuffer>, record: CollectionRecord = s.record) => signWrite(w, by).then((sig) => checkWrite(record, w, sig, body));
  assert.deepEqual(await ok(put, s.writing, entry.bytes), { ok: true });
  const file: CollectionWrite = { id: s.id, generation: 1, op: 'put', name: 'files/0123456789abcdef0123456789abcdef/index', hash: hex(await sha256(utf8('index'))), rev: '' };
  assert.deepEqual(await ok(file, s.writing, utf8('index')), { ok: true });
  assert.deepEqual(await ok({ ...file, rev: '7' }), { ok: true });
  assert.deepEqual(await ok({ ...file, op: 'delete', hash: '', rev: '7' }), { ok: true });
  // A signature for one write is not one for another: a captured write cannot be replayed elsewhere.
  const sig = await signWrite(file, s.writing);
  for (const change of [{ name: 'files/0123456789abcdef0123456789abcdef/head' }, { rev: '8' }, { hash: hex(await sha256(utf8('other'))) }]) assert.equal((await checkWrite(s.record, { ...file, ...change }, sig)).ok, false, JSON.stringify(change));
  assert.equal((await checkWrite(s.record, file, sig, utf8('not the index'))).ok, false);
  // Other keys, or the write key of another number, are refused.
  assert.equal((await ok(file, s.owner)).ok, false);
  assert.equal((await ok({ ...file, generation: 2 })).ok, false);
  assert.equal((await ok({ ...file, id: newCollectionId() })).ok, false);
  // An entry is only created, under its own hash, never replaced or deleted through this check.
  assert.equal((await ok({ ...put, rev: '1' })).ok, false);
  assert.equal((await ok({ ...put, op: 'delete', hash: '' })).ok, false);
  assert.equal((await ok({ ...put, hash: hex(await sha256(utf8('y'))) })).ok, false);
  // The record and grants are the owner's, never written with the write key.
  for (const name of ['record/2', 'grants/2/viewer', '../x', 'a//b', '.hidden', `${'a'.repeat(513)}`]) {
    assert.equal(isObjectName(name), false, name);
    assert.equal((await ok({ ...file, name })).ok, false, name);
  }
  // The negative control for the refusal above: the same check passes the same name shape when it is an object.
  assert.equal(isObjectName('files/x/y.bin'), true);
});

test('a later format of the record stops the collection; a later entry or grant is left out', async () => {
  const s = await setup();
  const later = JSON.stringify({ ...JSON.parse(s.text), format: 2 });
  await assert.rejects(readRecord(later, s.id, s.owner.key), (e: Error & { code?: string }) => e.code === 'update-needed');
  assert.deepEqual(await checkRecord(later, s.id, s.owner.key), { newer: 2 });
  const entry = await sealEntry({ id: s.id, writing: s.writing, reading: s.reading, body: utf8('x') });
  const newer = utf8(JSON.stringify({ ...JSON.parse(Buffer.from(entry.bytes).toString()), format: 2 }));
  assert.equal(await acceptEntry(s.record, `e/${hex(await sha256(newer))}`, newer), null);
  const grant = await sealGrant({ id: s.id, generation: 1, role: 'view', to: s.viewer.publicKey, owner: s.owner, reading: s.reading });
  assert.ok(await openGrant({ text: grant, id: s.id, keys: [s.viewer] }));
  assert.equal(await openGrant({ text: JSON.stringify({ ...JSON.parse(grant), format: 2 }), id: s.id, keys: [s.viewer] }), null);
});

test('a record that is out of order, lists the owner, or names too many people is not one', async () => {
  const s = await setup();
  const base = JSON.parse(s.text);
  assert.ok(parseRecord(s.text));
  for (const change of [
    { people: [...base.people].reverse() },
    { people: [...base.people, { account: 'owner', role: 'view', to: s.viewer.publicKey }] },
    { people: Array.from({ length: 51 }, (_, i) => ({ account: `p${String(i).padStart(2, '0')}`, role: 'view', to: s.viewer.publicKey })) },
    { kept: ['bb'.repeat(32), 'aa'.repeat(32)] },
    { kept: ['aa'.repeat(32), 'aa'.repeat(32)] },
    { reading: { ...base.reading, generation: 2 } },
    { writing: { ...base.writing, generation: 2 } },
    { people: [{ ...base.people[0], role: 'admin' }] },
  ]) assert.equal(parseRecord(JSON.stringify({ ...base, ...change })), null, JSON.stringify(change).slice(0, 80));
});

test('earlier reading keys are refused when numbered at or above the current one', async () => {
  const s = await setup();
  await assert.rejects(sealEarlier(s.id, s.reading, [{ generation: 1, key: newReadingKey() }]), TypeError);
  assert.deepEqual(await openEarlier(s.record, s.reading.key), []);
  assert.equal(await openEarlier(s.record, newReadingKey()), null);
});

test('an entry has one encoding, so the store cannot copy it under a second name', async () => {
  const s = await setup();
  const entry = await sealEntry({ id: s.id, writing: s.writing, reading: s.reading, body: utf8('x') });
  const parsed = JSON.parse(Buffer.from(entry.bytes).toString());
  const stored = async (text: string) => {
    const bytes = utf8(text);
    return acceptEntry(s.record, `e/${hex(await sha256(bytes))}`, bytes);
  };
  // The negative control: the same path takes the entry as it was written.
  assert.ok(await stored(Buffer.from(entry.bytes).toString()));
  assert.equal(await stored(JSON.stringify(parsed, null, 1)), null);
  assert.equal(await stored(JSON.stringify({ signature: parsed.signature, ...parsed })), null);
  // A decoder drops a leading byte order mark, so the check is on the bytes, not on the text they decode to.
  const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...entry.bytes]);
  assert.equal(await acceptEntry(s.record, `e/${hex(await sha256(bom))}`, bom), null);
  // (r, n - s) verifies too, so a reader refuses the higher s, and a signer always writes the lower.
  const order = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
  const sig = Buffer.from(parsed.signature, 'base64url');
  const sValue = BigInt(`0x${sig.subarray(32).toString('hex')}`);
  assert.ok(sValue <= order >> 1n);
  const high = Buffer.concat([sig.subarray(0, 32), Buffer.from((order - sValue).toString(16).padStart(64, '0'), 'hex')]);
  const unsigned = fields('collection entry', 1, parsed.id, parsed.w, parsed.r, parsed.nonce, parsed.sealed);
  assert.equal(await verifyDeviceSignature(s.writing.key, high, unsigned), true);
  assert.equal(await stored(JSON.stringify({ ...parsed, signature: b64url(high) })), null);
  // A body under a reading key the record has not reached is not taken, though the write key signed it.
  const ahead = await sealEntry({ id: s.id, writing: s.writing, reading: { generation: 2, key: newReadingKey() }, body: utf8('x') });
  assert.equal(await acceptEntry(s.record, ahead.name, ahead.bytes), null);
});

// A grant sealed with whatever is inside, for what sealGrant would never write.
async function rawGrant(o: { id: string; generation: number; role: string; to: string; plain: Record<string, unknown> }): Promise<string> {
  const sender = await sealTo({ to: Buffer.from(o.to, 'base64url'), info: utf8('keepwell collection v1') });
  const sealed = await sender.seal(utf8(JSON.stringify(o.plain)), fields('collection grant', 1, o.id, o.generation, o.role, o.to));
  return JSON.stringify({ format: 1, id: o.id, generation: o.generation, role: o.role, to: o.to, enc: b64url(sender.enc), sealed: b64url(sealed) });
}

test('a grant with an invite its owner key did not sign, or a scalar for another key, opens as nothing', async () => {
  const s = await setup();
  const invite = { from: 'Joe', name: 'Trip', kind: 'space', count: 2 };
  const signInvite = async (by: SigningPair, i: typeof invite, role: string) => b64url(await signAsDevice(await importSigningKey(by.d, by.key), fields('collection invite', 1, s.id, 1, role, s.viewer.publicKey, i.from, 1, i.name, i.kind, i.count)));
  const plain = { owner: s.owner.key, reading: { generation: 1, key: b64url(s.reading.key) } };
  const viewerGrant = (p: Record<string, unknown>) => rawGrant({ id: s.id, generation: 1, role: 'view', to: s.viewer.publicKey, plain: p });
  // The negative control: the owner's signature opens.
  assert.deepEqual((await openGrant({ text: await viewerGrant({ ...plain, invite: { ...invite, signature: await signInvite(s.owner, invite, 'view') } }), id: s.id, keys: [s.viewer] }))?.invite, invite);
  const stranger = await newCollectionSigner();
  assert.equal(await openGrant({ text: await viewerGrant({ ...plain, invite: { ...invite, signature: await signInvite(stranger, invite, 'view') } }), id: s.id, keys: [s.viewer] }), null);
  assert.equal(await openGrant({ text: await viewerGrant({ ...plain, invite: { ...invite, count: 3, signature: await signInvite(s.owner, invite, 'view') } }), id: s.id, keys: [s.viewer] }), null);
  // An editor's write scalar must sign for the write key it comes with; the owner's for the owner key.
  const editorGrant = (p: Record<string, unknown>, role = 'edit') => rawGrant({ id: s.id, generation: 1, role, to: s.editor.publicKey, plain: p });
  const writing = (d: Uint8Array) => ({ generation: 1, d: b64url(d), key: s.writing.key });
  assert.ok(await openGrant({ text: await editorGrant({ ...plain, writing: writing(s.writing.d) }), id: s.id, keys: [s.editor] }));
  assert.equal(await openGrant({ text: await editorGrant({ ...plain, writing: writing(stranger.d) }), id: s.id, keys: [s.editor] }), null);
  assert.ok(await openGrant({ text: await editorGrant({ ...plain, writing: writing(s.writing.d), ownerD: b64url(s.owner.d) }, 'owner'), id: s.id, keys: [s.editor] }));
  assert.equal(await openGrant({ text: await editorGrant({ ...plain, writing: writing(s.writing.d), ownerD: b64url(stranger.d) }, 'owner'), id: s.id, keys: [s.editor] }), null);
});

test('a grant matches only a record at or after it that holds its keys as current', async () => {
  const s = await setup();
  const editor = (await openGrant({ text: await sealGrant({ id: s.id, generation: 1, role: 'edit', to: s.editor.publicKey, owner: s.owner, reading: s.reading, writing: s.writing }), id: s.id, keys: [s.editor] }))!;
  // The negative control: a later record that changes no key still matches.
  assert.ok(await matchGrant(editor, await signRecord({ ...s.unsigned, generation: 3 }, s.owner)));
  // A record that moved to a new reading key, or a new write key, leaves this grant stale.
  const reading: NumberedKey = { generation: 2, key: newReadingKey() };
  assert.equal(await matchGrant(editor, await signRecord({ ...s.unsigned, generation: 2, reading: { generation: 2, keyId: await collectionKeyId(reading.key) }, earlier: await sealEarlier(s.id, reading, [s.reading]) }, s.owner)), null);
  const writing = await newCollectionSigner();
  assert.equal(await matchGrant(editor, await signRecord({ ...s.unsigned, generation: 2, writing: { generation: 2, key: writing.key } }, s.owner)), null);
  assert.equal(await matchGrant(editor, await signRecord({ ...s.unsigned, generation: 2, writing: { generation: 1, key: writing.key } }, s.owner)), null);
  // A record earlier than the grant is no floor for it.
  const later = (await openGrant({ text: await sealGrant({ id: s.id, generation: 2, role: 'edit', to: s.editor.publicKey, owner: s.owner, reading: s.reading, writing: s.writing }), id: s.id, keys: [s.editor] }))!;
  assert.equal(await matchGrant(later, s.text), null);
  assert.ok(await matchGrant(later, await signRecord({ ...s.unsigned, generation: 2 }, s.owner)));
});
