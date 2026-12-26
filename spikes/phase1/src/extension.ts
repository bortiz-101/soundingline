/**
 * Prototype of the search command, built to find out whether the interaction is useful.
 *
 * It adds one command, "Soundingline: Find Key in Current File". The command opens a list that
 * updates while the user types. Moving through the list shows each result in the editor.
 *
 * @module
 */
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import * as vscode from 'vscode';
import type { ResourceHit, SearchResponse, WorkerRequest } from './worker.ts';

/** VS Code does not share files above this size with extensions. */
const MAX_SHARED_FILE_SIZE = 50 * 1024 * 1024;
const SUPPORTED_EXTENSIONS = /\.(ya?ml|json|jsonc)$/i;
const SUPPORTED_LANGUAGES = /^(yaml|jsonc?|helm|dockercompose)$/;

/** A row in the list. The row that reports no matches has no `hit`. */
interface HitItem extends vscode.QuickPickItem {
  hit?: ResourceHit;
}

/** Gives the tests access to the open list. */
export interface TestApi {
  /** The open list, or `undefined` if there is none. */
  quickPick?: vscode.QuickPick<HitItem>;
  /** Fires when results are added to the list. `elapsedMs` counts from the start of the search. */
  readonly onDidShowResults: vscode.EventEmitter<{ query: string; elapsedMs: number }>;
}

const testApi: TestApi = { onDidShowResults: new vscode.EventEmitter() };

const lineDecoration = vscode.window.createTextEditorDecorationType({
  isWholeLine: true,
  backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground'),
});
const keyDecoration = vscode.window.createTextEditorDecorationType({
  backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
});

let worker: Worker | undefined;
/** Identifies the text that the worker has indexed. */
let indexedVersion = '';
/** ID of the newest search. Responses to older searches are ignored. */
let latestSearchId = 0;
let handleResponse: ((response: SearchResponse) => void) | undefined;

/** Called by VS Code when the command runs for the first time. */
export function activate(context: vscode.ExtensionContext): TestApi {
  context.subscriptions.push(
    lineDecoration,
    keyDecoration,
    testApi.onDidShowResults,
    vscode.commands.registerCommand('soundingline.find', findKey),
    { dispose: () => void worker?.terminate() },
  );
  return testApi;
}

/** Sends a message to the worker, and starts the worker if it is not running. */
function postToWorker(request: WorkerRequest, transfer: ArrayBuffer[] = []): void {
  if (!worker) {
    worker = new Worker(join(__dirname, 'worker.js'));
    worker.on('message', (response: SearchResponse) => handleResponse?.(response));
    worker.on('error', () => void vscode.window.showErrorMessage('Soundingline: the search worker stopped. Run the command again.'));
    worker.on('exit', () => {
      worker = undefined;
      indexedVersion = '';
    });
  }
  worker.postMessage(request, transfer);
}

/** Sends the text of a document to the worker, unless the worker already has this version. */
function indexDocument(document: vscode.TextDocument): void {
  const version = `${document.uri}#${document.version}`;
  if (version === indexedVersion) return;
  const source = new TextEncoder().encode(document.getText());
  postToWorker({ type: 'open', isJson: document.languageId.startsWith('json'), source }, [source.buffer]);
  indexedVersion = version;
}

