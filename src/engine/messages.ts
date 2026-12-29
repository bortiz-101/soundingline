/**
 * Messages between the extension and its two worker threads.
 *
 * ```text
 * extension --- document/open, document/change, document/close ---> index worker
 *                                                                        |
 *                                                                        | index/publish, document/close
 *                                                                        v
 * extension --- search/file, path/at -----------------------------> query worker --- QueryResponse ---> extension
 * ```
 *
 * Messages that start work also carry the memory of a cancellation flag. The threads share nothing
 * else. See `cancellation.ts`.
 *
 * @module
 */
import type { CancellationMemory } from './cancellation.ts';
import type { Hit } from './query.ts';
import type { DocumentIndex } from './scan.ts';
import type { TextChange } from './textChange.ts';

/** Sends the full text of a document. */
export interface OpenDocumentMessage {
  type: 'document/open';
  documentId: string;
  /** Increases with every open and change message. It does not start again when a document is reopened. */
  version: number;
  isJson: boolean;
  /** The text as UTF-8. */
  source: Uint8Array<ArrayBuffer>;
  /** Cancels the indexing. The worker still keeps the text, because later changes build on it. */
  cancellationMemory: CancellationMemory;
}

/** Sends the edits since the previous message about an open document. */
export interface ChangeDocumentMessage {
  type: 'document/change';
  documentId: string;
  version: number;
  /** The worker applies these in order. Each position refers to the text after the change before it. */
  changes: TextChange[];
  /** Cancels the indexing. The worker still applies the changes, because later ones build on them. */
  cancellationMemory: CancellationMemory;
}

/** Hands a finished index to the query worker. */
export interface PublishIndexMessage {
  type: 'index/publish';
  documentId: string;
  version: number;
  index: DocumentIndex;
}

/**
 * Releases the memory of a document.
 *
 * The index worker passes this on, so that it cannot overtake an index that is still being built.
 */
export interface CloseDocumentMessage {
  type: 'document/close';
  documentId: string;
}

/** Fields that all requests to the query worker have in common. */
interface BaseQueryRequest {
  /** Returned in the response. */
  id: number;
  documentId: string;
  /** The worker waits until this version or a newer one is indexed. */
  version: number;
  /** Cancels a search. Other requests are too short to check it. */
  cancellationMemory: CancellationMemory;
}

/** Searches a document. The response contains a `SearchResult`. */
export interface SearchFileMessage extends BaseQueryRequest {
  type: 'search/file';
  query: string;
}

/** Asks for the path of the key at a position. The response contains a string, which is empty if there is no key. */
export interface PathAtMessage extends BaseQueryRequest {
  type: 'path/at';
  /** Line number, counted from 0. */
  line: number;
  /** Column in UTF-16 code units. */
  character: number;
}

/** Messages that the index worker accepts. */
export type IndexWorkerMessage = OpenDocumentMessage | ChangeDocumentMessage | CloseDocumentMessage;

/** Messages that the query worker answers with a `QueryResponse`. */
export type QueryRequest = SearchFileMessage | PathAtMessage;

/** Messages that the query worker accepts. */
export type QueryWorkerMessage = PublishIndexMessage | CloseDocumentMessage | QueryRequest;

/** A search hit and the Kubernetes resource that contains it. */
export interface ResourceHit extends Hit {
  /** Kind and name, such as `Deployment/web`. Empty if the document has neither. */
  resource: string;
}

/** The matches of a search. */
export interface SearchResult {
  /** The first matches, in file order. */
  hits: ResourceHit[];
  /** Number of matches, including those not in `hits`. */
  total: number;
  /** True if the file contains templates, which can make results incomplete. */
  isApproximate: boolean;
}

/** Reply of the query worker. Every request gets exactly one. */
export interface QueryResponse {
  /** The ID from the request. */
  id: number;
  documentId: string;
  /** The version that the result belongs to. It can be newer than the requested one. */
  version: number;
  /** Not set if the request was cancelled or its document was closed. */
  result?: SearchResult | string;
}
