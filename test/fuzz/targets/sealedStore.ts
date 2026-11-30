/**
 * A sealed store over a raw store that holds anything: names and bodies sealed under the account key, under another
 * key, by a 0.4 client, or not at all. Listing, reading, writing and removing each resolve or reject with a
 * `SyncError`, and a listing never shows a name the key did not seal.
 */
import { memorySyncProvider } from '../../../src/memory.js';
import { legacySealName, openName, sealBody, sealKeysOf, sealName, sealedProvider } from '../../../src/sealed.js';
import { Input, Seed, expect, hexOf, refusesOnlyWithSyncError } from '../input.js';

const KEY = hexOf('202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f');
const OTHER = new Uint8Array(32).fill(8);
const keys = sealKeysOf(KEY);
const otherKeys = sealKeysOf(OTHER);
const NOW = 1_767_225_600_000;

export async function fuzz(data: Uint8Array): Promise<void> {
  const k = await keys;
  const input = new Input(data);
  const how = input.byte();
  const folder = how % 2 === 0 ? 'player' : undefined;
  const raw = memorySyncProvider();
  while (input.left > 0) {
    const kind = input.byte() % 5;
    const path = input.text();
    const at = input.byte() === 0 ? NOW : input.u16();
    const body = input.part();
    const name = kind === 0 ? path : kind === 1 ? await sealName(k, path) : kind === 2 ? await legacySealName(k, path) : kind === 3 ? await sealName(await otherKeys, path) : path;
    // A body sealed for its path and time, or the fuzzer's bytes as they are.
    const bytes = kind === 1 && body[0] !== 0xff ? await sealBody(k, path, body, at, input.u16()) : body;
    await refusesOnlyWithSyncError(() => raw.write('t', name, bytes, raw.files.get(name)?.rev ?? null, at));
  }
  const seen = new Map<string, number>();
  const memory = { seen: async (p: string) => seen.get(p), note: async (p: string, n: number) => void seen.set(p, n), now: () => NOW, forgetAfterMs: 30 * 86_400_000 };
  const store = sealedProvider(raw, async () => KEY, folder, (how & 2) === 0 ? memory : undefined);
  const listed = await refusesOnlyWithSyncError(() => store.list('t'));
  if (!(listed instanceof Error)) {
    for (const e of listed) {
      const opened = await openName(k, (await sealName(k, folder ? `${folder}/${e.name}` : e.name)));
      expect(opened !== null, `listed ${JSON.stringify(e.name)}, which has no sealed name`);
      await refusesOnlyWithSyncError(() => store.read('t', e.name));
    }
  }
  for (const e of [...raw.files.keys()].slice(0, 4)) await refusesOnlyWithSyncError(() => store.read('t', e));
  await refusesOnlyWithSyncError(() => store.write('t', 'doc', new Uint8Array([1, 2, 3]), null, NOW));
  await refusesOnlyWithSyncError(() => store.remove('t', 'doc'));
}

export async function seeds(): Promise<Uint8Array[]> {
  const entry = (kind: number, path: string, body: string | Uint8Array, counter = 0) => new Seed().byte(kind).part(path).byte(0).part(body).u16(counter);
  const join = (how: number, ...parts: Seed[]) => Uint8Array.from([how, ...parts.flatMap((p) => [...p.done()])]);
  return [
    join(0, entry(1, 'player/doc', 'hello', 3), entry(2, 'player/old', 'x'), entry(3, 'player/other', 'y'), entry(4, 'keys/account.json', '{}')),
    join(1, entry(1, 'keys/x', 'a'), entry(0, 'not sealed', 'b'), entry(1, 'player/UPGRADE KEEPWELL', 'c')),
    join(0, entry(2, 'player/UPGRADE KEEPWELL', Uint8Array.of(2)), entry(1, 'player/streams/s/d/snapshot/'.padEnd(92, '0'), 'z')),
    join(2, entry(1, 'player/doc', Uint8Array.of(0xff, 9, 9))),
    join(0, entry(1, 'player/doc', Uint8Array.of(0xff, 4))),
  ];
}
