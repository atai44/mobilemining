import { effect } from '@preact/signals';
import { localEngine, recognize, type Rect } from './lib/ocr/client';
import { autoLookup, charCells, opening, scan, settings, view, ocrState, showToast, textFromLines, trimLine, type Scan } from './store';
import type { OcrLine, Orientation, Point } from './lib/ocr/types';
import { processFurigana } from './lib/ocr/ruby';
import { arrange, type LaidOutLine } from './lib/ocr/layout';
import { OcrSession, pointInQuad } from './lib/ocr/session';
import { areaCorners, areaOverlap, areaReadingFragmented, areaReadingStrong, areaSpan, areasIntersect, inArea, mapAreaLines, quadCentre, scoreAreaLines, type Area } from './lib/areas';
export { areaCorners, areasIntersect, inArea, type Area };
import { lookupPrefix } from './lib/db';
import { openPdf, pageText, renderPage } from './lib/pdf';
import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { checkFurigana, type FuriganaCheck } from './lib/rubyCheck';
import { diag, dicts, refreshSavedScans, savedScans } from './store';
import { deleteScan, getScan, putScan, type PageSnap, type SavedScan } from './lib/db';

const MAX_SIDE = 3000;

// Fast mode: the reader gets more workers (and gives them back).
effect(() => localEngine.setFast(settings.value.speed === 'fast'));

export function ensureOcrEngine(): Promise<void> {
  if (settings.value.ocr.engine === 'cloud') return Promise.resolve();
  if (ocrState.value.state === 'ready') return Promise.resolve();
  ocrState.value = { state: 'loading', loaded: 0, total: 0 };
  const files = new Map<string, { loaded: number; total: number }>();
  return localEngine
    .init((p) => {
      files.set(p.file, p);
      let loaded = 0, total = 0;
      for (const f of files.values()) { loaded += f.loaded; total += f.total; }
      ocrState.value = { state: 'loading', loaded, total };
    })
    .then(() => { ocrState.value = { state: 'ready' }; })
    .catch((e) => {
      ocrState.value = { state: 'error', message: String(e?.message ?? e) };
      throw e;
    });
}

async function toCanvas(blob: Blob): Promise<HTMLCanvasElement> {
  let bmp: ImageBitmap | HTMLImageElement;
  try {
    bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch {
    // Older Safari: decode through an <img>
    bmp = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      const u = URL.createObjectURL(blob);
      img.onload = () => { URL.revokeObjectURL(u); resolve(img); };
      img.onerror = () => { URL.revokeObjectURL(u); reject(new Error('Could not decode this image.')); };
      img.src = u;
    });
  }
  const w = 'naturalWidth' in bmp ? bmp.naturalWidth : bmp.width;
  const h = 'naturalHeight' in bmp ? bmp.naturalHeight : bmp.height;
  const s = Math.min(1, MAX_SIDE / Math.max(w, h));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(w * s);
  canvas.height = Math.round(h * s);
  // (The reader takes pixels out of this canvas line by line: kept where that is cheap.)
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  if ('close' in bmp) bmp.close();
  return canvas;
}

function canvasUrl(canvas: HTMLCanvasElement): Promise<string> {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(URL.createObjectURL(b!)), 'image/jpeg', 0.9));
}

function setScan(patch: Partial<Scan>) {
  if (scan.value) scan.value = { ...scan.value, ...patch };
}

// --- User-drawn section boxes -----------------------------------------------------------------

/**
 * Applies user boxes to section groups: each box's lines leave their groups and form a section
 * where its first line was in the reading order. Newer boxes win.
 */
function applyAreas(groups: string[][], lines: OcrLine[], areas: Area[]): string[][] {
  let out = groups.map((g) => [...g]);
  const centre = new Map(lines.map((l) => [l.key!, quadCentre(l.quad)]));
  for (const a of areas) {
    const keys = [...centre.entries()].filter(([, c]) => inArea(a, c)).map(([k]) => k);
    if (!keys.length) continue;
    const set = new Set(keys);
    const at = out.findIndex((g) => g.some((k) => set.has(k)));
    out = out.map((g) => g.filter((k) => !set.has(k)));
    out.splice(at < 0 ? out.length : at, 0, keys);
    out = out.filter((g) => g.length);
  }
  return out;
}

// --- Page state: progressive OCR session + user edits ------------------------------------------

interface Page {
  session: OcrSession | null;
  /** Lines from area re-reads (and the cloud engine). */
  extra: OcrLine[];
  /** Session lines replaced by an area re-read. */
  replaced: Set<string>;
  /** Lines the user deleted in section editing. */
  deleted: Set<string>;
  /** User-edited sections (line keys in reading order), or null for automatic. */
  sections: string[][] | null;
  /** User-drawn section boxes (rotatable), applied on top of the other sections, newest last. */
  areas: Area[];
  /** Keys of the lines read from each box (their characters are cut out of every other line). */
  areaReads: Map<string, Set<string>>;
  seq: number;
  /** The user edited the text by hand: stop overwriting it with OCR results. */
  edited: boolean;
  error: string | null;
  phase: NonNullable<Scan['progress']>['phase'];
}
const freshPage = (): Page => ({ session: null, extra: [], replaced: new Set(), deleted: new Set(), sections: null, areas: [], areaReads: new Map(), seq: 0, edited: false, error: null, phase: 'models' });
let page: Page = freshPage();
/** Photos whose orientation was already checked (so manual rotation isn't undone). */
const checkedOrientation = new WeakSet<HTMLCanvasElement>();

/** Rotates a canvas counter-clockwise by 90/180/270°. */
function rotateCanvas(src: HTMLCanvasElement, ccw: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  const quarter = ((ccw / 90) % 4 + 4) % 4;
  c.width = quarter % 2 ? src.height : src.width;
  c.height = quarter % 2 ? src.width : src.height;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate((-quarter * Math.PI) / 2);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
}

// --- Pages kept in memory ---------------------------------------------------------------------
// Reading a page takes seconds; going back to one already read should take none. Kept are the
// other turns (⟳) of the open photo and the other pages of the open PDF, including the next
// page, which is read ahead in the background.

interface Stash { page: Page; scan: Scan }
/** Quarter turns clockwise of the open photo, and its other turns that were read. */
let turn = 0;
const turns = new Map<number, Stash>();
const pdfPages = new Map<number, Stash>();
const MAX_PDF_PAGES = 4;

const newRef = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
const blankScan = (canvas: HTMLCanvasElement | null, url: string | null, source: string, ref = newRef()): Scan => ({
  canvas, url, lines: [], text: [], meta: [], lineOf: [], ruby: [], geom: [], pending: [], progress: null, sectionsEdited: false,
  areas: [], busy: false, error: null, source, ref,
});

function dropStash(st: Stash) {
  st.page.session?.cancel();
  if (st.scan.url) URL.revokeObjectURL(st.scan.url);
}
function clearTurns() {
  for (const st of turns.values()) dropStash(st);
  turns.clear();
  turn = 0;
}
function clearPdfPages() {
  for (const st of pdfPages.values()) dropStash(st);
  pdfPages.clear();
}

/** The page on screen, to keep for later, if it has been read; otherwise it is abandoned. */
function takeCurrent(): Stash | null {
  const s = scan.value;
  if (!s) return null;
  const read = page.session ? page.session.finished : page.phase === 'done' || page.edited;
  if (s.canvas && read && !areaJobs.size) {
    const st = { page, scan: s };
    page = freshPage(); // the kept page's session must not be cancelled by whatever opens next
    return st;
  }
  page.session?.cancel();
  if (s.url) URL.revokeObjectURL(s.url);
  return null;
}

function restore(st: Stash) {
  page = st.page;
  scan.value = st.scan;
  view.value = 'scan';
  rebuild();
}

