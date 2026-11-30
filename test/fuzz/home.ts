/** A home computer in memory, and a device paired with it, for the home channel targets. */
import { createHomeHost, type HomeFiles, type HomeHost } from '../../src/homeHost.js';
import { contentRev, readHomeInvite } from '../../src/homeHost.js';
import { type HomeKeyPair, type HomeSessionKey, importHomeKeyPair, newHomeKeyPair, sealRequest } from '../../src/homeChannel.js';
import { b64url, fromB64url, utf8 } from '../../src/bytes.js';
import { SyncError, type SyncKv } from '../../src/types.js';

/** A fixed clock, so session keys never age and every request is on time. */
export const NOW = 1_767_225_600_000;

export function memoryKv(from: Map<string, string> = new Map()): SyncKv & { readonly map: Map<string, string> } {
  const map = new Map(from);
  return { map, get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
}

export function memoryFiles(): HomeFiles {
  const held = new Map<string, { bytes: Uint8Array; rev: string; modifiedAt: number }>();
  return {
    list: async () => [...held].map(([name, f]) => ({ name, rev: f.rev, modifiedAt: f.modifiedAt })),
    read: async (name) => {
      const f = held.get(name);
      return f ? { name, ...f } : null;
    },
    readRange: async (name, start, end) => held.get(name)?.bytes.slice(start, end) ?? null,
    async write(name, bytes, ifRev, modifiedAt) {
      if ((held.get(name)?.rev ?? null) !== ifRev) throw new SyncError('conflict', `${name} changed`);
      const rev = await contentRev(bytes, modifiedAt);
      held.set(name, { bytes, rev, modifiedAt });
      return rev;
    },
    remove: async (name) => void held.delete(name),
  };
}

export interface Paired {
  readonly kv: Map<string, string>;
  readonly device: HomeKeyPair;
  readonly homeKey: Uint8Array<ArrayBuffer>;
}

/**
 * A home computer's stored state with one device paired, to start a fresh computer from for each input. Keys are
 * random, so seeds sealed in one process open in another only if both use the same state: the fuzz runner names a
 * file in `KEEPWELL_FUZZ_STATE` that the first process writes and the rest read.
 */
export async function pairedState(): Promise<Paired> {
  const file = process.env.KEEPWELL_FUZZ_STATE;
  if (file) {
    const { readFile, writeFile } = await import('node:fs/promises');
    const kept = await readFile(file, 'utf8').then((t) => JSON.parse(t) as { kv: [string, string][]; pkcs8: string; pub: string; home: string }, () => null);
    if (kept) return { kv: new Map(kept.kv), device: await importHomeKeyPair(fromB64url(kept.pkcs8), fromB64url(kept.pub)), homeKey: fromB64url(kept.home) };
    const made = await newPairedState();
    await writeFile(file, JSON.stringify({ kv: [...made.kv], pkcs8: b64url(made.device.pkcs8), pub: b64url(made.device.publicKey), home: b64url(made.homeKey) }));
    return made;
  }
  return newPairedState();
}

async function newPairedState(): Promise<Paired & { readonly device: { readonly pkcs8: Uint8Array } }> {
  const kv = memoryKv();
  const host = createHomeHost({ files: memoryFiles(), kv, now: () => NOW });
  const invite = readHomeInvite(await host.invite({ urls: ['http://192.168.1.20:47100'] }));
  const homeKey = fromB64url(invite.home);
  const device = await newHomeKeyPair();
  const session = await hello(host, device, homeKey);
  const request = await sealRequest(device, homeKey, utf8(JSON.stringify({ op: 'pair', secret: invite.secret, deviceName: 'Fuzz' })), NOW, { session });
  const answer = JSON.parse(new TextDecoder().decode(await request.open((await host.handle(request.bytes))!))) as { ok?: boolean };
  if (answer.ok !== true) throw new Error(`pairing the fuzz device failed: ${JSON.stringify(answer)}`);
  return { kv: kv.map, device, homeKey };
}

/** The session key a hello hands back. */
export async function hello(host: HomeHost, device: HomeKeyPair, homeKey: Uint8Array<ArrayBuffer>): Promise<HomeSessionKey> {
  let session: HomeSessionKey | undefined;
  const request = await sealRequest(device, homeKey, new Uint8Array(), NOW, { onSession: (s) => void (session = s) });
  await request.open((await host.handle(request.bytes))!);
  if (!session) throw new Error('the hello carried no session key');
  return session;
}
