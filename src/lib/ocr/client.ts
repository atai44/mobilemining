import type { LineGeomMsg, OcrLine, OcrOptions, Point, RGBAImage, WorkerRequest, WorkerResponse } from './types';
import { sortLines, quadBox } from './pipeline';

export interface Rect { x: number; y: number; w: number; h: number }
export type Progress = (p: { file: string; loaded: number; total: number }) => void;

const BASE = new URL(import.meta.env.BASE_URL, location.href).href;

function roundTo32(v: number) {
  return Math.max(32, Math.round(v / 32) * 32);
}

/** Extracts an RGBA image of `rect` from `source`, scaled by `scale`. */
export function rasterize(source: CanvasImageSource, rect: Rect, outW: number, outH: number): RGBAImage {
  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, outW, outH);
  // (A same-size copy needs no smoothing.)
  ctx.imageSmoothingEnabled = outW !== Math.round(rect.w) || outH !== Math.round(rect.h);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, rect.x, rect.y, rect.w, rect.h, 0, 0, outW, outH);
  const img = ctx.getImageData(0, 0, outW, outH);
  return { data: img.data, width: outW, height: outH };
}

function cropRGBA(img: RGBAImage, x: number, y: number, w: number, h: number): RGBAImage {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let r = 0; r < h; r++) data.set(img.data.subarray(((y + r) * img.width + x) * 4, ((y + r) * img.width + x + w) * 4), r * w * 4);
  return { data, width: w, height: h };
}

type Pending = { resolve: (m: WorkerResponse) => void; reject: (e: Error) => void };

/** One OCR worker and the requests it is answering. */
class Lane {
  readonly worker: Worker;
  readonly ready: Promise<string>;
  /** Line reads in progress on this worker. */
  busy = 0;
  /** Nothing asked of it is unanswered. */
  get idle() { return !this.pending.size; }
  private pending = new Map<number, Pending>();

  constructor(helper: boolean, onProgress: (p: { file: string; loaded: number; total: number }) => void) {
    this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    this.ready = new Promise((resolve, reject) => {
      this.worker.onmessage = (ev: MessageEvent<WorkerResponse>) => {
        const m = ev.data;
        if (m.type === 'progress') onProgress(m);
        else if (m.type === 'ready') resolve(m.backend);
        else if (m.type === 'error' && m.id === undefined) reject(new Error(m.message));
        else if (m.type === 'error') { this.pending.get(m.id!)?.reject(new Error(m.message)); this.pending.delete(m.id!); }
        else if ('id' in m) { this.pending.get(m.id)?.resolve(m); this.pending.delete(m.id); }
      };
      this.worker.onerror = (e) => reject(new Error(e.message || 'OCR worker failed to start'));
    });
    this.worker.postMessage({ type: 'init', base: BASE, helper } satisfies WorkerRequest);
  }

  request<T extends WorkerResponse>(msg: WorkerRequest & { id: number }, transfer: Transferable[] = []): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.pending.set(msg.id, { resolve: resolve as (m: WorkerResponse) => void, reject });
      this.worker.postMessage(msg, transfer);
    });
  }
}

/**
 * How many extra workers find and read lines alongside the main one. Each holds its own copy
 * of the models (tens of MB), so it depends on the device's cores and memory.
 */
let fast = false;
function helperCount(): number {
  // (Tests and experiments can say how many helpers to use.)
  const forced = (globalThis as { __mmHelpers?: number }).__mmHelpers;
  if (typeof forced === 'number') return Math.max(0, Math.floor(forced));
  if (globalThis.crossOriginIsolated) return 0; // the main worker is already multi-threaded
  const cores = navigator.hardwareConcurrency || 2;
  const mem = (navigator as { deviceMemory?: number }).deviceMemory ?? 4;
  // (The browser reports memory as a class, 8 being the highest: 8 GB or more.)
  const byCores = cores >= 8 ? 3 : cores >= 4 ? 1 : 0;
  const byMem = mem <= 2 ? 0 : mem <= 4 ? 1 : mem < 8 ? 2 : 3;
  // (Outside fast mode one helper at most: the second worker is most of the gain.)
  return Math.min(byCores, byMem, fast ? 3 : 1);
}

