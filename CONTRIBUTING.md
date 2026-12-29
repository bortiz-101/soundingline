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
| `npm run bench:edits` | Measures edits and cancellation with the worker threads. Run `npm run build` first. |

The integration tests use a temporary profile and open no window. They look for VS Code at `/usr/share/code/code`. Set the `VSCODE` environment variable if yours is somewhere else.

## Find your way around

| Path | Contents |
| --- | --- |
| `src/extension.ts` | Registers the command |
| `src/keyFinder.ts` | The list, the preview and the messages to the user |
| `src/searchClient.ts` | Starts the two worker threads, sends edits and requests to them, and starts them again after an error |
| `src/engine/messages.ts` | The messages between the extension and the workers |
| `src/engine/cancellation.ts` | Stops work that is no longer needed |
| `src/engine/textChange.ts` | Applies edits to the text in the index worker |
| `src/engine/indexWorker.ts` | Worker thread that indexes documents |
| `src/engine/queryWorker.ts` | Worker thread that keeps the index of every open file and answers searches |
| `src/engine/scan.ts` | Turns text into a list of keys |
| `src/engine/query.ts` | Reads a query and finds the keys that match |
| `test/engine/`, `test/integration/` | Tests without and with VS Code |
| `test/fixtures/` | Test files and the script that builds them |
| `scripts/` | Checks of the source code |
| `benchmarks/` | Performance measurements |

Files in `src/engine/` do not import `vscode`, so they can be tested without it. `src/searchClient.ts` only uses its types, for the same reason.

## How the threads work together

The index worker keeps the text of every open file and builds an index after each edit. The query worker keeps the finished indexes and answers requests. Documents, edits, indexes and results only move in messages, and the threads do not share them.

**Cancellation is the only exception.** A busy worker cannot receive messages, so the extension stops it through a small piece of shared memory. Keep to these rules when you change that code:

- Only the extension writes to a cancellation flag. Workers only read it.
- Every search and every indexing run gets its own flag. A flag is never reset or used again.
- Use `cancellation.ts` instead of `SharedArrayBuffer` or `Atomics`. The scanner and the queries only receive a function that returns true or false.
- Do not share anything else.

**Cancellation saves time, but correctness does not depend on it.** Every message has a version number that only goes up. The query worker rejects an index that is older than the one it has, and the client drops an answer for an older text. A cancelled scan returns nothing, so an incomplete index cannot be published.

**A cancelled edit still changes the text.** Only the indexing stops, because the next edit builds on the new text.

**If a worker stops because of an error,** the client starts both again, sends the documents again and repeats the open requests once. If a worker stops again, the user gets a message.
