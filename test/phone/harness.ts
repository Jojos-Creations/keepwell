/**
 * The real-phone test page: runs keepwell unchanged inside a web view and reports whether its encryption runs there
 * and how long a phone-to-phone sync pass takes. Two phones are modelled in one page, each a home host over files in
 * memory, joined as partners through a fetch that hands requests straight to the other host.
 */
import { createHomeHost, createSync, home } from '../../src/index.js';
import type { HomeFiles, HomeHost, SyncKv, SyncRemoteFile } from '../../src/index.js';
import { sealBody, sealKeysOf, openBody } from '../../src/sealed.js';
import { SyncError } from '../../src/types.js';

interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail?: string;
}

interface Timing {
  readonly name: string;
  readonly ms: number;
  readonly detail?: string;
}

/** What the page hands back to the app that embeds it. */
export interface PhoneTestReport {
  readonly userAgent: string;
  readonly origin: string;
  readonly secureContext: boolean;
  readonly checks: Check[];
  readonly timings: Timing[];
  readonly error?: string;
}

const now = (): number => performance.now();

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

function memoryFiles(): HomeFiles {
  const files = new Map<string, { rev: string; modifiedAt: number; bytes: Uint8Array }>();
  let next = 1;
  const fileOf = (name: string): SyncRemoteFile | null => {
    const f = files.get(name);
    return f ? { name, rev: f.rev, modifiedAt: f.modifiedAt, bytes: f.bytes.slice() } : null;
  };
  return {
    list: async () => [...files].map(([name, f]) => ({ name, rev: f.rev, modifiedAt: f.modifiedAt, size: f.bytes.length })),
    read: async (name) => fileOf(name),
    readRange: async (name, start, end) => files.get(name)?.bytes.slice(start, end) ?? null,
    async write(name, bytes, ifRev, modifiedAt) {
      if ((files.get(name)?.rev ?? null) !== ifRev) throw new SyncError('conflict', `${name} changed on another device`);
      const rev = `r${next++}`;
      files.set(name, { rev, modifiedAt, bytes: bytes.slice() });
      return rev;
    },
    remove: async (name) => void files.delete(name),
  };
}

/** A fetch that delivers a request for one of `hosts` to that host, as its listener would. */
function inPageNetwork(hosts: Map<string, HomeHost>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const host = hosts.get(url.origin);
    if (!host || url.pathname !== '/keepwell-home') return new Response(null, { status: 404 });
    const body = init?.body;
    const bytes = body instanceof Uint8Array ? body : new Uint8Array(await new Response(body ?? null).arrayBuffer());
    const answer = await host.handle(bytes);
    return answer ? new Response(answer.slice(), { status: 200 }) : new Response(null, { status: 400 });
  }) as typeof fetch;
}

async function check(checks: Check[], name: string, run: () => Promise<string | undefined>): Promise<boolean> {
  try {
    const detail = await run();
    checks.push(detail === undefined ? { name, ok: true } : { name, ok: true, detail });
    return true;
  } catch (error) {
    checks.push({ name, ok: false, detail: error instanceof Error ? `${error.name}: ${error.message}` : String(error) });
    return false;
  }
}

async function timed(timings: Timing[], name: string, run: () => Promise<string | undefined>): Promise<void> {
  const start = now();
  const detail = await run();
  const ms = Math.round((now() - start) * 10) / 10;
  timings.push(detail === undefined ? { name, ms } : { name, ms, detail });
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  // getRandomValues refuses more than 65536 bytes a call.
  for (let at = 0; at < length; at += 65536) crypto.getRandomValues(out.subarray(at, Math.min(length, at + 65536)));
  return out;
}

