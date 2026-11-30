/**
 * Announcements anyone on the home network can make: whatever is announced, finding never throws, and every address
 * it hands back is a plain http URL to the announced address. `homeTag` takes any text.
 */
import { findOn, homeTag, type LanSighting } from '../../../src/lan.js';
import { Input, Seed, expect } from '../input.js';

const KEY = 'MCowBQYDK2VuAyEA3p7bfXt9wbTTW2HC7OQ1Nz+DQ8hbeGdNrfx+FG+IK08=';

export async function fuzz(data: Uint8Array): Promise<void> {
  const input = new Input(data);
  const tag = homeTag(input.text());
  expect(/^[0-9a-f]{32}$/.test(tag), 'a tag that is not 32 hex digits');
  let listener: { up(s: LanSighting): void; down(instance: string): void } | undefined;
  const finder = findOn({
    publish: () => ({ update: () => undefined, stop: () => undefined }),
    browse: (l) => {
      listener = l;
      return { stop: () => undefined };
    },
  });
  while (input.left > 0) {
    const how = input.byte();
    const instance = input.text();
    if (how % 5 === 0) {
      listener?.down(instance);
      continue;
    }
    // mDNS hands over addresses from A and AAAA records, so they are always IP addresses.
    const addresses = Array.from({ length: how % 4 }, () => {
      const raw = input.part();
      return raw.length >= 16 ? Array.from({ length: 8 }, (_, i) => ((raw[2 * i]! << 8) | raw[2 * i + 1]!).toString(16)).join(':') : [...raw.subarray(0, 4), 0, 0, 0, 0].slice(0, 4).join('.');
    });
    const txt: Record<string, string> = {};
    for (let i = how >> 5; i > 0; i--) txt[input.text()] = (how & 8) !== 0 && i === 1 ? homeTag(KEY) : input.text();
    listener?.up({ instance, addresses, port: input.u16(), txt });
  }
  for (const url of [...finder.urlsFor(KEY), ...finder.pairing().flatMap((p) => p.urls)]) {
    const u = new URL(url);
    expect(u.protocol === 'http:' && u.pathname === '/' && u.username === '' && u.search === '' && u.hash === '', `an address that is not a plain http URL: ${url}`);
  }
  finder.stop();
}

export async function seeds(): Promise<Uint8Array[]> {
  return [
    new Seed().part(KEY).byte(0b0100_1001).part('keepwell-1').part(Uint8Array.of(192, 168, 1, 20)).part('v').part('1').part('id').byte(0).byte(80).done(),
    new Seed().part('').byte(0b0110_0010).part('keepwell-2').part(new Uint8Array(16).fill(0xfe)).part(Uint8Array.of(10, 0, 0, 1)).part('pairing').part('1').part('name').part('Den').part('v').part('1').u16(47100).done(),
    new Seed().part('x').byte(5).part('keepwell-1').done(),
  ];
}
