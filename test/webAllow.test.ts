/** Web allow: a browser page opens the Files list because a phone scanned its code, and the account server in between can forge nothing. */
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { SYNC_FORMATS, SyncError, answerWebAllow, isWebAllowRequestId, startWebAllow, webAllowBlockedUntil, webAllowRequestId } from '../src/index.js';
import type { SyncKv, SyncWebAllowAnswer, SyncWebAllowGrant, SyncWebAllowRequest } from '../src/index.js';
import { b64url, fields, fromB64url, hkdf } from '../src/bytes.js';
import { sealTo } from '../src/hpke.js';

const ACCOUNT = 'account-1';
const HOUR = 3_600_000;
const filesKey = Uint8Array.from({ length: 32 }, (_, i) => i + 7);

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};

/** A phone that answers with the page's pending request and a person who unlocks. */
function phone(overrides: { pending?: string | null; unlock?: () => Promise<boolean>; accountId?: string; failures?: SyncKv; now?: () => number } = {}) {
  const failures = overrides.failures ?? memoryKv();
  const state = { unlocks: 0 };
  const answer = (qrPayload: string, pending: string | null | undefined): Promise<SyncWebAllowAnswer> =>
    answerWebAllow({
      qrPayload,
      pending,
      filesKey,
      accountId: overrides.accountId ?? ACCOUNT,
      failures,
      ...(overrides.now ? { now: overrides.now } : {}),
      unlock: async () => {
        state.unlocks++;
        return overrides.unlock ? overrides.unlock() : true;
      },
    });
  return { answer, state, failures };
}

const grantOf = (answer: SyncWebAllowAnswer): SyncWebAllowGrant => {
  assert.ok(answer.ok, `expected a grant, got ${JSON.stringify(answer)}`);
  return answer.grant;
};

/** Waits with a fetch that serves each grant once, in order, then nothing. */
const serve = (...grants: SyncWebAllowGrant[]) => {
  const queue = [...grants];
  return async () => queue.shift() ?? null;
};
const waitOpened = (page: SyncWebAllowRequest, ...grants: SyncWebAllowGrant[]) => page.waitForGrant(serve(...grants), { pollMs: 1, timeoutMs: 2000 });
const wait = async (page: SyncWebAllowRequest, ...grants: SyncWebAllowGrant[]) => (await waitOpened(page, ...grants)).filesKey;

const flipped = (g: SyncWebAllowGrant, field: 'mac' | 'enc' | 'sealed'): SyncWebAllowGrant => {
  const bytes = fromB64url(g[field]);
  bytes[0] = (bytes[0] ?? 0) ^ 1;
  return { ...g, [field]: b64url(bytes) };
};

const raw = (qr: string) => fromB64url(qr.slice(4));
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;

test('a grant goes from the page to the phone and back as the Files key', async () => {
  const page = await startWebAllow();
  assert.match(page.requestId, /^[0-9a-f]{32}$/);
  assert.match(page.qrPayload, /^tw1\.[A-Za-z0-9_-]+$/, 'a versioned code, not a link');
  const grant = grantOf(await phone().answer(page.qrPayload, page.requestId));
  assert.equal(grant.v, 1);
  const key = await wait(page, grant);
  assert.deepEqual(key, filesKey);
  assert.equal(page.open, false, 'the first good grant closes the request');
  await assert.rejects(wait(page, grant), isCode('expired'));
});

test('the code carries the request id, the public key and the secret, and the server is told only the id', async () => {
  const page = await startWebAllow();
  const raw = fromB64url(page.qrPayload.slice(4));
  assert.equal(raw.length, 64);
  assert.equal(Buffer.from(raw.slice(0, 16)).toString('hex'), page.requestId);
});

test('the mac is HMAC-SHA-256 under HKDF(secret) over the grant fields, enc and sealed among them', async () => {
  const page = await startWebAllow();
  const secret = fromB64url(page.qrPayload.slice(4)).slice(48);
  const grant = grantOf(await phone().answer(page.qrPayload, page.requestId));
  const key = await crypto.subtle.importKey('raw', await hkdf(secret, 'keepwell web-allow v1 mac'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const expected = async (enc: string, sealed: string) => b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, fields('web-allow grant', 1, page.requestId, ACCOUNT, enc, sealed))));
  assert.equal(grant.mac, await expected(grant.enc, grant.sealed));
  assert.notEqual(grant.mac, await expected(flipped(grant, 'enc').enc, grant.sealed));
  assert.notEqual(grant.mac, await expected(grant.enc, flipped(grant, 'sealed').sealed));
});

