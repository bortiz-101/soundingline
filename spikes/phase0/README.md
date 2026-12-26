# Phase 0 spike: Go engine or TypeScript worker

Throwaway code. Product code must not import it.

Needs Go 1.27+, Node.js 22+ and VS Code on Linux (memory figures come from `/proc`).

```bash
node testdata/generate.mjs && cp testdata/torture.yaml testdata/generated/
(cd spikes/phase0/go && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o bin/ ./cmd/engine)
cd spikes/phase0/ts && npm ci --ignore-scripts && npm run typecheck && npm run build

export ELECTRON_RUN_AS_NODE=1            # run scripts in VS Code's own Node runtime
CODE=/usr/share/code/code
$CODE parity.ts                          # Go and TypeScript agree
$CODE bench.ts 5                         # full benchmark, about 6 minutes
taskset -c 0,1 $CODE bench.ts 3 '^start multi|^file multi|^workspace' 2-cores
$CODE parsers.ts multi-10m.yaml 2        # JavaScript `yaml`; `jsonc-parser` for .json files
(cd ../go && go run ./cmd/check ../../../testdata/generated/multi-10m.yaml)   # yaml/v4
```

Nothing else should be running during a benchmark. Never run two at once.

Reading `results/*.md`: `open` is the first index in a fresh process, `openWarm` repeats it, `scanWarm` is the scanner alone. `edit` is one edit followed by a query that must include it. `typing` is a query on the newest finished index while edits arrive every 50 ms. `block` is the longest pause of the host's event loop.
