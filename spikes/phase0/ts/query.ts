// Port of ../go/query/query.go.
import { BLOCK, DOC, INDEX, ITEM, KEY, KEY_END, KEY_START, LINE, META, PARENT, SCALAR, STRIDE, VAL_END, VAL_START, type Cancelled, type Index } from './scan.ts';

const S_KEY = 0, S_INDEX = 1, S_ANY = 2, S_DEEP = 3;
interface Seg { typ: number; name: Uint8Array; n: number }
export interface Hit { path: string; line: number; char: number; end: number; file?: string }

const enc = new TextEncoder();
const lower = (c: number) => (c >= 65 && c <= 90 ? c + 32 : c);
const seg = (typ: number, name = '', n = 0): Seg => ({ typ, name: enc.encode(name), n });

export class Query {
  private segs: Seg[] = [];
  private rooted = false;
  private fold: boolean;
  private value = enc.encode('');
  private kind = '';
  private name = '';

  constructor(q: string) {
    if (q.startsWith('@')) {
      const sp = q.indexOf(' ');
      const res = sp < 0 ? q.slice(1) : q.slice(1, sp);
      q = sp < 0 ? '' : q.slice(sp + 1);
      const sl = res.indexOf('/');
      this.kind = sl < 0 ? res : res.slice(0, sl);
      this.name = sl < 0 ? '' : res.slice(sl + 1);
    }
    this.fold = q.toLowerCase() === q;
    let buf = '', quoted = false;
    const flush = () => {
      if (buf === '' && !quoted) return;
      this.segs.push(quoted ? seg(S_KEY, buf) : buf === '*' ? seg(S_ANY) : buf === '**' ? seg(S_DEEP) : seg(S_KEY, buf));
      buf = '';
      quoted = false;
    };
    for (let i = 0; i < q.length; i++) {
      const c = q[i];
      if (c === '"') {
        quoted = true;
        for (i++; i < q.length && q[i] !== '"'; i++) buf += q[i];
      } else if (c === '.') {
        if (i === 0) this.rooted = true;
        flush();
      } else if (c === '[') {
        flush();
        const j = q.indexOf(']', i);
        if (j < 0) return;
        this.segs.push(seg(S_INDEX, '', Number(q.slice(i + 1, j))));
        i = j;
      } else if (c === ':' && q[i + 1] === ' ') {
        flush();
        this.value = enc.encode(q.slice(i + 2).trim());
        return;
      } else buf += c;
    }
    flush();
  }

  private equal(b: Uint8Array, p: number, e: number, s: Uint8Array): boolean {
    if (e - p !== s.length) return false;
    for (let i = 0; i < s.length; i++) {
      const c = b[p + i];
      if (c !== s[i] && !(this.fold && lower(c) === s[i])) return false;
    }
    return true;
  }

  private contains(b: Uint8Array, p: number, e: number, s: Uint8Array): boolean {
    const n = s.length;
    if (n === 0) return true;
    const c = s[0], fold = this.fold;
    for (; p + n <= e; p++) {
      const d = b[p];
      if ((d === c || fold && lower(d) === c) && this.equal(b, p, p + n, s)) return true;
    }
    return false;
  }

  private up(x: Index, e: number, s: number): boolean {
    const r = x.recs;
    if (s < 0) {
      if (!this.rooted) return true;
      while ((r[e * STRIDE + META] & 255) === ITEM) e = r[e * STRIDE];
      return (r[e * STRIDE + META] & 255) === DOC;
    }
    const g = this.segs[s];
    if (g.typ === S_INDEX) {
      const o = e * STRIDE;
      return (r[o + META] & 255) === ITEM && r[o + INDEX] === g.n && this.up(x, r[o], s - 1);
    }
    if (g.typ === S_DEEP && this.up(x, e, s - 1)) return true;
    while ((r[e * STRIDE + META] & 255) === ITEM) e = r[e * STRIDE];
    const o = e * STRIDE;
    if ((r[o + META] & 255) === DOC) return false;
    if (g.typ === S_KEY) return this.equal(x.src, r[o + KEY_START], r[o + KEY_END], g.name) && this.up(x, r[o], s - 1);
    if (g.typ === S_ANY) return this.up(x, r[o], s - 1);
    return this.up(x, r[o], s);
  }

