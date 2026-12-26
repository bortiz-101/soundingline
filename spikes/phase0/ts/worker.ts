// TypeScript engine: one worker thread. client.ts decides how many run and which role each has.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, receiveMessageOnPort, workerData, type MessagePort } from 'node:worker_threads';
import { offset, Query, type Hit } from './query.ts';
import { lineStarts, scan, type Alloc, type Index } from './scan.ts';

export interface Change { startLine: number; startChar: number; endLine: number; endChar: number; text: string }
export type Msg =
  | { type: 'link'; port: MessagePort }
  | { type: 'open'; id: number; doc: string; version: number; json: boolean; src: Uint8Array }
  | { type: 'change'; doc: string; version: number; changes: Change[] }
  | { type: 'index'; doc: string; version: number; index: Index }
  | { type: 'free'; buffers: ArrayBufferLike[] }
  | { type: 'search'; id: number; doc: string; version: number; query: string; wait: boolean }
  | { type: 'digest'; id: number; doc: string }
  | { type: 'wsIndex'; id: number; paths: string[] }
  | { type: 'wsSearch'; id: number; query: string };

const port = parentPort!;
const { flags, shared, root } = workerData as { flags: Int32Array; shared: boolean; root: string };
const fresh: Alloc = shared ? (n) => new SharedArrayBuffer(n) : (n) => new ArrayBuffer(n);
// Large buffers of retired indexes are used again: V8 is slow to collect shared memory.
let free: ArrayBufferLike[] = [];
const alloc: Alloc = (n) => {
  if (n < 1 << 16) return fresh(n);
  const i = free.findIndex((b) => b.byteLength >= n && b.byteLength <= n * 2);
  return i < 0 ? fresh(n + (n >> 4)) : free.splice(i, 1)[0];
};
const release = (buffers: ArrayBufferLike[]) => { free = [...buffers.filter((b) => b.byteLength >= 1 << 16), ...free].slice(0, 6); };
const cancelled = (id: number) => () => Atomics.load(flags, id & 1023) === id;

interface Doc { json: boolean; src: Uint8Array; lines: Int32Array; version: number; openId: number; scheduled: boolean }
const docs = new Map<string, Doc>();
const indexes = new Map<string, { index: Index; version: number }>();
let waiting: Extract<Msg, { type: 'search' }>[] = [];
let files: { path: string; index: Index }[] = [];
let queryPort: MessagePort | undefined;

function handle(m: Msg): void {
  switch (m.type) {
    case 'link':
      // The indexing worker sends finished indexes over this port; the query worker listens.
      queryPort = m.port;
      m.port.on('message', handle);
      break;
    case 'open': {
      const lines = lineStarts(m.src, alloc, cancelled(m.id));
      if (!lines) { port.postMessage({ id: m.id, cancelled: true }); break; }
      const d: Doc = { json: m.json, src: m.src, lines, version: m.version, openId: m.id, scheduled: false };
      docs.set(m.doc, d);
      build(m.doc, d);
      break;
    }
    case 'change': {
      const d = docs.get(m.doc)!;
      for (const c of m.changes) apply(d, c);
      d.version = m.version;
      if (!d.scheduled) {
        d.scheduled = true;
        setImmediate(() => {
          // Take in every edit that is already queued, then scan once.
          for (let r; (r = receiveMessageOnPort(port)); ) handle(r.message as Msg);
          d.scheduled = false;
          build(m.doc, d);
        });
      }
      break;
    }
    case 'free':
      release(m.buffers);
      break;
    case 'index': {
      const old = indexes.get(m.doc)?.index;
      if (old) {
        // The indexing side has moved past this version, so nothing else reads it.
        const kept = [m.index.src.buffer, m.index.recs.buffer, m.index.lines.buffer];
        const buffers = [old.src.buffer, old.recs.buffer, old.lines.buffer].filter((b) => !kept.includes(b));
        if (queryPort) queryPort.postMessage({ type: 'free', buffers });
        else release(buffers);
      }
      indexes.set(m.doc, m);
      const w = waiting;
      waiting = [];
      w.forEach(search);
      break;
    }
    case 'search':
      search(m);
      break;
    case 'digest': {
      const { index: x } = indexes.get(m.doc)!;
      const b = new Uint8Array(x.recs.buffer, 0, x.count * 32);
      let h = 0x811c9dc5;
      for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 0x01000193);
      port.postMessage({ id: m.id, digest: h >>> 0, records: x.count, problems: x.problems.length });
      break;
    }
    case 'wsIndex': {
      const t = performance.now();
      files = [];
      let records = 0;
      for (const p of m.paths) {
        const src = read(join(root, p));
        const x = scan(src, p.endsWith('.json'), undefined, alloc, cancelled(m.id));
        if (!x) {
          files = [];
          port.postMessage({ id: m.id, cancelled: true });
          return;
        }
        x.lines = new Int32Array(0);
        x.recs = x.recs.slice(0, x.count * 8);
        records += x.count;
        files.push({ path: p, index: x });
      }
      port.postMessage({ id: m.id, records, indexMs: performance.now() - t });
      break;
    }
    case 'wsSearch': {
      const t = performance.now();
      const q = new Query(m.query), stop = cancelled(m.id);
      const hits: Hit[] = [];
      let total = 0;
      for (const f of files) {
        if (stop()) { port.postMessage({ id: m.id, cancelled: true }); return; }
        const r = q.run(f.index, 200 - hits.length)!;
        total += r.total;
        for (const h of r.hits) hits.push({ ...h, file: f.path });
      }
      port.postMessage({ id: m.id, hits, total, queryMs: performance.now() - t });
      break;
    }
  }
}

