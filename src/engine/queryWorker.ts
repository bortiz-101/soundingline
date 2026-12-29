/**
 * Worker thread that keeps the index of every open document and answers searches.
 *
 * @module
 */
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import { createCancellationCheck } from './cancellation.ts';
import type { PublishIndexMessage, QueryRequest, QueryResponse, QueryWorkerMessage, ResourceHit } from './messages.ts';
import { findPathAt, Query, readText, type Hit } from './query.ts';
import {
  KIND_DOCUMENT, OFFSET_KEY_END, OFFSET_KEY_START, OFFSET_LINE, OFFSET_META, OFFSET_PARENT, OFFSET_VALUE_END,
  OFFSET_VALUE_START, RECORD_SIZE, type DocumentIndex,
} from './scan.ts';

const MAX_HITS = 200;

/** The newest index of each document. */
const published = new Map<string, PublishIndexMessage>();
/** Requests for a version that is not indexed yet. */
let waitingRequests: QueryRequest[] = [];

function handleMessage(message: QueryWorkerMessage): void {
  const { documentId } = message;
  switch (message.type) {
    case 'index/publish': {
      // An older index never replaces a newer one.
      if (message.version <= (published.get(documentId)?.version ?? 0)) break;
      published.set(documentId, message);
      const requests = waitingRequests;
      waitingRequests = [];
      requests.forEach(answer);
      break;
    }
    case 'document/close': {
      published.delete(documentId);
      const isClosed = (request: QueryRequest) => request.documentId === documentId;
      for (const { id, version } of waitingRequests.filter(isClosed)) respond({ id, documentId, version });
      waitingRequests = waitingRequests.filter((request) => !isClosed(request));
      break;
    }
    default:
      answer(message);
  }
}

function answer(request: QueryRequest): void {
  const { id, documentId } = request;
  const current = published.get(documentId);
  if (!current || current.version < request.version) {
    waitingRequests.push(request);
    return;
  }
  const { index, version } = current;
  if (request.type === 'path/at') {
    respond({ id, documentId, version, result: findPathAt(index, request.line, request.character) });
    return;
  }
  const found = new Query(request.query).run(index, MAX_HITS, createCancellationCheck(request.cancellation));
  const result = found && { hits: addResources(index, found.hits), total: found.total, isApproximate: index.isApproximate };
  respond({ id, documentId, version, result });
}

function respond(response: QueryResponse): void {
  parentPort!.postMessage(response);
}

/** Adds the resource to each hit. Hits and records are both in file order, so one pass is enough. */
function addResources(index: DocumentIndex, hits: Hit[]): ResourceHit[] {
  const { records, recordCount } = index;
  const isDocument = (record: number) => (records[record * RECORD_SIZE + OFFSET_META] & 255) === KIND_DOCUMENT;
  let nextDocument = 0, resource = '';
  return hits.map((hit) => {
    while (nextDocument < recordCount && records[nextDocument * RECORD_SIZE + OFFSET_LINE] <= hit.line) {
      const document = nextDocument;
      let kind = '', name = '', metadata = -1;
      for (nextDocument++; nextDocument < recordCount && !isDocument(nextDocument); nextDocument++) {
        const start = nextDocument * RECORD_SIZE, parent = records[start + OFFSET_PARENT];
        if (parent !== document && parent !== metadata) continue;
        const key = readText(index, records[start + OFFSET_KEY_START], records[start + OFFSET_KEY_END]);
        const readValue = () => readText(index, records[start + OFFSET_VALUE_START], records[start + OFFSET_VALUE_END]);
        if (parent === metadata) {
          if (key === 'name') name = readValue();
        } else if (key === 'kind') {
          kind = readValue();
        } else if (key === 'metadata') {
          metadata = nextDocument;
        }
      }
      resource = [kind, name].filter(Boolean).join('/');
    }
    return { ...hit, resource };
  });
}

parentPort!.on('message', handleMessage);
(workerData as MessagePort).on('message', handleMessage); // Messages from the index worker.
