/**
 * Reads files from disk. No other file of the extension does this.
 *
 * Only files inside the workspace can be read. A path that leads out of it is rejected, whether it
 * uses `..` or a link.
 *
 * There is one gap that Node.js cannot close. A program that replaces a parent folder at exactly
 * the right moment can make this code read a different file. That program needs write access to
 * the workspace.
 *
 * @module
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';

/** Size limit in bytes. VS Code has the same limit for sharing documents with extensions. */
export const MAX_FILE_SIZE = 50 * 1024 * 1024;

/**
 * Reads a file from the workspace.
 *
 * ```ts
 * const source = readWorkspaceFile('/projects/shop/deploy/web.yaml', ['/projects/shop']);
 * ```
 *
 * A link is followed if its target is also inside the workspace.
 *
 * @param filePath - Absolute path of the file.
 * @param workspaceFolders - Absolute paths of the folders that files can be read from.
 * @returns The content of the file.
 * @throws If the file does not exist, is outside every workspace folder or is over 50 MB. Also if
 * the path leads to something other than a file, such as a folder, a pipe or a device.
 */
export function readWorkspaceFile(filePath: string, workspaceFolders: readonly string[]): Uint8Array<ArrayBuffer> {
  // A real path contains no links and no `..`.
  const realPath = realpathSync.native(filePath);
  if (!workspaceFolders.some((folder) => isInsideFolder(realPath, realpathSync.native(folder)))) {
    throw new Error('the file is outside the workspace');
  }
  // Check the type before opening, because opening a device can have side effects.
  const expectedStats = lstatSync(realPath, { bigint: true });
  if (!expectedStats.isFile()) throw new Error('this is not a regular file');

  // If a pipe replaces the file at this moment, `O_NONBLOCK` keeps the call from waiting forever.
  // The option does not exist on Windows and has no effect there.
  const fileDescriptor = openSync(realPath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    // These two numbers identify a file. They differ if another file or a link took its place.
    const actualStats = fstatSync(fileDescriptor, { bigint: true });
    if (actualStats.dev !== expectedStats.dev || actualStats.ino !== expectedStats.ino) {
      throw new Error('the file was replaced while it was opened');
    }
    if (actualStats.size > MAX_FILE_SIZE) throw new Error('the file is over 50 MB');
    return readFileSync(fileDescriptor);
  } finally {
    closeSync(fileDescriptor);
  }
}

/** Checks whether a file is inside a folder. Both paths must be real paths. */
function isInsideFolder(filePath: string, folder: string): boolean {
  const relativePath = relative(folder, filePath);
  // On Windows, the relative path between two drives is an absolute path.
  return relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}
