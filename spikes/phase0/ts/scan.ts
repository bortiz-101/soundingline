// Line-by-line port of ../go/scan/scan.go. Both must produce identical records.
// Records live in one Int32Array, 8 ints each, same layout as the Go struct.
export const STRIDE = 8;
export const PARENT = 0, KEY_START = 1, KEY_END = 2, VAL_START = 3, VAL_END = 4, LINE = 5, INDEX = 6, META = 7;
// META = kind | val << 8 | flags << 16
export const DOC = 0, KEY = 1, ITEM = 2;
export const NULL = 0, SCALAR = 1, MAP = 2, SEQ = 3, BLOCK = 4, ALIAS = 5;
export const QUOTED = 1, MERGE = 2;

export interface Index {
  src: Uint8Array;
  recs: Int32Array; // may be longer than count * STRIDE
  count: number;
  lines: Int32Array;
  problems: { pos: number; msg: string }[];
  approx: boolean;
}

export type Alloc = (bytes: number) => ArrayBufferLike;
export type Cancelled = () => boolean;

/** At least n ints; uses all of a larger reused buffer, in whole records. */
const records = (alloc: Alloc, n: number) => {
  const b = alloc(n * 4);
  return new Int32Array(b, 0, (b.byteLength >> 5) * STRIDE || n);
};

const NL = 10, CR = 13, TAB = 9, SP = 32, HASH = 35, DQ = 34, SQ = 39, DASH = 45, DOT = 46, COLON = 58;
const LB = 91, RB = 93, LC = 123, RC = 125, COMMA = 44, STAR = 42, AMP = 38, BANG = 33, BSLASH = 92, SLASH = 47;

export function lineStarts(src: Uint8Array, alloc: Alloc): Int32Array;
export function lineStarts(src: Uint8Array, alloc: Alloc, cancelled: Cancelled): Int32Array | undefined;
export function lineStarts(src: Uint8Array, alloc: Alloc, cancelled?: Cancelled): Int32Array | undefined {
  let lines = records(alloc, Math.floor(src.length / 32) + 16);
  lines[0] = 0; // reused buffers are not zeroed
  let n = 1;
  for (let p = 0; p < src.length; p++) {
    if ((p & 0xfffff) === 0 && cancelled !== undefined && cancelled()) return undefined;
    if (src[p] === NL) {
      if (n === lines.length) {
        const bigger = records(alloc, lines.length * 2);
        bigger.set(lines);
        lines = bigger;
      }
      lines[n++] = p + 1;
    }
  }
  return lines.subarray(0, n);
}

/** Returns undefined when cancelled. */
export function scan(src: Uint8Array, json: boolean, lines: Int32Array | undefined, alloc: Alloc, cancelled?: Cancelled): Index | undefined {
  const s = new Scanner(src, json, lines ?? lineStarts(src, alloc), alloc, cancelled);
  s.run();
  if (s.stopped) return undefined;
  return { src, recs: s.recs, count: s.count, lines: s.lines, problems: s.problems, approx: s.approx };
}

const isWs = (c: number) => c === SP || c === TAB;

// Block frames: indent, seq, owner, cur, count. Flow frames: owner, cur, seq, value, count.
const F = 5;

class Scanner {
  src: Uint8Array;
  n: number;
  json: boolean;
  lines: Int32Array;
  recs: Int32Array;
  count = 0;
  problems: { pos: number; msg: string }[] = [];
  approx = false;
  stopped = false;
  private ln = 0;
  private docOpen = false;
  private lastEnd = 0;
  private fr = new Int32Array(64 * F);
  private top = -F; // offset of the top block frame
  private fl = new Int32Array(64 * F);
  private alloc: Alloc;
  private cancelled: Cancelled | undefined;

  constructor(src: Uint8Array, json: boolean, lines: Int32Array, alloc: Alloc, cancelled?: Cancelled) {
    this.src = src;
    this.n = src.length;
    this.json = json;
    this.lines = lines;
    this.alloc = alloc;
    this.cancelled = cancelled;
    this.recs = records(alloc, (Math.floor(src.length / 36) + 16) * STRIDE);
  }

