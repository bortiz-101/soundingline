/**
 * The Soundingline view in the sidebar. It searches the active file.
 *
 * The view has two parts, because a tree in VS Code cannot contain a text field:
 *
 * - **Search** is a small web page with the search field.
 * - **Results** is a tree. VS Code gives it keyboard control, theme colors and screen reader support.
 *
 * `package.json` defines the icon, both parts and the copy button of each result.
 *
 * @module
 */
import * as vscode from 'vscode';
import { getSearchableEditor } from './activeFile.ts';
import { CancellationFlag } from './engine/cancellation.ts';
import type { ResourceHit } from './engine/messages.ts';
import type { ResultHighlight } from './resultHighlight.ts';
import { getKeyRange, getResultNote, joinDetails, splitPath, WORKER_STOPPED_MESSAGE } from './results.ts';
import type { SearchClient } from './searchClient.ts';

/** Sent when the text in the search field changes, and when the page loads. */
interface SearchMessage {
  type: 'search';
  query: string;
}

/** Sent when the user presses Enter or Down in the search field. */
interface FocusResultsMessage {
  type: 'focusResults';
}

/** Messages from the page with the search field. */
type SearchFieldMessage = SearchMessage | FocusResultsMessage;

/**
 * Provides the search field and the results.
 *
 * The results follow edits and the active file. Nothing is searched while the results are hidden.
 */
export class Sidebar implements vscode.Disposable, vscode.WebviewViewProvider, vscode.TreeDataProvider<ResourceHit> {
  /** The results in the tree, in file order. */
  hits: ResourceHit[] = [];
  /** The tree. Its message explains why there are no results, or that the results are not complete. */
  readonly treeView: vscode.TreeView<ResourceHit>;

  private readonly client: SearchClient;
  private readonly highlight: ResultHighlight;
  /** The current query, or `undefined` until the search field has loaded. */
  private query: string | undefined;
  /** The file that the results belong to. */
  private searchedDocument: vscode.TextDocument | undefined;
  private latestSearchFlag = new CancellationFlag();
  private readonly changeTreeDataEmitter = new vscode.EventEmitter<void>();
  private readonly subscriptions: vscode.Disposable[];

  /** Tells VS Code to read the results again. */
  readonly onDidChangeTreeData = this.changeTreeDataEmitter.event;

  /**
   * @param client - Runs the searches. The caller keeps it informed about edits.
   * @param highlight - Marks the current result in the editor. The list and the sidebar share it.
   */
  constructor(client: SearchClient, highlight: ResultHighlight) {
    this.client = client;
    this.highlight = highlight;
    this.treeView = vscode.window.createTreeView('soundingline.results', { treeDataProvider: this });
    this.subscriptions = [
      this.treeView,
      this.changeTreeDataEmitter,
      vscode.window.registerWebviewViewProvider('soundingline.search', this),
      this.treeView.onDidChangeVisibility(() => {
        this.updateHighlight();
        void this.refresh();
      }),
      this.treeView.onDidChangeSelection(() => this.updateHighlight()),
      vscode.window.onDidChangeTextEditorSelection(() => this.updateHighlight()),
      vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
      // A file that is too large has a tab but no editor, so the event above does not report it.
      vscode.window.tabGroups.onDidChangeTabs(() => this.refresh()),
      vscode.workspace.onDidChangeTextDocument(({ document }) => {
        if (document === vscode.window.activeTextEditor?.document) void this.refresh();
      }),
    ];
  }

  dispose(): void {
    for (const subscription of this.subscriptions) subscription.dispose();
  }

  /** Called by VS Code to load the search field. */
  resolveWebviewView({ webview }: vscode.WebviewView): void {
    webview.options = { enableScripts: true, localResourceRoots: [] };
    webview.onDidReceiveMessage((message: SearchFieldMessage) => {
      if (message.type === 'search') void this.search(message.query);
      else void vscode.commands.executeCommand('soundingline.results.focus');
    });
    webview.html = createSearchFieldHtml();
  }

  /** Called by VS Code to read the results. */
  getChildren(): ResourceHit[] {
    return this.hits;
  }

