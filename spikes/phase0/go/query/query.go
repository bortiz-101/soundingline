// Package query is the phase 0 matcher; ../../ts/query.ts is its port.
package query

import (
	"strconv"
	"strings"
	"sync/atomic"
	"unicode/utf8"

	"soundingline/spike-phase0/scan"
)

const (
	segKey = iota
	segIndex
	segAny
	segDeep
)

type seg struct {
	typ  int
	name string
	n    int32
}

type Query struct {
	segs              []seg
	rooted, fold      bool
	value, kind, name string
}

type Hit struct {
	Path string `json:"path"`
	Line int32  `json:"line"`
	Char int32  `json:"char"`
	End  int32  `json:"end"`
	File string `json:"file,omitempty"`
}

// Parse covers the 0.1.0 rows that affect speed; it reports no errors.
func Parse(q string) Query {
	var r Query
	r.fold = strings.ToLower(q) == q
	if strings.HasPrefix(q, "@") {
		res, rest, _ := strings.Cut(q[1:], " ")
		r.kind, r.name, _ = strings.Cut(res, "/")
		q = rest
		r.fold = strings.ToLower(q) == q
	}
	var buf []byte
	quoted := false
	flush := func() {
		if len(buf) == 0 && !quoted {
			return
		}
		s := string(buf)
		switch {
		case quoted:
			r.segs = append(r.segs, seg{typ: segKey, name: s})
		case s == "*":
			r.segs = append(r.segs, seg{typ: segAny})
		case s == "**":
			r.segs = append(r.segs, seg{typ: segDeep})
		default:
			r.segs = append(r.segs, seg{typ: segKey, name: s})
		}
		buf, quoted = buf[:0], false
	}
	for i := 0; i < len(q); i++ {
		switch c := q[i]; {
		case c == '"':
			quoted = true
			for i++; i < len(q) && q[i] != '"'; i++ {
				buf = append(buf, q[i])
			}
		case c == '.':
			if i == 0 {
				r.rooted = true
			}
			flush()
		case c == '[':
			flush()
			j := strings.IndexByte(q[i:], ']')
			if j < 0 {
				return r
			}
			n, _ := strconv.Atoi(q[i+1 : i+j])
			r.segs = append(r.segs, seg{typ: segIndex, n: int32(n)})
			i += j
		case c == ':' && i+1 < len(q) && q[i+1] == ' ':
			flush()
			r.value = strings.TrimSpace(q[i+2:])
			return r
		default:
			buf = append(buf, c)
		}
	}
	flush()
	return r
}

func lower(c byte) byte {
	if c >= 'A' && c <= 'Z' {
		return c + 32
	}
	return c
}

func (q *Query) equal(b []byte, s string) bool {
	if len(b) != len(s) {
		return false
	}
	for i := range b {
		if b[i] != s[i] && !(q.fold && lower(b[i]) == s[i]) {
			return false
		}
	}
	return true
}

func (q *Query) contains(b []byte, s string) bool {
	if len(s) == 0 {
		return true
	}
	c := s[0]
	for i := 0; i+len(s) <= len(b); i++ {
		if (b[i] == c || q.fold && lower(b[i]) == c) && q.equal(b[i:i+len(s)], s) {
			return true
		}
	}
	return false
}

// up matches segs[:s+1] against record e and its ancestors.
func (q *Query) up(x *scan.Index, e int32, s int) bool {
	if s < 0 {
		if !q.rooted {
			return true
		}
		for x.Recs[e].Kind == scan.KindItem {
			e = x.Recs[e].Parent
		}
		return x.Recs[e].Kind == scan.KindDoc
	}
	g := &q.segs[s]
	if g.typ == segIndex {
		return x.Recs[e].Kind == scan.KindItem && x.Recs[e].Index == g.n && q.up(x, x.Recs[e].Parent, s-1)
	}
	if g.typ == segDeep && q.up(x, e, s-1) {
		return true
	}
	for x.Recs[e].Kind == scan.KindItem {
		e = x.Recs[e].Parent
	}
	r := &x.Recs[e]
	if r.Kind == scan.KindDoc {
		return false
	}
	switch g.typ {
	case segKey:
		return q.equal(x.Src[r.KeyStart:r.KeyEnd], g.name) && q.up(x, r.Parent, s-1)
	case segAny:
		return q.up(x, r.Parent, s-1)
	}
	return q.up(x, r.Parent, s)
}

