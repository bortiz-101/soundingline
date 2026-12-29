/**
 * Parses a search query and finds the matching records in an index.
 *
 * @module
 */
import {
  FLAG_QUOTED, KIND_DOCUMENT, KIND_ITEM, KIND_KEY, OFFSET_ITEM_INDEX, OFFSET_KEY_END, OFFSET_KEY_START, OFFSET_LINE, OFFSET_META,
  OFFSET_PARENT, OFFSET_VALUE_END, OFFSET_VALUE_START, RECORD_SIZE, VALUE_BLOCK_SCALAR, VALUE_SCALAR,
  type DocumentIndex, type IsCancelled,
} from './scan.ts';
import { toByteOffset } from './textChange.ts';

/** Matches a key by name. */
const SEGMENT_KEY = 0;
/** Matches a list item by position, as in `[0]`. */
const SEGMENT_INDEX = 1;
/** Matches any one key, written as `*`. */
const SEGMENT_ANY = 2;
/** Matches any number of keys, including none, written as `**`. */
const SEGMENT_DEEP = 3;

/** One part of a path. */
interface Segment {
  type: number;
  /** Key name as UTF-8. Empty unless `type` is `SEGMENT_KEY`. */
  name: Uint8Array;
  /** List position. Used only if `type` is `SEGMENT_INDEX`. */
  itemIndex: number;
}

/** A key or list item that matches a query. */
export interface Hit {
  /** Full path, such as `.spec.containers[0].image`. */
  path: string;
  /** Line of the match, counted from 0. */
  line: number;
  /** Column where the key starts, in UTF-16 code units as VS Code counts them. */
  startCharacter: number;
  /** Column after the key. */
  endCharacter: number;
  /** The Kubernetes resource that contains the match, such as `Deployment/web`. Empty if there is none. */
  resource: string;
}

/** The result of running a query. */
export interface SearchResult {
  /** The first matches, in file order. */
  hits: Hit[];
  /** Number of matches, including those not in `hits`. */
  total: number;
  /** True if the file contains templates, which can make results incomplete. */
  isApproximate: boolean;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const toLowerCase = (char: number): number => (char >= 65 && char <= 90 ? char + 32 : char);

function createSegment(type: number, name = '', itemIndex = 0): Segment {
  return { type, name: encoder.encode(name), itemIndex };
}

/**
 * A parsed search query.
 *
 * ```ts
 * const query = new Query('@Deployment/web containers.image: nginx');
 * const result = query.run(index, 200);
 * ```
 *
 * The last part of a path matches any key that contains it. The other parts must match a whole
 * key. A query without capital letters ignores case. The same is true for the resource.
 *
 * A key that contains dots needs quotes, as in `labels."app.kubernetes.io/name"`. Without quotes,
 * it is still found if the query has no other results.
 */
export class Query {
  private segments: Segment[] = [];
  /** Number of segments at the end of the path that are plain names, without quotes. */
  private plainNameCount = 0;
  /** True if the path starts with a dot and must begin at the top of a document. */
  private isRooted = false;
  private readonly ignoresCase: boolean;
  /** Text that the value must contain. Empty if any value matches. */
  private value: Uint8Array = new Uint8Array(0);
  /** Kubernetes kind to search in. Empty if every document matches. */
  private readonly resourceKind: string = '';
  private readonly resourceName: string = '';