test('a grant with a flipped byte in the mac, enc or sealed is skipped, and the real one that follows opens', async () => {
  for (const field of ['mac', 'enc', 'sealed'] as const) {
    const page = await startWebAllow();
    const grant = grantOf(await phone().answer(page.qrPayload, page.requestId));
    const seen: SyncWebAllowGrant[] = [flipped(grant, field), flipped(grant, field), grant];
    assert.deepEqual(await wait(page, ...seen), filesKey, `${field}: waiting went on after a bad grant`);
  }
  const page = await startWebAllow();
  const grant = grantOf(await phone().answer(page.qrPayload, page.requestId));
  const controller = new AbortController();
  let asked = 0;
  await assert.rejects(
    page.waitForGrant(
      async () => {
        if (++asked === 3) controller.abort(new Error('stop'));
        return flipped(grant, 'mac');
      },
      { signal: controller.signal, pollMs: 1 },
    ),
    /stop/,
  );
  assert.equal(asked, 3, 'a bad grant alone never ends the wait');
  assert.equal(page.open, false, 'an aborted wait closes the request');
});

test('the tag of one grant moved onto another grant for the same request is refused', async () => {
  const page = await startWebAllow();
  const real = grantOf(await phone().answer(page.qrPayload, page.requestId));
  const other = grantOf(await phone().answer(page.qrPayload, page.requestId));
  assert.notEqual(real.sealed, other.sealed);
  const moved = { ...other, mac: real.mac };
  const movedEnc = { ...real, enc: other.enc };
  const movedSealed = { ...real, sealed: other.sealed };
  assert.deepEqual(await wait(page, moved, movedEnc, movedSealed, real), filesKey, 'only the grant whose own tag it carries opens');
});

test('a grant made under a secret the page did not show is refused, and the real secret is accepted', async () => {
  const page = await startWebAllow();
  const raw = fromB64url(page.qrPayload.slice(4));
  const guessed = new Uint8Array(raw);
  guessed.set(new Uint8Array(16).fill(9), 48);
  const forged = grantOf(await phone().answer(`tw1.${b64url(guessed)}`, page.requestId));
  const real = grantOf(await phone().answer(page.qrPayload, page.requestId));
  assert.deepEqual(await wait(page, forged, real), filesKey);
  const lonely = await startWebAllow();
  const forgedForIt = new Uint8Array(fromB64url(lonely.qrPayload.slice(4)));
  forgedForIt.set(new Uint8Array(16).fill(9), 48);
  const onlyForged = grantOf(await phone().answer(`tw1.${b64url(forgedForIt)}`, lonely.requestId));
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('gave up')), 50);
  await assert.rejects(lonely.waitForGrant(serve(onlyForged), { signal: controller.signal, pollMs: 1 }), /gave up/, 'a grant under a wrong secret opens nothing');
});

test('a grant opens as the account that made it, and the page learns the account only from a grant whose tag holds', async () => {
  const page = await startWebAllow();
  const other = grantOf(await phone({ accountId: 'account-2' }).answer(page.qrPayload, page.requestId));
  assert.equal(other.accountId, 'account-2');
  const opened = await waitOpened(page, other);
  assert.equal(opened.accountId, 'account-2', 'a valid grant for another account is that account');
  assert.deepEqual(opened.filesKey, filesKey);

  const second = await startWebAllow();
  const real = grantOf(await phone().answer(second.qrPayload, second.requestId));
  const swapped = { ...real, accountId: 'account-2' };
  assert.deepEqual(await waitOpened(second, swapped, real), { filesKey, accountId: ACCOUNT }, 'a lied account id fails the tag, and the real grant that follows opens');
});

test('a grant the server made with its own seal and tag is refused, and the real one is accepted', async () => {
  const page = await startWebAllow();
  const real = grantOf(await phone().answer(page.qrPayload, page.requestId));
  // The server never sees the secret, so whatever it tags with is a guess; here a phone is given a code with a different secret.
  const own = new Uint8Array(raw(page.qrPayload));
  own.set(new Uint8Array(16).fill(5), 48);
  const serverMade = grantOf(await phone({ accountId: 'victim' }).answer(`tw1.${b64url(own)}`, page.requestId));
  const unsigned = { ...real, accountId: 'victim' };
  const noTag = { ...real, mac: '' };
  assert.deepEqual(await waitOpened(page, serverMade, unsigned, noTag, real), { filesKey, accountId: ACCOUNT });
  const lonely = await startWebAllow();
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('gave up')), 50);
  await assert.rejects(lonely.waitForGrant(serve(serverMade, unsigned, noTag), { signal: controller.signal, pollMs: 1 }), /gave up/);
});

