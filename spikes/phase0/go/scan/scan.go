// Package scan is the phase 0 spike scanner. ../../ts/scan.ts is a line-by-line
// port of it: both must produce byte-identical records. Throwaway code.
package scan

import (
	"bytes"
	"sync/atomic"
)

// Record is 32 bytes and matches the Int32Array stride of 8 in scan.ts.
type Record struct {
	Parent              int32
	KeyStart, KeyEnd    int32
	ValStart, ValEnd    int32
	Line                int32
	Index               int32 // position in the parent sequence, or -1
	Kind, Val, Flags, _ uint8
}

const (
	KindDoc = iota
	KindKey
	KindItem
)

const (
	ValNull = iota
	ValScalar
	ValMap
	ValSeq
	ValBlock
	ValAlias
)

const (
	FlagQuoted = 1
	FlagMerge  = 2
)

type Problem struct {
	Pos int32
	Msg string
}

type Index struct {
	Src      []byte
	Recs     []Record
	Lines    []int32 // byte offset of each line start
	Problems []Problem
	Approx   bool // contains {{ }}
}

type frame struct {
	indent int32
	seq    bool
	owner  int32 // record holding this collection
	cur    int32 // record that receives the next value
	count  int32
}

type flowFrame struct {
	owner, cur int32
	seq, value bool // value: the next node is the value of cur
	count      int32
}

type scanner struct {
	Index
	n       int32
	ln      int32
	json    bool
	docOpen bool
	lastEnd int32
	frames  []frame
	flow    []flowFrame
	cancel  *atomic.Bool
	stopped bool
}

// LineStarts returns the byte offset of every line start.
func LineStarts(src []byte) []int32 {
	lines := make([]int32, 1, len(src)/32+16)
	for p := 0; ; {
		i := bytes.IndexByte(src[p:], '\n')
		if i < 0 {
			return lines
		}
		p += i + 1
		lines = append(lines, int32(p))
	}
}

// Scan returns ok=false when cancelled. lines may be nil.
func Scan(src []byte, json bool, lines []int32, cancel *atomic.Bool) (Index, bool) {
	s := &scanner{json: json, cancel: cancel, n: int32(len(src))}
	s.Src = src
	s.Recs = make([]Record, 0, len(src)/36+16)
	s.Lines = lines
	if lines == nil {
		s.Lines = LineStarts(src)
	}
	if json {
		s.openDoc(0)
		p := s.skipFlow(s.bom())
		if p < s.n {
			s.flowNode(p)
		}
		s.closeDoc()
	} else {
		for s.ln < int32(len(s.Lines)) && !s.stopped {
			if s.ln&1023 == 0 && s.isCancelled() {
				break
			}
			s.blockLine()
		}
		s.closeDoc()
	}
	return s.Index, !s.stopped
}

func (s *scanner) isCancelled() bool {
	if s.cancel != nil && s.cancel.Load() {
		s.stopped = true
	}
	return s.stopped
}

func (s *scanner) bom() int32 {
	if s.n >= 3 && s.Src[0] == 0xEF && s.Src[1] == 0xBB && s.Src[2] == 0xBF {
		return 3
	}
	return 0
}

func (s *scanner) problem(p int32, msg string) {
	if len(s.Problems) < 1000 {
		s.Problems = append(s.Problems, Problem{p, msg})
	}
}

func (s *scanner) openDoc(p int32) {
	s.docOpen = true
	d := int32(len(s.Recs))
	s.Recs = append(s.Recs, Record{Parent: -1, KeyStart: p, KeyEnd: p, ValStart: p, ValEnd: p, Line: s.ln, Index: -1, Kind: KindDoc})
	s.lastEnd = p
	s.frames = append(s.frames[:0], frame{indent: -1, owner: d, cur: d})
}

func (s *scanner) closeDoc() {
	if !s.docOpen {
		return
	}
	for len(s.frames) > 0 {
		s.pop()
	}
	s.docOpen = false
}

func (s *scanner) pop() {
	f := &s.frames[len(s.frames)-1]
	s.Recs[f.owner].ValEnd = s.lastEnd
	s.frames = s.frames[:len(s.frames)-1]
}

func (s *scanner) top() *frame { return &s.frames[len(s.frames)-1] }

