/**
 * Compares the scanner with general-purpose JavaScript parsers on one file.
 *
 * Usage: `parsers.ts <file> <runs>`, where `file` is a name in `testdata/generated`. JSON files
 * are parsed with `jsonc-parser` and YAML files with `yaml`.
 *
 * @module
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { visit } from 'jsonc-parser';
import { LineCounter, parseAllDocuments } from 'yaml';
import { readPeakMemory } from './client.ts';
import { scan } from './scan.ts';

const fileName = process.argv[2], runCount = Number(process.argv[3]);
const isJson = fileName.endsWith('.json');
const text = readFileSync(join(import.meta.dirname, '../../../testdata/generated', fileName), 'utf8');
const source = new TextEncoder().encode(text);

/** Runs an action several times and returns the time of each run in milliseconds. */
function measureRuns(action: () => unknown): string {
  return Array.from({ length: runCount }, () => {
    const startTime = performance.now();
    action();
    return (performance.now() - startTime).toFixed(1);
  }).join(' ');
}

const scannerTimes = measureRuns(() => scan(source, isJson, undefined, (byteLength) => new ArrayBuffer(byteLength)));
const memoryBefore = readPeakMemory('self');
const parserTimes = measureRuns(isJson
  ? () => visit(text, { onObjectProperty: () => {} })
  : () => parseAllDocuments(text, { lineCounter: new LineCounter() }));
const addedMemory = Math.round((readPeakMemory('self') - memoryBefore) / 1e6);
const parserName = isJson ? 'jsonc-parser visit' : 'yaml parseAllDocuments';
console.log(`${fileName}: spike scanner ${scannerTimes} ms; ${parserName} ${parserTimes} ms, peak memory +${addedMemory} MB`);