let prefetching = 0;
/** Reads page n of the open PDF in the background, so turning to it is instant. */
async function prefetchPdf(n: number) {
  const doc = pdf;
  if (!doc || n > doc.doc.numPages || pdfPages.has(n) || prefetching) return;
  const o = settings.value.ocr;
  const stale = () => pdf !== doc || scan.value?.doc?.page === n || pdfPages.has(n);
  prefetching = n;
  try {
    const { canvas, lines, textChars } = await renderPage(doc.doc, n);
    if (stale()) return;
    if (textChars < 4 && o.engine !== 'local' && !doc.snaps.has(n)) return; // the cloud engine reads only what is opened
    const url = await canvasUrl(canvas);
    if (stale()) { URL.revokeObjectURL(url); return; }
    const pg = freshPage();
    checkedOrientation.add(canvas);
    const snap = doc.snaps.get(n);
    if (snap && !(textChars >= 4 && untouched(snap))) Object.assign(pg, pageFromSnap(snap));
    else if (textChars >= 4) { pg.extra = lines; pg.phase = 'done'; }
    else {
      pg.phase = 'read';
      let told = false;
      const sess: OcrSession = new OcrSession(canvas, { ...o }, () => { if (page === pg) scheduleRebuild(); if (sess.finished && !told) { told = true; aheadDone(n); } });
      pg.session = sess;
    }
    doc.ahead.add(n);
    pdfPages.set(n, { page: pg, scan: { ...blankScan(canvas, url, `${doc.name} p.${n}`, doc.ref), doc: { page: n, pages: doc.doc.numPages } } });
    trimPdfPages();
    if (pg.phase === 'done') aheadDone(n);
  } catch (e) {
    console.warn('read ahead', e);
  } finally {
    prefetching = 0;
  }
}
/** How many pages beyond the one on screen are read ahead. */
const ahead = () => (settings.value.speed === 'fast' ? 3 : 1);
/** Told when a page that isn't on screen has been read: (document, page number, its text). */
let pageReadHook: ((ref: string, pageNo: number, text: string[]) => void) | null = null;
export const setPageReadHook = (fn: typeof pageReadHook) => { pageReadHook = fn; };

/** A page read ahead is ready: pass its text on (new words are checked ahead too), keep only its reading unless it is the very next page, and go on to the one after. */
function aheadDone(n: number) {
  const doc = pdf;
  const st = pdfPages.get(n);
  if (!doc || !st) return;
  const snap = snapOf(st.page, st.scan);
  try {
    const laid = arrange(processFurigana(snap.lines as OcrLine[], settings.value.display.furigana), null);
    pageReadHook?.(doc.ref, n, textFromLines(laid).text);
  } catch (e) { console.warn('ahead text', e); }
  const cur = scan.value?.doc?.page ?? 0;
  if (n !== cur + 1 && st.page.session) {
    // Further ahead than the next page: the picture is let go, what was read is kept.
    doc.snaps.set(n, snap);
    dropStash(st);
    pdfPages.delete(n);
  }
  setTimeout(readAhead, 0);
}

/** Reads the next unread page within ahead() of the page on screen, one at a time. */
function readAhead() {
  const doc = pdf;
  const cur = scan.value?.doc?.page;
  if (!doc || !cur || scan.value?.ref !== doc.ref) return;
  for (let n = cur + 1; n <= Math.min(cur + ahead(), doc.doc.numPages); n++) {
    if (pdfPages.has(n) || doc.snaps.has(n) || (doc.ahead.has(n) && n !== cur + 1)) continue;
    void prefetchPdf(n);
    return;
  }
}

function trimPdfPages() {
  while (pdfPages.size > MAX_PDF_PAGES) {
    const [k, st] = pdfPages.entries().next().value!;
    // A page put away keeps what was read from it.
    if (read(st.page)) (pdf ?? album)?.snaps.set(k, snapOf(st.page, st.scan));
    dropStash(st);
    pdfPages.delete(k);
  }
}

let rebuildTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleRebuild() {
  if (rebuildTimer) return;
  rebuildTimer = setTimeout(() => { rebuildTimer = null; rebuild(); }, 120);
}

// Furigana readings checked against the dictionary: "base|ocr" -> corrected reading (or null).
const rubyChecked = new Map<string, FuriganaCheck | null>();
const rubyAlts = new Map<string, string[][]>();
const rubyQueue = new Set<string>();
let rubyBusy = false;

async function checkRubyQueue() {
  if (rubyBusy || !dicts.value?.jmdict) return;
  rubyBusy = true;
  try {
    while (rubyQueue.size) {
      const key = rubyQueue.values().next().value as string;
      rubyQueue.delete(key);
      const [base, ocr] = key.split('|');
      try {
        rubyChecked.set(key, await checkFurigana(base, ocr, (p) => lookupPrefix(p), rubyAlts.get(key)));
      } catch {
        rubyChecked.set(key, null);
      }
    }
  } finally {
    rubyBusy = false;
  }
  scheduleRebuild();
}

/** Applies dictionary-checked readings to furigana, queueing unchecked ones. */
function checkRuby(lines: OcrLine[]): OcrLine[] {
  let queued = false;
  const out = lines.map((l) => {
    if (!l.ruby?.length) return l;
    return {
      ...l,
      ruby: l.ruby.flatMap((r) => {
        const base = l.chars.slice(r.from, r.to).map((c) => c.c).join('');
        const key = base + '|' + r.text;
        const res = rubyChecked.get(key);
        if (res === undefined) {
          rubyAlts.set(key, l.chars.slice(r.from, r.to).map((c) => (c.alts ?? []).filter((a) => a.p >= 0.01).map((a) => a.c)));
          rubyQueue.add(key);
          queued = true;
          return [r];
        }
        if (!res) return [r];
        if (res.fix) {
          // Persist the corrected kanji in the OCR result (old one kept as an alternative).
          const ch = l.chars[r.from + res.fix.i];
          if (ch && ch.c !== res.fix.c) {
            ch.alts = [{ c: ch.c, p: ch.p }, ...(ch.alts ?? []).filter((a) => a.c !== res.fix!.c)];
            ch.c = res.fix.c;
            ch.p = Math.max(ch.p, 0.9);
            ch.fixed = 'furigana';
          }
        }
        return res.parts.map((f) => ({ from: r.from + f.from, to: r.from + f.to, text: f.text }));
      }),
    };
  });
  if (queued) checkRubyQueue();
  return out;
}

/** Manual sections, with the pieces of lines cut by a section box in place of the line. */
function withPieces(sections: string[][] | null, lines: OcrLine[]): string[][] | null {
  if (!sections) return null;
  const pieces = new Map<string, string[]>();
  for (const l of lines) {
    const k = l.key!, cut = k.indexOf('~');
    if (cut > 0) pieces.set(k.slice(0, cut), [...(pieces.get(k.slice(0, cut)) ?? []), k]);
  }
  return sections.map((g) => g.flatMap((k) => [k, ...(pieces.get(k) ?? [])]));
}

/** When the page on screen started being read, and how long finding its lines / reading it took (for Diagnostics). */
let readStarted = 0;

/** Recomputes the page (text, furigana, sections, pending lines) from OCR results and edits. */
export function rebuild() {
  const s = scan.value;
  if (!s?.canvas || page.edited) return;
  const sess = page.session;
  const fromSession = sess ? sess.lines.filter((l) => l.result && !page.replaced.has(l.key)).map((l) => l.result!) : [];
  let all = [...fromSession, ...page.extra].filter((l) => !page.deleted.has(l.key!));
  // A box that has been read owns the characters it read: other lines lose the characters lying
  // on one of them. (Deciding by the box's own reading means a character on the box's edge ends
  // up in exactly one place, never in both and never in neither.)
  // Where boxes overlap, the newer one wins: an older box keeps what is left of its text.
  for (const [ai, a] of page.areas.entries()) {
    const own = page.areaReads.get(a.id);
    if (!own) continue;
    const newer = new Set(page.areas.slice(ai + 1).flatMap((b) => [...(page.areaReads.get(b.id) ?? [])].map((k) => k.split('~')[0])));
    const cells = all.filter((l) => own.has(l.key!)).flatMap((l) => charCells(l).map((c) => [0, 2, 4, 6].map((i) => ({ x: c[i], y: c[i + 1] }))));
    if (!cells.length) continue;
    const xs = cells.flat().map((p) => p.x), ys = cells.flat().map((p) => p.y);
    const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const taken = (c: Point) => c.x >= x0 && c.x <= x1 && c.y >= y0 && c.y <= y1 && cells.some((q) => pointInQuad(c, q));
    all = all.flatMap((l) => (own.has(l.key!) || newer.has(l.key!.split('~')[0]) ? [l] : trimLine(l, (c) => !taken(c))));
  }
  const processed = checkRuby(processFurigana(all, settings.value.display.furigana));
  let lines = arrange(processed, withPieces(page.sections, processed));
  const areaInfo: Scan['areas'] = [];
  if (page.areas.length) {
    const groups: string[][] = [];
    for (const l of lines as LaidOutLine[]) (groups[l.block] ??= []).push(l.key!);
    lines = arrange(processed, applyAreas(groups.filter(Boolean), processed, page.areas));
    for (const a of page.areas) {
      const mine = (lines as LaidOutLine[]).filter((l) => inArea(a, quadCentre(l.quad)));
      areaInfo.push({ ...a, section: mine.length ? (mine[0] as LaidOutLine).block : -1, count: mine.length, reading: areaJobs.has(a.id) });
    }
  }
  const pending = sess ? sess.lines.filter((l) => l.status !== 'done' && !page.replaced.has(l.key)).map((l) => ({ key: l.key, quad: l.geom.quad, busy: l.status === 'busy' })) : [];
  const total = sess?.lines.length ?? 0;
  const phase = page.error ? 'error' : page.phase === 'read' && sess?.finished ? 'done' : page.phase;
  (globalThis as { __mmLastOcr?: unknown }).__mmLastOcr = { raw: all, lines };
  setScan({
    lines, ...textFromLines(lines), pending,
    progress: { phase, done: sess?.done ?? 0, total },
    sectionsEdited: !!page.sections || page.areas.length > 0,
    areas: areaInfo,
    error: page.error,
  });
  if (readStarted && sess?.detected && !diag.lastPage.findMs) diag.lastPage.findMs = Math.round(performance.now() - readStarted);
  if (readStarted && phase === 'done' && sess) {
    diag.lastPage = { ...diag.lastPage, readMs: Math.round(performance.now() - readStarted), lines: lines.length, chars: lines.reduce((n, l) => n + l.chars.length, 0), pixels: `${s.canvas.width}×${s.canvas.height}` };
    readStarted = 0;
  }
  if (phase === 'done' && !lines.length && !s.busy) showToast('No text found', 'info');
  if (phase === 'done' && s.doc) readAhead();
  if (phase === 'done' && lines.length) void keepReading();
  if (phase === 'done' && lines.length) scheduleTurnAhead();
}

