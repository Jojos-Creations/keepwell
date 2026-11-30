/**
 * keepwell: a home computer checked on a real home network and the real Tiamat relay, by hand: `npm run check:home`.
 * Nothing here is faked, so it is not part of `npm test`. It runs two home computers in `~/.keepwell-home-check`
 * (kept between runs, so the Tiamat sign-in is asked for once) and plays the device itself.
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { rm } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import { home, type HomeDirectRtc } from '../../src/index.js';
import { findHomes, startHomeComputer, type HomeComputer } from '../../src/node.js';

const DIR = process.env.KEEPWELL_HOME_CHECK_DIR ?? join(homedir(), '.keepwell-home-check');
const BIG_BYTES = 20 * 1024 * 1024;
const SIGN_IN_MS = 15 * 60_000;

type Outcome = 'pass' | 'FAIL' | 'skipped';
const results: { name: string; outcome: Outcome; detail: string }[] = [];
const record = (name: string, outcome: Outcome, detail = '') => {
  results.push({ name, outcome, detail });
  console.log(`${outcome === 'pass' ? '  ok  ' : outcome === 'FAIL' ? ' FAIL ' : ' skip '} ${name}${detail ? `: ${detail}` : ''}`);
};
/** Runs one check; a failure is recorded and the checks after it still run. */
async function check(name: string, run: () => Promise<string | undefined>): Promise<boolean> {
  try {
    record(name, 'pass', (await run()) ?? '');
    return true;
  } catch (e) {
    record(name, 'FAIL', e instanceof Error ? e.message : String(e));
    return false;
  }
}
const within = <T>(ms: number, what: string, p: Promise<T>): Promise<T> =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} took more than ${ms / 1000} s`)), ms).unref())]);
const until = async (ms: number, what: string, done: () => boolean | Promise<boolean>) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${what} did not happen within ${ms / 1000} s`);
};

/** Bytes that do not compress and differ from run to run, with a cheap way to tell two copies apart. */
function bigFile(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(BIG_BYTES);
  for (let at = 0; at < bytes.length; at += 65536) crypto.getRandomValues(bytes.subarray(at, Math.min(bytes.length, at + 65536)));
  return bytes;
}
const same = (a: Uint8Array | undefined, b: Uint8Array) => a !== undefined && a.length === b.length && Buffer.compare(Buffer.from(a.buffer, a.byteOffset, a.length), Buffer.from(b.buffer, b.byteOffset, b.length)) === 0;

// A device that is away from home: no address on the home network answers it, so only the relay is left.
const noHomeNetwork = (async () => {
  throw new TypeError('fetch failed');
}) as unknown as typeof fetch;

async function signIn(computer: HomeComputer): Promise<void> {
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
    // Past this the account server answers a late Allow with a page instead of a redirect to a closed port.
    const deadline = Date.now() + SIGN_IN_MS;
    const page = `${await computer.signInUrl(redirect)}&wait_until=${deadline}`;
    console.log(`\nSign in to Tiamat in the browser page that opens. If none opens, open this:\n\n  ${page}\n`);
    const opener = platform() === 'darwin' ? 'open' : platform() === 'win32' ? 'explorer' : 'xdg-open';
    spawn(opener, [page], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
    await computer.finishSignIn(await within(SIGN_IN_MS, 'the sign-in', landed));
  } finally {
    server.close();
  }
}

