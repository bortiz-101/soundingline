/**
 * Tests of single workers. They send messages in an order that is hard to produce through `SearchClient`.
 *
 * @module
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { test } from 'node:test';
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import { CancellationFlag } from '../../src/engine/cancellation.ts';
import type { IndexWorkerMessage, PublishIndexMessage, QueryResponse, QueryWorkerMessage, SearchResult } from '../../src/engine/messages.ts';
import { scan } from '../../src/engine/scan.ts';

const encode = (text: string) => new TextEncoder().encode(text);

/** Starts a worker and returns it with the port that normally leads to the other worker. */
function startWorker(name: string): { worker: Worker; port: MessagePort } {
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(join(import.meta.dirname, `../../dist/${name}.cjs`), { workerData: port1, transferList: [port1] });
  return { worker, port: port2 };
}

test('a cancelled index is not published, but its text is kept for the next change', async () => {
  const { worker, port } = startWorker('indexWorker');
  const cancelled = new CancellationFlag();
  cancelled.cancel();
  const send = (message: IndexWorkerMessage) => worker.postMessage(message);
  const insert = (text: string) => [{ startLine: 0, startCharacter: 0, endLine: 0, endCharacter: 0, text }];
  send({ type: 'document/open', documentId: 'a', version: 1, isJson: false, source: encode('a: 1\n'), cancellation: cancelled.memory });
  send({ type: 'document/change', documentId: 'a', version: 2, changes: insert('b: 2\n'), cancellation: cancelled.memory });
  send({ type: 'document/open', documentId: 'other', version: 3, isJson: false, source: encode('x: 1\n'), cancellation: new CancellationFlag().memory });
  send({ type: 'document/change', documentId: 'a', version: 4, changes: insert('c: 3\n'), cancellation: new CancellationFlag().memory });
  const published: PublishIndexMessage[] = [];
  while (published.length < 2) published.push((await once(port, 'message'))[0]);
  assert.deepEqual(published.map(({ documentId, version }) => [documentId, version]), [['other', 3], ['a', 4]]);
  assert.equal(new TextDecoder().decode(published[1].index.source), 'c: 3\nb: 2\na: 1\n');
  assert.equal(published[1].index.recordCount, 4);
  await worker.terminate();
});

test('the query worker rejects an older index and stops only the cancelled search', async () => {
  const { worker, port } = startWorker('queryWorker');
  for (const [version, text] of [[2, 'new: 1\n'], [1, 'old: 1\n']] as const) {
    port.postMessage({ type: 'index/publish', documentId: 'a', version, index: scan(encode(text), false) } satisfies QueryWorkerMessage);
  }
  const cancelled = new CancellationFlag(), wanted = new CancellationFlag();
  const search = (id: number, documentId: string, { memory }: CancellationFlag) =>
    port.postMessage({ type: 'search/file', id, documentId, version: 1, query: '*', cancellation: memory } satisfies QueryWorkerMessage);
  cancelled.cancel();
  search(1, 'a', cancelled);
  search(2, 'a', wanted);
  search(3, 'closed', wanted);
  port.postMessage({ type: 'document/close', documentId: 'closed' } satisfies QueryWorkerMessage);
  const responses: QueryResponse[] = [];
  while (responses.length < 3) responses.push((await once(worker, 'message'))[0]);
  assert.deepEqual(
    responses.map(({ id, version, result }) => [id, version, (result as SearchResult | undefined)?.hits.map((hit) => hit.path)]),
    [[1, 2, undefined], [2, 2, ['.new']], [3, 1, undefined]],
  );
  await worker.terminate();
});
