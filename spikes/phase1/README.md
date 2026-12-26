# Phase 1: search with live preview

This is a prototype of the search command. It was built to find out whether searching this way is useful. It uses the scanner from phase 0.

This is experimental code. Do not import it from the product.

## Try it

You need Node.js 22 or later to build the prototype. Run these commands from the root of the repository, in a terminal on your own computer. The `code` command in a remote terminal cannot open a development window.

```bash
(cd spikes/phase1 && npm ci --ignore-scripts && npm run build)
code --extensionDevelopmentPath="$PWD/spikes/phase1" testdata/generated
```

1. Open `multi-10m.yaml`.
2. Open the Command Palette and run **Soundingline: Find Key in Current File**.
3. Type a query, such as `replicas`, `containers.image`, `image: argo` or `@Deployment spec.**.image`.

Each row shows the key, then its parent path, the Kubernetes resource and the line number.

| Key | Action |
| --- | --- |
| Up, Down | Shows the result in the editor without moving the cursor |
| Enter | Moves the cursor to the result |
| Escape | Returns to the original cursor and scroll position |

## Limits

- Files over 50 MB are not supported.
- Every edit indexes the whole file again.
- Results are in file order.
- A search cannot be cancelled, and paths cannot be copied.

## Test it

Create the fixtures with `node testdata/generate.mjs`, then run `npm test` in this folder. The tests run in your installed copy of VS Code, without a window and with a temporary profile.

VS Code does not tell extensions which letters it highlights in the list, so check that yourself.
