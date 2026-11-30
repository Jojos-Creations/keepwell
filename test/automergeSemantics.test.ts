/** What Automerge does with equal writes and with nested objects created apart, which apps on automergeStorage must plan for. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as A from '@automerge/automerge';

type Doc = { saved?: boolean | string; shared?: { a?: number; b?: number } };

// Two devices with shared history in which `saved` is already true.
function twoDevices() {
  const base = A.change(A.init<Doc>(), (d) => {
    d.saved = true;
  });
  // Each device needs its own actor id; a clone keeps the original's, and two writers under one id are not two devices.
  return { a: A.clone(base, { actor: 'aa'.repeat(16) }), b: A.clone(base, { actor: 'bb'.repeat(16) }) };
}

test('re-adding the boolean already visible changes nothing, so a concurrent delete wins', () => {
  const { a, b } = twoDevices();
  const before = A.getAllChanges(b).length;
  const deleted = A.change(a, (d) => {
    delete d.saved;
  });
  const reput = A.change(b, (d) => {
    d.saved = true;
  });
  assert.equal(A.getAllChanges(reput).length, before, 'the equal write made no change');
  assert.equal(A.merge(deleted, reput).saved, undefined);
});

test('a fresh value on every add survives a concurrent delete', () => {
  const { a, b } = twoDevices();
  const deleted = A.change(a, (d) => {
    delete d.saved;
  });
  const reput = A.change(b, (d) => {
    d.saved = '5f3a9c';
  });
  assert.equal(A.merge(deleted, reput).saved, '5f3a9c');
});

test('two devices that each create the same nested object leave one side contents behind', () => {
  const a = A.change(A.init<Doc>({ actor: 'aa'.repeat(16) }), (d) => {
    d.shared = { a: 1 };
  });
  const b = A.change(A.init<Doc>({ actor: 'bb'.repeat(16) }), (d) => {
    d.shared = { b: 2 };
  });
  const merged = A.merge(a, b);
  const seen = merged.shared;
  assert.ok(seen && (('a' in seen) !== ('b' in seen)), 'exactly one side survives');
});