  run(): void {
    if (this.json) {
      this.openDoc(0);
      const p = this.skipFlow(this.bom());
      if (p < this.n) this.flowNode(p);
      this.closeDoc();
      return;
    }
    const total = this.lines.length;
    while (this.ln < total && !this.stopped) {
      if ((this.ln & 1023) === 0 && this.isCancelled()) break;
      this.blockLine();
    }
    this.closeDoc();
  }

  private isCancelled(): boolean {
    if (this.cancelled !== undefined && this.cancelled()) this.stopped = true;
    return this.stopped;
  }

  private bom(): number {
    const s = this.src;
    return this.n >= 3 && s[0] === 0xef && s[1] === 0xbb && s[2] === 0xbf ? 3 : 0;
  }

  private problem(pos: number, msg: string): void {
    if (this.problems.length < 1000) this.problems.push({ pos, msg });
  }

  private pushFrame(indent: number, seq: number, owner: number): void {
    this.top += F;
    if (this.top === this.fr.length) {
      const b = new Int32Array(this.fr.length * 2);
      b.set(this.fr);
      this.fr = b;
    }
    const f = this.fr, t = this.top;
    f[t] = indent; f[t + 1] = seq; f[t + 2] = owner; f[t + 3] = 0; f[t + 4] = 0;
  }

  private openDoc(p: number): void {
    this.docOpen = true;
    const d = this.count;
    this.rec(-1, p, p, -1, DOC);
    this.lastEnd = p;
    this.top = -F;
    this.pushFrame(-1, 0, d);
    this.fr[this.top + 3] = d;
  }

  private closeDoc(): void {
    if (!this.docOpen) return;
    while (this.top >= 0) this.pop();
    this.docOpen = false;
  }

  private pop(): void {
    this.recs[this.fr[this.top + 2] * STRIDE + VAL_END] = this.lastEnd;
    this.top -= F;
  }

  private lineEnd(l: number): number {
    let e = this.n;
    if (l + 1 < this.lines.length) e = this.lines[l + 1] - 1;
    if (e > this.lines[l] && this.src[e - 1] === CR) e--;
    return e;
  }

  private skipWs(p: number, e: number): number {
    const s = this.src;
    while (p < e && isWs(s[p])) p++;
    return p;
  }

  private trim(p: number, e: number): number {
    const s = this.src;
    while (e > p && isWs(s[e - 1])) e--;
    return e;
  }

  private marker(p: number, c: number): boolean {
    const s = this.src;
    if (p + 3 > this.n || s[p] !== c || s[p + 1] !== c || s[p + 2] !== c) return false;
    if (p + 3 === this.n) return true;
    const d = s[p + 3];
    return d === SP || d === TAB || d === NL || d === CR;
  }

  private lineAfter(p: number): void {
    this.lineOf(p);
    this.ln++;
  }

  private lineOf(p: number): void {
    const l = this.lines;
    while (this.ln + 1 < l.length && l[this.ln + 1] <= p) this.ln++;
  }

  private templ(p: number): boolean {
    return p + 1 < this.n && this.src[p] === LC && this.src[p + 1] === LC;
  }

  private templEnd(p: number): number {
    const s = this.src;
    this.approx = true;
    for (let q = p + 2; q + 1 < this.n; q++) {
      if (s[q] === RC && s[q + 1] === RC) return q + 2;
      if (s[q] === NL && this.marker(q + 1, DASH)) break;
    }
    this.problem(p, 'unclosed template');
    return p + 2;
  }