// --- PDFs ---------------------------------------------------------------------------------

const BASE = new URL(import.meta.env.BASE_URL, location.href).href;
/** The open PDF: its file (for saving), and readings of its pages from a saved scan. */
let pdf: { doc: PDFDocumentProxy; name: string; ref: string; file: Blob; snaps: Map<number, PageSnap>; key: string; texts: Map<number, string>; /** Pages already read ahead once (not read ahead again after being put away). */ ahead: Set<number> } | null = null;

// The page each PDF was last on (by file name and size), so reopening it carries on from there.
const LAST_PAGES = 'mobilemining.pdfPages';
function lastPages(): Record<string, number> {
  try { return JSON.parse(localStorage.getItem(LAST_PAGES) ?? '{}') as Record<string, number>; } catch { return {}; }
}
function rememberPage(key: string, n: number) {
  try {
    const all = Object.entries({ ...lastPages(), [key]: n }).filter(([k]) => k !== key);
    localStorage.setItem(LAST_PAGES, JSON.stringify(Object.fromEntries([...all.slice(-99), [key, n]])));
  } catch { /* ignore */ }
}

export interface PdfHit { page: number; before: string; match: string; after: string }

/**
 * Finds text in the open PDF: in its text layer, and for scanned pages in what has been read so
 * far. One hit per page (the first), in page order.
 */
export async function findInPdf(query: string, onProgress?: (page: number, pages: number) => void): Promise<PdfHit[]> {
  const doc = pdf;
  const q = query.trim().normalize('NFC');
  if (texts && q) {
    const needle = q.replace(/\s+/g, '');
    return texts.pages.flatMap((p, i) => {
      const flat = p.replace(/\s+/g, '');
      const at = flat.indexOf(needle);
      return at < 0 ? [] : [{ page: i + 1, before: flat.slice(Math.max(0, at - 10), at), match: flat.slice(at, at + needle.length), after: flat.slice(at + needle.length, at + needle.length + 14) }];
    });
  }
  if (!doc || !q) return [];
  const linesText = (lines: unknown[]) => (lines as OcrLine[]).map((l) => l.text).join('');
  const hits: PdfHit[] = [];
  for (let n = 1; n <= doc.doc.numPages; n++) {
    if (pdf !== doc) return hits;
    let text = doc.texts.get(n);
    if (text === undefined) {
      text = await pageText(doc.doc, n).catch(() => '');
      if (text.trim().length >= 4) doc.texts.set(n, text);
    }
    if (text.trim().length < 4) {
      // A scanned page: only what was read counts.
      const st = pdfPages.get(n);
      text = scan.value?.doc?.page === n ? scan.value.text.join('') : st ? linesText(snapOf(st.page, st.scan).lines) : doc.snaps.has(n) ? linesText(doc.snaps.get(n)!.lines) : '';
    }
    const flat = text.replace(/\s+/g, '');
    const want = q.replace(/\s+/g, '');
    const at = flat.indexOf(want);
    if (at >= 0) hits.push({ page: n, before: flat.slice(Math.max(0, at - 10), at), match: flat.slice(at, at + want.length), after: flat.slice(at + want.length, at + want.length + 14) });
    if (n % 10 === 0) { onProgress?.(n, doc.doc.numPages); await new Promise((r) => setTimeout(r)); }
  }
  return hits;
}

/** Goes up with each thing opened: an earlier one still loading then steps aside. */
let openSeq = 0;
export async function openPdfFile(file: Blob, name = 'PDF', saved?: { ref: string; snaps: Map<number, PageSnap>; page: number }) {
  const seq = ++openSeq;
  album = null;
  texts = null;
  page.session?.cancel();
  if (scan.value?.url) URL.revokeObjectURL(scan.value.url);
  clearTurns();
  clearPdfPages();
  pageDirection = null;
  scan.value = null;
  opening.value = name;
  view.value = 'scan';
  try {
    const doc = await openPdf(await file.arrayBuffer(), BASE);
    // Something else was opened meanwhile: this one is let go.
    if (seq !== openSeq) { void doc.loadingTask.destroy().catch(() => {}); return; }
    void pdf?.doc.loadingTask.destroy().catch(() => {});
    pdf = { doc, name, ref: saved?.ref ?? newRef(), file, snaps: saved?.snaps ?? new Map(), key: `${name}|${file.size}`, texts: new Map(), ahead: new Set() };
    // A PDF opens where it was left, saved or not.
    await showPdfPage(saved?.page ?? lastPages()[pdf.key] ?? 1);
  } catch (e) {
    if (seq !== openSeq) return;
    view.value = 'capture';
    throw e;
  } finally {
    if (seq === openSeq) opening.value = null;
  }
}

// --- Text documents: books, subtitles, documents ----------------------------------------------------

/** The open text document: its pages (a chapter, or part of a long one, each). */
let texts: { name: string; ref: string; key: string; pages: string[] } | null = null;

/** Opens pages of plain text as a document on the Read tab, where it was left last time. */
export function openTextDoc(name: string, pages: string[], opts: { ref?: string; key?: string; page?: number } = {}) {
  if (!pages.length) throw new Error('No text in this file');
  openSeq++;
  page.session?.cancel();
  if (scan.value?.url) URL.revokeObjectURL(scan.value.url);
  clearTurns();
  clearPdfPages();
  void pdf?.doc.loadingTask.destroy().catch(() => {});
  pdf = null;
  album = null;
  scan.value = null;
  const key = opts.key ?? `${name}|${pages.length}|${pages[0].length}`;
  texts = { name, ref: opts.ref ?? newRef(), key, pages };
  showTextPage(opts.page ?? lastPages()[key] ?? 1);
}

function showTextPage(n: number) {
  const t = texts;
  if (!t) return;
  const num = Math.min(Math.max(1, n), t.pages.length);
  rememberPage(t.key, num);
  page.session?.cancel();
  page = freshPage();
  const cps = Array.from(t.pages[num - 1].normalize('NFC'));
  scan.value = {
    ...blankScan(null, null, t.pages.length > 1 ? `${t.name} p.${num}` : t.name, t.ref),
    text: cps, meta: cps.map(() => null), lineOf: cps.map(() => -1), geom: cps.map(() => null), doc: { page: num, pages: t.pages.length },
  };
  view.value = 'scan';
  // The next page's new words are worked out ahead.
  if (num < t.pages.length) pageReadHook?.(t.ref, num + 1, Array.from(t.pages[num].normalize('NFC')));
}

// --- Multi-scan: several photos as one document ---------------------------------------------------

/** The open album: its photos (JPEG), the pages read so far, and pages being read in the background. */
let album: { name: string; ref: string; pages: Blob[]; snaps: Map<number, PageSnap>; reading: Map<number, Promise<void>> } | null = null;
let albumBusy = false;