class LocalEngine {
  private main: Lane | null = null;
  private ready: Promise<string> | null = null;
  private nextId = 1;
  private progress: Progress | null = null;
  /** Workers that can read lines: the main one, then helpers as they finish loading. */
  private lanes: Lane[] = [];
  private waiting: (() => void)[] = [];
  /** Lines that can be read at the same time (helpers still loading count: they join shortly). */
  concurrency = 1;

  init(onProgress?: Progress): Promise<string> {
    if (onProgress) this.progress = onProgress;
    if (this.ready) return this.ready;
    const main = new Lane(false, (p) => this.progress?.(p));
    this.main = main;
    this.ready = main.ready;
    main.ready.then(() => {
      this.lanes.push(main);
      // Helpers load after the main worker (their model comes from the browser's cache by then).
      this.fit();
    }, () => { this.ready = null; this.main = null; });
    return this.ready;
  }

  private helpers: Lane[] = [];
  /** As many helpers as the device and the mode call for: more are started, extra ones let go once idle. */
  private fit() {
    const n = helperCount();
    this.concurrency = 1 + n;
    while (this.helpers.length > n) {
      const h = this.helpers.pop()!;
      this.lanes = this.lanes.filter((l) => l !== h);
      const t = setInterval(() => { if (h.idle && !h.busy) { clearInterval(t); h.worker.terminate(); } }, 500);
    }
    while (this.helpers.length < n) {
      const h = new Lane(true, () => {});
      this.helpers.push(h);
      h.ready.then(() => { if (this.helpers.includes(h)) { this.lanes.push(h); this.release(); } }, (e) => {
        this.helpers = this.helpers.filter((x) => x !== h);
        this.concurrency = Math.max(1, this.concurrency - 1);
        console.warn('OCR helper', e);
      });
    }
  }

  /** Fast mode on or off. */
  setFast(on: boolean) {
    if (fast === on) return;
    fast = on;
    if (this.lanes.length) this.fit();
  }

  private async request<T extends WorkerResponse>(msg: WorkerRequest & { id: number }, transfer: Transferable[] = []): Promise<T> {
    await this.init();
    return this.main!.request<T>(msg, transfer);
  }

  private release() {
    this.waiting.shift()?.();
  }

  /** Reads one detected line of `canvas`, on whichever worker is free. */
  async recLine(canvas: HTMLCanvasElement, geom: LineGeomMsg): Promise<OcrLine | null> {
    await this.init();
    let lane: Lane | undefined;
    while (!(lane = this.lanes.find((l) => !l.busy))) await new Promise<void>((r) => this.waiting.push(r));
    lane.busy++;
    try {
      // Only the pixels around the line travel to the worker.
      const pts = [...geom.quad, ...(geom.mid ?? [])];
      const th = Math.hypot(geom.quad[3].x - geom.quad[0].x, geom.quad[3].y - geom.quad[0].y);
      const pad = Math.ceil(th * 0.75) + 4;
      const x = Math.max(0, Math.floor(Math.min(...pts.map((p) => p.x)) - pad)), y = Math.max(0, Math.floor(Math.min(...pts.map((p) => p.y)) - pad));
      const w = Math.max(1, Math.min(canvas.width, Math.ceil(Math.max(...pts.map((p) => p.x)) + pad)) - x);
      const h = Math.max(1, Math.min(canvas.height, Math.ceil(Math.max(...pts.map((p) => p.y)) + pad)) - y);
      const src = rasterize(canvas, { x, y, w, h }, w, h);
      const shift = (p: Point, d: 1 | -1): Point => ({ x: p.x + d * x, y: p.y + d * y });
      const local: LineGeomMsg = { ...geom, quad: geom.quad.map((p) => shift(p, -1)) as LineGeomMsg['quad'], mid: geom.mid?.map((p) => shift(p, -1)) };
      const m = await lane.request<Extract<WorkerResponse, { type: 'recognized' }>>({ type: 'rec', id: this.nextId++, src, geom: local }, [src.data.buffer]);
      if (!m.line) return null;
      const quad = m.line.quad.map((p) => shift(p, 1)) as OcrLine['quad'];
      return { ...m.line, quad, box: quadBox(quad), mid: m.line.mid?.map((p) => shift(p, 1)) };
    } finally {
      lane.busy--;
      this.release();
    }
  }

