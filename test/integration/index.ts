/**
 * Integration tests. They run inside VS Code and use the real list and editor.
 *
 * @module
 */
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import * as vscode from 'vscode';
import type { TestApi } from '../../src/extension.ts';

const { executeCommand } = vscode.commands;

let client: TestApi['client'], keyFinder: TestApi['keyFinder'], sidebar: TestApi['sidebar'];

/** Writes a line that `run.ts` prints after VS Code exits. */
function log(message: string): void {
  appendFileSync(process.env.SOUNDINGLINE_LOG!, `${message}\n`);
}

function getWorkspaceFile(name: string): vscode.Uri {
  return vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, name);
}

async function openText(content: string): Promise<vscode.TextEditor> {
  return vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content, language: 'yaml' }));
}

/** Waits up to 10 seconds for a condition to become true. */
async function waitUntil(description: string, condition: () => unknown): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await sleep(25);
  }
  throw new Error(`timed out: ${description}`);
}

/** Runs the command and returns the list that it opens. */
async function openQuickPick() {
  void executeCommand('soundingline.find');
  await waitUntil('list is open', () => keyFinder.quickPick);
  await sleep(150);
  return keyFinder.quickPick!;
}

/** Enters a query, waits for its results and returns the time they took in milliseconds. */
async function search(query: string): Promise<number> {
  let elapsedMs: number | undefined;
  const subscription = keyFinder.onDidShowResults((event) => {
    if (event.query === query) elapsedMs = event.elapsedMs;
  });
  keyFinder.quickPick!.value = query;
  await waitUntil(`results for ${query}`, () => elapsedMs !== undefined);
  subscription.dispose();
  await sleep(100); // VS Code reports the selected row a little later.
  return elapsedMs!;
}

/** Opens the sidebar and waits until its search field has reported its text. */
async function openSidebar(): Promise<void> {
  await executeCommand('workbench.view.extension.soundingline');
  await waitUntil('sidebar is ready', () => sidebar.treeView.visible && Reflect.get(sidebar, 'query') !== undefined);
}

async function pressEscape(): Promise<void> {
  await executeCommand('workbench.action.closeQuickOpen');
  await waitUntil('list is closed', () => !keyFinder.quickPick);
  await sleep(100);
}

// The comments push the second document far enough down that a preview has to scroll.
const sampleText = `kind: Deployment
metadata:
  name: web
spec:
  replicas: 3
  containers:
  - image: b
  - image: a
---
${'# comment\n'.repeat(300)}kind: Service
metadata: {name: api}
spec:
  zeta: 1
  "a.b": {alpha: 2}
  "🚀": {emoji: 3}
  image: c
`;