  /** Called by VS Code to create the row for a result. */
  getTreeItem(hit: ResourceHit): vscode.TreeItem {
    const { key, parentPath } = splitPath(hit.path), line = `line ${hit.line + 1}`;
    const { start } = getKeyRange(hit);
    return {
      label: key,
      // The path comes last, because the sidebar is narrow and VS Code cuts off long rows.
      description: joinDetails(line, hit.resource, parentPath),
      tooltip: joinDetails(hit.path, hit.resource, line),
      command: { command: 'vscode.open', title: 'Open', arguments: [this.searchedDocument!.uri, { selection: new vscode.Range(start, start) }] },
    };
  }

  /**
   * Searches the active file and shows the results.
   *
   * @param query - The query, such as `spec.replicas`. An empty query clears the results.
   */
  async search(query: string): Promise<void> {
    this.query = query.trim();
    await this.refresh();
  }

  /**
   * Shows the highlight if the cursor is at the key of the selected result, and removes it otherwise.
   *
   * Opening a result moves the cursor there, so the highlight stays until the user moves the cursor.
   */
  private updateHighlight(): void {
    const [hit] = this.treeView.visible ? this.treeView.selection : [];
    const keyRange = hit && getKeyRange(hit);
    for (const editor of vscode.window.visibleTextEditors) {
      const isAtKey = editor.document === this.searchedDocument && keyRange?.start.isEqual(editor.selection.active);
      if (isAtKey) this.highlight.show(editor, keyRange);
      else this.highlight.clear(editor);
    }
  }

  /** Searches again and cancels the search before it. Only the newest search can show results. */
  private async refresh(): Promise<void> {
    this.latestSearchFlag.cancel();
    if (!this.treeView.visible) return;
    const searchFlag = new CancellationFlag();
    this.latestSearchFlag = searchFlag;

    const editor = await getSearchableEditor();
    if (searchFlag.isCancelled) return;
    if (typeof editor === 'string') {
      this.showResults(undefined, [], editor);
      return;
    }
    if (!this.query) {
      this.showResults(editor.document, []);
      return;
    }
    try {
      const result = await this.client.search(editor.document, this.query, searchFlag);
      if (!result || searchFlag.isCancelled) return;
      this.showResults(editor.document, result.hits, result.total > 0 ? getResultNote(result) : 'No matching keys');
    } catch {
      if (!searchFlag.isCancelled) this.showResults(editor.document, [], WORKER_STOPPED_MESSAGE);
    }
  }

  /** @param message - Shown above the results. */
  private showResults(document: vscode.TextDocument | undefined, hits: ResourceHit[], message?: string): void {
    this.searchedDocument = document;
    this.hits = hits;
    this.treeView.message = message;
    this.treeView.description = document?.uri.path.split('/').at(-1);
    this.changeTreeDataEmitter.fire();
  }
}

/**
 * Creates the page with the search field.
 *
 * The security policy of the page blocks all network access. It allows only the script and the
 * styles below, which it recognizes by a random code (a nonce). VS Code keeps the text of the field while
 * the page is hidden.
 */
function createSearchFieldHtml(): string {
  const nonce = crypto.randomUUID();
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">
  body { padding: 6px 12px; }
  input {
    box-sizing: border-box; width: 100%; padding: 4px 6px; border-radius: 2px;
    font: inherit; color: var(--vscode-input-foreground); background: var(--vscode-input-background);
    border: 1px solid var(--vscode-input-border, transparent);
  }
  input::placeholder { color: var(--vscode-input-placeholderForeground); }
  input:focus { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
  p { margin: 8px 0 0; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
<input type="text" placeholder="Key or path" aria-label="Search keys in the current file" aria-describedby="examples" spellcheck="false">
<p id="examples">Examples: spec.replicas, image: nginx, @Deployment/web image</p>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const input = document.querySelector('input');
  const search = () => {
    vscode.setState(input.value);
    vscode.postMessage({ type: 'search', query: input.value });
  };
  input.value = vscode.getState() ?? '';
  input.addEventListener('input', search);
  input.addEventListener('keydown', ({ key, isComposing }) => {
    if (!isComposing && (key === 'Enter' || key === 'ArrowDown')) vscode.postMessage({ type: 'focusResults' });
  });
  window.addEventListener('focus', () => input.focus());
  search();
</script>
</body>
</html>`;
}
