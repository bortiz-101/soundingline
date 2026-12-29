/**
 * Turns YAML or JSON text into a flat list of records, one for each document, key and list item.
 *
 * All records share one `Int32Array`, which avoids creating an object for every key.
 *
 * To read a field, add its offset to the start of the record:
 *
 * ```ts
 * const line = index.records[recordNumber * RECORD_SIZE + OFFSET_LINE];
 * ```
 *
 * @module
 */

/** Number of integers in one record. */
export const RECORD_SIZE = 8;

/** Record number of the parent, or -1 for a document. */
export const OFFSET_PARENT = 0;
/** Byte position where the key starts, without its quotes. */
export const OFFSET_KEY_START = 1;
/** Byte position after the key. */
export const OFFSET_KEY_END = 2;
/** Byte position where the value starts, including its quotes. */
export const OFFSET_VALUE_START = 3;
/** Byte position after the value. */
export const OFFSET_VALUE_END = 4;
/** Line of the key or list item, counted from 0. */
export const OFFSET_LINE = 5;
/** Position within the parent list, counted from 0, or -1 if this is not a list item. */
export const OFFSET_ITEM_INDEX = 6;
/** Three small numbers packed together: `recordKind | valueKind << 8 | flags << 16`. */
export const OFFSET_META = 7;

/** The record is a whole document. */
export const KIND_DOCUMENT = 0;
/** The record is a key in a mapping. */
export const KIND_KEY = 1;
/** The record is an item in a list. */
export const KIND_ITEM = 2;

/** There is no value, as in `key:`. */
export const VALUE_NULL = 0;
/** Plain or quoted text. */
export const VALUE_SCALAR = 1;
/** A mapping. JSON calls this an object. */
export const VALUE_MAPPING = 2;
/** A list. JSON calls this an array. */
export const VALUE_SEQUENCE = 3;
/** Multi-line text that starts with `|` or `>`. */
export const VALUE_BLOCK_SCALAR = 4;
/** A reference to an anchor, such as `*defaults`. */
export const VALUE_ALIAS = 5;

/** The key was written in quotes. */
export const FLAG_QUOTED = 1;
/** The key is the YAML merge key, `<<`. */
export const FLAG_MERGE = 2;

/** Something the scanner could not read. Scanning continues after a problem. */
export interface Problem {
  /** Byte position in the source. */
  position: number;
  message: string;
}

/** The result of scanning one file. */
export interface DocumentIndex {
  /** The scanned text as UTF-8. Records point into it. */
  source: Uint8Array<ArrayBuffer>;
  /** Record storage. It can be longer than the records in use, so stop at `recordCount`. */
  records: Int32Array<ArrayBuffer>;
  recordCount: number;
  /** Byte position of the start of each line. */
  lineStarts: Int32Array<ArrayBuffer>;
  /** The first 1,000 problems. */
  problems: Problem[];
  /** True if the text contains `{{ }}` templates, which are skipped without being understood. */
  isApproximate: boolean;
}

/** Returns true once the caller no longer needs the result. */
export type IsCancelled = () => boolean;

const NEWLINE = 10;
const CARRIAGE_RETURN = 13;
const TAB = 9;
const SPACE = 32;
const EXCLAMATION_MARK = 33;
const DOUBLE_QUOTE = 34;
const HASH = 35;
const PERCENT = 37;
const AMPERSAND = 38;
const SINGLE_QUOTE = 39;
const ASTERISK = 42;
const COMMA = 44;
const DASH = 45;
const DOT = 46;
const SLASH = 47;
const COLON = 58;
const LESS_THAN = 60;
const GREATER_THAN = 62;
const QUESTION_MARK = 63;
const LEFT_BRACKET = 91;
const BACKSLASH = 92;
const RIGHT_BRACKET = 93;
const LEFT_BRACE = 123;
const PIPE = 124;
const RIGHT_BRACE = 125;

const MAX_PROBLEMS = 1000;

// A frame describes a collection that is still open. Frames are stored as integers in an array,
// like records, so that scanning does not create objects.
const FRAME_SIZE = 5;

// Fields of a block frame. Block collections are the ones that use indentation.
const BLOCK_INDENT = 0;
const BLOCK_IS_SEQUENCE = 1;
/** Record that holds the collection. */
const BLOCK_OWNER = 2;
/** Record that receives the next value. */
const BLOCK_CURRENT = 3;
const BLOCK_ITEM_COUNT = 4;

// Fields of a flow frame. Flow collections are the ones that use brackets, as all JSON does.
const FLOW_OWNER = 0;
const FLOW_CURRENT = 1;
const FLOW_IS_SEQUENCE = 2;
/** 1 after a colon, when the next node is a value. */
const FLOW_EXPECTS_VALUE = 3;
const FLOW_ITEM_COUNT = 4;

const isBlank = (char: number): boolean => char === SPACE || char === TAB;

