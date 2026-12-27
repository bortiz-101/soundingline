/**
 * Entry point of the extension.
 *
 * It adds one command, "Soundingline: Find Key in Current File". See `keyFinder.ts`.
 *
 * @module
 */
import * as vscode from 'vscode';
import { KeyFinder } from './keyFinder.ts';

/**
 * Called by VS Code when the command runs for the first time.
 *
 * @returns The key finder when VS Code runs tests. Other extensions get nothing.
 */
export function activate(context: vscode.ExtensionContext): KeyFinder | undefined {
  const keyFinder = new KeyFinder();
  context.subscriptions.push(
    keyFinder,
    vscode.commands.registerCommand('soundingline.find', () => keyFinder.show()),
  );
  return context.extensionMode === vscode.ExtensionMode.Test ? keyFinder : undefined;
}
