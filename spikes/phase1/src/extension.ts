// Phase 1 prototype. Throwaway: it exists to find out whether the interaction is useful.
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import * as vscode from 'vscode';
import type { Match, Request, Response } from './worker.ts';

const SYNC_LIMIT = 50 * 1024 * 1024;
const supported = /\.(ya?ml|json|jsonc)$/i;

interface Item extends vscode.QuickPickItem { hit?: Match }

let worker: Worker | undefined;
let opened = ''; // document and version the worker holds
let requestId = 0;
let onResponse: ((r: Response) => void) | undefined;

const line = vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: new vscode.ThemeColor('editor.rangeHighlightBackground') });
const key = vscode.window.createTextEditorDecorationType({ backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground') });

/** Lets the tests drive the picker. */
export const probe: { picker?: vscode.QuickPick<Item>; shown: vscode.EventEmitter<{ query: string; ms: number }> } = { shown: new vscode.EventEmitter() };

export function activate(context: vscode.ExtensionContext): typeof probe {
  context.subscriptions.push(line, key, probe.shown,
    vscode.commands.registerCommand('soundingline.find', find),
    { dispose: () => void worker?.terminate() });
  return probe;
}

function post(m: Request, transfer: ArrayBuffer[] = []): void {
  if (!worker) {
    worker = new Worker(join(__dirname, 'worker.js'));
    worker.on('message', (r: Response) => onResponse?.(r));
    worker.on('error', () => void vscode.window.showErrorMessage('Soundingline: the search worker stopped. Run the command again.'));
    worker.on('exit', () => { worker = undefined; opened = ''; });
  }
  worker.postMessage(m, transfer);
}

/** Hands the text to the worker unless it already has this version. */
function load(d: vscode.TextDocument): void {
  const version = `${d.uri}#${d.version}`;
  if (version === opened) return;
  const src = new TextEncoder().encode(d.getText());
  post({ type: 'open', json: d.languageId.startsWith('json'), src }, [src.buffer]);
  opened = version;
}

async function find(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !supported.test(editor.document.uri.path) && !/^(yaml|jsonc?|helm|dockercompose)$/.test(editor.document.languageId)) {
    // Above 50 MB, VS Code shows a tab but gives extensions no TextEditor or TextDocument.
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const tooLarge = !editor && input instanceof vscode.TabInputText && (await vscode.workspace.fs.stat(input.uri)).size > SYNC_LIMIT;
    void vscode.window.showInformationMessage(tooLarge
      ? 'Soundingline: files over 50 MB are not supported, because VS Code does not share them with extensions.'
      : 'Soundingline: open a YAML or JSON file first.');
    return;
  }
  const before = { selections: editor.selections, top: editor.visibleRanges[0] };
  const picker = vscode.window.createQuickPick<Item>();
  let shownQuery = '', sentAt = 0, accepted = false;
  probe.picker = picker;
  picker.placeholder = 'Key or path, for example containers.image or @Deployment/web spec.replicas';

  const clear = () => { editor.setDecorations(line, []); editor.setDecorations(key, []); };
  const restore = () => {
    clear();
    editor.selections = before.selections;
    editor.revealRange(before.top, vscode.TextEditorRevealType.AtTop);
  };
  const range = (h: Match) => new vscode.Range(h.line, h.char, h.line, h.end);

  const search = () => {
    const query = picker.value.trim();
    requestId++;
    sentAt = performance.now();
    if (!query) {
      picker.items = [];
      picker.busy = false;
      restore();
      return;
    }
    picker.busy = true;
    load(editor.document);
    shownQuery = query;
    post({ type: 'search', id: requestId, query });
  };
  onResponse = (r) => {
    // Only the answer to the newest query may reach the screen. An edit sends a new query.
    if (r.id !== requestId) return;
    picker.busy = false;
    picker.title = [r.total > r.hits.length ? `First ${r.hits.length} of ${r.total} matches` : '', r.approx ? 'Template: results are approximate' : ''].filter(Boolean).join(' · ') || undefined;
    if (r.total === 0) clear();
    picker.items = r.hits.length ? r.hits.map(item) : [{ label: 'No matching keys', alwaysShow: true }];
    probe.shown.fire({ query: shownQuery, ms: performance.now() - sentAt });
  };

  const subs = [
    picker.onDidChangeValue(search),
    vscode.workspace.onDidChangeTextDocument((e) => { if (e.document === editor.document) search(); }),
    picker.onDidChangeActive(([active]) => {
      if (!active?.hit) return;
      const r = range(active.hit);
      editor.setDecorations(line, [r]);
      editor.setDecorations(key, [r]);
      editor.revealRange(r, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }),
    picker.onDidAccept(() => {
      const hit = picker.activeItems[0]?.hit;
      if (!hit) return;
      accepted = true;
      clear();
      editor.selection = new vscode.Selection(range(hit).start, range(hit).end);
      editor.revealRange(range(hit), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      picker.hide();
    }),
    picker.onDidHide(() => {
      if (!accepted) restore();
      requestId++; // drop an answer that is still on its way
      probe.picker = undefined;
      subs.forEach((s) => s.dispose());
      picker.dispose();
    }),
  ];
  picker.show();
  // Index now, so that the first keystroke finds it ready.
  load(editor.document);
}

function item(hit: Match): Item {
  // The end of a path says the most, and Quick Pick cuts off the right side: put the key first.
  const p = hit.path.replace(/^\./, '');
  const at = /(?:"[^"]*"|[^."[\]]+)(?:\[\d+\])*$/.exec(p)?.index ?? 0;
  return {
    label: p.slice(at),
    description: [p.slice(0, at).replace(/\.$/, ''), hit.resource, `line ${hit.line + 1}`].filter(Boolean).join('  ·  '),
    alwaysShow: true, // the engine already filtered; VS Code must not filter again
    hit,
  };
}
