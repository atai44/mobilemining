// Geometry of user-drawn (rotatable) section boxes.
import type { OcrLine, Point } from './ocr/types';

export interface Area { id: string; cx: number; cy: number; w: number; h: number; angle: number }

/** Is point p inside the (rotated) area? */
export function inArea(a: Area, p: Point): boolean {
  const dx = p.x - a.cx, dy = p.y - a.cy;
  const c = Math.cos(-a.angle), s = Math.sin(-a.angle);
  const x = dx * c - dy * s, y = dx * s + dy * c;
  return Math.abs(x) <= a.w / 2 && Math.abs(y) <= a.h / 2;
}

export function areaCorners(a: Area): Point[] {
  const c = Math.cos(a.angle), s = Math.sin(a.angle);
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => ({
    x: a.cx + (u * a.w / 2) * c - (v * a.h / 2) * s,
    y: a.cy + (u * a.w / 2) * s + (v * a.h / 2) * c,
  }));
}

export const quadCentre = (q: Point[]) => ({ x: (q[0].x + q[1].x + q[2].x + q[3].x) / 4, y: (q[0].y + q[1].y + q[2].y + q[3].y) / 4 });

/** Do two (rotated) boxes intersect at all? Separating-axis test on their edges. */
export function areasIntersect(a: Area, b: Area): boolean {
  const pa = areaCorners(a), pb = areaCorners(b);
  for (const poly of [pa, pb]) {
    for (let i = 0; i < 4; i++) {
      const p = poly[i], q = poly[(i + 1) % 4];
      const nx = q.y - p.y, ny = p.x - q.x; // edge normal
      const proj = (pts: Point[]) => pts.map((v) => v.x * nx + v.y * ny);
      const A = proj(pa), B = proj(pb);
      if (Math.max(...A) < Math.min(...B) || Math.max(...B) < Math.min(...A)) return false;
    }
  }
  return true;
}

/** Fraction of `a` covered by `b` (sampled). */
export function areaOverlap(a: Area, b: Area): number {
  const pts = areaCorners(a);
  let hit = 0, n = 0;
  for (let i = 0; i <= 6; i++) for (let j = 0; j <= 6; j++) {
    const u = i / 6, v = j / 6;
    const p = {
      x: pts[0].x + u * (pts[1].x - pts[0].x) + v * (pts[3].x - pts[0].x),
      y: pts[0].y + u * (pts[1].y - pts[0].y) + v * (pts[3].y - pts[0].y),
    };
    n++;
    if (inArea(b, p)) hit++;
  }
  return hit / n;
}

/** Maps lines detected in a rotated crop centred on `a` (angle `theta`) back to source pixels. */
export function mapAreaLines(lines: OcrLine[], a: Area, cw: number, ch: number, theta: number, swapVertical: boolean): OcrLine[] {
  const cos = Math.cos(theta), sin = Math.sin(theta);
  const back = (p: Point): Point => {
    const dx = p.x - cw / 2, dy = p.y - ch / 2;
    return { x: a.cx + dx * cos - dy * sin, y: a.cy + dx * sin + dy * cos };
  };
  return lines.map((l) => {
    const quad = l.quad.map(back) as OcrLine['quad'];
    const xs = quad.map((p) => p.x), ys = quad.map((p) => p.y);
    const x = Math.min(...xs), y = Math.min(...ys);
    return {
      ...l,
      vertical: swapVertical ? !l.vertical : l.vertical,
      quad,
      box: { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y },
      mid: l.mid?.map(back),
    };
  });
}

export interface AreaScore { chars: number; mean: number; min: number; score: number; /** Characters in the longest line. */ longest: number; /** Lines with text. */ lines: number }

/** Summarizes confidence & coverage of lines inside a section box so rotations can be compared. */
export function scoreAreaLines(lines: OcrLine[]): AreaScore {
  let chars = 0, sum = 0, min = 1, longest = 0, count = 0;
  for (const l of lines) {
    let n = 0;
    for (const c of l.chars) {
      if (!c.c.trim()) continue;
      n++;
      sum += c.p;
      if (c.p < min) min = c.p;
    }
    chars += n;
    if (n) count++;
    if (n > longest) longest = n;
  }
  if (!chars) return { chars: 0, mean: 0, min: 0, score: 0, longest: 0, lines: 0 };
  const mean = sum / chars;
  // (What counts is the longest line: the same characters as separate one-character lines are worth less.)
  return { chars, mean, min, longest, lines: count, score: mean * (1 + 0.15 * Math.min(longest, 6)) };
}

/** Read as scattered characters, not as text: several lines, none longer than a character. */
export const areaReadingFragmented = (s: AreaScore) => s.lines >= 2 && s.longest <= 1;

/** Strong enough that testing other 90°/180°/270° rotations of an area box is unnecessary. */
export const areaReadingStrong = (s: AreaScore) =>
  !areaReadingFragmented(s) && ((s.chars >= 2 && s.mean >= 0.92 && s.min >= 0.85) || (s.chars === 1 && s.mean >= 0.95));

/** How much of the box's long side the lines found in it span (0–1). */
export function areaSpan(lines: OcrLine[], a: Area): number {
  const long = a.w >= a.h, ax = long ? Math.cos(a.angle) : -Math.sin(a.angle), ay = long ? Math.sin(a.angle) : Math.cos(a.angle);
  let lo = Infinity, hi = -Infinity;
  for (const l of lines) for (const p of l.quad) { const t = (p.x - a.cx) * ax + (p.y - a.cy) * ay; if (t < lo) lo = t; if (t > hi) hi = t; }
  return hi > lo ? Math.min(1, (hi - lo) / Math.max(1, long ? a.w : a.h)) : 0;
}
