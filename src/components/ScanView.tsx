import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { signal } from '@preact/signals';
import { scan, opening, autoLookup, lookupPanel, savedOpen, immersive, reviewFilter, unknownMarks, diag, settings, updateSettings, view, showToast, ocrState, locate, indexOf, textLang , multiScan , knownRev } from '../store';
import {
  runOcr, rotateScan, startAnalysis, focusAt, setEditedText, showPdfPage,
  mergeSections, moveSection, deleteSection, redirectSection, resetSections,
  rereadSection, createArea, updateArea, deleteArea, areaCorners, findInPdf, setPageDirection, setPageReadHook, type Area, type PdfHit,
  isOpenAlbum,
} from '../scanActions';
import type { LaidOutLine } from '../lib/ocr/layout';
import { inArea } from '../lib/areas';
import type { TermResult } from '../lib/lookup';
import { lookupAround, lookupAt as dictLookup } from '../dictionaries';
import type { Rect } from '../lib/ocr/client';
import type { Orientation, Point } from '../lib/ocr/types';
import { Popup } from './Popup';
import { AddPageIcon, CopyIcon, EyeIcon, ImageIcon, NewWordsIcon, OrderIcon, PencilIcon, RotateIcon, SavedIcon, TrashIcon, ZoomInIcon, ZoomOutIcon } from './icons';
import { addKnown, cachedKnownWords, knownWords, prepareNewWords, unknownMarksFor } from '../review';
import { SavedScans } from './SavedScans';
import { closeLookupPanel } from '../lib/native';
import { MineSheet, type MineRequest } from './MineSheet';

type Mode = 'image' | 'text';

/** Punctuation and other marks nobody looks up. */
const PUNCT = /^[\s\p{P}\p{S}]$/u;
const OPENING = /^[「『（(【［\[〈《“‘]$/u;

const PANEL_KEY = 'mobilemining.panelSize';
const loadPanelSize = () => {
  try { return Number(localStorage.getItem(PANEL_KEY)) || 0.42; } catch { return 0.42; }
};

export function ScanView() {
  const s = scan.value;
  const [mode, setMode] = useState<Mode>('image');
  // The popup is tied to a (line, character) position so it survives lines being read in the background.
  const [popup, setPopup] = useState<{ pos: { key: string; ci: number } | null; index: number; results: TermResult[]; anchor: DOMRect; tapOffset: number } | null>(null);
  const [mine, setMine] = useState<MineRequest | null>(null);
  const [panelSize, setPanelSize] = useState(loadPanelSize); // fraction of the reader's height (or width on wide screens)
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => setPopup(null), [s?.url, mode]);

  // Text that was just opened (pasted, shared): look up its first word without a tap.
  useEffect(() => {
    if (!s || !autoLookup.value) return;
    autoLookup.value = false;
    const first = s.text.findIndex((c) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(c));
    if (first < 0) return;
    const id = requestAnimationFrame(() => {
      const el = rootRef.current?.querySelector(`[data-i="${first}"]`);
      lookupAt(first, el?.getBoundingClientRect() ?? new DOMRect());
    });
    return () => cancelAnimationFrame(id);
  }, [s?.text]);

  // Checking against Anki: once the page has been read, mark the words the user doesn't have.
  const filter = reviewFilter.value;
  const settled = !!s && (!s.canvas || s.progress?.phase === 'done' || !s.progress);
  const rev = knownRev.value;
  /** The word each marked character belongs to. */
  const markWords = useRef(new Map<number, string>());
  useEffect(() => {
    if (!filter || !s || !settled) {
      unknownMarks.value = new Set();
      // Not being shown: still worked out once the page is read, for when it is asked for.
      if (s && settled) prepareNewWords(`${s.ref}|${s.doc?.page ?? 1}`, s.text);
      return;
    }
    let stale = false;
    const t0 = performance.now();
    // Marks worked out before (this page earlier, or ahead of time) are shown at once.
    const pending = setTimeout(() => { if (!stale) unknownMarks.value = null; }, 60);
    unknownMarksFor(`${s.ref}|${s.doc?.page ?? 1}`, s.text, filter, () => stale).then((res) => {
      clearTimeout(pending);
      if (stale || !res) return;
      if (!res.cached) diag.lastNewWords = { ms: Math.round(performance.now() - t0), chars: s.text.length };
      markWords.current = res.words;
      unknownMarks.value = res.marks;
    }).catch((e) => { clearTimeout(pending); if (!stale) { unknownMarks.value = new Set(); showToast(String((e as Error).message ?? e), 'error'); } });
    return () => { stale = true; clearTimeout(pending); };
  }, [filter, settled, settled ? s?.text : null, rev]);

  // Hidden: holding a marked word offers to count it as known (a word the user knows but has
  // no card for). It is remembered, and never marked again.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let timer: ReturnType<typeof setTimeout> | null = null, at = { x: 0, y: 0 }, fired = false;
    const stop = () => { if (timer) clearTimeout(timer); timer = null; };
    const down = (e: PointerEvent) => {
      stop();
      fired = false;
      const el = (e.target as Element | null)?.closest?.('.unk') as HTMLElement | SVGElement | null;
      const word = el ? markWords.current.get(Number(el.dataset.i)) : undefined;
      if (!word) return;
      at = { x: e.clientX, y: e.clientY };
      timer = setTimeout(() => {
        timer = null;
        fired = true;
        if (confirm(`Count 「${word}」 as a word you know? It won't be marked again.`)) void addKnown(word, true);
      }, 650);
    };
    const move = (e: PointerEvent) => { if (timer && Math.hypot(e.clientX - at.x, e.clientY - at.y) > 10) stop(); };
    const click = (e: Event) => { if (fired) { fired = false; e.stopPropagation(); e.preventDefault(); } };
    const menu = (e: Event) => { if ((e.target as Element | null)?.closest?.('.unk')) e.preventDefault(); };
    root.addEventListener('pointerdown', down, true);
    root.addEventListener('pointermove', move, true);
    root.addEventListener('pointerup', stop, true);
    root.addEventListener('pointercancel', stop, true);
    root.addEventListener('click', click, true);
    root.addEventListener('contextmenu', menu, true);
    return () => {
      stop();
      root.removeEventListener('pointerdown', down, true);
      root.removeEventListener('pointermove', move, true);
      root.removeEventListener('pointerup', stop, true);
      root.removeEventListener('pointercancel', stop, true);
      root.removeEventListener('click', click, true);
      root.removeEventListener('contextmenu', menu, true);
    };
  }, [!!s]);

  if (!s) {
    if (opening.value !== null) {
      return (
        <div class="page center" data-testid="opening">
          <div class="spinner" />
          <p class="muted">Opening…</p>
        </div>
      );
    }
    return (
      <div class="page">
        <p class="center"><button class="button primary" onClick={() => (view.value = 'capture')}>Capture</button></p>
        <SavedScans inline />
      </div>
    );
  }

  const effectiveMode: Mode = s.url ? mode : 'text';
  // Current index of the popup's character (lines read since may have shifted it).
  const popupIndex = popup ? (popup.pos ? indexOf(s, popup.pos) : popup.index) : -1;
  const livePopup = popup && popupIndex >= 0 && s.text[popupIndex] !== undefined ? popup : null;

  const tapSeq = useRef(0);
  const lookupAt = async (tapped: number, anchor: DOMRect) => {
    try {
      const cur = scan.value!;
      // A tap that lands on punctuation was meant for the character beside it: the one after an
      // opening bracket, otherwise the one before.
      let index = tapped;
      if (PUNCT.test(cur.text[index] ?? '')) {
        const next = OPENING.test(cur.text[index]) ? index + 1 : index - 1;
        const other = next === index + 1 ? index - 1 : index + 1;
        const word = (i: number) => i >= 0 && i < cur.text.length && !PUNCT.test(cur.text[i]) && cur.text[i] !== '\n';
        if (word(next)) index = next;
        else if (word(other)) index = other;
        else return;
      }
      // The entry for what was tapped is shown at once.
      const seq = ++tapSeq.current;
      const t0 = performance.now();
      const forward = await dictLookup(cur.text, index);
      diag.lookups = [...diag.lookups.slice(-19), Math.round(performance.now() - t0)];
      if (tapSeq.current !== seq) return;
      setPopup({ pos: locate(cur, index), index, results: forward, anchor, tapOffset: 0 });
      // When that is at most one character, the tap may have been on the later part of a word
      // (図書|館, 食べ|て): the characters before it are tried too, and the longer word takes over.
      // Done after showing the first answer, so an ordinary tap never waits for it.
      if ((forward[0]?.length ?? 0) > 1 && (forward[0].span ?? forward[0].length) === forward[0].length) return;
      const found = await lookupAround(cur.text, index, forward);
      if (tapSeq.current !== seq || found.index === index) return;
      setPopup({ pos: locate(cur, found.index), index: found.index, results: found.results, anchor, tapOffset: index - found.index });
    } catch (e) {
      showToast(String((e as Error).message ?? e), 'error');
    }
  };

  const r0 = livePopup?.results[0];
  const hl = livePopup ? { start: popupIndex, end: popupIndex + (r0 ? r0.span ?? r0.length : 1) } : null;

  // The lookup panel over another app shows only the dictionary when the selection is the word
  // itself; a longer selection keeps its text on top, to pick words from (and as the card's sentence).
  const JA = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
  const dictOnly = lookupPanel.value && !!hl && !s.text.some((c, i) => (i < hl.start || i >= hl.end) && JA.test(c));

  // With the menus hidden, a double tap on the page brings them back (and closes what the first
  // tap of the two looked up).
  // (The first tap may open the dictionary under the finger: the second then lands on the panel.
  // It still counts, and is kept from pressing whatever is there.)
  const lastTap = useRef({ t: 0, x: 0, y: 0, panel: false });
  const onRootClick = (e: MouseEvent) => {
    if (!immersive.value || (e.target as Element).closest?.('.page-edge')) return;
    const panel = !!(e.target as Element).closest?.('.dict-panel');
    const prev = lastTap.current;
    lastTap.current = { t: e.timeStamp, x: e.clientX, y: e.clientY, panel };
    if (!prev.panel && e.timeStamp - prev.t < 350 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 40) {
      lastTap.current = { t: 0, x: 0, y: 0, panel: false };
      if (panel) { e.stopPropagation(); e.preventDefault(); }
      immersive.value = false;
      setPopup(null);
    }
  };

  // Drag the panel's edge to resize it.
  const startResize = (e: PointerEvent) => {
    const root = rootRef.current;
    if (!root) return;
    e.preventDefault();
    const grip = e.currentTarget as HTMLElement;
    grip.setPointerCapture(e.pointerId);
    const wide = getComputedStyle(root).flexDirection === 'row';
    const move = (ev: PointerEvent) => {
      const r = root.getBoundingClientRect();
      const f = wide ? (r.right - ev.clientX) / r.width : (r.bottom - ev.clientY) / r.height;
      setPanelSize(Math.min(0.75, Math.max(0.2, f)));
    };
    const up = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', up);
      try { localStorage.setItem(PANEL_KEY, String(panelSizeRef.current)); } catch { /* ignore */ }
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', up);
  };
  const panelSizeRef = useRef(panelSize);
  panelSizeRef.current = panelSize;

  return (
    <div class={`scan ${livePopup ? 'has-panel' : ''} ${dictOnly ? 'dict-only' : ''}`} ref={rootRef} onClickCapture={onRootClick} style={{ '--panel-size': `${Math.round(panelSize * 100)}%` }}>
      <div class="scan-main">
        {effectiveMode === 'image' ? (
          <ImageReader highlight={hl} onTap={lookupAt} onEmptyTap={() => setPopup(null)} onShowText={() => setMode('text')} />
        ) : (
          <TextPanel highlight={hl} onTap={lookupAt} onShowImage={s.url ? () => setMode('image') : undefined} />
        )}
      </div>
      {livePopup && (
        <div class="dict-panel" data-testid="dict-panel">
          <div class="panel-grip" onPointerDown={startResize} aria-label="Resize" />
          <Popup
            docked
            key={(livePopup.pos ? livePopup.pos.key + ':' + livePopup.pos.ci : livePopup.index) + ':' + livePopup.results.length}
            index={popupIndex}
            charIndex={popupIndex + livePopup.tapOffset}
            results={livePopup.results}
            anchor={livePopup.anchor}
            onClose={() => (dictOnly ? closeLookupPanel() : setPopup(null))}
            onRelookup={() => {
              const at = popupIndex + livePopup.tapOffset;
              const el = rootRef.current?.querySelector(`[data-i="${at}"]`);
              lookupAt(at, el?.getBoundingClientRect() ?? livePopup.anchor);
            }}
            onEdit={(r) => setMine({ result: r, index: popupIndex })}
          />
        </div>
      )}
      {mine && <MineSheet req={mine} onClose={() => setMine(null)} />}
      {savedOpen.value && !lookupPanel.value && <SavedScans />}
      {filter && unknownMarks.value === null && <div class="review-busy" data-testid="review-busy">Checking…</div>}
    </div>
  );
}

