/** A file shared nearby from memory, for the nearby targets. */
import { nearbyShare } from '../../src/nearby.js';
import { fileKeyId } from '../../src/files.js';
import { formatShareLink } from '../../src/shares.js';
import { b64url, hkdf } from '../../src/bytes.js';

export const FILE = 'a'.repeat(32);
export const VERSION = 'b'.repeat(32);
export const SHARE = 'c'.repeat(32);
export const CHUNK = 65_536;
export const ADDRESSES = [{ address: '192.168.1.20', port: 47200 }, { address: 'fd00::1', port: 47201 }];

export async function sharedNearby() {
  const content = Uint8Array.from({ length: 150_000 }, (_, i) => (i * 7919) % 251);
  const fileKey = new Uint8Array(32).fill(1);
  const linkKey = new Uint8Array(32).fill(2);
  const link = formatShareLink('https://share.trytiamat.com/', SHARE, linkKey);
  const head = { version: VERSION, keyId: await fileKeyId(fileKey), counter: 1234 };
  const card = { name: 'photo.jpg', type: 'image/jpeg', size: content.length, from: 'Joe' };
  const nearby = await nearbyShare({ fileId: FILE, fileKey, version: VERSION, link, card, head, chunkBytes: CHUNK }, content);
  const access = `Bearer ${b64url((await hkdf(linkKey, 'keepwell lan files v1 access')).slice(0, 16))}`;
  return { nearby, link, qr: nearby.link(ADDRESSES), access };
}
