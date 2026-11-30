/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Relay tickets: a home computer's proof, checked by the Tiamat relay, that a joining device is one of its own. */
import { b64url, fromB64url, utf8 } from './bytes.js';

/** How long a ticket admits a device to the relay; the device renews well before this. */
export const TICKET_MS = 30 * 24 * 60 * 60_000;
export const GATE_BYTES = 32;
/** Subprotocol prefixes the relay reads the gate and ticket from; the rest of the join is unchanged. */
export const GATE_PROTOCOL_PREFIX = 'gate.';
export const TICKET_PROTOCOL_PREFIX = 'ticket.';
/** A gate the computer gave up when its key changed; the relay still takes tickets signed with it. */
export const EARLIER_GATE_PROTOCOL_PREFIX = 'gate-was.';
const PURPOSE = 'keepwell home ticket v1';


async function mac(gate: string, deviceId: string, exp: number): Promise<string> {
  const key = await crypto.subtle.importKey('raw', fromB64url(gate), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8(`${PURPOSE}\n${deviceId}\n${exp}`))));
}

/** `<device id>.<expiry epoch ms>.<base64url HMAC-SHA-256 over both, keyed with the gate>`: every part is a WebSocket subprotocol token. */
export async function signTicket(gate: string, deviceId: string, exp: number): Promise<string> {
  return `${deviceId}.${exp}.${await mac(gate, deviceId, exp)}`;
}

/** The expiry a ticket carries, or null when it is not shaped like one. */
export function ticketExpiry(ticket: string): number | null {
  const parts = ticket.split('.');
  if (parts.length !== 3) return null;
  return expiryOf(parts[1] as string);
}

// Only the digits the signer wrote: `Number` also reads `+1`, ` 1`, `01` and `0x1`, which would give one ticket many spellings.
const expiryOf = (text: string): number | null => (/^(0|[1-9][0-9]{0,15})$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : null);

/** What the relay does with a ticket; here so tests can stand in for it with the same rule. */
export async function verifyTicket(gate: string, ticket: string, now: number): Promise<boolean> {
  const parts = ticket.split('.');
  if (parts.length !== 3) return false;
  const [deviceId, expText, given] = parts as [string, string, string];
  const exp = expiryOf(expText);
  if (exp === null || exp <= now) return false;
  const expected = await mac(gate, deviceId, exp);
  if (expected.length !== given.length) return false;
  let differ = 0;
  for (let i = 0; i < expected.length; i++) differ |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return differ === 0;
}
