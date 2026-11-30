/**
 * Bytes anyone can send a home computer, on the home network or through the relay: `handle` resolves an answer or
 * null and never throws, and the unopened helpers a relay host uses return null for anything malformed.
 */
import { homeVersionNotice, newHomeKeyPair, requestIdOf, sealRequest } from '../../../src/homeChannel.js';
import { createHomeHost, readHomeInvite } from '../../../src/homeHost.js';
import { HOME_PATH, answerHome } from '../../../src/homeListener.js';
import { fromB64url } from '../../../src/bytes.js';
import { sealRequest as sealV2 } from '../../helpers/kwh2.js';
import { Input, Seed, expect } from '../input.js';
import { NOW, memoryFiles, memoryKv, pairedState } from '../home.js';

const paired = pairedState();
const METHODS = ['POST', 'OPTIONS', 'GET', 'PUT'];
const PATHS = [HOME_PATH, `${HOME_PATH}/`, '/', ''];

export async function fuzz(data: Uint8Array): Promise<void> {
  const { kv } = await paired;
  const input = new Input(data);
  const how = input.byte();
  const bytes = input.rest();
  const id = requestIdOf(bytes);
  expect(id === null || /^[0-9a-f]{32}$/.test(id), 'a request id that is not 16 bytes of hex');
  const notice = homeVersionNotice(bytes);
  expect(notice === null || notice.length < 4096, 'a version notice longer than a device reads');
  const host = createHomeHost({ files: memoryFiles(), kv: memoryKv(kv), now: () => NOW });
  const answered = await answerHome(host, METHODS[how % 4]!, PATHS[(how >> 2) % 4]!, bytes);
  expect(answered.status !== 500, 'handle threw');
  expect(answered.status !== 200 || answered.body !== undefined, 'a 200 with no answer');
}

export async function seeds(): Promise<Uint8Array[]> {
  const { device, homeKey } = await paired;
  const stranger = await newHomeKeyPair();
  const otherHome = readHomeInvite(await createHomeHost({ files: memoryFiles(), kv: memoryKv(), now: () => NOW }).invite({ urls: [] })).home;
  const hello = (await sealRequest(device, homeKey, new Uint8Array(), NOW)).bytes;
  const v9 = hello.slice();
  v9[3] = 0x39;
  return [
    new Seed().byte(0).rest(hello),
    new Seed().byte(0).rest((await sealRequest(stranger, homeKey, new Uint8Array(), NOW)).bytes),
    new Seed().byte(0).rest((await sealRequest(device, fromB64url(otherHome), new Uint8Array(), NOW)).bytes),
    new Seed().byte(0).rest((await sealV2(device, homeKey, new TextEncoder().encode('{"op":"list"}'), NOW)).bytes),
    new Seed().byte(0).rest(v9),
    new Seed().byte(1).rest(hello),
    new Seed().byte(0).rest('kwh0'),
  ];
}
