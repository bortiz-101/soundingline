/**
 * Entry point of a worker thread that indexes and searches documents.
 *
 * `WorkerClient` in `client.ts` starts one or more of these threads and decides what each one
 * does. With two or more threads, the first indexes documents and the second answers queries.
 *
 * @module
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { parentPort, receiveMessageOnPort, workerData, type MessagePort } from 'node:worker_threads';
import { Query, toByteOffset, type Hit } from './query.ts';
import { findLineStarts, scan, type Allocate, type DocumentIndex, type IsCancelled } from './scan.ts';

/** Text that replaces a range of a document. Lines count from 0, columns are UTF-16 code units. */
export interface TextChange {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
  text: string;
}

/** Data that a worker receives when it starts. */
export interface WorkerOptions {
  /** Shared memory used to cancel requests. See `isRequestCancelled`. */
  cancelFlags: Int32Array;
  /** True if other threads read the indexes that this worker builds. */
  usesSharedMemory: boolean;
  /** Folder that contains the workspace files. */
  root: string;
}

/** Messages that a worker accepts. A message with an `id` gets a reply with the same `id`. */
export type WorkerMessage =
  | { type: 'connect'; port: MessagePort }
  | { type: 'document/open'; id: number; documentId: string; version: number; isJson: boolean; source: Uint8Array }
  | { type: 'document/change'; documentId: string; version: number; changes: TextChange[] }
  | { type: 'document/digest'; id: number; documentId: string }
  | { type: 'index/publish'; documentId: string; version: number; index: DocumentIndex }
  | { type: 'index/release'; buffers: ArrayBufferLike[] }
  | SearchFileMessage
  | { type: 'workspace/index'; id: number; paths: string[] }
  | { type: 'search/workspace'; id: number; query: string };

interface SearchFileMessage {
  type: 'search/file';
  id: number;
  documentId: string;
  version: number;
  query: string;
  /** True to wait for this version. False to search the newest index that is ready. */
  waitForVersion: boolean;
}

/** The current text of a document, which can be newer than its index. */
interface OpenDocument {
  isJson: boolean;
  source: Uint8Array;
  lineStarts: Int32Array;
  version: number;
  isIndexScheduled: boolean;
}

const MAX_HITS = 200;
const MAX_FILE_SIZE = 64 * 1024 * 1024;
/** Smaller buffers are cheap to allocate, so they are not kept for reuse. */
const MIN_REUSED_SIZE = 64 * 1024;
const MAX_FREE_BUFFERS = 6;

const parent = parentPort!;
const { cancelFlags, usesSharedMemory, root } = workerData as WorkerOptions;

const documents = new Map<string, OpenDocument>();
const publishedIndexes = new Map<string, { index: DocumentIndex; version: number }>();
let waitingSearches: SearchFileMessage[] = [];
let workspaceFiles: { path: string; index: DocumentIndex }[] = [];
/** Connects the indexing thread and the query thread. Not set if one thread does both. */
let peer: MessagePort | undefined;
/** Buffers of replaced indexes. JavaScript frees shared memory slowly, so these are used again. */
let freeBuffers: ArrayBufferLike[] = [];

function createBuffer(byteLength: number): ArrayBufferLike {
  return usesSharedMemory ? new SharedArrayBuffer(byteLength) : new ArrayBuffer(byteLength);
}

const allocate: Allocate = (byteLength) => {
  if (byteLength < MIN_REUSED_SIZE) return createBuffer(byteLength);
  const match = freeBuffers.findIndex((buffer) => buffer.byteLength >= byteLength && buffer.byteLength <= byteLength * 2);
  // Leave some room, so that the buffer still fits after small edits.
  return match < 0 ? createBuffer(byteLength + (byteLength >> 4)) : freeBuffers.splice(match, 1)[0];
};

function releaseBuffers(buffers: ArrayBufferLike[]): void {
  const reusable = buffers.filter((buffer) => buffer.byteLength >= MIN_REUSED_SIZE);
  freeBuffers = [...reusable, ...freeBuffers].slice(0, MAX_FREE_BUFFERS);
}

