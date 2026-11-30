/** A handoff record as another device left it in a stream: it decodes or reads as damaged, and never throws. */
import { decode, statedVersion } from '../../../src/handoff.js';
import { b64url } from '../../../src/bytes.js';
import { Input, expect } from '../input.js';

export async function fuzz(data: Uint8Array): Promise<void> {
  const bytes = new Input(data).rest();
  const body = decode(bytes);
  if (body === null) {
    statedVersion(bytes);
    return;
  }
  expect(Number.isFinite(body.at) && body.files.length <= 16, 'a decoded handoff with a bad time or too many files');
  for (const f of body.files) expect(typeof f.fileId === 'string' && f.fileKey instanceof Uint8Array, 'a decoded attachment without an id or key');
}

const record = (header: unknown, payload = 'state') => {
  const h = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + h.length + payload.length);
  new DataView(out.buffer).setUint32(0, h.length);
  out.set(h, 4);
  out.set(new TextEncoder().encode(payload), 4 + h.length);
  return out;
};

export async function seeds(): Promise<Uint8Array[]> {
  const k = b64url(new Uint8Array(32).fill(7));
  return [
    record({ v: 1, at: 1767225600000 }),
    record({ v: 2, at: 1767225600000, att: [{ f: '0'.repeat(32), v: 'v1', k, n: 'photo.jpg', s: 1024 }] }),
    record({ v: 2, at: 1, att: [{ f: 'x', v: 'y', k: '***' }] }),
    record({ v: 3, at: 1 }),
    record(null),
    Uint8Array.of(0xff, 0xff, 0xff, 0xff, 0x7b),
  ];
}
