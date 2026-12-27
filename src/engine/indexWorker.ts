/**
 * Worker thread that indexes documents and passes the result to the query worker.
 *
 * Indexing has its own thread, so that a search in one document does not wait while another
 * document is indexed.
 *
 * @module
 */
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import type { IndexWorkerMessage, PublishIndexMessage } from './messages.ts';
import { scan } from './scan.ts';

/** Connects this thread to the query worker. */
const queryPort = workerData as MessagePort;

parentPort!.on('message', (request: IndexWorkerMessage) => {
  if (request.type === 'document/close') {
    queryPort.postMessage(request);
    return;
  }
  const { documentId, version, isJson, source } = request;
  const index = scan(source, isJson);
  const message: PublishIndexMessage = { type: 'index/publish', documentId, version, index };
  // This moves the memory to the query worker instead of copying it.
  queryPort.postMessage(message, [index.source.buffer, index.records.buffer, index.lineStarts.buffer]);
});
