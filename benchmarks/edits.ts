/**
 * Measures how soon results follow an edit or a cancellation, including the worker threads.
 *
 * Usage: `npm run build`, then `npm run bench:edits`. See `engine.ts` for the version of Node.js.
 *
 * @module
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CancellationFlag } from '../src/engine/cancellation.ts';
import { SearchClient } from '../src/searchClient.ts';
import { FakeDocument } from '../test/engine/fakeDocument.ts';

const RUN_COUNT = 40;
const text = readFileSync(join(import.meta.dirname, '../test/fixtures/generated/multi-10m.yaml'), 'utf8');
const client = new SearchClient(join(import.meta.dirname, '../dist'));

/** Measures an action several times, with a pause in between. */
async function report(name: string, measure: () => Promise<number>): Promise<void> {
  const times: number[] = [];
  for (let i = 0; i < RUN_COUNT; i++) {
    times.push(await measure());
    await sleep(20);
  }
  times.sort((a, b) => a - b);
  const percentile = (fraction: number) => times[Math.ceil(times.length * fraction) - 1].toFixed(1);
  console.log(`${name}: median ${percentile(0.5)} ms, P95 ${percentile(0.95)} ms (n=${times.length})`);
}

const search = (document: FakeDocument, query = 'spec.replicas', flag = new CancellationFlag()) => client.search(document.asDocument, query, flag);
const insertLine = (document: FakeDocument) => client.changeDocument(document.replace(0, 0, '# edit\n'));

const document = new FakeDocument('10 MB', text);
const startTime = performance.now();
await search(document);
console.log(`Node.js ${process.versions.node}, multi-10m.yaml\nfirst result, including worker start: ${(performance.now() - startTime).toFixed(1)} ms`);

await report('edit to result', async () => {
  const event = document.replace(0, 0, '# edit\n'), start = performance.now();
  client.changeDocument(event);
  await search(document);
  return performance.now() - start;
});
await report('last of 5 edits, 10 ms apart, to result', async () => {
  for (let i = 0; i < 4; i++) {
    insertLine(document);
    await sleep(10);
  }
  const event = document.replace(0, 0, '# edit\n'), start = performance.now();
  client.changeDocument(event);
  await search(document);
  return performance.now() - start;
});

const large = new FakeDocument('50 MB', text.repeat(5).slice(0, 49 * 1024 * 1024)), small = new FakeDocument('small', 'a: 1\n');
await search(large);
await report('cancelled search in 50 MB ends', async () => {
  const flag = new CancellationFlag(), result = search(large, 'a.**.b.**.c.**.d.**.e', flag);
  await sleep(5);
  const start = performance.now();
  flag.cancel();
  if (await result) throw new Error('the search finished before it was cancelled');
  return performance.now() - start;
});
await report('cancelled indexing of 50 MB makes room for another file', async () => {
  insertLine(large);
  await sleep(60); // The text is updated by now, and the scan is running.
  client.closeDocument(small.asDocument);
  const cancelled = Reflect.get(client, 'sentDocuments').get(large.uri).indexing as CancellationFlag, start = performance.now();
  cancelled.cancel();
  await search(small, 'a');
  return performance.now() - start;
});
client.dispose();