  async run(det: RGBAImage, src: RGBAImage, opts: OcrOptions) {
    const m = await this.request<Extract<WorkerResponse, { type: 'result' }>>({ type: 'run', id: this.nextId++, det, src, opts }, [det.data.buffer, src.data.buffer]);
    return { lines: m.lines, ms: m.ms };
  }

  /** Finds the text lines of a photo of width × height from `det`, a scaled-down copy of it. */
  async detect(det: RGBAImage, width: number, height: number, opts: OcrOptions): Promise<LineGeomMsg[]> {
    await this.init();
    const lanes = [...this.lanes];
    const tall = det.height >= det.width;
    const long = tall ? det.height : det.width;
    // The detector's input sides are multiples of 32: so are the bands.
    const tune = (globalThis as { __mmTune?: { bands?: number; margin?: number; minBand?: number } }).__mmTune ?? {};
    const k = Math.min(lanes.length, tune.bands ?? 9, Math.floor(long / (tune.minBand ?? 512)));
    if (k < 2) {
      const m = await this.request<Extract<WorkerResponse, { type: 'detected' }>>({ type: 'detect', id: this.nextId++, det, width, height, opts }, [det.data.buffer]);
      return m.geoms;
    }
    // One band of the picture per worker, each with a margin of context on both sides; the
    // probability maps are stitched back together (margins dropped) and lines found on the whole.
    // (Wide enough for large writing: narrower strips and margins lose text at the cuts.)
    const MARGIN = tune.margin ?? 256;
    const cuts = Array.from({ length: k + 1 }, (_, i) => (i === k ? long : Math.round((long * i) / k / 32) * 32));
    const prob = new Float32Array(det.width * det.height);
    await Promise.all(lanes.slice(0, k).map(async (lane, i) => {
      const a = Math.max(0, cuts[i] - MARGIN), b = Math.min(long, cuts[i + 1] + MARGIN);
      const band = cropRGBA(det, tall ? 0 : a, tall ? a : 0, tall ? det.width : b - a, tall ? b - a : det.height);
      // (Counted as busy, so lines of another page go to a worker that is free.)
      lane.busy++;
      const m = await lane.request<Extract<WorkerResponse, { type: 'prob' }>>({ type: 'detProb', id: this.nextId++, det: band }, [band.data.buffer]).finally(() => { lane.busy--; this.release(); });
      if (m.width !== band.width || m.height !== band.height) throw new Error('Unexpected detector output size');
      for (let p = cuts[i]; p < cuts[i + 1]; p++) {
        if (tall) prob.set(m.data.subarray((p - a) * m.width, (p - a + 1) * m.width), p * det.width);
        else for (let y = 0; y < det.height; y++) prob[y * det.width + p] = m.data[y * m.width + (p - a)];
      }
    }));
    const m = await this.request<Extract<WorkerResponse, { type: 'detected' }>>({ type: 'detPost', id: this.nextId++, prob, pw: det.width, ph: det.height, width, height, opts }, [prob.buffer]);
    return m.geoms;
  }

