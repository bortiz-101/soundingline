// Fails unless Go and TypeScript build identical records and return identical results,
// before and after edits, on every fixture.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { impls } from './client.ts';

const dir = join(import.meta.dirname, '../../../testdata/generated');
const files = process.argv[2] ? [process.argv[2]] : ['torture.yaml', 'manifest-100k.yaml', 'cert-manager-1m.yaml', 'unicode-1m.yaml', 'broken-1m.yaml', 'helm-templates.yaml', 'multi-10m.yaml', 'single-crd-10m.yaml', 'openapi-50m.json'];
const queries = ['replicas', 'spec.replicas', '.spec.replicas', 'spec.template.spec.containers.image', 'containers[0].image', 'spec.*.metadata', 'spec.template.**.image',
  'labels."app.kubernetes.io/name"', 'image: nginx', 'containers.image: argo', '@Deployment/web spec.replicas', '@Deployment spec.**.image', 'Type', 'description: the', '.kind', '**.name', 'アプリ', 'x"y'];
const clients = ['go', 'go-json', 'ts-1', 'ts-2'].map((n) => ({ n, c: impls[n](dir) }));
await Promise.all(clients.map((x) => x.c.ready));
for (const f of files) {
  // VS Code hands over text without the BOM.
  const text = readFileSync(join(dir, f), 'utf8').replace(/^\uFEFF/, '');
  const lines = text.split('\n').length;
  const seen: unknown[] = [];
  for (const { c } of clients) {
    const log: unknown[] = [];
    let v = 1;
    await c.open(f, v, text, f.endsWith('.json')).result;
    const look = async () => {
      for (const q of queries) {
        const r = await c.search(f, v, q, true).result;
        log.push([q, r.version, r.total, r.hits ?? []]);
      }
      const { digest, records, problems } = await c.digest(f).result;
      log.push({ digest, records, problems });
    };
    await look();
    for (let k = 0; k < 20; k++) {
      const line = Math.floor((k * 7919) % (lines - 2));
      c.change(f, ++v, [{ startLine: line, startChar: 0, endLine: line + (k % 2), endChar: 0, text: ['x🚀: 1\n', 'a', '"', '  \n'][k % 4] }]);
    }
    await look();
    seen.push(log);
  }
  for (const s of seen.slice(1)) assert.deepEqual(JSON.parse(JSON.stringify(s)), JSON.parse(JSON.stringify(seen[0]).replace(/"hits":null/g, '"hits":[]')));
  const log = seen[0] as [string, number, number][];
  console.log('same', f, JSON.stringify(log[queries.length]), log.slice(0, queries.length).map((l) => l[2]).join(' '));
}
await Promise.all(clients.map((x) => x.c.close()));
