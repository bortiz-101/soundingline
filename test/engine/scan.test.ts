/**
 * Tests for the scanner. They use the query `*`, which lists every key with its path and position.
 *
 * @module
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { isCollection, isMap, isSeq, LineCounter, parseAllDocuments, type Scalar } from 'yaml';
import { Query, type Hit } from '../../src/engine/query.ts';
import { scan } from '../../src/engine/scan.ts';

const encoder = new TextEncoder();

/** A key as both parsers report it. The `yaml` package knows nothing about Kubernetes resources. */
type Key = Omit<Hit, 'resource'>;

function listKeys(text: string, isJson = false): Key[] {
  return new Query('*').run(scan(encoder.encode(text), isJson), Infinity).hits.map(({ resource: _, ...key }) => key);
}

const listPaths = (text: string, isJson = false): string[] => listKeys(text, isJson).map((hit) => hit.path);

/**
 * Lists all keys with the `yaml` package, in the same form as `listKeys`.
 *
 * A key that is a list or a mapping has no name, so its path contains `""`.
 */
function listKeysWithYaml(text: string): Key[] {
  const lineCounter = new LineCounter();
  const hits: Key[] = [];
  const visit = (node: unknown, path: string): void => {
    if (isSeq(node)) for (const [i, item] of node.items.entries()) visit(item, `${path}[${i}]`);
    if (!isMap(node)) return;
    for (const { key, value } of node.items) {
      let [start, end] = isCollection(key) ? [0, 0] : (key as Scalar).range!;
      if (end > start && (text[start] === '"' || text[start] === "'")) {
        start++;
        end--;
      }
      const name = text.slice(start, end);
      const keyPath = `${path}.${name === '' || /[.[\]"\\*: @]/.test(name) ? `"${name.replace(/["\\]/g, '\\$&')}"` : name}`;
      const { line, col } = lineCounter.linePos(start);
      hits.push({ path: keyPath, line: line - 1, startCharacter: col - 1, endCharacter: col - 1 + name.length });
      visit(value, keyPath);
    }
  };
  for (const document of parseAllDocuments(text, { lineCounter, uniqueKeys: false, resolveKnownTags: false })) {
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

/** Tests of the YAML test suite whose paths differ on purpose. */
const knownDifferences: Record<string, string> = {
  '2SXE': '`*a:` is read as an alias and a colon. YAML allows the colon in the name of the alias.',
  '4FJ6': 'A list is a key inside brackets.',
  '5WE3': 'Block text is a key. It gets an empty name.',
  '6BFJ': 'A list in brackets is a key.',
  '9MMW': 'A mapping is a key inside brackets.',
  'DFF7': 'A `?` in brackets has nothing after it.',
  'JTV5': 'A key has more than one line. Only the first line is used.',
  'KK5P': 'Block text is a key. It gets an empty name.',
  'LX3P': 'A list in brackets is a key.',
  'Q9WF': 'A mapping in braces is a key. Its own keys are listed instead.',
};

test('finds the same paths as the yaml package in the YAML test suite', () => {
  const folder = join(import.meta.dirname, '../fixtures/generated/yaml-test-suite');
  const names = readdirSync(folder, { recursive: true, encoding: 'utf8' })
    // An `error` file marks invalid YAML.
    .filter((file) => file.endsWith('in.yaml') && !existsSync(join(folder, file, '../error')))
    .map((file) => file.slice(0, -'/in.yaml'.length));
  assert.equal(names.length, 308);
  const differences = names.filter((name) => {
    const text = readFileSync(join(folder, name, 'in.yaml'), 'utf8').replace(/^\uFEFF/, '');
    return !isDeepStrictEqual(listPaths(text), listKeysWithYaml(text).map((hit) => hit.path));
  });
  assert.deepEqual(differences.sort(), Object.keys(knownDifferences).sort());
});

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

test('reads an explicit key with an unclosed quote', () => {
  assert.deepEqual(listPaths("? 'abc\nnext: 1\n"), [".'abc", '.next']);
  assert.deepEqual(listPaths("? '"), [".'"]);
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

test('returns nothing if any check reports a cancellation', () => {
  const yaml = encoder.encode('a: 1\n'.repeat(5000)), json = encoder.encode(`[${'1,'.repeat(5000)}1]`);
  const query = new Query('a'), index = scan(encoder.encode('a: 1\n'.repeat(20_000)), false);
  const operations: ((isCancelled: () => boolean) => unknown)[] = [
    (isCancelled) => scan(yaml, false, isCancelled),
    (isCancelled) => scan(json, true, isCancelled),
    (isCancelled) => query.run(index, 1, isCancelled),
  ];
  for (const run of operations) {
    let checkCount = 0;
    assert.notEqual(run(() => { checkCount++; return false; }), undefined);
    assert.ok(checkCount > 1);
    for (let last = 1; last <= checkCount; last++) {
      let count = 0;
      assert.equal(run(() => ++count >= last), undefined);
    }
  }
});