/** Starts a new album (multi-scan). Photos are added with addAlbumPage and it is opened with openAlbum. */
export function startAlbum(name = '', saved?: { ref: string; pages: Blob[]; snaps: Map<number, PageSnap> }) {
  openSeq++;
  page.session?.cancel();
  clearTurns();
  clearPdfPages();
  void pdf?.doc.loadingTask.destroy().catch(() => {});
  pdf = null;
  texts = null;
  album = { name: name || new Date().toLocaleString(), ref: saved?.ref ?? newRef(), pages: saved?.pages ?? [], snaps: saved?.snaps ?? new Map(), reading: new Map() };
}

/** Adds a photo to the album; it is read in the background while more are taken. Returns how many pages there are. */
export function addAlbumPage(photo: Blob): number {
  if (!album) startAlbum();
  album!.pages.push(photo);
  void readAlbumPages();
  return album!.pages.length;
}

export const albumPageCount = () => album?.pages.length ?? 0;
/** Whether the scan with this ref is the open album (pages can be added to it). */
export const isOpenAlbum = (ref: string | undefined) => !!album && album.ref === ref;

/** After photos were added to the open album: shows the first new page (`from`), and a saved scan is saved again with them. */
export async function showAddedAlbumPages(from: number) {
  const al = album;
  if (!al) return;
  const pages = al.pages.length;
  for (const st of pdfPages.values()) if (st.scan.ref === al.ref && st.scan.doc) st.scan = { ...st.scan, doc: { ...st.scan.doc, pages } };
  const cur = scan.value;
  if (cur?.ref !== al.ref) return openAlbum(from);
  if (cur.doc) scan.value = { ...cur, doc: { ...cur.doc, pages } };
  view.value = 'scan';
  await showAlbumPage(from);
  if (savedScans.value.some((x) => x.id === al.ref)) await saveCurrentScan();
}

/** Reads the album's unread pages one after another, keeping only what was read (not the big pictures). */
async function readAlbumPages() {
  if (albumBusy || !album || settings.value.ocr.engine !== 'local') return;
  albumBusy = true;
  const al = album;
  try {
    for (let n = 1; n <= al.pages.length; n++) {
      if (album !== al) return;
      if (al.snaps.has(n) || al.reading.has(n) || scan.value?.doc?.page === n && scan.value.ref === al.ref) continue;
      const job = (async () => {
        const canvas = await toCanvas(al.pages[n - 1]);
        await ensureOcrEngine();
        const sess = new OcrSession(canvas, { ...settings.value.ocr }, () => {});
        await sess.ready;
        await new Promise<void>((done) => { const t = setInterval(() => { if (sess.finished || sess.cancelled || sess.error || album !== al) { clearInterval(t); done(); } }, 150); });
        if (album !== al) { sess.cancel(); return; }
        if (sess.finished) {
          const pg = freshPage();
          pg.session = sess;
          const snap = snapOf(pg, blankScan(null, null, ''));
          al.snaps.set(n, snap);
          try { pageReadHook?.(al.ref, n, textFromLines(arrange(processFurigana(snap.lines as OcrLine[], settings.value.display.furigana), null)).text); } catch (e) { console.warn('album text', e); }
        }
      })().catch((e) => console.warn('album page', n, e)).finally(() => { al.reading.delete(n); });
      al.reading.set(n, job);
      await job;
    }
  } finally {
    albumBusy = false;
  }
}

/** Opens the album on the Read tab (at `pageNo`), as one document with a page for each photo. */
export async function openAlbum(pageNo = 1) {
  if (!album?.pages.length) return;
  if (scan.value?.url) URL.revokeObjectURL(scan.value.url);
  scan.value = null;
  opening.value = album.name;
  view.value = 'scan';
  try {
    await showAlbumPage(pageNo);
  } finally {
    opening.value = null;
  }
}

async function showAlbumPage(n: number) {
  const al = album;
  if (!al) return;
  const pages = al.pages.length;
  const num = Math.min(Math.max(1, n), pages);
  const cur = scan.value?.doc?.page;
  if (cur === num && scan.value?.ref === al.ref) return;
  const left = takeCurrent();
  if (left && cur && left.scan.ref === al.ref) pdfPages.set(cur, left);
  else if (left) dropStash(left);
  clearTurns();
  const kept = pdfPages.get(num);
  if (kept) { pdfPages.delete(num); restore(kept); return; }
  // Being read in the background right now: wait for that instead of reading it twice.
  await al.reading.get(num);
  if (album !== al) return;
  const canvas = await toCanvas(al.pages[num - 1]);
  const url = URL.createObjectURL(al.pages[num - 1]);
  pageDirection = null;
  page.session?.cancel();
  page = freshPage();
  checkedOrientation.add(canvas);
  scan.value = { ...blankScan(canvas, url, pages > 1 ? `${al.name} p.${num}` : al.name, al.ref), doc: { page: num, pages } };
  view.value = 'scan';
  trimPdfPages();
  const snap = al.snaps.get(num);
  if (snap) applySnap(snap);
  else startAnalysis();
  void readAlbumPages();
}

/** Shows page n of the open PDF: its own text when it has some, otherwise OCR. */
export async function showPdfPage(n: number) {
  if (texts) return showTextPage(n);
  if (album) return showAlbumPage(n);
  if (!pdf) return;
  const pages = pdf.doc.numPages;
  const num = Math.min(Math.max(1, n), pages);
  rememberPage(pdf.key, num);
  // The page being left is kept (once read), so coming back to it is instant.
  const cur = scan.value?.doc?.page;
  if (cur === num) return;
  const left = takeCurrent();
  if (left && cur) pdfPages.set(cur, left);
  else if (left) dropStash(left);
  clearTurns();
  // Pages still being read ahead give way to the one asked for.
  for (const [k, st] of [...pdfPages]) if (k !== num && st.page.session && !st.page.session.finished) { dropStash(st); pdfPages.delete(k); }
  const kept = pdfPages.get(num);
  if (kept) {
    pdfPages.delete(num);
    restore(kept);
    return;
  }
  const { canvas, lines, textChars } = await renderPage(pdf.doc, num);
  const url = await canvasUrl(canvas);
  pageDirection = null;
  page.session?.cancel();
  page = freshPage();
  checkedOrientation.add(canvas); // PDF pages come the right way up
  scan.value = { ...blankScan(canvas, url, `${pdf.name} p.${num}`, pdf.ref), doc: { page: num, pages } };
  view.value = 'scan';
  trimPdfPages();
  const snap = pdf.snaps.get(num);
  if (snap && !(textChars >= 4 && untouched(snap))) {
    applySnap(snap);
  } else if (textChars >= 4) {
    page.extra = lines;
    page.phase = 'done';
    rebuild();
  } else {
    startAnalysis();
  }
}

export async function openImage(blob: Blob, source = '', saved?: { ref: string; snap?: PageSnap }) {
  openSeq++;
  album = null;
  texts = null;
  void pdf?.doc.loadingTask.destroy().catch(() => {});
  pdf = null;
  // Go to the Read tab at once: decoding a camera photo takes a moment on a phone.
  page.session?.cancel();
  if (scan.value?.url) URL.revokeObjectURL(scan.value.url);
  clearTurns();
  clearPdfPages();
  pageDirection = null;
  scan.value = null;
  opening.value = source || 'photo';
  view.value = 'scan';
  try {
    const canvas = await toCanvas(blob);
    // The photo itself is shown (no re-encoding); the canvas is what gets read.
    const url = URL.createObjectURL(blob);
    scan.value = blankScan(canvas, url, source, saved?.ref);
    if (saved?.snap) { checkedOrientation.add(canvas); page = freshPage(); applySnap(saved.snap); }
    else startAnalysis();
  } catch (e) {
    view.value = 'capture';
    throw e;
  } finally {
    opening.value = null;
  }
}

/** Text as a page of its own, apart from the open scan (what the search box looks up in). */
export function textDoc(text: string): Scan {
  const cps = Array.from(text.normalize('NFC'));
  return { ...blankScan(null, null, '', 'search'), text: cps, meta: cps.map(() => null), lineOf: cps.map(() => -1), geom: cps.map(() => null) };
}

export function openText(text: string, source = '', ref?: string) {
  openSeq++;
  album = null;
  texts = null;
  if (scan.value?.url) URL.revokeObjectURL(scan.value.url);
  page.session?.cancel();
  clearTurns();
  clearPdfPages();
  void pdf?.doc.loadingTask.destroy().catch(() => {});
  pdf = null;
  page = freshPage();
  const cps = Array.from(text.normalize('NFC'));
  scan.value = { ...blankScan(null, null, source, ref), text: cps, meta: cps.map(() => null), lineOf: cps.map(() => -1), geom: cps.map(() => null) };
  autoLookup.value = true;
  view.value = 'scan';
}