  /**
   * Counter-clockwise rotation (0/90/180/270) that makes the page upright. Classifies square crops
   * around the given text lines (photos often have pictures, margins or desks around the text),
   * or three crops along the page when no lines are given.
   */
  async orientation(canvas: CanvasImageSource & { width: number; height: number }, around: Point[][] = []): Promise<{ rotate: number; scores: number[] }> {
    const W = canvas.width, H = canvas.height;
    let rects: Rect[];
    if (around.length) {
      rects = around.map((q) => {
        const xs = q.map((p) => p.x), ys = q.map((p) => p.y);
        const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cy = (Math.min(...ys) + Math.max(...ys)) / 2;
        const len = Math.hypot(q[1].x - q[0].x, q[1].y - q[0].y), th = Math.hypot(q[3].x - q[0].x, q[3].y - q[0].y);
        const side = Math.min(Math.min(W, H), Math.max(len * 1.1, th * 5));
        return { x: Math.min(Math.max(0, cx - side / 2), W - side), y: Math.min(Math.max(0, cy - side / 2), H - side), w: side, h: side };
      });
    } else {
      // Model preprocessing: short side → 256, centre 224 crop. Three crops along the long side.
      const side = (Math.min(W, H) * 224) / 256;
      const long = W >= H;
      rects = [0.3, 0.5, 0.7].map((f) => {
        const cx = long ? W * f : W / 2, cy = long ? H / 2 : H * f;
        return { x: Math.min(Math.max(0, cx - side / 2), W - side), y: Math.min(Math.max(0, cy - side / 2), H - side), w: side, h: side };
      });
    }
    const crops = rects.map((r) => rasterize(canvas, r, 224, 224));
    const m = await this.request<Extract<WorkerResponse, { type: 'oriented' }>>({ type: 'orient', id: this.nextId++, crops }, crops.map((c) => c.data.buffer));
    return { rotate: m.rotate, scores: m.scores };
  }

  /** Candidates for one hand-drawn character (dark strokes on white). */
  async handwriting(src: RGBAImage): Promise<{ c: string; p: number }[]> {
    const m = await this.request<Extract<WorkerResponse, { type: 'written' }>>({ type: 'write', id: this.nextId++, src }, [src.data.buffer]);
    return m.chars;
  }
}

export const localEngine = new LocalEngine();

export interface RecognizeOptions extends OcrOptions {
  detMaxSide: number;
  engine: 'local' | 'cloud';
  cloudApiKey?: string;
}

/**
 * Recognizes text in `rect` of `source` (defaults to the whole image).
 * Returned coordinates are in `source` pixel space.
 */
export async function recognize(source: HTMLCanvasElement | ImageBitmap, rect: Rect | null, opts: RecognizeOptions): Promise<{ lines: OcrLine[]; ms: number }> {
  const r = rect ?? { x: 0, y: 0, w: source.width, h: source.height };
  const t0 = performance.now();
  let lines: OcrLine[];
  if (opts.engine === 'cloud') {
    lines = await cloudRecognize(source, r, opts.cloudApiKey ?? '');
  } else {
    // Small selections are upscaled so that text is large enough for the detector.
    const maxSide = Math.max(r.w, r.h);
    const srcScale = Math.min(2, Math.max(1, 1000 / maxSide));
    const srcW = Math.round(r.w * srcScale), srcH = Math.round(r.h * srcScale);
    const detScale = Math.min(opts.detMaxSide / Math.max(srcW, srcH), 2);
    const src = rasterize(source, r, srcW, srcH);
    const det = rasterize(source, r, roundTo32(srcW * detScale), roundTo32(srcH * detScale));
    const res = await localEngine.run(det, src, opts);
    const mapPt = (p: Point): Point => ({ x: r.x + p.x / srcScale, y: r.y + p.y / srcScale });
    lines = res.lines.map((l) => {
      const quad = l.quad.map(mapPt) as OcrLine['quad'];
      return { ...l, quad, box: quadBox(quad), mid: l.mid?.map(mapPt) };
    });
  }
  return { lines, ms: performance.now() - t0 };
}