  /**
   * Parses a query. Unfinished input is accepted, because people see results while they type.
   *
   * @param text - The query, such as `spec.replicas` or `image: nginx`.
   */
  constructor(text: string) {
    if (text.startsWith('@')) {
      const [, resource, path] = /^@([^ ]*) ?(.*)$/s.exec(text)!;
      const slash = resource.indexOf('/');
      this.resourceKind = slash < 0 ? resource : resource.slice(0, slash);
      this.resourceName = slash < 0 ? '' : resource.slice(slash + 1);
      text = path;
    }
    this.ignoresCase = text.toLowerCase() === text;

    let name = '', isQuoted = false;
    const finishSegment = () => {
      if (name === '' && !isQuoted) return;
      const type = isQuoted ? SEGMENT_KEY : name === '*' ? SEGMENT_ANY : name === '**' ? SEGMENT_DEEP : SEGMENT_KEY;
      this.segments.push(createSegment(type, name));
      this.plainNameCount = type === SEGMENT_KEY && !isQuoted ? this.plainNameCount + 1 : 0;
      name = '';
      isQuoted = false;
    };
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (char === '"') {
        isQuoted = true;
        for (i++; i < text.length && text[i] !== '"'; i++) {
          if (text[i] === '\\') i++; // The next character is part of the name, even if it is a quote.
          name += text[i] ?? '';
        }
      } else if (char === '.') {
        if (i === 0) this.isRooted = true;
        finishSegment();
      } else if (char === '[') {
        finishSegment();
        const close = text.indexOf(']', i);
        if (close < 0) return;
        this.segments.push(createSegment(SEGMENT_INDEX, '', Number(text.slice(i + 1, close))));
        this.plainNameCount = 0;
        i = close;
      } else if (char === ':' && text[i + 1] === ' ') {
        finishSegment();
        this.value = encoder.encode(text.slice(i + 2).trim());
        return;
      } else {
        name += char;
      }
    }
    finishSegment();
  }

  /**
   * Finds the matching records.
   *
   * @param index - The index to search.
   * @param limit - Maximum number of hits to return. All matches are still counted.
   * @param isCancelled - Checked regularly, so that a long search can stop early.
   * @returns The result, or `undefined` if the search was cancelled.
   */
  run(index: DocumentIndex, limit: number): SearchResult;
  run(index: DocumentIndex, limit: number, isCancelled: IsCancelled): SearchResult | undefined;
  run(index: DocumentIndex, limit: number, isCancelled?: IsCancelled): SearchResult | undefined {
    const segments = this.segments;
    let result = this.search(index, limit, isCancelled);
    // `labels.app.kubernetes.io/name` can also mean one key with dots in its name. Join more and
    // more of the last parts until something matches.
    for (let count = 2; result?.total === 0 && count <= this.plainNameCount; count++) {
      const names = segments.slice(-count).map((segment) => decoder.decode(segment.name));
      this.segments = [...segments.slice(0, -count), createSegment(SEGMENT_KEY, names.join('.'))];
      result = this.search(index, limit, isCancelled);
    }
    this.segments = segments;
    return result;
  }

  private search(index: DocumentIndex, limit: number, isCancelled?: IsCancelled): SearchResult | undefined {
    const hits: Hit[] = [];
    let total = 0, document = 0, skipsDocument = false, resource: string | undefined;
    for (let record = 0; record < index.recordCount; record++) {
      if ((record & 8191) === 0 && isCancelled !== undefined && isCancelled()) return undefined;
      if ((index.records[record * RECORD_SIZE + OFFSET_META] & 255) === KIND_DOCUMENT) {
        document = record;
        resource = undefined;
        skipsDocument = this.resourceKind !== '' && !this.matchesResource(index, document);
        continue;
      }
      if (skipsDocument || !this.matchesRecord(index, record)) continue;
      total++;
      if (hits.length === limit) continue;
      if (resource === undefined) {
        const { kind, name } = readResource(index, document);
        resource = [kind, name].filter(Boolean).join('/'); // A query accepts this form after `@`.
      }
      hits.push(createHit(index, record, resource));
    }
    return { hits, total, isApproximate: index.isApproximate };
  }

  /** Checks whether a document contains the resource after the `@` of the query. */
  private matchesResource(index: DocumentIndex, document: number): boolean {
    const { kind, name } = readResource(index, document);
    return isSameName(kind, this.resourceKind) && (this.resourceName === '' || isSameName(name, this.resourceName));
  }

