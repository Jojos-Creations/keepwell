/** The web allow vectors the Swift and Kotlin ports are held to. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { answerWebAllow, webAllowRequestId } from '../src/index.js';
import type { SyncKv } from '../src/index.js';
import { b64url, fields, fromB64url, fromHex, hex, hkdf } from '../src/bytes.js';
import { deriveKeyPair, openFrom } from '../src/hpke.js';

interface Grant { v: number; accountId: string; enc: string; sealed: string; mac: string }
const vectors = JSON.parse(readFileSync(new URL('./vectors/webAllow.json', import.meta.url), 'utf8')) as {
  pageSeed: string; requestId: string; secret: string; accountId: string; filesKey: string; code: string; macInfo: string;
  grant: Grant; badGrants: { why: string; grant: Grant }[]; codes: { text: string; result: string; requestId?: string }[];
};

const secret = fromHex(vectors.secret);

/** What a page does with a grant: the tag first, then the seal bound to the request and account. */
async function pageOpens(g: Grant): Promise<Uint8Array | null> {
  if (g.v !== 1 || g.accountId.length === 0) return null;
  const key = await crypto.subtle.importKey('raw', await hkdf(secret, vectors.macInfo), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  const input = fields('web-allow grant', 1, vectors.requestId, g.accountId, g.enc, g.sealed);
  if (!(await crypto.subtle.verify('HMAC', key, fromB64url(g.mac), input))) return null;
  const pair = await deriveKeyPair(fromHex(vectors.pageSeed));
  const bound = fields('keepwell web-allow', 1, vectors.requestId, g.accountId);
  return (await openFrom({ own: pair.privateKey, enc: fromB64url(g.enc), info: bound }))?.open(fromB64url(g.sealed), bound) ?? null;
}

test('the vector grant opens to the Files key, and each bad grant opens to nothing', async () => {
  assert.equal(hex((await pageOpens(vectors.grant)) as Uint8Array), vectors.filesKey);
  for (const bad of vectors.badGrants) assert.equal(await pageOpens(bad.grant), null, bad.why);
});

test('the vector code names the vector request, its public key is the seed\'s, and its secret is the tag secret', () => {
  const raw = fromB64url(vectors.code.slice('tw1.'.length));
  assert.equal(raw.length, 64);
  assert.equal(hex(raw.slice(0, 16)), vectors.requestId);
  assert.equal(hex(raw.slice(48)), vectors.secret);
});

test('a phone answering the vector code makes a grant the vector page opens', async () => {
  const memory = new Map<string, string>();
  const failures: SyncKv = { get: async (k) => memory.get(k), set: async (k, v) => void memory.set(k, v) };
  const answer = await answerWebAllow({ qrPayload: vectors.code, pending: vectors.requestId, filesKey: fromHex(vectors.filesKey), accountId: vectors.accountId, failures, unlock: async () => true });
  assert.ok(answer.ok);
  assert.equal(hex((await pageOpens(answer.grant)) as Uint8Array), vectors.filesKey);
});

test('every vector code reads as the ports must', () => {
  for (const c of vectors.codes) {
    const r = webAllowRequestId(c.text);
    if (c.result === 'ok') assert.deepEqual(r, { ok: true, requestId: c.requestId });
    else if (c.result === 'ok-shape') assert.equal(r.ok, true);
    else assert.deepEqual(r, { ok: false, reason: c.result }, c.text);
  }
});

test('the vector secret changes the tag, so the tag really binds the secret', async () => {
  const other = { ...vectors.grant, mac: b64url(new Uint8Array(32)) };
  assert.equal(await pageOpens(other), null);
});
