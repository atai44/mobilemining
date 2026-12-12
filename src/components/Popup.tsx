import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { Definition, TermResult } from '../lib/lookup';
import { getKanji, tagDescriptions, type Kanji } from '../lib/db';
import { furiganaSegments, isKanji, kanaVariants } from '../lib/kana';
import { audioUrl, duplicateKey, findDuplicates, usesApi, viewNote } from '../lib/anki';
import { checkAudio, playAudio, type AudioStatus } from '../lib/audio';
import { HandwritePad } from './HandwritePad';
import { CardIcon, KeyboardIcon, PencilIcon, SpeakerIcon } from './icons';
import { renderGlossaryItem } from '../lib/yomitan/render';
import { dictionaryTags, lookupYKanji, resolveMediaImages } from '../lib/yomitan/query';
import type { YKanji, YKanjiMeta } from '../lib/yomitan/types';
import { pitchHtml, downstepPosition } from '../lib/pitch';
import { BUILTIN_KANJIDIC } from '../lib/settings';
import { enabledDictionaries, lookupAt } from '../dictionaries';
import { duplicateValues, miningContext, quickMine } from '../mining';
import { scan, settings, showToast, type Scan, textLang } from '../store';
import { correctChar } from '../scanActions';

interface Props {
  /** Shown in a panel next to the page instead of floating over it. */
  docked?: boolean;
  index: number;
  results: TermResult[];
  anchor: DOMRect;
  onClose: () => void;
  onRelookup: () => void;
  onEdit: (r: TermResult) => void;
  /** The character that was tapped, when the word starts before it: the one the correction row is about. */
  charIndex?: number;
  /** Text looked up outside the open scan (the search box): used in its place. */
  doc?: Scan;
}

type AnkiState = { dupes: number[]; added?: number; busy?: boolean };

