/**
 * Requests anyone on the local network can make of a device sharing a file nearby: `answer` never rejects, never
 * fails inside (a 500, with a source that always reads), and serves nothing without the link's access value.
 */
import { NEARBY_PATH } from '../../../src/nearby.js';
import { Input, Seed, expect } from '../input.js';
import { SHARE, VERSION, sharedNearby } from '../nearby.js';

const shared = sharedNearby();
const METHODS = ['GET', 'OPTIONS', 'POST', 'HEAD'];

export async function fuzz(data: Uint8Array): Promise<void> {
  const { nearby, access } = await shared;
  const input = new Input(data);
  const how = input.byte();
  const method = METHODS[how % 4]!;
  // The right access value, none, or the fuzzer's own.
  const auth = (how >> 2) % 3 === 0 ? access : (how >> 2) % 3 === 1 ? null : input.text();
  // A path under this share, or the fuzzer's whole path.
  const path = (how >> 4) % 2 === 0 ? `${NEARBY_PATH}${SHARE}/${input.restText()}` : input.restText();
  const answer = await nearby.answer(method, path, auth);
  expect(answer.status !== 500, `answering ${method} ${JSON.stringify(path).slice(0, 200)} failed inside`);
  if (answer.status === 200) expect(auth === access && method === 'GET', 'served without the access value');
}

export async function seeds(): Promise<Uint8Array[]> {
  const objects = ['share', 'head', 'card', `${VERSION}/index`, `${VERSION}/0.${'0'.repeat(32)}`, `${VERSION}/1.${'f'.repeat(32)}`, `${VERSION}/99999999999.${'0'.repeat(32)}`, '../share'];
  return [...objects.map((o) => new Seed().byte(0).rest(o)), new Seed().byte(1).rest('share'), new Seed().byte(4).rest('share'), new Seed().byte(8).part('Bearer x').rest('share')];
}