// lineEnd is the end of line l without its line break.
func (s *scanner) lineEnd(l int32) int32 {
	e := s.n
	if l+1 < int32(len(s.Lines)) {
		e = s.Lines[l+1] - 1
	}
	if e > s.Lines[l] && s.Src[e-1] == '\r' {
		e--
	}
	return e
}

func isWs(c byte) bool { return c == ' ' || c == '\t' }

func (s *scanner) skipWs(p, e int32) int32 {
	for p < e && isWs(s.Src[p]) {
		p++
	}
	return p
}

func (s *scanner) trim(p, e int32) int32 {
	for e > p && isWs(s.Src[e-1]) {
		e--
	}
	return e
}

// marker reports whether c c c starts at line start p, followed by space or line end.
func (s *scanner) marker(p int32, c byte) bool {
	if p+3 > s.n || s.Src[p] != c || s.Src[p+1] != c || s.Src[p+2] != c {
		return false
	}
	if p+3 == s.n {
		return true
	}
	d := s.Src[p+3]
	return d == ' ' || d == '\t' || d == '\n' || d == '\r'
}

// lineAfter moves ln to the line containing p, then past it.
func (s *scanner) lineAfter(p int32) {
	s.lineOf(p)
	s.ln++
}

func (s *scanner) lineOf(p int32) {
	for s.ln+1 < int32(len(s.Lines)) && s.Lines[s.ln+1] <= p {
		s.ln++
	}
}

func (s *scanner) templ(p int32) bool {
	return p+1 < s.n && s.Src[p] == '{' && s.Src[p+1] == '{'
}

// templEnd returns the position after the }} that closes the {{ at p.
func (s *scanner) templEnd(p int32) int32 {
	s.Approx = true
	for q := p + 2; q+1 < s.n; q++ {
		if s.Src[q] == '}' && s.Src[q+1] == '}' {
			return q + 2
		}
		if s.Src[q] == '\n' && s.marker(q+1, '-') {
			break
		}
	}
	s.problem(p, "unclosed template")
	return p + 2
}

func (s *scanner) blockLine() {
	start := s.Lines[s.ln]
	if s.ln == 0 {
		start = s.bom()
	}
	e := s.lineEnd(s.ln)
	p := start
	for p < e && s.Src[p] == ' ' {
		p++
	}
	col := p - start
	p = s.skipWs(p, e)
	if p >= e || s.Src[p] == '#' {
		s.ln++
		return
	}
	c := s.Src[p]
	if col == 0 {
		if c == '-' && s.marker(p, '-') {
			s.closeDoc()
			s.openDoc(p)
			p = s.skipWs(p+3, e)
			if p >= e || s.Src[p] == '#' {
				s.ln++
				return
			}
			s.node(p, e, p-start)
			return
		}
		if c == '.' && s.marker(p, '.') {
			s.closeDoc()
			s.ln++
			return
		}
		if c == '%' && !s.docOpen {
			s.ln++
			return
		}
	}
	if !s.docOpen {
		s.openDoc(p)
	}
	if c == '{' && s.templ(p) {
		q := s.templEnd(p)
		l := s.ln
		s.lineOf(q - 1)
		if s.skipWs(q, s.lineEnd(s.ln)) >= s.lineEnd(s.ln) {
			s.ln++
			return
		}
		s.ln = l
	}
	s.node(p, e, col)
}

