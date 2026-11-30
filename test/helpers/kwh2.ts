/** The kwh2 device side as shipped before kwh3, kept so tests can send what a device that has not updated sends. */
import { concat, hex, randomBytes, utf8 } from '../../src/bytes.js';
import { sealTo } from '../../src/hpke.js';
import type { HomeKeyPair } from '../../src/homeChannel.js';

const MAGIC = utf8('kwh2');
const HEADER = MAGIC.length + 1 + 16;

export async function sealRequest(device: HomeKeyPair, homePublic: Uint8Array<ArrayBuffer>, body: Uint8Array, now: number): Promise<{ bytes: Uint8Array<ArrayBuffer>; requestId: string; open: (answer: Uint8Array) => Promise<Uint8Array> }> {
  const sender = await sealTo({ to: homePublic, info: utf8('keepwell home v2'), from: device.privateKey });
  const id = randomBytes(16);
  const time = new Uint8Array(8);
  new DataView(time.buffer).setBigUint64(0, BigInt(Math.trunc(now)));
  const header = concat(MAGIC, [0], id, time, sender.enc, device.publicKey);
  const sealed = await sender.seal(body, header);
  const key = await crypto.subtle.importKey('raw', await sender.secret(utf8('keepwell home response v2')), 'AES-GCM', false, ['decrypt']);
  const responseHeader = concat(MAGIC, [1], id);
  return {
    bytes: concat(header, sealed),
    requestId: hex(id),
    async open(answer) {
      if (hex(answer.subarray(0, HEADER)) !== hex(responseHeader)) throw new Error('not an answer to this request');
      return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: answer.slice(HEADER, HEADER + 12), additionalData: responseHeader }, key, answer.slice(HEADER + 12)));
    },
  };
}
