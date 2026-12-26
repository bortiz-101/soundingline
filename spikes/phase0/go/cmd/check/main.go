// Command check compares the scanner with the yaml/v4 parser.
//
// Both must find the same keys and list items, in the same order, with the same
// line, column and nesting depth. Usage:
//
//	go run ./cmd/check file...
package main

import (
	"bytes"
	"fmt"
	"os"
	"strings"
	"time"

	"go.yaml.in/yaml/v4"

	"soundingline/spike-phase0/scan"
)

// entry is a key or list item in the form that is compared. Lines and columns
// count from 1.
type entry struct {
	depth, line, col int
	item             bool
	key              string
}

// ref reads the entries with yaml/v4.
func ref(src []byte) (out []entry, docs int, err error) {
	dec := yaml.NewDecoder(bytes.NewReader(src))
	var walk func(n *yaml.Node, depth int)
	walk = func(n *yaml.Node, depth int) {
		switch n.Kind {
		case yaml.DocumentNode:
			for _, c := range n.Content {
				walk(c, depth)
			}
		case yaml.MappingNode:
			for i := 0; i+1 < len(n.Content); i += 2 {
				k := n.Content[i]
				out = append(out, entry{depth, k.Line, k.Column, false, k.Value})
				walk(n.Content[i+1], depth+1)
			}
		case yaml.SequenceNode:
			for _, c := range n.Content {
				out = append(out, entry{depth, c.Line, 0, true, ""})
				walk(c, depth+1)
			}
		}
	}
	for {
		var n yaml.Node
		if e := dec.Decode(&n); e != nil {
			if e.Error() == "EOF" {
				return out, docs, nil
			}
			return out, docs, e
		}
		docs++
		walk(&n, 0)
	}
}

// ours converts the scanner's records to entries.
func ours(x *scan.Index) (out []entry, docs int) {
	depth := make([]int, len(x.Recs))
	for i := range x.Recs {
		r := &x.Recs[i]
		if r.Kind == scan.KindDoc {
			docs++
			depth[i] = -1
			continue
		}
		depth[i] = depth[r.Parent] + 1
		col := len([]rune(strings.TrimPrefix(string(x.Src[x.Lines[r.Line]:r.KeyStart]), "\uFEFF"))) + 1
		if r.Flags&scan.FlagQuoted != 0 {
			col--
		}
		k := string(x.Src[r.KeyStart:r.KeyEnd])
		if r.Flags&scan.FlagQuoted != 0 {
			k = strings.ReplaceAll(k, "''", "'")
		}
		if r.Kind == scan.KindItem {
			col = 0
		}
		out = append(out, entry{depth[i], int(r.Line) + 1, col, r.Kind == scan.KindItem, k})
	}
	return
}

func main() {
	for _, f := range os.Args[1:] {
		src, err := os.ReadFile(f)
		if err != nil {
			panic(err)
		}
		json := strings.HasSuffix(f, ".json")
		t := time.Now()
		x, _ := scan.Scan(src, json, nil, nil)
		dt := time.Since(t)
		t = time.Now()
		want, wd, err := ref(src)
		rt := time.Since(t)
		got, gd := ours(&x)
		diff := 0
		for i := 0; i < max(len(want), len(got)) && err == nil; i++ {
			if i >= len(want) || i >= len(got) || want[i] != got[i] {
				if diff < 5 {
					if i < len(want) {
						fmt.Printf("  want %+v\n", want[i])
					}
					if i < len(got) {
						fmt.Printf("  got  %+v\n", got[i])
					}
				}
				diff++
			}
		}
		fmt.Printf("%-24s records=%d/%d docs=%d/%d differ=%d problems=%d approx=%v scan=%v yaml/v4=%v err=%v\n",
			f[strings.LastIndex(f, "/")+1:], len(got), len(want), gd, wd, diff, len(x.Problems), x.Approx, dt.Round(10*time.Microsecond), rt.Round(time.Millisecond), err)
	}
}
