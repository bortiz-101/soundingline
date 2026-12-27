/**
 * Worker thread that keeps the index of every open document and answers searches.
 *
 * @module
 */
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import type { PublishIndexMessage, QueryWorkerMessage, ResourceHit, SearchFileMessage, SearchResponse } from './messages.ts';
import { Query, readText, type Hit } from './query.ts';
import {
  KIND_DOCUMENT, OFFSET_KEY_END, OFFSET_KEY_START, OFFSET_LINE, OFFSET_META, OFFSET_PARENT, OFFSET_VALUE_END,
  OFFSET_VALUE_START, RECORD_SIZE, type DocumentIndex,
} from './scan.ts';

const MAX_HITS = 200;

/** The newest index of each document. */
const published = new Map<string, PublishIndexMessage>();
/** Searches for a version that is not indexed yet. */
let waitingSearches: SearchFileMessage[] = [];

function handleMessage(message: QueryWorkerMessage): void {
  switch (message.type) {
    case 'index/publish': {
      published.set(message.documentId, message);
      const searches = waitingSearches;
      waitingSearches = [];
      searches.forEach(searchFile);
      break;
    }
    case 'document/close':
      published.delete(message.documentId);
      break;
    case 'search/file':
      searchFile(message);
      break;
  }
}

function searchFile(message: SearchFileMessage): void {
  const current = published.get(message.documentId);
  if (!current || current.version < message.version) {
    waitingSearches.push(message);
    return;
  }
  const { index } = current;
  const { hits, total } = new Query(message.query).run(index, MAX_HITS);
  const response: SearchResponse = { id: message.id, hits: addResources(index, hits), total, isApproximate: index.isApproximate };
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