async function primitives(checks: Check[]): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle;
  if (!(await check(checks, 'crypto.subtle is present', async () => (subtle ? undefined : Promise.reject(new Error('crypto.subtle is undefined'))))))
    return false;
  const results = await Promise.all([
    check(checks, 'X25519 key agreement', async () => {
      const a = (await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
      const b = (await subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
      const ab = new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: b.publicKey }, a.privateKey, 256));
      const ba = new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: a.publicKey }, b.privateKey, 256));
      if (ab.some((v, i) => v !== ba[i])) throw new Error('the two sides derived different secrets');
      await subtle.exportKey('pkcs8', a.privateKey);
      return undefined;
    }),
    check(checks, 'AES-256-GCM', async () => {
      const key = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      const iv = randomBytes(12);
      const sealed = await subtle.encrypt({ name: 'AES-GCM', iv }, key, randomBytes(64));
      await subtle.decrypt({ name: 'AES-GCM', iv }, key, sealed);
      return undefined;
    }),
    check(checks, 'HKDF-SHA-256', async () => {
      const key = await subtle.importKey('raw', randomBytes(32), 'HKDF', false, ['deriveBits']);
      await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: new Uint8Array(4) }, key, 256);
      return undefined;
    }),
    check(checks, 'HMAC-SHA-256', async () => {
      const key = await subtle.importKey('raw', randomBytes(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
      const mac = await subtle.sign('HMAC', key, randomBytes(64));
      if (mac.byteLength !== 32) throw new Error('unexpected MAC length');
      return undefined;
    }),
    check(checks, 'Ed25519 signing', async () => {
      const pair = (await subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify'])) as CryptoKeyPair;
      const data = randomBytes(64);
      const signature = await subtle.sign('Ed25519', pair.privateKey, data);
      if (!(await subtle.verify('Ed25519', pair.publicKey, signature, data))) throw new Error('the signature did not verify');
      return undefined;
    }),
    check(checks, 'ECDSA P-256 signing', async () => {
      const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
      const data = randomBytes(64);
      const signature = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, data);
      if (!(await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pair.publicKey, signature, data))) throw new Error('the signature did not verify');
      return undefined;
    }),
  ]);
  // The two signing checks inform the device signing key choice; keepwell itself needs only the first four today.
  return results.slice(0, 4).every(Boolean);
}

async function sealingTimes(timings: Timing[]): Promise<void> {
  const keys = await sealKeysOf(randomBytes(32));
  for (const [label, size] of [
    ['1 KB', 1024],
    ['100 KB', 100 * 1024],
    ['1 MB', 1024 * 1024],
    ['4 MB', 4 * 1024 * 1024],
  ] as const) {
    const plain = randomBytes(size);
    let sealed = new Uint8Array(0);
    await timed(timings, `seal one ${label} file under the account key`, async () => {
      sealed = await sealBody(keys, 'docs/file', plain, 1);
      return undefined;
    });
    await timed(timings, `open one ${label} file under the account key`, async () => {
      if (!(await openBody(keys, 'docs/file', sealed, 1))) throw new Error('the sealed file did not open');
      return undefined;
    });
  }
}

/** Throws unless the two hold the same names with the same bytes; resolves how many files that is. */
async function sameFiles(a: HomeFiles, b: HomeFiles): Promise<string> {
  const [onA, onB] = await Promise.all([a.list(), b.list()]);
  if (onA.length === 0) throw new Error('phone A holds no files');
  if (onA.length !== onB.length) throw new Error(`phone A holds ${onA.length} files and phone B holds ${onB.length}`);
  for (const { name } of onA) {
    const [fa, fb] = await Promise.all([a.read(name), b.read(name)]);
    if (!fa || !fb || fa.bytes.length !== fb.bytes.length || fa.bytes.some((v, at) => v !== fb.bytes[at])) throw new Error(`${name} differs`);
  }
  return `${onA.length} files`;
}