/** Finds the byte position of the start of every line. */
export function findLineStarts(source: Uint8Array): Int32Array<ArrayBuffer> {
  let lineStarts = new Int32Array(Math.floor(source.length / 32) + 16);
  let count = 1; // The first line starts at 0.
  for (let position = 0; position < source.length; position++) {
    if (source[position] === NEWLINE) {
      if (count === lineStarts.length) lineStarts = doubled(lineStarts);
      lineStarts[count++] = position + 1;
    }
  }
  return lineStarts.subarray(0, count);
}

/**
 * Scans a YAML or JSON file.
 *
 * Invalid input does not throw. The result contains everything that could be read, plus a list
 * of problems.
 *
 * @param source - The text as UTF-8.
 * @param isJson - True for JSON and JSON with comments. False for YAML.
 * @param isCancelled - Checked regularly, so that a long scan can stop early.
 * @param lineStarts - The result of `findLineStarts`. Pass it if you already have it, because finding the
 * lines takes about half of the time.
 * @returns The index, or `undefined` if the scan was cancelled.
 */
export function scan(source: Uint8Array<ArrayBuffer>, isJson: boolean): DocumentIndex;
export function scan(source: Uint8Array<ArrayBuffer>, isJson: boolean, isCancelled: IsCancelled, lineStarts?: Int32Array<ArrayBuffer>): DocumentIndex | undefined;
export function scan(
  source: Uint8Array<ArrayBuffer>, isJson: boolean, isCancelled?: IsCancelled, lineStarts = findLineStarts(source),
): DocumentIndex | undefined {
  return new Scanner(source, isJson, isCancelled, lineStarts).run();
}

/**
 * Holds the state of one scan.
 *
 * Methods that take `position` and `end` read the source from `position` up to, but not
 * including, `end`. In block content, `end` is the end of the current line.
 */
class Scanner {
  private readonly source: Uint8Array<ArrayBuffer>;
  private readonly isJson: boolean;
  private readonly lineStarts: Int32Array<ArrayBuffer>;
  private readonly isCancelled: IsCancelled | undefined;

  private records: Int32Array<ArrayBuffer>;
  private recordCount = 0;
  private readonly problems: Problem[] = [];
  private isApproximate = false;

  private line = 0;
  private isStopped = false;
  private isDocumentOpen = false;
  /** Byte position after the last token. Closing a collection uses it as the collection's end. */
  private lastEnd = 0;
  private blockFrames = new Int32Array(64 * FRAME_SIZE);
  /** Record of the last key written as `? key`, until its value is found. Otherwise -1. */
  private explicitKey = -1;
  /** Start of the innermost block frame, or a negative number if there is none. */
  private topFrame = -FRAME_SIZE;
  private flowFrames = new Int32Array(64 * FRAME_SIZE);

  constructor(source: Uint8Array<ArrayBuffer>, isJson: boolean, isCancelled: IsCancelled | undefined, lineStarts: Int32Array<ArrayBuffer>) {
    this.source = source;
    this.isJson = isJson;
    this.lineStarts = lineStarts;
    this.isCancelled = isCancelled;
    // Real manifests have about one record for every 36 bytes. The array grows if that is too few.
    this.records = new Int32Array((Math.floor(source.length / 36) + 16) * RECORD_SIZE);
  }

  run(): DocumentIndex | undefined {
    if (this.isJson) {
      this.openDocument(0);
      const position = this.skipFlowSpace(this.byteOrderMarkLength());
      if (position < this.source.length) this.scanFlowValue(position);
    } else {
      while (this.line < this.lineStarts.length && !this.isStopped) {
        if ((this.line & 1023) === 0 && this.shouldStop()) break;
        this.scanBlockLine();
      }
    }
    this.closeDocument();
    if (this.isStopped) return undefined;
    return {
      source: this.source,
      records: this.records,
      recordCount: this.recordCount,
      lineStarts: this.lineStarts,
      problems: this.problems,
      isApproximate: this.isApproximate,
    };
  }

  private shouldStop(): boolean {
    if (this.isCancelled?.()) this.isStopped = true;
    return this.isStopped;
  }

  private addProblem(position: number, message: string): void {
    if (this.problems.length < MAX_PROBLEMS) this.problems.push({ position, message });
  }

  // Documents and block frames

  private openDocument(position: number): void {
    this.isDocumentOpen = true;
    const document = this.addRecord(-1, position, position, -1, KIND_DOCUMENT);
    this.topFrame = -FRAME_SIZE;
    this.pushBlockFrame(-1, 0, document);
    this.blockFrames[this.topFrame + BLOCK_CURRENT] = document;
  }

  private closeDocument(): void {
    if (!this.isDocumentOpen) return;
    while (this.topFrame >= 0) this.popBlockFrame();
    this.isDocumentOpen = false;
  }

