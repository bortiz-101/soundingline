/**
 * Worker thread that stores indexes and answers searches.
 *
 * @module
 */
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import { IndexStore } from './indexStore.ts';
import type { QueryWorkerMessage, ResourceHit, SearchFileMessage, SearchResponse } from './messages.ts';
import { Query, readText, type Hit } from './query.ts';
import {
  KIND_DOCUMENT, OFFSET_KEY_END, OFFSET_KEY_START, OFFSET_LINE, OFFSET_META, OFFSET_PARENT, OFFSET_VALUE_END,
  OFFSET_VALUE_START, RECORD_SIZE, type DocumentIndex,
} from './scan.ts';

const MAX_HITS = 200;
/** An index takes two to three times the size of its file, so this fits at least one 50 MB file. */
const MAX_INDEX_BYTES = 256 * 1024 * 1024;

const indexes = new IndexStore(MAX_INDEX_BYTES);
/** Searches for a version that is not indexed yet. */
let waitingSearches: SearchFileMessage[] = [];

function handleMessage(message: QueryWorkerMessage): void {
  switch (message.type) {
    case 'index/publish': {
      indexes.set(message.documentId, message.version, message.index);
      const searches = waitingSearches;
      waitingSearches = [];
      searches.forEach(searchFile);
      break;
    }
    case 'document/close':
      indexes.delete(message.documentId);
      break;
    case 'search/file':
      searchFile(message);
      break;
  }
}

function searchFile(message: SearchFileMessage): void {
  const entry = indexes.get(message.documentId);
  if (!entry || entry.version < message.version) {
    waitingSearches.push(message);
    return;
  }
  const response: SearchResponse = { id: message.id };
  if (entry.index) {
    const { hits, total } = new Query(message.query).run(entry.index, MAX_HITS);
    response.result = { hits: addResources(entry.index, hits), total, isApproximate: entry.index.isApproximate };
  }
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
