/**
 * Measures the speed and memory use of both engines.
 *
 * Usage: `bench.ts [repeats] [filter] [output name]`
 *
 * - `repeats` is the number of times to run each case. The default is 5.
 * - `filter` is a regular expression that selects cases, such as `'^file multi'`.
 * - `output name` names the file with all measurements in `results/raw`. The default is `bench`.
 *
 * Run this with the Node.js runtime inside VS Code, because that is where an extension runs.
 * Each case runs in a new process, so its first measurement includes the cost of a cold start.
 *
 * @module
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, release } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { clientFactories, readPeakMemory, type EngineClient } from './client.ts';

const FIXTURES_FOLDER = join(import.meta.dirname, '../../../testdata/generated');
const WORKSPACE_FOLDER = join(FIXTURES_FOLDER, 'workspace');
const RESULTS_FOLDER = join(import.meta.dirname, '../results/raw');
const DOCUMENT_ID = 'document';

/** Engine name for a run without an engine. Its memory use is subtracted from the other results. */
const BASELINE = 'none';

const queries = [
  'replicas', 'spec.template.spec.containers.image', 'spec.template.**.image', 'labels."app.kubernetes.io/name"',
  'image: nginx', '@Deployment spec.**.image', 'e', 'description: the',
];

/** Measured values for each metric. Times are in milliseconds and memory is in bytes. */
type Measurements = Record<string, number[]>;

/**
 * Runs one benchmark case.
 *
 * @param startEngine - Starts the engine, or is `undefined` for the baseline.
 * @param fileName - Name of the fixture.
 */
type Scenario = (startEngine: (() => EngineClient) | undefined, fileName: string) => Promise<Measurements>;

function readFixture(fileName: string): string {
  return readFileSync(join(FIXTURES_FOLDER, fileName), 'utf8').replace(/^\uFEFF/, '');
}

const isJsonFile = (fileName: string): boolean => fileName.endsWith('.json');

/** Returns how long an action takes, in milliseconds. */
async function measureTime(action: () => Promise<unknown>): Promise<number> {
  const startTime = performance.now();
  await action();
  return performance.now() - startTime;
}

/**
 * Returns the longest time that an action blocks the main thread, in milliseconds.
 *
 * This uses its own timer, because `monitorEventLoopDelay` missed long pauses in VS Code's runtime.
 */
async function measureLongestBlock(action: () => Promise<unknown>): Promise<number> {
  let longest = 0, lastTick = performance.now(), isRunning = true;
  const tick = () => {
    const now = performance.now();
    longest = Math.max(longest, now - lastTick);
    lastTick = now;
    if (isRunning) setImmediate(tick);
  };
  tick();
  await sleep(5);
  longest = 0;
  await action();
  await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  isRunning = false;
  return longest;
}

function insertHash(client: EngineClient, version: number, line: number): void {
  client.changeDocument(DOCUMENT_ID, version, [{ startLine: line, startCharacter: 0, endLine: line, endCharacter: 0, text: '#' }]);
}

/** Cancels a request after a delay and returns the time until the engine confirms it. */
async function measureCancel(client: EngineClient, startRequest: () => { id: number; response: Promise<{ cancelled?: boolean }> }, delay: number): Promise<number> {
  const { id, response } = startRequest();
  await sleep(delay);
  return measureTime(async () => {
    client.cancel(id);
    assert((await response).cancelled, 'The request finished before it was cancelled.');
  });
}

