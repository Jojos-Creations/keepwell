/** keepwell: a home computer with no app window, as a call and as the `keepwell-home` command. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SyncError, home } from '../src/index.js';
import { fileKv, folderFiles, startHomeComputer } from '../src/node.js';
import { fakeRelay } from './helpers/relay.js';

type After = { after: (fn: () => Promise<void> | void) => void };

async function tempDir(t: After): Promise<string> {
  // Short, since a socket's path has a low limit on some systems.
  const dir = await mkdtemp(join(tmpdir(), 'kwh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const quiet = { port: 0, hostname: '127.0.0.1', advertise: false, direct: false } as const;
const text = (bytes: Uint8Array | undefined) => (bytes ? new TextDecoder().decode(bytes) : undefined);
const utf8 = (s: string) => new TextEncoder().encode(s);

test('a home computer started with no window keeps its devices and files across a restart', async (t) => {
  const dir = await tempDir(t);
  const first = await startHomeComputer({ dir, ...quiet, relay: false });
  const url = `http://127.0.0.1:${first.port}`;
  const provider = home({ direct: false });
  const { access } = await provider.signInWithCode!(await first.host.invite({ urls: [url] }));
  await provider.write(access, 'notes', utf8('kept on disk'), null, 1);
  assert.equal(first.relayState(), 'off');
  assert.equal(first.partnerState(), 'none');
  const key = await first.host.publicKey();
  await first.close();

  const state = await stat(join(dir, 'state.json'));
  if (process.platform !== 'win32') assert.equal(state.mode & 0o077, 0, 'only its owner reads the file that holds the key');
  const second = await startHomeComputer({ dir, ...quiet, port: first.port, relay: false });
  t.after(() => second.close());
  assert.equal(await second.host.publicKey(), key);
  assert.deepEqual((await second.host.devices()).map((d) => d.name), ['Device']);
  assert.equal(text((await home({ direct: false }).read(access, 'notes'))?.bytes), 'kept on disk', 'the device is still paired');
});

test('a key file that does not read stops the start instead of being replaced', async (t) => {
  const dir = await tempDir(t);
  await writeFile(join(dir, 'state.json'), '{ not json');
  await assert.rejects(startHomeComputer({ dir, ...quiet, relay: false }));
  assert.equal(await readFile(join(dir, 'state.json'), 'utf8'), '{ not json');
  const kv = await fileKv(join(dir, 'other.json'));
  await Promise.all([kv.set('a', '1'), kv.set('b', '2'), kv.set('a', '3')]);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'other.json'), 'utf8')), { a: '3', b: '2' });
  assert.equal(await (await fileKv(join(dir, 'other.json'))).get('a'), '3');
});

test('signed in to Tiamat, it joins the relay with its own token, stays signed in across a restart, and leaves on sign-out', async (t) => {
  const dir = await tempDir(t);
  const relay = fakeRelay();
  const joins: string[][] = [];
  const webSocket = (url: string, protocols: string[]) => {
    if (protocols.includes('host')) joins.push(protocols);
    return relay.webSocket(url, protocols);
  };
  const exchanges: URLSearchParams[] = [];
  // The account server's token endpoint, and nothing else.
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(input), 'https://account.example/oauth/token');
    exchanges.push(new URLSearchParams(String(init?.body)));
    return new Response(JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 }), { headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  const options = { dir, ...quiet, relay: { origin: 'https://account.example', clientId: 'test-home' }, fetch: fetchFn, webSocket };
  const lines: string[] = [];
  const first = await startHomeComputer({ ...options, log: (line) => lines.push(line) });
  assert.equal(first.relayState(), 'signed-out');
  await assert.rejects(first.finishSignIn('http://127.0.0.1:5/oauth/callback?code=c&state=s'), (e: unknown) => e instanceof SyncError && e.code === 'sign-in-failed');
  const redirect = 'http://127.0.0.1:49999/oauth/callback';
  const page = new URL(await first.signInUrl(redirect));
  assert.equal(page.origin + page.pathname, 'https://account.example/oauth/authorize');
  assert.equal(page.searchParams.get('client_id'), 'test-home');
  assert.equal(page.searchParams.get('redirect_uri'), redirect);
  await first.finishSignIn(`${redirect}?code=the-code&state=${page.searchParams.get('state')}`);
  assert.equal(exchanges[0]?.get('code'), 'the-code');
  assert.equal(exchanges[0]?.get('redirect_uri'), redirect);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(first.relayState(), 'connected');
  assert.ok(joins[0]?.includes('bearer.access-1'));
  assert.ok(lines.some((l) => /away from home/.test(l)));

  // A device with no route but the relay pairs and writes.
  const unreachable = (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
  const provider = home({ fetch: unreachable, webSocket: relay.webSocket, direct: false });
  const { access } = await provider.signInWithCode!(await first.invite());
  await provider.write(access, 'away', utf8('through the relay'), null, 1);
  await first.close();

  const second = await startHomeComputer(options);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(second.relayState(), 'connected', 'the sign-in is kept in the folder');
  assert.equal(text((await home({ fetch: unreachable, webSocket: relay.webSocket, direct: false }).read(access, 'away'))?.bytes), 'through the relay');
  await second.signOut();
  assert.equal(second.relayState(), 'signed-out');
  await second.close();
  const third = await startHomeComputer(options);
  t.after(() => third.close());
  assert.equal(third.relayState(), 'signed-out');
});

test('a second computer started the same way joins the first as its partner and mirrors by itself', async (t) => {
  const a = await startHomeComputer({ dir: await tempDir(t), ...quiet, relay: false });
  t.after(() => a.close());
  const bDir = await tempDir(t);
  const b = await startHomeComputer({ dir: bDir, ...quiet, relay: false });
  const aUrl = `http://127.0.0.1:${a.port}`;
  const provider = home({ direct: false });
  const { access } = await provider.signInWithCode!(await a.host.invite({ urls: [aUrl] }));
  await provider.write(access, 'notes', utf8('on both'), null, 1);
  await b.joinPartner(await a.host.invite({ urls: [aUrl], partner: true }));
  const settled = async (computer: typeof b) => {
    for (let i = 0; i < 100 && computer.partnerState() !== 'synced'; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(computer.partnerState(), 'synced');
  };
  await settled(b);
  assert.equal(await b.host.publicKey(), await a.host.publicKey());
  await b.close();
  // After a restart it mirrors again without being told.
  await provider.write(access, 'later', utf8('written while the partner was off'), null, 2);
  const again = await startHomeComputer({ dir: bDir, ...quiet, relay: false });
  t.after(() => again.close());
  await settled(again);
  const onPartner = folderFiles(join(bDir, 'files'));
  for (let i = 0; i < 100 && !(await onPartner.read('later')); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(text((await onPartner.read('later'))?.bytes), 'written while the partner was off');
});

const CLI = fileURLToPath(new URL('../src/homeCli.ts', import.meta.url));

/** Runs the command and resolves what it printed and its exit code. */
function command(args: string[], input?: string): Promise<{ out: string; err: string; code: number | null }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CLI, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('close', (code) => resolve({ out, err, code }));
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

