// Phase 0 benchmark. Run it with VS Code's own runtime, which is what an extension host uses:
//   ELECTRON_RUN_AS_NODE=1 /usr/share/code/code bench.ts [repeats] [case filter, a regex] [output name]
// Every scenario runs in a fresh host process per repeat. Results: ../results/raw/*.json and a table on stdout.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, release } from 'node:os';
import { join } from 'node:path';
import { hwm, impls, type Client } from './client.ts';

const dir = join(import.meta.dirname, '../../../testdata/generated');
const now = () => performance.now();
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const mix = ['replicas', 'spec.template.spec.containers.image', 'spec.template.**.image', 'labels."app.kubernetes.io/name"', 'image: nginx', '@Deployment spec.**.image', 'e', 'description: the'];
type Out = Record<string, number[]>;

const load = (f: string) => readFileSync(join(dir, f), 'utf8').replace(/^\uFEFF/, '');
/** Longest time the host's event loop was blocked while f ran. */
async function blocked(f: () => Promise<unknown>): Promise<number> {
  // A spinning setImmediate loop: perf_hooks.monitorEventLoopDelay missed long blocks in this runtime.
  let max = 0, last = now(), on = true;
  const tick = () => { const t = now(); max = Math.max(max, t - last); last = t; if (on) setImmediate(tick); };
  tick();
  await sleep(5);
  max = 0;
  await f();
  await new Promise((ok) => setImmediate(() => setImmediate(ok)));
  on = false;
  return max;
}

const scenarios: Record<string, (make: () => Client, file: string) => Promise<Out>> = {
  /** Spawn, open and answer one query, including engine start. */
  async start(make, file) {
    const text = load(file);
    const t = now();
    const c = make();
    await c.ready;
    const ready = now() - t;
    const o = c.open('d', 1, text, file.endsWith('.json'));
    await c.search('d', 1, 'replicas', true).result;
    const first = now() - t;
    await o.result;
    await c.close();
    return { ready, first } as unknown as Out;
  },

  async file(make, file) {
    const text = load(file), json = file.endsWith('.json');
    const lines = text.split('\n').length;
    const c = make();
    await c.ready;
    const out: Out = { open: [], openWarm: [], scanWarm: [], block: [], query: [], edit: [], typing: [] };
    out.block.push(await blocked(async () => {
      const t = now();
      await c.open('d', 1, text, json).result;
      out.open.push(now() - t);
    }));
    for (let i = 0; i < 5; i++) {
      const t = now();
      const r = await c.open('d', 1, text, json).result;
      out.openWarm.push(now() - t);
      out.scanWarm.push(r.scanMs!);
    }
    for (let i = 0; i < 80; i++) {
      const t = now();
      await c.search('d', 1, mix[i % mix.length], true).result;
      out.query.push(now() - t);
    }
    // Edit, then ask for a result that includes the edit.
    let v = 1;
    for (let i = 0; i < 15; i++) {
      const line = Math.floor(lines / 2) + i;
      const t = now();
      c.change('d', ++v, [{ startLine: line, startChar: 0, endLine: line, endChar: 0, text: '#' }]);
      await c.search('d', v, 'replicas', true).result;
      out.edit.push(now() - t);
    }
    if (text.length < 5e6) { await c.close(); return out; }
    // Typing: an edit every 50 ms, each followed by a query on whatever index is ready.
    const pending: Promise<void>[] = [];
    out.blockTyping = [await blocked(async () => {
      for (let i = 0; i < 30; i++) {
        c.change('d', ++v, [{ startLine: 20, startChar: 0, endLine: 20, endChar: 0, text: '#' }]);
        await sleep(5);
        const t = now();
        pending.push(c.search('d', v, mix[i % 6], false).result.then(() => { out.typing.push(now() - t); }));
        await sleep(45);
      }
      await Promise.all(pending);
    })];
    await c.close();
    return out;
  },

  /** Peak memory of host plus engine after open, edits and queries. Subtract the `none` run. */
  async memory(make, file) {
    const text = load(file), json = file.endsWith('.json');
    if (process.argv[4] === 'none') return { peak: [hwm('self')] };
    const c = make();
    await c.ready;
    await c.open('d', 1, text, json).result;
    for (let v = 2; v < 22; v++) {
      c.change('d', v, [{ startLine: 20, startChar: 0, endLine: 20, endChar: 0, text: '#' }]);
      await c.search('d', v, mix[v % mix.length], true).result;
    }
    const peak = hwm('self') + c.peak();
    await c.close();
    return { peak: [peak] };
  },

  async cancel(make, file) {
    const text = load(file), json = file.endsWith('.json');
    const c = make();
    await c.ready;
    const out: Out = { cancel: [], late: [] };
    for (let i = 0; i < 5; i++) {
      const o = c.open('d', 1, text, json);
      // Wait until the engine has the text and is scanning.
      await sleep(60);
      const t = now();
      c.cancel(o.id);
      const r = await o.result;
      (r.cancelled ? out.cancel : out.late).push(now() - t);
    }
    await c.close();
    return out;
  },

  async workspace(make) {
    const root = join(dir, 'workspace');
    const paths = readdirSync(root, { recursive: true }).map(String).filter((p) => p.endsWith('.yaml')).sort();
    if (process.argv[4] === 'none') return { peak: [hwm('self')] };
    const c = make();
    await c.ready;
    const out: Out = { index: [], indexWarm: [], query: [], block: [], cancel: [], late: [] };
    let records;
    out.block.push(await blocked(async () => {
      const t = now();
      records = (await c.wsIndex(paths).result).records;
      out.index.push(now() - t);
    }));
    for (let i = 0; i < 40; i++) {
      const t = now();
      await c.wsSearch(mix[i % mix.length]).result;
      out.query.push(now() - t);
    }
    out.peak = [hwm('self') + c.peak()];
    out.records = [records!];
    for (let i = 0; i < 3; i++) {
      const o = c.wsIndex(paths);
      await sleep(20);
      const t = now();
      c.cancel(o.id);
      const r = await o.result;
      (r.cancelled ? out.cancel : out.late).push(now() - t);
    }
    const t = now();
    await c.wsIndex(paths).result;
    out.indexWarm.push(now() - t);
    await c.close();
    return out;
  },
};