/** Text direction chosen for the page on screen (the toolbar's 縦 / 横); the next page starts from the setting again. */
let pageDirection: Orientation | null = null;
/** Reads the page again taking its text as vertical or horizontal. */
export function setPageDirection(o: Orientation) {
  pageDirection = o;
  startAnalysis();
}

/** Starts (or restarts) reading the whole photo in the background. Returns immediately. */
export function startAnalysis() {
  const s = scan.value;
  if (!s?.canvas) return;
  page.session?.cancel();
  page = freshPage();
  readStarted = performance.now();
  diag.lastPage = { findMs: 0, readMs: 0, lines: 0, chars: 0, pixels: '' };
  const canvas = s.canvas;
  const o = { ...settings.value.ocr, orientation: pageDirection ?? settings.value.ocr.orientation };
  setScan({ progress: { phase: 'models', done: 0, total: 0 }, error: null });
  if (o.engine === 'cloud') {
    page.phase = 'detect';
    rebuild();
    recognize(canvas, null, { ...o })
      .then((res) => {
        if (scan.value?.canvas !== canvas) return;
        page.extra = res.lines.map((l, i) => ({ ...l, key: `c${i}` }));
        page.phase = 'done';
        rebuild();
      })
      .catch((e) => { page.error = String(e?.message ?? e); rebuild(); showToast(page.error!, 'error'); });
    return;
  }
  ensureOcrEngine()
    .then(async () => {
      if (scan.value?.canvas !== canvas) return;
      page.phase = 'detect';
      rebuild();
      // Photos often come out sideways or upside down: the session checks (once per photo) and
      // asks us to turn the page upright.
      const check = settings.value.ocr.autoRotate && !checkedOrientation.has(canvas);
      checkedOrientation.add(canvas);
      const rotatePage = async (rotate: number) => {
        if (scan.value?.canvas !== canvas) return null;
        const cv = rotateCanvas(canvas, rotate);
        checkedOrientation.add(cv);
        const old = scan.value.url;
        scan.value = { ...scan.value, canvas: cv, url: await canvasUrl(cv) };
        if (old) URL.revokeObjectURL(old);
        showToast(`Turned the photo ${rotate === 180 ? 'upside down' : rotate === 90 ? 'left' : 'right'} to make the text upright (⟳ to change)`, 'info');
        return cv;
      };
      const sess = new OcrSession(canvas, { ...o }, () => scheduleRebuild(), check ? rotatePage : undefined);
      page.session = sess;
      sess.ready.then(() => { if (page.session === sess) { page.phase = 'read'; rebuild(); } });
    })
    .catch((e) => { page.error = String(e?.message ?? e); rebuild(); showToast(page.error!, 'error'); });
}

/** Re-reads the whole photo (rect = null) or one area of it, optionally forcing the text direction. */
export async function runOcr(rect: Rect | null, orientation?: Orientation, replaceKeys?: string[]) {
  const s = scan.value;
  if (!s?.canvas) return;
  if (!rect) { startAnalysis(); return; }
  if (s.busy) return;
  setScan({ busy: true });
  try {
    await ensureOcrEngine();
    const o = settings.value.ocr;
    const res = await recognize(s.canvas, rect, { ...o, orientation: orientation ?? o.orientation });
    const tag = `a${++page.seq}_`;
    const found = res.lines.map((l, i) => ({ ...l, key: tag + i }));
    const inside = (q: Point[]) => {
      const cx = (q[0].x + q[2].x) / 2, cy = (q[0].y + q[2].y) / 2;
      return cx >= rect.x && cx <= rect.x + rect.w && cy >= rect.y && cy <= rect.y + rect.h;
    };
    // Replace what was there (read or still pending) with the new reading.
    const old = new Set(replaceKeys ?? []);
    for (const l of page.session?.lines ?? []) if (inside(l.geom.quad)) old.add(l.key);
    for (const l of page.extra) if (inside(l.quad)) old.add(l.key!);
    for (const k of old) page.replaced.add(k);
    page.session?.skip(old);
    page.extra = [...page.extra.filter((l) => !old.has(l.key!)), ...found];
    if (page.sections) {
      // Put the new lines where the old ones were (or in a new section at the end).
      const newKeys = found.map((l) => l.key);
      const at = page.sections.findIndex((g) => g.some((k) => old.has(k)));
      const secs = page.sections.map((g) => g.filter((k) => !old.has(k)));
      if (at >= 0) secs[at] = [...secs[at], ...newKeys];
      else secs.push(newKeys);
      page.sections = secs.filter((g) => g.length);
    }
    rebuild();
  } catch (e) {
    showToast(String((e as Error)?.message ?? e), 'error');
  } finally {
    setScan({ busy: false });
  }
}

/** Replaces one OCR'd character (keeps the old one as an alternative). */
export function correctChar(index: number, c: string) {
  const s = scan.value;
  if (!s) return;
  const m = s.meta[index];
  if (m && !page.edited && s.canvas) {
    m.alts = [{ c: m.c, p: m.p }, ...(m.alts ?? []).filter((a) => a.c !== c)];
    m.c = c;
    m.p = 1;
    m.fixed = 'user';
    rebuild();
  } else {
    const text = [...s.text];
    text[index] = c;
    scan.value = { ...s, text };
  }
}

/** The user typed their own text: keep it, and stop background reading. */
export function setEditedText(text: string) {
  const s = scan.value;
  if (!s) return;
  page.session?.cancel();
  page.edited = true;
  const cps = Array.from(text.normalize('NFC'));
  scan.value = { ...s, text: cps, meta: cps.map(() => null), lineOf: cps.map(() => -1), geom: cps.map(() => null), ruby: [], pending: [], progress: s.progress && { ...s.progress, phase: 'done' } };
}

/** Character under an image point (nearest within half a character), or -1. */
export function charAt(p: Point): number {
  const g = scan.value?.geom ?? [];
  let best = -1, bestD = Infinity;
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (!c) continue;
    const q = [{ x: c[0], y: c[1] }, { x: c[2], y: c[3] }, { x: c[4], y: c[5] }, { x: c[6], y: c[7] }];
    if (pointInQuad(p, q)) return i;
    const cx = (c[0] + c[4]) / 2, cy = (c[1] + c[5]) / 2;
    const size = Math.hypot(c[6] - c[0], c[7] - c[1]);
    const d = Math.hypot(cx - p.x, cy - p.y);
    if (d < size * 0.75 && d < bestD) { bestD = d; best = i; }
  }
  return best;
}

/**
 * The user tapped an image point that hasn't been read yet: read that line (plus its furigana
 * and neighbours) before anything else, or read the area around the tap if no line was found.
 */
export async function focusAt(p: Point): Promise<number> {
  let i = charAt(p);
  if (i >= 0) return i;
  const s = scan.value;
  if (!s?.canvas) return -1;
  const sess = page.session;
  if (sess) {
    await sess.ready;
    const li = sess.lineAt(p);
    if (li >= 0 && !page.replaced.has(sess.lines[li].key)) {
      await sess.prioritize([li, ...sess.neighbours(li)]);
      rebuild();
      i = charAt(p);
      if (i >= 0 || sess.lines[li].result) return i;
    }
  }
  // Nothing was detected here: leave it (⬚ Area reads a part of the photo on request).
  return -1;
}

// --- Section editing ----------------------------------------------------------------------

/** Current sections as line keys, in reading order. */
export function currentSections(): string[][] {
  const out: string[][] = [];
  for (const l of (scan.value?.lines ?? []) as LaidOutLine[]) {
    (out[l.block] ??= []).push(l.key!);
  }
  return out.filter(Boolean);
}

function editSections(fn: (secs: string[][]) => string[][]) {
  page.sections = fn(page.sections ? page.sections.map((g) => [...g]) : currentSections()).filter((g) => g.length);
  rebuild();
}

export const moveSection = (i: number, d: -1 | 1) => editSections((secs) => {
  const j = i + d;
  if (j >= 0 && j < secs.length) [secs[i], secs[j]] = [secs[j], secs[i]];
  return secs;
});

export const mergeSections = (a: number, b: number) => editSections((secs) => {
  if (a === b) return secs;
  const [lo, hi] = a < b ? [a, b] : [b, a];
  secs[lo] = [...secs[lo], ...secs[hi]];
  secs.splice(hi, 1);
  return secs;
});

