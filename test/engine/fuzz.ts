/**
 * Feeds damaged files to the scanner and the query engine.
 *
 * Usage: `npm run fuzz -- [seconds] [seed]`. The defaults are 30 seconds and a random seed.
 *
 * An input fails if it causes an error, takes too long or creates records that are not valid.
 * The script then saves the input in the current folder and stops.
 *
 * @module
 */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { findPathAt, Query } from '../../src/engine/query.ts';
import {
  OFFSET_KEY_END, OFFSET_KEY_START, OFFSET_LINE, OFFSET_PARENT, OFFSET_VALUE_END, OFFSET_VALUE_START, RECORD_SIZE, scan,
} from '../../src/engine/scan.ts';

const MAX_MS = 1000;
const REPORT_INTERVAL_MS = 10 * 60 * 1000;
const seconds = Number(process.argv[2] ?? 30);
const seed = Number(process.argv[3] ?? Date.now() % 1_000_000);

const fixturesFolder = join(import.meta.dirname, '../fixtures');
const suiteFolder = join(fixturesFolder, 'generated/yaml-test-suite');
const samples = [
  readFileSync(join(fixturesFolder, 'torture.yaml')),
  readFileSync(join(fixturesFolder, 'generated/helm-templates.yaml')).subarray(0, 8000),
  Buffer.from('{\n  // comment\n  "a": [1, {"b": null}], /* comment */\n  "c": {"d": "e\\"f"}\n}\n'),
  ...readdirSync(suiteFolder, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('in.yaml') && !/^(name|tags)\b/.test(file))
    .map((file) => readFileSync(join(suiteFolder, file))),
];
const fragments = [
  '"', "'", '{', '}', '[', ']', ',', ': ', ':', '- ', '? ', '\n', '\r\n', '  ', '\t', '#', ' #', '|\n', '>-\n', '---\n', '...\n',
  '%YAML 1.2\n', '{{', '}}', '&a ', '*a', '!!str ', '\\', '<<: ', '//', '/*', '\uFEFF', '🚀', '\xff', '\0', '[ '.repeat(300), '- '.repeat(300),
].map((text) => Buffer.from(text));
const queries = ['*', '**.a', '.a[0].b', '@Deployment/web a', 'a: b', '"'].map((text) => new Query(text));

// State of the sfc32 generator. Its 128 bits keep a run of many hours from repeating itself.
let a = seed, b = 0, c = 0, counter = 1;
/** Returns a number from 0 up to, but not including, `limit`. The same seed gives the same numbers. */
function random(limit: number): number {
  const result = (a + b + counter) | 0;
  counter = (counter + 1) | 0;
  a = b ^ (b >>> 9);
  b = (c + (c << 3)) | 0;
  c = (((c << 21) | (c >>> 11)) + result) | 0;
  return (result >>> 0) % limit;
}
for (let i = 0; i < 20; i++) random(1); // Mixes the seed into the whole state.

/** Damages a sample by inserting fragments and removing or copying parts of it. */
function createInput(): Uint8Array<ArrayBuffer> {
  let input: Uint8Array = samples[random(samples.length)];
  for (let i = random(8); i >= 0; i--) {
    const position = random(input.length + 1), length = random(40);
    const inserted = random(4) === 0 ? input.subarray(position, position + length) : fragments[random(fragments.length)];
    input = Buffer.concat([input.subarray(0, position), inserted, input.subarray(position + (random(2) === 0 ? length : 0))]);
  }
  return new Uint8Array(input);
}

function checkInput(source: Uint8Array<ArrayBuffer>, isJson: boolean): void {
  // Time on the processor, so that other programs do not matter.
  const start = process.cpuUsage();
  const index = scan(source, isJson);
  for (let record = 0; record < index.recordCount; record++) {
    const read = (offset: number) => index.records[record * RECORD_SIZE + offset];
    assert.ok(read(OFFSET_PARENT) >= -1 && read(OFFSET_PARENT) < record, 'a parent comes before its children');
    assert.ok(read(OFFSET_LINE) >= 0 && read(OFFSET_LINE) < index.lineStarts.length, 'the line exists');
    assert.ok(read(OFFSET_KEY_START) >= 0 && read(OFFSET_KEY_START) <= read(OFFSET_KEY_END), 'the key has a valid range');
    assert.ok(read(OFFSET_VALUE_START) >= 0 && read(OFFSET_VALUE_START) <= read(OFFSET_VALUE_END), 'the value has a valid range');
    assert.ok(read(OFFSET_KEY_END) <= source.length && read(OFFSET_VALUE_END) <= source.length, 'the record is inside the text');
  }
  for (const query of queries) query.run(index, 200);
  findPathAt(index, random(index.lineStarts.length), random(20));
  assert.ok(process.cpuUsage(start).user / 1000 < MAX_MS, 'the input takes too long');
}

console.log(`seed ${seed}, ${seconds} seconds`);
const endTime = Date.now() + seconds * 1000;
let inputCount = 0, nextReport = Date.now() + REPORT_INTERVAL_MS;
while (Date.now() < endTime) {
  const input = createInput(), isJson = random(4) === 0;
  try {
    checkInput(input, isJson);
  } catch (error) {
    const file = `fuzz-failure.${isJson ? 'json' : 'yaml'}`;
    writeFileSync(file, input);
    console.error(`input ${inputCount} failed and was saved as ${file}`);
    throw error;
  }
  inputCount++;
  if (Date.now() >= nextReport) {
    console.log(`${new Date().toISOString()} ${inputCount} inputs passed so far`);
    nextReport += REPORT_INTERVAL_MS;
  }
}
console.log(`${inputCount} inputs passed`);
