/**
 * Coverage-guided fuzzing of keepwell's decoders with Jazzer.js: `npm run fuzz -- [target...] [--seconds N] [--jobs N]`.
 * Each target in `targets/` is bundled to plain JavaScript first, because Jazzer.js instruments JavaScript and not
 * TypeScript; packages stay outside the bundle so only keepwell's own code is instrumented. A target's corpus starts
 * from its seeds and grows in `.build/corpus/<target>`; a crashing input lands in `.build/crashes/<target>`, and belongs
 * in `regressions/<target>` once fixed so `npm test` replays it. Exits 1 on any finding, and 2 when a target ran no
 * inputs, so a run that did nothing never reads as a pass.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';

const HERE = 'test/fuzz';
const BUILD = join(HERE, '.build');

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { seconds: { type: 'string', default: '60' }, jobs: { type: 'string', default: '1' }, timeout: { type: 'string', default: '10000' } },
});
const seconds = Number(values.seconds);
const jobs = Number(values.jobs);
if (!Number.isSafeInteger(seconds) || seconds < 1 || !Number.isSafeInteger(jobs) || jobs < 1) {
  console.error('--seconds and --jobs are whole numbers of at least 1');
  process.exit(2);
}

// Seeds are made in this process and fuzzed in another, so both start from one home computer state.
process.env.KEEPWELL_FUZZ_STATE = join(BUILD, 'home-state.json');
await mkdir(BUILD, { recursive: true });
await rm(process.env.KEEPWELL_FUZZ_STATE, { force: true });

const all = (await readdir(join(HERE, 'targets'))).filter((f) => f.endsWith('.ts')).map((f) => f.slice(0, -3)).sort();
const unknown = positionals.filter((t) => !all.includes(t));
if (unknown.length > 0) {
  console.error(`no such target: ${unknown.join(', ')}; the targets are ${all.join(', ')}`);
  process.exit(2);
}
const targets = positionals.length > 0 ? positionals : all;

async function prepare(target: string): Promise<{ bundle: string; corpus: string; crashes: string }> {
  const bundle = join(BUILD, `${target}.mjs`);
  await rm(bundle, { force: true });
  await build({ entryPoints: [join(HERE, 'targets', `${target}.ts`)], bundle: true, format: 'esm', platform: 'node', target: 'node22', packages: 'external', outfile: bundle, logLevel: 'error' });
  if (!existsSync(bundle)) throw new Error(`${target} did not bundle`);
  const corpus = join(BUILD, 'corpus', target);
  const crashes = join(BUILD, 'crashes', target);
  await mkdir(corpus, { recursive: true });
  // Only this run's findings, so what is there afterwards came from the code as it is now.
  await rm(crashes, { recursive: true, force: true });
  await mkdir(crashes, { recursive: true });
  const { seeds } = (await import(join(process.cwd(), bundle))) as { seeds(): Promise<Uint8Array[]> };
  const list = await seeds();
  await Promise.all(list.map((s, i) => writeFile(join(corpus, `seed-${i}`), s)));
  return { bundle, corpus, crashes };
}

interface Outcome {
  readonly target: string;
  readonly code: number | null;
  readonly runs: number;
  readonly tail: string;
}

function fuzzOne(target: string, p: { bundle: string; corpus: string; crashes: string }): Promise<Outcome> {
  const regressions = join(HERE, 'regressions', target);
  const args = [p.bundle, p.corpus, ...(existsSync(regressions) ? [regressions] : []), `--timeout=${values.timeout}`, '--', `-max_total_time=${seconds}`, `-artifact_prefix=${p.crashes}/`, '-print_final_stats=1'];
  return new Promise((resolve) => {
    const child = spawn(join('node_modules', '.bin', 'jazzer'), args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let out = '';
    const keep = (chunk: Buffer) => {
      out = (out + chunk.toString()).slice(-20_000);
    };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    child.on('close', (code) => {
      const runs = Number(/Done (\d+) runs/.exec(out)?.[1] ?? /stat::number_of_executed_units:\s*(\d+)/.exec(out)?.[1] ?? 0);
      resolve({ target, code, runs, tail: out.split('\n').slice(-40).join('\n') });
    });
  });
}

const prepared = new Map<string, Awaited<ReturnType<typeof prepare>>>();
for (const t of targets) prepared.set(t, await prepare(t));

const queue = [...targets];
const outcomes: Outcome[] = [];
await Promise.all(
  Array.from({ length: Math.min(jobs, queue.length) }, async () => {
    for (let t = queue.shift(); t !== undefined; t = queue.shift()) {
      console.log(`fuzzing ${t} for ${seconds} s`);
      const o = await fuzzOne(t, prepared.get(t)!);
      console.log(`${t}: exit ${o.code}, ${o.runs} inputs`);
      outcomes.push(o);
    }
  }),
);

let status = 0;
for (const o of outcomes.sort((a, b) => a.target.localeCompare(b.target))) {
  if (o.code !== 0) {
    console.log(`\n=== ${o.target}: FINDING (exit ${o.code}); the input is in ${prepared.get(o.target)!.crashes}\n${o.tail}`);
    status = 1;
  } else if (o.runs === 0) {
    console.log(`\n=== ${o.target}: ran no inputs, which proves nothing\n${o.tail}`);
    status ||= 2;
  }
}
console.log(`\n${outcomes.map((o) => `${o.target}: ${o.code === 0 ? 'ok' : 'FINDING'}, ${o.runs} inputs`).join('\n')}`);
process.exit(status);