/** Scrolls `container` so `el` is comfortably visible (it may have been hidden by the panel opening). */
function keepVisible(container: HTMLElement, el: Element) {
  const c = container.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  const mx = Math.min(40, c.width * 0.15), my = Math.min(60, c.height * 0.2);
  let dx = 0, dy = 0;
  if (r.top < c.top + my || r.bottom > c.bottom - my) dy = r.top + r.height / 2 - (c.top + c.height * 0.4);
  if (r.left < c.left + mx || r.right > c.right - mx) dx = r.left + r.width / 2 - (c.left + c.width / 2);
  if (dx || dy) container.scrollBy({ left: dx, top: dy, behavior: 'smooth' });
}

// ---------------------------------------------------------------------------------------------
// Photo reader: scroll / pinch-zoom the photo and tap characters directly on it. The photo is
// read in the background; tapping a part that hasn't been read yet reads it first.

const MAX_ZOOM = 8;
/** A line's quad grown by a little of its thickness on every side. */
function outset(q: Point[]): Point[] {
  const t = Math.hypot(q[3].x - q[0].x, q[3].y - q[0].y) || 1, len = Math.hypot(q[1].x - q[0].x, q[1].y - q[0].y) || 1;
  const pad = t * 0.12;
  const u = { x: ((q[1].x - q[0].x) / len) * pad, y: ((q[1].y - q[0].y) / len) * pad };
  const v = { x: ((q[3].x - q[0].x) / t) * pad, y: ((q[3].y - q[0].y) / t) * pad };
  return [
    { x: q[0].x - u.x - v.x, y: q[0].y - u.y - v.y }, { x: q[1].x + u.x - v.x, y: q[1].y + u.y - v.y },
    { x: q[2].x + u.x + v.x, y: q[2].y + u.y + v.y }, { x: q[3].x - u.x + v.x, y: q[3].y - u.y + v.y },
  ];
}

/** Letters and digits (not punctuation or symbols): only these are marked when the OCR was unsure. */
const WORD_CHAR = /[\p{L}\p{N}]/u;

const SECTION_COLORS = ['#e8590c', '#1c7ed6', '#2f9e44', '#ae3ec9', '#f08c00', '#0c8599', '#d6336c', '#5c940d'];

