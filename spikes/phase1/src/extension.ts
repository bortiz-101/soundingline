// Phase 1 prototype. Throwaway: it exists to find out whether the interaction is useful.
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import * as vscode from 'vscode';
import type { Match, Request, Response } from './worker.ts';

const SYNC_LIMIT = 50 * 1024 * 1024;
const supported = /\.(ya?ml|json|jsonc)$/i;

interface Item extends vscode.QuickPickItem { hit?: Match }

let worker: Worker | undefined;
let opened = ''; // key of the text the worker holds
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
    const w = new Worker(join(__dirname, 'worker.js'));
    const gone = () => { if (worker === w) { worker = undefined; opened = ''; } };
    w.on('message', (r: Response) => onResponse?.(r));
    w.on('error', () => { gone(); void vscode.window.showErrorMessage('Soundingline: the search worker stopped. Run the command again.'); });
    w.on('exit', gone);
    worker = w;
  }
  worker.postMessage(m, transfer);
}

function searchable(): vscode.TextEditor | undefined {
  const editor = vscode.window.activeTextEditor;
  return editor && (supported.test(editor.document.uri.path) || /^(yaml|jsonc?|helm|dockercompose)$/.test(editor.document.languageId)) ? editor : undefined;
}

/** Above 50 MB, VS Code shows a tab but gives extensions no TextEditor or TextDocument. */
async function tooLarge(): Promise<boolean> {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (vscode.window.activeTextEditor || !(input instanceof vscode.TabInputText)) return false;
  return vscode.workspace.fs.stat(input.uri).then((s) => s.size > SYNC_LIMIT, () => false);
}

/** Hands the text to the worker unless it already has this version. Returns its key. */
function load(d: vscode.TextDocument): string {
  const k = `${d.uri}#${d.version}`;
  if (k !== opened) send(k, d.languageId.startsWith('json') || /\.jsonc?$/i.test(d.uri.path), new TextEncoder().encode(d.getText()));
  return k;
}

function send(k: string, json: boolean, src: Uint8Array): void {
  const own = src.byteLength === src.buffer.byteLength ? src : src.slice();
  post({ type: 'open', key: k, json, src: own }, [own.buffer as ArrayBuffer]);
  opened = k;
}

async function find(): Promise<void> {
  const editor = searchable();
  if (!editor) {
    void vscode.window.showInformationMessage(await tooLarge()
      ? 'Soundingline: files over 50 MB are not supported, because VS Code does not share them with extensions.'
      : 'Soundingline: open a YAML or JSON file first.');
    return;
  }
  const before = { selections: editor.selections, top: editor.visibleRanges[0] };
  const picker = vscode.window.createQuickPick<Item>();
  let shownQuery = '', sentAt = 0, sentId = -1, k = '', accepted = false;
  probe.picker = picker;
  picker.placeholder = 'Key or path, for example containers.image or @Deployment/web spec.replicas';

  const clear = () => { editor.setDecorations(line, []); editor.setDecorations(key, []); };
  const restore = () => {
    clear();
    editor.selections = before.selections;
    if (before.top) editor.revealRange(new vscode.Range(before.top.start, before.top.start), vscode.TextEditorRevealType.AtTop);
  };
  const range = (h: Match) => new vscode.Range(h.line, h.char, h.line, h.end);

  const search = () => {
    const query = picker.value.trim();
    const id = sentId = ++requestId;
    sentAt = performance.now();
    if (!query) {
      picker.items = [];
      picker.busy = false;
      restore();
      return;
    }
    picker.busy = true;
    k = load(editor.document);
    shownQuery = query;
    post({ type: 'search', id, key: k, query });
  };
  onResponse = (r) => {
    // Only the answer to the newest query on the newest text may reach the screen.
    if (r.id !== sentId || r.key !== k) return;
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
      sentId = -1;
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
  const at = /(?:"(?:[^"\\]|\\.)*"|[^."[\]]+)(?:\[\d+\])*$/.exec(p)?.index ?? 0;
  return {
    label: p.slice(at) || p,
    description: [p.slice(0, at).replace(/\.$/, ''), hit.resource, `line ${hit.line + 1}`].filter(Boolean).join('  ·  '),
    alwaysShow: true, // the engine already filtered; VS Code must not filter again
    hit,
  };
}
