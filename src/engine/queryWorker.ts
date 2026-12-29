/**
 * Worker thread that keeps the index of every open document and answers requests.
 *
 * @module
 */
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import { createCancellationCheck } from './cancellation.ts';
import type { PublishIndexMessage, QueryRequest, QueryResponse, QueryWorkerMessage } from './messages.ts';
import { findPathAt, Query } from './query.ts';

const MAX_HITS = 200;

/** The newest index of each document. */
const publishedIndexes = new Map<string, PublishIndexMessage>();
/** Requests for a version that is not indexed yet. */
let waitingRequests: QueryRequest[] = [];

function handleMessage(message: QueryWorkerMessage): void {
  const { documentId } = message;
  switch (message.type) {
    case 'index/publish': {
      // An older index never replaces a newer one.
      if (message.version <= (publishedIndexes.get(documentId)?.version ?? 0)) break;
      publishedIndexes.set(documentId, message);
      const requests = waitingRequests;
      waitingRequests = [];
      requests.forEach(answerRequest);
      break;
    }
    case 'document/close': {
      publishedIndexes.delete(documentId);
      const isClosed = (request: QueryRequest) => request.documentId === documentId;
      for (const { id, version } of waitingRequests.filter(isClosed)) sendResponse({ id, documentId, version });
      waitingRequests = waitingRequests.filter((request) => !isClosed(request));
      break;
    }
    default:
      answerRequest(message);
  }
}

/** Answers a request, or keeps it until the index of its document is ready. */
function answerRequest(request: QueryRequest): void {
  const { id, documentId } = request;
  const current = publishedIndexes.get(documentId);
  if (!current || current.version < request.version) {
    waitingRequests.push(request);
    return;
  }
  const { index, version } = current;
  const result = request.type === 'path/at'
    ? findPathAt(index, request.line, request.character)
    : new Query(request.query).run(index, MAX_HITS, createCancellationCheck(request.cancellationMemory));
  sendResponse({ id, documentId, version, result });
}

function sendResponse(response: QueryResponse): void {
  parentPort!.postMessage(response);
}

parentPort!.on('message', handleMessage);
(workerData as MessagePort).on('message', handleMessage); // Messages from the index worker.