  private blockLine(): void {
    const s = this.src;
    let start = this.lines[this.ln];
    if (this.ln === 0) start = this.bom();
    const e = this.lineEnd(this.ln);
    let p = start;
    while (p < e && s[p] === SP) p++;
    const col = p - start;
    p = this.skipWs(p, e);
    if (p >= e || s[p] === HASH) { this.ln++; return; }
    const c = s[p];
    if (col === 0) {
      if (c === DASH && this.marker(p, DASH)) {
        this.closeDoc();
        this.openDoc(p);
        p = this.skipWs(p + 3, e);
        if (p >= e || s[p] === HASH) { this.ln++; return; }
        this.node(p, e, p - start);
        return;
      }
      if (c === DOT && this.marker(p, DOT)) { this.closeDoc(); this.ln++; return; }
      if (c === 37 && !this.docOpen) { this.ln++; return; }
    }
    if (!this.docOpen) this.openDoc(p);
    if (c === LC && this.templ(p)) {
      const q = this.templEnd(p);
      const l = this.ln;
      this.lineOf(q - 1);
      const le = this.lineEnd(this.ln);
      if (this.skipWs(q, le) >= le) { this.ln++; return; }
      this.ln = l;
    }
    this.node(p, e, col);
  }

  private node(p: number, e: number, col: number): void {
    const s = this.src;
    const start = p - col;
    for (;;) {
      const c = s[p];
      if (c === DASH && (p + 1 === e || isWs(s[p + 1]))) {
        this.addItem(col, p);
        p = this.skipWs(p + 1, e);
        if (p >= e || s[p] === HASH) { this.ln++; return; }
        col = p - start;
        continue;
      }
      if (c === 63 && (p + 1 === e || isWs(s[p + 1]))) {
        p = this.skipWs(p + 1, e);
        if (p >= e) { this.problem(p, 'unsupported complex key'); this.ln++; return; }
        let q = this.plainEnd(p, e);
        let fl = 0, ks = p, ke = this.trim(p, q);
        if (s[p] === DQ || s[p] === SQ) {
          q = this.quoteEnd(p);
          ks = p + 1; ke = q - 1; fl = QUOTED;
        }
        this.addKey(col, ks, ke, fl);
        this.lastEnd = q;
        this.lineAfter(q - 1);
        return;
      }
      if (c === COLON && (p + 1 === e || isWs(s[p + 1]))) {
        while (this.fr[this.top] > col || this.fr[this.top] === col && this.fr[this.top + 1] !== 0) this.pop();
        if (this.fr[this.top] === col) { this.value(this.skipWs(p + 1, e), e, col); return; }
      }
      break;
    }
    while (s[p] === AMP || s[p] === BANG) {
      while (p < e && !isWs(s[p])) p++;
      p = this.skipWs(p, e);
      if (p >= e || s[p] === HASH) { this.ln++; return; }
    }
    const c = s[p];
    if (c === DQ || c === SQ) {
      const q = this.quoteEnd(p);
      if (q <= e) {
        const a = this.skipWs(q, e);
        if (a < e && s[a] === COLON && (a + 1 === e || isWs(s[a + 1]))) {
          this.addKey(col, p + 1, q - 1, QUOTED);
          this.value(this.skipWs(a + 1, e), e, col);
          return;
        }
      }
      this.setVal(p, q, SCALAR);
      this.lineAfter(q - 1);
      return;
    }
    if (c === 124 || c === 62) { this.blockScalar(p, this.fr[this.top]); return; }
    if ((c === LC || c === LB) && !this.templ(p)) {
      const q = this.flowNode(p);
      this.lineAfter(q - 1);
      return;
    }
    const q = this.plainEnd(p, e);
    if (q < e && s[q] === COLON) {
      this.addKey(col, p, this.trim(p, q), 0);
      this.value(this.skipWs(q + 1, e), e, col);
      return;
    }
    this.plain(p, this.trim(p, q), this.fr[this.top]);
  }

  private plainEnd(p: number, e: number): number {
    const s = this.src;
    for (let j = p; j < e; j++) {
      const c = s[j];
      if (c === COLON) {
        if (j + 1 === e || isWs(s[j + 1])) return j;
      } else if (c === HASH) {
        if (j > p && isWs(s[j - 1])) return j;
      } else if (c === LC && this.templ(j)) {
        j = this.templEnd(j) - 1;
      }
    }
    return e;
  }

