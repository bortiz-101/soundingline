/**
 * Connects the extension to the search workers.
 *
 * This file only uses the types of VS Code, so it can be tested without it.
 *
 * @module
 */
import { join } from 'node:path';
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import type * as vscode from 'vscode';
import { CancellationFlag } from './engine/cancellation.ts';
import type {
  ChangeDocumentMessage, IndexWorkerMessage, OpenDocumentMessage, PathAtMessage, QueryRequest, QueryResponse,
  SearchFileMessage, SearchResult,
} from './engine/messages.ts';

/** Each change copies the text once. With more changes than this, it is faster to send the text again. */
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
  /** Version number from VS Code. It starts again when a document is closed and opened. */
  documentVersion: number;
  /** Version number for the workers. It never starts again. */
  version: number;
  lineEnding: vscode.EndOfLine;
  /** Cancels the indexing of this version. */
  indexing: CancellationFlag;
}

/** The part of a request that differs between its types. */
type RequestContent = Pick<SearchFileMessage, 'type' | 'query'> | Pick<PathAtMessage, 'type' | 'line' | 'character'>;

/** A request that has no response yet. */
interface PendingRequest {
  document: vscode.TextDocument;
  content: RequestContent;
  cancellation: CancellationFlag;
  /** True if the workers already stopped once during this request. */
  isRetry: boolean;
  resolve: (result: QueryResponse['result']) => void;
  reject: (error: Error) => void;
}

/**
 * Searches documents in worker threads, so that VS Code stays responsive.
 *
 * The workers start when they are first needed. If one stops because of an error, both start
 * again and open requests are repeated once.
 */
export class SearchClient {
  private readonly workerFolder: string;
  private workers: SearchWorkers | undefined;
  private readonly sentDocuments = new Map<string, SentDocument>();
  private lastVersion = 0;
  private lastRequestId = 0;
  private readonly pending = new Map<number, PendingRequest>();

  /** @param workerFolder - Folder that contains the bundled workers. */
  constructor(workerFolder: string) {
    this.workerFolder = workerFolder;
  }

  /**
   * Sends the text of a document to the index worker, unless it already has this version.
   *
   * @returns The version number for the workers.
   */
  indexDocument(document: vscode.TextDocument): number {
    const sent = this.sentDocuments.get(document.uri.toString());
    if (sent?.documentVersion === document.version) return sent.version;
    const source = new TextEncoder().encode(document.getText());
    return this.sendText(document, { type: 'document/open', isJson: document.languageId.startsWith('json'), source }, [source.buffer]);
  }

  /** Updates a document after an edit. Does nothing if the document was never searched. */
  changeDocument({ document, contentChanges }: Pick<vscode.TextDocumentChangeEvent, 'document' | 'contentChanges'>): void {
    const sent = this.sentDocuments.get(document.uri.toString());
    if (!sent || sent.documentVersion === document.version) return;
    const canSendChanges = document.version === sent.documentVersion + 1 && document.eol === sent.lineEnding
      && contentChanges.length > 0 && contentChanges.length <= MAX_CHANGES;
    if (!canSendChanges) {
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
    sent.indexing.cancel();
    this.sentDocuments.delete(documentId);
    this.workers?.index.postMessage({ type: 'document/close', documentId } satisfies IndexWorkerMessage);
  }

  /**
   * Searches the current text of a document.
   *
   * @returns The result, or `undefined` if the search was cancelled or the document has changed since.
   * @throws If a worker stops during the search and again when the search is repeated.
   */
  search(document: vscode.TextDocument, query: string, cancellation: CancellationFlag): Promise<SearchResult | undefined> {
    return this.request(document, { type: 'search/file', query }, cancellation) as Promise<SearchResult | undefined>;
  }

  /**
   * Returns the path of the key at a position, or an empty string if there is none.
   *
   * It returns `undefined` and throws in the same cases as `search`.
   */
  getPathAt(document: vscode.TextDocument, { line, character }: vscode.Position): Promise<string | undefined> {
    return this.request(document, { type: 'path/at', line, character }, new CancellationFlag()) as Promise<string | undefined>;
  }

  /** Stops the workers. Open requests get `undefined`. */
  dispose(): void {
    for (const request of this.stopWorkers()) request.resolve(undefined);
  }

  private sendText(
    document: vscode.TextDocument,
    content: Pick<OpenDocumentMessage, 'type' | 'isJson' | 'source'> | Pick<ChangeDocumentMessage, 'type' | 'changes'>,
    transferList: ArrayBuffer[] = [],
  ): number {
    const documentId = document.uri.toString();
    this.sentDocuments.get(documentId)?.indexing.cancel();
    const version = ++this.lastVersion, indexing = new CancellationFlag();
    const message: IndexWorkerMessage = { ...content, documentId, version, cancellation: indexing.memory };
    this.getWorkers().index.postMessage(message, transferList);
    this.sentDocuments.set(documentId, { documentVersion: document.version, version, lineEnding: document.eol, indexing });
    return version;
  }

  private request(document: vscode.TextDocument, content: RequestContent, cancellation: CancellationFlag): Promise<QueryResponse['result']> {
    return new Promise((resolve, reject) => this.sendRequest({ document, content, cancellation, isRetry: false, resolve, reject }));
  }

  private sendRequest(request: PendingRequest): void {
    const { document, content, cancellation } = request;
    if (cancellation.isCancelled || document.isClosed) {
      request.resolve(undefined);
      return;
    }
    const version = this.indexDocument(document), id = ++this.lastRequestId;
    const message: QueryRequest = { ...content, id, documentId: document.uri.toString(), version, cancellation: cancellation.memory };
    this.pending.set(id, request);
    this.getWorkers().query.postMessage(message);
  }

  private handleResponse({ id, documentId, version, result }: QueryResponse): void {
    const request = this.pending.get(id);
    this.pending.delete(id);
    // A cancelled worker can still finish, so check again that the result is wanted and up to date.
    const isCurrent = this.sentDocuments.get(documentId)?.version === version && !request?.cancellation.isCancelled;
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

  /** Repeats the open requests in new workers, which also sends their documents again. */
  private restart(): void {
    for (const request of this.stopWorkers()) {
      if (request.isRetry) request.reject(new Error('the search worker stopped twice'));
      else this.sendRequest({ ...request, isRetry: true });
    }
  }

  /** Stops both workers, because one is of no use without the other. Returns the open requests. */
  private stopWorkers(): PendingRequest[] {
    const requests = [...this.pending.values()];
    void this.workers?.index.terminate();
    void this.workers?.query.terminate();
    this.workers = undefined;
    this.sentDocuments.clear();
    this.pending.clear();
    return requests;
  }
}