export const deleteSection = (i: number) => editSections((secs) => {
  for (const k of secs[i] ?? []) page.deleted.add(k);
  secs.splice(i, 1);
  return secs;
});

/** Re-reads a section with a forced text direction. */
export async function redirectSection(i: number, orientation: 'horizontal' | 'vertical') {
  const s = scan.value;
  if (!s?.canvas) return;
  const lines = (s.lines as LaidOutLine[]).filter((l) => l.block === i);
  if (!lines.length) return;
  if (!page.sections) page.sections = currentSections();
  const xs = lines.flatMap((l) => l.quad.map((p) => p.x)), ys = lines.flatMap((l) => l.quad.map((p) => p.y));
  const pad = 6;
  const rect = { x: Math.max(0, Math.min(...xs) - pad), y: Math.max(0, Math.min(...ys) - pad), w: 0, h: 0 };
  rect.w = Math.min(s.canvas.width - rect.x, Math.max(...xs) - rect.x + pad);
  rect.h = Math.min(s.canvas.height - rect.y, Math.max(...ys) - rect.y + pad);
  await runOcr(rect, orientation, lines.map((l) => l.key!));
}

/** Keys of read and not-yet-read lines whose centre lies inside `rect`. */
function keysInside(rect: Rect): string[] {
  const inside = (q: Point[]) => {
    const cx = (q[0].x + q[1].x + q[2].x + q[3].x) / 4, cy = (q[0].y + q[1].y + q[2].y + q[3].y) / 4;
    return cx >= rect.x && cx <= rect.x + rect.w && cy >= rect.y && cy <= rect.y + rect.h;
  };
  const keys = ((scan.value?.lines ?? []) as LaidOutLine[]).filter((l) => inside(l.quad)).map((l) => l.key!);
  for (const p of scan.value?.pending ?? []) if (inside(p.quad)) keys.push(p.key);
  return keys;
}

/**
 * Sets the box of section `i` (or creates a new section when i is null): the lines inside the box
 * belong to it; lines pushed out of it become their own section right after it.
 * Returns false when there is no text in the box (the caller can read the area instead).
 */
export function setSectionBox(i: number | null, rect: Rect): boolean {
  const inside = new Set(keysInside(rect));
  if (!inside.size) return false;
  editSections((secs) => {
    const out: string[][] = [];
    secs.forEach((g, gi) => {
      if (gi === i) {
        out.push([...inside]);
        const left = g.filter((k) => !inside.has(k));
        if (left.length) out.push(left);
      } else {
        out.push(g.filter((k) => !inside.has(k)));
      }
    });
    if (i === null) {
      // A user-drawn section goes where its text was in the reading order.
      const at = secs.findIndex((g) => g.some((k) => inside.has(k)));
      out.splice(at < 0 ? out.length : at, 0, [...inside]);
    }
    return out;
  });
  return true;
}

/** New section from a drawn box; reads the area when nothing was detected there. */
export async function newSectionFromBox(rect: Rect) {
  if (setSectionBox(null, rect)) return;
  if (!page.sections) page.sections = currentSections();
  await runOcr(rect);
}

/** Reads section i's box again (catches text the detector missed). */
export async function rereadSection(i: number, rect?: Rect) {
  const s = scan.value;
  if (!s?.canvas) return;
  const lines = (s.lines as LaidOutLine[]).filter((l) => l.block === i);
  if (!page.sections) page.sections = currentSections();
  const r = rect ?? sectionRect(lines, s.canvas.width, s.canvas.height);
  if (r) await runOcr(r, undefined, lines.map((l) => l.key!));
}

function sectionRect(lines: OcrLine[], W: number, H: number): Rect | null {
  if (!lines.length) return null;
  const xs = lines.flatMap((l) => l.quad.map((p) => p.x)), ys = lines.flatMap((l) => l.quad.map((p) => p.y));
  const pad = 6;
  const x = Math.max(0, Math.min(...xs) - pad), y = Math.max(0, Math.min(...ys) - pad);
  return { x, y, w: Math.min(W - x, Math.max(...xs) - x + pad), h: Math.min(H - y, Math.max(...ys) - y + pad) };
}

export function resetSections() {
  page.sections = null;
  for (const a of [...page.areas]) dropArea(a.id);
  page.deleted.clear();
  rebuild();
}

// --- Area (section box) actions --------------------------------------------------------------

/**
 * Creates a section box from a drawn rectangle. Where it overlaps older boxes it takes the text;
 * they keep the rest of theirs. Only a box it mostly covers is removed.
 * The box is read on its own right away (in the background; the box is usable meanwhile).
 */
export function createArea(rect: Rect): { area: Area; reading: Promise<void> } {
  const a: Area = { id: `u${++page.seq}`, cx: rect.x + rect.w / 2, cy: rect.y + rect.h / 2, w: rect.w, h: rect.h, angle: 0 };
  for (const o of [...page.areas]) if (areaOverlap(o, a) >= COVERED) dropArea(o.id);
  page.areas.push(a);
  rebuild();
  return { area: a, reading: readArea(a.id) };
}

/** Moves / stretches / rotates a section box, and reads it again. */
export function updateArea(id: string, geom: Omit<Area, 'id'>) {
  page.areas = page.areas.map((a) => (a.id === id ? { ...geom, id } : a));
  // The box being handled counts as the newest: it wins any overlap. A box it mostly covers goes.
  const me = page.areas.find((a) => a.id === id);
  if (me) {
    page.areas = [...page.areas.filter((a) => a.id !== id), me];
    for (const o of [...page.areas]) if (o.id !== id && areaOverlap(o, me) >= COVERED) dropArea(o.id);
  }
  rebuild(); // show the new geometry now, even while an earlier read is still running
  void readArea(id);
}

export function deleteArea(id: string) {
  dropArea(id);
  rebuild();
}

/** Removes a box and the lines read from it (the text under it comes back). */
function dropArea(id: string) {
  page.areas = page.areas.filter((a) => a.id !== id);
  const r = page.areaReads.get(id);
  if (r) page.extra = page.extra.filter((l) => !r.has(l.key!));
  page.areaReads.delete(id);
}

/** A box this much under a newer one has nothing useful left. */
const COVERED = 0.6;
const areaJobs = new Map<string, Promise<void>>();
const areaDirty = new Set<string>();

/** Rasterizes a rotated crop around section box `a` (extra `quarter` × 90° CW) onto its own canvas. */
function cropAreaCanvas(source: HTMLCanvasElement, a: Area, pad: number, quarter: number) {
  const theta = a.angle + (quarter * Math.PI) / 2;
  const cw = Math.max(4, Math.ceil((quarter % 2 ? a.h : a.w) + 2 * pad));
  const ch = Math.max(4, Math.ceil((quarter % 2 ? a.w : a.h) + 2 * pad));
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, cw, ch);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.translate(cw / 2, ch / 2);
  ctx.rotate(-theta);
  ctx.translate(-a.cx, -a.cy);
  ctx.drawImage(source, 0, 0);
  return { canvas, cw, ch, theta };
}

/**
 * Reads a section box on its own (straightened to the box's angle, keeping only characters inside
 * the box). When the first local read is empty or unsure, tests 180°/90°/270° rotations so upside-down
 * or sideways titles read without turning the whole page. Called again while a read is running, it
 * reads once more with the newest geometry.
 */
