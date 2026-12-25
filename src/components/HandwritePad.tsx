import { settings, textLang } from '../store';
import { useEffect, useRef, useState } from 'preact/hooks';
import { candidates, recognizer, type Stroke } from '../lib/handwriting';

const BIG_KEY = 'mm.handwrite.big';
const SIZE = 480; // drawing surface, in its own pixels (shown at whatever size the pad has)

const ExpandIcon = ({ big }: { big: boolean }) => (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    {big ? <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" /> : <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />}
  </svg>
);

/**
 * Draw a character by hand: to look it up, or when the right one isn't among the reader's
 * guesses. The strokes are compared with stroke templates; the closest characters are offered.
 * Opens over the bottom of the screen, so it is never cut off by what it was opened from.
 */
export function HandwritePad({ onPick, onClose, keepOpen }: { onPick: (c: string) => void; onClose: () => void; keepOpen?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [cands, setCands] = useState<string[]>([]);
  const [failed, setFailed] = useState(false);
  const [big, setBig] = useState(() => { try { return localStorage.getItem(BIG_KEY) === '1'; } catch { return false; } });
  const strokes = useRef<Stroke[]>([]);
  const cur = useRef<Stroke | null>(null);
  const seq = useRef(0);

  const ctx = () => ref.current!.getContext('2d')!;
  const paint = () => {
    const c = ctx();
    c.fillStyle = '#fff';
    c.fillRect(0, 0, SIZE, SIZE);
    c.strokeStyle = '#000';
    c.lineWidth = SIZE / 34;
    c.lineCap = 'round';
    c.lineJoin = 'round';
    for (const s of strokes.current) {
      c.beginPath();
      c.moveTo(s[0][0], s[0][1]);
      for (const p of s) c.lineTo(p[0] + 0.1, p[1] + 0.1);
      c.stroke();
    }
  };
  const read = async () => {
    const mine = ++seq.current;
    if (!strokes.current.length) { setCands([]); return; }
    try {
      const rec = await recognizer();
      if (mine === seq.current) setCands(candidates(rec, strokes.current, 12, settings.value.language !== 'zh'));
    } catch {
      setFailed(true);
    }
  };
  const clear = () => { strokes.current = []; cur.current = null; paint(); void read(); };
  const undo = () => { strokes.current = strokes.current.slice(0, -1); paint(); void read(); };
  useEffect(() => { paint(); void recognizer().catch(() => setFailed(true)); }, []);
  const toggleBig = () => { const b = !big; setBig(b); try { localStorage.setItem(BIG_KEY, b ? '1' : '0'); } catch { /* not kept */ } };

  const at = (e: PointerEvent): [number, number] => {
    const r = ref.current!.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * SIZE, ((e.clientY - r.top) / r.height) * SIZE];
  };
  const down = (e: PointerEvent) => {
    e.preventDefault();
    (e.currentTarget as Element).setPointerCapture(e.pointerId);
    cur.current = [at(e)];
    strokes.current = [...strokes.current, cur.current];
    paint();
  };
  const move = (e: PointerEvent) => {
    if (!cur.current) return;
    cur.current.push(at(e));
    paint();
  };
  const up = () => {
    if (!cur.current) return;
    cur.current = null;
    void read();
  };
  const pick = (c: string) => {
    onPick(c);
    if (keepOpen) clear();
  };

  return (
    <div class={`handwrite${big ? ' big' : ''}`} data-testid="handwrite">
      <div class="handwrite-cands" lang={textLang()}>
        {cands.map((c) => <button key={c} class="alt" onClick={() => pick(c)} data-testid="handwrite-cand">{c}</button>)}
        {!cands.length && <span class="muted small">{failed ? 'Not available offline yet' : 'Draw a character'}</span>}
      </div>
      <canvas ref={ref} width={SIZE} height={SIZE} class="handwrite-pad" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} />
      <div class="handwrite-buttons">
        <button class="button small" onClick={toggleBig} title={big ? 'Smaller' : 'Larger'} aria-label={big ? 'Smaller' : 'Larger'} data-testid="handwrite-size"><ExpandIcon big={big} /></button>
        <button class="button small" onClick={undo} data-testid="handwrite-undo">Undo</button>
        <button class="button small" onClick={clear}>Clear</button>
        <button class="button small" onClick={onClose} data-testid="handwrite-close">Close</button>
      </div>
    </div>
  );
}
