import { useEffect, useRef, useState } from 'preact/hooks';
import { saveFile } from '../lib/native';
import { exportSavedScan, openSavedScan, removeSavedScan, saveCurrentScan, SCAN_EXT } from '../scanActions';
import { savedOpen, savedScans, refreshSavedScans, scan, showToast, textLang } from '../store';

export const fmtSize = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} kB`);

/**
 * Scans kept on this device, most recently opened first: open one (nothing is read again),
 * delete one, or save the scan that is open. Shown as a sheet over the reader, or inline.
 */
export function SavedScans({ inline }: { inline?: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [name, setName] = useState('');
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
        <form class="save-row" onSubmit={(e) => { e.preventDefault(); void run('save', () => saveCurrentScan(name), 'Saved'); }}>
          {/* A name is optional: without one the file's name (or the date) is used */}
          <input value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} placeholder={list.find((x) => x.id === cur.ref)?.name || cur.source || 'Name (optional)'} aria-label="Name" data-testid="save-name" />
          <button class="button primary" type="submit" disabled={busy !== null} data-testid="save-scan">
            {busy === 'save' ? 'Saving…' : isSaved ? 'Update' : 'Save'}
          </button>
        </form>
      )}
      <ul class="saved-list">
        {list.map((x) => (
          <li key={x.id} class={cur?.ref === x.id ? 'current' : ''}>
            {x.thumb ? <img src={x.thumb} alt="" class="saved-thumb" /> : <span class="saved-thumb text" lang={textLang()}>{(x.text ?? '').slice(0, 8)}</span>}
            <div class="saved-body">
              <div class="saved-name">{x.name}</div>
              <div class="muted small">
                {new Date(x.opened).toLocaleDateString()} · {fmtSize(x.size)}
                {x.pageCount > 1 && ` · p.${x.page}/${x.pageCount}`}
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

/**
 * The saved scans on the start screen: one line each. A tap opens it; a long press (or right
 * click) offers the rest: open, export as a file, delete.
 */
export function SavedStrip() {
  const [busy, setBusy] = useState<string | null>(null);
  const [menu, setMenu] = useState<string | null>(null);
  const press = useRef<{ timer: ReturnType<typeof setTimeout> | null; fired: boolean }>({ timer: null, fired: false });
  useEffect(() => { void refreshSavedScans(); }, []);
  const list = savedScans.value;
  if (!list.length) return null;
  const run = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id);
    try { await fn(); } catch (e) { showToast(String((e as Error).message ?? e), 'error'); } finally { setBusy(null); }
  };
  const open = (id: string) => run(id, () => openSavedScan(id));
  const start = (id: string) => { press.current.fired = false; press.current.timer = setTimeout(() => { press.current.fired = true; setMenu(id); }, 550); };
  const cancel = () => { if (press.current.timer) clearTimeout(press.current.timer); press.current.timer = null; };
  const chosen = list.find((x) => x.id === menu);
  return (
    <>
      <ul class="saved-strip" data-testid="saved-strip">
        {list.map((x) => (
          <li key={x.id}>
            <button
              disabled={busy !== null} data-testid="saved-row"
              onPointerDown={() => start(x.id)} onPointerUp={cancel} onPointerLeave={cancel} onPointerCancel={cancel}
              onContextMenu={(e) => { e.preventDefault(); cancel(); press.current.fired = true; setMenu(x.id); }}
              onClick={() => { if (press.current.fired) { press.current.fired = false; return; } void open(x.id); }}
            >
              {x.thumb ? <img src={x.thumb} alt="" draggable={false} /> : <span class="thumb" lang={textLang()}>{(x.text ?? '').slice(0, 2)}</span>}
              <span class="name">{x.name}</span>
              <span class="muted small">{busy === x.id ? '…' : x.pageCount > 1 ? `p.${x.page}/${x.pageCount}` : new Date(x.opened).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}</span>
            </button>
          </li>
        ))}
      </ul>
      {chosen && (
        <div class="sheet-backdrop" onClick={(e) => e.target === e.currentTarget && setMenu(null)}>
          <div class="sheet scan-menu" data-testid="scan-menu">
            <div class="sheet-head"><h2>{chosen.name}</h2></div>
            <p class="muted small">{fmtSize(chosen.size)}{chosen.pageCount > 1 ? ` · ${chosen.readPages?.length ?? 0}/${chosen.pageCount} pages read` : ''}</p>
            <button class="button" onClick={() => { setMenu(null); void open(chosen.id); }} data-testid="menu-open">Open</button>
            <button class="button" onClick={() => { setMenu(null); void run(chosen.id, async () => { const f = await exportSavedScan(chosen.id); await saveFile(f.blob, f.name); }); }} data-testid="menu-export">Export as a file ({SCAN_EXT})</button>
            <button class="button danger" onClick={() => { if (confirm(`Delete “${chosen.name}”?`)) { setMenu(null); void run(chosen.id, () => removeSavedScan(chosen.id)); } }} data-testid="menu-delete">Delete</button>
            <button class="button link" onClick={() => setMenu(null)}>Cancel</button>
          </div>
        </div>
      )}
    </>
  );
}
