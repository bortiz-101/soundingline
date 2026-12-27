/**
 * Runs the integration tests in the installed copy of VS Code.
 *
 * VS Code runs without a window and with a temporary profile, so your own windows and settings
 * are not affected. Set the `VSCODE` environment variable to use a different copy.
 *
 * @module
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const extensionFolder = join(import.meta.dirname, '../..');
const temporaryFolder = mkdtempSync(join(tmpdir(), 'soundingline-'));
const workspaceFolder = join(temporaryFolder, 'workspace');
const logFile = join(temporaryFolder, 'result.txt');

/** Creates YAML text of an exact size in MB. Its last key is `lastKey`. */
function createLargeYaml(megabytes: number): string {
  const size = megabytes * 1024 * 1024;
  const group = Array.from({ length: 1000 }, (_, i) => `  key-${i}: some ordinary value\n`).join('');
  const ending = '\nlastKey: found\n';
  let text = 'kind: Big\n';
  for (let i = 0; text.length < size - 100_000; i++) text += `group-${i}:\n${group}`;
  return text + '#'.repeat(size - text.length - ending.length) + ending;
}

mkdirSync(workspaceFolder);
writeFileSync(join(workspaceFolder, 'big-49.yaml'), createLargeYaml(49));
writeFileSync(join(workspaceFolder, 'big-51.yaml'), createLargeYaml(51));
copyFileSync(join(extensionFolder, 'test/fixtures/generated/multi-10m.yaml'), join(workspaceFolder, 'multi-10m.yaml'));

const env: NodeJS.ProcessEnv = { ...process.env, SOUNDINGLINE_LOG: logFile };
delete env.ELECTRON_RUN_AS_NODE;
const { status, stdout, stderr } = spawnSync(process.env.VSCODE ?? '/usr/share/code/code', [
  workspaceFolder,
  '--ozone-platform=headless',
  '--disable-gpu',
  '--disable-extensions',
  '--disable-workspace-trust',
  '--disable-telemetry',
  '--disable-updates',
  '--skip-welcome',
  '--skip-release-notes',
  `--user-data-dir=${join(temporaryFolder, 'user')}`,
  `--extensions-dir=${join(temporaryFolder, 'extensions')}`,
  `--extensionDevelopmentPath=${extensionFolder}`,
  `--extensionTestsPath=${join(extensionFolder, 'out/integration.cjs')}`,
], { env, encoding: 'utf8', timeout: 90_000 });

try {
  process.stdout.write(readFileSync(logFile, 'utf8'));
} catch {
  // The tests did not start, so show why.
  console.log(stdout, stderr);
}
console.log('exit', status);
rmSync(temporaryFolder, { recursive: true, force: true });
process.exit(status ?? 1);
