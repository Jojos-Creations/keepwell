/**
 * Frames a direct connection receives from the other side: whole messages come out at most 64 MiB each, the bytes
 * held for unfinished messages are counted exactly, and a frame never throws. A message sent comes out whole.
 */
import { DirectChannel } from '../../../src/homeDirect.js';
import { Input, Seed, expect } from '../input.js';

type Fake = { binaryType: string; onmessage: ((e: { data: unknown }) => void) | null; onclose: (() => void) | null; send(b: Uint8Array): void; close(): void };

function channel(): { direct: DirectChannel; fake: Fake; sent: Uint8Array[] } {
  const sent: Uint8Array[] = [];
  const fake: Fake = { binaryType: '', onmessage: null, onclose: null, send: (b) => void sent.push(b.slice()), close: () => undefined };
  const pc = { onconnectionstatechange: null, connectionState: 'connected', close: () => undefined };
  const direct = new DirectChannel(pc as unknown as RTCPeerConnection, fake as unknown as RTCDataChannel);
  return { direct, fake, sent };
}

export async function fuzz(data: Uint8Array): Promise<void> {
  const input = new Input(data);
  const { direct, fake } = channel();
  const got: Uint8Array[] = [];
  direct.onMessage((b) => void got.push(b));
  while (input.left > 0 && !direct.closed) {
    const frame = input.part();
    // A frame may stand for many like it, so the limits on what is held are reached without megabytes of input.
    const repeat = 1 + (input.byte() % 4) * 200;
    for (let i = 0; i < repeat && !direct.closed; i++) fake.onmessage?.({ data: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) });
    const held = direct as unknown as { partial: Map<number, { size: number }>; partialBytes: number };
    if (!direct.closed) {
      const total = [...held.partial.values()].reduce((n, e) => n + e.size, 0);
      expect(held.partialBytes === total, `partial bytes counted as ${held.partialBytes}, held ${total}`);
      expect(held.partial.size <= 32, 'more than 32 unfinished messages held');
    }
  }
  for (const m of got) expect(m.length <= 64 * 1024 * 1024, 'a message over 64 MiB came out');
  // What one side sends, the other puts back together.
  const message = data.subarray(0, 40_000);
  const a = channel();
  const b = channel();
  const out: Uint8Array[] = [];
  b.direct.onMessage((m) => void out.push(m));
  a.direct.send(message);
  for (const f of a.sent) b.fake.onmessage?.({ data: f.buffer });
  expect(out.length === 1 && out[0]!.length === message.length && out[0]!.every((x, i) => x === message[i]), 'a sent message did not come out whole');
}

const frame = (id: number, last: boolean, body: Uint8Array) => Uint8Array.from([id >>> 24, (id >> 16) & 0xff, (id >> 8) & 0xff, id & 0xff, last ? 1 : 0, ...body]);

export async function seeds(): Promise<Uint8Array[]> {
  const body = new Uint8Array(100).fill(1);
  return [
    new Seed().part(frame(0, true, body)).byte(0).done(),
    new Seed().part(frame(1, false, body)).byte(0).part(frame(1, true, body)).byte(0).done(),
    new Seed().part(frame(2, false, body)).byte(3).part(frame(3, false, body)).byte(0).part(frame(2, true, new Uint8Array())).byte(0).done(),
    new Seed().part(Uint8Array.of(0, 0, 0)).byte(0).done(),
  ];
}