test('an account id that is missing, empty, not text or very long is refused', async () => {
  const page = await startWebAllow();
  const real = grantOf(await phone().answer(page.qrPayload, page.requestId));
  const { accountId: _dropped, ...without } = real;
  const bad = [without, { ...real, accountId: '' }, { ...real, accountId: 7 }, { ...real, accountId: 'a'.repeat(257) }] as unknown as SyncWebAllowGrant[];
  assert.deepEqual(await waitOpened(page, ...bad, real), { filesKey, accountId: ACCOUNT });
  await assert.rejects(phone({ accountId: '' }).answer(page.qrPayload, page.requestId), TypeError);
  await assert.rejects(phone({ accountId: 'a'.repeat(257) }).answer(page.qrPayload, page.requestId), TypeError);
});

test('a grant with a valid tag still opens only when its account id has the allowed form', async () => {
  // A hand-made grant that holds the secret, so only the form of the account id can refuse it; 256 characters is the positive control.
  const made = async (page: SyncWebAllowRequest, accountId: string): Promise<SyncWebAllowGrant> => {
    const bytes = raw(page.qrPayload);
    const bound = fields('keepwell web-allow', 1, page.requestId, accountId);
    const sender = await sealTo({ to: bytes.slice(16, 48), info: bound });
    const enc = b64url(sender.enc);
    const sealed = b64url(await sender.seal(filesKey, bound));
    const mac = await crypto.subtle.importKey('raw', await hkdf(bytes.slice(48), 'keepwell web-allow v1 mac'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return { v: 1, accountId, enc, sealed, mac: b64url(new Uint8Array(await crypto.subtle.sign('HMAC', mac, fields('web-allow grant', 1, page.requestId, accountId, enc, sealed)))) };
  };
  const page = await startWebAllow();
  assert.deepEqual(await waitOpened(page, await made(page, 'a'.repeat(256))), { filesKey, accountId: 'a'.repeat(256) });
  for (const accountId of ['', 'a'.repeat(257)]) {
    const fresh = await startWebAllow();
    assert.deepEqual(await waitOpened(fresh, await made(fresh, accountId), await made(fresh, 'ok')), { filesKey, accountId: 'ok' }, `length ${accountId.length} is skipped`);
  }
});

test('the page needs no account id, and its read secret is 32 random bytes shown only as a hash', async () => {
  const page = await startWebAllow();
  assert.match(page.readSecret, /^[0-9a-f]{64}$/);
  assert.match(page.readHash, /^[0-9a-f]{64}$/);
  const digest = Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(page.readSecret, 'hex'))).toString('hex');
  assert.equal(page.readHash, digest);
  assert.notEqual(page.readSecret, (await startWebAllow()).readSecret);
  assert.ok(!page.qrPayload.includes(b64url(Buffer.from(page.readSecret, 'hex'))), 'the read secret is not in the code');
  assert.deepEqual(await wait(page, grantOf(await phone().answer(page.qrPayload, page.requestId))), filesKey);
});

test('a request id is exactly 32 lowercase hex digits', () => {
  for (const good of ['0'.repeat(32), 'abcdef0123456789'.repeat(2)]) assert.equal(isWebAllowRequestId(good), true, good);
  const bad = ['', 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), 'g'.repeat(32), `${'a'.repeat(31)} `, 'a'.repeat(22), b64url(new Uint8Array(16)), null, undefined, 7];
  for (const text of bad) assert.equal(isWebAllowRequestId(text), false, String(text));
});

test('the request id comes out of a code without answering it, and a bad or later code says why', async () => {
  const page = await startWebAllow();
  assert.deepEqual(webAllowRequestId(page.qrPayload), { ok: true, requestId: page.requestId });
  assert.deepEqual(webAllowRequestId('nope'), { ok: false, reason: 'bad-scan' });
  assert.deepEqual(webAllowRequestId(`tw1.${page.qrPayload.slice(6)}`), { ok: false, reason: 'bad-scan' });
  assert.deepEqual(webAllowRequestId(`tw2.${page.qrPayload.slice(4)}`), { ok: false, reason: 'update-needed' });
  assert.deepEqual(webAllowRequestId(undefined as unknown as string), { ok: false, reason: 'bad-scan' });
});

