/**
 * Entry point of the extension.
 *
 * It adds two commands, "Find Key in Current File" and "Copy Path at Cursor". See `keyFinder.ts`.
 *
 * @module
 */
import * as vscode from 'vscode';
import { KeyFinder } from './keyFinder.ts';

/**
 * Called by VS Code when a command runs for the first time.
 *
 * @returns The key finder when VS Code runs tests. Other extensions get nothing.
 */
export function activate(context: vscode.ExtensionContext): KeyFinder | undefined {
  const keyFinder = new KeyFinder();
  context.subscriptions.push(
    keyFinder,
    vscode.commands.registerCommand('soundingline.find', () => keyFinder.show()),
    vscode.commands.registerCommand('soundingline.copyPath', () => keyFinder.copyPathAtCursor()),
  );
  return context.extensionMode === vscode.ExtensionMode.Test ? keyFinder : undefined;
}
