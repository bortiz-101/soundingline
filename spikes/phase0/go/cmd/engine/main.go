// Command engine is the Go engine of the phase 0 comparison.
//
// It reads JSON-RPC 2.0 requests from standard input and writes responses to
// standard output. Each message starts with a Content-Length header. Log messages
// go to standard error.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"hash/fnv"
	"io"
	"log"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unsafe"

	"soundingline/spike-phase0/query"
	"soundingline/spike-phase0/scan"
)

const (
	maxFile = 64 << 20
	maxHits = 200
)

type request struct {
	ID     int64           `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

// change replaces a range of a document. Lines count from 0, and columns are
// UTF-16 code units.
type change struct {
	StartLine, StartCharacter, EndLine, EndCharacter int32
	Text                                             string
}

// params holds the parameters of all methods. Each method uses some of them.
type params struct {
	DocumentID string
	Version    int
	JSON       bool
	Text       string
	Changes    []change
	Query      string
	Wait       bool // wait until Version is indexed
	Root       string
	Paths      []string
	Workers    int   // files to process at the same time, or 0 for one per CPU thread
	ID         int64 // request to cancel
}

// document is an open document. Its text can be newer than its index.
type document struct {
	mu       sync.Mutex
	cond     *sync.Cond
	json     bool
	src      []byte
	lines    []int32
	version  int
	building bool
	index    *scan.Index // newest finished index
	indexVer int         // document version of index
	scanMs   float64
}

type server struct {
	out     *bufio.Writer
	outMu   sync.Mutex
	docs    map[string]*document // used only by the goroutine that reads requests
	cancels sync.Map             // maps a request ID to its *atomic.Bool
	root    *os.Root
	filesMu sync.Mutex
	files   []file
}

type file struct {
	path  string
	index scan.Index
}

func main() {
	s := &server{out: bufio.NewWriterSize(os.Stdout, 1<<16), docs: map[string]*document{}}
	in := bufio.NewReaderSize(os.Stdin, 1<<20)
	for {
		body, raw, err := readFrame(in)
		if err != nil {
			if err != io.EOF {
				log.Fatal("bad frame: ", err)
			}
			return
		}
		var r request
		var p params
		if err := json.Unmarshal(body, &r); err != nil {
			log.Fatal("bad message")
		}
		if err := json.Unmarshal(r.Params, &p); err != nil {
			log.Fatal("bad params")
		}
		if !s.handle(r, p, raw) {
			return
		}
	}
}

// readFrame reads one message. If the header contains X-Raw-Length, that many
// bytes of document text follow the JSON body.
func readFrame(in *bufio.Reader) (body, raw []byte, err error) {
	n, rawN := -1, 0
	for {
		line, err := in.ReadString('\n')
		if err != nil {
			return nil, nil, err
		}
		line = strings.TrimRight(line, "\r\n")
		if line == "" {
			break
		}
		if v, ok := strings.CutPrefix(line, "Content-Length: "); ok {
			n, err = strconv.Atoi(v)
		} else if v, ok := strings.CutPrefix(line, "X-Raw-Length: "); ok {
			rawN, err = strconv.Atoi(v)
		}
		if err != nil {
			return nil, nil, err
		}
	}
	body = make([]byte, n)
	if _, err = io.ReadFull(in, body); err != nil {
		return nil, nil, err
	}
	if rawN > 0 {
		raw = make([]byte, rawN)
		_, err = io.ReadFull(in, raw)
	}
	return body, raw, err
}

func (s *server) reply(id int64, result any) {
	b, err := json.Marshal(struct {
		V      string `json:"jsonrpc"`
		ID     int64  `json:"id"`
		Result any    `json:"result"`
	}{"2.0", id, result})
	if err != nil {
		panic(err)
	}
	s.outMu.Lock()
	defer s.outMu.Unlock()
	fmt.Fprintf(s.out, "Content-Length: %d\r\n\r\n", len(b))
	s.out.Write(b)
	s.out.Flush()
}

// m is the result of a request.
type m = map[string]any

// ms returns the milliseconds since t.
func ms(t time.Time) float64 { return float64(time.Since(t).Microseconds()) / 1000 }

// handle runs one request and returns false after a shutdown request. Slow work
// runs in its own goroutine, so that a cancel request can still be read.
func (s *server) handle(r request, p params, raw []byte) bool {
	cancel := new(atomic.Bool)
	background := func(f func() any) {
		s.cancels.Store(r.ID, cancel)
		go func() {
			res := f()
			s.cancels.Delete(r.ID)
			s.reply(r.ID, res)
		}()
	}
	switch r.Method {
	case "initialize":
		root, err := os.OpenRoot(p.Root)
		if err != nil {
			log.Fatal("cannot open root")
		}
		s.root = root
		s.reply(r.ID, m{"protocol": 1})
	case "document/open":
		d := &document{json: p.JSON, version: p.Version, building: true}
		d.cond = sync.NewCond(&d.mu)
		d.src = raw
		if raw == nil {
			d.src = []byte(p.Text)
		}
		s.docs[p.DocumentID] = d
		background(func() any {
			d.mu.Lock()
			d.lines = scan.LineStarts(d.src)
			d.mu.Unlock()
			if !d.build(cancel) {
				return m{"cancelled": true}
			}
			return m{"records": len(d.index.Recs), "scanMs": d.scanMs}
		})
	case "document/change":
		d := s.docs[p.DocumentID]
		d.mu.Lock()
		for _, c := range p.Changes {
			d.apply(c)
		}
		d.version = p.Version
		if !d.building {
			d.building = true
			go d.build(nil)
		}
		d.mu.Unlock()
	case "search/file":
		d := s.docs[p.DocumentID]
		background(func() any {
			d.mu.Lock()
			for d.index == nil || p.Wait && d.indexVer < p.Version {
				d.cond.Wait()
			}
			x, v := d.index, d.indexVer
			d.mu.Unlock()
			q := query.Parse(p.Query)
			hits, total := q.Run(x, maxHits, cancel)
			if total < 0 {
				return m{"cancelled": true}
			}
			return m{"version": v, "hits": hits, "total": total}
		})
	case "document/digest":
		d := s.docs[p.DocumentID]
		h := fnv.New32a()
		rs := d.index.Recs
		h.Write(unsafe.Slice((*byte)(unsafe.Pointer(&rs[0])), len(rs)*32))
		s.reply(r.ID, m{"digest": h.Sum32(), "records": len(rs), "problems": len(d.index.Problems)})
	case "workspace/index":
		background(func() any { return s.indexFiles(p, cancel) })
	case "search/workspace":
		background(func() any { return s.searchFiles(p, cancel) })
	case "search/cancel":
		if c, ok := s.cancels.Load(p.ID); ok {
			c.(*atomic.Bool).Store(true)
		}
	case "shutdown":
		s.reply(r.ID, nil)
		return false
	}
	return true
}

// build scans the document until the index matches its newest text. It returns
// false if the scan was cancelled. The caller must set building first.
func (d *document) build(cancel *atomic.Bool) bool {
	for {
		d.mu.Lock()
		src, lines, v := d.src, d.lines, d.version
		d.mu.Unlock()
		t := time.Now()
		x, ok := scan.Scan(src, d.json, lines, cancel)
		d.mu.Lock()
		if !ok {
			d.building = false
			d.mu.Unlock()
			return false
		}
		d.index, d.indexVer, d.scanMs = &x, v, ms(t)
		d.cond.Broadcast()
		if d.version == v {
			d.building = false
			d.mu.Unlock()
			return true
		}
		d.mu.Unlock()
	}
}

// apply applies a change to a copy of the text. A finished index keeps using the
// old text.
func (d *document) apply(c change) {
	x := scan.Index{Src: d.src, Lines: d.lines}
	a, b := query.Offset(&x, c.StartLine, c.StartCharacter), query.Offset(&x, c.EndLine, c.EndCharacter)
	src := make([]byte, 0, len(d.src)+len(c.Text)-int(b-a))
	src = append(append(append(src, d.src[:a]...), c.Text...), d.src[b:]...)
	lines := make([]int32, 0, len(d.lines)+strings.Count(c.Text, "\n"))
	lines = append(lines, d.lines[:c.StartLine+1]...)
	for i := range len(c.Text) {
		if c.Text[i] == '\n' {
			lines = append(lines, a+int32(i)+1)
		}
	}
	delta := int32(len(c.Text)) - (b - a)
	for _, l := range d.lines[c.EndLine+1:] {
		lines = append(lines, l+delta)
	}
	d.src, d.lines = src, lines
}

// indexFiles reads and indexes workspace files.
func (s *server) indexFiles(p params, cancel *atomic.Bool) any {
	workers := p.Workers
	if workers <= 0 {
		workers = runtime.GOMAXPROCS(0)
	}
	files := make([]file, len(p.Paths))
	var next atomic.Int64
	var wg sync.WaitGroup
	for range workers {
		wg.Go(func() {
			for !cancel.Load() {
				i := int(next.Add(1)) - 1
				if i >= len(p.Paths) {
					return
				}
				src, err := s.read(p.Paths[i])
				if err != nil {
					log.Fatal("cannot read a workspace file")
				}
				x, ok := scan.Scan(src, strings.HasSuffix(p.Paths[i], ".json"), nil, cancel)
				if !ok {
					return
				}
				x.Lines = nil // a search does not need line starts
				x.Recs = append(make([]scan.Record, 0, len(x.Recs)), x.Recs...)
				files[i] = file{p.Paths[i], x}
			}
		})
	}
	wg.Wait()
	if cancel.Load() {
		return m{"cancelled": true}
	}
	n := 0
	for i := range files {
		n += len(files[i].index.Recs)
	}
	s.filesMu.Lock()
	s.files = files
	s.filesMu.Unlock()
	return m{"records": n}
}

// read returns the contents of a file inside the workspace root.
func (s *server) read(path string) ([]byte, error) {
	f, err := s.root.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() || st.Size() > maxFile {
		return nil, fmt.Errorf("not a readable file")
	}
	b := make([]byte, st.Size())
	_, err = io.ReadFull(f, b)
	return b, err
}

// searchFiles searches the files that indexFiles indexed.
func (s *server) searchFiles(p params, cancel *atomic.Bool) any {
	s.filesMu.Lock()
	files := s.files
	s.filesMu.Unlock()
	workers := p.Workers
	if workers <= 0 {
		workers = runtime.GOMAXPROCS(0)
	}
	q := query.Parse(p.Query)
	type part struct {
		hits  []query.Hit
		total int
	}
	parts := make([]part, len(files))
	var next atomic.Int64
	var wg sync.WaitGroup
	for range workers {
		wg.Go(func() {
			// Each worker gets files in order, so its first maxHits hits are enough.
			left := maxHits
			for !cancel.Load() {
				i := int(next.Add(1)) - 1
				if i >= len(files) {
					return
				}
				h, n := q.Run(&files[i].index, left, nil)
				left -= len(h)
				for j := range h {
					h[j].File = files[i].path
				}
				parts[i] = part{h, n}
			}
		})
	}
	wg.Wait()
	if cancel.Load() {
		return m{"cancelled": true}
	}
	var hits []query.Hit
	total := 0
	for _, r := range parts {
		total += r.total
		hits = append(hits, r.hits[:min(len(r.hits), maxHits-len(hits))]...)
	}
	return m{"hits": hits, "total": total}
}
