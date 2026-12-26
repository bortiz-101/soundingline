// Runs the tests in the installed VS Code, headless, with a throwaway profile.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const here = import.meta.dirname, tmp = mkdtempSync(join(tmpdir(), 'soundingline-'));
const ws = join(tmp, 'workspace'), log = join(tmp, 'result.txt');
mkdirSync(ws);
const block = Array.from({ length: 1000 }, (_, i) => `  key-${i}: some ordinary value\n`).join('');
const big = (mb) => { let s = 'kind: Big\n'; for (let i = 0; s.length < mb * 1024 * 1024 - 100_000; i++) s += `group-${i}:\n${block}`; return s + '#'.repeat(mb * 1024 * 1024 - s.length - 20) + '\nlastKey: found\n'; };
writeFileSync(join(ws, 'big-49.yaml'), big(49));
writeFileSync(join(ws, 'big-51.yaml'), big(51));
writeFileSync(join(ws, 'multi-10m.yaml'), readFileSync(join(here, '../../../testdata/generated/multi-10m.yaml')));
const env = { ...process.env, SOUNDINGLINE_LOG: log };
delete env.ELECTRON_RUN_AS_NODE;
const r = spawnSync(process.env.VSCODE ?? '/usr/share/code/code', [ws, '--ozone-platform=headless', '--disable-gpu', '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-telemetry', '--disable-updates',
  `--user-data-dir=${join(tmp, 'user')}`, `--extensions-dir=${join(tmp, 'extensions')}`, `--extensionDevelopmentPath=${join(here, '..')}`, `--extensionTestsPath=${join(here, '../dist/index.js')}`],
{ env, encoding: 'utf8', timeout: 90_000 });
try { process.stdout.write(readFileSync(log, 'utf8')); } catch { console.log(r.stdout, r.stderr); }
console.log('exit', r.status);
rmSync(tmp, { recursive: true, force: true });
process.exit(r.status ?? 1);