  private matchesRecord(index: DocumentIndex, record: number): boolean {
    const { source, records } = index;
    const start = record * RECORD_SIZE, kind = records[start + OFFSET_META] & 255;
    const last = this.segments.length - 1;
    if (last >= 0) {
      const segment = this.segments[last];
      if (segment.type === SEGMENT_INDEX) {
        if (kind !== KIND_ITEM || records[start + OFFSET_ITEM_INDEX] !== segment.itemIndex) return false;
      } else if (
        kind !== KIND_KEY
        || segment.type === SEGMENT_KEY && !this.containsText(source, records[start + OFFSET_KEY_START], records[start + OFFSET_KEY_END], segment.name)
      ) return false;
      if ((last > 0 || this.isRooted) && !this.matchesAncestors(index, records[start + OFFSET_PARENT], last - 1)) return false;
    } else if (kind !== KIND_KEY) {
      return false;
    }
    if (this.value.length === 0) return true;
    const valueKind = records[start + OFFSET_META] >> 8 & 255;
    return (valueKind === VALUE_SCALAR || valueKind === VALUE_BLOCK_SCALAR)
      && this.containsText(source, records[start + OFFSET_VALUE_START], records[start + OFFSET_VALUE_END], this.value);
  }

  /**
   * Compares the rest of the path with a record and the records above it.
   *
   * @param record - The record to compare first.
   * @param last - The last segment that is still to be matched, or -1 if none are left.
   */
  private matchesAncestors(index: DocumentIndex, record: number, last: number): boolean {
    const { records } = index;
    if (last < 0) return !this.isRooted || (records[skipItems(index, record) * RECORD_SIZE + OFFSET_META] & 255) === KIND_DOCUMENT;
    const segment = this.segments[last];
    if (segment.type === SEGMENT_INDEX) {
      const start = record * RECORD_SIZE;
      return (records[start + OFFSET_META] & 255) === KIND_ITEM
        && records[start + OFFSET_ITEM_INDEX] === segment.itemIndex
        && this.matchesAncestors(index, records[start + OFFSET_PARENT], last - 1);
    }
    if (segment.type === SEGMENT_DEEP && this.matchesAncestors(index, record, last - 1)) return true;
    const start = skipItems(index, record) * RECORD_SIZE, parent = records[start + OFFSET_PARENT];
    if ((records[start + OFFSET_META] & 255) === KIND_DOCUMENT) return false;
    if (segment.type === SEGMENT_DEEP) return this.matchesAncestors(index, parent, last);
    return (segment.type === SEGMENT_ANY || this.equalsText(index.source, records[start + OFFSET_KEY_START], records[start + OFFSET_KEY_END], segment.name))
      && this.matchesAncestors(index, parent, last - 1);
  }

  /** Checks whether the bytes from `start` to `end` are equal to `text`. */
  private equalsText(source: Uint8Array, start: number, end: number, text: Uint8Array): boolean {
    if (end - start !== text.length) return false;
    for (let i = 0; i < text.length; i++) {
      const char = source[start + i];
      if (char !== text[i] && !(this.ignoresCase && toLowerCase(char) === text[i])) return false;
    }
    return true;
  }

  /** Checks whether the bytes from `start` to `end` contain `text`. */
  private containsText(source: Uint8Array, start: number, end: number, text: Uint8Array): boolean {
    const length = text.length;
    if (length === 0) return true;
    const first = text[0], ignoresCase = this.ignoresCase;
    for (; start + length <= end; start++) {
      const char = source[start];
      if ((char === first || ignoresCase && toLowerCase(char) === first) && this.equalsText(source, start, start + length, text)) return true;
    }
    return false;
  }
}

/** Compares a name with a searched name. Ignores case if the searched name has no capital letters. */
function isSameName(name: string, searched: string): boolean {
  return name === searched || name.toLowerCase() === searched;
}

/** Returns the closest record that is not a list item, starting with `record` itself. */
function skipItems({ records }: DocumentIndex, record: number): number {
  while ((records[record * RECORD_SIZE + OFFSET_META] & 255) === KIND_ITEM) record = records[record * RECORD_SIZE + OFFSET_PARENT];
  return record;
}

/** Decodes part of the source. */
function readText({ source }: DocumentIndex, start: number, end: number): string {
  return Buffer.from(source.buffer, source.byteOffset + start, end - start).toString('utf8');
}

function readKey(index: DocumentIndex, start: number): string {
  return readText(index, index.records[start + OFFSET_KEY_START], index.records[start + OFFSET_KEY_END]);
}

function readUnquotedValue(index: DocumentIndex, start: number): string {
  const value = readText(index, index.records[start + OFFSET_VALUE_START], index.records[start + OFFSET_VALUE_END]);
  return value.length > 1 && (value[0] === '"' || value[0] === "'") ? value.slice(1, -1) : value;
}

