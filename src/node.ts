/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/// <reference types="node" />
/**
 * The parts for Node: a home computer's files in a folder on disk and its listener for the home network, and a
 * server's check of who signed in. Imported from
 * `@jojos-creations/keepwell/node`, so browser bundles of the main entry never pull in Node modules.
 * @packageDocumentation
 */
import { mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import writeFileAtomic from 'write-file-atomic';
import { hex, sha256, utf8 } from './bytes.js';
import { contentRev, type HomeFiles, type HomeHost } from './homeHost.js';
import { homeLanServer, type HomeListenerLimits } from './homeLanServer.js';
import { advertiseHome, type HomeAdvertisement, type LanTransport } from './homeLan.js';
import type { SyncNearbyAddress, SyncNearbyShare } from './nearby.js';
import { SyncError, type SyncRemoteEntry } from './types.js';

export { advertiseHome, bonjourTransport, findHomes, homeTag } from './homeLan.js';
export { fileKv, startHomeComputer } from './homeComputer.js';
export { HOME_LISTENER_DEFAULTS } from './homeLanServer.js';
export type { HomeListenerLimits } from './homeLanServer.js';
export type { HomeComputer, HomeComputerOptions } from './homeComputer.js';
export { verifyIdToken } from './identity.js';
export type { VerifyIdTokenOptions } from './identity.js';
export type { SyncIdentity, SyncIdentityProvider } from './types.js';
export type { HomeAdvertiseOptions, HomeAdvertisement, HomeFinder, LanRecord, LanSighting, LanTransport, PairingHome } from './homeLan.js';
export type { SyncNearbyAddress, SyncNearbyAnswer, SyncNearbyShare } from './nearby.js';

const META = '.meta.json';
const DATA = '.bin';

interface Meta {
  name: string;
  rev: string;
  modifiedAt: number;
}

/**
 * {@link HomeFiles} in a folder on disk. Each file is stored under the SHA-256 of its name in hex, with a small sidecar
 * that holds its name, revision and time, so any name survives any file system.
 * @public
 */
export function folderFiles(dir: string): HomeFiles {
  // A hash of the name, so case, length and characters a file system refuses never matter; the sidecar keeps the name.
  const base = async (name: string) => {
    if (name === '') throw new SyncError('http', 'a file needs a name');
    return join(dir, hex(await sha256(utf8(name))));
  };
  const readMeta = async (name: string): Promise<Meta | null> => {
    try {
      return JSON.parse(await readFile((await base(name)) + META, 'utf8')) as Meta;
    } catch {
      return null;
    }
  };
  // A crash must never leave a half-written file under the real name.
  const replace = (path: string, data: Uint8Array | string) => writeFileAtomic(path, typeof data === 'string' ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  return {
    async list() {
      await mkdir(dir, { recursive: true });
      const out: SyncRemoteEntry[] = [];
      for (const entry of await readdir(dir)) {
        if (!entry.endsWith(META)) continue;
        try {
          const m = JSON.parse(await readFile(join(dir, entry), 'utf8')) as Meta;
          out.push({ name: m.name, rev: m.rev, modifiedAt: m.modifiedAt });
        } catch {
          // A sidecar mid-rename or damaged: the file is listed again once it is whole.
        }
      }
      return out;
    },
    async read(name) {
      const m = await readMeta(name);
      if (!m) return null;
      try {
        return { name, rev: m.rev, modifiedAt: m.modifiedAt, bytes: new Uint8Array(await readFile((await base(name)) + DATA)) };
      } catch {
        return null;
      }
    },
    async readRange(name, start, end) {
      if (!(await readMeta(name))) return null;
      let handle: Awaited<ReturnType<typeof open>>;
      try {
        handle = await open((await base(name)) + DATA, 'r');
      } catch {
        return null;
      }
      try {
        const size = (await handle.stat()).size;
        const to = Math.min(end, size);
        const out = new Uint8Array(Math.max(0, to - start));
        if (out.length > 0) await handle.read(out, 0, out.length, start);
        return out;
      } finally {
        await handle.close();
      }
    },
    async stat(name) {
      const m = await readMeta(name);
      if (!m) return null;
      try {
        return { rev: m.rev, modifiedAt: m.modifiedAt, size: (await stat((await base(name)) + DATA)).size };
      } catch {
        return null;
      }
    },
    async write(name, bytes, ifRev, modifiedAt) {
      await mkdir(dir, { recursive: true });
      const current = await readMeta(name);
      if ((current?.rev ?? null) !== ifRev) throw new SyncError('conflict', `${name} changed on another device`);
      const rev = await contentRev(bytes, modifiedAt);
      // Data before the sidecar: a crash between them leaves the old revision pointing at new bytes only until the next write.
      const path = await base(name);
      await replace(path + DATA, bytes);
      await replace(path + META, JSON.stringify({ name, rev, modifiedAt } satisfies Meta));
      return rev;
    },
    async remove(name) {
      const path = await base(name);
      await rm(path + META, { force: true });
      await rm(path + DATA, { force: true });
    },
  };
}

/**
 * Options for {@link serveHomeOnLan}.
 * @public
 */
export interface HomeLanOptions {
  /** The port to listen on. Default 47100. */
  readonly port?: number;
  /** The address to listen on. Default every interface, so phones on the home network can reach it. */
  readonly hostname?: string;
  /**
   * Also announces this computer on the home network (mDNS), so its paired devices find it again when its address
   * changes: `true` uses the optional package `bonjour-service`, or give the {@link LanTransport} to announce with. The
   * announcement carries only a value from the computer's key and the port; see {@link advertiseHome}. Default off.
   */
  readonly advertise?: boolean | LanTransport;
  /** What a connection may cost before and while it is trusted; each field not given takes {@link HOME_LISTENER_DEFAULTS}. */
  readonly limits?: HomeListenerLimits;
}

/**
 * Answers sealed requests from devices on the home network over plain HTTP. Plain HTTP is safe here because every
 * request and answer is sealed end to end; the listener refuses anything that is not a sealed request for this host.
 * Anyone who reaches the port can connect, so the listener reads only the first bytes of a request before checking
 * that it names a paired device, and holds to `limits` on connections, bytes and time; a connection over any of
 * them is closed, never left to grow.
 * Resolves the server and the addresses to put in an invite, and the announcement when `advertise` is set.
 * @public
 */
export async function serveHomeOnLan(host: HomeHost, { port = 47100, hostname, advertise = false, limits }: HomeLanOptions = {}): Promise<{ readonly server: Server; readonly urls: string[]; readonly advertisement?: HomeAdvertisement }> {
  const server = homeLanServer(host, limits);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, hostname, () => resolve());
  });
  const address = server.address();
  const actual = typeof address === 'object' && address ? address.port : port;
  const urls: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.internal) continue;
      urls.push(a.family === 'IPv6' ? `http://[${a.address}]:${actual}` : `http://${a.address}:${actual}`);
    }
  }
  // IPv4 first: phones reach a home computer's IPv4 address more reliably than a link-local IPv6 one.
  urls.sort((a, b) => Number(a.includes('[')) - Number(b.includes('[')));
  if (!advertise) return { server, urls };
  try {
    const advertisement = await advertiseHome(host, { port: actual, ...(advertise === true ? {} : { transport: advertise }) });
    server.once('close', () => advertisement.stop());
    return { server, urls, advertisement };
  } catch (error) {
    // The listener is useless to a caller who is told the call failed, and would hold the port.
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }
}