func (s *scanner) node(p, e, col int32) {
	start := p - col
	for {
		c := s.Src[p]
		if c == '-' && (p+1 == e || isWs(s.Src[p+1])) {
			s.addItem(col, p)
			p = s.skipWs(p+1, e)
			if p >= e || s.Src[p] == '#' {
				s.ln++
				return
			}
			col = p - start
			continue
		}
		if c == '?' && (p+1 == e || isWs(s.Src[p+1])) {
			p = s.skipWs(p+1, e)
			if p >= e {
				s.problem(p, "unsupported complex key")
				s.ln++
				return
			}
			q := s.plainEnd(p, e)
			var fl uint8
			ks, ke := p, s.trim(p, q)
			if s.Src[p] == '"' || s.Src[p] == '\'' {
				q = s.quoteEnd(p)
				ks, ke, fl = p+1, q-1, FlagQuoted
			}
			s.addKey(col, ks, ke, fl)
			s.lastEnd = q
			s.lineAfter(q - 1)
			return
		}
		if c == ':' && (p+1 == e || isWs(s.Src[p+1])) {
			for s.top().indent > col || s.top().indent == col && s.top().seq {
				s.pop()
			}
			if s.top().indent == col {
				s.value(s.skipWs(p+1, e), e, col)
				return
			}
		}
		break
	}
	for s.Src[p] == '&' || s.Src[p] == '!' {
		for p < e && !isWs(s.Src[p]) {
			p++
		}
		p = s.skipWs(p, e)
		if p >= e || s.Src[p] == '#' {
			s.ln++
			return
		}
	}
	c := s.Src[p]
	switch {
	case c == '"' || c == '\'':
		q := s.quoteEnd(p)
		if q <= e {
			a := s.skipWs(q, e)
			if a < e && s.Src[a] == ':' && (a+1 == e || isWs(s.Src[a+1])) {
				s.addKey(col, p+1, q-1, FlagQuoted)
				s.value(s.skipWs(a+1, e), e, col)
				return
			}
		}
		s.setVal(p, q, ValScalar)
		s.lineAfter(q - 1)
		return
	case c == '|' || c == '>':
		s.blockScalar(p, s.top().indent)
		return
	case (c == '{' || c == '[') && !s.templ(p):
		q := s.flowNode(p)
		s.lineAfter(q - 1)
		return
	}
	q := s.plainEnd(p, e)
	if q < e && s.Src[q] == ':' {
		s.addKey(col, p, s.trim(p, q), 0)
		s.value(s.skipWs(q+1, e), e, col)
		return
	}
	s.plain(p, s.trim(p, q), s.top().indent)
}

// plainEnd stops at ": ", " #" or e.
func (s *scanner) plainEnd(p, e int32) int32 {
	src := s.Src
	for j := p; j < e; j++ {
		switch src[j] {
		case ':':
			if j+1 == e || isWs(src[j+1]) {
				return j
			}
		case '#':
			if j > p && isWs(src[j-1]) {
				return j
			}
		case '{':
			if s.templ(j) {
				j = s.templEnd(j) - 1
			}
		}
	}
	return e
}

func (s *scanner) value(p, e, indent int32) {
	if p >= e || s.Src[p] == '#' {
		s.ln++
		return
	}
	for s.Src[p] == '&' || s.Src[p] == '!' {
		for p < e && !isWs(s.Src[p]) {
			p++
		}
		p = s.skipWs(p, e)
		if p >= e || s.Src[p] == '#' {
			s.ln++
			return
		}
	}
	c := s.Src[p]
	switch {
	case c == '"' || c == '\'':
		q := s.quoteEnd(p)
		s.setVal(p, q, ValScalar)
		s.lineAfter(q - 1)
	case c == '|' || c == '>':
		s.blockScalar(p, indent)
	case (c == '{' || c == '[') && !s.templ(p):
		q := s.flowNode(p)
		s.lineAfter(q - 1)
	default:
		// ": " inside a value is an error in YAML; keep it as text.
		q := p
		for q < e && !(s.Src[q] == '#' && isWs(s.Src[q-1])) {
			if s.templ(q) {
				q = s.templEnd(q) - 1
			}
			q++
		}
		s.plain(p, s.trim(p, q), indent)
	}
}

// plain stores a plain scalar and consumes its continuation lines.
func (s *scanner) plain(p, end, indent int32) {
	val := uint8(ValScalar)
	if s.Src[p] == '*' {
		val = ValAlias
	}
	s.lineOf(end - 1)
	for s.ln++; s.ln < int32(len(s.Lines)); s.ln++ {
		start := s.Lines[s.ln]
		e := s.lineEnd(s.ln)
		q := start
		for q < e && s.Src[q] == ' ' {
			q++
		}
		if q-start <= indent && q < e {
			break
		}
		q = s.skipWs(q, e)
		if q >= e {
			continue
		}
		if s.Src[q] == '#' || s.templ(q) || indent < 0 && (s.marker(start, '-') || s.marker(start, '.')) {
			break
		}
		t := s.plainEnd(q, e)
		if t < e && s.Src[t] == ':' {
			s.problem(q, "mapping inside a scalar")
			break
		}
		end = s.trim(q, t)
		if t < e {
			s.ln++
			break
		}
	}
	s.setVal(p, end, val)
}