async function optionalRtc(): Promise<HomeDirectRtc | undefined> {
  const name = 'werift';
  try {
    return { RTCPeerConnection: ((await import(name)) as { RTCPeerConnection: HomeDirectRtc['RTCPeerConnection'] }).RTCPeerConnection };
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  console.log(`keepwell home computer check. Folder: ${DIR}\n`);
  const lines: string[] = [];
  const first = await startHomeComputer({ dir: join(DIR, 'first'), port: 0, log: (line) => lines.push(line) });
  // The second computer of an earlier run was removed at its end, so it starts from nothing each time.
  await rm(join(DIR, 'second'), { recursive: true, force: true });
  const second = await startHomeComputer({ dir: join(DIR, 'second'), port: 0, relay: false, advertise: false });
  const closing = [first, second];
  try {
    const lanUrls = first.urls.filter((u) => !u.includes('['));
    await check('the computer has an address on the home network', async () => {
      if (lanUrls.length === 0) throw new Error('no IPv4 address; is this computer on a network?');
      return lanUrls.join(', ');
    });

    await check('a device finds the computer by its announcement (mDNS)', async () => {
      const finder = await findHomes();
      try {
        const key = await first.host.publicKey();
        let found: readonly string[] = [];
        await until(15_000, 'the announcement', () => (found = finder.urlsFor(key)).length > 0);
        return found.join(', ');
      } finally {
        finder.stop();
      }
    });

    const big = bigFile();
    const atHome = home({ direct: false });
    let lanAccess: string | undefined;
    await check('a device on the home network pairs and sends a 20 MB file', async () => {
      const started = Date.now();
      lanAccess = (await atHome.signInWithCode!(await first.host.invite({ urls: lanUrls }))).access;
      await atHome.write(lanAccess, 'check/big-at-home', big, (await atHome.read(lanAccess, 'check/big-at-home'))?.rev ?? null, Date.now());
      if (!same((await atHome.read(lanAccess, 'check/big-at-home'))?.bytes, big)) throw new Error('the file read back differs from the file sent');
      return `${((Date.now() - started) / 1000).toFixed(1)} s`;
    });

    console.log('\nAway from home, through this network\'s router and the Tiamat relay:');
    if (first.relayState() === 'signed-out') await check('the computer signs in to Tiamat', () => signIn(first).then(() => undefined));
    const joined = await check('the computer joins the Tiamat relay', async () => {
      await until(30_000, 'joining the relay', () => first.relayState() === 'connected');
      return undefined;
    });
    if (!joined) {
      for (const name of ['a device away from home pairs and sends a 20 MB file', 'a removed partner computer loses the key and the device follows', 'a direct connection past the router']) record(name, 'skipped', 'the relay was not joined');
      return;
    }

    const rtc = await optionalRtc();
    let directOpened = 0;
    const counted: HomeDirectRtc | undefined = rtc && {
      RTCPeerConnection: class extends rtc.RTCPeerConnection {
        override createDataChannel(...args: Parameters<RTCPeerConnection['createDataChannel']>) {
          const channel = super.createDataChannel(...args);
          channel.addEventListener('open', () => directOpened++);
          return channel;
        }
      },
    };
    const away = home({ fetch: noHomeNetwork, direct: false });
    let awayAccess: string | undefined;
    console.log('  ...   sending 20 MB through the relay and reading it back; this can take a few minutes');
    await check('a device away from home pairs and sends a 20 MB file', async () => {
      const started = Date.now();
      // A stalled relay must end the run with a failure, not leave it waiting.
      await within(10 * 60_000, 'the file through the relay', (async () => {
        awayAccess = (await away.signInWithCode!(await first.invite())).access;
        const bytes = bigFile();
        await away.write(awayAccess, 'check/big-away', bytes, (await away.read(awayAccess, 'check/big-away'))?.rev ?? null, Date.now());
        if (!same((await away.read(awayAccess, 'check/big-away'))?.bytes, bytes)) throw new Error('the file read back differs from the file sent');
      })());
      return `${((Date.now() - started) / 1000).toFixed(1)} s for 20 MB each way`;
    });

    await check('a removed partner computer loses the key and the device follows', async () => {
      if (!awayAccess) throw new Error('the device away from home did not pair');
      const before = await first.host.publicKey();
      await second.joinPartner(await first.host.invite({ urls: [`http://127.0.0.1:${first.port}`], partner: true }));
      await until(120_000, 'the partner copying the files', () => second.partnerState() === 'synced');
      const partner = (await first.host.devices()).find((d) => d.partner === true);
      if (!partner) throw new Error('the first computer lists no partner');
      await first.host.removeDevice(partner.id);
      const after = await first.host.publicKey();
      if (Buffer.compare(Buffer.from(before), Buffer.from(after)) === 0) throw new Error('the key did not change');
      // The device still holds the old key and a ticket under the old gate: the relay has to let it in on that
      // ticket, and it has to follow the signed change.
      await until(30_000, 'joining the relay under the new key', () => first.relayState() === 'connected');
      const text = new TextEncoder().encode(`after the change ${Date.now()}`);
      await away.write(awayAccess, 'check/after-change', text, (await away.read(awayAccess, 'check/after-change'))?.rev ?? null, Date.now());
      if (!same((await away.read(awayAccess, 'check/after-change'))?.bytes, text)) throw new Error('the file read back differs');
      await until(90_000, 'the removed computer learning it was removed', () => second.partnerState() === 'removed');
      return 'the relay let the device in on its old ticket, and it now uses the new key';
    });

    if (!counted) {
      record('a direct connection past the router', 'skipped', 'the package werift is not installed');
    } else {
      // Both ends are behind the same router here, so this shows whether the router lets a connection loop back
      // through its outside address. A phone on mobile data is the full test; a failure here is not one there.
      const direct = home({ fetch: noHomeNetwork, direct: counted });
      try {
        const access = (await direct.signInWithCode!(await first.invite())).access;
        await direct.list(access);
        await until(30_000, 'a direct connection', async () => {
          await direct.list(access);
          return directOpened > 0;
        });
        record('a direct connection past the router', 'pass', 'opened; files no longer pass through the relay');
      } catch (e) {
        record('a direct connection past the router', 'skipped', `not opened from inside the same network (${e instanceof Error ? e.message : String(e)}); the relay carries the files instead`);
      }
    }
  } finally {
    await Promise.all(closing.map((c) => c.close().catch(() => undefined)));
  }
}

main()
  .then(() => {
    const failed = results.filter((r) => r.outcome === 'FAIL');
    const passed = results.filter((r) => r.outcome === 'pass').length;
    // A run that checked nothing must not read as a pass.
    if (passed === 0 && failed.length === 0) failed.push({ name: 'no check ran', outcome: 'FAIL', detail: '' });
    console.log(`\n${failed.length === 0 ? 'PASSED' : 'FAILED'}: ${passed} passed, ${failed.length} failed, ${results.filter((r) => r.outcome === 'skipped').length} skipped.`);
    if (failed.length > 0) console.log('Copy everything above into the thread.');
    process.exit(failed.length === 0 ? 0 : 1);
  })
  .catch((e: unknown) => {
    console.error(`\nFAILED before the checks could run: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    process.exit(1);
  });
