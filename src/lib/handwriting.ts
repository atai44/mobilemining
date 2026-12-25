// Handwriting recogniser. Compares drawn strokes with stroke templates (handwriting/strokes.csv)
// by position, shape and direction. Stroke order barely matters and the stroke count may be off
// by a few. Templates come from KanjiVG (CC BY-SA 3.0, Ulrich Apel), commonest characters first.

export type Stroke = [number, number][];

const N = 5;
const A = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_';
const D: Record<string, number> = {};
[...A].forEach((c, i) => (D[c] = i / 63));

function resample(P: Stroke, n: number): Stroke {
  const L = [0];
  for (let i = 1; i < P.length; i++) L.push(L[i - 1] + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]));
  const T = L[L.length - 1], o: Stroke = [];
  if (!T) return Array(n).fill(P[0]);
  for (let k = 0, j = 0; k < n; k++) {
    const q = (T * k) / (n - 1);
    while (j < P.length - 2 && L[j + 1] < q) j++;
    const s = Math.min(1, (q - L[j]) / (L[j + 1] - L[j] || 1));
    o.push([P[j][0] + s * (P[j + 1][0] - P[j][0]), P[j][1] + s * (P[j + 1][1] - P[j][1])]);
  }
  return o;
}

/** The strokes as N points each, scaled so the character fills a square. */
function norm(S: Stroke[]): Float32Array {
  const st = S.map((s) => resample(s, N)), q = st.flat(), xs = q.map((p) => p[0]), ys = q.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const m = Math.max(x1 - x0, y1 - y0, 1e-6), w = Math.max(x1 - x0, 0.4 * m), h = Math.max(y1 - y0, 0.4 * m);
  const o = new Float32Array(st.length * N * 2);
  q.forEach((p, i) => { o[2 * i] = 0.5 + (p[0] - (x0 + x1) / 2) / w; o[2 * i + 1] = 0.5 + (p[1] - (y0 + y1) / 2) / h; });
  return o;
}

/** Distance between stroke i of a and stroke j of b; drawing it backwards costs a little. */
function sd(a: Float32Array, i: number, b: Float32Array, j: number): number {
  let f = 0, r = 0;
  i *= 2 * N; j *= 2 * N;
  for (let k = 0; k < N; k++) {
    const x = a[i + 2 * k], y = a[i + 2 * k + 1], u = x - b[j + 2 * k], v = y - b[j + 2 * k + 1], p = x - b[j + 2 * (N - 1 - k)], q = y - b[j + 2 * (N - 1 - k) + 1];
    f += Math.sqrt(u * u + v * v); r += Math.sqrt(p * p + q * q);
  }
  f /= N; r = r / N + 0.06;
  return f < r ? f : r;
}

/** Cheaper version for the first pass: start, middle and end only. */
function sq(a: Float32Array, i: number, b: Float32Array, j: number): number {
  let f = 0, r = 0;
  i *= 2 * N; j *= 2 * N;
  for (let k = 0; k < N; k += 2) {
    const x = a[i + 2 * k], y = a[i + 2 * k + 1], u = x - b[j + 2 * k], v = y - b[j + 2 * k + 1], p = x - b[j + 2 * (N - 1 - k)], q = y - b[j + 2 * (N - 1 - k) + 1];
    f += Math.sqrt(u * u + v * v); r += Math.sqrt(p * p + q * q);
  }
  f /= 3; r = r / 3 + 0.06;
  return f < r ? f : r;
}

/** Cost of the best one-to-one pairing of rows and columns of the n×n cost matrix C. */
function hungarian(C: Float64Array, n: number): number {
  const u = new Float64Array(n + 1), v = new Float64Array(n + 1), p = new Int32Array(n + 1), way = new Int32Array(n + 1);
  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const mv = new Float64Array(n + 1).fill(1e9), us = new Uint8Array(n + 1);
    do {
      us[j0] = 1;
      const i0 = p[j0];
      let d = 1e9, j1 = 0;
      for (let j = 1; j <= n; j++) if (!us[j]) {
        const c = C[(i0 - 1) * n + j - 1] - u[i0] - v[j];
        if (c < mv[j]) { mv[j] = c; way[j] = j0; }
        if (mv[j] < d) { d = mv[j]; j1 = j; }
      }
      for (let j = 0; j <= n; j++) if (us[j]) { u[p[j]] += d; v[j] -= d; } else mv[j] -= d;
      j0 = j1;
    } while (p[j0]);
    do { const j1 = way[j0]; p[j0] = p[j1]; j0 = j1; } while (j0);
  }
  return -v[0];
}

