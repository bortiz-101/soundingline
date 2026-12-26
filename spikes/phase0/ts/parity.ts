/**
 * Checks that all engines agree.
 *
 * For each fixture, every engine must create identical records and return identical search
 * results, both before and after a series of edits.
 *
 * Usage: `parity.ts [file]`, where `file` is a name in `testdata/generated`. The default is all files.
 *
 * @module
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { clientFactories, type EngineClient } from './client.ts';

const FIXTURES_FOLDER = join(import.meta.dirname, '../../../testdata/generated');
const EDIT_COUNT = 20;
const INSERTED_TEXTS = ['x🚀: 1\n', 'a', '"', '  \n'];

const fileNames = process.argv[2] ? [process.argv[2]] : [
  'torture.yaml', 'manifest-100k.yaml', 'cert-manager-1m.yaml', 'unicode-1m.yaml', 'broken-1m.yaml',
  'helm-templates.yaml', 'multi-10m.yaml', 'single-crd-10m.yaml', 'openapi-50m.json',
];
const queries = [
  'replicas', 'spec.replicas', '.spec.replicas', 'spec.template.spec.containers.image', 'containers[0].image',
  'spec.*.metadata', 'spec.template.**.image', 'labels."app.kubernetes.io/name"', 'image: nginx',
  'containers.image: argo', '@Deployment/web spec.replicas', '@Deployment spec.**.image', 'Type', 'description: the',
  '.kind', '**.name', 'アプリ', 'x"y',
];

/** Runs every query and returns all results, followed by a digest of the records. */
async function collectResults(client: EngineClient, documentId: string, version: number) {
  const searches = [];
  for (const query of queries) {
    const { version: searchedVersion, total, hits } = await client.searchDocument(documentId, version, query, true).response;
    searches.push({ query, searchedVersion, total, hits: hits ?? [] });
  }
  const { digest, records, problems } = await client.getDigest(documentId).response;
  return { searches, digest, records, problems };
}

/** Opens a file, edits it, and returns the results from before and after the edits. */
async function exerciseClient(client: EngineClient, fileName: string, text: string) {
  const lineCount = text.split('\n').length;
  let version = 1;
  await client.openDocument(fileName, version, text, fileName.endsWith('.json')).response;
  const before = await collectResults(client, fileName, version);
  for (let i = 0; i < EDIT_COUNT; i++) {
    // Multiplying by a prime number spreads the edits over the file.
    const startLine = (i * 7919) % (lineCount - 2);
    client.changeDocument(fileName, ++version, [{
      startLine, startCharacter: 0, endLine: startLine + (i % 2), endCharacter: 0, text: INSERTED_TEXTS[i % 4],
    }]);
  }
  return { before, after: await collectResults(client, fileName, version) };
}

const clients = ['go', 'go-json', 'ts-1', 'ts-2'].map((name) => clientFactories[name](FIXTURES_FOLDER));
await Promise.all(clients.map((client) => client.ready));
for (const fileName of fileNames) {
  // VS Code removes the byte order mark before extensions see the text.
  const text = readFileSync(join(FIXTURES_FOLDER, fileName), 'utf8').replace(/^\uFEFF/, '');
  const expected = await exerciseClient(clients[0], fileName, text);
  for (const client of clients.slice(1)) assert.deepEqual(await exerciseClient(client, fileName, text), expected);
  const { searches, ...summary } = expected.before;
  console.log('same', fileName, JSON.stringify(summary), searches.map((search) => search.total).join(' '));
}
await Promise.all(clients.map((client) => client.close()));
