/**
 * Connects the extension to the search worker.
 *
 * @module
 */
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import * as vscode from 'vscode';
import type { SearchResponse, WorkerRequest } from './engine/worker.ts';

/**
 * Searches documents in a worker thread, so that VS Code stays responsive.
 *
 * The worker starts when it is first needed, and again after a crash.
 */
export class SearchClient implements vscode.Disposable {
  private worker: Worker | undefined;
  /** Identifies the text that the worker has indexed. */
  private indexedVersion = '';
  private lastRequestId = 0;
  /** Functions that deliver a response, by request ID. */
  private readonly pending = new Map<number, (response: SearchResponse) => void>();

  /** Sends the text of a document to the worker, unless the worker already has this version. */
  indexDocument(document: vscode.TextDocument): void {
    const version = `${document.uri}#${document.version}`;
    if (version === this.indexedVersion) return;
    const source = new TextEncoder().encode(document.getText());
    this.post({ type: 'open', isJson: document.languageId.startsWith('json'), source }, [source.buffer]);
    this.indexedVersion = version;
  }

  /**
   * Searches the current text of a document.
   *
   * The promise stays pending if the worker stops before it answers.
   */
  search(document: vscode.TextDocument, query: string): Promise<SearchResponse> {
    this.indexDocument(document);
    const id = ++this.lastRequestId;
    this.post({ type: 'search', id, query });
    return new Promise((resolve) => this.pending.set(id, resolve));
  }

  dispose(): void {
    void this.worker?.terminate();
  }

  private post(request: WorkerRequest, transfer: ArrayBuffer[] = []): void {
    this.worker ??= this.startWorker();
    this.worker.postMessage(request, transfer);
  }

  private startWorker(): Worker {
    const worker = new Worker(join(__dirname, 'worker.cjs'));
    worker.on('message', (response: SearchResponse) => {
      this.pending.get(response.id)?.(response);
      this.pending.delete(response.id);
    });
    worker.on('error', () => void vscode.window.showErrorMessage('Soundingline: the search worker stopped. Run the command again.'));
    worker.on('exit', () => {
      this.worker = undefined;
      this.indexedVersion = '';
      this.pending.clear();
    });
    return worker;
  }
}
