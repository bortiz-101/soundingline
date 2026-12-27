/**
 * Connects the extension to the search workers.
 *
 * @module
 */
import { join } from 'node:path';
import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import * as vscode from 'vscode';
import type {
  CloseDocumentMessage, FileSearchResult, OpenDocumentMessage, SearchFileMessage, SearchResponse,
} from './engine/messages.ts';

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
}

/**
 * Searches documents in worker threads, so that VS Code stays responsive.
 *
 * The workers start when they are first needed, and again after a crash.
 */
export class SearchClient implements vscode.Disposable {
  private workers: SearchWorkers | undefined;
  private readonly sentDocuments = new Map<string, SentDocument>();
  private lastVersion = 0;
  private lastRequestId = 0;
  /** Functions that deliver a response, by request ID. */
  private readonly pending = new Map<number, (response: SearchResponse) => void>();

  private readonly closeSubscription = vscode.workspace.onDidCloseTextDocument((document) => {
    const documentId = document.uri.toString();
    if (!this.sentDocuments.delete(documentId)) return;
    this.workers?.query.postMessage({ type: 'document/close', documentId } satisfies CloseDocumentMessage);
  });

  /**
   * Sends the text of a document to the index worker, unless it already has this version.
   *
   * @returns The version number for the workers.
   */
  indexDocument(document: vscode.TextDocument): number {
    const documentId = document.uri.toString();
    const sent = this.sentDocuments.get(documentId);
    if (sent?.documentVersion === document.version) return sent.version;
    const version = ++this.lastVersion;
    const source = new TextEncoder().encode(document.getText());
    const message: OpenDocumentMessage = {
      type: 'document/open', documentId, version, isJson: document.languageId.startsWith('json'), source,
    };
    this.getWorkers().index.postMessage(message, [source.buffer]);
    this.sentDocuments.set(documentId, { documentVersion: document.version, version });
    return version;
  }

  /**
   * Searches the current text of a document.
   *
   * The promise stays pending if a worker stops before the answer arrives.
   */
  async search(document: vscode.TextDocument, query: string): Promise<FileSearchResult> {
    const documentId = document.uri.toString();
    const version = this.indexDocument(document);
    const id = ++this.lastRequestId;
    const message: SearchFileMessage = { type: 'search/file', id, documentId, version, query };
    this.getWorkers().query.postMessage(message);
    const { result } = await new Promise<SearchResponse>((resolve) => this.pending.set(id, resolve));
    if (result) return result;
    // The index was removed to save memory, so send the text again.
    if (this.sentDocuments.get(documentId)?.version === version) this.sentDocuments.delete(documentId);
    return this.search(document, query);
  }

  dispose(): void {
    this.closeSubscription.dispose();
    this.stopWorkers();
  }

  private getWorkers(): SearchWorkers {
    if (!this.workers) {
      const { port1, port2 } = new MessageChannel();
      this.workers = { index: this.startWorker('indexWorker.cjs', port1), query: this.startWorker('queryWorker.cjs', port2) };
      this.workers.query.on('message', (response: SearchResponse) => {
        this.pending.get(response.id)?.(response);
        this.pending.delete(response.id);
      });
    }
    return this.workers;
  }

  /** @param port - Connects the worker to the other worker. */
  private startWorker(fileName: string, port: MessagePort): Worker {
    const worker = new Worker(join(__dirname, fileName), { workerData: port, transferList: [port] });
    worker.on('error', () => {
      // One worker is of no use without the other, so the next search starts both again.
      this.stopWorkers();
      void vscode.window.showErrorMessage('Soundingline: the search worker stopped. Run the command again.');
    });
    return worker;
  }

  private stopWorkers(): void {
    void this.workers?.index.terminate();
    void this.workers?.query.terminate();
    this.workers = undefined;
    this.sentDocuments.clear();
    this.pending.clear();
  }
}