function ImageReader({ highlight, onTap, onEmptyTap, onShowText }: {
  highlight: { start: number; end: number } | null;
  onTap: (index: number, anchor: DOMRect) => void;
  onEmptyTap: () => void;
  onShowText: () => void;
}) {
  const s = scan.value!;
  const W = s.canvas!.width, H = s.canvas!.height;
  const scrollRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const [zoom, setZoom] = useState(1);
  const [fit, setFit] = useState(1); // zoom at which the whole page is visible
  const [draw, setDraw] = useState<'area' | null>(null);
  const [selArea, setSelArea] = useState<string | null>(null);
  const drewAt = useRef(0);
  // Interacting with anything other than the selected box (or its bar) puts the box away:
  // from then on it is a section like any other.
  useEffect(() => {
    if (!selArea) return;
    const away = (e: Event) => {
      const t = e.target as Element;
      if (Date.now() - drewAt.current < 400 || t.closest?.('[data-area], [data-testid=area-bar]')) return;
      // A tap on the photo inside the box keeps it selected.
      const area = scan.value?.areas.find((x) => x.id === selArea);
      const svg = svgRef.current, ev = e as MouseEvent;
      if (area && svg && t.closest?.('svg') === svg) {
        const r = svg.getBoundingClientRect();
        if (inArea(area, { x: ((ev.clientX - r.left) / r.width) * W, y: ((ev.clientY - r.top) / r.height) * H })) return;
      }
      setSelArea(null);
    };
    document.addEventListener('click', away, true);
    return () => document.removeEventListener('click', away, true);
  }, [selArea]);
  const [flash, setFlash] = useState<string | null>(null);
  const selecting = draw !== null;
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [focus, setFocus] = useState<Point | null>(null);
  const [sections, setSections] = useState(false);
  const pendingScroll = useRef<{ left: number; top: number } | null>(null);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const lowConf = settings.value.display.highlightLowConfidence;

  // Initial zoom: whole page on wide screens, page width on phones.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const f = Math.min(1, (el.clientHeight * W) / H / el.clientWidth);
    setFit(f);
    setZoom(el.clientWidth / el.clientHeight > W / H ? f : 1);
  }, [s.url]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && pendingScroll.current) {
      el.scrollLeft = pendingScroll.current.left;
      el.scrollTop = pendingScroll.current.top;
      pendingScroll.current = null;
    }
  }, [zoom]);

  /** Zoom keeping the content point under (clientX, clientY) fixed. */
  const zoomAt = (next: number, clientX: number, clientY: number) => {
    const el = scrollRef.current!;
    const z = Math.min(MAX_ZOOM, Math.max(Math.min(fit, 1), next));
    const cur = zoomRef.current;
    if (Math.abs(z - cur) < 1e-3) return;
    const rect = el.getBoundingClientRect();
    const px = clientX - rect.left, py = clientY - rect.top;
    const k = z / cur;
    pendingScroll.current = { left: (el.scrollLeft + px) * k - px, top: (el.scrollTop + py) * k - py };
    setZoom(z);
  };

  // A touch that starts on a section-box handle drags the handle. Browsers decide on scrolling at
  // touchstart and ignore touch-action on SVG shapes, so claim the touch here (non-passive).
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    const claim = (e: TouchEvent) => {
      if (e.touches.length === 1 && (e.target as Element).closest?.('.area-hit')) e.preventDefault();
    };
    svg.addEventListener('touchstart', claim, { passive: false });
    return () => svg.removeEventListener('touchstart', claim);
  }, [s.url]);

  // Ctrl+wheel / trackpad pinch on desktop
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      zoomAt(zoomRef.current * Math.exp(-e.deltaY * 0.01), e.clientX, e.clientY);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [fit]);

  // PDFs: scrolling on past the bottom of a page turns to the next one, past the top to the one
  // before, like one long document. (Wheel on desktop; on a touch screen, pull past the edge.)
  const [pull, setPull] = useState<{ dir: 1 | -1; ready: boolean } | null>(null);
  /** Tapping the page count opens a bar to jump to a page or find text in the PDF. */
  const [pageBar, setPageBar] = useState(false);
  const turnTo = useRef<'top' | 'bottom' | null>(null);
  const turnedAt = useRef(0);
  useEffect(() => {
    const el = scrollRef.current;
    const doc = s.doc;
    if (!el || !doc || doc.pages < 2) return;
    const atEnd = (dir: 1 | -1) => (dir > 0 ? el.scrollTop + el.clientHeight >= el.scrollHeight - 2 : el.scrollTop <= 1);
    const can = (dir: 1 | -1) => (dir > 0 ? doc.page < doc.pages : doc.page > 1);
    const turn = (dir: 1 | -1) => { turnedAt.current = performance.now(); turnTo.current = dir > 0 ? 'top' : 'bottom'; setPull(null); void showPdfPage(doc.page + dir); };
    let acc = 0, last = 0;
    const onWheel = (e: WheelEvent) => {
      // The same flick of the wheel that turned the page must not turn the next one too.
      if (e.ctrlKey || !e.deltaY || performance.now() - turnedAt.current < 900) return;
      const dir = e.deltaY > 0 ? 1 : -1;
      if (!atEnd(dir) || !can(dir)) { acc = 0; return; }
      if (e.timeStamp - last > 400 || Math.sign(acc) !== dir) acc = 0;
      last = e.timeStamp;
      acc += e.deltaY;
      if (Math.abs(acc) > 240) { acc = 0; turn(dir); }
    };
    let start: { y: number; top: boolean; bottom: boolean } | null = null;
    const pulled = (e: TouchEvent): { dir: 1 | -1; dist: number } | null => {
      if (!start || e.touches.length > 1) return null;
      const dy = start.y - (e.touches[0] ?? e.changedTouches[0]).clientY; // finger moved up: wants what is below
      const dir = dy > 0 ? 1 : -1;
      return (dir > 0 ? start.bottom : start.top) && atEnd(dir) && can(dir) ? { dir, dist: Math.abs(dy) } : null;
    };
    const onStart = (e: TouchEvent) => { start = e.touches.length === 1 ? { y: e.touches[0].clientY, top: atEnd(-1), bottom: atEnd(1) } : null; };
    const onMove = (e: TouchEvent) => {
      const p = pulled(e);
      const next = p && p.dist > 24 ? { dir: p.dir, ready: p.dist > 90 } : null;
      // (Only when it changes: every finger movement would otherwise redraw the page.)
      setPull((cur) => (cur?.dir === next?.dir && cur?.ready === next?.ready ? cur : next));
    };
    const onEnd = (e: TouchEvent) => { const p = pulled(e); start = null; if (p && p.dist > 90) turn(p.dir); else setPull(null); };
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onStart, { passive: true });
    el.addEventListener('touchmove', onMove, { passive: true });
    el.addEventListener('touchend', onEnd, { passive: true });
    el.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      el.removeEventListener('wheel', onWheel); el.removeEventListener('touchstart', onStart); el.removeEventListener('touchmove', onMove);
      el.removeEventListener('touchend', onEnd); el.removeEventListener('touchcancel', onEnd);
    };
  }, [s.doc?.page, s.doc?.pages, s.url]);
  // Arriving from the page before, start at its top; from the page after, at its bottom.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !turnTo.current) return;
    const where = turnTo.current;
    turnTo.current = null;
    requestAnimationFrame(() => { el.scrollTop = where === 'top' ? 0 : el.scrollHeight; });
  }, [s.url]);

  // Two-finger pinch on touch screens (one finger scrolls natively)
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; zoom: number } | null>(null);
  const onPointerDown = (e: PointerEvent) => {
    if (e.pointerType !== 'touch') return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { dist: Math.hypot(a.x - b.x, a.y - b.y), zoom: zoomRef.current };
    }
  };
  const onPointerMove = (e: PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch.current && pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      zoomAt(pinch.current.zoom * (d / pinch.current.dist), (a.x + b.x) / 2, (a.y + b.y) / 2);
    }
  };
  const onPointerEnd = (e: PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
  };

  const toImage = (e: { clientX: number; clientY: number }): Point => {
    const r = svgRef.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H };
  };

  // Area selection (re-read part of the photo)
  const selDown = (e: PointerEvent) => {
    if (!selecting) return;
    e.preventDefault();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    const p = toImage(e);
    setDrag({ x0: p.x, y0: p.y, x1: p.x, y1: p.y });
  };
  const selMove = (e: PointerEvent) => {
    if (!drag) return;
    const p = toImage(e);
    setDrag({ ...drag, x1: p.x, y1: p.y });
  };
  const selUp = () => {
    if (!drag) return;
    const rect: Rect = { x: Math.max(0, Math.min(drag.x0, drag.x1)), y: Math.max(0, Math.min(drag.y0, drag.y1)), w: Math.abs(drag.x1 - drag.x0), h: Math.abs(drag.y1 - drag.y0) };
    rect.w = Math.min(rect.w, W - rect.x);
    rect.h = Math.min(rect.h, H - rect.y);
    setDrag(null);
    if (rect.w > 12 && rect.h > 12) {
      setDraw(null);
      // The box becomes its own section (reading the area first if no text was found in it).
      const { area: a } = createArea(rect);
      drewAt.current = Date.now();
      setSelArea(a.id);
      setFlash(a.id);
      setTimeout(() => setFlash((f) => (f === a.id ? null : f)), 1400);
    }
  };

  const tapAt = async (index: number) => {
    // Wait for the re-render that creates the character's tap target, then anchor the popup on it.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const el = svgRef.current?.querySelector(`[data-i="${index}"]`);
    if (el) onTap(index, el.getBoundingClientRect());
  };

  const onClick = async (e: MouseEvent) => {
    if (selecting || sections) return;
    const el = (e.target as Element).closest('[data-i]');
    if (el) { onTap(Number((el as SVGElement).dataset.i), el.getBoundingClientRect()); return; }
    onEmptyTap();
    // A line that hasn't been read yet: read it (and its neighbours) first.
    const p = toImage(e);
    if (!(e.target as Element).closest('.pending') && !s.pending.length) return;
    setFocus(p);
    try {
      const i = await focusAt(p);
      if (i >= 0) await tapAt(i);
    } finally {
      setFocus(null);
    }
  };

  // Keep the looked-up word visible above (or beside) the dictionary panel.
  useLayoutEffect(() => {
    if (!highlight) return;
    const id = requestAnimationFrame(() => {
      const el = svgRef.current?.querySelector(`[data-i="${highlight.start}"]`);
      if (el && scrollRef.current) keepVisible(scrollRef.current, el);
    });
    return () => cancelAnimationFrame(id);
  }, [highlight?.start]);

  // The outlines and the characters' tap targets (a thousand elements on a full page) are built
  // only when the page, the marks or the looked-up word change: not on every frame of a zoom,
  // a drag or a pull, which hand back the same elements untouched.
  const lineBoxes = useMemo(() => s.lines.map((l, i) => {
    const pts = outset(l.quad).map((p) => `${p.x},${p.y}`).join(' ');
    return (
      <g key={`l${l.key ?? i}`}>
        <polygon class="line-halo" points={pts} />
        <polygon class="line-box" points={pts} />
      </g>
    );
  }), [s.lines]);

  // How the page is being read: the direction most of its lines have.
  const vertical = s.lines.length ? s.lines.filter((l) => l.vertical).length * 2 > s.lines.length : settings.value.ocr.orientation === 'vertical';

  const cells = useMemo(
    () => s.geom.map((g, i) => (g ? { i, points: `${g[0]},${g[1]} ${g[2]},${g[3]} ${g[4]},${g[5]} ${g[6]},${g[7]}`, low: lowConf && (s.meta[i]?.p ?? 1) < 0.7 && WORD_CHAR.test(s.text[i] ?? '') } : null)).filter(Boolean) as { i: number; points: string; low: boolean }[],
    [s.geom, s.meta, lowConf],
  );
  const marks = unknownMarks.value;
  const charCells = useMemo(() => cells.map((c) => (
    <polygon
      key={c.i}
      data-i={c.i}
      class={`ch${c.low ? ' low' : ''}${marks?.has(c.i) ? ' unk' : ''}${highlight && c.i >= highlight.start && c.i < highlight.end ? ' hl' : ''}`}
      points={c.points}
    />
  )), [cells, marks, highlight?.start, highlight?.end]);
  const edited = !!s.lines.length && !cells.length;
  const centre = () => { const r = scrollRef.current!.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2] as const; };
  const pg = s.progress;
  const unit = Math.max(W, H) / 100;

  return (
    <section class="image-reader">
      <div class="toolbar tools">
        <Tool icon={<span class="boxed" lang={textLang()}>定</span>} label={draw === 'area' ? 'Drag…' : 'Area'} active={draw === 'area'} onClick={() => { setSections(false); setSelArea(null); setDraw(draw === 'area' ? null : 'area'); }} title="Draw a box around text to read it as one section" testid="select-area" />
        <Tool icon={<OrderIcon />} label="Order" active={sections} onClick={() => { setDraw(null); setSections(!sections); }} title="Reading order of the sections" testid="sections" />
        <Tool icon={<RotateIcon />} label="Turn" onClick={() => rotateScan()} title="Rotate 90°" testid="rotate" />
        {/* The direction the page isn't read in: tapping reads it that way */}
        <Tool icon={<span lang={textLang()}>{vertical ? '横' : '縦'}</span>} label={vertical ? 'Horizontal' : 'Vertical'} onClick={() => setPageDirection(vertical ? 'horizontal' : 'vertical')} title="Read the text in the other direction" testid="direction" />
        <Tool icon={<SavedIcon />} label="Saved" onClick={() => (savedOpen.value = true)} title="Saved scans" testid="saved-button" />
        {isOpenAlbum(s.ref) && <Tool icon={<AddPageIcon />} label="Add pages" onClick={() => (multiScan.value = 'add')} title="Take more photos for this scan" testid="add-pages" />}
        {s.doc && s.doc.pages > 1 && (
          <span data-testid="pager"><Tool icon={<span class="page-no">{s.doc.page}/{s.doc.pages}</span>} label="Page" active={pageBar} onClick={() => setPageBar(!pageBar)} title="Go to a page / find text" testid="goto-page" /></span>
        )}
        <Tool icon={<ZoomOutIcon />} label="Smaller" cls="zoom-btn" onClick={() => zoomAt(zoom / 1.4, ...centre())} title="Zoom out" />
        <Tool icon={<ZoomInIcon />} label="Larger" cls="zoom-btn" onClick={() => zoomAt(zoom * 1.4, ...centre())} title="Zoom in" />
        <Tool icon={<span>Aa</span>} label="Text" onClick={onShowText} title="Show the text" testid="show-text" />
        <Tool icon={<NewWordsIcon />} label="New words" active={!!reviewFilter.value} onClick={() => void toggleNewWords()} onHold={() => void toggleNewWords(true)} title="Mark the words that aren't in Anki (range in Settings). Hold to read Anki again." testid="anki-check" />
      </div>
      {pageBar && s.doc && <PageBar doc={s.doc} onClose={() => setPageBar(false)} />}
      <ProgressBar />
      {edited && <button class="banner small" onClick={() => startAnalysis()} data-testid="reread">Edited text · tap to read the photo again</button>}
      <EyeToggle />
      <div
        class={`image-scroll ${selecting ? 'selecting' : ''}`}
        ref={scrollRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        data-testid="image-reader"
      >
        <div class="image-wrap" style={{ width: `${zoom * 100}%` }}>
          <img src={s.url!} alt="Captured page" draggable={false} />
          <svg
            ref={svgRef}
            class={`overlay ${selecting ? 'selecting' : ''}`}
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            onClick={onClick}
            onPointerDown={selDown}
            onPointerMove={selMove}
            onPointerUp={selUp}
            onPointerCancel={() => setDrag(null)}
            data-areas={s.areas.length}
          >
            {s.pending.map((p) => (
              <polygon key={p.key} class={`pending${p.busy ? ' busy' : ''}`} points={p.quad.map((q) => `${q.x},${q.y}`).join(' ')} />
            ))}
            {/* Line outlines, drawn just outside the text so they don't cover it, on a faint halo so they show on any background. */}
            {/* Hidden, not taken out, while sections are edited: the same elements stay in place. */}
            <g style={sections ? 'display:none' : undefined}>{lineBoxes}</g>
            <g style={sections ? 'display:none' : undefined}>{charCells}</g>
            {focus && <circle class="focus-dot" cx={focus.x} cy={focus.y} r={unit * 1.6} />}
            {drag && (
              <rect class="sel-rect" x={Math.min(drag.x0, drag.x1)} y={Math.min(drag.y0, drag.y1)} width={Math.abs(drag.x1 - drag.x0)} height={Math.abs(drag.y1 - drag.y0)} />
            )}
            {sections && <SectionOverlay unit={unit} />}
            {!sections && (
              <AreaLayer
                svgRef={svgRef}
                W={W}
                selected={selArea}
                drawing={selecting}
                flash={flash}
                onSelect={setSelArea}
              />
            )}
          </svg>
        </div>
      </div>
      {pull && s.doc && <div class={`page-pull ${pull.dir > 0 ? 'next' : 'prev'}${pull.ready ? ' ready' : ''}`}>{pull.dir > 0 ? `↓ ${s.doc.page + 1}/${s.doc.pages}` : `↑ ${s.doc.page - 1}/${s.doc.pages}`}</div>}
      {sections && <SectionBar onDone={() => { setDraw(null); setSections(false); }} />}
      {!sections && selArea && <AreaBar id={selArea} onDone={() => setSelArea(null)} />}
      {!pg || pg.phase !== 'done' || s.lines.length || s.busy ? null : <div class="banner small">{s.error ?? 'No text found'}</div>}
    </section>
  );
}