export function Popup({ docked, index, results: initialResults, anchor, onClose, onRelookup, onEdit, doc, charIndex }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [kanji, setKanji] = useState<string | null>(null);
  const [writing, setWriting] = useState(false);
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState('');
  const [tags, setTags] = useState<Record<string, string>>({});
  const [anki, setAnki] = useState<Record<string, AnkiState>>({});
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; maxHeight: number; width: number } | null>(null);
  // Nested searches from dictionary links (?query=...)
  const [stack, setStack] = useState<{ query: string; results: TermResult[] }[]>([]);
  const results = stack.length ? stack[stack.length - 1].results : initialResults;
  const nested = stack.length > 0;

  useEffect(() => { tagDescriptions().then(setTags); }, []);

  // Close when tapping outside the popup and the reader text (floating popup only; the docked
  // panel stays open while the page is scrolled or zoomed).
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      if (docked) return;
      const t = e.target as Element;
      if (ref.current?.contains(t) || t.closest?.('[data-i]') || t.closest?.('.sheet') || t.closest?.('.toast')) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', onDown); document.removeEventListener('keydown', onKey); };
  }, [onClose]);

  // Duplicate check against Anki (like Yomitan's "already added" state).
  useEffect(() => {
    const st = settings.value;
    if (nested || !usesApi(st) || !st.anki.model || !st.anki.checkForDuplicates || !results.length) return;
    let cancelled = false;
    const s = doc ?? scan.value!;
    const ctx = miningContext(s, index, st.display.hardLineBreaks);
    // (Results that would be the same card are asked about once.)
    const asked = new Map<string, Promise<number[]>>();
    Promise.all(
      results.slice(0, 10).map(async (r) => {
        try {
          const values = await duplicateValues(r, { ...ctx, source: s.source });
          const same = duplicateKey(st, values);
          if (!asked.has(same)) asked.set(same, findDuplicates(st, values));
          return [key(r), await asked.get(same)!] as const;
        } catch {
          return [key(r), [] as number[]] as const;
        }
      }),
    ).then((pairs) => {
      if (cancelled) return;
      setAnki((prev) => {
        const next = { ...prev };
        for (const [k, dupes] of pairs) next[k] = { ...next[k], dupes };
        return next;
      });
    });
    return () => { cancelled = true; };
  }, [results, index, nested]);

  useLayoutEffect(() => {
    if (docked) return;
    const vw = window.innerWidth, vh = window.innerHeight;
    const nav = document.querySelector('.tabs')?.getBoundingClientRect().height ?? 0;
    const width = Math.min(480, vw - 16);
    const left = Math.min(Math.max(8, anchor.left - 16), vw - width - 8);
    const below = vh - nav - anchor.bottom - 12;
    const above = anchor.top - 12;
    if (below >= 260 || below >= above) setPos({ left, top: anchor.bottom + 6, maxHeight: below, width });
    else setPos({ left, bottom: vh - anchor.top + 6, maxHeight: above, width });
  }, [anchor]);

  // Dictionary images + internal links
  useEffect(() => { if (ref.current) resolveMediaImages(ref.current); });
  const onClick = async (e: MouseEvent) => {
    const a = (e.target as Element).closest?.('a.gloss-link[data-query]') as HTMLAnchorElement | null;
    if (!a) return;
    e.preventDefault();
    const q = a.dataset.query ?? '';
    if (!q) return;
    const res = await lookupAt(Array.from(q), 0);
    setStack([...stack, { query: q, results: res }]);
    ref.current?.scrollTo({ top: 0 });
  };

  const s = doc ?? scan.value!;
  const at = charIndex ?? index;
  const meta = s.meta[at];
  const tapped = s.text[at];

  // The reader's other guesses, then the kana's small/voiced forms and look-alikes not among them.
  const candidates: { c: string; p?: number }[] = meta ? [...(meta.alts ?? [])] : [];
  if (meta) for (const c of kanaVariants(tapped)) if (!candidates.some((a) => a.c === c)) candidates.push({ c });

  const replaceChar = (c: string) => {
    correctChar(at, c);
    onRelookup();
  };

  const [merge, setMerge] = useState<TermResult[]>([]);
  // The card added last from this panel, and what has been merged into it since.
  const [lastAdded, setLastAdded] = useState<{ result: TermResult; extras: TermResult[] } | null>(null);
  const toggleMerge = (r: TermResult) => {
    // A card was just added: holding ＋ on another entry puts that entry onto it.
    if (lastAdded && key(lastAdded.result) !== key(r) && usesApi(settings.value)) {
      const extras = [...lastAdded.extras.filter((x) => key(x) !== key(r)), r];
      const main = lastAdded.result;
      void quickMine(main, index, 'overwrite', doc, extras).then((out) => {
        if (out.error) { showToast(out.error, 'error'); return; }
        setLastAdded({ result: main, extras });
        // The entry is on that card now: its ＋ shows it, like the main entry's.
        if (out.sent) { const id = out.sent.noteId; setAnki((p) => ({ ...p, [key(r)]: { ...(p[key(r)] ?? { dupes: [] }), added: id } })); }
        showToast(`Added 「${r.expression}」 to the card for 「${main.expression}」`, 'ok');
      });
      return;
    }
    const on = merge.some((x) => key(x) === key(r));
    setMerge(on ? merge.filter((x) => key(x) !== key(r)) : [...merge, r]);
    if (!on) showToast('Marked. Tap ＋ on the main entry to put them on one card.', 'info');
  };
  const add = async (r: TermResult, force?: 'new' | 'overwrite') => {
    const st = settings.value;
    if (!st.anki.quickAdd || nested) { onEdit(r); return; }
    const k = key(r);
    setAnki((p) => ({ ...p, [k]: { ...(p[k] ?? { dupes: [] }), busy: true } }));
    // Entries marked for merging (a long press on their ＋) go onto this card with it.
    const extras = merge.filter((x) => key(x) !== k);
    setMerge([]);
    const out = await quickMine(r, index, force, doc, extras);
    setAnki((p) => {
      const next = { ...p, [k]: { ...(p[k] ?? { dupes: [] }), busy: false, added: out.sent?.noteId } };
      // Entries merged onto the card are on it too: every ＋ involved shows that.
      if (out.sent) for (const x of extras) next[key(x)] = { ...(next[key(x)] ?? { dupes: [] }), added: out.sent.noteId };
      return next;
    });
    if (!out.error && out.sent) setLastAdded({ result: r, extras });
    if (out.error) showToast(out.error, 'error');
    else if (out.sent) showToast(`${out.sent.action === 'updated' ? 'Updated' : 'Added'} 「${r.expression}」${out.sent.warning ? ` · ${out.sent.warning}` : ''}`, out.sent.warning ? 'info' : 'ok');
    else if (st.anki.method === 'local') showToast(`Saved 「${r.expression}」`, 'ok');
  };

  const view = (id: number) => viewNote(settings.value, id).catch((e) => showToast(String(e.message ?? e), 'error'));

  return (
    <div
      ref={ref}
      class={`popup${docked ? ' docked' : ''}`}
      role="dialog"
      aria-label="Dictionary"
      data-testid="popup"
      onClick={onClick}
      style={docked ? undefined : pos ? { left: `${pos.left}px`, top: pos.top !== undefined ? `${pos.top}px` : undefined, bottom: pos.bottom !== undefined ? `${pos.bottom}px` : undefined, maxHeight: `${pos.maxHeight}px`, width: `${pos.width}px` } : { visibility: 'hidden' }}
    >
      {(nested || docked) && (
        <div class="popup-nav">
          {nested && <button class="button small" onClick={() => setStack(stack.slice(0, -1))}>← Back</button>}
          <span class="muted small grow" lang={textLang()}>{nested ? stack[stack.length - 1].query : results[0] ? `${results[0].source}` : tapped}</span>
          {docked && <button class="icon-button small" onClick={onClose} aria-label="Close dictionary" data-testid="close-panel">✕</button>}
        </div>
      )}
      {!nested && s.canvas ? (
        <div class="ocr-alts">
          <span class="muted small" data-testid="ocr-status"><b lang={textLang()}>{tapped}</b> {!meta ? '' : meta.fixed === 'user' ? 'selected' : meta.fixed === 'furigana' ? 'furigana' : `${Math.round(meta.p * 100)}%`}</span>
          {/* What else it might be, likeliest first, then the kana's other forms; scrolls sideways */}
          <div class="alt-scroll" data-testid="alt-scroll">
            {candidates.map((a) => (
              <button key={a.c} class={`alt${a.p === undefined ? ' variant' : ''}`} lang={textLang()} onClick={() => replaceChar(a.c)} title={a.p === undefined ? undefined : `${Math.round(a.p * 100)}%`}>
                {a.c}
              </button>
            ))}
          </div>
          <button class={`alt write${writing ? ' active' : ''}`} onClick={() => { setTyping(false); setWriting(!writing); }} title="Write it by hand" aria-label="Write it by hand" data-testid="handwrite-open"><PencilIcon /></button>
          <button class={`alt write${typing ? ' active' : ''}`} onClick={() => { setWriting(false); setTyping(!typing); }} title="Type it" aria-label="Type it" data-testid="type-open"><KeyboardIcon /></button>
        </div>
      ) : null}
      {!nested && typing && s.canvas && (
        <form class="type-char" onSubmit={(e) => { e.preventDefault(); const v = Array.from(typed.trim().normalize('NFC')); if (v.length) { setTyping(false); setTyped(''); replaceChar(v.join('')); } }}>
          <input lang={textLang()} autoFocus value={typed} onInput={(e) => setTyped((e.target as HTMLInputElement).value)} aria-label="Replacement" data-testid="type-input" />
          <button class="button primary" type="submit" disabled={!typed.trim()}>OK</button>
        </form>
      )}
      {!nested && writing && s.canvas && <HandwritePad onPick={(c) => { setWriting(false); replaceChar(c); }} onClose={() => setWriting(false)} />}
      {kanji ? (
        <KanjiCard c={kanji} onBack={() => setKanji(null)} />
      ) : results.length === 0 ? (
        <div class="empty">
          <p class="muted">No match</p>
          {!nested && isKanji(tapped) && <button class="button small" onClick={() => setKanji(tapped)}>Kanji</button>}
        </div>
      ) : (
        results.map((r, n) => (
          <EntryView
            key={key(r)}
            r={r}
            checkAudioNow={n < 3}
            tags={tags}
            anki={anki[key(r)]}
            onKanji={setKanji}
            onAdd={(force) => add(r, force)}
            marked={merge.some((x) => key(x) === key(r))}
            onMark={nested ? undefined : () => toggleMerge(r)}
            onEdit={() => onEdit(r)}
            onView={view}
            canMine={!nested}
          />
        ))
      )}
    </div>
  );
}