const scenarios: Record<string, Scenario> = {
  /** Starts the engine, opens a file and waits for the first result. */
  async start(startEngine, fileName) {
    const text = readFixture(fileName);
    const startTime = performance.now();
    const client = startEngine!();
    await client.ready;
    const ready = performance.now() - startTime;
    const opened = client.openDocument(DOCUMENT_ID, 1, text, isJsonFile(fileName));
    await client.searchDocument(DOCUMENT_ID, 1, 'replicas', true).response;
    const first = performance.now() - startTime;
    await opened.response;
    await client.close();
    return { ready: [ready], first: [first] };
  },

  /** Opens, searches and edits one file. */
  async file(startEngine, fileName) {
    const text = readFixture(fileName);
    const middleLine = Math.floor(text.split('\n').length / 2);
    const client = startEngine!();
    await client.ready;
    const openDocument = () => client.openDocument(DOCUMENT_ID, 1, text, isJsonFile(fileName)).response;
    const measurements: Measurements = { open: [], openWarm: [], scanWarm: [], block: [], query: [], edit: [], typing: [] };

    measurements.block.push(await measureLongestBlock(async () => {
      measurements.open.push(await measureTime(openDocument));
    }));
    for (let i = 0; i < 5; i++) {
      measurements.openWarm.push(await measureTime(async () => {
        measurements.scanWarm.push((await openDocument()).scanMs!);
      }));
    }
    for (let i = 0; i < 80; i++) {
      measurements.query.push(await measureTime(() => client.searchDocument(DOCUMENT_ID, 1, queries[i % queries.length], true).response));
    }
    let version = 1;
    for (let i = 0; i < 15; i++) {
      measurements.edit.push(await measureTime(() => {
        insertHash(client, ++version, middleLine + i);
        return client.searchDocument(DOCUMENT_ID, version, 'replicas', true).response;
      }));
    }

    // Small files are indexed too quickly for typing to be affected.
    if (text.length > 5e6) {
      measurements.blockTyping = [await measureLongestBlock(async () => {
        const searches: Promise<unknown>[] = [];
        for (let i = 0; i < 30; i++) {
          insertHash(client, ++version, 20);
          await sleep(5);
          searches.push(
            measureTime(() => client.searchDocument(DOCUMENT_ID, version, queries[i % 6], false).response)
              .then((time) => measurements.typing.push(time)),
          );
          await sleep(45);
        }
        await Promise.all(searches);
      })];
    }
    await client.close();
    return measurements;
  },

  /** Measures peak memory after opening, editing and searching one file. */
  async memory(startEngine, fileName) {
    const text = readFixture(fileName);
    if (!startEngine) return { peak: [readPeakMemory('self')] };
    const client = startEngine();
    await client.ready;
    await client.openDocument(DOCUMENT_ID, 1, text, isJsonFile(fileName)).response;
    for (let version = 2; version < 22; version++) {
      insertHash(client, version, 20);
      await client.searchDocument(DOCUMENT_ID, version, queries[version % queries.length], true).response;
    }
    const peak = readPeakMemory('self') + client.getPeakMemory();
    await client.close();
    return { peak: [peak] };
  },

  /** Cancels indexing while the engine is scanning. */
  async cancel(startEngine, fileName) {
    const text = readFixture(fileName);
    const client = startEngine!();
    await client.ready;
    const cancel: number[] = [];
    for (let i = 0; i < 5; i++) {
      cancel.push(await measureCancel(client, () => client.openDocument(DOCUMENT_ID, 1, text, isJsonFile(fileName)), 60));
    }
    await client.close();
    return { cancel };
  },

  /** Indexes and searches 10,000 files. */
  async workspace(startEngine) {
    const paths = readdirSync(WORKSPACE_FOLDER, { recursive: true, encoding: 'utf8' }).filter((path) => path.endsWith('.yaml')).sort();
    if (!startEngine) return { peak: [readPeakMemory('self')] };
    const client = startEngine();
    await client.ready;
    const measurements: Measurements = { index: [], indexWarm: [], query: [], block: [], cancel: [] };
    measurements.block.push(await measureLongestBlock(async () => {
      measurements.index.push(await measureTime(async () => {
        measurements.records = [(await client.indexWorkspace(paths).response).records!];
      }));
    }));
    for (let i = 0; i < 40; i++) {
      measurements.query.push(await measureTime(() => client.searchWorkspace(queries[i % queries.length]).response));
    }
    measurements.peak = [readPeakMemory('self') + client.getPeakMemory()];
    for (let i = 0; i < 3; i++) measurements.cancel.push(await measureCancel(client, () => client.indexWorkspace(paths), 20));
    measurements.indexWarm.push(await measureTime(() => client.indexWorkspace(paths).response));
    await client.close();
    return measurements;
  },
};

/** One scenario and file, with the engines to compare. */
interface BenchmarkCase {
  scenario: string;
  fileName: string;
  engines: string[];
}

const smallFiles = ['manifest-100k.yaml', 'cert-manager-1m.yaml', 'unicode-1m.yaml', 'broken-1m.yaml', 'helm-templates.yaml'];
const largeFiles = ['multi-10m.yaml', 'single-crd-10m.yaml', 'openapi-50m.json'];
const benchmarkCases: BenchmarkCase[] = [
  ...['manifest-100k.yaml', 'multi-10m.yaml'].map((fileName) => ({ scenario: 'start', fileName, engines: ['go', 'ts-1', 'ts-2'] })),
  ...smallFiles.map((fileName) => ({ scenario: 'file', fileName, engines: ['go', 'ts-1'] })),
  ...largeFiles.map((fileName) => ({ scenario: 'file', fileName, engines: ['go', 'go-json', 'ts-1', 'ts-2'] })),
  ...['multi-10m.yaml', 'openapi-50m.json'].map((fileName) => ({ scenario: 'memory', fileName, engines: [BASELINE, 'go', 'ts-1', 'ts-2'] })),
  { scenario: 'cancel', fileName: 'openapi-50m.json', engines: ['go', 'ts-1', 'ts-2'] },
  { scenario: 'workspace', fileName: 'workspace', engines: [BASELINE, 'go-1', 'go-4', 'go', 'ts-1', 'ts-4', 'ts-8'] },
];

