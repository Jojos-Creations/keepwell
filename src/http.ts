/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** The one fetch wrapper the providers share, so a refused token always surfaces as the same error. */
import { SyncError } from './types.js';

export type Fetch = typeof fetch;

/**
 * How a provider's requests behave on a slow or busy service.
 * @public
 */
export interface SyncRequestOptions {
  /** Retries after a rate limit or a server error, waiting as the provider asks or longer each time. Default 3. */
  readonly retries?: number;
  /** Abandons a request after this many ms; 0 waits forever. Default 60000. */
  readonly timeoutMs?: number;
  /**
   * The most bytes read from one answer, such as a file's content. A longer answer is refused with an `http`
   * {@link SyncError} after reading at most this many bytes, never buffered whole. Default 256 MiB.
   */
  readonly maxBodyBytes?: number;
  /** The same limit for an answer read as JSON or text, such as a listing page. Default 32 MiB. */
  readonly maxJsonBytes?: number;
  /** The most entries one listing collects before it is refused with an `http` {@link SyncError}. Default 1,000,000. */
  readonly maxListEntries?: number;
  /** The most pages (or folders) one listing reads before it is refused with an `http` {@link SyncError}. Default 10,000. */
  readonly maxListPages?: number;
}

const MiB = 1024 * 1024;
const LIMITS = { maxBodyBytes: 256 * MiB, maxJsonBytes: 32 * MiB, maxListEntries: 1_000_000, maxListPages: 10_000 };
// An answer with no body to read, which `new Response` refuses to be given one.
const NO_BODY = new Set([101, 204, 205, 304]);

/**
 * `res` with its body counted as it is read: the read fails with an `http` {@link SyncError} once more than
 * `maxBytes` (`maxJsonBytes` for `json()` and `text()`) have arrived, and the rest is never fetched. The stream is
 * read only as the caller asks, so a refusal comes after at most one chunk past the limit.
 */
export function capped(res: Response, what: string, { maxBodyBytes = LIMITS.maxBodyBytes, maxJsonBytes = LIMITS.maxJsonBytes }: SyncRequestOptions = {}): Response {
  if (res.body === null || NO_BODY.has(res.status)) return res;
  let limit = maxBodyBytes;
  let seen = 0;
  const refuse = () => new SyncError('http', `${what}: the answer is longer than the ${limit} bytes this app reads`, res.status);
  const reader = res.body.getReader();
  const declared = Number(res.headers.get('content-length'));
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        // Compressed answers declare the compressed length, so the count below still decides; this only spares the read.
        if (seen === 0 && Number.isFinite(declared) && declared > limit) {
          const e = refuse();
          await reader.cancel(e).catch(() => undefined);
          return controller.error(e);
        }
        const { done, value } = await reader.read();
        if (done) return controller.close();
        seen += value.length;
        if (seen > limit) {
          const e = refuse();
          await reader.cancel(e).catch(() => undefined);
          return controller.error(e);
        }
        controller.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  const out = new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  const tighter = (read: () => Promise<unknown>) => () => {
    limit = Math.min(limit, maxJsonBytes);
    return read();
  };
  Object.defineProperty(out, 'json', { value: tighter(() => Response.prototype.json.call(out)) });
  Object.defineProperty(out, 'text', { value: tighter(() => Response.prototype.text.call(out)) });
  return out;
}

/**
 * Counts what one listing has read, so a store that never stops sending pages, or sends without end, is refused.
 * Call the returned function once per page with the number of entries on it.
 */
export function pageLimit({ maxListEntries = LIMITS.maxListEntries, maxListPages = LIMITS.maxListPages }: SyncRequestOptions, what: string): (entries: number) => void {
  let pages = 0;
  let total = 0;
  return (entries) => {
    total += entries;
    if (++pages > maxListPages) throw new SyncError('http', `${what}: the listing has more than ${maxListPages} pages`);
    if (total > maxListEntries) throw new SyncError('http', `${what}: the listing has more than ${maxListEntries} entries`);
  };
}

/** `link` when it is an https address at `origin`; otherwise throws, so a token is never sent to the address a store names. */
export function atOrigin(link: unknown, origin: string): string {
  if (typeof link === 'string') {
    try {
      const url = new URL(link);
      if (url.protocol === 'https:' && url.origin === new URL(origin).origin && url.username === '' && url.password === '') return link;
    } catch {
      // Not an address: refused below.
    }
  }
  throw new SyncError('http', `the store named a next page outside ${origin}, which is not followed`);
}

export type Call = (url: string, init: RequestInit, handled?: readonly number[]) => Promise<Response>;

const MAX_WAIT_MS = 30_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Drive reports per-user and per-project quotas as 403 with a rate-limit reason in the body, not as 429.
const isBusy = async (res: Response): Promise<boolean> =>
  res.status === 429 || res.status >= 500 || (res.status === 403 && /ratelimitexceeded/i.test(await res.clone().text().catch(() => '')));

const waitFor = (res: Response, attempt: number): number => {
  const asked = Number(res.headers.get('retry-after'));
  return Math.min(MAX_WAIT_MS, Number.isFinite(asked) && asked >= 0 && res.headers.has('retry-after') ? asked * 1000 : 500 * 2 ** attempt);
};

// The caller's own signal still stops the request; the timeout only adds a second way to stop it.
const withTimeout = (signal: AbortSignal | null | undefined, ms: number): AbortSignal =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

/** A `call` that rejects 401 as `unauthorized`, 426 as `update-needed` and any other failure except the statuses the caller handles itself. */
export function caller(fetchFn: Fetch, { retries = 3, timeoutMs = 60_000, ...limits }: SyncRequestOptions = {}): Call {
  return async (url, init, handled = []) => {
    for (let attempt = 0; ; attempt++) {
      const res = capped(await fetchFn(url, timeoutMs > 0 ? { ...init, signal: withTimeout(init.signal, timeoutMs) } : init), url, limits);
      if (res.ok || handled.includes(res.status)) return res;
      if (attempt < retries && (await isBusy(res))) {
        await sleep(waitFor(res, attempt));
        continue;
      }
      if (res.status === 401) throw new SyncError('unauthorized', `${url}: access token refused`, 401);
      // 426 Upgrade Required is how a store says this client is too old for what the account now uses.
      if (res.status === 426) throw new SyncError('update-needed', `${url}: the store needs a newer keepwell than this app has: ${await res.text().catch(() => '')}`.trim(), 426);
      throw new SyncError('http', `${url}: HTTP ${res.status} ${await res.text().catch(() => '')}`.trim(), res.status);
    }
  };
}

export const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });
