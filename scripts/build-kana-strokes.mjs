// Stroke templates for kana (and a few marks), in the format of the handwriting templates
// (public/handwriting/strokes.csv): every stroke as 5 points, each coordinate one character of a
// 64-letter alphabet, after the character is scaled to fill a square.
// Source: KanjiVG (https://kanjivg.tagaini.net), CC BY-SA 3.0, by Ulrich Apel.
// Usage: node scripts/build-kana-strokes.mjs > scripts/data/kana-strokes.csv
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const N = 5, A = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_';
const CACHE = '.cache/kanjivg';

/** Points along an SVG path (the commands KanjiVG uses: M, L, C, S, and their relative forms). */
export function samplePath(d) {
  const tok = d.match(/[a-zA-Z]|-?\d*\.?\d+(?:e-?\d+)?/g) ?? [];
  const pts = [];
  let i = 0, cmd = '', x = 0, y = 0, cx = 0, cy = 0;
  const num = () => Number(tok[i++]);
  const curve = (x1, y1, x2, y2, x3, y3) => {
    for (let k = 1; k <= 16; k++) {
      const t = k / 16, u = 1 - t;
      pts.push([u * u * u * x + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3, u * u * u * y + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3]);
    }
    cx = x2; cy = y2; x = x3; y = y3;
  };
  while (i < tok.length) {
    if (/[a-zA-Z]/.test(tok[i])) cmd = tok[i++];
    const rel = cmd === cmd.toLowerCase(), ox = rel ? x : 0, oy = rel ? y : 0;
    switch (cmd.toUpperCase()) {
      case 'M': x = ox + num(); y = oy + num(); cx = x; cy = y; pts.push([x, y]); cmd = rel ? 'l' : 'L'; break;
      case 'L': x = ox + num(); y = oy + num(); cx = x; cy = y; pts.push([x, y]); break;
      case 'H': x = ox + num(); cx = x; pts.push([x, y]); break;
      case 'V': y = oy + num(); cy = y; pts.push([x, y]); break;
      case 'C': { const a = [num(), num(), num(), num(), num(), num()]; curve(ox + a[0], oy + a[1], ox + a[2], oy + a[3], ox + a[4], oy + a[5]); break; }
      case 'S': { const a = [num(), num(), num(), num()]; curve(2 * x - cx, 2 * y - cy, ox + a[0], oy + a[1], ox + a[2], oy + a[3]); break; }
      default: throw new Error(`Path command ${cmd} in ${d}`);
    }
  }
  return pts;
}

function resample(P, n) {
  const L = [0];
  for (let i = 1; i < P.length; i++) L.push(L[i - 1] + Math.hypot(P[i][0] - P[i - 1][0], P[i][1] - P[i - 1][1]));
  const T = L[L.length - 1], o = [];
  if (!T) return Array(n).fill(P[0]);
  for (let k = 0, j = 0; k < n; k++) {
    const q = (T * k) / (n - 1);
    while (j < P.length - 2 && L[j + 1] < q) j++;
    const s = Math.min(1, (q - L[j]) / (L[j + 1] - L[j] || 1));
    o.push([P[j][0] + s * (P[j + 1][0] - P[j][0]), P[j][1] + s * (P[j + 1][1] - P[j][1])]);
  }
  return o;
}

/** The template string of a character drawn as `strokes` (lists of points). */
export function encode(strokes) {
  const q = strokes.flatMap((s) => resample(s, N));
  const xs = q.map((p) => p[0]), ys = q.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const m = Math.max(x1 - x0, y1 - y0, 1e-6), w = Math.max(x1 - x0, 0.4 * m), h = Math.max(y1 - y0, 0.4 * m);
  const c = (v) => A[Math.max(0, Math.min(63, Math.round(v * 63)))];
  return q.map((p) => c(0.5 + (p[0] - (x0 + x1) / 2) / w) + c(0.5 + (p[1] - (y0 + y1) / 2) / h)).join('');
}

async function strokesOf(ch) {
  const cp = ch.codePointAt(0).toString(16).padStart(5, '0');
  const file = `${CACHE}/${cp}.svg`;
  let svg = await readFile(file, 'utf8').catch(() => null);
  if (svg === null) {
    const r = await fetch(`https://raw.githubusercontent.com/KanjiVG/kanjivg/master/kanji/${cp}.svg`);
    if (!r.ok) return null;
    svg = await r.text();
    await mkdir(CACHE, { recursive: true });
    await writeFile(file, svg);
  }
  return [...svg.matchAll(/<path[^>]*\sd="([^"]+)"/g)].map((m) => samplePath(m[1]));
}

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => String.fromCodePoint(a + i));
// Small kana have the shape of the full-size ones and are offered beside them, not matched.
const SMALL = new Set('ぁぃぅぇぉっゃゅょゎゕゖァィゥェォッャュョヮヵヶ');
const OLD = new Set('ゐゑヰヱヸヹヷヺゝゞヽヾ');
const all = [...range(0x3041, 0x3096), ...range(0x30a1, 0x30fa), 'ー', 'ゝ', 'ゞ', 'ヽ', 'ヾ', '々', '〆'].filter((c) => !SMALL.has(c));

if (process.argv[1]?.endsWith('build-kana-strokes.mjs')) {
  const check = process.argv.includes('--check');
  const out = [];
  for (const ch of check ? ['人', '一', '見'] : all) {
    const s = await strokesOf(ch);
    if (!s?.length) { console.error('no strokes for', ch); continue; }
    out.push(`${ch},${encode(s)}${OLD.has(ch) ? ',old' : ''}`);
  }
  console.log(out.join('\n'));
}
