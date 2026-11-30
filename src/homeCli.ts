#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/// <reference types="node" />
/**
 * `keepwell-home`: a home computer run from a command line or a service, with no app window. `run` is the computer;
 * every other command talks to the running one through a socket in its folder, which only its owner can open.
 */
import { createHash } from 'node:crypto';
import { chmodSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startHomeComputer, type HomeComputer } from './homeComputer.js';

const USAGE = `keepwell-home: a home computer for your devices, with no app window

  keepwell-home run                 Start the home computer and keep it running
  keepwell-home status              Addresses, relay and partner state, paired devices
  keepwell-home invite              A one-time invite for a device, good for ten minutes
        --private                   The device uses the relay only when its user allows it
        --partner                   An invite for a second home computer instead
  keepwell-home devices             The paired devices and partner computers
  keepwell-home remove <id>         Unpair a device or partner, by the start of its id
  keepwell-home join <invite>       Make this computer a partner of the one that made the invite
  keepwell-home signin              Sign in to Tiamat, so devices reach this computer away from home
  keepwell-home signout             Leave the Tiamat relay
  keepwell-home service             Print a service definition that starts it at login

Options for every command:
  --dir <folder>      Where the computer keeps its files and key (default ~/.keepwell-home, or KEEPWELL_HOME_DIR)
Options for run:
  --port <number>     The port on the home network (default 47100)
  --listen <address>  The address to listen on (default every interface)
  --no-relay          Never use the Tiamat relay
  --no-advertise      Do not announce on the home network
  --origin <url>      Another Tiamat account server
  --client-id <id>    This app's client id on that server (default keepwell-home)
`;

interface Args {
  command: string;
  rest: string[];
  flags: Map<string, string | true>;
}

const VALUED = new Set(['dir', 'port', 'listen', 'origin', 'client-id']);
const SWITCHES = ['no-relay', 'no-advertise', 'private', 'partner'];

/** A command line the command cannot follow; it exits 2, as for an unknown command. */
class UsageError extends Error {}

