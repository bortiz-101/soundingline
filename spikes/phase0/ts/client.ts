// What the extension host would run: one interface, two engines.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MessageChannel, Worker } from 'node:worker_threads';
import type { Hit } from './query.ts';
import type { Change } from './worker.ts';

export interface Result { cancelled?: boolean; hits?: Hit[]; total?: number; version?: number; records?: number; digest?: number; problems?: number; scanMs?: number; queryMs?: number; indexMs?: number }
export interface Pending { id: number; result: Promise<Result> }

export interface Client {
  ready: Promise<unknown>;
  open(doc: string, version: number, text: string, json: boolean): Pending;
  change(doc: string, version: number, changes: Change[]): void;
  search(doc: string, version: number, query: string, wait: boolean): Pending;
  digest(doc: string): Pending;
  wsIndex(paths: string[]): Pending;
  wsSearch(query: string): Pending;
  cancel(id: number): void;
  /** Peak resident memory outside this process, in bytes. */
  peak(): number;
  close(): Promise<void>;
}

const engine = join(import.meta.dirname, '../go/bin/engine');

/** raw: send document text as UTF-8 bytes after the JSON body, not inside a JSON string. */
export class GoClient implements Client {
  ready: Promise<unknown>;
  private child: ChildProcess;
  private next = 1;
  private pending = new Map<number, (r: Result) => void>();
  private chunks: Buffer[] = [];
  private size = 0;
  private need = -1;
  private raw: boolean;
  private workers: number;

  constructor(root: string, raw = true, workers = 0) {
    this.raw = raw;
    this.workers = workers;
    this.child = spawn(engine, [], { shell: false, stdio: ['pipe', 'pipe', 'inherit'] });
    this.child.stdout!.on('data', (b: Buffer) => this.data(b));
    this.ready = this.call('initialize', { root }).result;
  }

  private data(b: Buffer): void {
    this.chunks.push(b);
    this.size += b.length;
    for (;;) {
      if (this.need < 0) {
        const all = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);
        this.chunks = [all];
        const i = all.indexOf('\r\n\r\n');
        if (i < 0) return;
        this.need = Number(/Content-Length: (\d+)/.exec(all.toString('latin1', 0, i))![1]);
        this.chunks = [all.subarray(i + 4)];
        this.size = all.length - i - 4;
      }
      if (this.size < this.need) return;
      const all = Buffer.concat(this.chunks);
      const m = JSON.parse(all.toString('utf8', 0, this.need)) as { id: number; result: Result };
      this.chunks = [all.subarray(this.need)];
      this.size -= this.need;
      this.need = -1;
      this.pending.get(m.id)?.(m.result);
      this.pending.delete(m.id);
      if (this.size === 0) return;
    }
  }

  private send(id: number, method: string, params: object, raw?: Buffer): void {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    this.child.stdin!.write(`Content-Length: ${body.length}\r\n${raw ? `X-Raw-Length: ${raw.length}\r\n` : ''}\r\n`);
    this.child.stdin!.write(body);
    if (raw) this.child.stdin!.write(raw);
  }

  private call(method: string, params: object, raw?: Buffer): Pending {
    const id = this.next++;
    const result = new Promise<Result>((ok) => this.pending.set(id, ok));
    this.send(id, method, params, raw);
    return { id, result };
  }

  open(documentId: string, version: number, text: string, json: boolean): Pending {
    return this.raw
      ? this.call('document/open', { documentId, version, json }, Buffer.from(text))
      : this.call('document/open', { documentId, version, json, text });
  }
  change(documentId: string, version: number, changes: Change[]): void { this.send(0, 'document/change', { documentId, version, changes }); }
  search(documentId: string, version: number, query: string, wait: boolean): Pending { return this.call('search/file', { documentId, version, query, wait }); }
  digest(documentId: string): Pending { return this.call('document/digest', { documentId }); }
  wsIndex(paths: string[]): Pending { return this.call('workspace/index', { paths, workers: this.workers }); }
  wsSearch(query: string): Pending { return this.call('search/workspace', { query, workers: this.workers }); }
  cancel(id: number): void { this.send(0, 'search/cancel', { id }); }
  peak(): number { return hwm(this.child.pid!); }
  async close(): Promise<void> {
    const gone = new Promise((ok) => this.child.once('exit', ok));
    this.call('shutdown', {});
    await gone;
  }
}

/**
 * workers = 1: one thread does everything.
 * workers > 1: thread 0 indexes documents, thread 1 answers queries from shared memory,
 * and workspace files are divided over all threads.
 */