  private pushBlockFrame(indent: number, isSequence: number, owner: number): void {
    this.topFrame += FRAME_SIZE;
    if (this.topFrame === this.blockFrames.length) this.blockFrames = doubled(this.blockFrames);
    const frames = this.blockFrames, top = this.topFrame;
    frames[top + BLOCK_INDENT] = indent;
    frames[top + BLOCK_IS_SEQUENCE] = isSequence;
    frames[top + BLOCK_OWNER] = owner;
    frames[top + BLOCK_CURRENT] = 0;
    frames[top + BLOCK_ITEM_COUNT] = 0;
  }

  private popBlockFrame(): void {
    const owner = this.blockFrames[this.topFrame + BLOCK_OWNER];
    this.records[owner * RECORD_SIZE + OFFSET_VALUE_END] = this.lastEnd;
    this.topFrame -= FRAME_SIZE;
  }

  /** Closes the collections that a key at column `indent` cannot belong to. */
  private closeFramesForKey(indent: number): void {
    while (
      this.blockFrames[this.topFrame] > indent
      || this.blockFrames[this.topFrame] === indent && this.blockFrames[this.topFrame + BLOCK_IS_SEQUENCE] !== 0
    ) this.popBlockFrame();
  }

  // Lines and small pieces of text

  private byteOrderMarkLength(): number {
    const source = this.source;
    return source.length >= 3 && source[0] === 0xef && source[1] === 0xbb && source[2] === 0xbf ? 3 : 0;
  }

  /** Returns the end of a line, without its line break. */
  private endOfLine(line: number): number {
    let end = this.source.length;
    if (line + 1 < this.lineStarts.length) end = this.lineStarts[line + 1] - 1;
    if (end > this.lineStarts[line] && this.source[end - 1] === CARRIAGE_RETURN) end--;
    return end;
  }

  /** Moves to the line that contains `position`. */
  private moveToLineOf(position: number): void {
    const lineStarts = this.lineStarts;
    while (this.line + 1 < lineStarts.length && lineStarts[this.line + 1] <= position) this.line++;
  }

  /** Moves to the line after the one that contains `position`. */
  private moveToLineAfter(position: number): void {
    this.moveToLineOf(position);
    this.line++;
  }

  private skipBlanks(position: number, end: number): number {
    const source = this.source;
    while (position < end && isBlank(source[position])) position++;
    return position;
  }

  /** Returns `end` without the blanks before it. */
  private trimEnd(position: number, end: number): number {
    const source = this.source;
    while (end > position && isBlank(source[end - 1])) end--;
    return end;
  }

  /** Checks for a document marker, which is `---` or `...` followed by white space. */
  private isDocumentMarker(position: number, char: number): boolean {
    const source = this.source;
    if (
      position + 3 > source.length
      || source[position] !== char || source[position + 1] !== char || source[position + 2] !== char
    ) return false;
    if (position + 3 === source.length) return true;
    const next = source[position + 3];
    return next === SPACE || next === TAB || next === NEWLINE || next === CARRIAGE_RETURN;
  }

  private isTemplateStart(position: number): boolean {
    const source = this.source;
    return position + 1 < source.length && source[position] === LEFT_BRACE && source[position + 1] === LEFT_BRACE;
  }

  /** Returns the position after the `}}` that closes the template at `position`. */
  private findTemplateEnd(position: number): number {
    const source = this.source;
    this.isApproximate = true;
    for (let next = position + 2; next + 1 < source.length; next++) {
      if (source[next] === RIGHT_BRACE && source[next + 1] === RIGHT_BRACE) return next + 2;
      if (source[next] === NEWLINE && this.isDocumentMarker(next + 1, DASH)) break;
    }
    this.addProblem(position, 'unclosed template');
    return position + 2;
  }

  /** Checks whether a marker such as `-`, `?` or `:` is followed by a blank or the end of the line. */
  private isIndicator(position: number, end: number): boolean {
    return position + 1 === end || isBlank(this.source[position + 1]);
  }

  /**
   * Skips anchors and tags, such as `&name` and `!!str`.
   *
   * @returns The position of the content, or `end` if nothing follows on this line.
   */
  private skipProperties(position: number, end: number): number {
    const source = this.source;
    while (source[position] === AMPERSAND || source[position] === EXCLAMATION_MARK) {
      while (position < end && !isBlank(source[position])) position++;
      position = this.skipBlanks(position, end);
      if (position >= end || source[position] === HASH) return end;
    }
    return position;
  }

  // Block content

