/**
 * keepwell: every request to the account server ends, on a network that holds, cuts and resets connections. The fake
 * account server runs behind Toxiproxy (https://github.com/Shopify/toxiproxy), and each call of the Tiamat provider
 * must settle within a bound, as an answer or an error, never a hang. Run by hand or on a schedule:
 * `npm run check:faults`. It needs a Toxiproxy server (`toxiproxy-server`) at TOXIPROXY_URL, default
 * http://127.0.0.1:8474, and touches no real service.
 */
import { createServer } from 'node:http';
import { refreshTokens } from '../../src/auth.js';
import { tiamat } from '../../src/index.js';
import { tiamatServer } from '../tiamatServer.js';
import { Toxiproxy, type Toxic } from './toxiproxy.js';

const API = process.env.TOXIPROXY_URL ?? 'http://127.0.0.1:8474';
// A call is given this long by the provider and this long again before the test calls it hung.
const TIMEOUT_MS = 1500;
const SETTLE_MS = TIMEOUT_MS + 4000;
const TOKEN_SETTLE_MS = 60_000 + 6000;
const BIG = 300 * 1024;

const SCENARIOS: { name: string; toxic: Toxic }[] = [
  { name: 'an answer held up for longer than the request allows', toxic: { type: 'latency', attributes: { latency: 5000, jitter: 0 } } },
  { name: 'a connection that goes silent', toxic: { type: 'timeout', attributes: { timeout: 0 } } },
  { name: 'a connection reset by the peer', toxic: { type: 'reset_peer', attributes: { timeout: 0 } } },
  { name: 'an answer cut off after 1000 bytes', toxic: { type: 'limit_data', attributes: { bytes: 1000 } } },
  { name: 'an answer trickling at 1 KB a second', toxic: { type: 'bandwidth', attributes: { rate: 1 } } },
];

interface Row {
  scenario: string;
  call: string;
  outcome: 'ok' | 'rejected' | 'HUNG';
  ms: number;
  detail: string;
}
const rows: Row[] = [];

async function timed(scenario: string, call: string, settleMs: number, run: () => Promise<unknown>): Promise<Row> {
  const start = Date.now();
  let hung = false;
  const guard = new Promise<never>((_, reject) =>
    setTimeout(() => {
      hung = true;
      reject(new Error(`still waiting after ${settleMs / 1000} s`));
    }, settleMs).unref(),
  );
  let row: Row;
  try {
    await Promise.race([run(), guard]);
    row = { scenario, call, outcome: 'ok', ms: Date.now() - start, detail: '' };
  } catch (e) {
    row = { scenario, call, outcome: hung ? 'HUNG' : 'rejected', ms: Date.now() - start, detail: e instanceof Error ? `${e.name}: ${e.message.slice(0, 80)}` : String(e) };
  }
  rows.push(row);
  console.log(`${row.outcome === 'HUNG' ? ' HUNG ' : row.outcome === 'ok' ? '  ok  ' : ' fail '} ${scenario}: ${call} (${row.ms} ms)${row.detail ? ` ${row.detail}` : ''}`);
  return row;
}

async function main(): Promise<void> {
  const toxiproxy = new Toxiproxy(API);
  if (!(await toxiproxy.reachable())) {
    console.error(`DID NOT RUN: no Toxiproxy server answers at ${API}. Start one with \`toxiproxy-server\` or set TOXIPROXY_URL.`);
    process.exit(2);
  }
  // The fake account server on a real socket: the proxy needs bytes to cut.
  // The fake checks the origin it is called at; the bridge calls it at its own, whatever port the proxy has.
  const fakeOrigin = 'http://fake.invalid';
  const fake = tiamatServer({ origin: fakeOrigin });
  const http = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const answer = await fake.fetch(`${fakeOrigin}${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, ...(body.length > 0 ? { body } : {}) });
      res.writeHead(answer.status, Object.fromEntries(answer.headers));
      res.end(Buffer.from(await answer.arrayBuffer()));
    });
  });
  // Node closes an idle connection after 5 s, which would end a silent one early and hide a missing time limit.
  http.keepAliveTimeout = 120_000;
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
  const upstream = `127.0.0.1:${(http.address() as { port: number }).port}`;
  const port = await toxiproxy.proxy('keepwell-fault', upstream);
  const origin = `http://127.0.0.1:${port}`;
  const lift = () => toxiproxy.proxy('keepwell-fault', upstream, port);
  const provider = tiamat({ clientId: 'c', origin, fetch: (...a) => fetch(...a), retries: 0, timeoutMs: TIMEOUT_MS });

  const operations = (tag: string): [string, () => Promise<unknown>][] => [
    ['list', () => provider.list('a')],
    ['write', () => provider.write('a', `${tag}-new`, new Uint8Array(2000), null, Date.now())],
    ['read a 300 KB object', () => provider.read('a', 'big')],
    ['delete', () => provider.remove('a', `${tag}-new`)],
  ];

  let failed = 0;
  try {
    await provider.write('a', 'big', new Uint8Array(BIG).map((_, i) => (i * 31) % 251), null, Date.now());
    for (const [call, run] of operations('baseline')) {
      const row = await timed('no fault', call, SETTLE_MS, run);
      if (row.outcome !== 'ok') failed++;
    }
    for (const { name, toxic } of SCENARIOS) {
      await toxiproxy.add('keepwell-fault', toxic);
      const here: Row[] = [];
      for (const [call, run] of operations(name.slice(0, 8))) here.push(await timed(name, call, SETTLE_MS, run));
      await lift();
      failed += here.filter((r) => r.outcome === 'HUNG').length;
      if (!here.some((r) => r.outcome !== 'ok')) {
        console.log(` FAIL ${name}: no call was disturbed, so the fault did not apply and this proved nothing`);
        failed++;
      }
      for (const [call, run] of operations('after')) {
        const row = await timed(`${name}, then the fault is lifted`, call, SETTLE_MS, run);
        if (row.outcome !== 'ok') failed++;
      }
    }
    // The token request has a fixed 60 s limit of its own, so it is the slow one.
    const silent: Toxic = { type: 'timeout', attributes: { timeout: 0 } };
    await toxiproxy.add('keepwell-fault', silent);
    const token = await timed('a connection that goes silent', 'token refresh', TOKEN_SETTLE_MS, () => refreshTokens(fetch, { ...provider.oauth }, { access: '', refresh: 'r', expiresAt: 0 }));
    await lift();
    // Only the client's own time limit may end it: an earlier end would mean something else closed the connection.
    if (token.outcome !== 'rejected' || !token.detail.startsWith('TimeoutError') || token.ms < 59_000) failed++;
  } finally {
    await toxiproxy.remove('keepwell-fault');
    http.close();
    http.closeAllConnections();
  }
  const expected = 4 + SCENARIOS.length * 8 + 1;
  if (rows.length !== expected) {
    console.error(`DID NOT RUN: ${rows.length} calls were timed, not ${expected}`);
    process.exit(2);
  }
  console.log(`\n${rows.length} calls timed, ${rows.filter((r) => r.outcome === 'HUNG').length} hung, ${failed} problems`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack : e);
  process.exit(1);
});