func (s *scanner) blockScalar(p, indent int32) {
	end := s.lineEnd(s.ln)
	for s.ln++; s.ln < int32(len(s.Lines)); s.ln++ {
		start := s.Lines[s.ln]
		e := s.lineEnd(s.ln)
		q := start
		for q < e && q-start <= indent && s.Src[q] == ' ' {
			q++
		}
		if q-start <= indent {
			// Less indented: only blank lines and template lines stay inside.
			q = s.skipWs(q, e)
			if q < e && !s.templ(q) {
				break
			}
			if q < e {
				s.Approx = true
			}
			continue
		}
		if indent < 0 && (s.marker(start, '-') || s.marker(start, '.')) {
			break
		}
		end = e
	}
	s.setVal(p, end, ValBlock)
}

// quoteEnd returns the position after the closing quote.
func (s *scanner) quoteEnd(p int32) int32 {
	src, c := s.Src, s.Src[p]
	for q := p + 1; q < s.n; q++ {
		switch d := src[q]; {
		case d == c:
			if c == '\'' && q+1 < s.n && src[q+1] == '\'' {
				q++
				continue
			}
			return q + 1
		case d == '\\' && c == '"':
			q++
		case d == '\n' && !s.json && s.marker(q+1, '-'):
			return s.unclosedQuote(p)
		}
	}
	return s.unclosedQuote(p)
}

func (s *scanner) unclosedQuote(p int32) int32 {
	s.problem(p, "unclosed quote")
	i := bytes.IndexByte(s.Src[p:], '\n')
	if i < 0 {
		return s.n
	}
	return p + int32(i)
}

func (s *scanner) setVal(p, e int32, val uint8) {
	r := &s.Recs[s.top().cur]
	if r.Val != ValNull {
		s.problem(p, "second value")
		s.lastEnd = e
		return
	}
	r.ValStart, r.ValEnd, r.Val = p, e, val
	s.lastEnd = e
}

func (s *scanner) open(owner, p int32, val uint8) {
	r := &s.Recs[owner]
	if r.Val != ValNull && r.Val != val {
		s.problem(p, "second value")
	}
	r.Val = val
	r.ValStart = p
}

func (s *scanner) addKey(col, ks, ke int32, flags uint8) {
	t := s.top()
	for t.indent > col || t.indent == col && t.seq {
		s.pop()
		t = s.top()
	}
	if t.indent < col {
		s.open(t.cur, ks, ValMap)
		s.frames = append(s.frames, frame{indent: col, owner: t.cur})
		t = s.top()
	}
	t.cur = s.push(t.owner, ks, ke, -1, KindKey, flags)
}

func (s *scanner) addItem(col, p int32) {
	t := s.top()
	for t.indent > col {
		s.pop()
		t = s.top()
	}
	if t.indent < col || !t.seq {
		s.open(t.cur, p, ValSeq)
		s.frames = append(s.frames, frame{indent: col, owner: t.cur, seq: true})
		t = s.top()
	}
	t.cur = s.push(t.owner, p, p, t.count, KindItem, 0)
	t.count++
}

func (s *scanner) push(parent, ks, ke, index int32, kind, flags uint8) int32 {
	if ke-ks == 2 && s.Src[ks] == '<' && s.Src[ks+1] == '<' {
		flags |= FlagMerge
	}
	s.Recs = append(s.Recs, Record{Parent: parent, KeyStart: ks, KeyEnd: ke, ValStart: ke, ValEnd: ke, Line: s.ln, Index: index, Kind: kind, Flags: flags})
	s.lastEnd = ke
	return int32(len(s.Recs) - 1)
}

// skipFlow skips white space, line breaks and comments; returns n at a document marker.
func (s *scanner) skipFlow(p int32) int32 {
	for p < s.n {
		switch c := s.Src[p]; {
		case c == ' ' || c == '\t' || c == '\r':
			p++
		case c == '\n':
			p++
			if !s.json && s.marker(p, '-') {
				return s.n
			}
		case c == '#' && !s.json, c == '/' && s.json && p+1 < s.n && s.Src[p+1] == '/':
			i := bytes.IndexByte(s.Src[p:], '\n')
			if i < 0 {
				return s.n
			}
			p += int32(i)
		case c == '/' && s.json && p+1 < s.n && s.Src[p+1] == '*':
			i := bytes.Index(s.Src[p+2:], []byte("*/"))
			if i < 0 {
				return s.n
			}
			p += int32(i) + 4
		default:
			return p
		}
	}
	return p
}