  private scanBlockLine(): void {
    const source = this.source;
    const start = this.line === 0 ? this.byteOrderMarkLength() : this.lineStarts[this.line];
    const end = this.endOfLine(this.line);
    let position = start;
    while (position < end && source[position] === SPACE) position++;
    const indent = position - start;
    position = this.skipBlanks(position, end);
    if (position >= end || source[position] === HASH) {
      this.line++;
      return;
    }
    const char = source[position];
    if (indent === 0) {
      if (char === DASH && this.isDocumentMarker(position, DASH)) {
        this.closeDocument();
        this.openDocument(position);
        position = this.skipBlanks(position + 3, end);
        if (position >= end || source[position] === HASH) this.line++;
        else this.scanBlockNode(position, end, position - start);
        return;
      }
      if (char === DOT && this.isDocumentMarker(position, DOT)) {
        this.closeDocument();
        this.line++;
        return;
      }
      // A directive such as `%YAML 1.2` belongs to the document that follows it.
      if (char === PERCENT && !this.isDocumentOpen) {
        this.line++;
        return;
      }
    }
    if (!this.isDocumentOpen) this.openDocument(position);
    if (char === LEFT_BRACE && this.isTemplateStart(position)) {
      // Skip lines that contain only a template, such as `{{- if .Values.enabled }}`.
      const templateEnd = this.findTemplateEnd(position);
      const firstLine = this.line;
      this.moveToLineOf(templateEnd - 1);
      const lastLineEnd = this.endOfLine(this.line);
      if (this.skipBlanks(templateEnd, lastLineEnd) >= lastLineEnd) {
        this.line++;
        return;
      }
      this.line = firstLine;
    }
    this.scanBlockNode(position, end, indent);
  }

  /** Scans the list items, key or value that starts at column `indent` of the current line. */
  private scanBlockNode(position: number, end: number, indent: number): void {
    const source = this.source;
    const lineStart = position - indent;
    // One line can open several lists, as in `- - name: web`.
    while (source[position] === DASH && this.isIndicator(position, end)) {
      this.addItem(indent, position);
      position = this.skipBlanks(position + 1, end);
      if (position >= end || source[position] === HASH) {
        this.line++;
        return;
      }
      indent = position - lineStart;
    }
    if (source[position] === QUESTION_MARK && this.isIndicator(position, end)) {
      this.scanExplicitKey(position, end, indent);
      return;
    }
    if (source[position] === COLON && this.isIndicator(position, end)) {
      // This is the value of an explicit key, or of a key without a name.
      this.closeFramesForKey(indent);
      if (this.blockFrames[this.topFrame + BLOCK_CURRENT] !== this.explicitKey) this.addKey(indent, position, position, 0);
      this.explicitKey = -1;
      position = this.skipBlanks(position + 1, end);
      if (position >= end || source[position] === HASH) this.line++;
      else this.scanBlockNode(position, end, position - lineStart);
      return;
    }
    position = this.skipProperties(position, end);
    if (position >= end) {
      this.line++;
      return;
    }
    const char = source[position];
    if (char === DOUBLE_QUOTE || char === SINGLE_QUOTE) {
      const quoteEnd = this.findQuoteEnd(position);
      if (quoteEnd <= end) {
        const colon = this.skipBlanks(quoteEnd, end);
        if (colon < end && source[colon] === COLON && this.isIndicator(colon, end)) {
          this.addKey(indent, position + 1, quoteEnd - 1, FLAG_QUOTED);
          this.scanBlockValue(this.skipBlanks(colon + 1, end), end, indent);
          return;
        }
      }
      this.setValue(position, quoteEnd, VALUE_SCALAR);
      this.moveToLineAfter(quoteEnd - 1);
      return;
    }
    const isCollection = (char === LEFT_BRACE || char === LEFT_BRACKET) && !this.isTemplateStart(position);
    if (isCollection || char === PIPE || char === GREATER_THAN) {
      // There is no key, so this is the value of a list item, a document or an earlier key.
      this.scanBlockValue(position, end, this.blockFrames[this.topFrame]);
      return;
    }
    const textEnd = this.findPlainEnd(position, end);
    if (textEnd < end && source[textEnd] === COLON) {
      this.addKey(indent, position, this.trimEnd(position, textEnd), 0);
      this.scanBlockValue(this.skipBlanks(textEnd + 1, end), end, indent);
    } else {
      this.scanPlainScalar(position, this.trimEnd(position, textEnd), this.blockFrames[this.topFrame]);
    }
  }

  /**
   * Scans a key written as `? key`. Its value follows on a line that starts with a colon.
   *
   * Only a name on the first line is read. A list or a mapping can also be a key, but it has no
   * name that a query could match, so the key gets an empty name.
   */
  private scanExplicitKey(position: number, end: number, indent: number): void {
    const source = this.source;
    position = this.skipProperties(this.skipBlanks(position + 1, end), end);
    const char = position < end ? source[position] : HASH;
    let textEnd = position, flags = 0;
    if (char === DOUBLE_QUOTE || char === SINGLE_QUOTE) {
      textEnd = this.findQuoteEnd(position);
      const isClosed = textEnd > position + 1 && source[textEnd - 1] === char;
      if (isClosed) flags = FLAG_QUOTED;
    } else if (
      char !== HASH && char !== LEFT_BRACE && char !== LEFT_BRACKET && char !== PIPE && char !== GREATER_THAN
      && !(char === DASH && this.isIndicator(position, end))
    ) {
      textEnd = this.findPlainEnd(position, end);
    }
    const next = this.skipBlanks(textEnd, end);
    if (next < end && source[next] !== HASH) {
      this.addProblem(position, 'unsupported complex key');
      this.addKey(indent, position, position, 0);
    } else if (flags === FLAG_QUOTED) {
      this.addKey(indent, position + 1, textEnd - 1, FLAG_QUOTED);
    } else {
      this.addKey(indent, position, this.trimEnd(position, textEnd), 0);
    }
    this.explicitKey = this.recordCount - 1;
    this.moveToLineOf(textEnd - 1);
    // Skip the rest of the key.
    for (this.line++; this.line < this.lineStarts.length; this.line++) {
      const start = this.lineStarts[this.line], lineEnd = this.endOfLine(this.line);
      let content = start;
      while (content < lineEnd && source[content] === SPACE) content++;
      if (content < lineEnd && content - start <= indent) break;
    }
  }

