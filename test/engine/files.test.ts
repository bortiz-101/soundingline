/**
 * Tests for reading workspace files. Only files inside a root folder can be read.
 *
 * @module
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, relative, toNamespacedPath } from 'node:path';
import { after, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { MAX_FILE_SIZE, readWorkspaceFile } from '../../src/engine/files.ts';

const isWindows = process.platform === 'win32';
const folder = mkdtempSync(join(tmpdir(), 'soundingline-files-'));
after(() => rmSync(folder, { recursive: true, force: true }));

const root = join(folder, 'root'), outside = join(folder, 'root-2');
mkdirSync(join(root, 'nested'), { recursive: true });
mkdirSync(outside);
writeFileSync(join(root, 'a.yaml'), 'inside: 1\n');
writeFileSync(join(root, '..b.yaml'), 'dots: 1\n');
writeFileSync(join(outside, 'secret.yaml'), 'outside: 1\n');

const read = (path: string, roots = [root]) => new TextDecoder().decode(readWorkspaceFile(path, roots));
const OUTSIDE = /outside the workspace/;

test('reads files inside a root', () => {
  symlinkSync(join(root, 'a.yaml'), join(root, 'nested/link.yaml'));
  symlinkSync(root, join(folder, 'linked-root'), 'junction');
  assert.equal(read(join(root, 'a.yaml')), 'inside: 1\n');
  assert.equal(read(join(root, '..b.yaml')), 'dots: 1\n');
  assert.equal(read(join(root, 'nested/link.yaml')), 'inside: 1\n');
  assert.equal(read(join(folder, 'linked-root/a.yaml'), [join(folder, 'linked-root')]), 'inside: 1\n');
  assert.equal(read(join(outside, 'secret.yaml'), [root, outside]), 'outside: 1\n');
});

test('rejects files outside every root', () => {
  symlinkSync(join(outside, 'secret.yaml'), join(root, 'link.yaml'));
  symlinkSync(outside, join(root, 'linked-folder'), 'junction');
  for (const path of [
    join(outside, 'secret.yaml'), // Its folder name starts with the name of the root.
    `${root}/nested/../../root-2/secret.yaml`,
    join(root, 'link.yaml'),
    join(root, 'linked-folder/secret.yaml'),
  ]) assert.throws(() => read(path), OUTSIDE, path);
  assert.throws(() => read(join(outside, 'secret.yaml'), []), OUTSIDE);
});

test('rejects what is not a regular file', { timeout: 5000 }, () => {
  assert.throws(() => read(join(root, 'nested')), /not a regular file/);
  assert.throws(() => read(join(root, 'missing.yaml')), { code: 'ENOENT' });
  if (isWindows) return;
  execFileSync('mkfifo', [join(root, 'pipe.yaml')]); // Opening this without care would wait forever.
  assert.throws(() => read(join(root, 'pipe.yaml')), /not a regular file/);
});

test('reads Windows paths in every form', { skip: !isWindows }, () => {
  const file = join(root, 'a.yaml'), drive = parse(file).root;
  for (const path of [file.toUpperCase(), file.replaceAll('\\', '/'), toNamespacedPath(file)]) assert.equal(read(path), 'inside: 1\n', path);
  for (const path of [toNamespacedPath(join(outside, 'secret.yaml')), join(root, 'NUL'), `${drive}Windows\\win.ini`]) {
    assert.throws(() => read(path), path);
  }
});

test('rejects files over the size limit', () => {
  const file = join(root, 'large.yaml');
  writeFileSync(file, '');
  truncateSync(file, MAX_FILE_SIZE);
  assert.equal(readWorkspaceFile(file, [root]).length, MAX_FILE_SIZE);
  truncateSync(file, MAX_FILE_SIZE + 1);
  assert.throws(() => read(file), /over 50 MB/);
});

test('never reads a link that replaces a file during the read', async () => {
  const target = join(root, 'swapped.yaml');
  writeFileSync(target, 'inside: 1\n');
  linkSync(target, join(root, 'original.yaml'));
  // Replaces the file with a link to the outside and back, as fast as possible.
  const swapper = new Worker(`
    const { linkSync, renameSync, symlinkSync } = require('node:fs');
    const { workerData: { target, original, secret } } = require('node:worker_threads');
    for (;;) {
      for (const create of [() => symlinkSync(secret, target + '.new'), () => linkSync(original, target + '.new')]) {
        try { create(); renameSync(target + '.new', target); } catch { try { renameSync(target + '.new', target); } catch {} }
      }
    }
  `, { eval: true, workerData: { target, original: join(root, 'original.yaml'), secret: join(outside, 'secret.yaml') } });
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
  assert.ok(readCount > 0 && rejectCount > 0, `${relative(root, target)}: ${readCount} reads, ${rejectCount} rejections`);
});
