/**
 * Connects the extension to the search workers.
 *
 * This file imports only types from VS Code, so it can be tested without it.
 *
 * @module
 */
import { join } from 'node:path';
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import type * as vscode from 'vscode';
import { CancellationFlag } from './engine/cancellation.ts';
import type {
  ChangeDocumentMessage, IndexWorkerMessage, OpenDocumentMessage, PathAtMessage, QueryRequest, QueryResponse,
  SearchFileMessage,
} from './engine/messages.ts';
import type { SearchResult } from './engine/query.ts';

/** Applying a change copies the text, so the client sends the whole text if there are more changes than this. */
const MAX_CHANGES = 10;
/** Memory for JavaScript objects in one worker. Text and indexes are stored outside of it. */
const MAX_WORKER_HEAP_MB = 512;

interface SearchWorkers {
  /** Indexes documents. */
  index: Worker;
  /** Answers searches. */
  query: Worker;
}

/** The text of a document that the workers have, or will have soon. */
interface SentDocument {
  /** Version number from VS Code. It starts again when a document is reopened. */
  documentVersion: number;
  /** Version number for the workers. It only goes up. */
  version: number;
  /** Cancels the indexing of this version. */
  indexingFlag: CancellationFlag;
}

/** The fields that are different for each type of request. */
type RequestContent = Pick<SearchFileMessage, 'type' | 'query'> | Pick<PathAtMessage, 'type' | 'line' | 'character'>;

/** A request that has no response yet. */
interface PendingRequest {
  document: vscode.TextDocument;
  content: RequestContent;
  cancellationFlag: CancellationFlag;
  /** True if the workers already stopped once during this request. */
  isRetry: boolean;
  resolve: (result: QueryResponse['result']) => void;
  reject: (error: Error) => void;
}

/**
 * Searches documents in worker threads, so that VS Code stays responsive.
 *
 * ```ts
 * const client = new SearchClient(workerFolder);
 * const result = await client.search(document, 'spec.replicas', new CancellationFlag());
 * ```
 *
 * Call `changeDocument` after every edit and `closeDocument` when a document closes.
 *
 * The workers start when they are first needed. If one stops because of an error, both start
 * again and the client repeats all open requests once.
 */
export class SearchClient {
  private readonly workerFolder: string;
  private workers: SearchWorkers | undefined;
  private readonly sentDocuments = new Map<string, SentDocument>();
  private lastVersion = 0;
  private lastRequestId = 0;
  private readonly pendingRequests = new Map<number, PendingRequest>();

  /** @param workerFolder - Folder that contains the bundled workers. */
  constructor(workerFolder: string) {
    this.workerFolder = workerFolder;
  }

  /**
   * Prepares a document for searching, unless this version was already sent to the workers.
   *
   * Searching does this too. Calling it earlier makes the first search faster.
   *
   * @returns The version number for the workers.
   */
  indexDocument(document: vscode.TextDocument): number {
    const sent = this.sentDocuments.get(document.uri.toString());
    if (sent?.documentVersion === document.version) return sent.version;
    const source = new TextEncoder().encode(document.getText());
    return this.sendText(document, { type: 'document/open', isJson: document.languageId.startsWith('json'), source }, [source.buffer]);
  }

  /** Updates a document after an edit. Does nothing if the document was not indexed before. */
  changeDocument({ document, contentChanges }: Pick<vscode.TextDocumentChangeEvent, 'document' | 'contentChanges'>): void {
    const sent = this.sentDocuments.get(document.uri.toString());
    if (!sent) return;
    if (document.version !== sent.documentVersion + 1 || contentChanges.length > MAX_CHANGES) {
      this.indexDocument(document);
      return;
    }
    const changes = contentChanges.map(({ range: { start, end }, text }) => ({
      startLine: start.line, startCharacter: start.character, endLine: end.line, endCharacter: end.character, text,
    }));
    this.sendText(document, { type: 'document/change', changes });
  }

  /** Releases the memory of a document. */
  closeDocument(document: vscode.TextDocument): void {
    const documentId = document.uri.toString(), sent = this.sentDocuments.get(documentId);
    if (!sent) return;
    sent.indexingFlag.cancel();
    this.sentDocuments.delete(documentId);
    this.workers?.index.postMessage({ type: 'document/close', documentId } satisfies IndexWorkerMessage);
  }

  /**
   * Searches the current text of a document.
   *
   * @param query - The query, such as `spec.replicas`.
   * @param cancellationFlag - A new flag for this search.
   * @returns The result, or `undefined` if the search was cancelled or the document was edited or
   * closed in the meantime.
   * @throws If a worker stops during the search and stops again when the search is repeated.
   */
  search(document: vscode.TextDocument, query: string, cancellationFlag: CancellationFlag): Promise<SearchResult | undefined> {
    return this.request(document, { type: 'search/file', query }, cancellationFlag) as Promise<SearchResult | undefined>;
  }