const key = (r: TermResult) => r.expression + '\u0000' + r.reading;

function EntryView({ r, tags, anki, onKanji, onAdd, onEdit, onView, canMine, marked, onMark, checkAudioNow }: {
  /** Whether a recording exists is checked for the first few entries only (the others find out when played). */
  checkAudioNow: boolean;
  r: TermResult; tags: Record<string, string>; anki?: AnkiState; onKanji: (c: string) => void;
  onAdd: (force?: 'new' | 'overwrite') => void; onEdit: () => void; onView: (id: number) => void; canMine: boolean;
  /** Marked to go onto another entry's card (a long press on ＋ marks and unmarks). */
  marked?: boolean; onMark?: () => void;
}) {
  const hold = useRef<{ timer: ReturnType<typeof setTimeout> | null; fired: boolean }>({ timer: null, fired: false });
  const endHold = () => { if (hold.current.timer) clearTimeout(hold.current.timer); hold.current.timer = null; };
  const st = settings.value;
  // Japanese has recordings to fetch; Chinese is spoken by the device's own voice.
  const zh = st.language === 'zh';
  const url = zh ? '' : audioUrl(r.expression, r.reading);
  const [audio, setAudio] = useState<AudioStatus>('checking');
  useEffect(() => {
    if (zh) { setAudio(typeof speechSynthesis === 'undefined' ? 'missing' : 'ok'); return; }
    if (!checkAudioNow) { setAudio('unknown'); return; }
    let live = true;
    const c = checkAudio(url);
    setAudio(c.status);
    c.ready.then((s) => live && setAudio(s));
    return () => { live = false; };
  }, [url, zh, checkAudioNow]);
  const play = () => {
    if (!zh) { playAudio(url); return; }
    const u = new SpeechSynthesisUtterance(r.expression);
    u.lang = st.zh.taiwan ? 'zh-TW' : 'zh-CN';
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  };
  const segs = furiganaSegments(r.expression, r.reading);
  const isAnki = usesApi(st);
  const dupe = isAnki && (anki?.dupes.length ?? 0) > 0;
  const viewId = anki?.added ?? anki?.dupes[0];
  const behavior = st.anki.duplicateBehavior;
  // Group consecutive definitions by dictionary
  const byDict: { dict: string; defs: Definition[] }[] = [];
  for (const d of r.definitions) {
    const last = byDict[byDict.length - 1];
    if (last?.dict === d.dict) last.defs.push(d);
    else byDict.push({ dict: d.dict, defs: [d] });
  }
  return (
    <article class="entry">
      <header class="entry-head">
        <div>
          <h3 class="headword" lang={textLang()}>
            {segs.map((sg, i) =>
              sg.r ? (
                <ruby key={i}>
                  {Array.from(sg.t).map((c, j) => (isKanji(c) ? <span key={j} class="kanji-link" onClick={() => onKanji(c)}>{c}</span> : c))}
                  <rt>{sg.r}</rt>
                </ruby>
              ) : (
                <span key={i}>{sg.t}</span>
              ),
            )}
          </h3>
          {r.pitches.length > 0 && (
            <div class="pitches" lang={textLang()}>
              {dedupePitches(r).map((p, i) => (
                <span key={i} class="pitch-item" title={p.dict}>
                  <span dangerouslySetInnerHTML={{ __html: pitchHtml(p.reading, p.info) }} />
                  <span class="pitch-num">[{downstepPosition(p.info.position)}]</span>
                </span>
              ))}
            </div>
          )}
        </div>
        <div class="entry-actions">
          <button class={`icon-button audio ${audio}`} onClick={play} disabled={audio === 'missing'} title={audio === 'missing' ? 'No audio' : 'Play audio'} aria-label="Play audio" data-testid="audio-button"><SpeakerIcon /></button>
          {canMine && viewId !== undefined && isAnki && (
            <button class="icon-button" onClick={() => onView(viewId)} title="View note" aria-label="View note" data-testid="view-note"><CardIcon /></button>
          )}
          {canMine && (
            <button class="icon-button" onClick={onEdit} title="Edit" aria-label="Edit card" data-testid="edit-button"><PencilIcon /></button>
          )}
          {canMine && (
            <button
              class={`icon-button mine ${dupe && !anki?.added ? 'dupe' : ''} ${anki?.added ? 'done' : ''} ${marked ? 'marked' : ''}`}
              disabled={anki?.busy || (dupe && behavior === 'prevent') || anki?.added !== undefined}
              onPointerDown={() => { if (!onMark) return; hold.current.fired = false; hold.current.timer = setTimeout(() => { hold.current.fired = true; onMark(); }, 550); }}
              onPointerUp={endHold} onPointerLeave={endHold} onPointerCancel={endHold}
              onContextMenu={(e) => { if (!onMark) return; e.preventDefault(); endHold(); hold.current.fired = true; onMark(); }}
              onClick={() => { if (hold.current.fired) { hold.current.fired = false; return; } if (marked) onMark?.(); else onAdd(); }}
              title={anki?.added !== undefined ? 'Added' : dupe ? (behavior === 'overwrite' ? 'In Anki · overwrite' : behavior === 'prevent' ? 'In Anki' : 'In Anki · add again') : 'Add'}
              aria-label="Mine"
              data-testid="mine-button"
            >
              {marked ? '⊕' : anki?.busy ? '…' : anki?.added !== undefined ? '✓' : dupe ? (behavior === 'overwrite' ? '⟳' : behavior === 'prevent' ? '✓' : '＋') : '＋'}
            </button>
          )}
        </div>
      </header>
      <div class="entry-tags">
        {r.common && <span class="tag common">common</span>}
        {r.frequencies.slice(0, 4).map((f) => (
          <span key={f.dict} class="tag freq" title={f.dict}><b>{shortName(f.dict)}</b> {f.display}</span>
        ))}
        {r.reasons.length > 0 && <span class="reasons">« {r.reasons.join(' › ')}</span>}
        {r.alternates.length > 0 && <span class="alts" lang={textLang()}>{r.alternates.slice(0, 4).join('・')}</span>}
      </div>
      {byDict.map(({ dict, defs }) => (
        <section key={dict} class="dict-block" data-dictionary={dict}>
          {byDict.length > 1 || defs[0].glossary ? <div class="dict-name">{dict}</div> : null}
          {defs[0].senses ? (
            <ol class="senses">
              {defs[0].senses.map((s, i) => (
                <li key={i}>
                  {[...s.p, ...(s.m ?? []), ...(s.f ?? []), ...(s.d ?? [])].map((t) => (
                    <span key={t} class="tag" title={tags[t] ?? t}>{t}</span>
                  ))}
                  <span class="gloss">{s.g.join('; ')}</span>
                  {s.n && <span class="muted small"> ({s.n})</span>}
                </li>
              ))}
            </ol>
          ) : (
            <ImportedDefinitions dict={dict} defs={defs} />
          )}
        </section>
      ))}
    </article>
  );
}

