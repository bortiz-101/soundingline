# Test fixtures

Run `npm run fixtures` to create the fixtures in `test/fixtures/generated/`. The script downloads the sources below and checks their SHA-256 hashes, which are listed in the script. The fixtures take about 200 MB and are not committed.

| Source | Version | License | Used for |
| --- | --- | --- | --- |
| [prometheus-operator](https://github.com/prometheus-operator/prometheus-operator) `bundle.yaml` | v0.96.0, v0.95.2 | Apache-2.0 | 10 MB files, workspace |
| [cert-manager](https://github.com/cert-manager/cert-manager) `cert-manager.yaml` | v1.22.0 | Apache-2.0 | 1 MB, broken, Unicode, 10 MB multi-document, workspace |
| [Argo CD](https://github.com/argoproj/argo-cd) `manifests/install.yaml` | v3.6.7 | Apache-2.0 | 100 KB manifest, 10 MB multi-document, workspace |
| [Istio](https://github.com/istio/istio) `crd-all.gen.yaml` | 1.32.2 | Apache-2.0 | 10 MB multi-document, workspace |
| [Kubernetes](https://github.com/kubernetes/kubernetes) `swagger.json` | v1.38.0 | Apache-2.0 | 50 MB JSON |
| [kube-prometheus-stack](https://github.com/prometheus-community/helm-charts) chart | 96.9.6 | Apache-2.0 | Raw Helm templates |
| [YAML test suite](https://github.com/yaml/yaml-test-suite) | data-2022-01-17 | MIT | Tests for unusual YAML syntax |
| `torture.yaml` | in this repository | Apache-2.0 | Quoted keys, flow collections, multi-line text, block scalars, anchors |

Some fixtures are not the published files. The script creates them as follows:

- `single-crd-10m.yaml` repeats one `versions` item of the Prometheus custom resource definition. A real cluster would reject a definition this large.
- `openapi-50m.json` repeats the Kubernetes API description under numbered keys.
- `broken-1m.yaml` damages every third document. It leaves a quote or a bracket open, adds a value to a mapping, or cuts the document in half.
- `unicode-1m.yaml` replaces descriptions with text in several scripts and emoji. It uses Windows line endings and a byte order mark.
- `workspace/` contains 10,000 files with a total size of 100 MB. It repeats 124 real documents and gives each one a unique name.
