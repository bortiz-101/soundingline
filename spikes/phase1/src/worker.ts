// One worker is enough for a prototype; the product splits indexing and queries.
import { parentPort } from 'node:worker_threads';
import { Query, type Hit } from '../../phase0/ts/query.ts';
import { DOC, KEY_END, KEY_START, LINE, META, scan, STRIDE, VAL_END, VAL_START, type Index } from '../../phase0/ts/scan.ts';

export type Request =
  | { type: 'open'; key: string; json: boolean; src: Uint8Array }
  | { type: 'search'; id: number; key: string; query: string };
export interface Match extends Hit { resource: string }
export interface Response { id: number; key: string; hits: Match[]; total: number; approx: boolean }

let current: { key: string; index: Index } | undefined;

parentPort!.on('message', (m: Request) => {
  if (m.type === 'open') {
    current = { key: m.key, index: scan(m.src, m.json, undefined, (n) => new ArrayBuffer(n))! };
    return;
  }
  if (current?.key !== m.key) return;
  const { hits, total } = new Query(m.query).run(current.index, 200)!;
  const res: Response = { id: m.id, key: m.key, hits: name(current.index, hits), total, approx: current.index.approx };
  parentPort!.postMessage(res);
});

/** Adds "Kind/name" of the document that holds each hit. Hits and records are both in file order. */
function name(x: Index, hits: Hit[]): Match[] {
  const out: Match[] = [];
  let next = 0, resource = '';
  for (const h of hits) {
    while (next < x.count && (x.recs[next * STRIDE + META] & 255) === DOC && x.recs[next * STRIDE + LINE] <= h.line) {
      const doc = next;
      let kind = '', title = '', meta = -1;
      for (next++; next < x.count && (x.recs[next * STRIDE + META] & 255) !== DOC; next++) {
        const o = next * STRIDE, parent = x.recs[o];
        if (parent !== doc && (parent !== meta || meta < 0)) continue;
        const k = text(x, o + KEY_START, o + KEY_END);
        if (parent === doc && k === 'kind') kind = text(x, o + VAL_START, o + VAL_END);
        else if (parent === doc && k === 'metadata') meta = next;
        else if (parent === meta && k === 'name') title = text(x, o + VAL_START, o + VAL_END);
      }
      resource = [kind, title].filter(Boolean).join('/');
    }
    out.push({ ...h, resource });
  }
  return out;
}

const text = (x: Index, a: number, b: number) => Buffer.from(x.src.buffer, x.src.byteOffset + x.recs[a], x.recs[b] - x.recs[a]).toString('utf8');
