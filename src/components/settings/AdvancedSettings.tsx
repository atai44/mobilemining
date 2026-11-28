import { useEffect, useState } from 'preact/hooks';
import { headwordStatus, rebuildHeadwords, refreshDictionaries, resetHeadwords } from '../../dictionaries';
import { cleanDictionaryStorage } from '../../lib/yomitan/importer';
import { settings, showToast, updateSettings } from '../../store';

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
    </section>
  );
}