func (q *Query) match(x *scan.Index, i int32) bool {
	r := &x.Recs[i]
	last := len(q.segs) - 1
	if last >= 0 {
		switch g := &q.segs[last]; g.typ {
		case segIndex:
			if r.Kind != scan.KindItem || r.Index != g.n {
				return false
			}
		case segKey:
			if r.Kind != scan.KindKey || !q.contains(x.Src[r.KeyStart:r.KeyEnd], g.name) {
				return false
			}
		default:
			if r.Kind != scan.KindKey {
				return false
			}
		}
		if (last > 0 || q.rooted) && !q.up(x, r.Parent, last-1) {
			return false
		}
	} else if r.Kind != scan.KindKey {
		return false
	}
	return q.value == "" || (r.Val == scan.ValScalar || r.Val == scan.ValBlock) && q.contains(x.Src[r.ValStart:r.ValEnd], q.value)
}

// resource reports whether the document starting at record d has the wanted kind and name.
func (q *Query) resource(x *scan.Index, d int32) bool {
	kind, name := false, q.name == ""
	meta := int32(-1)
	for i := d + 1; i < int32(len(x.Recs)) && x.Recs[i].Kind != scan.KindDoc; i++ {
		r := &x.Recs[i]
		if r.Parent == d {
			k := string(x.Src[r.KeyStart:r.KeyEnd])
			if k == "kind" {
				if string(unquote(x, r)) != q.kind {
					return false
				}
				kind = true
			}
			if k == "metadata" {
				meta = i
			}
		} else if r.Parent == meta && string(x.Src[r.KeyStart:r.KeyEnd]) == "name" {
			if q.name != "" && string(unquote(x, r)) != q.name {
				return false
			}
			name = true
		}
		if kind && name {
			return true
		}
	}
	return false
}

func unquote(x *scan.Index, r *scan.Record) []byte {
	b := x.Src[r.ValStart:r.ValEnd]
	if len(b) > 1 && (b[0] == '"' || b[0] == '\'') {
		return b[1 : len(b)-1]
	}
	return b
}

// Run scans every record, counts all matches and returns the first limit hits.
func (q *Query) Run(x *scan.Index, limit int, cancel *atomic.Bool) (hits []Hit, total int) {
	skip := false
	for i := range x.Recs {
		if i&8191 == 0 && cancel != nil && cancel.Load() {
			return nil, -1
		}
		if x.Recs[i].Kind == scan.KindDoc {
			skip = q.kind != "" && !q.resource(x, int32(i))
			continue
		}
		if skip || !q.match(x, int32(i)) {
			continue
		}
		total++
		if len(hits) < limit {
			hits = append(hits, hit(x, int32(i)))
		}
	}
	return hits, total
}

func hit(x *scan.Index, i int32) Hit {
	r := &x.Recs[i]
	// The start of the line that holds the key, found by walking back.
	ls := r.KeyStart
	for ls > 0 && x.Src[ls-1] != '\n' {
		ls--
	}
	char := utf16Len(x.Src[ls:r.KeyStart])
	return Hit{Path: path(x, i), Line: r.Line, Char: char, End: char + utf16Len(x.Src[r.KeyStart:r.KeyEnd])}
}

func utf16Len(b []byte) int32 {
	n := int32(0)
	for _, c := range b {
		if c&0xC0 != 0x80 {
			n++
		}
		if c >= 0xF0 {
			n++
		}
	}
	return n
}

func path(x *scan.Index, i int32) string {
	var parts []string
	for ; x.Recs[i].Kind != scan.KindDoc; i = x.Recs[i].Parent {
		r := &x.Recs[i]
		if r.Kind == scan.KindItem {
			parts = append(parts, "["+strconv.Itoa(int(r.Index))+"]")
			continue
		}
		k := string(x.Src[r.KeyStart:r.KeyEnd])
		if k == "" || strings.ContainsAny(k, ".[]\"*: @") {
			k = `"` + k + `"`
		}
		parts = append(parts, "."+k)
	}
	var b strings.Builder
	for j := len(parts) - 1; j >= 0; j-- {
		b.WriteString(parts[j])
	}
	return b.String()
}

// Offset converts a line and UTF-16 column to a byte offset.
func Offset(x *scan.Index, line, char int32) int32 {
	p := x.Lines[line]
	for char > 0 && int(p) < len(x.Src) {
		_, n := utf8.DecodeRune(x.Src[p:])
		p += int32(n)
		char--
		if n == 4 {
			char--
		}
	}
	return p
}
