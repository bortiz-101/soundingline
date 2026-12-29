/**
 * Tests of the search client with the real workers, but without VS Code.
 *
 * @module
 */
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Worker } from 'node:worker_threads';
import { CancellationFlag } from '../../src/engine/cancellation.ts';
import { SearchClient } from '../../src/searchClient.ts';
import { FakeDocument } from './fakeDocument.ts';

let client: SearchClient;
beforeEach(() => { client = new SearchClient(join(import.meta.dirname, '../../dist')); });
afterEach(() => client.dispose());

/** Takes long enough to index that other messages arrive in the meantime. */
const largeText = Array.from({ length: 300_000 }, (_, i) => `key-${i}: some value\n`).join('');

async function findPaths(document: FakeDocument, query = '*', cancellation = new CancellationFlag()): Promise<string[] | undefined> {
  return (await client.search(document.asDocument, query, cancellation))?.hits.map((hit) => hit.path);
}

/** The workers are private, because only tests need them. */
const getWorkers = () => Reflect.get(client, 'workers') as Record<'index' | 'query', Worker>;

/** Makes a worker fail with an error that it does not handle. */
function crash(worker: 'index' | 'query'): void {
  getWorkers()[worker].postMessage(null);
}

test('results are correct after many rapid edits and their undo', async () => {
  const document = new FakeDocument('a', 'root:\n  first: 1\n');
  await findPaths(document);
  const texts = [document.getText()];
  for (let i = 0; i < 200; i++) {
    client.changeDocument(document.replace(document.getText().length, document.getText().length, `  🚀${i}: {é: ${i}}\n`));
    texts.push(document.getText());
    if (i % 20 === 0) void findPaths(document); // These searches are out of date before they finish.
  }
  const expectSameAsNewDocument = async () => {
    const actual = await client.search(document.asDocument, '*', new CancellationFlag());
    assert.deepEqual(actual, await client.search(new FakeDocument('copy', document.getText()).asDocument, '*', new CancellationFlag()));
    client.closeDocument(new FakeDocument('copy', '').asDocument);
    return actual;
  };
  assert.equal((await expectSameAsNewDocument())!.total, 402);
  for (const text of texts.reverse().slice(1)) client.changeDocument(document.replace(text.length, document.getText().length, ''));
  assert.equal((await expectSameAsNewDocument())!.total, 2);
});

test('sends the whole text when the changes are not enough', async () => {
  const document = new FakeDocument('a', 'a: 1\n');
  await findPaths(document);
  document.replace(0, 0, 'missed: 1\n'); // The client does not hear about this one.
  client.changeDocument(document.replace(0, 0, 'b: 1\n'));
  assert.deepEqual(await findPaths(document), ['.b', '.missed', '.a']);

  document.replace(0, 5, '');
  document.eol = 2;
  client.changeDocument({ document: document.asDocument, contentChanges: [] });
  assert.deepEqual(await findPaths(document), ['.missed', '.a']);
});

test('a result for an older text is dropped', async () => {
  const document = new FakeDocument('a', `a: 1\n${largeText}`);
  assert.deepEqual(await findPaths(document, '.a'), ['.a']);
  // The old index is ready, so this answer arrives long before the new index.
  const outdated = findPaths(document, '.a');
  client.changeDocument(document.replace(0, 1, 'ab'));
  assert.equal(await outdated, undefined);
  assert.deepEqual(await findPaths(document, '.a'), ['.ab']);
});

test('cancelling one search does not affect others', async () => {
  const large = new FakeDocument('large', largeText), small = new FakeDocument('small', 'a: 1\n');
  const cancelled = new CancellationFlag();
  const results = Promise.all([
    findPaths(large, 'key-299999', cancelled), findPaths(large, 'key-299999'), findPaths(small, 'a', cancelled), findPaths(small, 'a'),
  ]);
  cancelled.cancel();
  assert.deepEqual(await results, [undefined, ['.key-299999'], undefined, ['.a']]);
});

test('an edit in one document does not cancel the indexing of another', async () => {
  const large = new FakeDocument('large', largeText), small = new FakeDocument('small', 'a: 1\n');
  const largeResult = findPaths(large, 'key-299999');
  client.indexDocument(small.asDocument);
  for (let i = 0; i < 20; i++) client.changeDocument(small.replace(0, 0, `b${i}: 1\n`));
  assert.equal((await findPaths(small))!.length, 21);
  assert.deepEqual(await largeResult, ['.key-299999']);
});

test('closing a document ends its searches, and it can be opened again', async () => {
  const document = new FakeDocument('a', largeText);
  const search = findPaths(document);
  client.closeDocument(document.asDocument);
  assert.equal(await search, undefined);
  assert.deepEqual(await findPaths(new FakeDocument('a', 'again: 1\n')), ['.again']);
});

for (const worker of ['index', 'query'] as const) {
  test(`searches continue when the ${worker} worker stops`, async () => {
    const document = new FakeDocument('a', largeText), other = new FakeDocument('other', 'a: 1\n');
    const cancelled = new CancellationFlag();
    await findPaths(other);
    crash(worker);
    client.changeDocument(other.replace(0, 1, 'b'));
    const searches = [findPaths(document, 'key-299999'), findPaths(document, 'key', cancelled), findPaths(other)];
    cancelled.cancel();
    assert.deepEqual(await Promise.all(searches), [['.key-299999'], undefined, ['.b']]);
    client.changeDocument(other.replace(0, 1, 'c'));
    assert.deepEqual(await findPaths(other), ['.c']);
  });
}

test('a search fails if the workers stop twice, and the next one works', async () => {
  const document = new FakeDocument('a', largeText);
  const search = findPaths(document, 'key-299999');
  const { index } = getWorkers();
  crash('index');
  index.once('exit', () => crash('index')); // The client has started new workers by now.
  await assert.rejects(search, /stopped twice/);
  assert.deepEqual(await findPaths(document, 'key-299999'), ['.key-299999']);
});

test('the path at a position belongs to the current text', async () => {
  const document = new FakeDocument('a', 'a: 1\nb: {c: 2}\n');
  const getPath = () => client.getPathAt(document.asDocument, document.positionAt(document.getText().indexOf('2')));
  assert.equal(await getPath(), '.b.c');
  client.changeDocument(document.replace(5, 6, 'd.e'));
  assert.equal(await getPath(), '."d.e".c');
});

test('open searches end when the client is disposed', async () => {
  const search = findPaths(new FakeDocument('a', largeText));
  client.dispose();
  assert.equal(await search, undefined);
});
