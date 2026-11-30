/** Phone storage limits and placement: which devices keep a copy, and the limit a device's own files obey. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, limitedFiles, placeCopies } from '../src/index.js';
import type { HomeFiles, PlacementHolder } from '../src/index.js';

const h = (id: string, over: Partial<PlacementHolder> = {}): PlacementHolder => ({ id, online: true, usedBytes: 0, limitBytes: 1000, holds: false, ...over });
const spread = (copies: number) => ({ on: 'spread' as const, copies });
const everyDevice = { on: 'every-device' as const };
const isCode = (code: string) => (e: unknown) => e instanceof SyncError && e.code === code;

test('spread picks the devices with the most room, ties by id', () => {
  const holders = [h('c', { usedBytes: 500 }), h('a', { usedBytes: 100 }), h('b', { usedBytes: 100 })];
  assert.deepEqual(placeCopies(spread(2), 100, holders), { holders: ['a', 'b'], short: 0 });
});

test('a device that already holds a copy keeps its place before one with more room', () => {
  const holders = [h('a', { usedBytes: 0 }), h('b', { usedBytes: 800, holds: true })];
  assert.deepEqual(placeCopies(spread(1), 100, holders), { holders: ['b'], short: 0 });
});

test('an offline device that holds a copy still counts; an offline device without one is not picked', () => {
  const holders = [h('a', { online: false, holds: true }), h('b', { online: false }), h('c')];
  assert.deepEqual(placeCopies(spread(2), 100, holders), { holders: ['a', 'c'], short: 0 });
});

test('devices with the same room are ordered by id whatever order they are given in', () => {
  assert.deepEqual(placeCopies(spread(1), 100, [h('b'), h('a')]), { holders: ['a'], short: 0 });
  assert.deepEqual(placeCopies(spread(1), 100, [h('a'), h('b')]), { holders: ['a'], short: 0 });
  assert.deepEqual(placeCopies(spread(2), 100, [h('b'), h('a'), h('c', { usedBytes: 500 })]), { holders: ['a', 'b'], short: 0 });
});

test('a device with exactly enough room is picked; one a file would overflow is not', () => {
  const holders = [h('a', { usedBytes: 900 }), h('b', { usedBytes: 901 })];
  assert.deepEqual(placeCopies(spread(1), 100, holders), { holders: ['a'], short: 0 });
  assert.deepEqual(placeCopies(spread(2), 100, holders), { holders: ['a'], short: 1 });
});

test('spread is short when a device without room is the only one left for a copy', () => {
  assert.deepEqual(placeCopies(spread(3), 100, [h('a'), h('b'), h('c', { usedBytes: 950 })]), { holders: ['a', 'b'], short: 1 });
});

test('every-device wants a copy wherever there is room, and is short for each device without', () => {
  const holders = [h('a'), h('b', { usedBytes: 950 }), h('c', { online: false })];
  assert.deepEqual(placeCopies(everyDevice, 100, holders), { holders: ['a'], short: 2 });
});

test('devices that all hold a copy are kept in id order, so every device picks the same ones', () => {
  const holders = [h('c', { holds: true }), h('a', { holds: true }), h('b', { holds: true })];
  assert.deepEqual(placeCopies(spread(2), 10, holders), { holders: ['a', 'b'], short: 0 });
  assert.deepEqual(placeCopies(spread(2), 10, [...holders].reverse()), { holders: ['a', 'b'], short: 0 });
});

test('copies asked for beyond the devices are capped at the devices, not reported as short', () => {
  assert.deepEqual(placeCopies(spread(5), 10, [h('a'), h('b')]), { holders: ['a', 'b'], short: 0 });
  assert.deepEqual(placeCopies(spread(2), 10, [h('a'), h('b')]), { holders: ['a', 'b'], short: 0 });
});

/** An in-memory device store, with the same shape as a home computer's files. */
function memoryFiles(): HomeFiles & { store: Map<string, Uint8Array> } {
  const store = new Map<string, Uint8Array>();
  const entry = (name: string, bytes: Uint8Array) => ({ name, rev: `r${bytes.byteLength}`, modifiedAt: 1, size: bytes.byteLength, bytes });
  return {
    store,
    list: async () => [...store].map(([name, bytes]) => ({ name, rev: `r${bytes.byteLength}`, modifiedAt: 1, size: bytes.byteLength })),
    read: async (name) => (store.has(name) ? entry(name, store.get(name) as Uint8Array) : null),
    readRange: async (name, start, end) => (store.has(name) ? (store.get(name) as Uint8Array).slice(start, end) : null),
    write: async (name, bytes) => {
      store.set(name, bytes);
      return `r${bytes.byteLength}`;
    },
    remove: async (name) => void store.delete(name),
  };
}

