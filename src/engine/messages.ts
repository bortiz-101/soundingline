/**
 * Messages between the extension and its two worker threads.
 *
 * ```text
 * extension --- document/open, document/close ---> index worker
 *                                                       | index/publish, document/close
 *                                                       v
 * extension --- search/file ---------------------> query worker --- SearchResponse ---> extension
 * ```
 *
 * @module
 */
import type { Hit } from './query.ts';
import type { DocumentIndex } from './scan.ts';

/** Sends the full text of a document. */
export interface OpenDocumentMessage {
  type: 'document/open';
  documentId: string;
  /** Must increase each time that text is sent, also when a document is closed and opened again. */
  version: number;
  isJson: boolean;
  /** The text as UTF-8. */
  source: Uint8Array<ArrayBuffer>;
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

/** Searches a document. The worker waits until `version` is indexed. */
export interface SearchFileMessage {
  type: 'search/file';
  /** Returned in the response. */
  id: number;
  documentId: string;
  version: number;
  query: string;
}

/** Messages that the index worker accepts. */
export type IndexWorkerMessage = OpenDocumentMessage | CloseDocumentMessage;

/** Messages that the query worker accepts. */
export type QueryWorkerMessage = PublishIndexMessage | CloseDocumentMessage | SearchFileMessage;

/** A search hit and the Kubernetes resource that contains it. */
export interface ResourceHit extends Hit {
  /** Kind and name, such as `Deployment/web`. Empty if the document has neither. */
  resource: string;
}

/** Reply to a `search/file` message. */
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
