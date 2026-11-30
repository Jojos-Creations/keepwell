/**
 * A desktop for the native ports' interop tests: a fake Tiamat account server on a local port, and a TypeScript
 * keepwell device signed in to it, driven over `/control/*`. Prints `READY <origin>` once listening.
 */
import { createServer, type IncomingMessage } from 'node:http';
import { createSync, linkedDevices, memoryKeyStore, tiamat } from '../../src/index.js';
import type { SyncKv } from '../../src/index.js';
import { hkdf } from '../../src/bytes.js';
import { tiamatServer } from '../tiamatServer.js';

const folder = process.argv[2] ?? 'player';
const keyInfo = process.argv[3] ?? 'tiamat-player user-state stream v1';

const body = async (req: IncomingMessage): Promise<Buffer> => {
  const parts: Buffer[] = [];
  for await (const p of req) parts.push(p as Buffer);
  return Buffer.concat(parts);
};
const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

const http = createServer();
await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
const address = http.address();
if (address === null || typeof address === 'string') throw new Error('no port');
const origin = `http://127.0.0.1:${address.port}`;
const server = tiamatServer({ origin });
const sync = createSync({ provider: tiamat({ clientId: 'desktop', folder, origin, fetch: server.fetch }), kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: server.fetch });
const state = new URL(await sync.signInUrl()).searchParams.get('state');
await sync.finishSignIn(`https://app.example/cb?code=c&state=${state}`);
await sync.setUpAccountKey('Desktop');
const streamKey = async () => hkdf(await sync.accountKey(), keyInfo);

const control: Record<string, (input: Record<string, unknown>) => Promise<unknown>> = {
  approve: async ({ code }) => sync.approvePairing(String(code)),
  joinCode: async () => linkedDevices(sync, { origin, fetch: server.fetch }).code(),
  invite: async () => linkedDevices(sync, { origin, fetch: server.fetch }).invite(),
  checkInvite: async () => sync.checkInvite(),
  keyId: async () => ({ keyId: Buffer.from((await hkdf(await sync.accountKey(), 'keepwell account v1 id')).slice(0, 16)).toString('hex') }),
  devices: async () => sync.devices(),
  append: async ({ stream, content }) => {
    const chunks = await sync.appendChunks(String(stream), [Buffer.from(String(content), 'base64')], { key: await streamKey() });
    return chunks;
  },
  read: async ({ stream }) => {
    const chunks = await sync.listChunks(String(stream));
    const contents = await sync.readChunks(chunks, { key: await streamKey() });
    return chunks.map((c, i) => ({ device: c.device, content: contents[i] ? Buffer.from(contents[i] as Uint8Array).toString('base64') : null }));
  },
  stop: async () => {
    setTimeout(() => process.exit(0), 10);
    return {};
  },
};

http.on('request', async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', origin);
    const bytes = await body(req);
    if (url.pathname.startsWith('/control/')) {
      const run = control[url.pathname.slice('/control/'.length)];
      if (!run) return void res.writeHead(404).end();
      const out = await run(bytes.length ? JSON.parse(bytes.toString('utf8')) : {});
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      return;
    }
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    const method = req.method ?? 'GET';
    // The fake reads a batch body as text and a PUT body as bytes, as fetch would hand them over.
    const init: RequestInit = { method, headers, ...(method === 'POST' ? { body: bytes.toString('utf8') } : method === 'PUT' ? { body: new Uint8Array(bytes) } : {}) };
    const answer = await server.fetch(`${origin}${req.url}`, init);
    const out: Record<string, string> = {};
    answer.headers.forEach((v, k) => {
      out[k] = v;
    });
    res.writeHead(answer.status, out).end(Buffer.from(await answer.arrayBuffer()));
  } catch (e) {
    res.writeHead(500).end(String((e as Error).stack ?? e));
  }
});

console.log(`READY ${origin}`);