async function syncPass(checks: Check[], timings: Timing[]): Promise<void> {
  const hosts = new Map<string, HomeHost>();
  const net = inPageNetwork(hosts);
  const phone = (origin: string) => {
    const files = memoryFiles();
    const host = createHomeHost({ files, kv: memoryKv() });
    host.setAddresses([origin]);
    hosts.set(origin, host);
    return { host, files, origin };
  };
  const a = phone('http://phone-a.invalid');
  const b = phone('http://phone-b.invalid');

  const app = createSync({ provider: home({ fetch: net, direct: false }), kv: memoryKv(), redirectUri: 'https://app.invalid/cb' });
  await timed(timings, 'pair the app with phone A', async () => {
    await app.signInWithCode(await a.host.invite({ urls: [a.origin] }));
    return undefined;
  });

  const small = 200;
  const smallBytes = 2 * 1024;
  await timed(timings, `write ${small} files of 2 KB to phone A through the sealed channel`, async () => {
    for (let i = 0; i < small; i++) await app.push({ name: `lists/item-${i}`, bytes: randomBytes(smallBytes) });
    return undefined;
  });
  const large = 20;
  const largeBytes = 256 * 1024;
  await timed(timings, `write ${large} files of 256 KB to phone A through the sealed channel`, async () => {
    for (let i = 0; i < large; i++) await app.push({ name: `photos/photo-${i}`, bytes: randomBytes(largeBytes) });
    return undefined;
  });

  await timed(timings, 'join phone B to phone A as a partner', async () => {
    await b.host.joinPartner(await a.host.invite({ urls: [a.origin], partner: true }), { fetch: net, direct: false, name: 'Phone B' });
    return undefined;
  });
  const mirror = await b.host.mirror({ fetch: net, direct: false, watchMs: 60_000 });
  try {
    const total = small * smallBytes + large * largeBytes;
    await timed(timings, 'first sync pass, phone A to phone B', async () => {
      await mirror.sync();
      return `${small + large} files, ${(total / 1024 / 1024).toFixed(1)} MB`;
    });
    await check(checks, 'both phones hold the same files after the first pass', () => sameFiles(a.files, b.files));
    await timed(timings, 'second sync pass with nothing changed', async () => {
      await mirror.sync();
      return undefined;
    });
    const before = new Map((await a.files.list()).map((f) => [f.name, f.rev]));
    for (let i = 0; i < 20; i++) await app.push({ name: `lists/item-${i}`, bytes: randomBytes(smallBytes) });
    await check(checks, 'the 20 changes reached phone A', async () => {
      const changed = (await a.files.list()).filter((f) => before.get(f.name) !== f.rev).length;
      if (changed < 20) throw new Error(`only ${changed} files changed on phone A`);
      return `${changed} files changed`;
    });
    await timed(timings, 'third sync pass after 20 small files changed', async () => {
      await mirror.sync();
      return undefined;
    });
    await check(checks, 'both phones hold the same files after the changes', () => sameFiles(a.files, b.files));
  } finally {
    mirror.stop();
  }
}

/** Runs every check and timing, never throwing: a failure is part of the report. */
export async function runPhoneTest(): Promise<PhoneTestReport> {
  const checks: Check[] = [];
  const timings: Timing[] = [];
  const base = { userAgent: navigator.userAgent, origin: location.origin, secureContext: globalThis.isSecureContext === true };
  try {
    if (!(await primitives(checks))) return { ...base, checks, timings, error: 'keepwell cannot run here: an encryption primitive it needs is missing' };
    await sealingTimes(timings);
    await syncPass(checks, timings);
    return { ...base, checks, timings };
  } catch (error) {
    return { ...base, checks, timings, error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

interface Embedder {
  webkit?: { messageHandlers?: { keepwellTest?: { postMessage(message: string): void } } };
  KeepwellTest?: { report(message: string): void };
  keepwellPhoneTest?: Promise<PhoneTestReport>;
}

if (typeof document !== 'undefined') {
  const embedder = globalThis as unknown as Embedder;
  embedder.keepwellPhoneTest = runPhoneTest().then((report) => {
    const json = JSON.stringify(report, null, 2);
    const out = document.getElementById('report');
    if (out) out.textContent = json;
    document.title = report.error ? 'keepwell phone test: failed' : 'keepwell phone test: done';
    embedder.webkit?.messageHandlers?.keepwellTest?.postMessage(json);
    embedder.KeepwellTest?.report(json);
    return report;
  });
}
