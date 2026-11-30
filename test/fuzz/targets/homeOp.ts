/**
 * What a paired device may put inside a sealed request: any body gets a sealed answer that opens to a JSON object
 * with `ok` or an `error`, and the computer never throws or drops it.
 */
import { sealRequest } from '../../../src/homeChannel.js';
import { createHomeHost } from '../../../src/homeHost.js';
import { b64url, fromUtf8, utf8 } from '../../../src/bytes.js';
import { syncSpeaks } from '../../../src/formats.js';
import { Input, expect } from '../input.js';
import { NOW, hello, memoryFiles, memoryKv, pairedState } from '../home.js';

const paired = pairedState();

export async function fuzz(data: Uint8Array): Promise<void> {
  const { kv, device, homeKey } = await paired;
  const host = createHomeHost({ files: memoryFiles(), kv: memoryKv(kv), now: () => NOW });
  const session = await hello(host, device, homeKey);
  const body = new Input(data).rest();
  // An empty body is a hello, which needs no session and is covered above.
  if (body.length === 0) return;
  const request = await sealRequest(device, homeKey, body, NOW, { session });
  const sealed = await host.handle(request.bytes);
  expect(sealed !== null, 'a paired device was left without an answer');
  const answer: unknown = JSON.parse(fromUtf8(await request.open(sealed)));
  expect(answer !== null && typeof answer === 'object' && ((answer as { ok?: unknown }).ok === true || typeof (answer as { error?: { code?: unknown } }).error?.code === 'string'), `an answer that is neither ok nor an error: ${JSON.stringify(answer).slice(0, 200)}`);
}

export async function seeds(): Promise<Uint8Array[]> {
  const body = b64url(utf8('hello'));
  const ops: unknown[] = [
    { op: 'list' },
    { op: 'read', name: 'a' },
    { op: 'read', name: 'a', max: 4 },
    { op: 'write', name: 'a', body, ifRev: null, modifiedAt: NOW },
    { op: 'write', name: 'a', upload: 'u', size: 5 },
    { op: 'writePart', upload: 'u', at: 0, body },
    { op: 'writeNew', files: [{ name: 'b', body, modifiedAt: NOW }] },
    { op: 'readPart', name: 'a', rev: 'x', start: 0, end: 3 },
    { op: 'readRange', name: 'a', start: 0, end: 3 },
    { op: 'remove', name: 'a' },
    { op: 'ticket' },
    { op: 'addresses' },
    { op: 'direct', sdp: 'v=0' },
    { op: 'devices' },
    { op: 'partner', state: {}, nonce: 'n' },
    { op: 'lock', do: 'status' },
    { op: 'lock', do: 'files' },
    { op: 'lock', do: 'offer' },
    { op: 'lock', do: 'prove' },
    { op: 'lock', do: 'join' },
    { op: 'lock', do: 'off' },
    { op: 'lock', do: 'adopt' },
    { op: 'pair', secret: 'x' },
    { op: 'unpair' },
    { op: 'list', speaks: syncSpeaks(), to: 'elsewhere' },
    { op: 'later' },
    null,
    [],
    5,
    'list',
  ];
  return [...ops.map((op) => utf8(JSON.stringify(op))), utf8('{"op":')];
}
