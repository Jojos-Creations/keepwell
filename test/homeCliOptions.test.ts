/** The keepwell-home command refuses an option it does not know, since a mistyped flag can be a privacy choice. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/homeCli.ts', import.meta.url));

function command(args: string[]): Promise<{ out: string; err: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('close', (code) => resolve({ out, err, code }));
  });
}

test('an option the command does not know is refused with exit 2 before anything starts', async () => {
  for (const args of [['run', '--no-realy'], ['invite', '--privat'], ['status', '--bogus'], ['--bogus'], ['run', '-x']]) {
    const result = await command(args);
    assert.equal(result.code, 2, args.join(' '));
    assert.match(result.err, /unknown option/, args.join(' '));
    assert.doesNotMatch(result.out, /Home computer running/);
  }
});

test('the options the help lists are still read, and --help prints it', async () => {
  const service = await command(['service', '--dir', '/tmp/a home']);
  assert.equal(service.code, 0);
  assert.ok(service.out.includes('/tmp/a home'));
  for (const args of [['--help'], ['-h'], ['help']]) {
    const help = await command(args);
    assert.equal(help.code, 0, args.join(' '));
    assert.match(help.out, /keepwell-home run/);
  }
  assert.match((await command(['run', '--port'])).err, /--port needs a value/);
});