test('a scan of another valid request is a wrong scan: refused, counted, and nothing is asked of the person', async () => {
  const page = await startWebAllow();
  const other = await startWebAllow();
  const p = phone();
  assert.deepEqual(await p.answer(page.qrPayload, other.requestId), { ok: false, reason: 'not-pending' });
  assert.deepEqual(await p.answer(page.qrPayload, other.requestId), { ok: false, reason: 'not-pending' });
  assert.equal(p.state.unlocks, 0);
  assert.equal(await webAllowBlockedUntil(p.failures), null, 'two failures do not block');
  assert.deepEqual((await p.answer(page.qrPayload, other.requestId)).ok, false);
  assert.notEqual(await webAllowBlockedUntil(p.failures), null, 'the third does');
});

test('a phone that has claimed nothing, or holds an id in another form, refuses without counting', async () => {
  const page = await startWebAllow();
  const p = phone();
  const forms = [null, undefined, '', page.requestId.toUpperCase(), b64url(raw(page.qrPayload).slice(0, 16)), page.requestId.slice(1), ` ${page.requestId}`];
  for (let round = 0; round < 3; round++) {
    for (const pending of forms) assert.deepEqual(await p.answer(page.qrPayload, pending), { ok: false, reason: 'not-claimed' }, String(pending));
  }
  assert.equal(p.state.unlocks, 0);
  assert.equal(await webAllowBlockedUntil(p.failures), null, 'twenty-one refusals, none counted');
  assert.deepEqual(await wait(page, grantOf(await p.answer(page.qrPayload, page.requestId))), filesKey, 'the same phone answers once it holds the id');
});

test('a wrong scan still counts after not-claimed refusals, and a junk scan counts whatever the phone holds', async () => {
  const page = await startWebAllow();
  const other = await startWebAllow();
  const p = phone();
  for (let i = 0; i < 5; i++) await p.answer(page.qrPayload, null);
  await p.answer(page.qrPayload, other.requestId);
  await p.answer(page.qrPayload, other.requestId);
  assert.equal(await webAllowBlockedUntil(p.failures), null);
  const junk = await p.answer('junk', null);
  assert.ok(!junk.ok && junk.reason === 'bad-scan' && junk.blockedUntil !== undefined, 'the third counted failure blocks');
  assert.notEqual(await webAllowBlockedUntil(p.failures), null);
});

test('an unlock that fails or throws refuses, seals nothing and does not count as a failure', async () => {
  const page = await startWebAllow();
  const signs = mock.method(crypto.subtle, 'sign');
  try {
    for (const unlock of [async () => false, async () => Promise.reject(new Error('cancelled'))]) {
      const p = phone({ unlock });
      for (let i = 0; i < 4; i++) assert.deepEqual(await p.answer(page.qrPayload, page.requestId), { ok: false, reason: 'unlock-refused' });
      assert.equal(p.state.unlocks, 4);
      assert.equal(await webAllowBlockedUntil(p.failures), null, 'saying no is not a failure');
    }
    assert.equal(signs.mock.callCount(), 0, 'no grant was signed');
  } finally {
    signs.mock.restore();
  }
  assert.equal(signs.mock.callCount(), 0);
  assert.equal(grantOf(await phone().answer(page.qrPayload, page.requestId)).v, 1, 'the same phone answers once the person unlocks');
});

test('three failures in an hour block approvals for an hour, and then they work again', async () => {
  const page = await startWebAllow();
  let at = 1_000_000;
  const p = phone({ now: () => at });
  assert.deepEqual(await p.answer('not a code', page.requestId), { ok: false, reason: 'bad-scan' });
  at += 10 * 60_000;
  assert.deepEqual(await p.answer(page.qrPayload, 'f'.repeat(32)), { ok: false, reason: 'not-pending' });
  at += 10 * 60_000;
  const third = await p.answer('tw1.AAAA', page.requestId);
  assert.deepEqual(third, { ok: false, reason: 'bad-scan', blockedUntil: at + HOUR });
  assert.equal(await webAllowBlockedUntil(p.failures, () => at), at + HOUR);
  const unlocks = p.state.unlocks;
  at += HOUR - 1;
  assert.deepEqual(await p.answer(page.qrPayload, page.requestId), { ok: false, reason: 'blocked', blockedUntil: at + 1 }, 'a right scan is refused while blocked');
  assert.equal(p.state.unlocks, unlocks, 'a blocked phone does not ask the person');
  at += 1;
  assert.equal(await webAllowBlockedUntil(p.failures, () => at), null);
  assert.deepEqual(await wait(page, grantOf(await p.answer(page.qrPayload, page.requestId))), filesKey);
  assert.equal(await webAllowBlockedUntil(p.failures, () => at), null);
});

