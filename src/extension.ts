/**
 * Entry point of the extension.
 *
 * It adds the Soundingline view to the sidebar and the commands "Find Key in Current File" and
 * "Copy Path at Cursor". See `sidebar.ts` and `keyFinder.ts`.
 *
 * @module
 */
import * as vscode from 'vscode';
import type { ResourceHit } from './engine/messages.ts';
import { KeyFinder } from './keyFinder.ts';
import { ResultHighlight } from './resultHighlight.ts';
import { copyPath } from './results.ts';
import { SearchClient } from './searchClient.ts';
import { Sidebar } from './sidebar.ts';

/** The parts of the extension that the integration tests use. */
export interface TestApi {
  client: SearchClient;
  keyFinder: KeyFinder;
  sidebar: Sidebar;
}

/**
 * Called by VS Code when a command runs or the sidebar opens for the first time.
 *
 * @returns Access for the integration tests. Other extensions get nothing.
 */
export function activate(context: vscode.ExtensionContext): TestApi | undefined {
  const client = new SearchClient(__dirname);
  // Register these first. The client must know about an edit before the list and the sidebar search again.
  context.subscriptions.push(
    client,
    vscode.workspace.onDidChangeTextDocument((event) => client.changeDocument(event)),
    vscode.workspace.onDidCloseTextDocument((document) => client.closeDocument(document)),
  );
  const highlight = new ResultHighlight();
  const keyFinder = new KeyFinder(client, highlight), sidebar = new Sidebar(client, highlight);
  context.subscriptions.push(
    highlight,
    keyFinder,
    sidebar,
    vscode.commands.registerCommand('soundingline.find', () => keyFinder.show()),
    vscode.commands.registerCommand('soundingline.copyPath', () => keyFinder.copyPathAtCursor()),
    vscode.commands.registerCommand('soundingline.copyResultPath', (hit: ResourceHit) => copyPath(hit.path)),
  );
  return context.extensionMode === vscode.ExtensionMode.Test ? { client, keyFinder, sidebar } : undefined;
}
