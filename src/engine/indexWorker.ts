/**
 * Worker thread that indexes documents and passes the result to the query worker.
 *
 * Indexing has its own thread, so that a search in one document does not wait while another
 * document is indexed.
 *
 * @module
 */
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import { createCancellationCheck } from './cancellation.ts';
import type { IndexWorkerMessage, PublishIndexMessage } from './messages.ts';
import { findLineStarts, scan } from './scan.ts';
import { applyChange, type Text } from './textChange.ts';

/** Connects this thread to the query worker. */
const queryPort = workerData as MessagePort;
/** The current text of each open document. */
const documents = new Map<string, Text & { isJson: boolean }>();

parentPort!.on('message', (message: IndexWorkerMessage) => {
  const { documentId } = message;
  if (message.type === 'document/close') {
    documents.delete(documentId);
    queryPort.postMessage(message);
    return;
  }

  // Update the text even if the indexing is already cancelled, because the next change needs it.
  let text: Text, isJson: boolean;
  if (message.type === 'document/open') {
    text = { source: message.source, lineStarts: findLineStarts(message.source) };
    isJson = message.isJson;
  } else {
    const document = documents.get(documentId)!;
    text = message.changes.reduce(applyChange, document);
    isJson = document.isJson;
  }
  documents.set(documentId, { ...text, isJson });

  const index = scan(text.source, isJson, createCancellationCheck(message.cancellation), text.lineStarts);
  if (!index) return; // A newer version follows, or the document was closed.
  // This thread still needs the text, so the query worker gets a copy. All of it moves without being copied again.
  const source = text.source.slice(), lineStarts = text.lineStarts.slice();
  const publishMessage: PublishIndexMessage = {
    type: 'index/publish', documentId, version: message.version, index: { ...index, source, lineStarts },
  };
  queryPort.postMessage(publishMessage, [source.buffer, lineStarts.buffer, index.records.buffer]);
});
