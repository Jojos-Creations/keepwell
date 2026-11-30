/** Writes test/vectors/webAllow.json. Run: node --import tsx test/helpers/genWebAllowVectors.ts */
import { writeFileSync } from 'node:fs';
import { b64url, concat, fields, fromHex, hex, hkdf } from '../../src/bytes.js';
import { deriveKeyPair, sealTo } from '../../src/hpke.js';

const seed = fromHex('0f'.repeat(32));
const requestId = '00112233445566778899aabbccddeeff';
const secret = fromHex('a0a1a2a3a4a5a6a7a8a9aaabacadaeaf');
const accountId = 'acct-7f3a';
const filesKey = fromHex('c0'.repeat(32));
const pair = await deriveKeyPair(seed);
const code = `tw1.${b64url(concat(fromHex(requestId), pair.publicKey, secret))}`;

const macOf = async (s: Uint8Array, rid: string, acct: string, enc: string, sealed: string) => {
  const key = await crypto.subtle.importKey('raw', await hkdf(s, 'keepwell web-allow v1 mac'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, fields('web-allow grant', 1, rid, acct, enc, sealed))));
};
const bound = fields('keepwell web-allow', 1, requestId, accountId);
const sender = await sealTo({ to: pair.publicKey, info: bound });
const enc = b64url(sender.enc);
const sealed = b64url(await sender.seal(filesKey, bound));
const mac = await macOf(secret, requestId, accountId, enc, sealed);

const body = b64url(fromHex('00'.repeat(64)));
const out = {
  description: 'Web allow (SPEC.md "Web allow"). pageSeed is the 32 byte seed the page derives its one-time key pair from (RFC 9180 DeriveKeyPair); code is the QR text it shows. A port must read the code, make a grant that opens with the seed, and treat each bad grant below as not opening.',
  pageSeed: hex(seed),
  requestId,
  secret: hex(secret),
  accountId,
  filesKey: hex(filesKey),
  code,
  macInfo: 'keepwell web-allow v1 mac',
  grant: { v: 1, accountId, enc, sealed, mac },
  badGrants: [
    { why: 'tag from another secret', grant: { v: 1, accountId, enc, sealed, mac: await macOf(fromHex('b0'.repeat(16)), requestId, accountId, enc, sealed) } },
    { why: 'account id changed, tag recomputed by someone who knows the secret, seal bound to the old account', grant: { v: 1, accountId: 'acct-other', enc, sealed, mac: await macOf(secret, requestId, 'acct-other', enc, sealed) } },
    { why: 'account id changed, old tag', grant: { v: 1, accountId: 'acct-other', enc, sealed, mac } },
    { why: 'empty account id', grant: { v: 1, accountId: '', enc, sealed, mac } },
  ],
  codes: [
    { text: code, result: 'ok', requestId },
    { text: code.replace('tw1.', 'tw2.'), result: 'update-needed' },
    { text: code.replace('tw1.', 'tw0.'), result: 'bad-scan' },
    { text: `tw1.${body}`, result: 'ok-shape' },
    { text: `tw1.${code.slice(4, -4)}`, result: 'bad-scan' },
    { text: code.toUpperCase(), result: 'bad-scan' },
    { text: `https://example.com/${code}`, result: 'bad-scan' },
    { text: '', result: 'bad-scan' },
  ],
};
writeFileSync(new URL('../vectors/webAllow.json', import.meta.url), `${JSON.stringify(out, null, 2)}\n`);
