/**
 * Builds the test fixtures in `test/fixtures/generated`.
 *
 * Usage: `npm run fixtures`
 *
 * The first run downloads the source files, so it needs a network connection. Every source has a
 * fixed version and a SHA-256 hash, so the output is always the same. The script also needs `tar`.
 * See `SOURCES.md` for the origin and license of each source.
 *
 * @module
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

const downloadsFolder = path.join(import.meta.dirname, '.downloads');
const outputFolder = path.join(import.meta.dirname, 'generated');
const github = 'https://github.com';
const githubRaw = 'https://raw.githubusercontent.com';

const sources = [
  {
    fileName: 'prom.yaml',
    url: `${github}/prometheus-operator/prometheus-operator/releases/download/v0.96.0/bundle.yaml`,
    sha256: 'c376a7be496538663958e2ac55ac726857f6b785384af9aa69f2bf4499b42be2',
  },
  {
    fileName: 'prom-old.yaml',
    url: `${github}/prometheus-operator/prometheus-operator/releases/download/v0.95.2/bundle.yaml`,
    sha256: '4bc269572c7b0a6849a6933eef2843bf2a0eaa6e55eb5d7b185efe1d2dc44335',
  },
  {
    fileName: 'cert.yaml',
    url: `${github}/cert-manager/cert-manager/releases/download/v1.22.0/cert-manager.yaml`,
    sha256: '31988d40b809e2a07393c3fbcb954601bc262fb50e2c6bfb394f8acf57a348fd',
  },
  {
    fileName: 'argo.yaml',
    url: `${githubRaw}/argoproj/argo-cd/v3.6.7/manifests/install.yaml`,
    sha256: 'd66136c93d0bb5af563e5dc784dfdf1276e13a2e2dbcd559454c84ebebcfbb04',
  },
  {
    fileName: 'istio.yaml',
    url: `${githubRaw}/istio/istio/1.32.2/manifests/charts/base/files/crd-all.gen.yaml`,
    sha256: 'c65d3908ee5eefea7cb5f3baad2622455fd7b483e920ee428500b44da73f2601',
  },
  {
    fileName: 'swagger.json',
    url: `${githubRaw}/kubernetes/kubernetes/v1.38.0/api/openapi-spec/swagger.json`,
    sha256: 'a5ffd0509edb2be823776fd0432bd480de8d0783038331a8087435c8ac1de66f',
  },
  {
    fileName: 'kps.tgz',
    url: `${github}/prometheus-community/helm-charts/releases/download/kube-prometheus-stack-96.9.6/kube-prometheus-stack-96.9.6.tgz`,
    sha256: '6ce65a31760ed2dc3cdf3e674afd8c8f3ce0f545f37cdb084338081217967464',
  },
  {
    fileName: 'yaml-test-suite.tgz',
    url: 'https://codeload.github.com/yaml/yaml-test-suite/tar.gz/refs/tags/data-2022-01-17',
    sha256: 'ccae49c1d010d27c20d315969a97752f95b14642fc1e73755db4eb2df4bb0256',
  },
];

/** Downloads a source unless it is already there, then checks its hash. */
async function downloadSource({ fileName, url, sha256 }: (typeof sources)[number]): Promise<void> {
  const file = path.join(downloadsFolder, fileName);
  if (!fs.existsSync(file)) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: ${response.status}`);
    fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
  }
  const actual = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (actual !== sha256) throw new Error(`${fileName}: the SHA-256 hash is ${actual}, but ${sha256} was expected`);
}

function readSource(fileName: string): string {
  return fs.readFileSync(path.join(downloadsFolder, fileName), 'utf8');
}

/**
 * Extracts a downloaded archive into a folder.
 *
 * The path of the archive is relative, because some versions of `tar` read the `C:` in a Windows
 * path as the name of another computer.
 *
 * @param options - More options for `tar`.
 */
function extractSource(fileName: string, folder: string, ...options: string[]): void {
  const archive = path.relative(folder, path.join(downloadsFolder, fileName)).replaceAll('\\', '/');
  execFileSync('tar', [...options, '-xzf', archive], { cwd: folder });
}

function writeFixture(fileName: string, text: string): void {
  fs.writeFileSync(path.join(outputFolder, fileName), text);
  console.log(fileName, Buffer.byteLength(text));
}

/** Splits a YAML source into its documents. Leaves out documents without a `kind`. */
function readDocuments(fileName: string): string[] {
  return readSource(fileName)
    .split(/^---[^\S\n]*\n/m)
    .filter((document) => /^kind:/m.test(document))
    .map(endWithNewline);
}

const endWithNewline = (text: string): string => text.replace(/\n?$/, '\n');

const joinDocuments = (documents: string[]): string => documents.map((document) => `---\n${document}`).join('');

/** Returns documents from the start of the list until they reach the given size. */
function takeDocuments(documents: string[], minimumSize: number): string[] {
  let size = 0;
  return documents.filter((document) => {
    if (size >= minimumSize) return false;
    size += document.length + 4; // The separator takes 4 bytes.
    return true;
  });
}

/** Workloads such as Deployments and Services, without the much larger custom resource definitions. */
function writeSmallManifest(): void {
  const workloads = [...argo, ...certManager, ...prometheus].filter((document) => !/^kind: CustomResourceDefinition/m.test(document));
  writeFixture('manifest-100k.yaml', joinDocuments(takeDocuments(workloads, 100_000)));
}

function writeMultiDocumentFile(): void {
  const documents = [...prometheus, ...argo, ...certManager, ...istio, ...oldPrometheus, ...oldPrometheus];
  writeFixture('multi-10m.yaml', joinDocuments(takeDocuments(documents, 10_000_000)));
}

/** One very large document. Repeats the only version of the Prometheus definition under new names. */
function writeSingleDocumentFile(): void {
  const definition = prometheus.find((document) => /^ {2}name: prometheuses\.monitoring\.coreos\.com$/m.test(document))!;
  const versionsKey = '\n  versions:\n';
  const versionStart = definition.indexOf(versionsKey) + versionsKey.length;
  const version = definition.slice(versionStart);
  let versions = '';
  for (let i = 1; versions.length < 10_000_000; i++) versions += version.replace(/^ {4}name: \S+$/m, `    name: v${i}`);
  writeFixture('single-crd-10m.yaml', definition.slice(0, versionStart) + versions);
}

/** The Kubernetes API description, repeated under numbered keys. */
function writeLargeJson(): void {
  const description = readSource('swagger.json').trim().replace(/\n/g, '\n  ');
  const entries: string[] = [];
  for (let size = 0; size < 50_000_000; size += description.length) entries.push(`  "copy${entries.length}": ${description}`);
  writeFixture('openapi-50m.json', `{\n${entries.join(',\n')}\n}\n`);
}

/** The templates of a Helm chart, both as separate files and joined into one. */
function writeHelmTemplates(): void {
  extractSource('kps.tgz', outputFolder);
  fs.renameSync(path.join(outputFolder, 'kube-prometheus-stack'), path.join(outputFolder, 'helm-chart'));
  const templatesFolder = path.join(outputFolder, 'helm-chart', 'templates');
  const templates = fs.readdirSync(templatesFolder, { recursive: true, encoding: 'utf8' })
    .filter((fileName) => fileName.endsWith('.yaml'))
    .sort()
    .map((fileName) => endWithNewline(fs.readFileSync(path.join(templatesFolder, fileName), 'utf8')));
  writeFixture('helm-templates.yaml', joinDocuments(templates));
}

/** The official tests for YAML parsers. Each folder holds one test. */
function writeYamlTestSuite(): void {
  const folder = path.join(outputFolder, 'yaml-test-suite');
  fs.mkdirSync(folder);
  // The excluded folders contain only links to the same tests. Windows cannot always create links.
  extractSource('yaml-test-suite.tgz', folder, '--strip-components=1', '--exclude=*/name', '--exclude=*/tags');
}

/** Damages every third document in one of four ways. The other documents stay valid. */
function writeBrokenFile(): void {
  const leaveQuoteOpen = (document: string) => document.replace(/^( +)name: (.*)$/m, '$1name: "$2');
  const leaveBracketsOpen = (document: string) => document.replace(/^metadata:$/m, 'metadata: {name: x, labels: [');
  const addValueToMapping = (document: string) => document.replace(/^spec:$/m, 'spec: oops');
  const cutInHalf = (document: string) => document.slice(0, Math.floor(document.length / 2));
  const damages = [leaveQuoteOpen, leaveBracketsOpen, addValueToMapping, cutInHalf];
  writeFixture('broken-1m.yaml', joinDocuments(certManager.map((document, i) => (
    i % 3 === 1 ? endWithNewline(damages[Math.floor(i / 3) % damages.length](document)) : document
  ))));
}

/** Descriptions in many scripts, with emoji. Uses Windows line endings and a byte order mark. */
function writeUnicodeFile(): void {
  const words = ['設定ファイル', '🚀🧭', 'déjà', '配置', 'клиент', '👩‍💻', 'é', 'plain'];
  let wordCount = 0;
  const createDescription = () => Array.from({ length: 12 }, () => words[wordCount++ % words.length]).join(' ');
  const text = readSource('cert.yaml')
    .replace(/^( *description: )(?![|>])\S.*$/gm, (_, key) => key + createDescription())
    .replace(/^( *)app\.kubernetes\.io\/name:/gm, '$1"アプリ🚀/name":')
    .replace(/\n/g, '\r\n');
  writeFixture('unicode-1m.yaml', `\uFEFF${text}`);
}

/** 10,000 files with 100 MB in total. Repeats real documents and gives each one a unique name. */
function writeWorkspace(): void {
  const documents = [...argo, ...certManager, ...istio, ...prometheus]
    .filter((document) => document.length < 120_000)
    .sort((a, b) => a.length - b.length);
  const smallDocuments = documents.filter((document) => document.length < 8_000);
  const largeDocuments = documents.filter((document) => document.length >= 8_000);
  let totalSize = 0;
  for (let i = 0; i < 10_000; i++) {
    // Add a large document whenever the average falls below 10 KB.
    const candidates = totalSize < i * 10_000 ? largeDocuments : smallDocuments;
    const document = candidates[(i * 7919) % candidates.length];
    const text = document.replace(/^( {2}name: )(\S+)$/m, `$1$2-${i}`);
    const folder = path.join(outputFolder, 'workspace', `team-${i % 100}`);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, `manifest-${i}.yaml`), text);
    totalSize += Buffer.byteLength(text);
  }
  console.log('workspace', totalSize);
}

fs.mkdirSync(downloadsFolder, { recursive: true });
await Promise.all(sources.map(downloadSource));
fs.rmSync(outputFolder, { recursive: true, force: true });
fs.mkdirSync(outputFolder);

const prometheus = readDocuments('prom.yaml');
const oldPrometheus = readDocuments('prom-old.yaml');
const certManager = readDocuments('cert.yaml');
const argo = readDocuments('argo.yaml');
const istio = readDocuments('istio.yaml');

writeSmallManifest();
writeFixture('cert-manager-1m.yaml', readSource('cert.yaml'));
writeMultiDocumentFile();
writeSingleDocumentFile();
writeLargeJson();
writeHelmTemplates();
writeYamlTestSuite();
writeBrokenFile();
writeUnicodeFile();
writeWorkspace();
fs.copyFileSync(path.join(import.meta.dirname, 'torture.yaml'), path.join(outputFolder, 'torture.yaml'));