test('failures more than an hour apart never add up to a block', async () => {
  let at = 5_000_000;
  const p = phone({ now: () => at });
  for (let i = 0; i < 6; i++) {
    assert.deepEqual(await p.answer('junk', 'a'.repeat(32)), { ok: false, reason: 'bad-scan' });
    at += HOUR / 2 + 1;
  }
});

test('the page drops its key and secret at two minutes by its own clock, even when its ask never returns', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const page = await startWebAllow();
    const grant = grantOf(await phone().answer(page.qrPayload, page.requestId));
    assert.equal(page.open, true);
    const hung = page.waitForGrant(() => new Promise(() => {}), { pollMs: 1 });
    const outcome = assert.rejects(hung, isCode('expired'));
    mock.timers.tick(119_999);
    assert.equal(page.open, true);
    mock.timers.tick(1);
    assert.equal(page.open, false);
    await outcome;
    await assert.rejects(page.waitForGrant(serve(grant)), isCode('expired'), 'even the real grant opens nothing now');
  } finally {
    mock.timers.reset();
  }
});

test('timeoutMs can shorten the wait and never lengthen it', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const page = await startWebAllow();
    const short = assert.rejects(page.waitForGrant(async () => null, { timeoutMs: 5000, pollMs: 1000 }), isCode('expired'));
    for (let i = 0; i < 6; i++) {
      mock.timers.tick(1000);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await short;
    assert.equal(page.open, false);
    const long = await startWebAllow();
    const capped = assert.rejects(long.waitForGrant(() => new Promise(() => {}), { timeoutMs: 10 * 60_000 }), isCode('expired'));
    mock.timers.tick(120_000);
    await capped;
  } finally {
    mock.timers.reset();
  }
});

test('a code with an unknown version is refused and counted, and one in a later version is left alone', async () => {
  const page = await startWebAllow();
  const body = page.qrPayload.slice(4);
  for (const bad of [`tw0.${body}`, `xx1.${body}`, `tw1:${body}`, `https://example.com/tw1.${body}`, `tw1.${body.slice(2)}`, 'tw1.', `tw1.${body}AAAA`]) {
    const p = phone();
    assert.deepEqual(await p.answer(bad, page.requestId), { ok: false, reason: 'bad-scan' }, bad);
    assert.equal(p.state.unlocks, 0);
  }
  const p = phone();
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(await p.answer(`tw2.${body}`, page.requestId), { ok: false, reason: 'update-needed' });
    assert.deepEqual(await p.answer('tw9.something we cannot read', page.requestId), { ok: false, reason: 'update-needed' });
  }
  assert.equal(p.state.unlocks, 0, 'an older reader asks nothing of the person for a later code');
  assert.equal(await webAllowBlockedUntil(p.failures), null, 'and does not count it');
  assert.ok(grantOf(await p.answer(page.qrPayload, page.requestId)));
});

test('a grant in a later version is update-needed on the page, which stays open', async () => {
  const page = await startWebAllow();
  const grant = grantOf(await phone().answer(page.qrPayload, page.requestId));
  await assert.rejects(wait(page, { ...grant, v: 2 }), isCode('update-needed'));
  assert.equal(page.open, true);
  assert.deepEqual(await wait(page, { ...grant, v: 0 }, grant), filesKey);
});

test('a failing ask rejects and leaves the request open', async () => {
  const page = await startWebAllow();
  await assert.rejects(page.waitForGrant(async () => Promise.reject(new Error('offline'))), /offline/);
  assert.equal(page.open, true);
  assert.deepEqual(await wait(page, grantOf(await phone().answer(page.qrPayload, page.requestId))), filesKey);
});

test('the format is stated as web-allow 1', () => {
  assert.deepEqual(SYNC_FORMATS['web-allow'], [1, 1]);
});

test('a Files key that is not 32 bytes is a programming error', async () => {
  const page = await startWebAllow();
  await assert.rejects(answerWebAllow({ qrPayload: page.qrPayload, pending: page.requestId, filesKey: new Uint8Array(16), unlock: async () => true, accountId: ACCOUNT, failures: memoryKv() }), TypeError);
});
