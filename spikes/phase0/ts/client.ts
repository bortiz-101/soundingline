/**
 * Clients for the two engines that phase 0 compares.
 *
 * Both implement `EngineClient`, so the parity check and the benchmark can treat them alike.
 *
 * @module
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MessageChannel, Worker } from 'node:worker_threads';
import type { Hit } from './query.ts';
import type { TextChange, WorkerMessage, WorkerOptions } from './worker.ts';

/** Reply from an engine. Which fields are set depends on the request. */
export interface EngineResponse {
  cancelled?: boolean;
  /** The first matches of a search. */
  hits?: Hit[];
  /** Number of matches, including those not in `hits`. */
  total?: number;
  /** Document version that was searched. */
  version?: number;
  /** Number of records that were created. */
  records?: number;
  /** Hash of all records. */
  digest?: number;
  /** Number of problems found while scanning. */
  problems?: number;
  /** Time spent in the scanner, in milliseconds. */
  scanMs?: number;
}

/** A request that was sent to an engine. */
export interface PendingRequest {
  /** Pass this to `cancel` to stop the request. */
  id: number;
  response: Promise<EngineResponse>;
}

/** An engine that indexes and searches documents outside the main thread. */
export interface EngineClient {
  /** Resolves when the engine has started. */
  readonly ready: Promise<unknown>;

  /** Sends a document to the engine. The response arrives when the document is indexed. */
  openDocument(documentId: string, version: number, text: string, isJson: boolean): PendingRequest;

  /** Applies changes in order. The engine then rebuilds the index in the background. */
  changeDocument(documentId: string, version: number, changes: TextChange[]): void;

  /**
   * Searches an open document.
   *
   * @param waitForVersion - True to wait until `version` is indexed. False to search the newest
   * index that is ready.
   */
  searchDocument(documentId: string, version: number, query: string, waitForVersion: boolean): PendingRequest;

  /** Returns a hash of the document's records. */
  getDigest(documentId: string): PendingRequest;

  /** Reads and indexes files. Paths are relative to the root folder. */
  indexWorkspace(paths: string[]): PendingRequest;

  /** Searches the files passed to `indexWorkspace`. */
  searchWorkspace(query: string): PendingRequest;

  cancel(id: number): void;

  /** Returns the peak memory of the engine's own process in bytes, or 0 if it has none. */
  getPeakMemory(): number;

  close(): Promise<void>;
}

const ENGINE_PATH = join(import.meta.dirname, '../go/bin/engine');
const WORKER_PATH = join(import.meta.dirname, 'dist/worker.js');

/** Options for `GoClient`. */
interface GoClientOptions {
  /** Sends document text inside the JSON message. By default, text follows the message as UTF-8. */
  sendsTextAsJson?: boolean;
  /** Number of files to process at the same time. Defaults to one for each CPU thread. */
  concurrency?: number;
}

/** Runs the Go engine as a child process and talks to it with JSON-RPC over standard input and output. */
export class GoClient implements EngineClient {
  readonly ready: Promise<unknown>;
  private readonly child: ChildProcess;
  private readonly sendsTextAsJson: boolean;
  private readonly concurrency: number;
  private nextId = 1;
  private readonly pending = new Map<number, (response: EngineResponse) => void>();

  // Output that was received but not yet parsed.
  private chunks: Buffer[] = [];
  private receivedLength = 0;
  /** Length of the next message body, or -1 while its header is incomplete. */
  private bodyLength = -1;

  constructor(root: string, { sendsTextAsJson = false, concurrency = 0 }: GoClientOptions = {}) {
    this.sendsTextAsJson = sendsTextAsJson;
    this.concurrency = concurrency;
    this.child = spawn(ENGINE_PATH, [], { shell: false, stdio: ['pipe', 'pipe', 'inherit'] });
    this.child.stdout!.on('data', (chunk: Buffer) => this.receive(chunk));
    this.ready = this.request('initialize', { root }).response;
  }

  openDocument(documentId: string, version: number, text: string, isJson: boolean): PendingRequest {
    return this.sendsTextAsJson
      ? this.request('document/open', { documentId, version, json: isJson, text })
      : this.request('document/open', { documentId, version, json: isJson }, Buffer.from(text));
  }