/**
 * Creates a function that checks whether a request was cancelled.
 *
 * The client cancels a request by writing its ID to shared memory. A message would not work,
 * because a busy worker cannot receive messages.
 */
function isRequestCancelled(id: number): IsCancelled {
  return () => Atomics.load(cancelFlags, id % cancelFlags.length) === id;
}

function handleMessage(message: WorkerMessage): void {
  switch (message.type) {
    case 'connect':
      peer = message.port;
      peer.on('message', handleMessage);
      break;
    case 'document/open': {
      const { id, documentId, version, isJson, source } = message;
      const lineStarts = findLineStarts(source, allocate, isRequestCancelled(id));
      if (!lineStarts) {
        parent.postMessage({ id, cancelled: true });
        break;
      }
      const document = { isJson, source, lineStarts, version, isIndexScheduled: false };
      documents.set(documentId, document);
      buildIndex(documentId, document, id);
      break;
    }
    case 'document/change': {
      const document = documents.get(message.documentId)!;
      for (const change of message.changes) applyChange(document, change);
      document.version = message.version;
      if (!document.isIndexScheduled) {
        document.isIndexScheduled = true;
        setImmediate(() => {
          // Apply every change that is already waiting, then scan only once.
          for (let next; (next = receiveMessageOnPort(parent)); ) handleMessage(next.message as WorkerMessage);
          document.isIndexScheduled = false;
          buildIndex(message.documentId, document);
        });
      }
      break;
    }
    case 'document/digest': {
      const { index } = publishedIndexes.get(message.documentId)!;
      parent.postMessage({ id: message.id, digest: hashRecords(index), records: index.recordCount, problems: index.problems.length });
      break;
    }
    case 'index/publish': {
      const previous = publishedIndexes.get(message.documentId)?.index;
      if (previous) releaseIndex(previous, message.index);
      publishedIndexes.set(message.documentId, message);
      const searches = waitingSearches;
      waitingSearches = [];
      searches.forEach(searchFile);
      break;
    }
    case 'index/release':
      releaseBuffers(message.buffers);
      break;
    case 'search/file':
      searchFile(message);
      break;
    case 'workspace/index':
      indexWorkspace(message.id, message.paths);
      break;
    case 'search/workspace':
      searchWorkspace(message.id, message.query);
      break;
  }
}

/**
 * Scans a document and publishes the new index.
 *
 * @param requestId - The request to answer. Omit it when an edit caused the scan.
 */
function buildIndex(documentId: string, document: OpenDocument, requestId?: number): void {
  const startTime = performance.now();
  const index = scan(
    document.source, document.isJson, document.lineStarts, allocate,
    requestId === undefined ? undefined : isRequestCancelled(requestId),
  );
  if (!index) {
    parent.postMessage({ id: requestId, cancelled: true });
    return;
  }
  const scanMs = performance.now() - startTime;
  const message: WorkerMessage = { type: 'index/publish', documentId, version: document.version, index };
  if (peer) peer.postMessage(message);
  else handleMessage(message);
  if (requestId !== undefined) parent.postMessage({ id: requestId, records: index.recordCount, scanMs });
}

/** Makes the memory of a replaced index available again, except for buffers the new index uses. */
function releaseIndex(previous: DocumentIndex, next: DocumentIndex): void {
  const usedBuffers = [next.source.buffer, next.records.buffer, next.lineStarts.buffer];
  const buffers = [previous.source.buffer, previous.records.buffer, previous.lineStarts.buffer]
    .filter((buffer) => !usedBuffers.includes(buffer));
  if (peer) peer.postMessage({ type: 'index/release', buffers });
  else releaseBuffers(buffers);
}

