import { useEffect, useState } from 'preact/hooks';
import { openSavedScan, removeSavedScan, saveCurrentScan } from '../scanActions';
import { savedOpen, savedScans, refreshSavedScans, scan, showToast } from '../store';

export const fmtSize = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} kB`);

/**
 * Scans kept on this device, most recently opened first: open one (nothing is read again),
 * delete one, or save the scan that is open. Shown as a sheet over the reader, or inline.
 */
export function SavedScans({ inline }: { inline?: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => { void refreshSavedScans(); }, []);
  useEffect(() => {
    if (inline) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') savedOpen.value = false; };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [inline]);
  const list = savedScans.value;
  const cur = scan.value;
  const isSaved = !!cur && list.some((x) => x.id === cur.ref);
  const total = list.reduce((n, x) => n + x.size, 0);
  const close = () => (savedOpen.value = false);

  const run = async (key: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    try {
      await fn();
      if (done) showToast(done, 'ok');
    } catch (e) {
      showToast(String((e as Error).message ?? e), 'error');
    } finally {
      setBusy(null);
    }
  };

  const body = (
    <div class="saved" data-testid="saved-scans">
      <div class="sheet-head">
        <h2>Saved scans</h2>
        {!inline && <button class="icon-button small" onClick={close} aria-label="Close">✕</button>}
      </div>
      <p class="muted small" data-testid="saved-total">{list.length ? `${list.length} · ${fmtSize(total)} on this device` : 'None yet'}</p>
      {cur && (
        <button class="button primary" disabled={busy !== null} onClick={() => run('save', saveCurrentScan, 'Saved')} data-testid="save-scan">
          {busy === 'save' ? 'Saving…' : isSaved ? 'Save again (update)' : 'Save this scan'}
        </button>
      )}
      <ul class="saved-list">
        {list.map((x) => (
          <li key={x.id} class={cur?.ref === x.id ? 'current' : ''}>
            {x.thumb ? <img src={x.thumb} alt="" class="saved-thumb" /> : <span class="saved-thumb text" lang="ja">{(x.text ?? '').slice(0, 8)}</span>}
            <div class="saved-body">
              <div class="saved-name">{x.name}</div>
              <div class="muted small">
                {new Date(x.opened).toLocaleDateString()} · {fmtSize(x.size)}
                {x.kind === 'pdf' && ` · p.${x.page}/${x.pageCount}`}
              </div>
              <div class="row">
                <button class="button small" disabled={busy !== null} onClick={() => run(x.id, async () => { await openSavedScan(x.id); close(); })} data-testid="saved-open">
                  {busy === x.id ? 'Opening…' : 'Open'}
                </button>
                <button class="button small danger" disabled={busy !== null} onClick={() => confirm(`Delete “${x.name}”?`) && run(x.id, () => removeSavedScan(x.id))} data-testid="saved-delete">
                  Delete
                </button>
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
  if (inline) return body;
  return (
    <div class="sheet-backdrop" onClick={(e) => e.target === e.currentTarget && close()}>
      <div class="sheet">{body}</div>
    </div>
  );
}
