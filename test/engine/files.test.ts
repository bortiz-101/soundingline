/**
 * Tests for reading workspace files.
 *
 * @module
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, toNamespacedPath } from 'node:path';
import { after, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { MAX_FILE_SIZE, readWorkspaceFile } from '../../src/engine/files.ts';

const isWindows = process.platform === 'win32';
const temporaryFolder = mkdtempSync(join(tmpdir(), 'soundingline-files-'));
after(() => rmSync(temporaryFolder, { recursive: true, force: true }));

const workspaceFolder = join(temporaryFolder, 'workspace'), outsideFolder = join(temporaryFolder, 'workspace-2');
mkdirSync(join(workspaceFolder, 'nested'), { recursive: true });
mkdirSync(outsideFolder);
writeFileSync(join(workspaceFolder, 'a.yaml'), 'inside: 1\n');
writeFileSync(join(workspaceFolder, '..b.yaml'), 'dots: 1\n');
writeFileSync(join(outsideFolder, 'secret.yaml'), 'outside: 1\n');

const read = (path: string, workspaceFolders = [workspaceFolder]) => new TextDecoder().decode(readWorkspaceFile(path, workspaceFolders));

test('reads files inside a workspace folder', () => {
  symlinkSync(join(workspaceFolder, 'a.yaml'), join(workspaceFolder, 'nested/link.yaml'));
  symlinkSync(workspaceFolder, join(temporaryFolder, 'linked-workspace'), 'junction');
  assert.equal(read(join(workspaceFolder, 'a.yaml')), 'inside: 1\n');
  assert.equal(read(join(workspaceFolder, '..b.yaml')), 'dots: 1\n');
  assert.equal(read(join(workspaceFolder, 'nested/link.yaml')), 'inside: 1\n');
  assert.equal(read(join(temporaryFolder, 'linked-workspace/a.yaml'), [join(temporaryFolder, 'linked-workspace')]), 'inside: 1\n');
  assert.equal(read(join(outsideFolder, 'secret.yaml'), [workspaceFolder, outsideFolder]), 'outside: 1\n');
});

test('rejects files outside every workspace folder', () => {
  symlinkSync(join(outsideFolder, 'secret.yaml'), join(workspaceFolder, 'link.yaml'));
  symlinkSync(outsideFolder, join(workspaceFolder, 'linked-folder'), 'junction');
  for (const path of [
    join(outsideFolder, 'secret.yaml'), // The folder name starts with the name of the workspace folder.
    `${workspaceFolder}/nested/../../workspace-2/secret.yaml`,
    join(workspaceFolder, 'link.yaml'),
    join(workspaceFolder, 'linked-folder/secret.yaml'),
  ]) assert.throws(() => read(path), /outside the workspace/, path);
});

test('rejects what is not a regular file', { timeout: 5000 }, () => {
  assert.throws(() => read(join(workspaceFolder, 'nested')), /not a regular file/);
  assert.throws(() => read(join(workspaceFolder, 'missing.yaml')), { code: 'ENOENT' });
  if (isWindows) return;
  // Opening a pipe normally waits until another program writes to it.
  execFileSync('mkfifo', [join(workspaceFolder, 'pipe.yaml')]);
  assert.throws(() => read(join(workspaceFolder, 'pipe.yaml')), /not a regular file/);
});

test('reads Windows paths in every form', { skip: !isWindows }, () => {
  const file = join(workspaceFolder, 'a.yaml'), drive = parse(file).root;
  for (const path of [file.toUpperCase(), file.replaceAll('\\', '/'), toNamespacedPath(file)]) assert.equal(read(path), 'inside: 1\n', path);
  // The second path is a device that Windows offers in every folder.
  for (const path of [toNamespacedPath(join(outsideFolder, 'secret.yaml')), join(workspaceFolder, 'NUL'), `${drive}Windows\\win.ini`]) {
    assert.throws(() => read(path), path);
  }
});

test('rejects files over the size limit', () => {
  const file = join(workspaceFolder, 'large.yaml');
  writeFileSync(file, '');
  truncateSync(file, MAX_FILE_SIZE);
  assert.equal(readWorkspaceFile(file, [workspaceFolder]).length, MAX_FILE_SIZE);
  truncateSync(file, MAX_FILE_SIZE + 1);
  assert.throws(() => read(file), /over 50 MB/);
});

test('never follows a link that replaces the file while it is read', async () => {
  const target = join(workspaceFolder, 'swapped.yaml');
  writeFileSync(target, 'inside: 1\n');
  linkSync(target, join(workspaceFolder, 'original.yaml'));
  // This thread replaces the file with a link to the outside and back again, as fast as it can.
  const swapper = new Worker(`
    const { linkSync, renameSync, symlinkSync } = require('node:fs');
    const { workerData: { target, original, secret } } = require('node:worker_threads');
    for (;;) {
      for (const create of [() => symlinkSync(secret, target + '.new'), () => linkSync(original, target + '.new')]) {
        try { create(); } catch {}
        try { renameSync(target + '.new', target); } catch {}
      }
    }
  `, { eval: true, workerData: { target, original: join(workspaceFolder, 'original.yaml'), secret: join(outsideFolder, 'secret.yaml') } });
  let readCount = 0, rejectCount = 0;
  const endTime = Date.now() + 1500;
  while (Date.now() < endTime) {
    try {
      assert.equal(read(target), 'inside: 1\n');
      readCount++;
    } catch (error) {
      if ((error as Error).name === 'AssertionError') throw error;
      rejectCount++;
    }
  }
  await swapper.terminate();
  assert.ok(readCount > 0 && rejectCount > 0, `${readCount} reads, ${rejectCount} rejections`);
});
