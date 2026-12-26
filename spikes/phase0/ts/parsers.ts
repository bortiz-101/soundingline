// General-purpose JavaScript parsers on the same files, as a yardstick for the spike scanner.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { visit } from 'jsonc-parser';
import { LineCounter, parseAllDocuments } from 'yaml';
import { hwm } from './client.ts';
import { scan } from './scan.ts';

const [file, runs] = [process.argv[2], Number(process.argv[3])];
const text = readFileSync(join(import.meta.dirname, '../../../testdata/generated', file), 'utf8');
const src = new TextEncoder().encode(text), json = file.endsWith('.json');
const time = (f: () => unknown) => Array.from({ length: runs }, () => { const t = performance.now(); f(); return Math.round((performance.now() - t) * 10) / 10; });
const ours = time(() => scan(src, json, undefined, (n) => new ArrayBuffer(n)));
const before = hwm('self');
let keys = 0;
const theirs = json
  ? time(() => { keys = 0; visit(text, { onObjectProperty: () => { keys++; } }); })
  : time(() => parseAllDocuments(text, { lineCounter: new LineCounter() }));
console.log(`${file}: spike scanner ${ours.join(' ')} ms; ${json ? `jsonc-parser visit (${keys} keys)` : 'yaml parseAllDocuments'} ${theirs.join(' ')} ms, peak memory +${Math.round((hwm('self') - before) / 1e6)} MB`);