export function readArea(id: string): Promise<void> {
  const running = areaJobs.get(id);
  if (running) { areaDirty.add(id); return running; }
  const pg = page;
  const job = (async () => {
    await Promise.resolve(); // registered in areaJobs before the first rebuild
    try {
      do {
        areaDirty.delete(id);
        const a = pg.areas.find((x) => x.id === id);
        const s = scan.value;
        if (!a || !s?.canvas || page !== pg) return;
        rebuild(); // shows the box as being read
        // Read a little beyond the box so characters on its edge are seen whole; only those whose
        // centre is inside the box are kept.
        const pad = Math.min(60, Math.max(12, Math.min(a.w, a.h) * 0.3));
        if (a.w < 4 || a.h < 4) return;
        await ensureOcrEngine();
        const opts = settings.value.ocr;
        // A box is read enlarged, which finds small text the page's reading missed. Large, widely
        // spaced characters (a title) then come apart into one-character lines: `coarse` reads the
        // box at the size the page itself is read at, where they hold together.
        const pageScale = Math.min(opts.detMaxSide / Math.max(s.canvas!.width, s.canvas!.height), 2);
        const readAt = async (q: number, coarse = false) => {
          const { canvas, cw, ch, theta } = cropAreaCanvas(s.canvas!, a, pad, q);
          const res = await recognize(canvas, null, coarse ? { ...opts, detMaxSide: Math.max(96, Math.round(pageScale * Math.max(cw, ch))) } : opts);
          const mapped = mapAreaLines(res.lines, a, cw, ch, theta, q % 2 === 1);
          return mapped.flatMap((l, i) => trimLine({ ...l, key: `t${i}` }, (c) => inArea(a, c)));
        };
        let best = await readAt(0);
        let bestScore = scoreAreaLines(best);
        // Scattered characters, or text in under half of the box: what is in it was probably not
        // taken in whole.
        const partial = areaReadingFragmented(bestScore) || (best.length > 0 && areaSpan(best, a) < 0.5);
        if (opts.engine === 'local' && (partial || !areaReadingStrong(bestScore))) {
          const tries: [number, boolean][] = [...(partial ? [[0, true] as [number, boolean]] : []), [2, false], [1, false], [3, false]];
          for (const [q, coarse] of tries) {
            if (areaDirty.has(id) || page !== pg || !pg.areas.some((x) => x.id === id)) break;
            const cand = await readAt(q, coarse);
            const candScore = scoreAreaLines(cand);
            if (candScore.score > bestScore.score + 0.03) {
              best = cand;
              bestScore = candScore;
            }
            if (areaReadingStrong(bestScore) && !(areaReadingFragmented(bestScore) || areaSpan(best, a) < 0.5)) break;
          }
        }
        const cur = pg.areas.find((x) => x.id === id);
        if (!cur || page !== pg) return;
        if (areaDirty.has(id)) continue; // moved meanwhile: read the new place
        const tag = `a${++pg.seq}_`;
        const found = best.map((l, i) => ({ ...l, key: tag + i }));
        const prev = pg.areaReads.get(id);
        pg.extra = [...pg.extra.filter((l) => !prev?.has(l.key!)), ...found];
        pg.areaReads.set(id, new Set(found.map((l) => l.key!)));
      } while (areaDirty.has(id));
    } catch (e) {
      showToast(String((e as Error)?.message ?? e), 'error');
    } finally {
      areaJobs.delete(id);
      if (page === pg) rebuild();
    }
  })();
  areaJobs.set(id, job);
  return job;
}

/** Reads a section box again. */
export const rereadArea = readArea;

// --- Saved scans ------------------------------------------------------------------------------

/** A page as it stands: what was read (with corrections), minus what the user removed. */
function snapOf(pg: Page, s: Scan): PageSnap {
  const fromSession = pg.session ? pg.session.lines.filter((l) => l.result && !pg.replaced.has(l.key)).map((l) => l.result!) : [];
  return {
    lines: [...fromSession, ...pg.extra].filter((l) => !pg.deleted.has(l.key!)),
    sections: pg.sections,
    areas: pg.areas,
    areaReads: [...pg.areaReads].map(([k, v]) => [k, [...v]]),
    text: pg.edited ? s.text : undefined,
  };
}

function pageFromSnap(snap: PageSnap): Partial<Page> {
  return {
    extra: snap.lines as OcrLine[], sections: snap.sections, areas: snap.areas as Area[],
    areaReads: new Map(snap.areaReads.map(([k, v]) => [k, new Set(v)])),
    seq: 100000, // new boxes and re-reads get keys clear of the saved ones
    phase: 'done',
  };
}

/**
 * A saved page that is nothing but the PDF's own text, as it came. It is taken from the PDF again
 * instead of from the save, so improvements to how PDF text is placed reach saved scans too.
 */
const untouched = (snap: PageSnap) => !snap.text && !snap.sections && !snap.areas.length && (snap.lines as OcrLine[]).every((l) => /^p\d+$/.test(l.key ?? '') && l.chars.every((c) => !c.fixed));

/** Shows a saved reading on the page that was just opened. */
function applySnap(snap: PageSnap) {
  Object.assign(page, pageFromSnap(snap));
  rebuild();
  if (snap.text && scan.value) {
    page.edited = true;
    const cps = snap.text;
    scan.value = { ...scan.value, text: cps, meta: cps.map(() => null), lineOf: cps.map(() => -1), geom: cps.map(() => null), ruby: [], pending: [] };
  }
}

const read = (pg: Page) => (pg.session ? pg.session.finished : pg.phase === 'done' || pg.edited);

/**
 * Saves the open scan on this device (again under the same entry if it was saved before): the
 * photo as it is turned now, or the whole PDF, with everything read so far.
 */
export async function saveCurrentScan(name?: string): Promise<SavedScan> {
  const s = scan.value;
  if (!s) throw new Error('Nothing to save');
  const old = savedScans.value.find((x) => x.id === s.ref);
  const base = { id: s.ref, created: old?.created ?? Date.now(), opened: Date.now(), profile: settings.value.profile };
  const json = (v: unknown) => new Blob([JSON.stringify(v)]).size;
  let rec: SavedScan, file: Blob | undefined, saved: Record<number, PageSnap> = {};
  if (!s.canvas) {
    // A text document is saved whole (its pages apart with form feeds), and where it is open.
    const whole = texts && texts.ref === s.ref ? texts : null;
    const text = whole ? whole.pages.join('\f') : s.text.join('');
    rec = { ...base, name: whole?.name ?? (s.source || text.slice(0, 24)), kind: 'text', size: new Blob([text]).size, page: s.doc?.page ?? 1, pageCount: whole?.pages.length ?? 1, text };
  } else {
    const thumb = (() => {
      const k = 160 / Math.max(s.canvas.width, s.canvas.height);
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(s.canvas.width * k)); c.height = Math.max(1, Math.round(s.canvas.height * k));
      c.getContext('2d')!.drawImage(s.canvas, 0, 0, c.width, c.height);
      return c.toDataURL('image/jpeg', 0.7);
    })();
    if (album && s.doc && album.ref === s.ref) {
      const pages: Record<number, PageSnap> = { ...Object.fromEntries(album.snaps) };
      for (const [n, st] of pdfPages) if (read(st.page)) pages[n] = snapOf(st.page, st.scan);
      if (read(page)) pages[s.doc.page] = snapOf(page, s);
      // The photos travel as one file: a zip of them, stored as they are.
      const { zipSync } = await import('fflate');
      const entries: Record<string, [Uint8Array, { level: 0 }]> = {};
      for (const [i, b] of album.pages.entries()) entries[`${i + 1}.jpg`] = [new Uint8Array(await b.arrayBuffer()), { level: 0 }];
      file = new Blob([zipSync(entries) as BlobPart], { type: 'application/zip' });
      rec = { ...base, name: album.name, kind: 'album', size: file.size + json(pages), thumb, page: s.doc.page, pageCount: album.pages.length };
      saved = pages;
    } else if (pdf && s.doc) {
      const pages: Record<number, PageSnap> = { ...Object.fromEntries(pdf.snaps) };
      for (const [n, st] of pdfPages) if (read(st.page)) pages[n] = snapOf(st.page, st.scan);
      if (read(page)) pages[s.doc.page] = snapOf(page, s);
      file = pdf.file;
      rec = { ...base, name: pdf.name, kind: 'pdf', size: file.size + json(pages), thumb, page: s.doc.page, pageCount: s.doc.pages };
      saved = pages;
      pdf.snaps = new Map(Object.entries(pages).map(([k, v]) => [Number(k), v]));
    } else {
      const pages: Record<number, PageSnap> = read(page) ? { 1: snapOf(page, s) } : {};
      file = await new Promise<Blob>((res, rej) => s.canvas!.toBlob((b) => (b ? res(b) : rej(new Error('Could not encode the photo'))), 'image/jpeg', 0.9));
      rec = { ...base, name: s.source || new Date().toLocaleString(), kind: 'image', size: file.size + json(pages), thumb, page: 1, pageCount: 1 };
      saved = pages;
    }
  }
  if (name?.trim()) rec.name = name.trim();
  else if (old) rec.name = old.name; // keeps a name given earlier
  await putScan(rec, file, saved);
  await refreshSavedScans();
  return rec;
}

const keptReadings = new Set<string>();
/**
 * A saved scan keeps what is read after it was saved too: a page still being read when Save was
 * pressed, or a PDF page turned to later. Without this such a page would be read again every
 * time the scan is opened.
 */