  private match(x: Index, i: number): boolean {
    const r = x.recs, o = i * STRIDE, kind = r[o + META] & 255;
    const last = this.segs.length - 1;
    if (last >= 0) {
      const g = this.segs[last];
      if (g.typ === S_INDEX) {
        if (kind !== ITEM || r[o + INDEX] !== g.n) return false;
      } else if (kind !== KEY || g.typ === S_KEY && !this.contains(x.src, r[o + KEY_START], r[o + KEY_END], g.name)) return false;
      if ((last > 0 || this.rooted) && !this.up(x, r[o + PARENT], last - 1)) return false;
    } else if (kind !== KEY) return false;
    if (this.value.length === 0) return true;
    const v = r[o + META] >> 8 & 255;
    return (v === SCALAR || v === BLOCK) && this.contains(x.src, r[o + VAL_START], r[o + VAL_END], this.value);
  }

  private resource(x: Index, d: number): boolean {
    let kind = false, name = this.name === '', meta = -1;
    for (let i = d + 1; i < x.count; i++) {
      const o = i * STRIDE, parent = x.recs[o];
      if ((x.recs[o + META] & 255) === DOC) break;
      if (parent === d) {
        const k = text(x, x.recs[o + KEY_START], x.recs[o + KEY_END]);
        if (k === 'kind') {
          if (unquoted(x, o) !== this.kind) return false;
          kind = true;
        }
        if (k === 'metadata') meta = i;
      } else if (parent === meta && text(x, x.recs[o + KEY_START], x.recs[o + KEY_END]) === 'name') {
        if (this.name !== '' && unquoted(x, o) !== this.name) return false;
        name = true;
      }
      if (kind && name) return true;
    }
    return false;
  }

  /** Counts all matches, returns the first `limit`; undefined when cancelled. */
  run(x: Index, limit: number, cancelled?: Cancelled): { hits: Hit[]; total: number } | undefined {
    const hits: Hit[] = [];
    let total = 0, skip = false;
    for (let i = 0; i < x.count; i++) {
      if ((i & 8191) === 0 && cancelled !== undefined && cancelled()) return undefined;
      if ((x.recs[i * STRIDE + META] & 255) === DOC) {
        skip = this.kind !== '' && !this.resource(x, i);
        continue;
      }
      if (skip || !this.match(x, i)) continue;
      total++;
      if (hits.length < limit) hits.push(hit(x, i));
    }
    return { hits, total };
  }
}

// TextDecoder refuses views on shared memory; Buffer does not.
const text = (x: Index, p: number, e: number) => Buffer.from(x.src.buffer, x.src.byteOffset + p, e - p).toString('utf8');

function unquoted(x: Index, o: number): string {
  const s = text(x, x.recs[o + VAL_START], x.recs[o + VAL_END]);
  return s.length > 1 && (s[0] === '"' || s[0] === "'") ? s.slice(1, -1) : s;
}

function hit(x: Index, i: number): Hit {
  const o = i * STRIDE, ks = x.recs[o + KEY_START];
  let ls = ks;
  while (ls > 0 && x.src[ls - 1] !== 10) ls--;
  const char = utf16Len(x.src, ls, ks);
  return { path: path(x, i), line: x.recs[o + LINE], char, end: char + utf16Len(x.src, ks, x.recs[o + KEY_END]) };
}

function utf16Len(b: Uint8Array, p: number, e: number): number {
  let n = 0;
  for (; p < e; p++) {
    const c = b[p];
    if ((c & 0xc0) !== 0x80) n++;
    if (c >= 0xf0) n++;
  }
  return n;
}

function path(x: Index, i: number): string {
  let out = '';
  for (let o = i * STRIDE; (x.recs[o + META] & 255) !== DOC; o = x.recs[o] * STRIDE) {
    if ((x.recs[o + META] & 255) === ITEM) { out = `[${x.recs[o + INDEX]}]${out}`; continue; }
    const k = text(x, x.recs[o + KEY_START], x.recs[o + KEY_END]);
    out = '.' + (k === '' || /[.[\]"*: @]/.test(k) ? `"${k}"` : k) + out;
  }
  return out;
}

/** Converts a line and UTF-16 column to a byte offset. */
export function offset(src: Uint8Array, lines: Int32Array, line: number, char: number): number {
  let p = lines[line];
  while (char > 0 && p < src.length) {
    const c = src[p];
    p += c < 0x80 ? 1 : c < 0xe0 ? 2 : c < 0xf0 ? 3 : 4;
    char -= c >= 0xf0 ? 2 : 1;
  }
  return p;
}