function parse(argv: readonly string[]): Args {
  let parsed: ReturnType<typeof parseArgs<{ options: Record<string, { type: 'string' | 'boolean'; short?: string }>; allowPositionals: true }>>;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        ...Object.fromEntries([...VALUED].map((name) => [name, { type: 'string' as const }])),
        ...Object.fromEntries(SWITCHES.map((name) => [name, { type: 'boolean' as const }])),
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: true,
    });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const text = e instanceof Error ? e.message : String(e);
    if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') throw new UsageError(`unknown option ${/'(-[^']*)'/.exec(text)?.[1] ?? text}; "keepwell-home help" lists them`);
    const missing = /Option '--([\w-]+)/.exec(text)?.[1];
    if (code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' && missing) throw new Error(`--${missing} needs a value`);
    throw new UsageError(text);
  }
  const flags = new Map<string, string | true>();
  for (const [name, value] of Object.entries(parsed.values)) {
    if (VALUED.has(name) && typeof value !== 'string') throw new Error(`--${name} needs a value`);
    if (typeof value === 'string' || value === true) flags.set(name, value);
  }
  return { command: flags.has('help') ? 'help' : (parsed.positionals[0] ?? 'help'), rest: parsed.positionals.slice(1), flags };
}

const dirOf = (args: Args): string => resolve(String(args.flags.get('dir') ?? process.env.KEEPWELL_HOME_DIR ?? join(homedir(), '.keepwell-home')));

/** Where the running computer listens for commands: a socket in its folder, or on Windows a pipe named from the folder. */
const controlPath = (dir: string): string => (platform() === 'win32' ? `\\\\.\\pipe\\keepwell-home-${createHash('sha256').update(dir).digest('hex').slice(0, 16)}` : join(dir, 'control.sock'));

type Request = { cmd: string } & Record<string, unknown>;
type Reply = { ok: true } & Record<string, unknown>;

/** One request to the running computer: a line of JSON each way. */
function ask(dir: string, request: Request): Promise<Reply> {
  return new Promise((resolvePromise, reject) => {
    const socket = connect(controlPath(dir));
    let text = '';
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on('data', (chunk: string) => {
      text += chunk;
    });
    socket.on('end', () => {
      try {
        const reply = JSON.parse(text) as { ok?: boolean; error?: string } & Record<string, unknown>;
        if (reply.ok) resolvePromise(reply as Reply);
        else reject(new Error(reply.error ?? 'the home computer refused'));
      } catch {
        reject(new Error('the home computer sent an answer that does not read'));
      }
    });
    socket.on('error', (e: NodeJS.ErrnoException) => {
      reject(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? new Error(`no home computer is running for ${dir}; start one with: keepwell-home run`) : e);
    });
  });
}

async function answer(computer: HomeComputer, request: Request): Promise<Record<string, unknown>> {
  const { host } = computer;
  switch (request.cmd) {
    case 'status':
      return { urls: computer.urls, port: computer.port, relay: computer.relayState(), partner: computer.partnerState(), devices: (await host.devices()).length };
    case 'invite':
      return { invite: await computer.invite({ private: request.private === true, partner: request.partner === true }) };
    case 'devices':
      return { devices: await host.devices() };
    case 'remove': {
      const prefix = String(request.id ?? '');
      const matches = (await host.devices()).filter((d) => prefix !== '' && d.id.startsWith(prefix));
      if (matches.length !== 1) throw new Error(matches.length === 0 ? `no paired device has an id starting ${prefix}` : `${matches.length} devices have an id starting ${prefix}; give more of it`);
      const [device] = matches;
      if (!device) throw new Error('no such device');
      await host.removeDevice(device.id);
      return { removed: device };
    }
    case 'join':
      await computer.joinPartner(String(request.invite ?? ''));
      return {};
    case 'signin-url':
      return { url: await computer.signInUrl(typeof request.redirect === 'string' ? request.redirect : undefined) };
    case 'signin-finish':
      await computer.finishSignIn(String(request.url ?? ''));
      return {};
    case 'signout':
      await computer.signOut();
      return {};
    default:
      throw new Error(`unknown command ${request.cmd}`);
  }
}

/** Serves commands on `path`; rejects when another home computer already does, and clears a socket a crash left behind. */
async function listenForCommands(path: string, computer: HomeComputer): Promise<Server> {
  const server = createServer({ allowHalfOpen: true }, (socket: Socket) => {
    let text = '';
    socket.setEncoding('utf8');
    socket.on('error', () => undefined);
    socket.on('data', (chunk: string) => {
      text += chunk;
      if (!text.includes('\n')) return;
      socket.removeAllListeners('data');
      void (async () => {
        try {
          socket.end(JSON.stringify({ ok: true, ...(await answer(computer, JSON.parse(text) as Request)) }));
        } catch (e) {
          socket.end(JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }));
        }
      })();
    });
  });
  const listen = () =>
    new Promise<void>((resolvePromise, reject) => {
      server.once('error', reject);
      server.listen(path, () => {
        server.removeListener('error', reject);
        // The folder is the user's alone already; the socket says so itself for a folder whose mode could not be set.
        if (platform() !== 'win32') chmodSync(path, 0o600);
        resolvePromise();
      });
    });
  try {
    await listen();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
    const alive = await new Promise<boolean>((done) => {
      const probe = connect(path);
      probe.on('connect', () => {
        probe.destroy();
        done(true);
      });
      probe.on('error', () => done(false));
    });
    if (alive) throw new Error('a home computer is already running for this folder');
    await rm(path, { force: true });
    await listen();
  }
  return server;
}

async function run(args: Args): Promise<void> {
  const dir = dirOf(args);
  const say = (line: string) => console.log(line);
  const port = args.flags.has('port') ? Number(args.flags.get('port')) : undefined;
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new Error('--port is a number from 0 to 65535');
  const relay = args.flags.has('no-relay')
    ? (false as const)
    : { ...(args.flags.has('origin') ? { origin: String(args.flags.get('origin')) } : {}), ...(args.flags.has('client-id') ? { clientId: String(args.flags.get('client-id')) } : {}) };
  const computer = await startHomeComputer({
    dir,
    ...(port === undefined ? {} : { port }),
    ...(args.flags.has('listen') ? { hostname: String(args.flags.get('listen')) } : {}),
    advertise: !args.flags.has('no-advertise'),
    relay,
    log: say,
  });
  let control: Server;
  try {
    control = await listenForCommands(controlPath(dir), computer);
  } catch (e) {
    await computer.close();
    throw e;
  }
  say(`Home computer running. Folder: ${dir}`);
  say(`Port: ${computer.port}`);
  say(computer.urls.length > 0 ? `On the home network: ${computer.urls.join(', ')}` : 'No network address yet; devices find this computer once it is on a network.');
  if (computer.relayState() === 'signed-out') say('Away from home: not yet. Run "keepwell-home signin" once to let devices reach this computer through the Tiamat relay.');
  say('Pair a device with: keepwell-home invite');
  await new Promise<void>((done) => {
    const stop = () => done();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  control.close();
  await computer.close();
  say('Home computer stopped.');
}

/** Waits for the browser to come back to a loopback address, or for the person to paste the address it tried to open. */
async function signIn(dir: string): Promise<void> {
  let land: (url: string) => void = () => undefined;
  const landed = new Promise<string>((done) => {
    land = done;
  });
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/oauth/callback') {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Signed in. You can close this page and go back to the terminal.');
    land(`${redirect}${url.search}`);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const redirect = `http://127.0.0.1:${(server.address() as { port: number }).port}/oauth/callback`;
  const lines = createInterface({ input: process.stdin });
  const pasted = new Promise<string>((done) => {
    lines.on('line', (line) => {
      const text = line.trim();
      if (/^https?:\/\//.test(text)) done(text);
    });
  });
  try {
    const { url } = await ask(dir, { cmd: 'signin-url', redirect });
    console.log('Open this page in a browser and sign in to Tiamat:\n');
    console.log(`  ${String(url)}\n`);
    console.log("If the browser is on another computer, it ends on a page that does not load. Copy that page's address from the address bar, paste it here and press Enter.");
    await ask(dir, { cmd: 'signin-finish', url: await Promise.race([landed, pasted]) });
    console.log('Signed in. Devices can now reach this computer away from home.');
  } finally {
    lines.close();
    server.close();
  }
}

/** A service definition for this platform that runs `run` for `dir` at login and restarts it when it stops. */
function serviceDefinition(dir: string): string {
  const node = process.execPath;
  const script = fileURLToPath(import.meta.url);
  if (platform() === 'darwin') {
    const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const strings = [node, script, 'run', '--dir', dir].map((s) => `    <string>${xml(s)}</string>`).join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Save as ~/Library/LaunchAgents/com.trytiamat.keepwell-home.plist, then: launchctl load -w ~/Library/LaunchAgents/com.trytiamat.keepwell-home.plist -->
<plist version="1.0">
<dict>
  <key>Label</key><string>com.trytiamat.keepwell-home</string>
  <key>ProgramArguments</key>
  <array>
${strings}
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(join(dir, 'home.log'))}</string>
  <key>StandardErrorPath</key><string>${xml(join(dir, 'home.log'))}</string>
</dict>
</plist>
`;
  }
  if (platform() === 'win32') {
    return `schtasks /Create /TN "keepwell-home" /SC ONLOGON /RL LIMITED /TR "\\"${node}\\" \\"${script}\\" run --dir \\"${dir}\\""\n`;
  }
  // systemd's own escapes: a doubled percent and dollar sign, and a backslash before a quote or a backslash.
  const quoted = [node, script, 'run', '--dir', dir].map((s) => `"${s.replace(/(["\\])/g, '\\$1').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`).join(' ');
  return `# Save as ~/.config/systemd/user/keepwell-home.service, then: systemctl --user enable --now keepwell-home
