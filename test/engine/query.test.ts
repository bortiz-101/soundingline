/**
 * Tests for the query syntax. Each supported form has at least one row.
 *
 * @module
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { findPathAt, Query } from '../../src/engine/query.ts';
import { scan } from '../../src/engine/scan.ts';

const index = scan(new TextEncoder().encode(`
kind: Deployment
metadata:
  name: web
  labels: {app.kubernetes.io/name: web}
spec:
  replicas: 3
  template:
    metadata: {}
    spec:
      containers:
      - image: nginx
      - image: busybox
---
kind: Deployment
metadata: {name: api}
spec: {replicas: 1, minReplicas: 1}
---
kind: ConfigMap
data:
  spec: {replicas: 2}
  file.yaml: |
    replicas: 9
`), false);

const web = '.spec.template.spec.containers';

/** A query, what it checks, and the paths it must find. */
const cases: [query: string, description: string, paths: string[]][] = [
  ['replicas', 'any key that contains the text', ['.spec.replicas', '.spec.replicas', '.spec.minReplicas', '.data.spec.replicas']],
  ['Replicas', 'a capital letter makes case matter', ['.spec.minReplicas']],
  ['spec.replicas', 'a path at any depth', ['.spec.replicas', '.spec.replicas', '.spec.minReplicas', '.data.spec.replicas']],
  ['.spec.replicas', 'a path from the top of the document', ['.spec.replicas', '.spec.replicas', '.spec.minReplicas']],
  ['pec.replicas', 'only the last part can be incomplete', []],
  ['spec.template.spec.containers.image', 'list items need no position', [`${web}[0].image`, `${web}[1].image`]],
  ['containers[0].image', 'one list item', [`${web}[0].image`]],
  ['spec.*.metadata', 'exactly one key in between', ['.spec.template.metadata']],
  ['spec.template.**.image', 'any number of keys in between', [`${web}[0].image`, `${web}[1].image`]],
  ['spec.**.replicas', 'also no keys in between', ['.spec.replicas', '.spec.replicas', '.spec.minReplicas', '.data.spec.replicas']],
  ['labels."app.kubernetes.io/name"', 'a key that contains dots', ['.metadata.labels."app.kubernetes.io/name"']],
  ['app.kubernetes.io/name', 'the same key without quotes', ['.metadata.labels."app.kubernetes.io/name"']],
  ['labels.app.kubernetes.io/name: web', 'the same key after another key', ['.metadata.labels."app.kubernetes.io/name"']],
  ['.app.kubernetes.io/name', 'a key without quotes only at the top', []],
  ['image: nginx', 'a key and its value', [`${web}[0].image`]],
  ['containers.image: BUSY', 'a value with capital letters', []],
  ['containers.image: busy', 'a path and a value', [`${web}[1].image`]],
  ['@Deployment/web spec.replicas', 'one resource', ['.spec.replicas']],
  ['@deployment/WEB replicas', 'a resource name with capital letters', []],
  ['@deployment/web replicas', 'a resource in lower case', ['.spec.replicas']],
  ['@Deployment spec.**.image', 'all resources of a kind', [`${web}[0].image`, `${web}[1].image`]],
];

for (const [query, description, paths] of cases) {
  test(`${query} (${description})`, () => {
    assert.deepEqual(new Query(query).run(index, 200).hits.map((hit) => hit.path), paths);
  });
}

test('every path finds its own key again', () => {
  const text = readFileSync(join(import.meta.dirname, '../fixtures/torture.yaml'), 'utf8')
    + '---\n\'a"b\': {"c\\\\d": 1, "e\\"f": 2, "*": 3, "@g": 4, "h: i": 5, "": 6, "[0]": 7, "j k": [{l: 8}]}\n';
  const allKeys = scan(new TextEncoder().encode(text), false);
  for (const hit of new Query('*').run(allKeys, Infinity).hits) {
    const found = new Query(hit.path).run(allKeys, Infinity).hits;
    assert.ok(found.some((other) => isDeepStrictEqual(other, hit)), hit.path);
  }
});

test('the limit applies to the hits and not to the total', () => {
  const { hits, total } = new Query('replicas').run(index, 2);
  assert.deepEqual([hits.map((hit) => hit.resource), total], [['Deployment/web', 'Deployment/api'], 4]);
});

test('finds the path at a position', () => {
  const text = [
    'spec: # comment',
    '  list:',
    '  - name: web',
    '',
    '    "a.b": |',
    '      text: 1',
    '# comment',
    'flow: {x: 1, 🚀: 2,',
    '  y: 3',
    '}',
    '---',
    '# only a comment',
  ];
  const source = new TextEncoder().encode(text.join('\n'));
  // Line, column and the expected path.
  const positions: [number, number, string][] = [
    [0, 0, '.spec'], [0, 12, '.spec'], [1, 0, '.spec.list'], [2, 2, '.spec.list[0]'], [2, 6, '.spec.list[0].name'],
    [2, 13, '.spec.list[0].name'], [3, 0, '.spec.list[0]'], [4, 4, '.spec.list[0]."a.b"'], [5, 9, '.spec.list[0]."a.b"'],
    [7, 7, '.flow.x'], [7, 13, '.flow.🚀'], [7, 17, '.flow.🚀'], [8, 0, '.flow.y'], [9, 0, '.flow'], [11, 3, ''],
  ];
  const allLines = scan(source, false);
  for (const [line, character, path] of positions) assert.equal(findPathAt(allLines, line, character), path, `${line}:${character}`);
  assert.equal(findPathAt(scan(new Uint8Array(0), false), 0, 0), '');
});
