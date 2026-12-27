# Soundingline

Structural search for YAML and JSON files in VS Code. It is in development and not released yet.

## Try it

You need Node.js 22 or later to build the extension. Run these commands from the root of the repository, in a terminal on your own computer. The `code` command in a remote terminal cannot open a development window.

```bash
npm ci --ignore-scripts && npm run fixtures && npm run build
code --extensionDevelopmentPath="$PWD" test/fixtures/generated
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

Create the fixtures with `npm run fixtures`, then run `npm test`. The tests run in your installed copy of VS Code, without a window and with a temporary profile.

VS Code does not tell extensions which letters it highlights in the list, so check that yourself.
