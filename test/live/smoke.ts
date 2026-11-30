/**
 * keepwell: a smoke test against the real Tiamat account server, with a test account, by hand or on a schedule:
 * `npm run check:live`. It creates one object, uses it and deletes it; it never touches another object. Nothing here
 * is faked, so it is not part of `npm test`.
 *
 *   KEEPWELL_SMOKE_REFRESH_TOKEN   the test account's refresh token (required)
 *   KEEPWELL_SMOKE_CLIENT_ID       the account server's client for it, default `keepwell-home`
 *   KEEPWELL_SMOKE_ORIGIN          the account server, default https://account.trytiamat.com
 *
 * `npm run check:live -- --sign-in` signs in the test account in a browser, once, and prints its refresh token.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { platform } from 'node:os';
import { authorizeUrl, exchangeCode, refreshTokens } from '../../src/auth.js';
import { tiamat, type SyncKv } from '../../src/index.js';
import { CHECK_COUNT, smokeChecks } from './smokeChecks.js';

const ORIGIN = process.env.KEEPWELL_SMOKE_ORIGIN ?? 'https://account.trytiamat.com';
const CLIENT_ID = process.env.KEEPWELL_SMOKE_CLIENT_ID ?? 'keepwell-home';
const SIGN_IN_MS = 15 * 60_000;
const provider = tiamat({ clientId: CLIENT_ID, origin: ORIGIN, retries: 1, timeoutMs: 30_000 });

/** Exit 2 means the test did not run, which a schedule must not read as a pass. */
function didNotRun(why: string): never {
  console.error(`DID NOT RUN: ${why}`);
  process.exit(2);
}

async function signIn(): Promise<void> {
  const map = new Map<string, string>();
  const kv: SyncKv = { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
  let land: (url: string) => void = () => undefined;
  const landed = new Promise<string>((done) => {
    land = done;
  });
  let redirect = '';
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/oauth/callback') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Signed in. You can close this page and go back to the terminal.');
    land(`${redirect}${url.search}`);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  redirect = `http://127.0.0.1:${(server.address() as { port: number }).port}/oauth/callback`;
  try {
    // Creating the test account can come first, so the wait is long; the account server shows a page past it.
    const deadline = Date.now() + SIGN_IN_MS;
    const page = await authorizeUrl({ ...provider.oauth, authorizeParams: { wait_until: String(deadline) } }, redirect, kv, 'pending');
    console.log(`\nSign in the TEST account in the browser page that opens. If none opens, open this:\n\n  ${page}\n`);
    const opener = platform() === 'darwin' ? 'open' : platform() === 'win32' ? 'explorer' : 'xdg-open';
    spawn(opener, [page], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`no sign-in within ${SIGN_IN_MS / 60_000} minutes`)), SIGN_IN_MS).unref());
    const tokens = await exchangeCode(fetch, provider.oauth, redirect, await Promise.race([landed, timeout]), kv, 'pending');
    console.log('Refresh token for KEEPWELL_SMOKE_REFRESH_TOKEN (a secret: keep it out of chat, files and commits):\n');
    console.log(tokens.refresh);
  } finally {
    server.close();
  }
}

async function main(): Promise<void> {
  if (process.argv.includes('--sign-in')) return signIn();
  const refresh = process.env.KEEPWELL_SMOKE_REFRESH_TOKEN;
  if (!refresh) didNotRun('KEEPWELL_SMOKE_REFRESH_TOKEN is not set');
  console.log(`keepwell live smoke test against ${ORIGIN} as client ${CLIENT_ID}\n`);
  let access: string;
  try {
    access = (await refreshTokens(fetch, provider.oauth, { access: '', refresh, expiresAt: 0 })).access;
  } catch (e) {
    console.error(`FAIL the refresh token was not accepted: ${e instanceof Error ? e.message : String(e)}`);
    console.error('If the account server says the grant is gone, sign the test account in again with --sign-in.');
    process.exit(1);
  }
  const results = await smokeChecks(provider, access);
  for (const r of results) console.log(`${r.outcome === 'pass' ? '  ok  ' : ' FAIL '} ${r.name}${r.detail ? `: ${r.detail}` : ''}`);
  const failed = results.filter((r) => r.outcome === 'FAIL').length;
  if (results.length !== CHECK_COUNT) didNotRun(`${results.length} checks ran, not ${CHECK_COUNT}`);
  console.log(`\n${results.length - failed} of ${results.length} checks passed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack : e);
  process.exit(1);
});