  /**
   * Scans a value and moves to the line after it.
   *
   * @param indent - Column of the parent. Further lines of the value must be indented more.
   */
  private scanBlockValue(position: number, end: number, indent: number): void {
    const source = this.source;
    if (position < end && source[position] !== HASH) position = this.skipProperties(position, end);
    if (position >= end || source[position] === HASH) {
      this.line++;
      return;
    }
    const char = source[position];
    if (char === DOUBLE_QUOTE || char === SINGLE_QUOTE) {
      const quoteEnd = this.findQuoteEnd(position);
      this.setValue(position, quoteEnd, VALUE_SCALAR);
      this.moveToLineAfter(quoteEnd - 1);
    } else if (char === PIPE || char === GREATER_THAN) {
      this.scanBlockScalar(position, indent);
    } else if ((char === LEFT_BRACE || char === LEFT_BRACKET) && !this.isTemplateStart(position)) {
      this.moveToLineAfter(this.scanFlowValue(position) - 1);
    } else {
      // YAML does not allow ": " here. Keep it as part of the text.
      let textEnd = position;
      while (textEnd < end && !(source[textEnd] === HASH && isBlank(source[textEnd - 1]))) {
        if (source[textEnd] === LEFT_BRACE && this.isTemplateStart(textEnd)) textEnd = this.findTemplateEnd(textEnd) - 1;
        textEnd++;
      }
      this.scanPlainScalar(position, this.trimEnd(position, textEnd), indent);
    }
  }

  /** Returns where unquoted text ends: at a colon, a comment or `end`. */
  private findPlainEnd(position: number, end: number): number {
    const source = this.source;
    for (let next = position; next < end; next++) {
      const char = source[next];
      if (char === COLON) {
        if (this.isIndicator(next, end)) return next;
      } else if (char === HASH) {
        if (next > position && isBlank(source[next - 1])) return next;
      } else if (char === LEFT_BRACE && this.isTemplateStart(next)) {
        next = this.findTemplateEnd(next) - 1;
      }
    }
    return end;
  }

  /** Stores unquoted text and any further lines that belong to it. */
  private scanPlainScalar(position: number, textEnd: number, indent: number): void {
    const source = this.source;
    this.moveToLineOf(textEnd - 1);
    for (this.line++; this.line < this.lineStarts.length; this.line++) {
      const start = this.lineStarts[this.line];
      const end = this.endOfLine(this.line);
      let next = start;
      while (next < end && source[next] === SPACE) next++;
      if (next - start <= indent && next < end) break;
      next = this.skipBlanks(next, end);
      if (next >= end) continue;
      if (source[next] === HASH || this.isTemplateStart(next)) break;
      if (indent < 0 && (this.isDocumentMarker(start, DASH) || this.isDocumentMarker(start, DOT))) break;
      const nextEnd = this.findPlainEnd(next, end);
      if (nextEnd < end && source[nextEnd] === COLON) {
        // Read the line as a key, so that one mistake does not hide what follows.
        this.addProblem(next, 'mapping inside a scalar');
        break;
      }
      textEnd = this.trimEnd(next, nextEnd);
      if (nextEnd < end) {
        // A comment ends the text.
        this.line++;
        break;
      }
    }
    this.setValue(position, textEnd, source[position] === ASTERISK ? VALUE_ALIAS : VALUE_SCALAR);
  }

  /** Stores multi-line text that starts with `|` or `>`. Nothing inside it is read as a key. */
  private scanBlockScalar(position: number, indent: number): void {
    const source = this.source;
    let textEnd = this.endOfLine(this.line);
    for (this.line++; this.line < this.lineStarts.length; this.line++) {
      const start = this.lineStarts[this.line];
      const end = this.endOfLine(this.line);
      let next = start;
      while (next < end && next - start <= indent && source[next] === SPACE) next++;
      if (next - start <= indent) {
        // With less indentation, only blank lines and template lines are part of the text.
        next = this.skipBlanks(next, end);
        if (next < end) {
          if (!this.isTemplateStart(next)) break;
          this.isApproximate = true;
        }
        continue;
      }
      if (indent < 0 && (this.isDocumentMarker(start, DASH) || this.isDocumentMarker(start, DOT))) break;
      textEnd = end;
    }
    this.setValue(position, textEnd, VALUE_BLOCK_SCALAR);
  }

