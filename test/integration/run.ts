/**
 * Runs the integration tests in VS Code.
 *
 * Usage: `npm run test:integration -- [package]`. With the path of a `.vsix` file, the script
 * installs that package and tests it. Otherwise it tests the code in this repository.
 *
 * The first run downloads VS Code. Two environment variables change which copy is used:
 *
 * - `VSCODE_VERSION` is the version to download, such as `1.100.0`. The default is the newest one.
 * - `VSCODE` is the program file of an installed copy, such as `/usr/share/code/code`.
 *
 * The tests use a temporary profile, so your own settings are not affected.
 *
 * @module
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath } from '@vscode/test-electron';

const isWindows = process.platform === 'win32';
const repositoryFolder = join(import.meta.dirname, '../..');
// VS Code creates a socket in its profile. On macOS, the usual temporary folder makes its path too long.
const temporaryFolder = mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'soundingline-'));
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
copyFileSync(join(repositoryFolder, 'test/fixtures/generated/multi-10m.yaml'), join(workspaceFolder, 'multi-10m.yaml'));

const env: NodeJS.ProcessEnv = { ...process.env, SOUNDINGLINE_LOG: logFile };
delete env.ELECTRON_RUN_AS_NODE;
const profileArguments = [`--user-data-dir=${join(temporaryFolder, 'user')}`, `--extensions-dir=${join(temporaryFolder, 'extensions')}`];
const vscode = process.env.VSCODE ?? await downloadAndUnzipVSCode(process.env.VSCODE_VERSION);

/** Installs a package in the temporary profile and returns the folder that VS Code creates for it. */
function installPackage(file: string): string {
  const [command] = resolveCliArgsFromVSCodeExecutablePath(vscode);
  // Windows can only start the `.cmd` file of VS Code through a shell, which needs quotes around paths.
  const quote = (text: string) => (isWindows ? `"${text}"` : text);
  const commandArguments = [...profileArguments, '--install-extension', resolve(file)].map(quote);
  const { status } = spawnSync(quote(command), commandArguments, { env, stdio: 'inherit', shell: isWindows });
  if (status !== 0) throw new Error(`the package was not installed (exit ${status})`);
  const [folder] = globSync(join(temporaryFolder, 'extensions/brianortiz.soundingline-*'));
  // The tests replace a function of VS Code. The extension only sees this if both are in the same folder.
  cpSync(join(repositoryFolder, 'out'), join(folder, 'out'), { recursive: true });
  return folder;
}

const extensionFolder = process.argv[2] ? installPackage(process.argv[2]) : repositoryFolder;
const { status, stdout, stderr } = spawnSync(vscode, [
  workspaceFolder,
  // Linux runs without a window. The sandbox of VS Code needs permissions that a download does not have.
  ...(process.platform === 'linux' ? ['--ozone-platform=headless', '--no-sandbox'] : []),
  '--disable-gpu',
  '--disable-extensions',
  '--disable-workspace-trust',
  '--disable-telemetry',
  '--disable-updates',
  '--skip-welcome',
  '--skip-release-notes',
  ...profileArguments,
  `--extensionDevelopmentPath=${extensionFolder}`,
  `--extensionTestsPath=${join(extensionFolder, 'out/integration.cjs')}`,
], { env, encoding: 'utf8', timeout: 180_000 });

try {
  process.stdout.write(readFileSync(logFile, 'utf8'));
} catch {
  // The tests did not start, so show why.
  console.log(stdout, stderr);
}
console.log('tested', extensionFolder);
console.log('exit', status);
rmSync(temporaryFolder, { recursive: true, force: true });
process.exit(status ?? 1);