/**
 * "New words": marks the words on the page that aren't in the user's Anki cards (within the
 * frequency range chosen in Settings). Pressing it again takes the marks away.
 */
// Fast mode: pages read ahead of the one on screen get their new words worked out ahead too.
setPageReadHook((ref, pageNo, text) => { if (settings.value.speed === 'fast') prepareNewWords(`${ref}|${pageNo}`, text); });

/** The known-words list in use this session (read from Anki once; a hold on the button reads it again). */
let sessionKnown: Set<string> | null = null;
/** The profile `sessionKnown` and `lastFilter` belong to: another profile has its own words. */
let knownProfile = '';
async function toggleNewWords(resync = false) {
  if (reviewFilter.value && !resync) { reviewFilter.value = null; return; }
  if (knownProfile !== settings.value.profile) { knownProfile = settings.value.profile; sessionKnown = null; lastFilter = null; }
  const { min, max } = settings.value.review;
  const bounds = { min: min > 0 ? min : undefined, max: max > 0 ? max : undefined };
  const same = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((w) => b.has(w));
  const show = (known: Set<string>) => {
    const cur = reviewFilter.value;
    // The same list and range as before keeps the same filter, and so the marks already worked out.
    if (cur && cur.min === bounds.min && cur.max === bounds.max && same(cur.known, known)) return;
    reviewFilter.value = lastFilter && lastFilter.min === bounds.min && lastFilter.max === bounds.max && same(lastFilter.known, known) ? lastFilter : (lastFilter = { known, ...bounds });
  };
  try {
    // Already read from Anki this session: nothing to check again.
    if (sessionKnown && !resync) { show(sessionKnown); return; }
    // Otherwise the list kept from last time marks the page at once, and Anki is read meanwhile.
    const kept = resync ? null : await cachedKnownWords();
    if (kept) show(kept.known);
    else showToast('Reading your cards…', 'info');
    const fresh = await knownWords();
    sessionKnown = fresh.known;
    if (!kept) showToast(`${fresh.known.size.toLocaleString()} known words (${fresh.fromAnki.toLocaleString()} from Anki)`, 'info');
    if (reviewFilter.value || !kept) show(fresh.known);
  } catch (e) {
    // With a list from before, the marks stay; Anki just couldn't be reached to refresh it.
    if (!reviewFilter.value) showToast(String((e as Error).message ?? e), 'error');
  }
}
let lastFilter: { known: Set<string>; min?: number; max?: number } | null = null;

