/**
 * keepwell fuzz targets, replayed: every seed and every saved regression input of each target in `test/fuzz/targets`
 * runs once through the same check the fuzzer applies. The fuzzing itself is `npm run fuzz`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const HERE = join('test', 'fuzz');
const targets = (await readdir(join(HERE, 'targets'))).filter((f) => f.endsWith('.ts')).map((f) => f.slice(0, -3)).sort();

test('there are fuzz targets to replay', () => {
  assert.ok(targets.length >= 10, `only ${targets.length} fuzz targets found`);
});

for (const target of targets) {
  test(`fuzz target ${target}: seeds and saved findings pass`, async () => {
    const { fuzz, seeds } = (await import(`./fuzz/targets/${target}.ts`)) as { fuzz(data: Uint8Array): Promise<void>; seeds(): Promise<Uint8Array[]> };
    const inputs = await seeds();
    const dir = join(HERE, 'regressions', target);
    const saved = existsSync(dir) ? await Promise.all((await readdir(dir)).sort().map(async (f) => ({ f, bytes: new Uint8Array(await readFile(join(dir, f))) }))) : [];
    assert.ok(inputs.length > 0, `${target} has no seeds`);
    for (const [i, input] of inputs.entries()) await assert.doesNotReject(fuzz(input), `seed ${i}`);
    for (const { f, bytes } of saved) await assert.doesNotReject(fuzz(bytes), `regressions/${target}/${f}`);
  });
}