  /** Returns the position after the closing quote. */
  private findQuoteEnd(position: number): number {
    const source = this.source, quote = source[position], length = source.length;
    for (let next = position + 1; next < length; next++) {
      const char = source[next];
      if (char === quote) {
        // Two single quotes in a row stand for one.
        if (quote === SINGLE_QUOTE && next + 1 < length && source[next + 1] === SINGLE_QUOTE) {
          next++;
          continue;
        }
        return next + 1;
      }
      if (char === BACKSLASH && quote === DOUBLE_QUOTE) next++;
      else if (char === NEWLINE && !this.isJson && this.isDocumentMarker(next + 1, DASH)) break;
    }
    // End the text at the line break, so that the following lines can still be read.
    this.addProblem(position, 'unclosed quote');
    const newline = source.indexOf(NEWLINE, position);
    return newline < 0 ? length : newline;
  }

  // Records

  /** Adds a record and returns its number. */
  private addRecord(parent: number, keyStart: number, keyEnd: number, itemIndex: number, meta: number): number {
    if (keyEnd - keyStart === 2 && this.source[keyStart] === LESS_THAN && this.source[keyStart + 1] === LESS_THAN) {
      meta |= FLAG_MERGE << 16;
    }
    const start = this.recordCount * RECORD_SIZE;
    if (start === this.records.length) this.records = doubled(this.records);
    const records = this.records;
    records[start + OFFSET_PARENT] = parent;
    records[start + OFFSET_KEY_START] = keyStart;
    records[start + OFFSET_KEY_END] = keyEnd;
    records[start + OFFSET_VALUE_START] = keyEnd;
    records[start + OFFSET_VALUE_END] = keyEnd;
    records[start + OFFSET_LINE] = this.line;
    records[start + OFFSET_ITEM_INDEX] = itemIndex;
    records[start + OFFSET_META] = meta;
    this.lastEnd = keyEnd;
    return this.recordCount++;
  }

  private addKey(indent: number, keyStart: number, keyEnd: number, flags: number): void {
    this.closeFramesForKey(indent);
    if (this.blockFrames[this.topFrame] < indent) {
      const owner = this.blockFrames[this.topFrame + BLOCK_CURRENT];
      this.openBlockCollection(owner, keyStart, VALUE_MAPPING);
      this.pushBlockFrame(indent, 0, owner);
    }
    const parent = this.blockFrames[this.topFrame + BLOCK_OWNER];
    this.blockFrames[this.topFrame + BLOCK_CURRENT] = this.addRecord(parent, keyStart, keyEnd, -1, KIND_KEY | flags << 16);
  }

  private addItem(indent: number, position: number): void {
    while (this.blockFrames[this.topFrame] > indent) this.popBlockFrame();
    // A list can start at the same column as the key that holds it.
    if (this.blockFrames[this.topFrame] < indent || this.blockFrames[this.topFrame + BLOCK_IS_SEQUENCE] === 0) {
      const owner = this.blockFrames[this.topFrame + BLOCK_CURRENT];
      this.openBlockCollection(owner, position, VALUE_SEQUENCE);
      this.pushBlockFrame(indent, 1, owner);
    }
    const frames = this.blockFrames, top = this.topFrame;
    frames[top + BLOCK_CURRENT] = this.addRecord(frames[top + BLOCK_OWNER], position, position, frames[top + BLOCK_ITEM_COUNT]++, KIND_ITEM);
  }

  private openBlockCollection(owner: number, position: number, valueKind: number): void {
    const start = owner * RECORD_SIZE;
    const previousKind = this.records[start + OFFSET_META] >> 8 & 255;
    if (previousKind !== VALUE_NULL && previousKind !== valueKind) this.addProblem(position, 'second value');
    this.setValueKind(start, valueKind);
    this.records[start + OFFSET_VALUE_START] = position;
  }

  /** Stores the value of the current key, list item or document. */
  private setValue(position: number, end: number, valueKind: number): void {
    const start = this.blockFrames[this.topFrame + BLOCK_CURRENT] * RECORD_SIZE;
    const records = this.records;
    this.lastEnd = end;
    if ((records[start + OFFSET_META] >> 8 & 255) !== VALUE_NULL) {
      this.addProblem(position, 'second value');
      return;
    }
    records[start + OFFSET_VALUE_START] = position;
    records[start + OFFSET_VALUE_END] = end;
    records[start + OFFSET_META] |= valueKind << 8;
  }

  /** Replaces the value kind of the record that starts at `start`. */
  private setValueKind(start: number, valueKind: number): void {
    this.records[start + OFFSET_META] = this.records[start + OFFSET_META] & ~0xff00 | valueKind << 8;
  }

  // Flow content and JSON