/** Runs the "Find Key in Current File" command. */
async function findKey(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !SUPPORTED_EXTENSIONS.test(editor.document.uri.path) && !SUPPORTED_LANGUAGES.test(editor.document.languageId)) {
    // A file that is too large has a tab, but VS Code provides no editor or document for it.
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const isTooLarge = !editor && input instanceof vscode.TabInputText
      && (await vscode.workspace.fs.stat(input.uri)).size > MAX_SHARED_FILE_SIZE;
    void vscode.window.showInformationMessage(isTooLarge
      ? 'Soundingline: files over 50 MB are not supported, because VS Code does not share them with extensions.'
      : 'Soundingline: open a YAML or JSON file first.');
    return;
  }

  const originalSelections = editor.selections;
  const originalRange = editor.visibleRanges[0];
  const quickPick = vscode.window.createQuickPick<HitItem>();
  testApi.quickPick = quickPick;
  quickPick.placeholder = 'Key or path, for example containers.image or @Deployment/web spec.replicas';
  let searchedQuery = '', searchStartTime = 0, isAccepted = false;

  const clearPreview = () => {
    editor.setDecorations(lineDecoration, []);
    editor.setDecorations(keyDecoration, []);
  };
  const restoreEditor = () => {
    clearPreview();
    editor.selections = originalSelections;
    editor.revealRange(originalRange, vscode.TextEditorRevealType.AtTop);
  };

  const search = () => {
    latestSearchId++;
    searchStartTime = performance.now();
    searchedQuery = quickPick.value.trim();
    quickPick.busy = searchedQuery !== '';
    if (!searchedQuery) {
      quickPick.items = [];
      restoreEditor();
      return;
    }
    indexDocument(editor.document);
    postToWorker({ type: 'search', id: latestSearchId, query: searchedQuery });
  };

  handleResponse = ({ id, hits, total, isApproximate }) => {
    // Every keystroke and every edit starts a new search, so an older response is out of date.
    if (id !== latestSearchId) return;
    quickPick.busy = false;
    const notes = [];
    if (total > hits.length) notes.push(`First ${hits.length} of ${total} matches`);
    if (isApproximate) notes.push('Template: results are approximate');
    quickPick.title = notes.join(' · ') || undefined;
    if (total === 0) clearPreview();
    quickPick.items = total > 0 ? hits.map(createHitItem) : [{ label: 'No matching keys', alwaysShow: true }];
    testApi.onDidShowResults.fire({ query: searchedQuery, elapsedMs: performance.now() - searchStartTime });
  };

  const subscriptions = [
    quickPick.onDidChangeValue(search),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document === editor.document) search();
    }),
    quickPick.onDidChangeActive(([activeItem]) => {
      if (!activeItem?.hit) return;
      const range = getKeyRange(activeItem.hit);
      editor.setDecorations(lineDecoration, [range]);
      editor.setDecorations(keyDecoration, [range]);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }),
    quickPick.onDidAccept(() => {
      const hit = quickPick.activeItems[0]?.hit;
      if (!hit) return;
      isAccepted = true;
      clearPreview();
      const range = getKeyRange(hit);
      editor.selection = new vscode.Selection(range.start, range.end);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      quickPick.hide();
    }),
    quickPick.onDidHide(() => {
      if (!isAccepted) restoreEditor();
      latestSearchId++; // Ignore a response that is still on its way.
      testApi.quickPick = undefined;
      subscriptions.forEach((subscription) => subscription.dispose());
      quickPick.dispose();
    }),
  ];
  quickPick.show();
  // Start indexing now, so that the index is ready when the user types.
  indexDocument(editor.document);
}

function getKeyRange(hit: ResourceHit): vscode.Range {
  return new vscode.Range(hit.line, hit.startCharacter, hit.line, hit.endCharacter);
}

/**
 * Creates the row for a hit.
 *
 * The key comes first and its parent path second. VS Code cuts off long rows on the right, and
 * the key is the most useful part of a path.
 */
function createHitItem(hit: ResourceHit): HitItem {
  const path = hit.path.replace(/^\./, '');
  const keyStart = /(?:"[^"]*"|[^."[\]]+)(?:\[\d+\])*$/.exec(path)?.index ?? 0;
  const parentPath = path.slice(0, keyStart).replace(/\.$/, '');
  return {
    label: path.slice(keyStart),
    description: [parentPath, hit.resource, `line ${hit.line + 1}`].filter(Boolean).join('  ·  '),
    alwaysShow: true, // Without this, VS Code hides rows that do not contain the typed text.
    hit,
  };
}
