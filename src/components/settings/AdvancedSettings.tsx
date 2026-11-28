import { useEffect, useState } from 'preact/hooks';
import { headwordStatus, rebuildHeadwords, resetHeadwords } from '../../dictionaries';
import { showToast } from '../../store';

/** Settings few people need. */
export function AdvancedSettings() {
  const [status, setStatus] = useState<{ own: boolean; count: number | null } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const refresh = () => headwordStatus().then(setStatus, () => setStatus(null));
  useEffect(() => { void refresh(); }, []);

  const rebuild = async () => {
    setBusy('Reading dictionaries…');
    try {
      const n = await rebuildHeadwords((found) => setBusy(`${found.toLocaleString()} more words…`));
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
        <span>Pattern search word list</span>
        <p class="muted small">
          Searches such as <code>*通*</code> or <code>&lt;氵&gt;</code> look through {status?.own ? `your dictionaries (${status.count?.toLocaleString()} words)` : 'the built-in dictionary'}.
          Rebuild after adding or removing dictionaries.
        </p>
        <div class="row wrap">
          <button class="button" disabled={busy !== null} onClick={rebuild} data-testid="rebuild-headwords">{busy ?? 'Rebuild from my dictionaries'}</button>
          {status?.own && <button class="button" disabled={busy !== null} onClick={async () => { await resetHeadwords(); void refresh(); }}>Use built-in</button>}
        </div>
      </div>
    </section>
  );
}