if (process.argv[2] === 'run') {
  const [, , , impl, scenario, file] = process.argv;
  const root = scenario === 'workspace' ? join(dir, 'workspace') : dir;
  process.argv[4] = impl; // read by the scenarios that have a `none` baseline
  const r = await scenarios[scenario](() => impls[impl](root), file);
  process.stdout.write(JSON.stringify(r));
} else {
  const repeats = Number(process.argv[2] ?? 5);
  const plan: [string, string, string[]][] = [
    ['start', 'manifest-100k.yaml', ['go', 'ts-1', 'ts-2']],
    ['start', 'multi-10m.yaml', ['go', 'ts-1', 'ts-2']],
    ...['manifest-100k.yaml', 'cert-manager-1m.yaml', 'unicode-1m.yaml', 'broken-1m.yaml', 'helm-templates.yaml', 'multi-10m.yaml', 'single-crd-10m.yaml', 'openapi-50m.json']
      .map((f): [string, string, string[]] => ['file', f, /10m|50m/.test(f) ? ['go', 'go-json', 'ts-1', 'ts-2'] : ['go', 'ts-1']]),
    ...['multi-10m.yaml', 'openapi-50m.json'].map((f): [string, string, string[]] => ['memory', f, ['none', 'go', 'ts-1', 'ts-2']]),
    ['cancel', 'openapi-50m.json', ['go', 'ts-1', 'ts-2']],
    ['workspace', 'workspace', ['none', 'go-1', 'go-4', 'go', 'ts-1', 'ts-4', 'ts-8']],
  ];
  const filter = new RegExp(process.argv[3] ?? '');
  for (let i = plan.length - 1; i >= 0; i--) if (!filter.test(`${plan[i][0]} ${plan[i][1]}`)) plan.splice(i, 1);
  const results: Record<string, Out> = {};
  for (let k = 0; k < repeats; k++) {
    for (const [scenario, file, names] of plan) {
      // Rotate the order so that drift does not favor one side.
      for (let i = 0; i < names.length; i++) {
        const impl = names[(i + k) % names.length];
        const r = JSON.parse(execFileSync(process.execPath, [import.meta.filename, 'run', impl, scenario, file], { encoding: 'utf8', maxBuffer: 1 << 28 })) as Out;
        const all = (results[`${scenario} ${file} ${impl}`] ??= {});
        for (const [m, v] of Object.entries(r)) (all[m] ??= []).push(...[v].flat());
      }
    }
    process.stderr.write(`repeat ${k + 1}/${repeats}\n`);
  }
  const raw = join(import.meta.dirname, '../results/raw');
  mkdirSync(raw, { recursive: true });
  writeFileSync(join(raw, `${process.argv[4] ?? 'bench'}.json`), JSON.stringify(results));
  const pct = (v: number[], p: number) => { const s = [...v].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]; };
  const f = (x: number) => (x >= 100 ? x.toFixed(0) : x.toFixed(1));
  console.log(`${cpus()[0].model}, Linux ${release()}, Node ${process.versions.node}, V8 ${process.versions.v8}, Electron ${process.versions.electron ?? '-'}, ${repeats} repeats, ${new Date().toISOString()}`);
  console.log('times in ms as median / P95 (count); memory in MB, median, baseline host process subtracted\n');
  for (const [scenario, file, names] of plan) {
    const cols = names.filter((n) => n !== 'none');
    console.log(`### ${scenario}: ${file}\n\n| | ${cols.join(' | ')} |\n|${' --- |'.repeat(cols.length + 1)}`);
    const metrics = Object.keys(results[`${scenario} ${file} ${cols[0]}`]);
    const base = results[`${scenario} ${file} none`]?.peak;
    for (const m of metrics) {
      const cells = cols.map((n) => {
        const v = results[`${scenario} ${file} ${n}`][m];
        if (!v?.length) return '-';
        if (m === 'peak') return f((pct(v, 0.5) - pct(base!, 0.5)) / 1e6);
        if (m === 'records') return String(v[0]);
        return `${f(pct(v, 0.5))} / ${f(pct(v, 0.95))} (${v.length})`;
      });
      console.log(`| ${m} | ${cells.join(' | ')} |`);
    }
    console.log();
  }
}
