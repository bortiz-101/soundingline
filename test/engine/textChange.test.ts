/**
 * Tests for applying edits. The result must equal the encoded text after the edit.
 *
 * @module
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findLineStarts } from '../../src/engine/scan.ts';
import { applyChange, type Text } from '../../src/engine/textChange.ts';
import { FakeDocument } from './fakeDocument.ts';

const encode = (text: string): Text => {
  const source = new TextEncoder().encode(text);
  return { source, lineStarts: findLineStarts(source) };
};

test('2,000 random edits give the same text and lines as encoding everything again', () => {
  const pieces = ['', 'a', 'é', '語', '🚀', '\n', '\r\n', 'key: 1\n', 'x\n\ny'];
  let seed = 1;
  const random = (limit: number) => {
    seed = seed * 48271 % 2147483647;
    return seed % limit;
  };
  const document = new FakeDocument('a', 'one: 1\r\ntwo: 🚀 é 語\n');
  let text = encode(document.getText());
  /** Returns a random offset that is not inside a surrogate pair, which VS Code does not allow either. */
  const randomOffset = () => {
    const offset = random(document.getText().length + 1);
    return /[\udc00-\udfff]/.test(document.getText()[offset] ?? '') ? offset - 1 : offset;
  };
  for (let i = 0; i < 2000; i++) {
    const start = randomOffset(), other = random(3) === 0 ? randomOffset() : start;
    const [change] = document.replace(Math.min(start, other), Math.max(start, other), pieces[random(pieces.length)] + pieces[random(pieces.length)]).contentChanges;
    const { start: from, end: to } = change.range;
    text = applyChange(text, {
      startLine: from.line, startCharacter: from.character, endLine: to.line, endCharacter: to.character, text: change.text,
    });
    assert.deepEqual(text, encode(document.getText()), `edit ${i}`);
  }
});
