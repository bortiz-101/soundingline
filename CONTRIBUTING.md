# Contributing

## Set up

You need VS Code and Node.js 22.18 or later. The scripts are written in TypeScript, which older versions cannot run directly.

```bash
npm ci --ignore-scripts
npm run fixtures
```

The second command downloads public manifests and builds about 200 MB of test files. See [SOURCES.md](test/fixtures/SOURCES.md).

## Try your changes

Open the repository in VS Code and press F5. This builds the extension and opens a second window with the test files. A good file to start with is `generated/multi-10m.yaml`.

You can also start it from a terminal on your own computer. The `code` command in a remote terminal cannot open a development window.

```bash
npm run build
code --extensionDevelopmentPath="$PWD" test/fixtures/generated
```

## Check your changes

| Command | What it does |
| --- | --- |
| `npm run typecheck` | Checks the types |
| `npm run lint` | Finds common mistakes |
| `npm run check-imports` | Checks that the extension only uses the modules it is allowed to |
| `npm run test:engine` | Tests the scanner and the queries |
| `npm run test:integration` | Tests the extension in your installed copy of VS Code |
| `npm test` | Runs both sets of tests |
| `npm run fuzz` | Feeds damaged files to the search engine for 30 seconds |
| `npm run bench` | Measures the search engine on a 10 MB file |

The integration tests use a temporary profile and open no window. They look for VS Code at `/usr/share/code/code`. Set the `VSCODE` environment variable if yours is somewhere else.

## Find your way around

| Path | Contents |
| --- | --- |
| `src/extension.ts` | Registers the command |
| `src/keyFinder.ts` | The list, the preview and the messages to the user |
| `src/searchClient.ts` | Starts the two worker threads and sends requests to them |
| `src/engine/messages.ts` | The messages between the extension and the workers |
| `src/engine/indexWorker.ts` | Worker thread that indexes documents |
| `src/engine/queryWorker.ts` | Worker thread that keeps the indexes and answers searches |
| `src/engine/indexStore.ts` | Limits the memory that indexes use |
| `src/engine/scan.ts` | Turns text into a list of keys |
| `src/engine/query.ts` | Reads a query and finds the keys that match |
| `test/engine/`, `test/integration/` | Tests without and with VS Code |
| `test/fixtures/` | Test files and the script that builds them |
| `scripts/` | Checks of the source code |
| `benchmarks/` | Performance measurements |

Files in `src/engine/` do not import `vscode`, so they can be tested without it.
