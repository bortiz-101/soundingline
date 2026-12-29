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

### Integration tests

The integration tests run in a separate copy of VS Code with a temporary profile, so your own settings do not change. The first run downloads that copy. On Windows and macOS, a window opens during the tests.

By default, the tests use your source code and the newest version of VS Code. To test the package that users install:

```bash
npm run package
npm run test:integration -- soundingline.vsix
```

To test another version of VS Code, set the environment variable `VSCODE_VERSION`, for example to `1.100.0`.

### Checks on pull requests

GitHub runs these checks for every pull request. You can find them in `.github/workflows/ci.yml`.

| Check | What it does |
| --- | --- |
| Check and package | Runs the type, lint and import checks and builds the package |
| Linux, Windows, macOS | Runs all tests on that system. The integration tests install the package from the first check. |
| Linux, oldest VS Code | Does the same with VS Code 1.100, the oldest version that the extension supports |
| Alpine | Runs the engine tests. VS Code has no desktop version for Alpine Linux. |

The checks also report how fast the search is. Slow results do not fail a check, because the speed of these computers varies.

## Find your way around

| Path | Contents |
| --- | --- |
| `src/extension.ts` | Registers the commands and the sidebar |
| `src/keyFinder.ts` | The list that opens from the Command Palette, and its preview |
| `src/sidebar.ts` | The search field and the results in the sidebar |
| `src/activeFile.ts` | Finds the file to search, or explains why it cannot be searched |
| `src/resultHighlight.ts` | Highlights the line and the key of a result in the editor |
| `src/results.ts` | Helpers for showing results, shared by the list and the sidebar |
| `src/searchClient.ts` | Starts the two worker threads and sends edits and requests to them |
| `src/engine/messages.ts` | The messages between the extension and the workers |
| `src/engine/cancellation.ts` | Lets the extension stop work in the threads |
| `src/engine/textChange.ts` | Applies edits to a stored text |
| `src/engine/indexWorker.ts` | Worker thread that indexes documents |
| `src/engine/queryWorker.ts` | Worker thread that keeps the index of every open file and answers searches |
| `src/engine/scan.ts` | Turns text into a list of keys |
| `src/engine/query.ts` | Reads a query and finds the keys that match |
| `src/engine/files.ts` | Reads files from the workspace. The search does not use it yet. |
| `media/` | The icon in the Activity Bar |
| `test/engine/`, `test/integration/` | Tests without and with VS Code |
| `test/fixtures/` | Test files and the script that builds them |
| `scripts/` | Checks of the source code |
| `benchmarks/` | Performance measurements |

Files in `src/engine/` do not import `vscode`, so they can be tested without it. `src/searchClient.ts` imports only types from it, for the same reason.

## How the sidebar works

The sidebar has two parts, because a tree in VS Code cannot contain a text field:

- The **search field** is a small web page. It sends the query to the extension each time the text changes. A security policy blocks all network access from the page.
- The **results** are a tree from VS Code. It handles the keyboard, theme colors and screen readers.

VS Code discards the page when the sidebar is hidden and loads it again later. The page then restores its text and sends the query again. The sidebar searches only while its results are visible.

The sidebar and the list from the Command Palette share two objects:

- `SearchClient` runs the searches, so each file is indexed only once.
- `ResultHighlight` marks a result in the editor, so an editor never shows two highlights.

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