async function keepReading() {
  const s = scan.value;
  if (!s?.canvas || !read(page) || page.error) return;
  const rec = savedScans.value.find((x) => x.id === s.ref);
  const n = s.doc?.page ?? 1;
  const key = `${s.ref}:${n}`;
  if (!rec || rec.readPages?.includes(n) || keptReadings.has(key)) return;
  keptReadings.add(key);
  const snap = snapOf(page, s);
  if (!snap.lines.length) return;
  try {
    const got = await getScan(s.ref);
    if (!got) return;
    if (pdf?.ref === s.ref) pdf.snaps.set(n, snap);
    if (album?.ref === s.ref) album.snaps.set(n, snap);
    await putScan({ ...got.scan, size: got.scan.size + new Blob([JSON.stringify(snap)]).size }, undefined, { ...got.pages, [n]: snap });
    void refreshSavedScans();
  } catch (e) {
    keptReadings.delete(key);
    console.warn('saved scan', e);
  }
}

/** Opens a saved scan (at `pageNo` of a PDF when given), without reading it again. */
export async function openSavedScan(id: string, pageNo?: number) {
  const got = await getScan(id);
  if (!got) throw new Error('This scan is no longer saved');
  const { scan: rec, file, pages } = got;
  await putScan({ ...rec, opened: Date.now() });
  void refreshSavedScans();
  if (rec.kind === 'text') {
    const all = (rec.text ?? '').split('\f');
    if (all.length > 1) openTextDoc(rec.name, all, { ref: rec.id, page: pageNo ?? rec.page });
    else { openText(rec.text ?? '', rec.name, rec.id); autoLookup.value = false; }
    return;
  }
  if (!file) throw new Error('The saved file is missing');
  if (rec.kind === 'album') {
    const { unzipSync } = await import('fflate');
    const entries = unzipSync(new Uint8Array(await file.arrayBuffer()));
    const photos = Object.keys(entries).sort((a, b) => parseInt(a) - parseInt(b)).map((k) => new Blob([entries[k] as BlobPart], { type: 'image/jpeg' }));
    startAlbum(rec.name, { ref: rec.id, pages: photos, snaps: new Map(Object.entries(pages).map(([k, v]) => [Number(k), v])) });
    await openAlbum(pageNo ?? rec.page);
  } else if (rec.kind === 'pdf') {
    await openPdfFile(file, rec.name, { ref: rec.id, snaps: new Map(Object.entries(pages).map(([k, v]) => [Number(k), v])), page: pageNo ?? rec.page });
  } else {
    await openImage(file, rec.name, { ref: rec.id, snap: pages[1] });
  }
}

/** Saved scans as files: the photo or PDF together with everything read from it, to move to another device. */
export const SCAN_EXT = '.mmscan';
export const isScanFile = (name: string) => name.toLowerCase().endsWith(SCAN_EXT);

/** A saved scan as one file (a zip holding the record, the readings and the original). */
export async function exportSavedScan(id: string): Promise<{ blob: Blob; name: string }> {
  const got = await getScan(id);
  if (!got) throw new Error('This scan is no longer saved');
  const { zipSync, strToU8 } = await import('fflate');
  const files: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = {
    'scan.json': strToU8(JSON.stringify({ format: 1, app: 'MobileMining', scan: got.scan, pages: got.pages })),
  };
  // The photo / PDF is compressed already: stored as it is.
  if (got.file) files.original = [new Uint8Array(await got.file.arrayBuffer()), { level: 0 }];
  const blob = new Blob([zipSync(files) as BlobPart], { type: 'application/octet-stream' });
  return { blob, name: `${got.scan.name.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'scan'}${SCAN_EXT}` };
}

/** Adds a scan from an exported file to the saved scans (replacing the same scan if it is there) and returns its id. */
export async function importScanFile(file: Blob): Promise<string> {
  const { unzipSync, strFromU8 } = await import('fflate');
  let entries: Record<string, Uint8Array>;
  try { entries = unzipSync(new Uint8Array(await file.arrayBuffer())); } catch { throw new Error('Not a saved scan file'); }
  if (!entries['scan.json']) throw new Error('Not a saved scan file');
  const data = JSON.parse(strFromU8(entries['scan.json'])) as { format: number; scan: SavedScan; pages: Record<number, PageSnap> };
  if (data.format !== 1 || !data.scan?.id || !data.scan.kind) throw new Error('This scan file was made by a newer version');
  const original = entries.original ? new Blob([entries.original as BlobPart], { type: data.scan.kind === 'pdf' ? 'application/pdf' : data.scan.kind === 'album' ? 'application/zip' : 'image/jpeg' }) : undefined;
  if (data.scan.kind !== 'text' && !original) throw new Error('The scan file is incomplete');
  await putScan({ ...data.scan, opened: Date.now(), profile: settings.value.profile }, original, data.pages ?? {});
  await refreshSavedScans();
  return data.scan.id;
}

export async function removeSavedScan(id: string) {
  await deleteScan(id);
  await refreshSavedScans();
}

export async function rotateScan() {
  const s = scan.value;
  if (!s?.canvas) return;
  // Each turn that was read is kept: turning back to it doesn't read it again.
  const left = takeCurrent();
  if (left) turns.set(turn, left);
  turn = (turn + 1) % 4;
  const kept = turns.get(turn);
  if (kept) {
    turns.delete(turn);
    restore(kept);
    return;
  }
  // Not read ahead yet: say so at once (turning a big photo takes a moment), then turn and read.
  scan.value = { ...s, busy: true };
  await new Promise((r) => setTimeout(r));
  const c = rotateCanvas(s.canvas, 270); // 90° clockwise
  checkedOrientation.add(c);
  const url = await canvasUrl(c);
  if (scan.value?.ref !== s.ref) { URL.revokeObjectURL(url); return; }
  scan.value = { ...blankScan(c, url, s.source, s.ref), doc: s.doc };
  startAnalysis();
}

let turnAheadTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * Once a page has been read and nothing has happened for a few seconds, the next turn of it
 * (what ⟳ would show) is read in the background, so that pressing Turn shows it at once. Only
 * one turn ahead, and only on devices with memory to spare: each turn is a second copy of the photo.
 * It costs a whole second reading, so only in fast mode, and only for a single photo (pages of a
 * document are rarely turned).
 */
function scheduleTurnAhead() {
  if (settings.value.speed !== 'fast' || scan.value?.doc) return;
  if (turnAheadTimer || ((navigator as { deviceMemory?: number }).deviceMemory ?? 4) < 4) return;
  turnAheadTimer = setTimeout(() => { turnAheadTimer = null; void turnAhead(); }, 4000);
}
async function turnAhead() {
  const s = scan.value;
  const next = (turn + 1) % 4;
  if (!s?.canvas || s.doc || settings.value.speed !== 'fast' || settings.value.ocr.engine !== 'local' || turns.has(next) || areaJobs.size) return;
  if (!(page.session ? page.session.finished : page.phase === 'done')) return;
  const here = turn;
  const stale = () => scan.value?.canvas !== s.canvas || turn !== here || turns.has(next);
  const c = rotateCanvas(s.canvas, 270);
  checkedOrientation.add(c);
  const url = await canvasUrl(c);
  if (stale()) { URL.revokeObjectURL(url); return; }
  const pg = freshPage();
  pg.phase = 'read';
  pg.session = new OcrSession(c, { ...settings.value.ocr }, () => { if (page === pg) scheduleRebuild(); });
  turns.set(next, { page: pg, scan: { ...blankScan(c, url, s.source, s.ref), doc: s.doc } });
}

/** JPEG of the full page (downscaled) or of one recognized line, for the Anki card. */
export function cropImage(canvas: HTMLCanvasElement, line: OcrLine | null, maxSide = 1280): Promise<Blob | null> {
  let x = 0, y = 0, w = canvas.width, h = canvas.height;
  if (line) {
    const pad = Math.max(line.box.w, line.box.h) * 0.05 + Math.min(line.box.w, line.box.h) * 0.5;
    x = Math.max(0, line.box.x - pad);
    y = Math.max(0, line.box.y - pad);
    w = Math.min(canvas.width - x, line.box.w + pad * 2);
    h = Math.min(canvas.height - y, line.box.h + pad * 2);
  }
  const s = Math.min(1, maxSide / Math.max(w, h));
  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.round(w * s));
  out.height = Math.max(1, Math.round(h * s));
  const ctx = out.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, x, y, w, h, 0, 0, out.width, out.height);
  return new Promise((resolve) => out.toBlob((b) => resolve(b), 'image/jpeg', 0.85));
}