  changeDocument(documentId: string, version: number, changes: TextChange[]): void {
    this.send(0, 'document/change', { documentId, version, changes });
  }

  searchDocument(documentId: string, version: number, query: string, waitForVersion: boolean): PendingRequest {
    return this.request('search/file', { documentId, version, query, wait: waitForVersion });
  }

  getDigest(documentId: string): PendingRequest {
    return this.request('document/digest', { documentId });
  }

  indexWorkspace(paths: string[]): PendingRequest {
    return this.request('workspace/index', { paths, workers: this.concurrency });
  }

  searchWorkspace(query: string): PendingRequest {
    return this.request('search/workspace', { query, workers: this.concurrency });
  }

  cancel(id: number): void {
    this.send(0, 'search/cancel', { id });
  }

  getPeakMemory(): number {
    return readPeakMemory(this.child.pid!);
  }

  async close(): Promise<void> {
    const exited = new Promise((resolve) => this.child.once('exit', resolve));
    this.request('shutdown', {});
    await exited;
  }

  private request(method: string, params: object, text?: Buffer): PendingRequest {
    const id = this.nextId++;
    const response = new Promise<EngineResponse>((resolve) => this.pending.set(id, resolve));
    this.send(id, method, params, text);
    return { id, response };
  }

  private send(id: number, method: string, params: object, text?: Buffer): void {
    const input = this.child.stdin!;
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    const textHeader = text ? `X-Raw-Length: ${text.length}\r\n` : '';
    input.write(`Content-Length: ${body.length}\r\n${textHeader}\r\n`);
    input.write(body);
    if (text) input.write(text);
  }

  /** Collects output and resolves a request for each complete message. */
  private receive(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.receivedLength += chunk.length;
    do {
      if (this.bodyLength < 0) {
        const received = Buffer.concat(this.chunks);
        this.chunks = [received];
        const headerEnd = received.indexOf('\r\n\r\n');
        if (headerEnd < 0) return;
        this.bodyLength = Number(/Content-Length: (\d+)/.exec(received.toString('latin1', 0, headerEnd))![1]);
        this.chunks = [received.subarray(headerEnd + 4)];
        this.receivedLength = this.chunks[0].length;
      }
      if (this.receivedLength < this.bodyLength) return;
      const received = Buffer.concat(this.chunks);
      const message = JSON.parse(received.toString('utf8', 0, this.bodyLength)) as { id: number; result: EngineResponse };
      this.chunks = [received.subarray(this.bodyLength)];
      this.receivedLength -= this.bodyLength;
      this.bodyLength = -1;
      this.pending.get(message.id)?.(message.result);
      this.pending.delete(message.id);
    } while (this.receivedLength > 0);
  }
}

/**
 * Runs the TypeScript engine in worker threads.
 *
 * With one thread, that thread does everything. With more, the first thread indexes documents
 * and the second answers queries from shared memory, so a query never waits for indexing.
 * Workspace files are divided over all threads.
 */
export class WorkerClient implements EngineClient {
  readonly ready: Promise<unknown>;
  private readonly workers: Worker[];
  private readonly cancelFlags = new Int32Array(new SharedArrayBuffer(4096));
  private nextId = 1;

  constructor(root: string, threadCount: number) {
    const options: WorkerOptions = { cancelFlags: this.cancelFlags, usesSharedMemory: threadCount > 1, root };
    this.workers = Array.from({ length: threadCount }, () => new Worker(WORKER_PATH, { workerData: options }));
    for (const worker of this.workers) {
      worker.setMaxListeners(0); // Each pending request adds a listener.
      worker.on('error', (error) => { throw error; });
    }
    this.ready = Promise.all(this.workers.map((worker) => receiveResponse(worker, 0)));
    if (threadCount > 1) {
      const { port1, port2 } = new MessageChannel();
      this.indexWorker.postMessage({ type: 'connect', port: port1 }, [port1]);
      this.queryWorker.postMessage({ type: 'connect', port: port2 }, [port2]);
    }
  }

  private get indexWorker(): Worker {
    return this.workers[0];
  }

  private get queryWorker(): Worker {
    return this.workers[1] ?? this.workers[0];
  }