  private value(p: number, e: number, indent: number): void {
    const s = this.src;
    if (p >= e || s[p] === HASH) { this.ln++; return; }
    while (s[p] === AMP || s[p] === BANG) {
      while (p < e && !isWs(s[p])) p++;
      p = this.skipWs(p, e);
      if (p >= e || s[p] === HASH) { this.ln++; return; }
    }
    const c = s[p];
    if (c === DQ || c === SQ) {
      const q = this.quoteEnd(p);
      this.setVal(p, q, SCALAR);
      this.lineAfter(q - 1);
    } else if (c === 124 || c === 62) {
      this.blockScalar(p, indent);
    } else if ((c === LC || c === LB) && !this.templ(p)) {
      const q = this.flowNode(p);
      this.lineAfter(q - 1);
    } else {
      let q = p;
      while (q < e && !(s[q] === HASH && isWs(s[q - 1]))) {
        if (s[q] === LC && this.templ(q)) q = this.templEnd(q) - 1;
        q++;
      }
      this.plain(p, this.trim(p, q), indent);
    }
  }

  private plain(p: number, end: number, indent: number): void {
    const s = this.src;
    const val = s[p] === STAR ? ALIAS : SCALAR;
    this.lineOf(end - 1);
    for (this.ln++; this.ln < this.lines.length; this.ln++) {
      const start = this.lines[this.ln];
      const e = this.lineEnd(this.ln);
      let q = start;
      while (q < e && s[q] === SP) q++;
      if (q - start <= indent && q < e) break;
      q = this.skipWs(q, e);
      if (q >= e) continue;
      if (s[q] === HASH || this.templ(q) || indent < 0 && (this.marker(start, DASH) || this.marker(start, DOT))) break;
      const t = this.plainEnd(q, e);
      if (t < e && s[t] === COLON) { this.problem(q, 'mapping inside a scalar'); break; }
      end = this.trim(q, t);
      if (t < e) { this.ln++; break; }
    }
    this.setVal(p, end, val);
  }

  private blockScalar(p: number, indent: number): void {
    const s = this.src;
    let end = this.lineEnd(this.ln);
    for (this.ln++; this.ln < this.lines.length; this.ln++) {
      const start = this.lines[this.ln];
      const e = this.lineEnd(this.ln);
      let q = start;
      while (q < e && q - start <= indent && s[q] === SP) q++;
      if (q - start <= indent) {
        q = this.skipWs(q, e);
        if (q < e && !this.templ(q)) break;
        if (q < e) this.approx = true;
        continue;
      }
      if (indent < 0 && (this.marker(start, DASH) || this.marker(start, DOT))) break;
      end = e;
    }
    this.setVal(p, end, BLOCK);
  }

  private quoteEnd(p: number): number {
    const s = this.src, c = s[p], n = this.n;
    for (let q = p + 1; q < n; q++) {
      const d = s[q];
      if (d === c) {
        if (c === SQ && q + 1 < n && s[q + 1] === SQ) { q++; continue; }
        return q + 1;
      }
      if (d === BSLASH && c === DQ) q++;
      else if (d === NL && !this.json && this.marker(q + 1, DASH)) return this.unclosedQuote(p);
    }
    return this.unclosedQuote(p);
  }

  private unclosedQuote(p: number): number {
    this.problem(p, 'unclosed quote');
    const i = this.src.indexOf(NL, p);
    return i < 0 ? this.n : i;
  }

  private setVal(p: number, e: number, val: number): void {
    const r = this.fr[this.top + 3] * STRIDE, x = this.recs;
    if ((x[r + META] >> 8 & 255) !== NULL) {
      this.problem(p, 'second value');
      this.lastEnd = e;
      return;
    }
    x[r + VAL_START] = p; x[r + VAL_END] = e; x[r + META] |= val << 8;
    this.lastEnd = e;
  }

