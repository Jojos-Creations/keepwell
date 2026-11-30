/**
 * The live smoke test's checks, apart from how it signs in, so `npm test` can run them against the fake account
 * server and prove they can fail (see test/smokeChecks.test.ts).
 */
import type { SyncProvider } from '../../src/index.js';

export type Outcome = 'pass' | 'FAIL';
export interface CheckResult {
  name: string;
  outcome: Outcome;
  detail: string;
}

/** Every object this test creates starts with this, and only objects that do are ever swept. */
export const SMOKE_PREFIX = 'keepwell-smoke-';
/** A run that crashed before its cleanup leaves one object; the next run removes any older than this. */
const STALE_MS = 24 * 60 * 60_000;
/** The number of checks a complete run records; fewer means the run stopped early and proved nothing. */
export const CHECK_COUNT = 11;

const within = <T>(ms: number, what: string, p: Promise<T>): Promise<T> =>
  Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} took more than ${ms / 1000} s`)), ms).unref())]);
const same = (a: Uint8Array | undefined, b: Uint8Array) => a !== undefined && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

/**
 * Writes, reads, lists, watches, updates and deletes one object in the account behind `provider`, and removes it
 * again whatever happens. Touches no object that it did not create.
 */
export async function smokeChecks(provider: SyncProvider, token: string, { now = Date.now, waitMs = 30_000 }: { now?: () => number; waitMs?: number } = {}): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const check = async (name: string, run: () => Promise<string | undefined | void>) => {
    try {
      results.push({ name, outcome: 'pass', detail: String((await run()) ?? '') });
    } catch (e) {
      results.push({ name, outcome: 'FAIL', detail: e instanceof Error ? e.message : String(e) });
    }
  };
  const folder = provider.folder ?? '';
  const name = `${SMOKE_PREFIX}${now()}-${Buffer.from(crypto.getRandomValues(new Uint8Array(4))).toString('hex')}`;
  const first = crypto.getRandomValues(new Uint8Array(64));
  const second = crypto.getRandomValues(new Uint8Array(64));
  let rev = '';

  try {
    await check('older smoke objects from a crashed run are removed', async () => {
      const stale = (await provider.list(token)).filter((e) => e.name.startsWith(SMOKE_PREFIX) && now() - Number(e.name.slice(SMOKE_PREFIX.length).split('-')[0]) > STALE_MS);
      for (const e of stale) await provider.remove(token, e.name);
      return `${stale.length} removed`;
    });
    await check('a new object is written', async () => {
      rev = await provider.write(token, name, first, null, now());
      if (!rev) throw new Error('the write returned no revision');
      return `revision ${rev}`;
    });
    await check('it reads back with the same bytes and revision', async () => {
      const file = await provider.read(token, name);
      if (!file) throw new Error('the object just written is not there');
      if (!same(file.bytes, first)) throw new Error('the bytes read are not the bytes written');
      if (file.rev !== rev) throw new Error(`the revision read is ${file.rev}, not ${rev}`);
    });
    await check('it appears in the listing', async () => {
      const found = (await provider.list(token)).find((e) => e.name === name);
      if (!found) throw new Error('the listing does not name it');
      if (found.rev !== rev) throw new Error(`the listing says revision ${found.rev}, not ${rev}`);
    });
    await check('writing it again as new is refused as a conflict', async () => {
      try {
        await provider.write(token, name, second, null, now());
      } catch (e) {
        if ((e as { code?: string }).code === 'conflict') return;
        throw e;
      }
      throw new Error('a second create-only write was accepted');
    });
    await check('a write on a stale revision is refused as a conflict', async () => {
      try {
        await provider.write(token, name, second, 'stale', now());
      } catch (e) {
        if ((e as { code?: string }).code === 'conflict') return;
        throw e;
      }
      throw new Error('a write on a stale revision was accepted');
    });
    await check('the watch reports a change made after it opened', async () => {
      if (!provider.changeCursor || !provider.waitForChange) throw new Error('this provider has no watch');
      const cursor = await within(waitMs, 'opening the watch', provider.changeCursor(token));
      if (cursor === null) throw new Error('the store gave no cursor');
      const abort = new AbortController();
      const waiting = provider.waitForChange(cursor, abort.signal);
      try {
        rev = await provider.write(token, name, second, rev, now());
        const answer = await within(waitMs, 'the watch', waiting);
        if (!answer.changed) throw new Error('the watch ended without a change');
      } finally {
        abort.abort();
        waiting.catch(() => undefined);
      }
    });
    await check('the updated bytes read back', async () => {
      const file = await provider.read(token, name);
      if (!same(file?.bytes, second)) throw new Error('the object does not hold the update');
      if (file?.rev !== rev) throw new Error(`the revision read is ${file?.rev}, not ${rev}`);
    });
  } finally {
    await check('the object is deleted', async () => {
      await provider.remove(token, name);
    });
    await check('it is gone from a read and from the listing', async () => {
      if ((await provider.read(token, name)) !== null) throw new Error('a read still finds it');
      if ((await provider.list(token)).some((e) => e.name === name)) throw new Error('the listing still names it');
    });
    await check(`the account${folder ? ` folder ${folder}` : ''} holds no object of this run`, async () => {
      const left = (await provider.list(token)).filter((e) => e.name === name);
      if (left.length > 0) throw new Error('an object of this run is still there');
    });
  }
  return results;
}
