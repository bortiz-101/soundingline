/**
 * Finds the file to search.
 *
 * @module
 */
import * as vscode from 'vscode';

/** VS Code does not share files above this size with extensions. */
const MAX_SHARED_FILE_SIZE = 50 * 1024 * 1024;
const SUPPORTED_EXTENSIONS = /\.(ya?ml|json|jsonc)$/i;
const SUPPORTED_LANGUAGES = /^(yaml|jsonc?|helm|dockercompose)$/;

/**
 * Returns the active editor if its file can be searched.
 *
 * @returns The editor, or a message for the user that explains why there is nothing to search.
 */
export async function getSearchableEditor(): Promise<vscode.TextEditor | string> {
  const editor = vscode.window.activeTextEditor;
  if (editor && (SUPPORTED_EXTENSIONS.test(editor.document.uri.path) || SUPPORTED_LANGUAGES.test(editor.document.languageId))) return editor;
  // A file that is too large has a tab, but VS Code provides no editor or document for it.
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  const isTooLarge = !editor && input instanceof vscode.TabInputText
    && (await vscode.workspace.fs.stat(input.uri)).size > MAX_SHARED_FILE_SIZE;
  return isTooLarge
    ? 'Files over 50 MB are not supported, because VS Code does not share them with extensions.'
    : 'Open a YAML or JSON file first.';
}