  /**
   * Returns the path of the key at a position, or an empty string if there is none.
   *
   * The result is `undefined` if the document was edited or closed in the meantime.
   *
   * @throws In the same cases as `search`.
   */
  getPathAt(document: vscode.TextDocument, { line, character }: vscode.Position): Promise<string | undefined> {
    return this.request(document, { type: 'path/at', line, character }, new CancellationFlag()) as Promise<string | undefined>;
  }

  /** Stops the workers. The promises of open requests stay pending. */
  dispose(): void {
    this.stopWorkers();
  }

  /**
   * Sends a new version to the index worker and cancels the indexing of the previous one.
   *
   * @returns The version number for the workers.
   */
  private sendText(
    document: vscode.TextDocument,
    content: Pick<OpenDocumentMessage, 'type' | 'isJson' | 'source'> | Pick<ChangeDocumentMessage, 'type' | 'changes'>,
    transferList: ArrayBuffer[] = [],
  ): number {
    const documentId = document.uri.toString();
    this.sentDocuments.get(documentId)?.indexingFlag.cancel();
    const version = ++this.lastVersion, indexingFlag = new CancellationFlag();
    const message: IndexWorkerMessage = { ...content, documentId, version, cancellationMemory: indexingFlag.memory };
    this.getWorkers().index.postMessage(message, transferList);
    this.sentDocuments.set(documentId, { documentVersion: document.version, version, indexingFlag });
    return version;
  }

  private request(document: vscode.TextDocument, content: RequestContent, cancellationFlag: CancellationFlag): Promise<QueryResponse['result']> {
    return new Promise((resolve, reject) => this.sendRequest({ document, content, cancellationFlag, isRetry: false, resolve, reject }));
  }

  /** Sends a request, together with the text of its document if the workers do not have it. */
  private sendRequest(request: PendingRequest): void {
    const { document, content, cancellationFlag } = request;
    if (cancellationFlag.isCancelled || document.isClosed) {
      request.resolve(undefined);
      return;
    }
    const version = this.indexDocument(document), id = ++this.lastRequestId;
    const message: QueryRequest = { ...content, id, documentId: document.uri.toString(), version, cancellationMemory: cancellationFlag.memory };
    this.pendingRequests.set(id, request);
    this.getWorkers().query.postMessage(message);
  }

  private handleResponse({ id, documentId, version, result }: QueryResponse): void {
    const request = this.pendingRequests.get(id);
    this.pendingRequests.delete(id);
    // A result can arrive after a cancellation or an edit, so check that it is still wanted.
    const isCurrent = this.sentDocuments.get(documentId)?.version === version && !request?.cancellationFlag.isCancelled;
    request?.resolve(isCurrent ? result : undefined);
  }

  private getWorkers(): SearchWorkers {
    if (!this.workers) {
      const { port1, port2 } = new MessageChannel();
      this.workers = { index: this.startWorker('indexWorker.cjs', port1), query: this.startWorker('queryWorker.cjs', port2) };
      this.workers.query.on('message', (response: QueryResponse) => this.handleResponse(response));
    }
    return this.workers;
  }

  /** @param port - Connects the worker to the other worker. */
  private startWorker(fileName: string, port: MessagePort): Worker {
    const worker = new Worker(join(this.workerFolder, fileName), {
      workerData: port, transferList: [port], resourceLimits: { maxOldGenerationSizeMb: MAX_WORKER_HEAP_MB },
    });
    worker.on('error', () => {}); // The `exit` event follows. Without this listener, the error would reach VS Code.
    worker.on('exit', () => {
      if (worker === this.workers?.index || worker === this.workers?.query) this.restart();
    });
    return worker;
  }

  /** Starts new workers and repeats the open requests. A request that already failed once is rejected. */
  private restart(): void {
    for (const request of this.stopWorkers()) {
      if (request.isRetry) request.reject(new Error('the search worker stopped twice'));
      else this.sendRequest({ ...request, isRetry: true });
    }
  }

  /**
   * Stops both workers, because one is of no use without the other.
   *
   * @returns The requests that were still open.
   */
  private stopWorkers(): PendingRequest[] {
    const requests = [...this.pendingRequests.values()];
    void this.workers?.index.terminate();
    void this.workers?.query.terminate();
    this.workers = undefined;
    this.sentDocuments.clear();
    this.pendingRequests.clear();
    return requests;
  }
}
