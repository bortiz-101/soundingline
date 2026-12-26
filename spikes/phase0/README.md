# Phase 0: Go engine or TypeScript worker

This folder compares two versions of the search engine. One is a Go program and the other runs in TypeScript worker threads.

This is experimental code. Do not import it from the product.

## Run the comparison

You need Go 1.27 or later, Node.js 22 or later, and VS Code. Memory use can only be measured on Linux.

Run these commands from the root of the repository:

```bash
# Create the fixtures and build both engines.
node testdata/generate.mjs
(cd spikes/phase0/go && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/ ./cmd/engine)
cd spikes/phase0/ts
npm ci --ignore-scripts && npm run typecheck && npm run build

# Run scripts with the Node.js runtime inside VS Code, because that is where an extension runs.
export ELECTRON_RUN_AS_NODE=1
CODE=/usr/share/code/code

# Check that both engines return the same results.
$CODE parity.ts

# Measure everything. This takes about 6 minutes.
$CODE bench.ts 5

# Measure a selection of cases with 2 CPUs.
taskset -c 0,1 $CODE bench.ts 3 '^start multi|^file multi|^workspace' 2-cores

# Compare the scanner with other parsers.
$CODE parsers.ts multi-10m.yaml 2
(cd ../go && go run ./cmd/check ../../../testdata/generated/multi-10m.yaml)
```

Close other programs before you run a benchmark, and run only one at a time.

## Read the results

The tables in `results/` use these names. Times are in milliseconds.

| Name | Meaning |
| --- | --- |
| `ready` | Time to start the engine |
| `first` | Time to start the engine, open a file and get the first result |
| `open` | Time to index a file in a new process |
| `openWarm` | Time to index the same file again |
| `scanWarm` | The part of `openWarm` spent in the scanner |
| `query` | Time to get the results of a search |
| `edit` | Time from an edit to results that include it |
| `typing` | Time to get results while an edit arrives every 50 ms |
| `cancel` | Time until the engine confirms that a request was cancelled |
| `late` | Requests that finished before they could be cancelled. Newer versions of the benchmark stop with an error instead. |
| `block`, `blockTyping` | Longest time that the main thread was blocked, while opening a file or typing |
| `index`, `indexWarm` | Time to index 10,000 files, the first time and again |
| `records` | Number of records created |
| `peak` | Peak memory in MB, without the memory used by the benchmark itself |

Engine names: `go` sends text as UTF-8, and `go-json` sends it inside JSON. `ts-2` uses two worker threads. In workspace tests, the number is the count of threads, and `go` uses all of them.
