/**
 * Measures the search engine on a 10 MB manifest, and how fast cancelled work stops.
 *
 * Usage: `npm run build`, then `npm run bench`. To measure the version of Node.js that extensions
 * run on, start the script with VS Code instead:
 * `ELECTRON_RUN_AS_NODE=1 /usr/share/code/code benchmarks/engine.ts`.
 *
 * @module
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CancellationFlag } from '../src/engine/cancellation.ts';
import { Query } from '../src/engine/query.ts';
import { scan } from '../src/engine/scan.ts';
import { SearchClient } from '../src/searchClient.ts';
import { FakeDocument } from '../test/engine/fakeDocument.ts';

/** Runs an action and returns its duration in milliseconds. */
async function measure(action: () => unknown): Promise<number> {
  const startTime = performance.now();
  await action();
  return performance.now() - startTime;
}

/**
 * Repeats a measurement and prints the results.
 *
 * @param count - How often to repeat it.
 * @param run - Returns the measured time in milliseconds. Receives the number of the repetition.
 */
async function report(name: string, count: number, run: (repetition: number) => Promise<number>): Promise<void> {
  const times: number[] = [];
  for (let i = 0; i < count; i++) times.push(await run(i));
  times.sort((a, b) => a - b);
  const percentile = (fraction: number) => times[Math.ceil(count * fraction) - 1].toFixed(1);
  console.log(`${name}: median ${percentile(0.5)} ms, P95 ${percentile(0.95)} ms (n=${count})`);
}

const source = new Uint8Array(readFileSync(join(import.meta.dirname, '../test/fixtures/generated/multi-10m.yaml')));
console.log(`Node.js ${process.versions.node}, multi-10m.yaml`);
// The first scan is slower, because the code has not been optimized yet.
console.log(`first index: ${(await measure(() => scan(source, false))).toFixed(1)} ms`);
await report('later index', 30, () => measure(() => scan(source, false)));
const index = scan(source, false);
const queries = ['e', 'spec.replicas', 'spec.**.image', 'image: argo', 'labels.app', '@Deployment spec.replicas'];
await report('query', 300, (repetition) => measure(() => new Query(queries[repetition % queries.length]).run(index, 200)));

// The rest uses the worker threads.
const client = new SearchClient(join(import.meta.dirname, '../dist'));
const search = (document: FakeDocument, query = 'spec.replicas', flag = new CancellationFlag()) => client.search(document.asTextDocument, query, flag);
const text = new TextDecoder().decode(source);
const document = new FakeDocument('10 MB', text);
console.log(`first result, including worker start: ${(await measure(() => search(document))).toFixed(1)} ms`);
await report('edit to result', 40, async () => {
  await sleep(20);
  const event = document.replace(0, 0, '# edit\n');
  return measure(() => {
    client.changeDocument(event);
    return search(document);
  });
});

const large = new FakeDocument('50 MB', text.repeat(5).slice(0, 49 * 1024 * 1024)), small = new FakeDocument('small', 'a: 1\n');
await search(large);
await report('cancelled search in 50 MB ends', 40, async () => {
  const flag = new CancellationFlag(), result = search(large, 'a.**.b.**.c.**.d.**.e', flag);
  await sleep(5);
  return measure(async () => {
    flag.cancel();
    if (await result) throw new Error('the search finished before it was cancelled');
  });
});
await report('cancelled indexing of 50 MB makes room for another file', 40, async () => {
  client.changeDocument(large.replace(0, 0, '# edit\n'));
  await sleep(60); // The text is updated by now, and the scan is running.
  client.closeDocument(small.asTextDocument);
  return measure(() => {
    Reflect.get(client, 'sentDocuments').get(large.uri).indexingFlag.cancel();
    return search(small, 'a');
  });
});
client.dispose();
