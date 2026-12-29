/**
 * The "Find Key in Current File" and "Copy Path at Cursor" commands.
 *
 * The first one opens a list that updates while the user types. Moving through the list shows
 * each result in the editor.
 *
 * @module
 */
import * as vscode from 'vscode';
import { CancellationFlag } from './engine/cancellation.ts';
import type { ResourceHit, SearchResult } from './engine/messages.ts';
import { SearchClient } from './searchClient.ts';

/** VS Code does not share files above this size with extensions. */
const MAX_SHARED_FILE_SIZE = 50 * 1024 * 1024;
const SUPPORTED_EXTENSIONS = /\.(ya?ml|json|jsonc)$/i;
const SUPPORTED_LANGUAGES = /^(yaml|jsonc?|helm|dockercompose)$/;
const WORKER_STOPPED_MESSAGE = 'Soundingline: the search worker stopped twice while it read this file.';

const copyPathButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('copy'), tooltip: 'Copy Path' };

/** A row in the list. The row that reports no matches has no `hit`. */
interface HitItem extends vscode.QuickPickItem {
  hit?: ResourceHit;
}

/** Runs the commands on the active editor. */
export class KeyFinder implements vscode.Disposable {
  /** The open list, or `undefined` if there is none. */
  quickPick: vscode.QuickPick<HitItem> | undefined;

  private readonly client = new SearchClient(__dirname);
  private readonly documentSubscriptions = [
    vscode.workspace.onDidChangeTextDocument((event) => this.client.changeDocument(event)),
    vscode.workspace.onDidCloseTextDocument((document) => this.client.closeDocument(document)),
  ];
  private readonly lineDecoration = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground'),
  });
  private readonly keyDecoration = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
  });
  private readonly showResultsEmitter = new vscode.EventEmitter<{ query: string; elapsedMs: number }>();

  /** Fires when results are added to the list. `elapsedMs` counts from the start of the search. */
  readonly onDidShowResults = this.showResultsEmitter.event;

  dispose(): void {
    for (const subscription of this.documentSubscriptions) subscription.dispose();
    this.client.dispose();
    this.lineDecoration.dispose();
    this.keyDecoration.dispose();
    this.showResultsEmitter.dispose();
  }

  /** Copies the path of the key at the cursor. The path is also a query that finds this key. */
  async copyPathAtCursor(): Promise<void> {
    const editor = await getSupportedEditor();
    if (!editor) return;
    try {
      const path = await this.client.getPathAt(editor.document, editor.selection.active);
      if (path) await copyPath(path);
      else if (path === '') void vscode.window.showInformationMessage('Soundingline: there is no key at the cursor.');
    } catch {
      void vscode.window.showErrorMessage(WORKER_STOPPED_MESSAGE);
    }
  }

  /** Opens the list for the active editor, or explains why its file cannot be searched. */
  async show(): Promise<void> {
    const editor = await getSupportedEditor();
    if (!editor) return;

    const originalSelections = editor.selections;
    const originalRange = editor.visibleRanges[0];
    const quickPick = vscode.window.createQuickPick<HitItem>();
    this.quickPick = quickPick;
    quickPick.placeholder = 'Key or path, for example containers.image or @Deployment/web spec.replicas';
    let latestSearchFlag = new CancellationFlag();
    let isAccepted = false;

    /** Cancels the current search and returns the flag for the next one. Only the newest search can show results. */
    const replaceSearchFlag = () => {
      latestSearchFlag.cancel();
      latestSearchFlag = new CancellationFlag();
      return latestSearchFlag;
    };

    const clearPreview = () => {
      editor.setDecorations(this.lineDecoration, []);
      editor.setDecorations(this.keyDecoration, []);
    };
    const restoreEditor = () => {
      clearPreview();
      editor.selections = originalSelections;
      editor.revealRange(originalRange, vscode.TextEditorRevealType.AtTop);
    };

    const search = async () => {
      const searchFlag = replaceSearchFlag();
      const startTime = performance.now();
      const query = quickPick.value.trim();
      quickPick.busy = query !== '';
      if (!query) {
        quickPick.items = [];
        restoreEditor();
        return;
      }
      let result: SearchResult | undefined;
      try {
        result = await this.client.search(editor.document, query, searchFlag);
      } catch {
        if (searchFlag === latestSearchFlag) void vscode.window.showErrorMessage(WORKER_STOPPED_MESSAGE);
      }
      // Every keystroke and every edit starts a new search, so these results can be out of date.
      if (searchFlag !== latestSearchFlag) return;
      quickPick.busy = false;
      if (!result) return;
      const { hits, total, isApproximate } = result;
      const notes = [];
      if (total > hits.length) notes.push(`First ${hits.length} of ${total} matches`);
      if (isApproximate) notes.push('Template: results are approximate');
      quickPick.title = notes.join(' · ') || undefined;
      if (total === 0) clearPreview();
      quickPick.items = total > 0 ? hits.map(createHitItem) : [{ label: 'No matching keys', alwaysShow: true }];
      this.showResultsEmitter.fire({ query, elapsedMs: performance.now() - startTime });
    };

    const subscriptions = [
      quickPick.onDidChangeValue(search),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.document === editor.document) void search();
      }),
      quickPick.onDidChangeActive(([activeItem]) => {
        if (!activeItem?.hit) return;
        const range = getKeyRange(activeItem.hit);
        editor.setDecorations(this.lineDecoration, [range]);
        editor.setDecorations(this.keyDecoration, [range]);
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
      quickPick.onDidTriggerItemButton(({ item }) => copyPath(item.hit!.path)),
      quickPick.onDidHide(() => {
        if (!isAccepted) restoreEditor();
        replaceSearchFlag();
        this.quickPick = undefined;
        for (const subscription of subscriptions) subscription.dispose();
        quickPick.dispose();
      }),
    ];
    quickPick.show();
    // Start indexing now, so that the index is ready when the user types.
    this.client.indexDocument(editor.document);
  }
}

/** Returns the active editor. If its file cannot be searched, explains why and returns `undefined`. */
async function getSupportedEditor(): Promise<vscode.TextEditor | undefined> {
  const editor = vscode.window.activeTextEditor;
  if (editor && (SUPPORTED_EXTENSIONS.test(editor.document.uri.path) || SUPPORTED_LANGUAGES.test(editor.document.languageId))) return editor;
  // A file that is too large has a tab, but VS Code provides no editor or document for it.
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  const isTooLarge = !editor && input instanceof vscode.TabInputText
    && (await vscode.workspace.fs.stat(input.uri)).size > MAX_SHARED_FILE_SIZE;
  void vscode.window.showInformationMessage(isTooLarge
    ? 'Soundingline: files over 50 MB are not supported, because VS Code does not share them with extensions.'
    : 'Soundingline: open a YAML or JSON file first.');
  return undefined;
}

/** Copies a path to the clipboard and confirms it in the status bar. */
async function copyPath(path: string): Promise<void> {
  await vscode.env.clipboard.writeText(path);
  vscode.window.setStatusBarMessage('Soundingline: path copied', 3000);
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
  const keyStart = /(?:"(?:[^"\\]|\\.)*"|[^."[\]]+)(?:\[\d+\])*$/.exec(path)?.index ?? 0;
  const parentPath = path.slice(0, keyStart).replace(/\.$/, '');
  return {
    label: path.slice(keyStart),
    description: [parentPath, hit.resource, `line ${hit.line + 1}`].filter(Boolean).join('  ·  '),
    alwaysShow: true, // Without this, VS Code hides rows that do not contain the typed text.
    buttons: [copyPathButton],
    hit,
  };
}