/**
 * Options for {@link serveNearbyOnLan}.
 * @public
 */
export interface NearbyLanOptions {
  /** The port to listen on. Default 0, any free port. */
  readonly port?: number;
  /** The IP address to listen on, which is then the only one in the link. Default every interface. */
  readonly hostname?: string;
}

/**
 * Answers a {@link SyncNearbyShare}'s requests on the local network over plain HTTP, which is safe because every
 * object is sealed under the file key and the objects that choose what is read are signed. Resolves the server, the
 * addresses it answers at, IPv4 first, and the QR link that names them. Close the server when the QR code is no
 * longer shown.
 * @public
 */
export async function serveNearbyOnLan(nearby: SyncNearbyShare, { port = 0, hostname }: NearbyLanOptions = {}): Promise<{ readonly server: Server; readonly addresses: SyncNearbyAddress[]; readonly link: string }> {
  const server = createServer((req, res) => {
    const auth = req.headers.authorization ?? null;
    void nearby
      .answer(req.method ?? '', (req.url ?? '').split('?')[0] ?? '', auth)
      .then((a) => res.writeHead(a.status, a.headers).end(a.body ? Buffer.from(a.body) : undefined));
    // A request body is never read; draining it lets the connection be reused.
    req.resume();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, hostname, () => resolve());
  });
  const bound = server.address();
  const actual = typeof bound === 'object' && bound ? bound.port : port;
  const addresses: SyncNearbyAddress[] = [];
  if (hostname !== undefined && hostname !== '0.0.0.0' && hostname !== '::') addresses.push({ address: hostname, port: actual });
  else
    for (const list of Object.values(networkInterfaces())) {
      for (const a of list ?? []) {
        // A link-local IPv6 address names no route without a zone, which a URL cannot carry.
        if (!a.internal && !/^fe80:/i.test(a.address)) addresses.push({ address: a.address, port: actual });
      }
    }
  addresses.sort((a, b) => Number(a.address.includes(':')) - Number(b.address.includes(':')));
  try {
    if (addresses.length === 0) throw new SyncError('http', 'this device has no address on a local network');
    return { server, addresses, link: nearby.link(addresses) };
  } catch (error) {
    // A caller told the call failed has no server to close, and it would go on serving the share.
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  }
}
