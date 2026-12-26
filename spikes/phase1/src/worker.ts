/**
 * Worker thread that indexes and searches the current file.
 *
 * The prototype uses one thread for everything. The product will use one thread for indexing
 * and another for queries.
 *
 * @module
 */
import { parentPort } from 'node:worker_threads';
import { Query, readText, type Hit } from '../../phase0/ts/query.ts';
import {
  KIND_DOCUMENT, OFFSET_KEY_END, OFFSET_KEY_START, OFFSET_LINE, OFFSET_META, OFFSET_PARENT, OFFSET_VALUE_END,
  OFFSET_VALUE_START, RECORD_SIZE, scan, type DocumentIndex,
} from '../../phase0/ts/scan.ts';

/** Messages that the worker accepts. Send `open` before the first `search`. */
export type WorkerRequest =
  | { type: 'open'; isJson: boolean; source: Uint8Array }
  | { type: 'search'; id: number; query: string };

/** A search hit and the Kubernetes resource that contains it. */
export interface ResourceHit extends Hit {
  /** Kind and name, such as `Deployment/web`. Empty if the document has neither. */
  resource: string;
}

/** Reply to a `search` message. */
export interface SearchResponse {
  /** The ID from the request. */
  id: number;
  /** The first matches, in file order. */
  hits: ResourceHit[];
  /** Number of matches, including those not in `hits`. */
  total: number;
  /** True if the file contains templates, which can make results incomplete. */
  isApproximate: boolean;
}

const MAX_HITS = 200;

let index: DocumentIndex;

parentPort!.on('message', (request: WorkerRequest) => {
  if (request.type === 'open') {
    index = scan(request.source, request.isJson, undefined, (byteLength) => new ArrayBuffer(byteLength))!;
    return;
  }
  const { hits, total } = new Query(request.query).run(index, MAX_HITS)!;
  const response: SearchResponse = { id: request.id, hits: addResources(hits), total, isApproximate: index.isApproximate };
  parentPort!.postMessage(response);
});

/** Adds the resource to each hit. Hits and records are both in file order, so one pass is enough. */
function addResources(hits: Hit[]): ResourceHit[] {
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
