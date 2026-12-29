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

/** Real manifests from several projects, joined until the file has 10 MB. */
function writeMultiDocumentFile(): void {
  let text = '';
  for (const document of [...prometheus, ...argo, ...certManager, ...istio, ...oldPrometheus, ...oldPrometheus]) {
    if (text.length < 10_000_000) text += `---\n${document}`;
  }
  writeFixture('multi-10m.yaml', text);
}

/** The templates of a Helm chart, joined into one file. */
function writeHelmTemplates(): void {
  extractSource('kps.tgz', outputFolder);
  const templatesFolder = path.join(outputFolder, 'kube-prometheus-stack/templates');
  const templates = fs.readdirSync(templatesFolder, { recursive: true, encoding: 'utf8' })
    .filter((fileName) => fileName.endsWith('.yaml'))
    .sort()
    .map((fileName) => `---\n${endWithNewline(fs.readFileSync(path.join(templatesFolder, fileName), 'utf8'))}`);
  writeFixture('helm-templates.yaml', templates.join(''));
}

/** The official tests for YAML parsers. Each folder holds one test. */
function writeYamlTestSuite(): void {
  const folder = path.join(outputFolder, 'yaml-test-suite');
  fs.mkdirSync(folder);
  // The excluded folders contain only links to the same tests. Windows cannot always create links.
  extractSource('yaml-test-suite.tgz', folder, '--strip-components=1', '--exclude=*/name', '--exclude=*/tags');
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

fs.mkdirSync(downloadsFolder, { recursive: true });
await Promise.all(sources.map(downloadSource));
fs.rmSync(outputFolder, { recursive: true, force: true });
fs.mkdirSync(outputFolder);

const prometheus = readDocuments('prom.yaml');
const oldPrometheus = readDocuments('prom-old.yaml');
const certManager = readDocuments('cert.yaml');
const argo = readDocuments('argo.yaml');
const istio = readDocuments('istio.yaml');

writeFixture('cert-manager-1m.yaml', readSource('cert.yaml'));
writeMultiDocumentFile();
writeHelmTemplates();
writeYamlTestSuite();
writeUnicodeFile();