/** Runs one scenario in this process and prints its measurements as JSON. */
async function runScenario(engine: string, scenario: string, fileName: string): Promise<void> {
  const root = scenario === 'workspace' ? WORKSPACE_FOLDER : FIXTURES_FOLDER;
  const startEngine = engine === BASELINE ? undefined : () => clientFactories[engine](root);
  process.stdout.write(JSON.stringify(await scenarios[scenario](startEngine, fileName)));
}

/** Runs the selected cases in separate processes, saves all measurements and prints a report. */
function runBenchmark(repeats: number, filter: RegExp, outputName: string): void {
  const cases = benchmarkCases.filter(({ scenario, fileName }) => filter.test(`${scenario} ${fileName}`));
  const results: Record<string, Measurements> = {};
  for (let repeat = 0; repeat < repeats; repeat++) {
    for (const { scenario, fileName, engines } of cases) {
      for (let i = 0; i < engines.length; i++) {
        // Start with a different engine each time, so that no engine always runs first.
        const engine = engines[(i + repeat) % engines.length];
        const output = execFileSync(process.execPath, [import.meta.filename, 'run', engine, scenario, fileName], { encoding: 'utf8', maxBuffer: 1 << 28 });
        const collected = (results[`${scenario} ${fileName} ${engine}`] ??= {});
        for (const [metric, values] of Object.entries(JSON.parse(output) as Measurements)) (collected[metric] ??= []).push(...values);
      }
    }
    process.stderr.write(`repeat ${repeat + 1}/${repeats}\n`);
  }
  mkdirSync(RESULTS_FOLDER, { recursive: true });
  writeFileSync(join(RESULTS_FOLDER, `${outputName}.json`), JSON.stringify(results));

  const { node, v8, electron } = process.versions;
  console.log(`${cpus()[0].model}, Linux ${release()}, Node ${node}, V8 ${v8}, Electron ${electron ?? '-'}, ${repeats} repeats, ${new Date().toISOString()}`);
  console.log('times in ms as median / P95 (count); memory in MB, median, baseline host process subtracted\n');
  for (const benchmarkCase of cases) printTable(benchmarkCase, results);
}

/** Prints the results of one case as a Markdown table. */
function printTable({ scenario, fileName, engines }: BenchmarkCase, results: Record<string, Measurements>): void {
  const columns = engines.filter((engine) => engine !== BASELINE);
  const baseline = results[`${scenario} ${fileName} ${BASELINE}`]?.peak;
  console.log(`### ${scenario}: ${fileName}\n\n| | ${columns.join(' | ')} |\n|${' --- |'.repeat(columns.length + 1)}`);
  for (const metric of Object.keys(results[`${scenario} ${fileName} ${columns[0]}`])) {
    const cells = columns.map((engine) => {
      const values = results[`${scenario} ${fileName} ${engine}`][metric];
      if (values.length === 0) return '-';
      if (metric === 'peak') return formatNumber((getPercentile(values, 0.5) - getPercentile(baseline, 0.5)) / 1e6);
      if (metric === 'records') return String(values[0]);
      return `${formatNumber(getPercentile(values, 0.5))} / ${formatNumber(getPercentile(values, 0.95))} (${values.length})`;
    });
    console.log(`| ${metric} | ${cells.join(' | ')} |`);
  }
  console.log();
}

/** Returns the smallest value that is at least as large as the given share of all values. */
function getPercentile(values: number[], share: number): number {
  return values.toSorted((a, b) => a - b)[Math.ceil(share * values.length) - 1];
}

const formatNumber = (value: number): string => value.toFixed(value >= 100 ? 0 : 1);

if (process.argv[2] === 'run') {
  const [engine, scenario, fileName] = process.argv.slice(3);
  await runScenario(engine, scenario, fileName);
} else {
  const [repeats = '5', filter = '', outputName = 'bench'] = process.argv.slice(2);
  runBenchmark(Number(repeats), new RegExp(filter), outputName);
}
