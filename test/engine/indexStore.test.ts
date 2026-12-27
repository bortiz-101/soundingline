/**
 * Tests for the memory limit of the index store.
 *
 * @module
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IndexStore } from '../../src/engine/indexStore.ts';
import type { DocumentIndex } from '../../src/engine/scan.ts';

/** Creates an index that uses the given number of bytes. */
function createIndex(byteLength: number): DocumentIndex {
  return {
    source: new Uint8Array(byteLength), records: new Int32Array(0), recordCount: 0, lineStarts: new Int32Array(0),
    problems: [], isApproximate: false,
  };
}

test('removes the index that was not used for the longest time', () => {
  const store = new IndexStore(100);
  store.set('a', 1, createIndex(40));
  store.set('b', 2, createIndex(40));
  store.get('a');
  store.set('c', 3, createIndex(40));
  assert.ok(store.get('a')?.index);
  assert.deepEqual(store.get('b'), { version: 2, index: undefined, byteLength: 0 });
  assert.ok(store.get('c')?.index);
});

test('counts a replaced index only once', () => {
  const store = new IndexStore(100);
  store.set('a', 1, createIndex(40));
  store.set('b', 2, createIndex(50));
  store.set('b', 3, createIndex(60));
  assert.ok(store.get('a')?.index);
});

test('keeps the newest index even if it is over the limit', () => {
  const store = new IndexStore(100);
  store.set('a', 1, createIndex(40));
  store.set('b', 2, createIndex(200));
  assert.equal(store.get('a')?.index, undefined);
  assert.ok(store.get('b')?.index);
});