  private setKind(r: number, val: number): void {
    this.recs[r + META] = this.recs[r + META] & ~0xff00 | val << 8;
  }

  private open(owner: number, p: number, val: number): void {
    const r = owner * STRIDE;
    const old = this.recs[r + META] >> 8 & 255;
    if (old !== NULL && old !== val) this.problem(p, 'second value');
    this.setKind(r, val);
    this.recs[r + VAL_START] = p;
  }

  private addKey(col: number, ks: number, ke: number, flags: number): void {
    while (this.fr[this.top] > col || this.fr[this.top] === col && this.fr[this.top + 1] !== 0) this.pop();
    if (this.fr[this.top] < col) {
      const cur = this.fr[this.top + 3];
      this.open(cur, ks, MAP);
      this.pushFrame(col, 0, cur);
    }
    const i = this.rec(this.fr[this.top + 2], ks, ke, -1, KEY | flags << 16);
    this.fr[this.top + 3] = i;
  }

  private addItem(col: number, p: number): void {
    while (this.fr[this.top] > col) this.pop();
    if (this.fr[this.top] < col || this.fr[this.top + 1] === 0) {
      const cur = this.fr[this.top + 3];
      this.open(cur, p, SEQ);
      this.pushFrame(col, 1, cur);
    }
    const t = this.top;
    const i = this.rec(this.fr[t + 2], p, p, this.fr[t + 4], ITEM);
    this.fr[t + 3] = i;
    this.fr[t + 4]++;
  }

  private rec(parent: number, ks: number, ke: number, index: number, meta: number): number {
    if (ke - ks === 2 && this.src[ks] === 60 && this.src[ks + 1] === 60) meta |= MERGE << 16;
    const r = this.count * STRIDE;
    if (r === this.recs.length) {
      const b = records(this.alloc, this.recs.length * 2);
      b.set(this.recs);
      this.recs = b;
    }
    const x = this.recs;
    x[r] = parent; x[r + 1] = ks; x[r + 2] = ke; x[r + 3] = ke; x[r + 4] = ke; x[r + 5] = this.ln; x[r + 6] = index; x[r + 7] = meta;
    this.lastEnd = ke;
    return this.count++;
  }

  private skipFlow(p: number): number {
    const s = this.src, n = this.n, json = this.json;
    while (p < n) {
      const c = s[p];
      if (c === SP || c === TAB || c === CR) p++;
      else if (c === NL) {
        p++;
        if (!json && this.marker(p, DASH)) return n;
      } else if (c === HASH && !json || c === SLASH && json && p + 1 < n && s[p + 1] === SLASH) {
        const i = s.indexOf(NL, p);
        if (i < 0) return n;
        p = i;
      } else if (c === SLASH && json && p + 1 < n && s[p + 1] === STAR) {
        let i = p + 2;
        while (i + 1 < n && !(s[i] === STAR && s[i + 1] === SLASH)) i++;
        if (i + 1 >= n) return n;
        p = i + 2;
      } else return p;
    }
    return p;
  }

