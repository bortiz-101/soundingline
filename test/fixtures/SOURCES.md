# Test fixtures

Run `npm run fixtures` to create the fixtures in `test/fixtures/generated/`. The script downloads the sources below and checks their SHA-256 hashes, which are listed in the script. The fixtures are not committed.

| Source | Version | License | Used for |
| --- | --- | --- | --- |
| [prometheus-operator](https://github.com/prometheus-operator/prometheus-operator) `bundle.yaml` | v0.96.0, v0.95.2 | Apache-2.0 | 10 MB file |
| [cert-manager](https://github.com/cert-manager/cert-manager) `cert-manager.yaml` | v1.22.0 | Apache-2.0 | 1 MB, Unicode and 10 MB files |
| [Argo CD](https://github.com/argoproj/argo-cd) `manifests/install.yaml` | v3.6.7 | Apache-2.0 | 10 MB file |
| [Istio](https://github.com/istio/istio) `crd-all.gen.yaml` | 1.32.2 | Apache-2.0 | 10 MB file |
| [kube-prometheus-stack](https://github.com/prometheus-community/helm-charts) chart | 96.9.6 | Apache-2.0 | Raw Helm templates |
| [YAML test suite](https://github.com/yaml/yaml-test-suite) | data-2022-01-17 | MIT | Tests for unusual YAML syntax |
| `torture.yaml` | in this repository | Apache-2.0 | Quoted keys, flow collections, multi-line text, block scalars, anchors |

The script changes some of these files:

- `multi-10m.yaml` joins the manifests of several projects into one file.
- `helm-templates.yaml` joins all templates of the chart into one file.
- `unicode-1m.yaml` replaces descriptions with text in several scripts and emoji. It uses Windows line endings and a byte order mark.