# To keep it running while nobody is logged in: loginctl enable-linger
[Unit]
Description=keepwell home computer
After=network-online.target

[Service]
ExecStart=${quoted}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`;
}

async function main(argv: readonly string[]): Promise<void> {
  const args = parse(argv);
  const dir = dirOf(args);
  switch (args.command) {
    case 'run':
      return run(args);
    case 'status': {
      const s = await ask(dir, { cmd: 'status' });
      const urls = s.urls as string[];
      console.log(`On the home network: ${urls.length > 0 ? urls.join(', ') : 'no address'}`);
      console.log(`Away from home (Tiamat relay): ${String(s.relay)}`);
      console.log(`Partner computer: ${String(s.partner)}`);
      console.log(`Paired: ${String(s.devices)}`);
      return;
    }
    case 'invite': {
      const { invite } = await ask(dir, { cmd: 'invite', private: args.flags.has('private'), partner: args.flags.has('partner') });
      console.log(String(invite));
      console.error(args.flags.has('partner') ? 'Good once, for ten minutes. On the second computer: keepwell-home join <this invite>' : 'Good once, for ten minutes. Paste it into the app on the device, and keep it to yourself: it lets one device in.');
      return;
    }
    case 'devices': {
      const { devices } = (await ask(dir, { cmd: 'devices' })) as unknown as { devices: { id: string; name: string; pairedAt: number; private?: boolean; partner?: boolean }[] };
      if (devices.length === 0) console.log('No devices are paired.');
      for (const d of devices) console.log(`${d.id.slice(0, 12)}  ${new Date(d.pairedAt).toISOString().slice(0, 10)}  ${d.partner ? 'partner computer' : d.private ? 'device (private)' : 'device'}  ${d.name}`);
      return;
    }
    case 'remove': {
      if (!args.rest[0]) throw new Error('give the start of the id, as "keepwell-home devices" lists it');
      const { removed } = (await ask(dir, { cmd: 'remove', id: args.rest[0] })) as unknown as { removed: { name: string; partner?: boolean } };
      console.log(removed.partner ? `Removed the partner computer ${removed.name}. This computer now has a new key, which the removed one does not hold; devices follow by themselves.` : `Removed ${removed.name}.`);
      return;
    }
    case 'join':
      if (!args.rest[0]) throw new Error('give the partner invite from the first computer: keepwell-home invite --partner');
      await ask(dir, { cmd: 'join', invite: args.rest[0] });
      console.log('This computer is now a partner and is copying the files.');
      return;
    case 'signin':
      return signIn(dir);
    case 'signout':
      await ask(dir, { cmd: 'signout' });
      console.log('Signed out of Tiamat. Devices still reach this computer on the home network.');
      return;
    case 'service':
      process.stdout.write(serviceDefinition(dir));
      return;
    default:
      process.stdout.write(USAGE);
      if (args.command !== 'help') process.exitCode = 2;
  }
}

main(process.argv.slice(2)).then(
  () => {
    // Listeners such as the terminal's keep a finished command alive; a home computer that was told to stop is done.
    if (process.exitCode === undefined) process.exitCode = 0;
    process.exit();
  },
  (e: unknown) => {
    console.error(`keepwell-home: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(e instanceof UsageError ? 2 : 1);
  },
);
