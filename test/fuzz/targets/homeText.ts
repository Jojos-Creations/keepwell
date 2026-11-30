/**
 * Text a device or home computer reads from someone else: an invite as pasted, a relay ticket, a partner's shared
 * state and a version statement. Each reads or refuses with a `SyncError`, and nothing else throws.
 */
import { parseSpeaks, readSpeaks } from '../../../src/formats.js';
import { mergeShared, readHomeInvite, readShared } from '../../../src/homeHost.js';
import { signTicket, ticketExpiry, verifyTicket } from '../../../src/homeTicket.js';
import { b64url, utf8 } from '../../../src/bytes.js';
import { syncSpeaks } from '../../../src/formats.js';
import { Input, Seed, expect, refusesOnlyWithSyncError } from '../input.js';

const GATE = b64url(new Uint8Array(32).fill(9));
const NOW = 1_767_225_600_000;

export async function fuzz(data: Uint8Array): Promise<void> {
  const input = new Input(data);
  const mode = input.byte() % 4;
  const text = input.restText();
  if (mode === 0) {
    const invite = await refusesOnlyWithSyncError(() => readHomeInvite(text));
    if (!(invite instanceof Error)) expect(typeof invite.home === 'string' && invite.urls.every((u) => typeof u === 'string'), 'an invite read with fields of the wrong type');
  } else if (mode === 1) {
    const exp = ticketExpiry(text);
    expect(exp === null || Number.isSafeInteger(exp), 'a ticket expiry that is not a whole number');
    const ok = await verifyTicket(GATE, text, NOW);
    if (ok) expect(text === (await signTicket(GATE, text.split('.')[0]!, exp!)), 'a ticket the gate did not sign was accepted');
  } else if (mode === 2) {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return;
    }
    const a = readShared(value);
    const b = readShared({ devices: [{ id: 'd', name: 'n', pairedAt: 1 }], removed: { e: 2 } });
    const ab = mergeShared(a, b);
    const ba = mergeShared(b, a);
    expect(JSON.stringify(ab.devices) === JSON.stringify(ba.devices), 'merging shared state depends on which side merges');
  } else {
    const s = parseSpeaks(text);
    if (s) expect(readSpeaks(JSON.parse(JSON.stringify(s)))?.keepwell === s.keepwell, 'a statement does not read back as itself');
  }
}

export async function seeds(): Promise<Uint8Array[]> {
  const invite = (v: unknown) => `keepwell-home:${b64url(utf8(JSON.stringify(v)))}`;
  const ok = { v: 1, home: 'AAAA', room: 'r', relay: 'https://relay', urls: ['http://192.168.1.2:47100'], secret: 's', ticket: 'd.1.x' };
  return [
    new Seed().byte(0).rest(invite(ok)),
    new Seed().byte(0).rest(invite({ ...ok, v: 2 })),
    new Seed().byte(0).rest(invite({ ...ok, partner: true })),
    new Seed().byte(0).rest('keepwell-home:***'),
    new Seed().byte(1).rest(await signTicket(GATE, 'device', NOW + 1000)),
    new Seed().byte(1).rest('a.9007199254740993.b'),
    new Seed().byte(2).rest(JSON.stringify({ devices: [{ id: 'x', name: 'y', pairedAt: 2, speaks: syncSpeaks() }], changes: { x: 1 }, removed: { d: 3 }, homes: { r: { urls: ['u'], at: 1 } }, tickets: { x: 1 } })),
    new Seed().byte(2).rest('null'),
    new Seed().byte(3).rest(JSON.stringify(syncSpeaks())),
  ];
}