// ---------------------------------------------------------------------------------------------
// Optional cloud engine (Google Cloud Vision). Covers far more rare/extension-plane kanji, at the
// cost of sending the image to Google. Requires the user's own API key.

interface Vertex { x?: number; y?: number }
interface VSymbol { text: string; confidence?: number; boundingBox?: { vertices: Vertex[] }; property?: { detectedBreak?: { type: string } } }

async function cloudRecognize(source: CanvasImageSource & { width: number; height: number }, r: Rect, key: string): Promise<OcrLine[]> {
  if (!key) throw new Error('Set a Google Cloud Vision API key in Settings to use the cloud engine.');
  const scale = Math.min(1, 2400 / Math.max(r.w, r.h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(r.w * scale);
  canvas.height = Math.round(r.h * scale);
  canvas.getContext('2d')!.drawImage(source, r.x, r.y, r.w, r.h, 0, 0, canvas.width, canvas.height);
  const b64 = canvas.toDataURL('image/jpeg', 0.92).split(',')[1];
  const res = await fetch(`https://vision.googleapis.com/v1/images:annotate?key=${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [{ image: { content: b64 }, features: [{ type: 'DOCUMENT_TEXT_DETECTION' }], imageContext: { languageHints: ['ja'] } }],
    }),
  });
  const json = await res.json();
  if (!res.ok || json.responses?.[0]?.error) throw new Error(json.error?.message ?? json.responses?.[0]?.error?.message ?? `HTTP ${res.status}`);
  const pages = json.responses?.[0]?.fullTextAnnotation?.pages ?? [];
  const lines: OcrLine[] = [];
  let cur: VSymbol[] = [];
  const flush = () => {
    if (!cur.length) return;
    const pts: Point[] = cur.flatMap((s) => (s.boundingBox?.vertices ?? []).map((v) => ({ x: r.x + (v.x ?? 0) / scale, y: r.y + (v.y ?? 0) / scale })));
    const box = quadBox(pts.length ? pts : [{ x: r.x, y: r.y }]);
    const first = center(cur[0]), last = center(cur[cur.length - 1]);
    const vertical = cur.length > 1 ? Math.abs(last.y - first.y) > Math.abs(last.x - first.x) : box.h > box.w * 1.5;
    const quad: OcrLine['quad'] = vertical
      ? [{ x: box.x + box.w, y: box.y }, { x: box.x + box.w, y: box.y + box.h }, { x: box.x, y: box.y + box.h }, { x: box.x, y: box.y }]
      : [{ x: box.x, y: box.y }, { x: box.x + box.w, y: box.y }, { x: box.x + box.w, y: box.y + box.h }, { x: box.x, y: box.y + box.h }];
    const chars = cur.map((s) => ({ c: s.text.normalize('NFC'), p: s.confidence ?? 1 }));
    lines.push({ text: chars.map((c) => c.c).join(''), chars, vertical, quad, box, score: 1 });
    cur = [];
  };
  for (const page of pages)
    for (const block of page.blocks ?? [])
      for (const para of block.paragraphs ?? []) {
        for (const word of para.words ?? [])
          for (const sym of (word.symbols ?? []) as VSymbol[]) {
            cur.push(sym);
            const br = sym.property?.detectedBreak?.type;
            if (br === 'LINE_BREAK' || br === 'EOL_SURE_SPACE') flush();
            else if (br === 'SPACE' || br === 'SURE_SPACE') cur.push({ text: ' ', confidence: 1, boundingBox: sym.boundingBox });
          }
        flush();
      }
  return sortLines(lines);
}

function center(s: VSymbol): Point {
  const v = s.boundingBox?.vertices ?? [];
  const n = Math.max(v.length, 1);
  return { x: v.reduce((a, p) => a + (p.x ?? 0), 0) / n, y: v.reduce((a, p) => a + (p.y ?? 0), 0) / n };
}