/** Tests by name. A returned string is added to the log. */
const tests: Record<string, () => Promise<unknown>> = {
  async 'results show the key, path, resource and line'() {
    await openText(sampleText);
    const quickPick = await openQuickPick();
    await search('containers.image');
    assert.deepEqual(quickPick.items.map(({ label, description }) => [label, description]), [
      ['image', 'spec.containers[0]  ·  Deployment/web  ·  line 7'],
      ['image', 'spec.containers[1]  ·  Deployment/web  ·  line 8'],
    ]);
    await search('alpha');
    assert.equal(quickPick.items[0].description, 'spec."a.b"  ·  Service/api  ·  line 314');
    await pressEscape();
  },

  async 'the list keeps the order of the results and hides none'() {
    await openText(sampleText);
    const quickPick = await openQuickPick();
    // No label contains this text, so the test fails if VS Code filters or sorts the rows.
    await search('spec.*');
    const expected = quickPick.items.map((item) => item.description);
    const visited = [quickPick.activeItems[0]?.description];
    while (visited.length < expected.length) {
      await executeCommand('workbench.action.quickOpenSelectNext');
      await sleep(60);
      visited.push(quickPick.activeItems[0]?.description);
    }
    assert.ok(expected.length >= 6);
    assert.deepEqual(visited, expected);
    await pressEscape();
  },

  async 'a preview does not move the cursor, and Escape restores the view'() {
    const editor = await openText(sampleText);
    const selection = new vscode.Selection(2, 3, 2, 5);
    editor.selection = selection;
    await sleep(200);
    const firstVisibleLine = editor.visibleRanges[0].start.line;
    await openQuickPick();
    await search('zeta');
    await waitUntil('editor has scrolled', () => editor.visibleRanges[0].start.line > 200);
    assert.ok(editor.selection.isEqual(selection));
    await pressEscape();
    await waitUntil('scroll position is restored', () => editor.visibleRanges[0].start.line === firstVisibleLine);
    assert.ok(editor.selection.isEqual(selection));
    assert.equal(vscode.window.activeTextEditor, editor);
  },

  async 'Enter selects the key, also after an emoji'() {
    const editor = await openText(sampleText);
    await openQuickPick();
    await search('emoji');
    await executeCommand('workbench.action.acceptSelectedQuickOpenItem');
    await waitUntil('key is selected', () => editor.document.getText(editor.selection) === 'emoji');
  },

  async 'fast typing shows the results of the last query'() {
    await openText(sampleText);
    const quickPick = await openQuickPick();
    for (const query of ['i', 'im', 'ima', 'imag', 'image', 'z', 'ze']) quickPick.value = query;
    await search('zeta');
    await sleep(200);
    assert.deepEqual(quickPick.items.map((item) => item.label), ['zeta']);
    await pressEscape();
  },

  async 'unsaved edits are found'() {
    const editor = await openText(sampleText);
    const quickPick = await openQuickPick();
    await search('brandNew');
    assert.equal(quickPick.items[0].label, 'No matching keys');
    await editor.edit((builder) => builder.insert(new vscode.Position(0, 0), 'brandNew: 1\n'));
    await waitUntil('new key is listed', () => quickPick.items[0]?.label === 'brandNew');
    await pressEscape();
  },

  async 'results are correct after rapid edits, new line endings and undo'() {
    const editor = await openText(sampleText), { document } = editor;
    const getHits = async () => {
      const quickPick = await openQuickPick();
      await search('*');
      const hits = quickPick.items.map((item) => item.hit);
      await pressEscape();
      return hits;
    };
    const originalHits = await getHits();
    for (let i = 0; i < 30; i++) {
      await editor.edit((builder) => {
        builder.insert(new vscode.Position(0, 0), `🚀${i}: 1\n`);
        builder.replace(new vscode.Range(4, 0, 4, 1), i % 2 ? 'é' : '\n');
      });
    }
    await editor.edit((builder) => builder.setEndOfLine(vscode.EndOfLine.CRLF));
    await editor.edit((builder) => builder.insert(new vscode.Position(3, 0), 'crlf: 1\n'));
    const editedHits = await getHits();
    await openText(document.getText());
    assert.deepEqual(editedHits, await getHits());

    await vscode.window.showTextDocument(document);
    while (document.getText() !== sampleText) await executeCommand('undo');
    assert.deepEqual(await getHits(), originalHits);
  },

  async 'the search continues after a worker stops'() {
    await openText(sampleText);
    const quickPick = await openQuickPick();
    await search('zeta');
    for (const worker of ['index', 'query']) {
      Reflect.get(client, 'workers')[worker].postMessage(null); // Causes an error in the worker.
      await search('alpha');
      assert.equal(quickPick.items[0].label, 'alpha');
      await search('zeta');
      assert.equal(quickPick.items[0].label, 'zeta');
    }
    await pressEscape();
  },

  async 'a copied path finds the same key again'() {
    const editor = await openText(sampleText);
    const position = editor.document.positionAt(sampleText.indexOf('alpha'));
    editor.selection = new vscode.Selection(position, position);
    await executeCommand('soundingline.copyPath');
    const path = await vscode.env.clipboard.readText();
    assert.equal(path, '.spec."a.b".alpha');
    const quickPick = await openQuickPick();
    await search(path);
    assert.deepEqual(quickPick.items.map((item) => item.hit!.line), [position.line]);
    assert.equal(quickPick.items[0].buttons![0].tooltip, 'Copy Path');
    await pressEscape();
  },

  async 'a document is found again after searching another one'() {
    const first = await openText('first: 1\n');
    for (const [editor, key] of [[first, 'first'], [await openText('second: 1\n'), 'second'], [first, 'first']] as const) {
      await vscode.window.showTextDocument(editor.document);
      const quickPick = await openQuickPick();
      await search(key);
      assert.equal(quickPick.items[0].label, key);
      await pressEscape();
    }
  },

  // VS Code treats this as closing the document and opening it again with the same version.
  async 'a document is indexed again when its language changes'() {
    const { document } = await openText('{"a": 1, //b: 2\n "c": 3}\n');
    for (const [language, label] of [['yaml', '//b'], ['json', 'No matching keys']]) {
      await vscode.languages.setTextDocumentLanguage(document, language);
      const quickPick = await openQuickPick();
      await search('b');
      assert.equal(quickPick.items[0].label, label);
      await pressEscape();
    }
  },

  async 'the sidebar lists results and opens the selected one'() {
    const editor = await openText(sampleText);
    await openSidebar();
    await sidebar.search('containers.image');
    const items = sidebar.hits.map((hit) => sidebar.getTreeItem(hit));
    assert.deepEqual(items.map(({ label, description }) => [label, description]), [
      ['image', 'line 7  ·  Deployment/web  ·  spec.containers[0]'],
      ['image', 'line 8  ·  Deployment/web  ·  spec.containers[1]'],
    ]);
    const { command, arguments: commandArguments } = items[1].command!;
    await executeCommand(command, ...commandArguments!);
    assert.equal(vscode.window.activeTextEditor!.document, editor.document);
    assert.ok(editor.selection.isEqual(new vscode.Selection(7, 4, 7, 4)));
    await sidebar.search('nothing');
    assert.deepEqual([sidebar.hits, sidebar.treeView.message], [[], 'No matching keys']);
  },

  async 'the sidebar highlights the selected result until the cursor moves'() {
    const editor = await openText(sampleText);
    await openSidebar();
    await sidebar.search('kind'); // The first result is at the position where the cursor already is.
    const highlight: { update(editor: vscode.TextEditor, range?: vscode.Range): void } = Reflect.get(sidebar, 'highlight');
    const update = highlight.update.bind(highlight);
    let line: number | undefined;
    highlight.update = (updatedEditor, range) => {
      if (updatedEditor === editor) line = range?.start.line;
      update(updatedEditor, range);
    };
    // VS Code can only select a row from code if the tree has this method.
    Object.assign(sidebar, { getParent: () => undefined });
    for (const hit of sidebar.hits) {
      await sidebar.treeView.reveal(hit, { select: true });
      const { command, arguments: commandArguments } = sidebar.getTreeItem(hit).command!;
      await executeCommand(command, ...commandArguments!);
      await waitUntil(`line ${hit.line} is highlighted`, () => line === hit.line);
    }
    editor.selection = new vscode.Selection(1, 0, 1, 0);
    await waitUntil('highlight is removed', () => line === undefined);
    highlight.update = update;
  },

  async 'the sidebar follows edits and the active file'() {
    const editor = await openText('first: 1\n');
    await openSidebar();
    await sidebar.search('first');
    await editor.edit((builder) => builder.insert(new vscode.Position(0, 0), 'other: 1\n'));
    await waitUntil('line is updated', () => sidebar.hits[0]?.line === 1);
    await openText('a: {first: 1}\n');
    await waitUntil('results of the other file', () => sidebar.hits[0]?.path === '.a.first');
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: 'first', language: 'plaintext' }));
    await waitUntil('explanation', () => sidebar.treeView.message === 'Open a YAML or JSON file first.');
    assert.deepEqual(sidebar.hits, []);
  },

  async 'a hidden sidebar does not search'() {
    const editor = await openText('first: 1\n');
    await openSidebar();
    await sidebar.search('first');
    await executeCommand('workbench.view.explorer');
    await waitUntil('sidebar is hidden', () => !sidebar.treeView.visible);
    await editor.edit((builder) => builder.insert(new vscode.Position(0, 0), 'other: 1\n'));
    await sleep(300);
    assert.equal(sidebar.hits[0].line, 0);
  },

  async 'time from query to results in a 10 MB file'() {
    await vscode.window.showTextDocument(getWorkspaceFile('multi-10m.yaml'));
    await openQuickPick();
    const firstTime = await search('replicas');
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
      for (const query of ['e', 'spec.**.image', 'image: argo', 'desc', '@Deployment spec.replicas', 'labels.app']) {
        times.push(await search(query));
      }
    }
    await pressEscape();
    times.sort((a, b) => a - b);
    return `first ${firstTime.toFixed(0)} ms, then median ${times[15].toFixed(1)} ms and P95 ${times[28].toFixed(1)} ms (n=30)`;
  },

  async 'a 49 MB file can be searched'() {
    await executeCommand('vscode.open', getWorkspaceFile('big-49.yaml'));
    await waitUntil('editor is open', () => vscode.window.activeTextEditor?.document.uri.path.endsWith('big-49.yaml'));
    const quickPick = await openQuickPick();
    await search('lastKey');
    assert.equal(quickPick.items[0].label, 'lastKey');
    await pressEscape();
  },

  async 'a 51 MB file is refused with an explanation'() {
    const file = getWorkspaceFile('big-51.yaml');
    await assert.rejects(async () => vscode.workspace.openTextDocument(file), /Files above 50MB cannot be synchronized with extensions/);
    await executeCommand('vscode.open', file);
    await waitUntil('tab is open', () => {
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
      return input instanceof vscode.TabInputText && input.uri.path === file.path;
    });
    await sleep(1500);
    assert.equal(vscode.window.activeTextEditor, undefined);
    const messages: string[] = [];
    // The original function is not restored, because this is the last test.
    (vscode.window as { showInformationMessage: unknown }).showInformationMessage = async (message: string) => { messages.push(message); };
    await openSidebar();
    await waitUntil('explanation in the sidebar', () => /over 50 MB/.test(sidebar.treeView.message ?? ''));
    await executeCommand('soundingline.find');
    assert.match(messages.join(), /Files over 50 MB are not supported/);
    assert.equal(keyFinder.quickPick, undefined);
  },
};

/** Runs all tests. VS Code calls this function and reports failure if it throws. */
export async function run(): Promise<void> {
  ({ client, keyFinder, sidebar } = await vscode.extensions.getExtension('BrianOrtiz.soundingline')!.activate());
  log(`VS Code ${vscode.version}`);
  let failureCount = 0;
  for (const [name, test] of Object.entries(tests)) {
    try {
      const note = await test();
      log(`ok   ${name}${note ? `: ${note}` : ''}`);
    } catch (error) {
      failureCount++;
      log(`FAIL ${name}: ${(error as Error).message}`);
      keyFinder.quickPick?.hide();
      await sleep(200);
    }
  }
  if (failureCount > 0) throw new Error(`${failureCount} tests failed`);
}
