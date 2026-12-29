/**
 * Reads files from disk. No other file of the extension does this.
 *
 * Only files inside the workspace can be read. A link or a path with `..` that leads out of the
 * workspace is rejected.
 *
 * These checks cannot be perfect. Node.js has no way to open a file relative to a folder that is
 * already open, so a program that replaces a parent folder at the right moment can still redirect
 * a read. Such a program already has write access to the workspace.
 *
 * @module
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

/** The same limit that VS Code has for sharing documents with extensions. */
export const MAX_FILE_SIZE = 50 * 1024 * 1024;

/**
 * Reads a file from the workspace.
 *
 * @param path - Absolute path of the file.
 * @param roots - Absolute paths of the workspace folders.
 * @returns The content of the file.
 * @throws If the file is outside every root, over 50 MB, not a regular file or cannot be opened.
 */
export function readWorkspaceFile(path: string, roots: readonly string[]): Uint8Array<ArrayBuffer> {
  const realPath = realpathSync.native(path);
  if (!roots.some((root) => isInside(realPath, realpathSync.native(root)))) throw new Error('the file is outside the workspace');
  // Check the type first, because opening a pipe or a device can wait or have side effects.
  const expected = lstatSync(realPath, { bigint: true });
  if (!expected.isFile()) throw new Error('this is not a regular file');

  // Windows does not have the last two options and ignores them.
  const file = openSync(realPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const actual = fstatSync(file, { bigint: true });
    if (actual.dev !== expected.dev || actual.ino !== expected.ino) throw new Error('the file was replaced while it was opened');
    if (actual.size > MAX_FILE_SIZE) throw new Error('the file is over 50 MB');
    const content = new Uint8Array(Number(actual.size));
    let length = 0;
    for (let count = -1; length < content.length && count !== 0; length += count) count = readSync(file, content, { offset: length });
    return content.subarray(0, length); // Shorter if the file was cut off in the meantime.
  } finally {
    closeSync(file);
  }
}

/** Checks whether a path is inside a folder. Both must be real paths, without links. */
function isInside(path: string, folder: string): boolean {
  const relativePath = relative(folder, path);
  // On Windows, the result is absolute if the drives are different.
  return relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}
