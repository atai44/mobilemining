import { useEffect, useRef, useState } from 'preact/hooks';
import { dictProgress, dicts, ocrState, refreshDicts, settings, showToast, view, type Scan, textLang , multiScan } from '../store';
import { installStarterDictionaries } from '../dictionaries';
import { addAlbumPage, ensureOcrEngine, importScanFile, openAlbum, startAlbum, isScanFile, openImage, openPdfFile, openSavedScan, openText, openTextDoc, SCAN_EXT, textDoc } from '../scanActions';
import { isTextFile, readTextFile, TEXT_EXTENSIONS } from '../lib/textFormats';
import { englishSearch, lookupAt, patternSearch, pinyinSearch, relatedWords } from '../dictionaries';
import { CEDICT_V } from '../lib/db';
import { BUILTIN_CEDICT, BUILTIN_JMDICT } from '../lib/settings';
import { isPattern } from '../lib/pattern';
import type { TermResult } from '../lib/lookup';
import { romajiToHiragana } from '../lib/kana';
import { Popup } from './Popup';
import { HandwritePad } from './HandwritePad';
import { PencilIcon } from './icons';
import { SavedStrip } from './SavedScans';
import { MineSheet } from './MineSheet';
import { isAndroid } from '../lib/anki';
import { isNative, readClipboardText } from '../lib/native';

/** The browser was asked to save data: big downloads then wait for a tap. */
const saveData = () => !!(navigator as { connection?: { saveData?: boolean } }).connection?.saveData;

function fmtMB(n: number) {
  return (n / 1e6).toFixed(1) + ' MB';
}

const isPdf = (f: File) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);
/** A source name for cards: the file's name, unless it is just a camera's serial name. */
const sourceName = (f: File) => {
  const base = f.name.replace(/\.[a-z0-9]+$/i, '');
  return /^(jpe?g|img|image|pxl|dsc|dcim|photo|screenshot|mvimg|[0-9a-f-]{20,})?[\s_\-.\d]*$/i.test(base) ? '' : base;
};
const openFile = async (f: File) => {
  // A scan exported earlier (or on another device) joins the saved scans and opens as it was left.
  if (isScanFile(f.name)) return openSavedScan(await importScanFile(f));
  // Books, subtitles and documents are text underneath: read as pages of text.
  if (isTextFile(f.name)) return openTextDoc(f.name.replace(/\.[a-z0-9]+$/i, ''), await readTextFile(f, f.name), { key: `${f.name}|${f.size}` });
  return isPdf(f) ? openPdfFile(f, f.name.replace(/\.pdf$/i, '')) : openImage(f, sourceName(f));
};

const JA = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const toKatakana = (h: string) => h.replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));

/** Looks a search up: Japanese as typed; romaji as kana. `whole` says one entry covers all of it. */
async function search(query: string, english = false): Promise<{ doc: Scan; results: TermResult[]; whole: boolean; english?: boolean }> {
  const text = query.trim();
  const latin = !JA.test(text) && /[a-z]/i.test(text);
  if (settings.value.language === 'zh') {
    if (!latin) {
      const doc = textDoc(text);
      const results = await lookupAt(doc.text, 0);
      const span = results[0] ? results[0].span ?? results[0].length : 0;
      return { doc, results, whole: !doc.text.some((c, i) => i >= span && JA.test(c)) };
    }
    // Latin letters: pinyin first (tones optional), then the English definitions.
    const py = english ? [] : await pinyinSearch(text);
    const results = py.length ? py : await englishSearch(text);
    return { doc: textDoc(results[0]?.expression ?? text), results, whole: true, english: !py.length };
  }
  if (!english) {
    // Japanese as typed, or romaji read as hiragana and then katakana. Romaji only counts when
    // a word accounts for every letter: otherwise ("library" → らい…) it is an English word.
    const kana = romajiToHiragana(text);
    for (const t of kana ? [kana, toKatakana(kana)] : [text]) {
      const doc = textDoc(t);
      const results = await lookupAt(doc.text, 0);
      if (!results.length) continue;
      const span = results[0].span ?? results[0].length;
      if (latin && span < doc.text.length) continue;
      return { doc, results, whole: !doc.text.some((c, i) => i >= span && JA.test(c)) };
    }
    if (!latin) return { doc: textDoc(text), results: [], whole: false };
  }
  // Latin letters that aren't a Japanese word: searched for in the English definitions.
  const results = await englishSearch(text);
  return { doc: textDoc(results[0]?.expression ?? text), results, whole: true, english: true };
}

const CameraIcon = () => (
  <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M3 8.5a2 2 0 0 1 2-2h2.2l1.4-2h6.8l1.4 2H19a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    <circle cx="12" cy="13" r="3.8" />
  </svg>
);
const UploadIcon = () => (
  <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M12 16V4" />
    <path d="M7 9l5-5 5 5" />
    <path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />
  </svg>
);
const ClipboardIcon = () => (
  <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <rect x="5" y="4.5" width="14" height="16.5" rx="1.5" />
    <path d="M9 4.5V3h6v1.5" />
    <path d="M9 10h6M9 14h6" />
  </svg>
);

export function CaptureView() {
  const cameraRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ query: string; doc: Scan; results: TermResult[]; english?: boolean } | null>(null);
  // Romaji that is also an English word ("same", "hate"): the English reading is one tap away.
  const [asEnglish, setAsEnglish] = useState(false);
  const [mine, setMine] = useState<TermResult | null>(null);
  const hold = useRef<{ timer: ReturnType<typeof setTimeout> | null; fired: boolean }>({ timer: null, fired: false });
  const endHold = () => { if (hold.current.timer) clearTimeout(hold.current.timer); hold.current.timer = null; };
  // A pattern (*通*, <氵>…) lists the words it matches; tapping one looks it up, and the pattern
  // stays one tap away.
  const [listed, setListed] = useState<{ query: string; matches: string[]; more: boolean; error?: string } | null>(null);
  const [fromPattern, setFromPattern] = useState('');
  const [writing, setWriting] = useState(false);
  // Other words to pick: the ones containing what was typed (腰が引 → 腰が引ける), then near-misses.
  const [related, setRelated] = useState<{ query: string; words: string[]; whole: boolean } | null>(null);

  // Search as you type: the dictionary answers under the box (after a short pause in typing).
  useEffect(() => {
    const q = query.trim();
    if (!q) { setFound(null); setListed(null); setRelated(null); setFromPattern(''); return; }
    let stale = false;
    const t = setTimeout(async () => {
      try {
        if (isPattern(q)) {
          const r = await patternSearch(q).catch((e) => ({ matches: [], more: false, error: String((e as Error).message ?? e) }));
          if (!stale) { setFound(null); setRelated(null); setFromPattern(''); setListed({ query: q, ...r }); }
          return;
        }
        const r = await search(q, asEnglish);
        if (stale) return;
        setListed(null);
        setFound({ query: q, doc: r.doc, results: r.results, english: r.english });
        // The entry for what was typed is shown at once; the words to pick from follow.
        const kana = !asEnglish && !JA.test(q) ? romajiToHiragana(q) : null;
        const typed = kana ?? (r.english ? '' : r.doc.text.join('').trim());
        if (!JA.test(typed) || typed.length > 12) { setRelated(null); return; }
        const words = await relatedWords(typed, r.whole ? r.results.map((x) => x.expression) : []).catch(() => []);
        if (!stale) setRelated(words.length ? { query: q, words, whole: r.whole } : null);
      } catch (e) {
        if (!stale) showToast(String((e as Error).message ?? e), 'error');
      }
    }, isPattern(q) ? 350 : 160);
    return () => { stale = true; clearTimeout(t); };
  }, [query, asEnglish]);

  // A single word is looked up here; anything longer opens on the Read tab to pick words from.
  const openOrSearch = async (text: string) => {
    const t = text.trim();
    if (!t) return;
    if (isPattern(t)) { setQuery(t); return; }
    const r = await search(t);
    if (r.whole || !JA.test(t)) setQuery(t);
    else openText(t, '');
  };
  const pasteClipboard = async () => {
    const clip = (await readClipboardText()).trim();
    if (clip) await openOrSearch(clip);
    else inputRef.current?.focus(); // nothing to paste (or not allowed): type or paste by hand
  };

  // Listed above the entry when the entry covers only part of what was typed, below it otherwise.
  const relatedList = found && related && related.query === found.query ? (
    <div class="pattern-results related" data-testid="related-words">
      <div class="pattern-words" lang={textLang()}>
        {related.words.map((w) => <button key={w} class="pattern-word" onClick={() => { setFromPattern(found.query); setQuery(w); }}>{w}</button>)}
      </div>
    </div>
  ) : null;

  const onFile = async (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    const files = [...(input.files ?? [])];
    input.value = '';
    const file = files[0];
    if (!file) return;
    try {
      // Several pictures picked together are one document, a page each (in name order).
      const images = files.filter((f) => f.type.startsWith('image/'));
      if (files.length > 1 && images.length === files.length) {
        startAlbum(sourceName(images[0]));
        for (const f of images.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) addAlbumPage(f);
        await openAlbum(1);
        return;
      }
      await openFile(file);
    } catch (err) {
      showToast(String((err as Error).message ?? err), 'error');
    }
  };

  // Paste an image (desktop) or drop a file anywhere on this screen.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const item = [...(e.clipboardData?.items ?? [])].find((i) => i.type.startsWith('image/'));
      const f = item?.getAsFile();
      if (f) { e.preventDefault(); openImage(f, 'clipboard'); }
    };
    const onDrop = (e: DragEvent) => {
      const f = e.dataTransfer?.files?.[0];
      if (f && (f.type.startsWith('image/') || isPdf(f) || isScanFile(f.name) || isTextFile(f.name))) { e.preventDefault(); void openFile(f); }
    };
    const onDragOver = (e: DragEvent) => e.preventDefault();
    window.addEventListener('paste', onPaste);
    window.addEventListener('drop', onDrop);
    window.addEventListener('dragover', onDragOver);
    return () => {
      window.removeEventListener('paste', onPaste);
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('dragover', onDragOver);
    };
  }, []);

  return (
    <div class="page capture">
      <header class="page-header">
        <h1>MobileMining</h1>
      </header>

      <DictionaryCard />

      <form class="search-row" onSubmit={(e) => { e.preventDefault(); void openOrSearch(query); }}>
        <input
          ref={inputRef} type="search" lang={textLang()} enterkeyhint="search" autocomplete="off" autocapitalize="off" spellcheck={false}
          placeholder="Search" aria-label="Search the dictionary" value={query}
          onFocus={() => void patternSearch('*').catch(() => {})} // the word list is loaded before the first search needs it
          onInput={(e) => { setAsEnglish(false); setFromPattern(''); setQuery((e.target as HTMLInputElement).value); }}
          onPaste={(e) => {
            // Pasting a sentence into the empty box opens it for reading, like the clipboard button.
            const t = e.clipboardData?.getData('text') ?? '';
            if (!query && t.trim()) { e.preventDefault(); void openOrSearch(t); }
          }}
          data-testid="search-input"
        />
        <button type="button" class={`icon-button draw${writing ? ' active' : ''}`} onClick={() => setWriting(!writing)} title="Write by hand" aria-label="Write a character by hand" data-testid="search-handwrite"><PencilIcon /></button>
        <button type="button" class="icon-button paste" onClick={pasteClipboard} title="Paste" aria-label="Paste from the clipboard" data-testid="text-button"><ClipboardIcon /></button>
      </form>

      {listed && (
        <div class="pattern-results" data-testid="pattern-results" data-q={listed.query}>
          {listed.error ? <p class="error small">{listed.error}</p> : <p class="muted small">{listed.matches.length ? `${listed.matches.length}${listed.more ? '+' : ''} words` : 'No match'}</p>}
          <div class="pattern-words" lang={textLang()}>
            {listed.matches.map((w) => <button key={w} class="pattern-word" onClick={() => { setFromPattern(listed.query); setQuery(w); }}>{w}</button>)}
          </div>
        </div>
      )}
      {found && !JA.test(found.query) && /[a-z]/i.test(found.query) && (found.english ? asEnglish : true) && (
        <button class="button link" onClick={() => setAsEnglish(!asEnglish)} data-testid="english-toggle">{asEnglish ? `${settings.value.language === 'zh' ? 'Pinyin' : 'Japanese'} “${found.query}”` : `English “${found.query}”`}</button>
      )}
      {found && fromPattern && <button class="button link" onClick={() => { setQuery(fromPattern); setFromPattern(''); }} data-testid="pattern-back">← {fromPattern}</button>}
      {relatedList && !related!.whole && relatedList}
      {found && (
        <div class="search-results" data-testid="search-results">
          <Popup
            docked key={found.query + ':' + found.results.length} doc={found.doc} index={0} results={found.results} anchor={new DOMRect()}
            onClose={() => { setQuery(''); setFound(null); }} onRelookup={() => {}} onEdit={(r) => setMine(r)}
          />
        </div>
      )}
      {relatedList && related!.whole && relatedList}
      {writing && <HandwritePad keepOpen onPick={(c) => { setAsEnglish(false); setFromPattern(''); setQuery((q) => q + c); }} onClose={() => setWriting(false)} />}
      {mine && found && <MineSheet req={{ result: mine, index: 0 }} doc={found.doc} onClose={() => setMine(null)} />}

      <div class="capture-buttons">
        {/* A tap takes one photo with the system camera; holding opens the camera for multiple pages in a row */}
        <button
          class="big-button" title="Camera" aria-label="Take a photo (hold for multiple pages)" data-testid="camera-button"
          onPointerDown={() => { hold.current.fired = false; hold.current.timer = setTimeout(() => { hold.current.fired = true; (multiScan.value = 'new'); }, 550); }}
          onPointerUp={endHold} onPointerLeave={endHold} onPointerCancel={endHold}
          onContextMenu={(e) => { e.preventDefault(); endHold(); hold.current.fired = true; (multiScan.value = 'new'); }}
          onClick={() => { if (hold.current.fired) { hold.current.fired = false; return; } cameraRef.current?.click(); }}
        >
          <CameraIcon /><span class="big-hint">hold: multiple pages</span>
        </button>
        <button class="big-button" onClick={() => fileRef.current?.click()} title="Image / PDF" aria-label="Open an image or PDF" data-testid="upload-button"><UploadIcon /><span class="big-hint">JPG · PNG · WEBP · PDF · EPUB · DOCX · SRT · ASS · TXT · {SCAN_EXT}</span></button>
      </div>
      <input ref={cameraRef} type="file" accept="image/*" capture="environment" hidden onChange={onFile} data-testid="camera-input" />
      <input ref={fileRef} type="file" accept={`image/*,application/pdf,.pdf,${SCAN_EXT},${TEXT_EXTENSIONS.map((e) => '.' + e).join(',')},text/*,application/epub+zip,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/octet-stream,application/zip`} multiple hidden onChange={onFile} data-testid="file-input" />

      <SavedStrip />

      <OcrCard />
      {isAndroid() && !isNative() && (
        <p class="center small"><a href="./mobilemining.apk" data-testid="apk-link">Android app ↓</a></p>
      )}
    </div>
  );
}

