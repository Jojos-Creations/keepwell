/**
 * A QR link and the answers of whatever replies at its addresses: opening resolves a file or null, or rejects with a
 * `SyncError`, and reading through the route it hands back does the same.
 */
import { openNearbyLink } from '../../../src/nearby.js';
import { Input, Seed, refusesOnlyWithSyncError } from '../input.js';
import { sharedNearby } from '../nearby.js';

const shared = sharedNearby();
const STATUS = [200, 404, 500, 204];

export async function fuzz(data: Uint8Array): Promise<void> {
  const { nearby, qr } = await shared;
  const input = new Input(data);
  const how = input.byte();
  // The device's signing key is made at start, so a seed names this process's link by placeholders.
  const [base = '', hint = ''] = qr.split('.');
  const link = how % 2 === 0 ? qr : input.text().replaceAll('@QR@', qr).replaceAll('@BASE@', base).replaceAll('@HINTTAIL@', hint.slice(2));
  // Each request is answered by the real device, or with the fuzzer's status, headers and body, or as a failed fetch.
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const kind = input.byte() % 4;
    if (kind === 3 || input.left === 0) throw new TypeError('fetch failed');
    const u = new URL(String(url));
    const real = await nearby.answer('GET', u.pathname, new Headers(init?.headers).get('authorization'));
    if (kind === 0) return new Response(real.status === 204 ? null : (real.body as Uint8Array<ArrayBuffer> | undefined) ?? null, { status: real.status, headers: real.headers });
    const status = STATUS[input.byte() % 4]!;
    const headers = new Headers();
    if (kind === 2) {
      headers.set('X-Keepwell-Key', real.headers['X-Keepwell-Key'] ?? input.text());
      headers.set('X-Keepwell-Signature', input.text());
    } else {
      for (const [k, v] of Object.entries(real.headers)) headers.set(k, v);
    }
    return new Response(status === 204 ? null : (input.part() as Uint8Array<ArrayBuffer>), { status, headers });
  }) as typeof globalThis.fetch;
  const opened = await refusesOnlyWithSyncError(() => openNearbyLink(link, { fetch, probeMs: 1000 }));
  if (!opened || opened instanceof Error) return;
  for (const object of ['head', 'index', input.text()]) await refusesOnlyWithSyncError(() => opened.route.read(object === 'index' ? `${'b'.repeat(32)}/index` : object));
}

export async function seeds(): Promise<Uint8Array[]> {
  return [
    new Seed().byte(0).byte(0).byte(0).byte(0).byte(0).byte(0).done(),
    new Seed().byte(0).byte(1).byte(0).part('{"fileId":"x"}').byte(0).done(),
    new Seed().byte(0).byte(2).byte(0).part('x').part('{}').done(),
    new Seed().byte(0).byte(0).byte(0).byte(1).byte(0).part('').byte(0).done(),
    new Seed().byte(1).part('@QR@').byte(0).byte(0).done(),
    new Seed().byte(1).part('@BASE@.AQ').done(),
    new Seed().byte(1).part('@BASE@.Ag@HINTTAIL@').done(),
    new Seed().byte(1).part('@BASE@.***').done(),
    new Seed().byte(1).part('https://share.trytiamat.com/x').done(),
  ];
}
