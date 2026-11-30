/** User-facing text for failures: one plain sentence per code, and offline for anything a network failure throws. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, describeSyncError } from '../src/index.js';
import type { SyncErrorCode } from '../src/index.js';

// A Record over the union fails to compile when a code is added without being listed here.
const codes: Record<SyncErrorCode, true> = {
  'signed-out': true,
  conflict: true,
  unauthorized: true,
  'sign-in-failed': true,
  'invalid-name': true,
  unreadable: true,
  'not-paired': true,
  'not-member': true,
  'already-set-up': true,
  'wrong-code': true,
  expired: true,
  locked: true,
  quota: true,
  'not-stored': true,
  'rolled-back': true,
  'relay-not-allowed': true,
  moved: true,
  'not-shared': true,
  'taken-down': true,
  'key-changed': true,
  'update-needed': true,
  http: true,
};

test('every error code has its own short sentence, in plain words', () => {
  const offline = describeSyncError(new TypeError('fetch failed'));
  const texts = Object.keys(codes).map((code) => describeSyncError(code));
  assert.equal(new Set(texts).size, texts.length, 'no two codes share a text');
  for (const [i, text] of texts.entries()) {
    const code = Object.keys(codes)[i];
    assert.notEqual(text, offline, `${code} has its own text`);
    assert.match(text, /^[A-Z]/, `${code} starts with a capital`);
    assert.match(text, /\.$/, `${code} ends a sentence`);
    assert.ok(text.length <= 120, `${code} is short`);
    assert.doesNotMatch(text, /vault|grant|token|http|account key|sync error|[a-z]-[a-z]+ed\b/i, `${code} has no jargon`);
  }
});

test('a SyncError reads as its code, and anything else as being offline', () => {
  assert.equal(describeSyncError(new SyncError('quota', 'store full', 507)), describeSyncError('quota'));
  assert.match(describeSyncError(new TypeError('Failed to fetch')), /offline/);
  assert.match(describeSyncError(undefined), /offline/);
  assert.match(describeSyncError('toString'), /offline/, 'an inherited property is not a code');
});