function DictionaryCard() {
  const progress = dictProgress.value;
  const setProgress = (p: typeof dictProgress.value) => (dictProgress.value = p);
  const [error, setError] = useState<string | null>(null);
  const d = dicts.value;
  const zh = settings.value.language === 'zh';
  // A built-in dictionary the user removed counts as dealt with: it isn't installed again unasked.
  const removed = (settings.value.removedBuiltins ?? []).includes(zh ? BUILTIN_CEDICT : BUILTIN_JMDICT);
  const installed = removed || (zh ? d?.cedict?.v === CEDICT_V : !!d?.jmdict);

  const install = async () => {
    setError(null);
    setProgress({ stage: 'Starting', done: 0, total: 0 });
    try {
      await installStarterDictionaries((stage, done, total) => setProgress({ stage, done, total }));
      await refreshDicts();
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally {
      setProgress(null);
    }
  };



  if (d === null || (installed && !progress)) return null;
  return (
    <div class="card notice">
      <h2>Dictionary</h2>
      {!installed && !progress && <p class="muted small">{zh ? 'CC-CEDICT · 4 MB download · then offline' : 'JMdict, KANJIDIC2, pitch accents and frequencies · 14 MB download · then offline'}</p>}
      {progress ? (
        <div>
          <div class="progress-label">
            {progress.stage}
            {progress.total > 0 && progress.stage.startsWith('Downloading')
              ? ` ${fmtMB(progress.done)} / ${fmtMB(progress.total)}`
              : progress.total > 0
                ? ` ${progress.done.toLocaleString()} / ${progress.total.toLocaleString()}`
                : '…'}
          </div>
          <progress max={progress.total || undefined} value={progress.total ? progress.done : undefined} />
        </div>
      ) : (
        <button class="button primary" onClick={install} data-testid="install-dict">
          Download
        </button>
      )}
      {error && <p class="error">{error}</p>}
    </div>
  );
}

function OcrCard() {
  const s = ocrState.value;
  const engine = settings.value.ocr.engine;
  // The reader loads itself too, so the first photo doesn't wait for it.
  useEffect(() => { if (engine !== 'cloud' && s.state === 'idle' && (isNative() || !saveData())) ensureOcrEngine().catch(() => {}); }, [engine]);
  if (engine === 'cloud') return <p class="muted small center">OCR: Cloud Vision</p>;
  const [slow, setSlow] = useState(false);
  useEffect(() => { const t = setTimeout(() => setSlow(true), 2500); return () => clearTimeout(t); }, []);
  if (s.state === 'ready' || (s.state === 'loading' && !slow)) return null;
  return (
    <div class="card subtle">
      <div class="row space">
        <div>
          <strong>OCR</strong> <span class="muted small">on-device</span>
        </div>
        {s.state === 'idle' && (
          <button class="button small" onClick={() => ensureOcrEngine().catch(() => {})}>
            {isNative() ? 'Load' : 'Get · 31 MB'}
          </button>
        )}
        {s.state === 'error' && (
          <button class="button small" onClick={() => ensureOcrEngine().catch(() => {})}>
            Retry
          </button>
        )}
      </div>
      {s.state === 'loading' && (
        <div>
          <div class="progress-label">{s.total ? `${fmtMB(s.loaded ?? 0)} / ${fmtMB(s.total)}` : '…'}</div>
          <progress max={s.total || undefined} value={s.total ? s.loaded : undefined} />
        </div>
      )}
      {s.state === 'error' && <p class="error small">{s.message}</p>}
    </div>
  );
}