export class WorkerClient implements Client {
  ready: Promise<unknown>;
  private workers: Worker[] = [];
  private flags = new Int32Array(new SharedArrayBuffer(4096));
  private next = 1;
  private pending = new Map<number, (r: Result) => void>();

  constructor(root: string, workers: number) {
    const ready: Promise<unknown>[] = [];
    for (let i = 0; i < workers; i++) {
      const w = new Worker(join(import.meta.dirname, 'dist/worker.js'), { workerData: { flags: this.flags, shared: workers > 1, root } });
      this.workers.push(w);
      ready.push(new Promise((ok) => w.once('message', ok)));
      w.on('message', (m: Result & { id: number }) => {
        this.pending.get(m.id)?.(m);
        this.pending.delete(m.id);
      });
      w.on('error', (e) => { throw e; });
    }
    if (workers > 1) {
      const { port1, port2 } = new MessageChannel();
      this.workers[0].postMessage({ type: 'link', port: port1 }, [port1]);
      this.workers[1].postMessage({ type: 'link', port: port2 }, [port2]);
    }
    this.ready = Promise.all(ready);
  }

  private get query(): Worker { return this.workers[1] ?? this.workers[0]; }

  private call(w: Worker, m: object, transfer: ArrayBuffer[] = []): Pending {
    const id = this.next++;
    const result = new Promise<Result>((ok) => this.pending.set(id, ok));
    w.postMessage({ ...m, id }, transfer);
    return { id, result };
  }

  /** One request to every worker under the same id. */
  private all(make: (i: number) => object): { id: number; result: Promise<Result[]> } {
    const id = this.next++;
    const result = Promise.all(this.workers.map((w, i) => new Promise<Result>((ok) => {
      const on = (m: Result & { id: number }) => { if (m.id === id) { w.off('message', on); ok(m); } };
      w.on('message', on);
      w.postMessage({ ...make(i), id });
    })));
    return { id, result };
  }

  open(doc: string, version: number, text: string, json: boolean): Pending {
    // Encode once here, then hand the memory over without a copy.
    const n = Buffer.byteLength(text);
    const mem = this.workers.length > 1 ? new SharedArrayBuffer(n) : new ArrayBuffer(n);
    Buffer.from(mem).write(text);
    return this.call(this.workers[0], { type: 'open', doc, version, src: new Uint8Array(mem), json }, mem instanceof ArrayBuffer ? [mem] : []);
  }
  change(doc: string, version: number, changes: Change[]): void { this.workers[0].postMessage({ type: 'change', doc, version, changes }); }
  search(doc: string, version: number, query: string, wait: boolean): Pending { return this.call(this.query, { type: 'search', doc, version, query, wait }); }
  digest(doc: string): Pending { return this.call(this.query, { type: 'digest', doc }); }
  wsIndex(paths: string[]): Pending {
    const n = this.workers.length;
    const { id, result } = this.all((i) => ({ type: 'wsIndex', paths: paths.filter((_, k) => k % n === i) }));
    return { id, result: result.then((r) => ({ cancelled: r.some((x) => x.cancelled), records: r.reduce((a, x) => a + (x.records ?? 0), 0) })) };
  }
  wsSearch(query: string): Pending {
    const { id, result } = this.all(() => ({ type: 'wsSearch', query }));
    return { id, result: result.then((r) => ({ cancelled: r.some((x) => x.cancelled), total: r.reduce((a, x) => a + (x.total ?? 0), 0), hits: r.flatMap((x) => x.hits ?? []).slice(0, 200) })) };
  }
  cancel(id: number): void { Atomics.store(this.flags, id & 1023, id); }
  peak(): number { return 0; }
  async close(): Promise<void> { await Promise.all(this.workers.map((w) => w.terminate())); }
}

/** Peak resident set of a process (Linux). */
export function hwm(pid: number | 'self'): number {
  return Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))![1]) * 1024;
}

export const impls: Record<string, (root: string) => Client> = {
  go: (r) => new GoClient(r),
  'go-json': (r) => new GoClient(r, false),
  'go-1': (r) => new GoClient(r, true, 1),
  'go-4': (r) => new GoClient(r, true, 4),
  'ts-1': (r) => new WorkerClient(r, 1),
  'ts-2': (r) => new WorkerClient(r, 2),
  'ts-4': (r) => new WorkerClient(r, 4),
  'ts-8': (r) => new WorkerClient(r, 8),
};