  /**
   * Skips white space, line breaks and comments.
   *
   * @returns The position of the next token, or the end of the source if there is none in this document.
   */
  private skipFlowSpace(position: number): number {
    const source = this.source, length = source.length, isJson = this.isJson;
    while (position < length) {
      const char = source[position];
      if (char === SPACE || char === TAB || char === CARRIAGE_RETURN) {
        position++;
      } else if (char === NEWLINE) {
        position++;
        if (!isJson && this.isDocumentMarker(position, DASH)) return length;
      } else if (
        char === HASH && !isJson
        || char === SLASH && isJson && position + 1 < length && source[position + 1] === SLASH
      ) {
        position = source.indexOf(NEWLINE, position);
        if (position < 0) return length;
      } else if (char === SLASH && isJson && position + 1 < length && source[position + 1] === ASTERISK) {
        let end = position + 2;
        while (end + 1 < length && !(source[end] === ASTERISK && source[end + 1] === SLASH)) end++;
        if (end + 1 >= length) return length;
        position = end + 2;
      } else {
        return position;
      }
    }
    return position;
  }

  /**
   * Scans a flow collection, or any JSON value, and stores it in the current record.
   *
   * Nested collections use a list of frames instead of recursion, so deep nesting cannot
   * overflow the call stack.
   *
   * @returns The position after the value.
   */
  private scanFlowValue(position: number): number {
    const source = this.source, isJson = this.isJson;
    const first = source[position];
    if (first !== LEFT_BRACE && first !== LEFT_BRACKET) {
      const end = this.findFlowScalarEnd(position);
      this.setValue(position, end, VALUE_SCALAR);
      return end;
    }
    let end = position;
    let top = this.openFlowCollection(-FRAME_SIZE, this.blockFrames[this.topFrame + BLOCK_CURRENT], position);
    position++;
    for (let step = 0; ; step++) {
      if ((step & 4095) === 0 && this.shouldStop()) return source.length;
      const previous = position;
      position = this.skipFlowSpace(position);
      const frames = this.flowFrames;
      if (position >= source.length) {
        // Close everything after the last token, so that scanning can continue there.
        this.addProblem(end, 'unclosed flow collection');
        for (let frame = top; frame >= 0; frame -= FRAME_SIZE) {
          this.records[frames[frame + FLOW_OWNER] * RECORD_SIZE + OFFSET_VALUE_END] = end;
        }
        this.lastEnd = end;
        return Math.max(end, previous);
      }
      const char = source[position];
      if (char === COMMA) {
        frames[top + FLOW_CURRENT] = -1;
        frames[top + FLOW_EXPECTS_VALUE] = 0;
        position++;
        continue;
      }
      if (char === RIGHT_BRACKET || char === RIGHT_BRACE) {
        position++;
        end = position;
        this.records[frames[top + FLOW_OWNER] * RECORD_SIZE + OFFSET_VALUE_END] = end;
        this.lastEnd = end;
        top -= FRAME_SIZE;
        if (top < 0) return end;
        continue;
      }
      if (char === QUESTION_MARK && !isJson && this.isFlowIndicator(position)) {
        position++; // The key that follows is read like any other.
        continue;
      }
      if (char === COLON && (isJson || frames[top + FLOW_CURRENT] >= 0 || this.isFlowIndicator(position))) {
        if (frames[top + FLOW_CURRENT] < 0 && !isJson) {
          // A key without a name, as in `{: value}`. In a list, it is a mapping with one key.
          this.moveToLineOf(position);
          let owner = frames[top + FLOW_OWNER];
          if (frames[top + FLOW_IS_SEQUENCE] !== 0) {
            owner = this.addRecord(owner, position, position, frames[top + FLOW_ITEM_COUNT]++, KIND_ITEM);
            this.setValueKind(owner * RECORD_SIZE, VALUE_MAPPING);
          }
          frames[top + FLOW_CURRENT] = this.addRecord(owner, position, position, -1, KIND_KEY);
        }
        frames[top + FLOW_EXPECTS_VALUE] = 1;
        position++;
        continue;
      }
      if (char === AMPERSAND || char === EXCLAMATION_MARK) {
        // Skip an anchor or a tag.
        while (position < source.length && !isBlank(source[position]) && source[position] !== NEWLINE && source[position] !== COMMA) position++;
        continue;
      }

      this.moveToLineOf(position);
      const isSequence = frames[top + FLOW_IS_SEQUENCE] !== 0, isValue = frames[top + FLOW_EXPECTS_VALUE] !== 0;
      const owner = frames[top + FLOW_OWNER];
      if (isSequence && !isValue) {
        frames[top + FLOW_CURRENT] = this.addRecord(owner, position, position, frames[top + FLOW_ITEM_COUNT]++, KIND_ITEM);
      }
      if ((char === LEFT_BRACE || char === LEFT_BRACKET) && (isJson || !this.isTemplateStart(position))) {
        if (frames[top + FLOW_CURRENT] < 0) {
          this.addProblem(position, 'unsupported complex key');
          frames[top + FLOW_CURRENT] = this.addRecord(owner, position, position, -1, KIND_KEY);
        }
        top = this.openFlowCollection(top, frames[top + FLOW_CURRENT], position);
        position++;
        end = position;
        continue;
      }

      end = this.findFlowScalarEnd(position);
      let keyStart = position, keyEnd = end, flags = 0;
      if ((char === DOUBLE_QUOTE || char === SINGLE_QUOTE) && end > position + 1) {
        keyStart = position + 1;
        keyEnd = end - 1;
        flags = FLAG_QUOTED;
      }
      if (isSequence && !isValue && !isJson) {
        // A list item written as `[key: value]` is a mapping with one key.
        const next = this.skipFlowSpace(end);
        if (next < source.length && source[next] === COLON) {
          const item = frames[top + FLOW_CURRENT];
          this.setValueKind(item * RECORD_SIZE, VALUE_MAPPING);
          this.records[item * RECORD_SIZE + OFFSET_VALUE_START] = position;
          frames[top + FLOW_CURRENT] = this.addRecord(item, keyStart, keyEnd, -1, KIND_KEY | flags << 16);
          position = end;
          continue;
        }
      }
      if (!isSequence && !isValue) {
        frames[top + FLOW_CURRENT] = this.addRecord(owner, keyStart, keyEnd, -1, KIND_KEY | flags << 16);
      } else if (frames[top + FLOW_CURRENT] >= 0) {
        const start = frames[top + FLOW_CURRENT] * RECORD_SIZE, records = this.records;
        records[start + OFFSET_VALUE_START] = position;
        records[start + OFFSET_VALUE_END] = end;
        this.setValueKind(start, char === ASTERISK ? VALUE_ALIAS : VALUE_SCALAR);
        if (isSequence && isValue) records[records[start + OFFSET_PARENT] * RECORD_SIZE + OFFSET_VALUE_END] = end;
      }
      position = end;
      this.lastEnd = end;
    }
  }

