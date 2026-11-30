/**
 * An answer as a device receives it, from the home network or through the relay: it opens only when the paired
 * computer sealed it, and any other bytes reject with a `SyncError`.
 */
import { homeVersionNotice, newHomeKeyPair, sealRequest } from '../../../src/homeChannel.js';
import { createHomeHost } from '../../../src/homeHost.js';
import { concat, utf8 } from '../../../src/bytes.js';
import { Input, Seed, refusesOnlyWithSyncError } from '../input.js';
import { NOW, memoryFiles, memoryKv, pairedState } from '../home.js';

const paired = pairedState();

export async function fuzz(data: Uint8Array): Promise<void> {
  const { device, homeKey } = await paired;
  const request = await sealRequest(device, homeKey, new Uint8Array(), NOW);
  const input = new Input(data);
  // The answer names the request it answers: the fuzzer's bytes go after this request's own header, or stand alone.
  const keep = input.byte() % 3;
  const rest = input.rest();
  const answer = keep === 0 ? rest : concat(keep === 1 ? utf8('kwh3') : utf8('kwh0'), [keep === 1 ? 1 : 2], request.bytes.subarray(5, 21), rest);
  await refusesOnlyWithSyncError(() => request.open(answer));
}

export async function seeds(): Promise<Uint8Array[]> {
  const { kv, device, homeKey } = await paired;
  const host = createHomeHost({ files: memoryFiles(), kv: memoryKv(kv), now: () => NOW });
  const hello = await sealRequest(device, homeKey, new Uint8Array(), NOW);
  const real = (await host.handle(hello.bytes))!;
  const old = await sealRequest(await newHomeKeyPair(), homeKey, new Uint8Array(), NOW);
  const v9 = old.bytes.slice();
  v9[3] = 0x39;
  const notice = homeVersionNotice(v9)!;
  return [
    new Seed().byte(0).rest(real),
    new Seed().byte(1).rest(real.subarray(21)),
    new Seed().byte(2).rest(notice.subarray(21)),
    new Seed().byte(2).rest('{"speaks":{"keepwell":"9.0.0","formats":{"home-channel":[4,4]}}}'),
    new Seed().byte(2).rest('{"speaks":{"keepwell":"0.1.0","formats":{"home-channel":[1,1]}}}'),
  ];
}