test('a device refuses a write that takes it past its limit, and keeps what it held', async () => {
  const files = limitedFiles(memoryFiles(), 100);
  await files.write('a', new Uint8Array(60), null, 1);
  await assert.rejects(files.write('b', new Uint8Array(41), null, 1), isCode('quota'));
  await files.write('b', new Uint8Array(40), null, 1); // exactly the limit is allowed
  await assert.rejects(files.write('c', new Uint8Array(1), null, 1), isCode('quota'));
});

test('a rewrite counts the file once, and a shrink goes through even above the limit', async () => {
  const base = memoryFiles();
  base.store.set('a', new Uint8Array(90));
  base.store.set('b', new Uint8Array(10));
  const files = limitedFiles(base, 100);
  await files.write('a', new Uint8Array(90), null, 1); // same size: total stays 100
  await files.write('a', new Uint8Array(95), null, 1).catch(() => undefined);
  assert.equal(base.store.get('a')?.byteLength, 90, 'growing a file past the limit is refused');
  await files.write('b', new Uint8Array(5), null, 1); // shrink
  await files.write('a', new Uint8Array(30), null, 1); // now a shrink frees room for a larger one
  await files.write('c', new Uint8Array(60), null, 1);
  assert.equal(base.store.get('c')?.byteLength, 60);
});

test('a shrink goes through when the device already holds more than its limit', async () => {
  const base = memoryFiles();
  base.store.set('a', new Uint8Array(150));
  const files = limitedFiles(base, 100);
  await files.write('a', new Uint8Array(120), null, 1);
  assert.equal(base.store.get('a')?.byteLength, 120);
  await assert.rejects(files.write('b', new Uint8Array(1), null, 1), isCode('quota'));
});

test('a file already stored is counted once: growing it within the limit goes through', async () => {
  const base = memoryFiles();
  base.store.set('a', new Uint8Array(50));
  const files = limitedFiles(base, 100);
  await files.write('a', new Uint8Array(60), null, 1);
  assert.equal(base.store.get('a')?.byteLength, 60);
});

test('a listing that fails is asked again on the next write, not kept as a failure', async () => {
  const base = memoryFiles();
  let calls = 0;
  const list = base.list;
  base.list = async () => {
    calls += 1;
    if (calls === 1) throw new Error('offline');
    return list();
  };
  const files = limitedFiles(base, 100);
  await assert.rejects(files.write('a', new Uint8Array(10), null, 1), /offline/);
  await files.write('a', new Uint8Array(10), null, 1);
  assert.equal(base.store.get('a')?.byteLength, 10);
  assert.equal(calls, 2);
});

test('removing a file frees its room for the next write', async () => {
  const files = limitedFiles(memoryFiles(), 100);
  await files.write('a', new Uint8Array(100), null, 1);
  await assert.rejects(files.write('b', new Uint8Array(1), null, 1), isCode('quota'));
  await files.remove('a');
  await files.write('b', new Uint8Array(100), null, 1);
  assert.equal((await files.read('b'))?.bytes.byteLength, 100);
});

test('writes at once are checked one after another, so two halves cannot both pass', async () => {
  const files = limitedFiles(memoryFiles(), 100);
  const results = await Promise.allSettled([files.write('a', new Uint8Array(60), null, 1), files.write('b', new Uint8Array(60), null, 1)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'exactly one of the two fits');
});

test('a listing with no sizes is counted by reading each file, so the limit still holds', async () => {
  const base = memoryFiles();
  base.store.set('a', new Uint8Array(80));
  base.list = async () => [{ name: 'a', rev: 'x', modifiedAt: 1 }];
  const files = limitedFiles(base, 100);
  await assert.rejects(files.write('b', new Uint8Array(21), null, 1), isCode('quota'));
  await files.write('b', new Uint8Array(20), null, 1);
});
