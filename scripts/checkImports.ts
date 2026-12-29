/**
 * Checks that the published code only uses the modules listed here.
 *
 * Usage: `npm run check-imports`
 *
 * The check covers every source file that ends up in the bundles. It is evidence and not proof:
 * it cannot show that code is unable to use the network.
 *
 * @module
 */
import { build } from 'esbuild';
import packageJson from '../package.json' with { type: 'json' };

/** Modules that each file can import, next to other files in `src`. */
const allowedModules: Record<string, string[]> = {
  'src/extension.ts': ['vscode'],
  'src/activeFile.ts': ['vscode'],
  'src/keyFinder.ts': ['vscode'],
  'src/resultHighlight.ts': ['vscode'],
  'src/results.ts': ['vscode'],
  'src/sidebar.ts': ['node:crypto', 'vscode'],
  'src/searchClient.ts': ['node:path', 'node:worker_threads'],
  'src/engine/indexWorker.ts': ['node:worker_threads'],
  'src/engine/queryWorker.ts': ['node:worker_threads'],
};
/** Global functions that load code or use the network. */
const forbiddenCode = /\b(eval|Function|fetch|WebSocket|EventSource|XMLHttpRequest|require|getBuiltinModule)\s*\(/;

const entryPoints = packageJson.scripts.build.split(' ').filter((argument) => argument.startsWith('src/'));
const { metafile, outputFiles } = await build({
  entryPoints, bundle: true, platform: 'node', format: 'esm', external: ['vscode'], outdir: 'dist', write: false, metafile: true,
});

const problems: string[] = [];
for (const [file, { imports }] of Object.entries(metafile.inputs)) {
  if (!file.startsWith('src/')) problems.push(`${file} is not part of this project`);
  for (const { path, external } of imports) {
    if (external && !allowedModules[file]?.includes(path)) problems.push(`${file} imports ${path}`);
  }
}
for (const { path, text } of outputFiles) {
  const match = forbiddenCode.exec(text);
  if (match) problems.push(`${path} calls ${match[1]}`);
}
if (Object.keys(packageJson).includes('dependencies')) problems.push('package.json has runtime dependencies');

for (const problem of problems) console.error(problem);
if (problems.length > 0) process.exit(1);
console.log(`${Object.keys(metafile.inputs).length} files only import allowed modules`);
