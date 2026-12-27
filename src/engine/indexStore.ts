/**
 * Keeps indexes in memory and limits how much memory they use.
 *
 * @module
 */
import type { DocumentIndex } from './scan.ts';

interface StoredIndex {
  version: number;
  /** Not set if the index was removed to save memory. */
  index?: DocumentIndex;
  byteLength: number;
}

/**
 * Stores the newest index of each document.
 *
 * When the indexes use too much memory, the store removes those that were not used for the
 * longest time. It always keeps the index that was added last, even if it is over the limit.
 */
export class IndexStore {
  private readonly maxByteLength: number;
  /** Ordered by last use. The first entry was not used for the longest time. */
  private readonly entries = new Map<string, StoredIndex>();

  constructor(maxByteLength: number) {
    this.maxByteLength = maxByteLength;
  }

  /** Adds an index and replaces the previous one of the same document. */
  set(documentId: string, version: number, index: DocumentIndex): void {
    const byteLength = index.source.buffer.byteLength + index.records.buffer.byteLength + index.lineStarts.buffer.byteLength;
    this.entries.delete(documentId);
    let total = byteLength;
    for (const entry of this.entries.values()) total += entry.byteLength;
    for (const entry of this.entries.values()) {
      if (total <= this.maxByteLength) break;
      total -= entry.byteLength;
      entry.index = undefined;
      entry.byteLength = 0;
    }
    this.entries.set(documentId, { version, index, byteLength });
  }

  /**
   * Returns the entry of a document and marks it as used.
   *
   * The entry has no `index` if that was removed. The result is `undefined` if the document was
   * never added.
   */
  get(documentId: string): Readonly<StoredIndex> | undefined {
    const entry = this.entries.get(documentId);
    if (entry) {
      this.entries.delete(documentId);
      this.entries.set(documentId, entry);
    }
    return entry;
  }

  delete(documentId: string): void {
    this.entries.delete(documentId);
  }
}