// flowNode scans one flow collection (or JSON value) into the current record.
func (s *scanner) flowNode(p int32) int32 {
	s.flow = s.flow[:0]
	end := p
	cur := s.top().cur
	if c := s.Src[p]; c != '{' && c != '[' {
		q := s.flowScalar(p)
		s.setVal(p, q, ValScalar)
		return q
	}
	s.openFlow(cur, p)
	p++
	for steps := 0; ; steps++ {
		if steps&4095 == 0 && s.isCancelled() {
			return s.n
		}
		prev := p
		p = s.skipFlow(p)
		if p >= s.n {
			s.problem(end, "unclosed flow collection")
			// Resume on the line after the last token.
			for i := len(s.flow) - 1; i >= 0; i-- {
				s.Recs[s.flow[i].owner].ValEnd = end
			}
			s.lastEnd = end
			return max(end, prev)
		}
		t := &s.flow[len(s.flow)-1]
		c := s.Src[p]
		switch c {
		case ',':
			t.cur, t.value = -1, false
			p++
			continue
		case ']', '}':
			p++
			end = p
			s.Recs[t.owner].ValEnd = p
			s.lastEnd = p
			s.flow = s.flow[:len(s.flow)-1]
			if len(s.flow) == 0 {
				return p
			}
			continue
		case ':':
			p++
			t.value = true
			continue
		case '&', '!':
			for p < s.n && !isWs(s.Src[p]) && s.Src[p] != '\n' && s.Src[p] != ',' {
				p++
			}
			continue
		}
		s.lineOf(p)
		open := (c == '{' || c == '[') && (s.json || !s.templ(p))
		if t.seq && !t.value {
			t.cur = s.push(t.owner, p, p, t.count, KindItem, 0)
			t.count++
		}
		if open {
			if t.cur < 0 {
				s.problem(p, "unsupported complex key")
				t.cur = s.push(t.owner, p, p, -1, KindKey, 0)
			}
			s.openFlow(t.cur, p)
			p++
			end = p
			continue
		}
		q := s.flowScalar(p)
		ks, ke, fl := p, q, uint8(0)
		if (c == '"' || c == '\'') && q > p+1 {
			ks, ke, fl = p+1, q-1, FlagQuoted
		}
		if t.seq && !t.value && !s.json {
			// [key: value] is a single-pair mapping.
			if a := s.skipFlow(q); a < s.n && s.Src[a] == ':' {
				s.Recs[t.cur].Val, s.Recs[t.cur].ValStart = ValMap, p
				t.cur = s.push(t.cur, ks, ke, -1, KindKey, fl)
				p, end = q, q
				continue
			}
		}
		if !t.seq && !t.value {
			t.cur = s.push(t.owner, ks, ke, -1, KindKey, fl)
		} else if t.cur >= 0 {
			r := &s.Recs[t.cur]
			r.ValStart, r.ValEnd, r.Val = p, q, ValScalar
			if c == '*' {
				r.Val = ValAlias
			}
			if t.seq && t.value {
				s.Recs[r.Parent].ValEnd = q
			}
		}
		p, end = q, q
		s.lastEnd = q
	}
}

func (s *scanner) openFlow(owner, p int32) {
	seq := s.Src[p] == '['
	r := &s.Recs[owner]
	r.Val, r.ValStart = ValMap, p
	if seq {
		r.Val = ValSeq
	}
	s.flow = append(s.flow, flowFrame{owner: owner, cur: -1, seq: seq})
}

// flowScalar returns the end of the scalar at p; always advances.
func (s *scanner) flowScalar(p int32) int32 {
	src := s.Src
	if src[p] == '"' || src[p] == '\'' && !s.json {
		return s.quoteEnd(p)
	}
	q, end := p, p
	for q < s.n {
		switch c := src[q]; c {
		case ',', '[', ']', '{', '}':
			if c == '{' && !s.json && s.templ(q) {
				q = s.templEnd(q)
				end = q
				continue
			}
			return max(end, p+1)
		case ':':
			if s.json || q+1 >= s.n {
				return max(end, p+1)
			}
			switch src[q+1] {
			case ' ', '\t', '\n', '\r', ',', '[', ']', '{', '}':
				return max(end, p+1)
			}
		case '#':
			if q > p && isWs(src[q-1]) {
				return max(end, p+1)
			}
		case ' ', '\t', '\r':
			q++
			continue
		case '\n':
			if s.json || s.marker(q+1, '-') {
				return max(end, p+1)
			}
			q++
			continue
		}
		q++
		end = q
	}
	return max(end, p+1)
}