function ImportedDefinitions({ dict, defs }: { dict: string; defs: Definition[] }) {
  const [tagInfo, setTagInfo] = useState<Map<string, { notes: string; category: string }>>(new Map());
  useEffect(() => { dictionaryTags(dict).then(setTagInfo); }, [dict]);
  const html = useMemo(
    () => defs.map((d) => ({ tags: d.tags, items: (d.glossary ?? []).map((g) => renderGlossaryItem(g, { dict, images: 'placeholder' })).filter(Boolean) })),
    [defs, dict],
  );
  return (
    <ol class={`senses imported ${html.length === 1 ? 'single' : ''}`}>
      {html.map((d, i) => (
        <li key={i}>
          {d.tags.map((t) => (
            <span key={t} class={`tag tag-${tagInfo.get(t)?.category ?? 'default'}`} title={tagInfo.get(t)?.notes || t}>{t}</span>
          ))}
          {d.items.length === 1 ? (
            <span class="gloss" dangerouslySetInnerHTML={{ __html: d.items[0] }} />
          ) : (
            <ul class="gloss-list">{d.items.map((h, j) => <li key={j} dangerouslySetInnerHTML={{ __html: h }} />)}</ul>
          )}
        </li>
      ))}
    </ol>
  );
}

function dedupePitches(r: TermResult) {
  const seen = new Set<string>();
  const out: { dict: string; reading: string; info: TermResult['pitches'][0]['pitches'][0] }[] = [];
  for (const p of r.pitches) for (const info of p.pitches) {
    const k = p.reading + ':' + String(info.position);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ dict: p.dict, reading: p.reading, info });
  }
  return out.slice(0, 4);
}

