/**
 * Tests for the scanner. They use the query `*`, which lists every key with its path and position.
 *
 * @module
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isMap, isSeq, LineCounter, parseAllDocuments, type Scalar } from 'yaml';
import { Query, type Hit } from '../../src/engine/query.ts';
import { scan } from '../../src/engine/scan.ts';

const encoder = new TextEncoder();

function listKeys(text: string, isJson = false): Hit[] {
  return new Query('*').run(scan(encoder.encode(text), isJson), Infinity).hits;
}

const listPaths = (text: string, isJson = false): string[] => listKeys(text, isJson).map((hit) => hit.path);

/** Lists all keys with the `yaml` package, in the same form as `listKeys`. */
function listKeysWithYaml(text: string): Hit[] {
  const lineCounter = new LineCounter();
  const hits: Hit[] = [];
  const visit = (node: unknown, path: string): void => {
    if (isSeq(node)) node.items.forEach((item, i) => visit(item, `${path}[${i}]`));
    if (!isMap(node)) return;
    for (const { key, value } of node.items) {
      let [start, end] = (key as Scalar).range!;
      if (text[start] === '"' || text[start] === "'") {
        start++;
        end--;
      }
      const name = text.slice(start, end);
      const keyPath = `${path}.${/[.[\]"*: @]/.test(name) ? `"${name}"` : name}`;
      const { line, col } = lineCounter.linePos(start);
      hits.push({ path: keyPath, line: line - 1, startCharacter: col - 1, endCharacter: col - 1 + name.length });
      visit(value, keyPath);
    }
  };
  for (const document of parseAllDocuments(text, { lineCounter })) {
    assert.deepEqual(document.errors, []);
    visit(document.contents, '');
  }
  return hits;
}

// `torture.yaml` covers the syntax. The other files are real manifests, one with many scripts.
for (const file of ['torture.yaml', 'generated/cert-manager-1m.yaml', 'generated/unicode-1m.yaml']) {
  test(`finds the same keys as the yaml package in ${file}`, () => {
    // VS Code removes the byte order mark before extensions see the text.
    const text = readFileSync(join(import.meta.dirname, '../fixtures', file), 'utf8').replace(/^\uFEFF/, '');
    assert.deepEqual(listKeys(text), listKeysWithYaml(text));
  });
}

test('reads JSON with comments', () => {
  const text = '{\n  // "no": 1\n  "a": [1, {"b.c": 2}], /* "no": 1 */\n  "d": {"e": null},\n}';
  assert.deepEqual(listPaths(text, true), ['.a', '.a[1]."b.c"', '.d', '.d.e']);
});

test('continues after a broken document', () => {
  for (const broken of ['a: "open', 'a: {b: [', 'a: 1\n  b: 2']) {
    const text = `${broken}\n---\nnext: 1\n`;
    assert.equal(listPaths(text).at(-1), '.next', broken);
    assert.notEqual(scan(encoder.encode(text), false).problems.length, 0, broken);
  }
});

test('skips templates and marks the result as approximate', () => {
  const text = '{{- if .Values.enabled }}\nname: {{ .Values.name | quote }}\n{{- end }}\nport: 80\n';
  assert.deepEqual(listPaths(text), ['.name', '.port']);
  assert.equal(scan(encoder.encode(text), false).isApproximate, true);
});

test('reads deeply nested text', () => {
  const depth = 100_000;
  assert.equal(scan(encoder.encode('['.repeat(depth) + ']'.repeat(depth)), true).recordCount, depth);
});

test('stops when cancelled', () => {
  const source = encoder.encode('a: 1\n');
  assert.equal(scan(source, false, () => true), undefined);
  assert.equal(new Query('a').run(scan(source, false), 1, () => true), undefined);
});
