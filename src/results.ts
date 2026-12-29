/**
 * Helpers for showing search results. The list and the sidebar share them.
 *
 * @module
 */
import * as vscode from 'vscode';
import type { ResourceHit, SearchResult } from './engine/messages.ts';

/** Shown when a search fails even after the workers were started again. */
export const WORKER_STOPPED_MESSAGE = 'The search worker stopped twice while it read this file.';

/**
 * Splits a path into its last key and the path of the parent.
 *
 * ```ts
 * splitPath('.spec.containers[0].image'); // { key: 'image', parentPath: 'spec.containers[0]' }
 * ```
 *
 * @param fullPath - The path of a search hit. It starts with a dot.
 */
export function splitPath(fullPath: string): { key: string; parentPath: string } {
  const path = fullPath.replace(/^\./, '');
  const keyStart = /(?:"(?:[^"\\]|\\.)*"|[^."[\]]+)(?:\[\d+\])*$/.exec(path)?.index ?? 0;
  return { key: path.slice(keyStart), parentPath: path.slice(0, keyStart).replace(/\.$/, '') };
}

/** Joins the details of a row into one text. Empty details are left out. */
export function joinDetails(...details: string[]): string {
  return details.filter(Boolean).join('  ·  ');
}

/** Returns a note if the result is not complete or not exact, or `undefined` if there is nothing to add. */
export function getResultNote({ hits, total, isApproximate }: SearchResult): string | undefined {
  const notes = [];
  if (total > hits.length) notes.push(`First ${hits.length} of ${total} matches`);
  if (isApproximate) notes.push('Template: results are approximate');
  return notes.join(' · ') || undefined;
}

/** Returns the position of the key in the document. */
export function getKeyRange(hit: ResourceHit): vscode.Range {
  return new vscode.Range(hit.line, hit.startCharacter, hit.line, hit.endCharacter);
}

/** Copies a path to the clipboard and confirms it in the status bar. */
export async function copyPath(path: string): Promise<void> {
  await vscode.env.clipboard.writeText(path);
  vscode.window.setStatusBarMessage('Soundingline: path copied', 3000);
}