function shortName(dict: string): string {
  const s = dict.replace(/\s*[[(].*$/, '').trim();
  return s.length > 12 ? s.slice(0, 11) + '…' : s;
}

function KanjiCard({ c, onBack }: { c: string; onBack: () => void }) {
  const [k, setK] = useState<Kanji | null | undefined>(undefined);
  const [yk, setYk] = useState<{ kanji: YKanji[]; meta: YKanjiMeta[] }>({ kanji: [], meta: [] });
  useEffect(() => {
    const enabled = enabledDictionaries();
    if (enabled.has(BUILTIN_KANJIDIC)) getKanji(c).then((x) => setK(x ?? null));
    else setK(null);
    lookupYKanji(c, enabled).then(setYk);
  }, [c]);
  const cp = c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');
  return (
    <div class="kanji-card">
      <button class="button small" onClick={onBack}>← Back</button>
      <div class="kanji-main">
        <div class="kanji-big" lang={textLang()}>{c}</div>
        <div>
          {k ? (
            <>
              <p class="kanji-meaning">{k.m.join(', ')}</p>
              {k.on.length > 0 && <p><span class="muted">On</span> <span lang={textLang()}>{k.on.join('、')}</span></p>}
              {k.kun.length > 0 && <p><span class="muted">Kun</span> <span lang={textLang()}>{k.kun.join('、')}</span></p>}
              {k.na?.length ? <p><span class="muted">Nanori</span> <span lang={textLang()}>{k.na.join('、')}</span></p> : null}
            </>
          ) : k === null && !yk.kanji.length ? (
            <p class="muted">Not found</p>
          ) : null}
        </div>
      </div>
      {yk.kanji.map((y, i) => (
        <div key={i} class="ykanji" data-dictionary={y.dict}>
          <div class="dict-name">{y.dict}</div>
          <p class="kanji-meaning">{y.meanings.join(', ')}</p>
          {y.onyomi.length > 0 && <p><span class="muted">On</span> <span lang={textLang()}>{y.onyomi.join('、')}</span></p>}
          {y.kunyomi.length > 0 && <p><span class="muted">Kun</span> <span lang={textLang()}>{y.kunyomi.join('、')}</span></p>}
        </div>
      ))}
      <p class="muted small">
        U+{cp}
        {k?.sc ? ` · ${k.sc} strokes` : ''}
        {k?.g ? ` · ${k.g <= 6 ? `grade ${k.g}` : k.g === 8 ? 'jōyō (secondary)' : 'jinmeiyō'}` : ''}
        {k?.j ? ` · old JLPT level ${k.j}` : ''}
        {k?.f ? ` · freq #${k.f}` : ''}
        {yk.meta.map((m) => ` · ${shortName(m.dict)} ${typeof m.data === 'object' ? (m.data.displayValue ?? m.data.value) : m.data}`).join('')}
      </p>
    </div>
  );
}