/** Starts `keepwell-home run` and resolves once it says it is running. */
function running(t: After, args: string[]): Promise<{ child: ChildProcess; port: number; output: () => string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CLI, 'run', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => void child.kill('SIGKILL'));
    let out = '';
    const seen = (d: Buffer) => {
      out += d.toString();
      const port = /Port: (\d+)/.exec(out)?.[1];
      if (port && /Pair a device with/.test(out)) resolve({ child, port: Number(port), output: () => out });
    };
    child.stdout.on('data', seen);
    child.stderr.on('data', seen);
    child.on('close', (code) => reject(new Error(`run ended with ${code}: ${out}`)));
  });
}

test('the keepwell-home command runs a home computer and pairs, lists and removes devices from another terminal', async (t) => {
  const dir = await tempDir(t);
  const base = ['--dir', dir];
  assert.match((await command(['status', ...base])).err, /no home computer is running/);
  const { child, port, output } = await running(t, [...base, '--port', '0', '--listen', '127.0.0.1', '--no-relay', '--no-advertise']);

  const second = await command(['run', ...base, '--port', '0', '--listen', '127.0.0.1', '--no-relay', '--no-advertise']);
  assert.equal(second.code, 1);
  assert.match(second.err, /already running for this folder/);

  const invited = await command(['invite', ...base]);
  assert.equal(invited.code, 0);
  const invite = invited.out.trim();
  assert.match(invite, /^keepwell-home:[A-Za-z0-9_-]+$/, 'the invite alone on standard output, so it can be piped');
  assert.deepEqual(JSON.parse(Buffer.from(invite.slice('keepwell-home:'.length), 'base64url').toString()).urls, [`http://127.0.0.1:${port}`], 'the one address it listens on');
  const provider = home({ direct: false });
  const { access } = await provider.signInWithCode!(invite);
  await provider.write(access, 'notes', utf8('from the command line'), null, 1);

  const listed = await command(['devices', ...base]);
  const id = /^([0-9a-f]{12})\s/m.exec(listed.out)?.[1];
  assert.ok(id, listed.out);
  assert.match(listed.out, /device {2}Device/);
  assert.match((await command(['status', ...base])).out, /Paired: 1/);
  assert.match((await command(['remove', 'zz', ...base])).err, /no paired device/);
  assert.match((await command(['remove', id, ...base])).out, /Removed Device/);
  await assert.rejects(provider.read(access, 'notes'), (e: unknown) => e instanceof SyncError && e.code === 'signed-out');
  assert.match((await command(['devices', ...base])).out, /No devices are paired/);
  assert.match((await command(['signin', ...base])).err, /without the Tiamat relay/);

  child.removeAllListeners('close');
  const ended = new Promise<number | null>((resolve) => child.once('close', resolve));
  child.kill('SIGTERM');
  assert.equal(await ended, 0);
  assert.match(output(), /Home computer stopped/);
  assert.match((await command(['status', ...base])).err, /no home computer is running/);
});

test('the command prints its help, a service definition, and says what a wrong command needs', async () => {
  const help = await command([]);
  assert.equal(help.code, 0);
  assert.match(help.out, /keepwell-home run/);
  const unknown = await command(['frobnicate']);
  assert.equal(unknown.code, 2);
  const service = await command(['service', '--dir', '/tmp/a home']);
  assert.equal(service.code, 0);
  assert.ok(service.out.includes('/tmp/a home'));
  assert.match(service.out, /run/);
  assert.match((await command(['join'])).err, /partner invite/);
  assert.match((await command(['run', '--port'])).err, /--port needs a value/);
});
