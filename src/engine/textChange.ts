/**
 * Applies edits to a document that is stored as UTF-8.
 *
 * The extension only has to send what changed, which is much faster than sending a large file again.
 *
 * @module
 */

/**
 * Text that replaces a range of a document.
 *
 * Lines and columns start at 0. Columns count UTF-16 code units, as VS Code does. The range is
 * empty if the change only inserts text.
 */
export interface TextChange {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
  /** The new text. Empty if the change only removes text. */
  text: string;
}

/** The text of a document as UTF-8. */
export interface EncodedText {
  source: Uint8Array<ArrayBuffer>;
  /** Byte position of the start of each line. */
  lineStarts: Int32Array<ArrayBuffer>;
}

/** Returns a copy of the text with one change applied. The original does not change. */
export function applyChange(text: EncodedText, change: TextChange): EncodedText {
  const { source, lineStarts } = text;
  const start = toByteOffset(text, change.startLine, change.startCharacter);
  const end = toByteOffset(text, change.endLine, change.endCharacter);
  const inserted = new TextEncoder().encode(change.text);
  const lengthChange = inserted.length - (end - start);

  const newSource = new Uint8Array(source.length + lengthChange);
  newSource.set(source.subarray(0, start));
  newSource.set(inserted, start);
  newSource.set(source.subarray(end), start + inserted.length);

  const insertedLineStarts: number[] = [];
  inserted.forEach((byte, i) => {
    if (byte === 10) insertedLineStarts.push(start + i + 1);
  });
  const linesBefore = change.startLine + 1, firstLineAfter = change.endLine + 1;
  const newLineStarts = new Int32Array(linesBefore + insertedLineStarts.length + lineStarts.length - firstLineAfter);
  newLineStarts.set(lineStarts.subarray(0, linesBefore));
  newLineStarts.set(insertedLineStarts, linesBefore);
  for (let from = firstLineAfter, to = linesBefore + insertedLineStarts.length; from < lineStarts.length; from++, to++) {
    newLineStarts[to] = lineStarts[from] + lengthChange;
  }
  return { source: newSource, lineStarts: newLineStarts };
}

/**
 * Converts a line and a column to a byte position.
 *
 * @param line - Line number, counted from 0.
 * @param character - Column in UTF-16 code units.
 */
export function toByteOffset({ source, lineStarts }: EncodedText, line: number, character: number): number {
  let offset = lineStarts[line];
  while (character > 0 && offset < source.length) {
    const byte = source[offset];
    // The first byte gives the length of a character. Only four-byte characters use two UTF-16 units.
    const length = byte < 0x80 ? 1 : byte < 0xe0 ? 2 : byte < 0xf0 ? 3 : 4;
    character -= length === 4 ? 2 : 1;
    offset += length;
  }
  return offset;
}