const MISS = 0.3, PRIOR = 0.009;

export interface Recognizer {
  has(k: string): boolean;
  size: number;
  /** The characters the strokes look most like, best first (d: smaller is closer). */
  match(strokes: Stroke[], top?: number): { k: string; d: number }[];
}

/** A recogniser over the templates in `csv` ("character,strokes" lines after a heading, commonest first). */
export function Recog(csv: string): Recognizer {
  const T = csv.trim().split('\n').slice(1).map((l, r) => {
    const i = l.indexOf(','), k = l.slice(0, i), s = l.slice(i + 1), v = new Float32Array(s.length);
    for (let q = 0; q < s.length; q++) v[q] = D[s[q]];
    return { k, v, n: s.length / 2 / N, pr: PRIOR * Math.log(1 + r / 300) };
  });
  const has = new Set(T.map((t) => t.k));
  return {
    has: (k) => has.has(k),
    size: T.length,
    match(S, top = 5) {
      S = S.filter((s) => s.length);
      if (!S.length) return [];
      const a = norm(S), n = S.length, slack = 1 + Math.floor(n / 4), c: [number, (typeof T)[number]][] = [];
      for (const t of T) {
        const m = t.n;
        if (m < n - slack || m > n + slack + 1) continue;
        let x = 0;
        const col = new Float32Array(m).fill(9);
        for (let i = 0; i < n; i++) {
          let b = 9;
          for (let j = 0; j < m; j++) { const d = sq(a, i, t.v, j); if (d < b) b = d; if (d < col[j]) col[j] = d; }
          x += Math.min(b, MISS);
        }
        for (let j = 0; j < m; j++) x += Math.min(col[j], MISS);
        c.push([x / (n + m) + 0.012 * Math.abs(n - m), t]);
      }
      c.sort((p, q) => p[0] - q[0]);
      return c.slice(0, 60).map(([x, t]) => {
        const m = t.n, z = Math.max(n, m), C = new Float64Array(z * z).fill(MISS);
        for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) C[i * z + j] = sd(a, i, t.v, j) + 0.004 * Math.min(5, Math.abs(i - j));
        return { k: t.k, d: hungarian(C, z) / z + 0.35 * x + t.pr };
      }).sort((p, q) => p.d - q.d).slice(0, top);
    },
  };
}

/** Kana that are also written small: the same shape, so the small one is offered beside the full-size one. */
const SMALL: Record<string, string> = {
  あ: 'ぁ', い: 'ぃ', う: 'ぅ', え: 'ぇ', お: 'ぉ', つ: 'っ', や: 'ゃ', ゆ: 'ゅ', よ: 'ょ', わ: 'ゎ',
  ア: 'ァ', イ: 'ィ', ウ: 'ゥ', エ: 'ェ', オ: 'ォ', ツ: 'ッ', ヤ: 'ャ', ユ: 'ュ', ヨ: 'ョ', ワ: 'ヮ', カ: 'ヵ', ケ: 'ヶ',
};

/** Candidates for the drawn strokes: the closest characters, with the small form after one of the best three kana (no kana at all with `kana` off: Chinese). */
export function candidates(rec: Recognizer, strokes: Stroke[], top = 12, kana = true): string[] {
  const out: string[] = [];
  rec.match(strokes, kana ? top : top * 2).filter((m) => kana || !/[\u3040-\u30ff]/.test(m.k)).slice(0, top).forEach((m, i) => {
    out.push(m.k);
    if (i < 3 && SMALL[m.k]) out.push(SMALL[m.k]);
  });
  return [...new Set(out)];
}

let loading: Promise<Recognizer> | null = null;
/** The recogniser, with its templates fetched on first use. */
export function recognizer(): Promise<Recognizer> {
  loading ??= fetch(new URL(`${import.meta.env.BASE_URL}handwriting/strokes.csv`, location.href))
    .then((r) => { if (!r.ok) throw new Error(`strokes.csv ${r.status}`); return r.text(); })
    .then(Recog);
  loading.catch(() => { loading = null; });
  return loading;
}
