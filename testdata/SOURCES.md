# Test fixtures

`node testdata/generate.mjs` downloads the pinned sources below, checks their SHA-256 and writes `testdata/generated/` (about 200 MB, not committed). Hashes are in the script.

| Source | Version | License | Used for |
| --- | --- | --- | --- |
| [prometheus-operator](https://github.com/prometheus-operator/prometheus-operator) `bundle.yaml` | v0.96.0, v0.95.2 | Apache-2.0 | 10 MB files, workspace |
| [cert-manager](https://github.com/cert-manager/cert-manager) `cert-manager.yaml` | v1.22.0 | Apache-2.0 | 1 MB, broken, Unicode, 10 MB multi-document, workspace |
| [Argo CD](https://github.com/argoproj/argo-cd) `manifests/install.yaml` | v3.6.7 | Apache-2.0 | 100 KB manifest, 10 MB multi-document, workspace |
| [Istio](https://github.com/istio/istio) `crd-all.gen.yaml` | 1.32.2 | Apache-2.0 | 10 MB multi-document, workspace |
| [Kubernetes](https://github.com/kubernetes/kubernetes) `swagger.json` | v1.38.0 | Apache-2.0 | 50 MB JSON |
| [kube-prometheus-stack](https://github.com/prometheus-community/helm-charts) chart | 96.9.6 | Apache-2.0 | Raw Helm templates |
| `torture.yaml` | in this repository | Apache-2.0 | Quoted keys, flow collections, multi-line text, block scalars, anchors |

Some files are derived, not published as they are:

- `single-crd-10m.yaml` repeats one `versions` item of the Prometheus CRD. A real cluster would reject a CRD this large.
- `openapi-50m.json` repeats the OpenAPI document under numbered keys.
- `broken-1m.yaml` damages every third document: unclosed quote, unclosed flow collection, scalar with children, truncation.
- `unicode-1m.yaml` replaces descriptions with CJK, Cyrillic, emoji and combining marks, and uses CRLF and a BOM.
- `workspace/` cycles 124 real documents into 10,000 files with unique names, 100 MB in total. Contents repeat, so it says nothing about compression or caching of distinct content.