  openDocument(documentId: string, version: number, text: string, isJson: boolean): PendingRequest {
    // Encode the text once, then give the memory to the worker without copying it.
    const byteLength = Buffer.byteLength(text);
    const memory = this.workers.length > 1 ? new SharedArrayBuffer(byteLength) : new ArrayBuffer(byteLength);
    Buffer.from(memory).write(text);
    const id = this.nextId++;
    return this.request(
      this.indexWorker,
      { type: 'document/open', id, documentId, version, isJson, source: new Uint8Array(memory) },
      memory instanceof ArrayBuffer ? [memory] : [],
    );
  }

  changeDocument(documentId: string, version: number, changes: TextChange[]): void {
    this.indexWorker.postMessage({ type: 'document/change', documentId, version, changes } satisfies WorkerMessage);
  }

  searchDocument(documentId: string, version: number, query: string, waitForVersion: boolean): PendingRequest {
    return this.request(this.queryWorker, { type: 'search/file', id: this.nextId++, documentId, version, query, waitForVersion });
  }

  getDigest(documentId: string): PendingRequest {
    return this.request(this.queryWorker, { type: 'document/digest', id: this.nextId++, documentId });
  }

  indexWorkspace(paths: string[]): PendingRequest {
    const id = this.nextId++;
    return this.requestFromAll(id, (threadNumber) => ({
      type: 'workspace/index',
      id,
      paths: paths.filter((_, i) => i % this.workers.length === threadNumber),
    }));
  }

  searchWorkspace(query: string): PendingRequest {
    const id = this.nextId++;
    return this.requestFromAll(id, () => ({ type: 'search/workspace', id, query }));
  }

  cancel(id: number): void {
    Atomics.store(this.cancelFlags, id % this.cancelFlags.length, id);
  }

  getPeakMemory(): number {
    return 0;
  }

  async close(): Promise<void> {
    await Promise.all(this.workers.map((worker) => worker.terminate()));
  }

  private request(worker: Worker, message: WorkerMessage & { id: number }, transfer: ArrayBuffer[] = []): PendingRequest {
    const response = receiveResponse(worker, message.id);
    worker.postMessage(message, transfer);
    return { id: message.id, response };
  }

  /** Sends a message to every worker and combines the responses. */
  private requestFromAll(id: number, createMessage: (threadNumber: number) => WorkerMessage & { id: number }): PendingRequest {
    const responses = this.workers.map((worker, i) => this.request(worker, createMessage(i)).response);
    return {
      id,
      response: Promise.all(responses).then((parts) => ({
        cancelled: parts.some((part) => part.cancelled),
        records: parts.reduce((sum, part) => sum + (part.records ?? 0), 0),
        total: parts.reduce((sum, part) => sum + (part.total ?? 0), 0),
        hits: parts.flatMap((part) => part.hits ?? []).slice(0, 200),
      })),
    };
  }
}

/** Resolves when the worker answers the request with this ID. */
function receiveResponse(worker: Worker, id: number): Promise<EngineResponse> {
  return new Promise((resolve) => {
    const listener = (message: EngineResponse & { id: number }) => {
      if (message.id !== id) return;
      worker.off('message', listener);
      resolve(message);
    };
    worker.on('message', listener);
  });
}

/** Returns the peak resident memory of a process in bytes. Works on Linux only. */
export function readPeakMemory(processId: number | 'self'): number {
  const status = readFileSync(`/proc/${processId}/status`, 'utf8');
  return Number(/VmHWM:\s+(\d+)/.exec(status)![1]) * 1024;
}

/** Creates each engine setup that phase 0 compares. The names appear in the results. */
export const clientFactories: Record<string, (root: string) => EngineClient> = {
  'go': (root) => new GoClient(root),
  'go-json': (root) => new GoClient(root, { sendsTextAsJson: true }),
  'go-1': (root) => new GoClient(root, { concurrency: 1 }),
  'go-4': (root) => new GoClient(root, { concurrency: 4 }),
  'ts-1': (root) => new WorkerClient(root, 1),
  'ts-2': (root) => new WorkerClient(root, 2),
  'ts-4': (root) => new WorkerClient(root, 4),
  'ts-8': (root) => new WorkerClient(root, 8),
};
