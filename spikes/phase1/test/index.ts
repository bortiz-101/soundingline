import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import * as vscode from 'vscode';
import type { probe as Probe } from '../src/extension.ts';

const log = (s: string) => appendFileSync(process.env.SOUNDINGLINE_LOG!, s + '\n');
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const cmd = (c: string, ...a: unknown[]) => vscode.commands.executeCommand(c, ...a);
const file = (n: string) => vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, n);
let probe: typeof Probe;

const until = async (what: string, f: () => unknown) => {
  for (let i = 0; i < 400; i++) { if (f()) return; await sleep(25); }
  throw new Error(`timed out: ${what}`);
};
async function start() { void cmd('soundingline.find'); await until('picker', () => probe.picker); await sleep(150); return probe.picker!; }
async function ask(query: string) {
  const done = new Promise<{ query: string; ms: number }>((ok) => { const s = probe.shown.event((e) => { if (e.query === query) { s.dispose(); ok(e); } }); });
  probe.picker!.value = query;
  const r = await Promise.race([done, sleep(10_000).then(() => { throw new Error(`no answer: ${query}`); })]);
  await sleep(100); // let the UI report the active item
  return r;
}
async function escape() { await cmd('workbench.action.closeQuickOpen'); await until('hidden', () => !probe.picker); await sleep(100); }
const open = async (text: string, language = 'yaml') => vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content: text, language }));

const filler = Array.from({ length: 300 }, (_, i) => `# filler ${i}\n`).join('');
const sample = `kind: Deployment\nmetadata:\n  name: web\nspec:\n  replicas: 3\n  containers:\n  - image: b\n  - image: a\n---\n${filler}kind: Service\nmetadata: {name: api}\nspec:\n  zeta: 1\n  "a.b": {alpha: 2}\n  "🚀": {emoji: 3}\n  image: c\n`;

const tests: Record<string, () => Promise<unknown>> = {
  async 'results show the key, path, resource and line'() {
    await open(sample);
    const p = await start();
    await ask('containers.image');
    assert.deepEqual(p.items.map((i) => [i.label, i.description]), [['image', 'spec.containers[0]  ·  Deployment/web  ·  line 7'], ['image', 'spec.containers[1]  ·  Deployment/web  ·  line 8']]);
    await ask('alpha');
    assert.equal(p.items[0].description, 'spec."a.b"  ·  Service/api  ·  line 314');
    await escape();
  },
  async 'the list keeps engine order and hides nothing'() {
    await open(sample);
    const p = await start();
    // No label contains the text "spec.*", so filtering or sorting by VS Code would show.
    await ask('spec.*');
    const want = p.items.map((i) => i.description), seen = [p.activeItems[0]?.description];
    for (let i = 1; i < want.length; i++) { await cmd('workbench.action.quickOpenSelectNext'); await sleep(60); seen.push(p.activeItems[0]?.description); }
    assert.ok(want.length >= 6);
    assert.deepEqual(seen, want);
    await escape();
  },
  async 'preview scrolls without moving the cursor; Escape restores'() {
    const e = await open(sample);
    e.selection = new vscode.Selection(2, 3, 2, 5);
    await sleep(200);
    const top = e.visibleRanges[0].start.line;
    await start();
    await ask('zeta');
    await until('scrolled', () => e.visibleRanges[0].start.line > 200);
    assert.deepEqual([e.selection.start.line, e.selection.start.character], [2, 3]);
    await escape();
    await until('restored', () => e.visibleRanges[0].start.line === top);
    assert.deepEqual([e.selection.start.line, e.selection.start.character, e.selection.end.character], [2, 3, 5]);
    assert.equal(vscode.window.activeTextEditor, e);
  },
  async 'accept selects the key, with emoji before it'() {
    const e = await open(sample);
    await start();
    await ask('emoji');
    await cmd('workbench.action.acceptSelectedQuickOpenItem');
    await until('selected', () => e.document.getText(e.selection) === 'emoji');
  },
  async 'fast typing ends on the last query'() {
    await open(sample);
    const p = await start();
    for (const q of ['i', 'im', 'ima', 'imag', 'image', 'z', 'ze']) p.value = q;
    await ask('zeta');
    await sleep(200);
    assert.deepEqual(p.items.map((i) => i.label), ['zeta']);
    await escape();
  },
  async 'unsaved edits are found'() {
    const e = await open(sample);
    await start();
    await ask('brandNew');
    assert.equal(probe.picker!.items[0].label, 'No matching keys');
    await e.edit((b) => b.insert(new vscode.Position(0, 0), 'brandNew: 1\n'));
    await until('new key', () => probe.picker!.items[0]?.label === 'brandNew');
    await escape();
  },
  async '10 MB file: time from query to results set'() {
    await vscode.window.showTextDocument(file('multi-10m.yaml'));
    await start();
    const first = (await ask('replicas')).ms, times: number[] = [];
    for (let i = 0; i < 5; i++) for (const q of ['e', 'spec.**.image', 'image: argo', 'desc', '@Deployment spec.replicas', 'labels.app']) times.push((await ask(q)).ms);
    await escape();
    times.sort((a, b) => a - b);
    return `first ${first.toFixed(0)} ms; then median ${times[15].toFixed(1)}, P95 ${times[28].toFixed(1)} ms (n=30)`;
  },
  async '49 MB file: shared with extensions'() {
    await cmd('vscode.open', file('big-49.yaml'));
    await until('editor', () => vscode.window.activeTextEditor?.document.uri.path.endsWith('big-49.yaml'));
    await start();
    await ask('lastKey');
    assert.equal(probe.picker!.items[0].label, 'lastKey');
    await escape();
  },
  async '51 MB file: no document, refused with the reason'() {
    const err = await vscode.workspace.openTextDocument(file('big-51.yaml')).then(() => 'none', (e: Error) => e.message);
    await cmd('vscode.open', file('big-51.yaml'));
    await until('tab', () => (vscode.window.tabGroups.activeTabGroup.activeTab?.input as vscode.TabInputText)?.uri?.path.endsWith('big-51.yaml'));
    await sleep(1500);
    assert.equal(vscode.window.activeTextEditor, undefined);
    const real = vscode.window.showInformationMessage, said: string[] = [];
    (vscode.window as { showInformationMessage: unknown }).showInformationMessage = (m: string) => { said.push(m); return Promise.resolve(undefined); };
    try {
      await cmd('soundingline.find');
    } finally {
      (vscode.window as { showInformationMessage: unknown }).showInformationMessage = real;
    }
    assert.match(said.join(), /files over 50 MB are not supported/);
    assert.equal(probe.picker, undefined);
    return `openTextDocument says: ${err.replace(/file:\S+\//, '')}`;
  },
};

export async function run(): Promise<void> {
  probe = await vscode.extensions.getExtension('BrianOrtiz.soundingline-spike-phase1')!.activate();
  log(`VS Code ${vscode.version}`);
  let failed = 0;
  for (const [name, f] of Object.entries(tests)) {
    try { const note = await f(); log(`ok   ${name}${note ? `: ${note}` : ''}`); } catch (e) { failed++; log(`FAIL ${name}: ${(e as Error).message}`); if (probe.picker) probe.picker.hide(); await sleep(200); }
  }
  if (failed) throw new Error(`${failed} failed`);
}