function searchFile(message: SearchFileMessage): void {
  const published = publishedIndexes.get(message.documentId);
  if (!published || message.waitForVersion && published.version < message.version) {
    waitingSearches.push(message);
    return;
  }
  const { id } = message;
  const result = new Query(message.query).run(published.index, MAX_HITS, isRequestCancelled(id));
  parent.postMessage(result ? { id, version: published.version, ...result } : { id, cancelled: true });
}

/** Applies a change to a copy of the text. A published index keeps using the old text. */
function applyChange(document: OpenDocument, change: TextChange): void {
  const { source, lineStarts } = document;
  const start = toByteOffset(source, lineStarts, change.startLine, change.startCharacter);
  const end = toByteOffset(source, lineStarts, change.endLine, change.endCharacter);
  const inserted = Buffer.from(change.text);
  const lengthChange = inserted.length - (end - start);

  const newLength = source.length + lengthChange;
  const newSource = new Uint8Array(allocate(newLength), 0, newLength);
  newSource.set(source.subarray(0, start));
  newSource.set(inserted, start);
  newSource.set(source.subarray(end), start + inserted.length);

  const insertedLineStarts: number[] = [];
  inserted.forEach((byte, i) => {
    if (byte === 10) insertedLineStarts.push(start + i + 1);
  });
  const linesBefore = change.startLine + 1, firstLineAfter = change.endLine + 1;
  const lineCount = linesBefore + insertedLineStarts.length + lineStarts.length - firstLineAfter;
  const newLineStarts = new Int32Array(allocate(lineCount * 4), 0, lineCount);
  newLineStarts.set(lineStarts.subarray(0, linesBefore));
  newLineStarts.set(insertedLineStarts, linesBefore);
  for (let from = firstLineAfter, to = linesBefore + insertedLineStarts.length; from < lineStarts.length; from++, to++) {
    newLineStarts[to] = lineStarts[from] + lengthChange;
  }

  document.source = newSource;
  document.lineStarts = newLineStarts;
}

/** Returns the 32-bit FNV-1a hash of the records, to compare the results of both engines. */
function hashRecords(index: DocumentIndex): number {
  const bytes = new Uint8Array(index.records.buffer, 0, index.recordCount * 32);
  let hash = 0x811c9dc5;
  for (const byte of bytes) hash = Math.imul(hash ^ byte, 0x01000193);
  return hash >>> 0;
}

function indexWorkspace(id: number, paths: string[]): void {
  workspaceFiles = [];
  let records = 0;
  for (const path of paths) {
    const index = scan(readWorkspaceFile(path), path.endsWith('.json'), undefined, allocate, isRequestCancelled(id));
    if (!index) {
      workspaceFiles = [];
      parent.postMessage({ id, cancelled: true });
      return;
    }
    // Keep only what a search needs.
    index.lineStarts = new Int32Array(0);
    index.records = index.records.slice(0, index.recordCount * 8);
    records += index.recordCount;
    workspaceFiles.push({ path, index });
  }
  parent.postMessage({ id, records });
}

function searchWorkspace(id: number, text: string): void {
  const query = new Query(text), isCancelled = isRequestCancelled(id);
  const hits: Hit[] = [];
  let total = 0;
  for (const { path, index } of workspaceFiles) {
    if (isCancelled()) {
      parent.postMessage({ id, cancelled: true });
      return;
    }
    const result = query.run(index, MAX_HITS - hits.length)!;
    total += result.total;
    for (const hit of result.hits) hits.push({ ...hit, file: path });
  }
  parent.postMessage({ id, hits, total });
}

function readWorkspaceFile(path: string): Uint8Array {
  const file = openSync(join(root, path), 'r');
  try {
    const stats = fstatSync(file);
    if (!stats.isFile() || stats.size > MAX_FILE_SIZE) throw new Error('not a readable file');
    const source = new Uint8Array(stats.size);
    readSync(file, source);
    return source;
  } finally {
    closeSync(file);
  }
}

parent.on('message', handleMessage);
parent.postMessage({ id: 0 }); // Tells the client that this worker is ready.
