/**
 * Applies edits to UTF-8 text without needing the whole text again.
 *
 * @module
 */

/** Text that replaces a range of a document. Lines count from 0, columns are UTF-16 code units. */
export interface TextChange {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
  text: string;
}

/** Text as UTF-8 and the byte position where each line starts. */
export interface Text {
  source: Uint8Array<ArrayBuffer>;
  lineStarts: Int32Array<ArrayBuffer>;
}

/** Returns a copy of the text with one change applied. */
export function applyChange({ source, lineStarts }: Text, change: TextChange): Text {
  const start = toByteOffset({ source, lineStarts }, change.startLine, change.startCharacter);
  const end = toByteOffset({ source, lineStarts }, change.endLine, change.endCharacter);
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

/** Converts a line and a column to a byte position. */
export function toByteOffset({ source, lineStarts }: Text, line: number, character: number): number {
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
