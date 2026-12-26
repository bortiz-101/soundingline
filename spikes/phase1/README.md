# Phase 1 spike: Quick Pick with live preview

Throwaway code built on the phase 0 scanner. The gate question is whether the owner finds the interaction useful.

Try it from the repository root (build first with Node.js 22+):

```bash
(cd spikes/phase1 && npm ci --ignore-scripts && npm run build)
code --extensionDevelopmentPath="$PWD/spikes/phase1" testdata/generated
```

Open a file and run **Soundingline: Find Key in Current File** from the Command Palette. Good queries for `multi-10m.yaml`: `replicas`, `containers.image`, `image: argo`, `@Deployment spec.**.image`, `labels."app.kubernetes.io/name"`.

- Arrow keys preview a result without moving the cursor. Enter goes there. Escape restores the cursor and scroll position.
- Each row shows the key first, then its parent path, the resource, and the line.
- Files over 50 MB are refused with a message.

`npm test` runs the tests in the installed VS Code, headless and with a temporary profile. It needs `testdata/generated`.

Known gaps, on purpose: one worker, a full re-index on every edit, no cancellation, no ranking (file order), no copy path. How VS Code highlights matching letters in labels cannot be read through its API, so check it by eye.
