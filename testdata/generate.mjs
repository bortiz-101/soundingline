// Builds the benchmark fixtures in testdata/generated from pinned public sources.
// Usage: node testdata/generate.mjs   (needs network on the first run, and `tar`)
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

const here = import.meta.dirname;
const cache = path.join(here, '.downloads');
const out = path.join(here, 'generated');
const gh = 'https://github.com', raw = 'https://raw.githubusercontent.com';

// All sources are Apache-2.0. See SOURCES.md.
const sources = {
  'prom.yaml': [`${gh}/prometheus-operator/prometheus-operator/releases/download/v0.96.0/bundle.yaml`, 'c376a7be496538663958e2ac55ac726857f6b785384af9aa69f2bf4499b42be2'],
  'prom-old.yaml': [`${gh}/prometheus-operator/prometheus-operator/releases/download/v0.95.2/bundle.yaml`, '4bc269572c7b0a6849a6933eef2843bf2a0eaa6e55eb5d7b185efe1d2dc44335'],
  'cert.yaml': [`${gh}/cert-manager/cert-manager/releases/download/v1.22.0/cert-manager.yaml`, '31988d40b809e2a07393c3fbcb954601bc262fb50e2c6bfb394f8acf57a348fd'],
  'argo.yaml': [`${raw}/argoproj/argo-cd/v3.6.7/manifests/install.yaml`, 'd66136c93d0bb5af563e5dc784dfdf1276e13a2e2dbcd559454c84ebebcfbb04'],
  'istio.yaml': [`${raw}/istio/istio/1.32.2/manifests/charts/base/files/crd-all.gen.yaml`, 'c65d3908ee5eefea7cb5f3baad2622455fd7b483e920ee428500b44da73f2601'],
  'swagger.json': [`${raw}/kubernetes/kubernetes/v1.38.0/api/openapi-spec/swagger.json`, 'a5ffd0509edb2be823776fd0432bd480de8d0783038331a8087435c8ac1de66f'],
  'kps.tgz': [`${gh}/prometheus-community/helm-charts/releases/download/kube-prometheus-stack-96.9.6/kube-prometheus-stack-96.9.6.tgz`, '6ce65a31760ed2dc3cdf3e674afd8c8f3ce0f545f37cdb084338081217967464'],
};

fs.mkdirSync(cache, { recursive: true });
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const [name, [url, sha]] of Object.entries(sources)) {
  const file = path.join(cache, name);
  if (!fs.existsSync(file)) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  const got = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (got !== sha) throw new Error(`${name}: sha256 ${got}, expected ${sha}`);
}

const read = (n) => fs.readFileSync(path.join(cache, n), 'utf8');
const write = (n, s) => { fs.writeFileSync(path.join(out, n), s); console.log(n, fs.statSync(path.join(out, n)).size); };
const docsOf = (s) => s.split(/^---[^\S\n]*\n/m).filter((d) => /^kind:/m.test(d)).map((d) => (d.endsWith('\n') ? d : d + '\n'));
const join = (docs) => docs.map((d) => '---\n' + d).join('');
const take = (docs, bytes) => { const r = []; let n = 0; for (const d of docs) { if (n >= bytes) break; r.push(d); n += d.length + 4; } return r; };

const prom = docsOf(read('prom.yaml')), old = docsOf(read('prom-old.yaml'));
const argo = docsOf(read('argo.yaml')), cert = docsOf(read('cert.yaml')), istio = docsOf(read('istio.yaml'));