  /** Checks whether a `?` or `:` in a flow collection stands alone. Otherwise it is part of a text. */
  private isFlowIndicator(position: number): boolean {
    if (position + 1 >= this.source.length) return true;
    const next = this.source[position + 1];
    return next === SPACE || next === TAB || next === NEWLINE || next === CARRIAGE_RETURN || next === COMMA
      || next === LEFT_BRACKET || next === RIGHT_BRACKET || next === LEFT_BRACE || next === RIGHT_BRACE;
  }

  /** Adds a flow frame after the one at `top` and returns where it starts. */
  private openFlowCollection(top: number, owner: number, position: number): number {
    const isSequence = this.source[position] === LEFT_BRACKET;
    const start = owner * RECORD_SIZE;
    this.setValueKind(start, isSequence ? VALUE_SEQUENCE : VALUE_MAPPING);
    this.records[start + OFFSET_VALUE_START] = position;
    top += FRAME_SIZE;
    if (top === this.flowFrames.length) this.flowFrames = doubled(this.flowFrames);
    const frames = this.flowFrames;
    frames[top + FLOW_OWNER] = owner;
    frames[top + FLOW_CURRENT] = -1;
    frames[top + FLOW_IS_SEQUENCE] = isSequence ? 1 : 0;
    frames[top + FLOW_EXPECTS_VALUE] = 0;
    frames[top + FLOW_ITEM_COUNT] = 0;
    return top;
  }

  /** Returns the end of the text at `position`. The result is always greater than `position`. */
  private findFlowScalarEnd(position: number): number {
    const source = this.source, length = source.length, isJson = this.isJson;
    if (source[position] === DOUBLE_QUOTE || source[position] === SINGLE_QUOTE && !isJson) return this.findQuoteEnd(position);
    let next = position, end = position;
    while (next < length) {
      const char = source[next];
      if (char === COMMA || char === LEFT_BRACKET || char === RIGHT_BRACKET || char === LEFT_BRACE || char === RIGHT_BRACE) {
        if (char === LEFT_BRACE && !isJson && this.isTemplateStart(next)) {
          next = this.findTemplateEnd(next);
          end = next;
          continue;
        }
        break;
      }
      if (char === COLON) {
        if (isJson || this.isFlowIndicator(next)) break;
      } else if (char === HASH) {
        if (next > position && isBlank(source[next - 1])) break;
      } else if (char === SPACE || char === TAB || char === CARRIAGE_RETURN) {
        next++;
        continue;
      } else if (char === NEWLINE) {
        if (isJson || this.isDocumentMarker(next + 1, DASH)) break;
        next++;
        continue;
      }
      next++;
      end = next;
    }
    return Math.max(end, position + 1);
  }
}

/** Copies an array into one that is twice as long. */
function doubled(array: Int32Array<ArrayBuffer>): Int32Array<ArrayBuffer> {
  const larger = new Int32Array(array.length * 2);
  larger.set(array);
  return larger;
}
