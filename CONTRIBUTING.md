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
| `npm run test:integration` | Tests the extension in VS Code |
| `npm test` | Runs both sets of tests |
| `npm run fuzz` | Feeds damaged files to the search engine for 30 seconds |
| `npm run package` | Builds `soundingline.vsix`, the package that users install |
| `npm run bench` | Measures the search engine on a 10 MB file |
| `npm run bench:edits` | Measures edits and cancellation. Run `npm run build` first. |

The integration tests download VS Code once and use a temporary profile, so they do not change your settings. On Windows and macOS, a window opens during the tests.

| To test | Run |
| --- | --- |
| An installed copy of VS Code | `VSCODE=/usr/share/code/code npm run test:integration` |
| A specific version | `VSCODE_VERSION=1.100.0 npm run test:integration` |
| The package instead of the source code | `npm run package`, then `npm run test:integration -- soundingline.vsix` |

Every pull request builds the package once and tests it on Linux, Windows and macOS, and in the oldest supported version of VS Code. The engine tests also run on Alpine Linux. See `.github/workflows/ci.yml`.

## Find your way around

| Path | Contents |
| --- | --- |
| `src/extension.ts` | Registers the command |
| `src/keyFinder.ts` | The list, the preview and the messages to the user |
| `src/searchClient.ts` | Starts the two worker threads and sends edits and requests to them |
| `src/engine/messages.ts` | The messages between the extension and the workers |
| `src/engine/cancellation.ts` | Lets the extension stop work in the threads |
| `src/engine/textChange.ts` | Applies edits to a stored text |
| `src/engine/indexWorker.ts` | Worker thread that indexes documents |
| `src/engine/queryWorker.ts` | Worker thread that keeps the index of every open file and answers searches |
| `src/engine/scan.ts` | Turns text into a list of keys |
| `src/engine/query.ts` | Reads a query and finds the keys that match |
| `src/engine/files.ts` | Reads files from disk, but only inside the workspace. The search does not use it yet. |
| `test/engine/`, `test/integration/` | Tests without and with VS Code |
| `test/fixtures/` | Test files and the script that builds them |
| `scripts/` | Checks of the source code |
| `benchmarks/` | Performance measurements |

Files in `src/engine/` do not import `vscode`, so they can be tested without it. `src/searchClient.ts` imports only types from it, for the same reason.

## How the threads work together

The extension uses two worker threads, so that VS Code stays responsive:

- The **index worker** keeps the text of every open file and builds a new index after an edit.
- The **query worker** keeps the finished indexes and answers requests.

Text, edits, indexes and results move between threads in messages. The threads do not share this data. `src/engine/messages.ts` describes every message.

### Cancellation

A new edit or search makes the one before it unnecessary. A busy worker cannot receive a message that tells it to stop, so the extension sets a flag in shared memory instead. This is the only memory that threads share. Follow these rules when you change it:

- Only the extension writes to a flag. Workers only read it.
- Every search and every indexing run gets its own flag. Never reset a flag or use it again.
- Only `src/engine/cancellation.ts` uses `SharedArrayBuffer` and `Atomics`. The scanner and the queries receive a function that returns true or false.

A cancelled edit still changes the text in the index worker. Only the indexing stops, because the next edit builds on the new text.

### Outdated results

Cancellation only saves time. These checks keep the results correct, even if cancelled work still finishes:

- Every version of a text has a number that only goes up.
- The query worker ignores an index that is older than the one it has.
- The client ignores a result that belongs to an older text.
- A cancelled scan returns nothing, so an incomplete index is never used.

### Errors in a worker

If a worker stops because of an error, the client starts both workers again and repeats the open requests once. If a worker stops again during a repeated request, the user sees a message.