function build(doc: string, d: Doc): void {
  const id = d.openId, version = d.version;
  const t = performance.now();
  const x = scan(d.src, d.json, d.lines, alloc, id ? cancelled(id) : undefined);
  d.openId = 0;
  if (!x) { port.postMessage({ id, cancelled: true }); return; }
  const scanMs = performance.now() - t;
  const m: Msg = { type: 'index', doc, version, index: x };
  if (queryPort) queryPort.postMessage(m);
  else handle(m);
  if (id) port.postMessage({ id, records: x.count, scanMs });
}

function search(m: Extract<Msg, { type: 'search' }>): void {
  const r = indexes.get(m.doc);
  if (!r || m.wait && r.version < m.version) { waiting.push(m); return; }
  const t = performance.now();
  const res = new Query(m.query).run(r.index, 200, cancelled(m.id));
  port.postMessage(res ? { id: m.id, version: r.version, ...res, queryMs: performance.now() - t } : { id: m.id, cancelled: true });
}

function apply(d: Doc, c: Change): void {
  const a = offset(d.src, d.lines, c.startLine, c.startChar), b = offset(d.src, d.lines, c.endLine, c.endChar);
  const ins = Buffer.from(c.text);
  const delta = ins.length - (b - a);
  const src = new Uint8Array(alloc(d.src.length + delta), 0, d.src.length + delta);
  src.set(d.src.subarray(0, a));
  src.set(ins, a);
  src.set(d.src.subarray(b), a + ins.length);
  const added: number[] = [];
  for (let i = 0; i < ins.length; i++) if (ins[i] === 10) added.push(a + i + 1);
  const keep = c.startLine + 1, from = c.endLine + 1;
  const count = keep + added.length + d.lines.length - from;
  const lines = new Int32Array(alloc(count * 4), 0, count);
  lines.set(d.lines.subarray(0, keep));
  lines.set(added, keep);
  for (let i = from, j = keep + added.length; i < d.lines.length; i++, j++) lines[j] = d.lines[i] + delta;
  d.src = src;
  d.lines = lines;
}

function read(path: string): Uint8Array {
  const fd = openSync(path, 'r');
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 64 << 20) throw new Error('not a readable file');
    const b = new Uint8Array(new ArrayBuffer(st.size));
    let n = 0;
    while (n < b.length) {
      const k = readSync(fd, b, n, b.length - n, null);
      if (k === 0) break;
      n += k;
    }
    return b.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

port.on('message', handle);
port.postMessage({ id: 0 });
