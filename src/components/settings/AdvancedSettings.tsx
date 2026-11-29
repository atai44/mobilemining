import { useEffect, useState } from 'preact/hooks';
import { headwordStatus, rebuildHeadwords, refreshDictionaries, resetHeadwords } from '../../dictionaries';
import { cleanDictionaryStorage } from '../../lib/yomitan/importer';
import { diag, ocrState, savedScans, settings, showToast, updateSettings } from '../../store';
import { installedDictionaries } from '../../dictionaries';
import { localEngine } from '../../lib/ocr/client';
import { isNative } from '../../lib/native';

/** Settings few people need. */
export function AdvancedSettings() {
  const [status, setStatus] = useState<{ own: boolean; count: number | null } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const refresh = () => headwordStatus().then(setStatus, () => setStatus(null));
  useEffect(() => { void refresh(); }, []);

  const rebuild = async () => {
    setBusy('Reading dictionaries…');
    try {
      const n = await rebuildHeadwords((label) => setBusy(`${label}…`));
      showToast(`${n.toLocaleString()} words`, 'ok');
    } catch (e) {
      showToast(String((e as Error).message ?? e), 'error');
    } finally {
      setBusy(null);
      void refresh();
    }
  };

  return (
    <section class="card" data-testid="advanced-settings">
      <h2>Advanced</h2>
      <div class="field">
        <span>New words: frequency rank</span>
        <p class="muted small">“New words” on the Read tab marks the words that aren't in your Anki cards. Limit it to a range of frequency ranks (1 is the most common word); leave a box empty for no limit.</p>
        <div class="row">
          <input type="number" inputMode="numeric" min={1} placeholder="from" value={settings.value.review.min || ''} onInput={(e) => updateSettings((s) => (s.review.min = Math.max(0, Number((e.target as HTMLInputElement).value) || 0)))} aria-label="Lowest frequency rank" data-testid="review-min" />
          <input type="number" inputMode="numeric" min={1} placeholder="to" value={settings.value.review.max || ''} onInput={(e) => updateSettings((s) => (s.review.max = Math.max(0, Number((e.target as HTMLInputElement).value) || 0)))} aria-label="Highest frequency rank" data-testid="review-max" />
        </div>
      </div>
      <div class="field">
        <span>Pattern search word list</span>
        <p class="muted small">
          Searches such as <code>*通*</code> or <code>&lt;氵&gt;</code> look through {status?.own ? `your dictionaries (${status.count?.toLocaleString()} words)` : 'the built-in dictionary'}.
          Only dictionaries that are switched on are used. Rebuild after changing them.
        </p>
        <div class="row wrap">
          <button class="button" disabled={busy !== null} onClick={rebuild} data-testid="rebuild-headwords">{busy ?? 'Rebuild from my dictionaries'}</button>
          {status?.own && <button class="button" disabled={busy !== null} onClick={async () => { await resetHeadwords(); void refresh(); }}>Use built-in</button>}
        </div>
      </div>
      <div class="field">
        <span>Dictionary storage</span>
        <p class="muted small">Removes what interrupted dictionary imports left behind. Goes through every dictionary, which takes a while with big ones.</p>
        <div class="row wrap">
          <button
            class="button" disabled={busy !== null} data-testid="clean-dictionaries"
            onClick={async () => {
              setBusy('Checking…');
              try {
                const r = await cleanDictionaryStorage((label) => setBusy(`${label}…`));
                await refreshDictionaries();
                showToast(r.removed.length || r.repaired.length ? `Cleaned: ${[...r.removed, ...r.repaired].join(', ')}` : 'Nothing to clean', 'ok');
              } catch (e) {
                showToast(String((e as Error).message ?? e), 'error');
              } finally {
                setBusy(null);
              }
            }}
          >
            Clean up
          </button>
        </div>
      </div>
      <Diagnostics />
    </section>
  );
}

/** What the app is using and how long things take on this device, as text that can be copied and sent. */
function Diagnostics() {
  const [text, setText] = useState<string | null>(null);
  const collect = async () => {
    const nav = navigator as Navigator & { deviceMemory?: number; storage: StorageManager };
    const mem = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
    const est = await nav.storage?.estimate?.().catch(() => undefined);
    const mb = (n?: number) => (n === undefined ? '?' : `${(n / 1e6).toFixed(0)} MB`);
    const look = diag.lookups;
    const sorted = [...look].sort((a, b) => a - b);
    const dictRows = installedDictionaries.value.reduce((n, d) => n + d.counts.terms + d.counts.termMeta, 0);
    const lines = [
      `MobileMining ${__APP_VERSION__}${isNative() ? ' (Android app)' : ' (browser)'}`,
      `Device: ${nav.hardwareConcurrency ?? '?'} cores, ${nav.deviceMemory ?? '?'} GB memory class, screen ${screen.width}×${screen.height} @${devicePixelRatio}`,
      `Storage used by the app: ${mb(est?.usage)} of ${mb(est?.quota)} allowed`,
      `Memory, this page's scripts: ${mem ? `${mb(mem.usedJSHeapSize)} of ${mb(mem.jsHeapSizeLimit)}` : 'not reported by this browser'} (the reader's workers and photos are extra)`,
      `Reader: ${localEngine.concurrency} worker(s), state ${ocrState.value.state}`,
      `Dictionaries: ${installedDictionaries.value.length} imported, ${dictRows.toLocaleString()} rows; ${savedScans.value.length} saved scans, ${mb(savedScans.value.reduce((n, x) => n + x.size, 0))}`,
      `Last page read: ${diag.lastPage.readMs ? `${diag.lastPage.pixels}px, lines found after ${diag.lastPage.findMs} ms, all ${diag.lastPage.lines} lines (${diag.lastPage.chars} characters) read after ${diag.lastPage.readMs} ms` : 'none this session'}`,
      `Lookups (last ${look.length}): ${look.length ? `median ${sorted[Math.floor(sorted.length / 2)]} ms, slowest ${sorted[sorted.length - 1]} ms` : 'none this session'}`,
      `New words: ${diag.lastNewWords.ms ? `${diag.lastNewWords.chars} characters checked in ${diag.lastNewWords.ms} ms` : 'not used this session'}`,
      nav.userAgent,
    ];
    setText(lines.join('\n'));
  };
  return (
    <div class="field" data-testid="diagnostics">
      <span>Diagnostics</span>
      <p class="muted small">What the app uses and how long things took this session. Read a page and tap a few words first for the timings.</p>
      <div class="row wrap">
        <button class="button" onClick={collect} data-testid="diagnostics-show">{text ? 'Refresh' : 'Show'}</button>
        {text && <button class="button" onClick={() => navigator.clipboard?.writeText(text).then(() => showToast('Copied', 'ok'), () => showToast('Could not copy', 'error'))}>Copy</button>}
      </div>
      {text && <pre class="diag" data-testid="diagnostics-text">{text}</pre>}
    </div>
  );
}