/** PDF: jump to a page by number, or find text and jump to the page it is on. */
function PageBar({ doc, onClose }: { doc: { page: number; pages: number }; onClose: () => void }) {
  const [num, setNum] = useState(String(doc.page));
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<PdfHit[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const go = (n: number) => { if (Number.isFinite(n) && n >= 1) { void showPdfPage(Math.round(n)); onClose(); } };
  const find = async () => {
    if (!query.trim()) return;
    setBusy('…');
    try {
      setHits(await findInPdf(query, (p, total) => setBusy(`${p}/${total}`)));
    } catch (e) {
      showToast(String((e as Error).message ?? e), 'error');
    } finally {
      setBusy(null);
    }
  };
  return (
    <div class="page-bar" data-testid="page-bar">
      <form class="row" onSubmit={(e) => { e.preventDefault(); go(Number(num)); }}>
        <input type="number" inputMode="numeric" min={1} max={doc.pages} value={num} autoFocus aria-label="Page" onFocus={(e) => (e.target as HTMLInputElement).select()} onInput={(e) => setNum((e.target as HTMLInputElement).value)} data-testid="goto-input" />
        <span class="small muted">/ {doc.pages}</span>
        <button class="button small" type="submit">Go</button>
        <span class="spacer" />
        <button class="icon-button small" type="button" onClick={onClose} aria-label="Close">✕</button>
      </form>
      <form class="row" onSubmit={(e) => { e.preventDefault(); void find(); }}>
        <input class="grow" type="search" lang={textLang()} placeholder="Find in this PDF" value={query} onInput={(e) => setQuery((e.target as HTMLInputElement).value)} data-testid="pdf-find" />
        <button class="button small" type="submit" disabled={busy !== null || !query.trim()}>{busy ?? 'Find'}</button>
      </form>
      {hits && (
        <ul class="pdf-hits" data-testid="pdf-hits">
          {!hits.length && <li class="muted small">Not found (scanned pages are searched once they have been read)</li>}
          {hits.map((h) => (
            <li key={h.page}>
              <button onClick={() => go(h.page)}><b>p.{h.page}</b> <span lang={textLang()}>{h.before}<mark>{h.match}</mark>{h.after}</span></button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A thin bar at the start or end of a page of text, with a triangle: the page before, or the next. */
function PageEdge({ dir, vertical }: { dir: 1 | -1; vertical: boolean }) {
  const doc = scan.value!.doc!;
  // The triangle points away from the text: up/down for horizontal lines, right/left for columns.
  const turn = vertical ? (dir > 0 ? 270 : 90) : dir > 0 ? 180 : 0;
  return (
    <button class="page-edge" onClick={(e) => { e.stopPropagation(); void showPdfPage(doc.page + dir); }} aria-label={dir > 0 ? `Next page (${doc.page + 1} of ${doc.pages})` : `Previous page (${doc.page - 1} of ${doc.pages})`} data-testid={dir > 0 ? 'text-next' : 'text-prev'}>
      <svg viewBox="0 0 24 24" width="16" height="16" style={{ transform: `rotate(${turn}deg)` }} aria-hidden="true"><path d="M12 6l8 12H4z" fill="currentColor" /></svg>
    </button>
  );
}

/** The eye in the top corner of the page (below whatever bars are showing): puts the menus away. */
function EyeToggle() {
  if (lookupPanel.value || immersive.value) return null;
  return (
    <div class="eye-anchor">
      <button
        class="eye-toggle"
        onClick={() => { immersive.value = true; showToast('Double-tap the page to bring the menus back', 'info'); }}
        title="Hide everything but the page" aria-label="Hide everything but the page" data-testid="eye-toggle"
      >
        <EyeIcon slash />
      </button>
    </div>
  );
}

/** A toolbar button: an icon over one or two words saying what it does. */
function Tool({ icon, label, onClick, onHold, title, active, disabled, testid, cls }: { icon: preact.ComponentChildren; label: string; onClick: () => void; onHold?: () => void; title: string; active?: boolean; disabled?: boolean; testid?: string; cls?: string }) {
  const hold = useRef<{ timer: ReturnType<typeof setTimeout> | null; fired: boolean }>({ timer: null, fired: false });
  const end = () => { if (hold.current.timer) clearTimeout(hold.current.timer); hold.current.timer = null; };
  const holding = onHold ? {
    onPointerDown: () => { hold.current.fired = false; hold.current.timer = setTimeout(() => { hold.current.fired = true; onHold(); }, 600); },
    onPointerUp: end, onPointerLeave: end, onPointerCancel: end,
    onContextMenu: (e: Event) => { e.preventDefault(); end(); hold.current.fired = true; onHold(); },
  } : {};
  return (
    <button class={`tool${active ? ' active' : ''}${cls ? ' ' + cls : ''}`} {...holding} onClick={() => { if (hold.current.fired) { hold.current.fired = false; return; } onClick(); }} title={title} aria-label={title} disabled={disabled} data-testid={testid}>
      <span class="tool-icon">{icon}</span>
      <span class="tool-label">{label}</span>
    </button>
  );
}

function ProgressBar() {
  const s = scan.value!;
  const pg = s.progress;
  const ocr = ocrState.value;
  let label = '';
  let frac: number | undefined;
  if (s.busy) label = 'Reading…';
  else if (pg?.phase === 'models') {
    label = ocr.total ? `OCR ${((ocr.loaded ?? 0) / 1e6).toFixed(0)}/${(ocr.total / 1e6).toFixed(0)} MB` : 'OCR…';
    frac = ocr.total ? (ocr.loaded ?? 0) / ocr.total : undefined;
  } else if (pg?.phase === 'detect') label = 'Finding text…';
  else if (pg?.phase === 'read' && pg.total) { label = `Reading ${pg.done}/${pg.total}`; frac = pg.done / pg.total; }
  else if (pg?.phase === 'error') label = s.error ?? 'OCR failed';
  if (!label) return null;
  return (
    <div class={`progress-strip ${pg?.phase === 'error' ? 'error' : ''}`} data-testid="ocr-progress">
      <span>{label}</span>
      <div class="bar"><div style={{ width: frac === undefined ? '30%' : `${Math.round(frac * 100)}%` }} class={frac === undefined ? 'indeterminate' : ''} /></div>
    </div>
  );
}

// --- Section editing ------------------------------------------------------------------------

const selection = signal<{ block: number; key: string; merging: boolean }>({ block: -1, key: '', merging: false });

function sectionShapes(lines: LaidOutLine[]) {
  const by = new Map<number, LaidOutLine[]>();
  for (const l of lines) by.set(l.block, [...(by.get(l.block) ?? []), l]);
  return [...by.entries()].sort((a, b) => a[0] - b[0]).map(([block, ls]) => {
    const xs = ls.flatMap((l) => l.quad.map((p) => p.x)), ys = ls.flatMap((l) => l.quad.map((p) => p.y));
    const vertical = ls.filter((l) => l.vertical).length * 2 >= ls.length;
    return { block, lines: ls, x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys), vertical };
  });
}

// --- User-drawn section boxes ------------------------------------------------------------------

type AreaGeom = Omit<Area, 'id'>;
type AreaDrag = { kind: 'corner' | 'edge' | 'rotate' | 'move'; sx: number; sy: number; start: AreaGeom; p0: Point };

const rotate = (x: number, y: number, a: number) => ({ x: x * Math.cos(a) - y * Math.sin(a), y: x * Math.sin(a) + y * Math.cos(a) });

/** New geometry for a box while one of its handles is dragged to image point p. */
function dragArea(d: AreaDrag, p: Point): AreaGeom {
  const g = d.start;
  if (d.kind === 'move') return { ...g, cx: g.cx + p.x - d.p0.x, cy: g.cy + p.y - d.p0.y };
  if (d.kind === 'rotate') return { ...g, angle: Math.atan2(p.y - g.cy, p.x - g.cx) + Math.PI / 2 };
  // Stretch in the box's own (rotated) frame, keeping the opposite side fixed.
  const lp = rotate(p.x - g.cx, p.y - g.cy, -g.angle);
  let { w, h } = g;
  let ox = 0, oy = 0; // centre offset in the box frame
  const MIN = 12;
  if (d.sx) { const opp = -d.sx * g.w / 2; w = Math.max(MIN, Math.abs(lp.x - opp)); ox = opp + (d.sx * w) / 2; }
  if (d.sy) { const opp = -d.sy * g.h / 2; h = Math.max(MIN, Math.abs(lp.y - opp)); oy = opp + (d.sy * h) / 2; }
  const c = rotate(ox, oy, g.angle);
  return { ...g, w, h, cx: g.cx + c.x, cy: g.cy + c.y };
}

function AreaLayer({ svgRef, W, selected, drawing, flash, onSelect }: {
  svgRef: { current: SVGSVGElement | null };
  W: number;
  selected: string | null;
  /** A new box is being drawn: existing boxes must not catch the drag. */
  drawing: boolean;
  flash: string | null;
  onSelect: (id: string | null) => void;
}) {
  const s = scan.value!;
  const [live, setLive] = useState<{ id: string; geom: AreaGeom } | null>(null);
  const drag = useRef<AreaDrag | null>(null);
  // Handles are sized in screen pixels so they stay grabbable at any zoom.
  const scale = (svgRef.current?.getBoundingClientRect().width ?? W) / W;
  const px = (n: number) => n / Math.max(scale, 1e-3);
  const toImage = (e: PointerEvent): Point => {
    const r = svgRef.current!.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * (r.height / r.width) * W };
  };
  const start = (a: AreaGeom & { id: string }, kind: AreaDrag['kind'], sx = 0, sy = 0) => (e: PointerEvent) => {
    e.stopPropagation();
    e.preventDefault();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    drag.current = { kind, sx, sy, start: { cx: a.cx, cy: a.cy, w: a.w, h: a.h, angle: a.angle }, p0: toImage(e) };
    setLive({ id: a.id, geom: drag.current.start });
  };
  const move = (e: PointerEvent) => {
    if (!drag.current || !live) return;
    setLive({ id: live.id, geom: dragArea(drag.current, toImage(e)) });
  };
  const end = () => {
    if (drag.current && live) updateArea(live.id, live.geom);
    drag.current = null;
    setLive(null);
  };
  const handlers = { onPointerMove: move, onPointerUp: end, onPointerCancel: () => { drag.current = null; setLive(null); } };
  return (
    <g class={`areas${drawing ? ' drawing' : ''}`}>
      {/* The selected box is drawn last, so nothing else can sit on top of its handles. */}
      {/* Only the selected box is drawn; once put away it shows like any other section. */}
      {s.areas.filter((x) => x.id === selected).map((info) => {
        const a = live?.id === info.id ? { ...info, ...live.geom } : info;
        const pts = areaCorners({ ...a, id: a.id });
        const color = 'var(--box)';
        const sel = selected === info.id;
        const top = { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
        const up = rotate(0, -px(34), a.angle);
        const knob = { x: top.x + up.x, y: top.y + up.y };
        const hs = px(sel ? 11 : 0);
        const handles: [AreaDrag['kind'], number, number, Point][] = [
          ['corner', -1, -1, pts[0]], ['corner', 1, -1, pts[1]], ['corner', 1, 1, pts[2]], ['corner', -1, 1, pts[3]],
          ['edge', 0, -1, top], ['edge', 1, 0, { x: (pts[1].x + pts[2].x) / 2, y: (pts[1].y + pts[2].y) / 2 }],
          ['edge', 0, 1, { x: (pts[2].x + pts[3].x) / 2, y: (pts[2].y + pts[3].y) / 2 }], ['edge', -1, 0, { x: (pts[3].x + pts[0].x) / 2, y: (pts[3].y + pts[0].y) / 2 }],
        ];
        return (
          <g key={info.id} data-area={info.id}>
            <polygon class={`box-halo${sel ? ' selected' : ''}`} points={pts.map((p) => `${p.x},${p.y}`).join(' ')} />
            <polygon class={`area-box${sel ? ' selected' : ''}${flash === info.id ? ' flash' : ''}${info.count ? '' : ' empty'}`} points={pts.map((p) => `${p.x},${p.y}`).join(' ')} style={{ stroke: color, fill: color }} />
            <g class="area-badge" onClick={(e) => { e.stopPropagation(); onSelect(sel ? null : info.id); }} data-testid="area-badge">
              <circle cx={pts[0].x} cy={pts[0].y} r={px(13)} style={{ fill: color }} />
              <text x={pts[0].x} y={pts[0].y} font-size={px(14)} text-anchor="middle" dominant-baseline="central">{info.section >= 0 ? info.section + 1 : '·'}</text>
            </g>
            {sel && (
              <>
                <line class="area-knob-line" x1={top.x} y1={top.y} x2={knob.x} y2={knob.y} style={{ stroke: color }} />
                <circle class="area-handle rotate" cx={knob.x} cy={knob.y} r={px(12)} style={{ stroke: color }} />
                <circle class="area-handle move" cx={a.cx} cy={a.cy} r={px(14)} style={{ stroke: color }} />
                <text class="area-glyph" x={knob.x} y={knob.y} font-size={px(15)} text-anchor="middle" dominant-baseline="central">⟲</text>
                <text class="area-glyph" x={a.cx} y={a.cy} font-size={px(16)} text-anchor="middle" dominant-baseline="central">✥</text>
                {handles.map(([kind, sx, sy, p]) => (
                  <rect key={`${kind}${sx}${sy}`} class="area-handle" x={p.x - hs} y={p.y - hs} width={hs * 2} height={hs * 2} rx={px(3)} style={{ stroke: color }} />
                ))}
                {/* Larger invisible touch targets on top of the visible handles */}
                <circle class="area-hit" cx={knob.x} cy={knob.y} r={px(24)} onPointerDown={start(a, 'rotate')} {...handlers} data-handle="rotate" />
                <circle class="area-hit" cx={a.cx} cy={a.cy} r={px(24)} onPointerDown={start(a, 'move')} {...handlers} data-handle="move" />
                {handles.map(([kind, sx, sy, p]) => (
                  <circle key={`hit${kind}${sx}${sy}`} class="area-hit" cx={p.x} cy={p.y} r={px(22)} onPointerDown={start(a, kind, sx, sy)} {...handlers} data-handle={`${kind}${sx}${sy}`} />
                ))}
              </>
            )}
          </g>
        );
      })}
    </g>
  );
}

/** Text of one section (its lines joined), as read so far. */
function sectionText(s: NonNullable<typeof scan.value>, section: number): string {
  if (section < 0) return '';
  const parts: string[] = [];
  let prev = -1;
  s.text.forEach((c, i) => {
    const li = s.lineOf[i];
    if (li < 0 || (s.lines[li] as LaidOutLine).block !== section) return;
    if (prev >= 0 && li !== prev) parts.push(' ');
    parts.push(c);
    prev = li;
  });
  return parts.join('');
}

function AreaBar({ id, onDone }: { id: string; onDone: () => void }) {
  const s = scan.value!;
  const info = s.areas.find((a) => a.id === id);
  if (!info) return null;
  const text = sectionText(s, info.section);
  return (
    <div class="section-bar" data-testid="area-bar">
      <span class="small area-summary">
        {info.section >= 0 && <b>§{info.section + 1}</b>}
        <span class={`area-text${info.reading ? ' reading' : ''}`} lang={textLang()} data-testid="area-text" data-reading={info.reading ? '' : undefined}>
          {text || (info.reading ? '…' : '∅')}
        </span>
      </span>
      <div class="row">
        <button class="button small danger" onClick={() => { deleteArea(id); onDone(); }} title="Remove" aria-label="Remove" data-testid="area-delete"><TrashIcon size={18} /></button>
        <button class="button small primary" onClick={onDone}>Done</button>
      </div>
    </div>
  );
}

function SectionOverlay({ unit }: { unit: number }) {
  const s = scan.value!;
  const sel = selection.value;
  const shapes = sectionShapes(s.lines as LaidOutLine[]);
  const pick = (block: number, key: string) => {
    if (sel.merging && sel.block >= 0 && block !== sel.block) {
      mergeSections(sel.block, block);
      selection.value = { block: Math.min(sel.block, block), key: '', merging: false };
    } else selection.value = { block, key, merging: false };
  };
  const pad = unit * 0.6;
  return (
    <g class="sections">
      {shapes.map((sh) => {
        const color = SECTION_COLORS[sh.block % SECTION_COLORS.length];
        const selected = sh.block === sel.block;
        const bx = sh.vertical ? sh.x1 + pad : sh.x0 - pad, by = sh.y0 - pad;
        return (
          <g key={sh.block} data-section={sh.block}>
            <rect x={sh.x0 - pad} y={sh.y0 - pad} width={sh.x1 - sh.x0 + 2 * pad} height={sh.y1 - sh.y0 + 2 * pad} rx={unit * 0.6}
              class={`box-halo${selected ? ' selected' : ''}`} />
            <rect x={sh.x0 - pad} y={sh.y0 - pad} width={sh.x1 - sh.x0 + 2 * pad} height={sh.y1 - sh.y0 + 2 * pad} rx={unit * 0.6}
              class={`section-box${selected ? ' selected' : ''}`} style={{ stroke: color, fill: color }} />
            {sh.lines.map((l) => (
              <polygon key={l.key} class="section-line" points={l.quad.map((p) => `${p.x},${p.y}`).join(' ')}
                data-section-line={l.key} onClick={(e) => { e.stopPropagation(); pick(sh.block, l.key!); }} />
            ))}
            <circle cx={bx} cy={by} r={unit * 1.7} style={{ fill: color }} class="section-badge" />
            <text x={bx} y={by} font-size={unit * 1.9} class="section-num" text-anchor="middle" dominant-baseline="central">{sh.block + 1}</text>
          </g>
        );
      })}
    </g>
  );
}

function SectionBar({ onDone }: { onDone: () => void }) {
  const s = scan.value!;
  const sel = selection.value;
  const count = new Set((s.lines as LaidOutLine[]).map((l) => l.block)).size;
  const valid = sel.block >= 0 && sel.block < count;
  const set = (v: Partial<typeof sel>) => (selection.value = { ...sel, ...v });
  return (
    <div class="section-bar" data-testid="section-bar">
      {!valid ? (
        <span class="small muted">Tap a section</span>
      ) : sel.merging ? (
        <span class="small">Merge §{sel.block + 1} with… <button class="button small" onClick={() => set({ merging: false })}>Cancel</button></span>
      ) : (
        <div class="row wrap">
          <b class="small">§{sel.block + 1}</b>
          <button class="button small" disabled={sel.block === 0} onClick={() => { moveSection(sel.block, -1); set({ block: sel.block - 1 }); }} title="Read earlier" data-testid="sec-earlier">◀</button>
          <button class="button small" disabled={sel.block >= count - 1} onClick={() => { moveSection(sel.block, 1); set({ block: sel.block + 1 }); }} title="Read later" data-testid="sec-later">▶</button>
          <button class="button small" onClick={() => set({ merging: true })} title="Merge" data-testid="sec-merge">⊕</button>
          <button class="button small" onClick={() => rereadSection(sel.block)} title="Re-read" data-testid="sec-reread">↻</button>
          <button class="button small" onClick={() => redirectSection(sel.block, 'vertical')} title="Vertical" data-testid="sec-vertical">縦</button>
          <button class="button small" onClick={() => redirectSection(sel.block, 'horizontal')} title="Horizontal" data-testid="sec-horizontal">横</button>
          <button class="button small danger" onClick={() => { deleteSection(sel.block); set({ block: -1, key: '' }); }} title="Remove" aria-label="Remove" data-testid="sec-delete"><TrashIcon size={18} /></button>
        </div>
      )}
      <div class="row">
        {s.sectionsEdited && <button class="button small" onClick={() => { resetSections(); set({ block: -1, key: '' }); }} data-testid="sec-reset">Reset</button>}
        <button class="button small primary" onClick={() => { set({ block: -1, key: '', merging: false }); onDone(); }}>Done</button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Text view: the recognized text, for copying, editing and reading without the photo.

function TextPanel({ highlight, onTap, onShowImage }: {
  highlight: { start: number; end: number } | null;
  onTap: (index: number, anchor: DOMRect) => void;
  onShowImage?: () => void;
}) {
  const [pageBar, setPageBar] = useState(false);
  const s = scan.value!;
  const d = settings.value.display;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  const lines = useMemo(() => {
    // Group code points into rendered lines; a blank line separates blocks.
    const out: { start: number; chars: string[] }[] = [];
    let cur: { start: number; chars: string[] } = { start: 0, chars: [] };
    s.text.forEach((c, i) => {
      if (c === '\n') {
        out.push(cur);
        cur = { start: i + 1, chars: [] };
      } else cur.chars.push(c);
    });
    out.push(cur);
    return out;
  }, [s.text]);
  const rubyAt = useMemo(() => new Map(s.ruby.map((r) => [r.start, r])), [s.ruby]);

  const onClick = (e: MouseEvent) => {
    const el = (e.target as HTMLElement).closest('[data-i]') as HTMLElement | null;
    if (!el) return;
    onTap(Number(el.dataset.i), el.getBoundingClientRect());
  };
  const readerRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!highlight) return;
    const id = requestAnimationFrame(() => {
      const el = readerRef.current?.querySelector(`[data-i="${highlight.start}"]`);
      if (el && readerRef.current) keepVisible(readerRef.current, el);
    });
    return () => cancelAnimationFrame(id);
  }, [highlight?.start]);

  // A new page of a text document starts at its top.
  useLayoutEffect(() => { if (readerRef.current) { readerRef.current.scrollTop = 0; readerRef.current.scrollLeft = 0; } }, [s.doc?.page, s.ref]);

  const saveEdit = () => {
    setEditedText(draft);
    setEditing(false);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(s.text.join(''));
      showToast('Copied', 'ok');
    } catch {
      showToast('Clipboard unavailable', 'error');
    }
  };

  const empty = !s.text.length;
  const flip = d.vertical && !lookupPanel.value;
  // A text document in pages: a bar before the text goes back a page, one after it goes on, and
  // so does a swipe (across the lines, or further in the reading direction when already at the end).
  const paged = !!s.doc && s.doc.pages > 1 && !s.canvas;
  const swipe = useRef<{ x: number; y: number; atStart: boolean; atEnd: boolean } | null>(null);
  const swipeStart = (e: TouchEvent) => {
    const el = readerRef.current;
    if (e.touches.length !== 1 || !el || lookupPanel.value) { swipe.current = null; return; }
    const pos = flip ? -el.scrollLeft : el.scrollTop, max = flip ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight;
    swipe.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, atStart: pos <= 1, atEnd: pos >= max - 1 };
  };
  const swipeEnd = (e: TouchEvent) => {
    const st = swipe.current, t = e.changedTouches[0];
    swipe.current = null;
    if (!st || !t || e.touches.length || !s.doc || !window.getSelection()?.isCollapsed) return;
    const dx = t.clientX - st.x, dy = t.clientY - st.y;
    // `on`: how far the finger went the way that brings the following text; `across`: across the lines.
    const [on, across] = flip ? [dx, -dy] : [-dy, -dx];
    let dir = 0;
    if (Math.abs(across) > 70 && Math.abs(across) > 2 * Math.abs(on)) dir = across > 0 ? 1 : -1;
    else if (Math.abs(on) > 90 && Math.abs(on) > 2 * Math.abs(across)) dir = on > 0 && st.atEnd ? 1 : on < 0 && st.atStart ? -1 : 0;
    const page = s.doc.page + dir;
    if (dir && page >= 1 && page <= s.doc.pages) void showPdfPage(page);
  };
  return (
    <section class="text-panel">
      <div class="toolbar tools">
        {onShowImage && <Tool icon={<ImageIcon />} label="Photo" onClick={onShowImage} title="Back to the photo" testid="show-image" />}
        <Tool icon={<span lang={textLang()}>{d.vertical ? '横' : '縦'}</span>} label={d.vertical ? 'Horizontal' : 'Vertical'} onClick={() => updateSettings((st) => (st.display.vertical = !st.display.vertical))} title="Show the text in the other direction" />
        <Tool icon={<PencilIcon />} label="Edit" active={editing} onClick={() => { setDraft(s.text.join('')); setEditing(!editing); }} title="Edit the text" />
        <Tool icon={<CopyIcon />} label="Copy" disabled={empty} onClick={copy} title="Copy the text" />
        <Tool icon={<SavedIcon />} label="Saved" onClick={() => (savedOpen.value = true)} title="Saved scans" testid="saved-button" />
        {s.doc && s.doc.pages > 1 && (
          <span data-testid="pager"><Tool icon={<span class="page-no">{s.doc.page}/{s.doc.pages}</span>} label="Page" active={pageBar} onClick={() => setPageBar(!pageBar)} title="Go to a page / find text" testid="goto-page" /></span>
        )}
        <Tool icon={<NewWordsIcon />} label="New words" active={!!reviewFilter.value} onClick={() => void toggleNewWords()} onHold={() => void toggleNewWords(true)} title="Mark the words that aren't in Anki (range in Settings). Hold to read Anki again." testid="anki-check" />
        {/* (In the toolbar, not over the page as on a photo: there it would cover the first words.) */}
        {!lookupPanel.value && <Tool icon={<EyeIcon slash />} label="Hide" onClick={() => { setEditing(false); immersive.value = true; showToast('Double-tap the page to bring the menus back', 'info'); }} title="Hide everything but the text" testid="text-eye" />}
      </div>
      {pageBar && s.doc && <PageBar doc={s.doc} onClose={() => setPageBar(false)} />}
      {editing ? (
        <div class="edit-box">
          <textarea lang={textLang()} value={draft} onInput={(e) => setDraft((e.target as HTMLTextAreaElement).value)} style={{ fontSize: `${d.fontSize}px` }} />
          <div class="row">
            <button class="button primary" onClick={saveEdit}>Done</button>
            <button class="button" onClick={() => setEditing(false)}>Cancel</button>
          </div>
        </div>
      ) : (
        <div ref={readerRef} class={`reader ${flip ? 'vertical' : ''}`} lang={textLang()} style={{ fontSize: `${d.fontSize}px` }} onClick={onClick} onTouchStart={paged ? swipeStart : undefined} onTouchEnd={paged ? swipeEnd : undefined} data-testid="reader">
          {paged && s.doc!.page > 1 && <PageEdge dir={-1} vertical={flip} />}
          {empty && !s.busy && <p class="muted small placeholder">{s.error ? s.error : 'No text'}</p>}
          {empty && s.busy && <p class="muted small placeholder">Reading…</p>}
          {lines.map((ln) => (
            <p class={`line ${ln.chars.length ? '' : 'blank'}`} key={ln.start}>
              {renderLine(ln.start, ln.chars.length, (i) => {
                const m = s.meta[i];
                const low = d.highlightLowConfidence && m && m.p < 0.7 && WORD_CHAR.test(s.text[i]);
                const inHl = highlight && i >= highlight.start && i < highlight.end;
                return (
                  <span key={i} data-i={i} class={`${low ? 'low' : ''}${unknownMarks.value?.has(i) ? ' unk' : ''}${inHl ? ' hl' : ''}`}>
                    {s.text[i]}
                  </span>
                );
              }, rubyAt)}
            </p>
          ))}
          {paged && s.doc!.page < s.doc!.pages && <PageEdge dir={1} vertical={flip} />}
        </div>
      )}
    </section>
  );
}

/** Renders characters [start, start+len), wrapping furigana ranges in <ruby>. */
function renderLine(start: number, len: number, char: (i: number) => preact.JSX.Element, rubyAt: Map<number, { start: number; end: number; text: string }>) {
  const out: preact.JSX.Element[] = [];
  for (let i = start; i < start + len; ) {
    const r = rubyAt.get(i);
    if (r && r.end <= start + len) {
      const inner: preact.JSX.Element[] = [];
      for (let k = r.start; k < r.end; k++) inner.push(char(k));
      out.push(<ruby key={`r${i}`}>{inner}<rt>{r.text}</rt></ruby>);
      i = r.end;
    } else {
      out.push(char(i));
      i++;
    }
  }
  return out;
}