/**
 * Reads the kind and name of the Kubernetes resource in a document.
 *
 * Each one is empty if the document does not have it. If a key appears more than once, as in some
 * templates, the first one counts.
 *
 * @param document - Record number of the document.
 */
function readResource(index: DocumentIndex, document: number): { kind: string; name: string } {
  const { records } = index;
  let kind = '', name = '', metadata = -1;
  for (let record = document + 1; record < index.recordCount && (kind === '' || name === ''); record++) {
    const start = record * RECORD_SIZE, parent = records[start + OFFSET_PARENT];
    if ((records[start + OFFSET_META] & 255) === KIND_DOCUMENT) break;
    if (parent !== document && parent !== metadata) continue;
    const key = readKey(index, start);
    if (parent === metadata) {
      if (key === 'name') name ||= readUnquotedValue(index, start);
    } else if (key === 'kind') {
      kind ||= readUnquotedValue(index, start);
    } else if (key === 'metadata') {
      metadata = record;
    }
  }
  return { kind, name };
}

function createHit(index: DocumentIndex, record: number, resource: string): Hit {
  const { source, records } = index;
  const start = record * RECORD_SIZE, keyStart = records[start + OFFSET_KEY_START];
  let lineStart = keyStart;
  while (lineStart > 0 && source[lineStart - 1] !== 10) lineStart--;
  const startCharacter = countUtf16Units(source, lineStart, keyStart);
  return {
    path: formatPath(index, record),
    line: records[start + OFFSET_LINE],
    startCharacter,
    endCharacter: startCharacter + countUtf16Units(source, keyStart, records[start + OFFSET_KEY_END]),
    resource,
  };
}

/** Counts the UTF-16 code units needed for some UTF-8 text. */
function countUtf16Units(source: Uint8Array, start: number, end: number): number {
  let count = 0;
  for (; start < end; start++) {
    const byte = source[start];
    if ((byte & 0xc0) !== 0x80) count++; // The first byte of a character.
    if (byte >= 0xf0) count++; // This character needs two units.
  }
  return count;
}

/** Writes the full path of a record, with quotes around keys that need them. */
function formatPath(index: DocumentIndex, record: number): string {
  const { records } = index;
  let path = '';
  for (let start = record * RECORD_SIZE; (records[start + OFFSET_META] & 255) !== KIND_DOCUMENT; start = records[start + OFFSET_PARENT] * RECORD_SIZE) {
    if ((records[start + OFFSET_META] & 255) === KIND_ITEM) {
      path = `[${records[start + OFFSET_ITEM_INDEX]}]${path}`;
    } else {
      const key = readKey(index, start);
      path = `.${key === '' || /[.[\]"\\*: @]/.test(key) ? `"${key.replace(/["\\]/g, '\\$&')}"` : key}${path}`;
    }
  }
  return path;
}

/**
 * Returns the path of the key or list item at a position, or an empty string if there is none.
 *
 * - On a value, this is the key that the value belongs to.
 * - Before the first key of a line, this is that key.
 * - On an empty line or a comment line, this is the key that contains the line.
 *
 * @param line - Line number, counted from 0.
 * @param character - Column in UTF-16 code units.
 */
export function findPathAt(index: DocumentIndex, line: number, character: number): string {
  const { source, records, lineStarts } = index;
  const lineStart = lineStarts[line];
  let position = lineStart;
  while (source[position] === 32 || source[position] === 9) position++;
  // In the indentation, use the first key of the line.
  position = Math.max(position, toByteOffset(index, line, character));

  let found = -1;
  // Records are in file order.
  for (let record = 0; record < index.recordCount; record++) {
    const start = record * RECORD_SIZE, isQuoted = (records[start + OFFSET_META] >> 16 & FLAG_QUOTED) !== 0;
    if (records[start + OFFSET_KEY_START] - (isQuoted ? 1 : 0) > position) break;
    found = record;
  }
  // That key can end on an earlier line. Its parents are then the only ones that contain this line.
  while (found >= 0 && records[found * RECORD_SIZE + OFFSET_VALUE_END] < lineStart) found = records[found * RECORD_SIZE + OFFSET_PARENT];
  return found < 0 ? '' : formatPath(index, found);
}