  private flowNode(p: number): number {
    const s = this.src, json = this.json;
    let end = p;
    const c0 = s[p];
    if (c0 !== LC && c0 !== LB) {
      const q = this.flowScalar(p);
      this.setVal(p, q, SCALAR);
      return q;
    }
    let t = this.openFlow(-F, this.fr[this.top + 3], p);
    p++;
    for (let steps = 0; ; steps++) {
      if ((steps & 4095) === 0 && this.isCancelled()) return this.n;
      const prev = p;
      p = this.skipFlow(p);
      if (p >= this.n) {
        this.problem(end, 'unclosed flow collection');
        for (let i = t; i >= 0; i -= F) this.recs[this.fl[i] * STRIDE + VAL_END] = end;
        this.lastEnd = end;
        return Math.max(end, prev);
      }
      const fl = this.fl;
      const c = s[p];
      if (c === COMMA) { fl[t + 1] = -1; fl[t + 3] = 0; p++; continue; }
      if (c === RB || c === RC) {
        p++;
        end = p;
        this.recs[fl[t] * STRIDE + VAL_END] = p;
        this.lastEnd = p;
        t -= F;
        if (t < 0) return p;
        continue;
      }
      if (c === COLON) { p++; fl[t + 3] = 1; continue; }
      if (c === AMP || c === BANG) {
        while (p < this.n && !isWs(s[p]) && s[p] !== NL && s[p] !== COMMA) p++;
        continue;
      }
      this.lineOf(p);
      const open = (c === LC || c === LB) && (json || !this.templ(p));
      const seq = fl[t + 2] !== 0, value = fl[t + 3] !== 0;
      if (seq && !value) fl[t + 1] = this.rec(fl[t], p, p, fl[t + 4]++, ITEM);
      if (open) {
        if (fl[t + 1] < 0) {
          this.problem(p, 'unsupported complex key');
          fl[t + 1] = this.rec(fl[t], p, p, -1, KEY);
        }
        t = this.openFlow(t, fl[t + 1], p);
        p++;
        end = p;
        continue;
      }
      const q = this.flowScalar(p);
      let ks = p, ke = q, flags = 0;
      if ((c === DQ || c === SQ) && q > p + 1) { ks = p + 1; ke = q - 1; flags = QUOTED; }
      if (seq && !value && !json) {
        const a = this.skipFlow(q);
        if (a < this.n && s[a] === COLON) {
          const item = fl[t + 1];
          this.setKind(item * STRIDE, MAP);
          this.recs[item * STRIDE + VAL_START] = p;
          fl[t + 1] = this.rec(item, ks, ke, -1, KEY | flags << 16);
          p = end = q;
          continue;
        }
      }
      if (!seq && !value) {
        fl[t + 1] = this.rec(fl[t], ks, ke, -1, KEY | flags << 16);
      } else if (fl[t + 1] >= 0) {
        const r = fl[t + 1] * STRIDE, x = this.recs;
        x[r + VAL_START] = p; x[r + VAL_END] = q;
        this.setKind(r, c === STAR ? ALIAS : SCALAR);
        if (seq && value) x[x[r + PARENT] * STRIDE + VAL_END] = q;
      }
      p = end = q;
      this.lastEnd = q;
    }
  }

  private openFlow(t: number, owner: number, p: number): number {
    const seq = this.src[p] === LB;
    const r = owner * STRIDE;
    this.setKind(r, seq ? SEQ : MAP);
    this.recs[r + VAL_START] = p;
    t += F;
    if (t === this.fl.length) {
      const b = new Int32Array(this.fl.length * 2);
      b.set(this.fl);
      this.fl = b;
    }
    const f = this.fl;
    f[t] = owner; f[t + 1] = -1; f[t + 2] = seq ? 1 : 0; f[t + 3] = 0; f[t + 4] = 0;
    return t;
  }

  private flowScalar(p: number): number {
    const s = this.src, n = this.n, json = this.json;
    if (s[p] === DQ || s[p] === SQ && !json) return this.quoteEnd(p);
    let q = p, end = p;
    while (q < n) {
      const c = s[q];
      if (c === COMMA || c === LB || c === RB || c === LC || c === RC) {
        if (c === LC && !json && this.templ(q)) { q = this.templEnd(q); end = q; continue; }
        break;
      }
      if (c === COLON) {
        if (json || q + 1 >= n) break;
        const d = s[q + 1];
        if (d === SP || d === TAB || d === NL || d === CR || d === COMMA || d === LB || d === RB || d === LC || d === RC) break;
      } else if (c === HASH) {
        if (q > p && isWs(s[q - 1])) break;
      } else if (c === SP || c === TAB || c === CR) {
        q++;
        continue;
      } else if (c === NL) {
        if (json || this.marker(q + 1, DASH)) break;
        q++;
        continue;
      }
      q++;
      end = q;
    }
    return Math.max(end, p + 1);
  }
}
