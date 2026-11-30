import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { caller } from '../src/http.js';

// AbortSignal.timeout's timer does not hold the process open, so the tests keep it open while they wait on one.
let alive: ReturnType<typeof setInterval>;
before(() => {
  alive = setInterval(() => {}, 1000);
});
after(() => clearInterval(alive));

/** A fetch that never answers on its own, and rejects as fetch does once its signal aborts. */
const hanging = (seen: (AbortSignal | null)[]) =>
  ((_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal ?? null;
      seen.push(signal);
      if (signal?.aborted) return reject(signal.reason);
      signal?.addEventListener('abort', () => reject(signal.reason));
    })) as typeof fetch;

test('a caller\'s own signal still stops the request when a timeout is set', async () => {
  const seen: (AbortSignal | null)[] = [];
  const stop = new AbortController();
  const call = caller(hanging(seen), { retries: 0, timeoutMs: 60_000 });
  const pending = call('https://example.test/x', { signal: stop.signal });
  stop.abort(new Error('the app gave up'));
  const late = new Promise((resolve) => setTimeout(resolve, 1000, 'still waiting'));
  assert.notEqual(await Promise.race([pending.catch((e: Error) => e.message), late]), 'still waiting');
  await assert.rejects(pending, /the app gave up/);
});

test('the timeout still stops a request that carries its own signal', async () => {
  const seen: (AbortSignal | null)[] = [];
  const call = caller(hanging(seen), { retries: 0, timeoutMs: 20 });
  await assert.rejects(call('https://example.test/x', { signal: new AbortController().signal }), (e: Error) => e.name === 'TimeoutError');
});

test('with no timeout, the caller\'s signal is passed as it is', async () => {
  const seen: (AbortSignal | null)[] = [];
  const stop = new AbortController();
  const pending = caller(hanging(seen), { retries: 0, timeoutMs: 0 })('https://example.test/x', { signal: stop.signal });
  assert.equal(seen[0], stop.signal);
  stop.abort(new Error('done'));
  await assert.rejects(pending, /done/);
});
