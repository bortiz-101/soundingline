/**
 * Runs the integration tests in VS Code.
 *
 * Usage: `npm run test:integration -- [package]`
 *
 * - Without an argument, the script tests the code in this repository.
 * - With the path of a `.vsix` file, it installs that package and tests it.
 *
 * The first run downloads the newest version of VS Code. To test another version, set the
 * environment variable `VSCODE_VERSION`, for example to `1.100.0`.
 *
 * The tests use a temporary profile, so your own settings do not change.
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
// VS Code creates a socket in its profile, and macOS limits the length of its path. The default
// temporary folder on macOS is too long for that.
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
const vscodeExecutable = await downloadAndUnzipVSCode(process.env.VSCODE_VERSION);

/**
 * Installs a package in the temporary profile.
 *
 * @param file - Path of the `.vsix` file.
 * @returns The folder that VS Code created for the extension.
 */
function installPackage(file: string): string {
  const [cliPath] = resolveCliArgsFromVSCodeExecutablePath(vscodeExecutable);
  // On Windows, the command line tool is a `.cmd` file. It needs a shell, and the shell needs quotes
  // around paths that contain spaces.
  const quoteForShell = (text: string) => (isWindows ? `"${text}"` : text);
  const cliArguments = [...profileArguments, '--install-extension', resolve(file)].map(quoteForShell);
  spawnSync(quoteForShell(cliPath), cliArguments, { env, stdio: 'inherit', shell: isWindows });
  const [folder] = globSync(join(temporaryFolder, 'extensions/brianortiz.soundingline-*'));
  // One test replaces a function of the VS Code API. VS Code gives each extension its own copy of
  // the API, so the tests must be in the folder of the extension.
  cpSync(join(repositoryFolder, 'out'), join(folder, 'out'), { recursive: true });
  return folder;
}

const extensionFolder = process.argv[2] ? installPackage(process.argv[2]) : repositoryFolder;
const { status, stdout, stderr } = spawnSync(vscodeExecutable, [
  workspaceFolder,
  // On Linux, the tests need no screen. The sandbox of VS Code only works in an installed copy.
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
console.log('exit', status);
rmSync(temporaryFolder, { recursive: true, force: true });
process.exit(status ?? 1);
