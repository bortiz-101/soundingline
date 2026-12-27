/**
 * Measures the search engine on a 10 MB manifest.
 *
 * Usage: `npm run bench`. To measure the version of Node.js that extensions run on, start the
 * script with VS Code instead: `ELECTRON_RUN_AS_NODE=1 /usr/share/code/code benchmarks/engine.ts`.
 *
 * @module
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Query } from '../src/engine/query.ts';
import { scan } from '../src/engine/scan.ts';

const queries = ['e', 'spec.replicas', 'spec.**.image', 'image: argo', 'labels.app', '@Deployment spec.replicas'];

/** Runs an action and returns its duration in milliseconds. */
function measure(action: () => unknown): number {
  const startTime = performance.now();
  action();
  return performance.now() - startTime;
}

function report(name: string, times: number[]): void {
  times.sort((a, b) => a - b);
  const percentile = (fraction: number) => times[Math.ceil(times.length * fraction) - 1].toFixed(1);
  console.log(`${name}: median ${percentile(0.5)} ms, P95 ${percentile(0.95)} ms (n=${times.length})`);
}

const source = new Uint8Array(readFileSync(join(import.meta.dirname, '../test/fixtures/generated/multi-10m.yaml')));
console.log(`Node.js ${process.versions.node}, multi-10m.yaml`);
// The first scan is slower, because the code has not been optimized yet.
console.log(`first index: ${measure(() => scan(source, false)).toFixed(1)} ms`);
report('later index', Array.from({ length: 30 }, () => measure(() => scan(source, false))));
const index = scan(source, false);
report('query', Array.from({ length: 300 }, (_, i) => measure(() => new Query(queries[i % queries.length]).run(index, 200))));