// 100 KB: ordinary workloads, no CRDs.
write('manifest-100k.yaml', join(take([...argo, ...cert, ...prom].filter((d) => !/^kind: CustomResourceDefinition/m.test(d)), 100_000)));
// 1 MB: cert-manager as published.
write('cert-manager-1m.yaml', read('cert.yaml'));
// 10 MB, many documents: five bundles in a row.
write('multi-10m.yaml', join(take([...prom, ...argo, ...cert, ...istio, ...old, ...old], 10_000_000)));
// 10 MB, one document: the Prometheus CRD with its `versions` item repeated under new names.
{
  const crd = prom.find((d) => /^ {2}name: prometheuses\.monitoring\.coreos\.com$/m.test(d));
  const start = crd.indexOf('\n  versions:\n') + '\n  versions:\n'.length;
  const rest = crd.slice(start);
  const endRel = rest.search(/^( ? ?[^ \n-])/m);
  const item = endRel < 0 ? rest : rest.slice(0, endRel), tail = endRel < 0 ? '' : rest.slice(endRel);
  let body = '';
  for (let i = 1; body.length < 10_000_000; i++) body += item.replace(/^ {4}name: \S+$/m, `    name: v${i}`);
  write('single-crd-10m.yaml', crd.slice(0, start) + body + tail);
}
// 50 MB JSON: the Kubernetes OpenAPI document repeated under numbered keys.
{
  const s = read('swagger.json').trim().replace(/\n/g, '\n  ');
  const parts = [];
  for (let n = 0; n < 50_000_000; n += s.length) parts.push(`  "copy${parts.length}": ${s}`);
  write('openapi-50m.json', '{\n' + parts.join(',\n') + '\n}\n');
}
// Raw Helm templates, concatenated and also as files.
{
  execFileSync('tar', ['-xzf', path.join(cache, 'kps.tgz'), '-C', out]);
  fs.renameSync(path.join(out, 'kube-prometheus-stack'), path.join(out, 'helm-chart'));
  const dir = path.join(out, 'helm-chart', 'templates');
  const files = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.yaml')).sort();
  write('helm-templates.yaml', files.map((f) => '---\n' + fs.readFileSync(path.join(dir, f), 'utf8').replace(/\n?$/, '\n')).join(''));
}
// Broken YAML: every third document of the 1 MB file is damaged in one of four ways.
{
  const hurt = [
    (d) => d.replace(/^( +)name: (.*)$/m, '$1name: "$2'),              // unclosed quote
    (d) => d.replace(/^metadata:$/m, 'metadata: {name: x, labels: ['), // unclosed flow
    (d) => d.replace(/^spec:$/m, 'spec: oops'),                        // scalar with children
    (d) => d.slice(0, Math.floor(d.length / 2)),                       // truncated
  ];
  write('broken-1m.yaml', join(cert.map((d, i) => (i % 3 === 1 ? hurt[Math.floor(i / 3) % 4](d).replace(/\n?$/, '\n') : d))));
}
// Unicode: descriptions replaced by CJK, emoji and combining marks; CRLF line ends and a BOM.
{
  const words = ['設定ファイル', '🚀🧭', 'déjà', '配置', 'клиент', '👩‍💻', 'é', 'plain'];
  let k = 0;
  const s = read('cert.yaml').replace(/^( *)(description: )(?![|>])(\S.*)$/gm, (_, i, d) => `${i}${d}${Array.from({ length: 12 }, () => words[k++ % words.length]).join(' ')}`)
    .replace(/^( *)app\.kubernetes\.io\/name:/gm, '$1"アプリ🚀/name":');
  write('unicode-1m.yaml', '\uFEFF' + s.replace(/\n/g, '\r\n'));
}
// 10,000 files, 100 MB in total: real documents, cycled, with the first name made unique.
{
  const pool = [...argo, ...cert, ...istio, ...prom].filter((d) => d.length < 120_000).sort((a, b) => a.length - b.length);
  const small = pool.filter((d) => d.length < 8_000), large = pool.filter((d) => d.length >= 8_000);
  const root = path.join(out, 'workspace');
  let total = 0;
  for (let i = 0; i < 10_000; i++) {
    // Pick from whichever side brings the running mean back to 10 KB.
    const d = (total < i * 10_000 ? large : small)[(i * 7919) % (total < i * 10_000 ? large.length : small.length)];
    const text = d.replace(/^( {2}name: )(\S+)$/m, `$1$2-${i}`);
    const dir = path.join(root, `team-${i % 100}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `manifest-${i}.yaml`), text);
    total += Buffer.byteLength(text);
  }
  console.log('workspace/', total, 'bytes in 10000 files; pool', small.length, 'small', large.length, 'large');
}
