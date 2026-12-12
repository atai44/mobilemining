import { settings, updateSettings, ocrState, textLang } from '../store';
import type { FuriganaMode } from '../lib/settings';
import { Toggle } from './ui';
import { ownQuoteOfTheDay, quoteOfTheDay, type Quote } from '../lib/quotes';
import { listNotes } from '../lib/db';
import { createProfile, removeProfile, setProfile } from '../dictionaries';
import { useEffect, useState } from 'preact/hooks';
import type { Language } from '../lib/settings';
import { showToast } from '../store';
import { AnkiSettings } from './settings/AnkiSettings';
import { DictionarySettings } from './settings/DictionarySettings';
import { BackupSettings } from './settings/BackupSettings';
import { AdvancedSettings } from './settings/AdvancedSettings';

export function SettingsView() {
  const st = settings.value;
  const zh = settings.value.language === 'zh';
  // The sample text is a sentence from the user's own cards when there is one that fits,
  // otherwise the opening line of a classic.
  const [own, setOwn] = useState<Quote | null>(null);
  const profile = settings.value.profile;
  useEffect(() => {
    let gone = false;
    setOwn(null);
    listNotes().then((notes) => {
      if (gone) return;
      const mine = notes.filter((n) => (n.profile ?? 'ja') === profile).map((n) => ({ sentence: n.fields.sentence, expression: n.fields.expression }));
      setOwn(ownQuoteOfTheDay(mine));
    }).catch(() => {});
    return () => { gone = true; };
  }, [profile]);
  const quote = own ?? quoteOfTheDay(new Date(), zh ? 'zh' : 'ja');
  return (
    <div class="page settings">
      <header class="page-header"><h1>Settings</h1></header>
      <ProfileSettings />
      <AnkiSettings />

      <section class="card">
        <h2>OCR</h2>
        <div class="field">
          <span>Speed</span>
          <div class="segmented" data-testid="speed">
            {(['normal', 'fast'] as const).map((t) => (
              <button key={t} class={st.speed === t ? 'active' : ''} onClick={() => updateSettings((s) => (s.speed = t))}>{t === 'normal' ? 'Normal' : 'Fast'}</button>
            ))}
          </div>
          {st.speed === 'fast' && <small class="muted">Uses more battery</small>}
        </div>
        <label class="field">
          <span>Engine</span>
          <select value={st.ocr.engine} onChange={(e) => updateSettings((s) => (s.ocr.engine = (e.target as HTMLSelectElement).value as 'local' | 'cloud'))}>
            <option value="local">On-device</option>
            <option value="cloud">Google Cloud Vision</option>
          </select>
        </label>
        {st.ocr.engine === 'cloud' && (
          <label class="field">
            <span>API key</span>
            <input type="password" value={st.ocr.cloudApiKey} onInput={(e) => updateSettings((s) => (s.ocr.cloudApiKey = (e.target as HTMLInputElement).value))} />
            <small class="muted">Images are sent to Google</small>
          </label>
        )}
        <label class="field">
          <span>Direction</span>
          <select value={st.ocr.orientation} onChange={(e) => updateSettings((s) => (s.ocr.orientation = (e.target as HTMLSelectElement).value as never))}>
            <option value="auto">Auto</option>
            <option value="horizontal">横書き</option>
            <option value="vertical">縦書き</option>
          </select>
        </label>
        <Toggle label="Auto-rotate" checked={st.ocr.autoRotate} onChange={(v) => updateSettings((s) => (s.ocr.autoRotate = v))} />
        <label class="field">
          <span>Resolution</span>
          {/* A list, not a slider: a finger passing over a slider while scrolling changes it */}
          <select value={st.ocr.detMaxSide} onChange={(e) => updateSettings((s) => (s.ocr.detMaxSide = Number((e.target as HTMLSelectElement).value)))} data-testid="ocr-resolution">
            {[...new Set([960, 1280, 1536, 1920, 2240, 2560, st.ocr.detMaxSide])].sort((a, b) => a - b).map((n) => (
              <option key={n} value={n}>{n}px{n === 1536 ? ' (standard)' : n < 1536 ? ' · faster' : ' · small text'}</option>
            ))}
          </select>
        </label>
        {ocrState.value.state === 'error' && <p class="error small">{ocrState.value.message}</p>}
      </section>

      <section class="card">
        <h2>Reading</h2>
        <div class="field">
          <span>Theme</span>
          <div class="segmented" data-testid="theme">
            {(['auto', 'light', 'dark'] as const).map((t) => (
              <button key={t} class={st.display.theme === t ? 'active' : ''} onClick={() => updateSettings((s) => (s.display.theme = t))}>{t === 'auto' ? 'Auto' : t === 'light' ? 'Light' : 'Dark'}</button>
            ))}
          </div>
        </div>
        <div class="field">
          <span>Text size</span>
          {/* Steps, not a slider: a finger passing over a slider while scrolling changes it */}
          <div class="row">
            <button class="button" onClick={() => updateSettings((s) => (s.display.fontSize = Math.max(14, s.display.fontSize - 1)))} aria-label="Smaller text" data-testid="font-smaller">−</button>
            <span class="font-size" data-testid="font-size">{st.display.fontSize}px</span>
            <button class="button" onClick={() => updateSettings((s) => (s.display.fontSize = Math.min(40, s.display.fontSize + 1)))} aria-label="Larger text" data-testid="font-larger">+</button>
          </div>
          <p class="sample-text" lang={textLang()} style={{ fontSize: `${st.display.fontSize}px` }} data-testid="sample-text">
            {quote.text}
            <span class="sample-source">{own ? (own.work ? `Your card: ${own.work}` : 'Your card') : `${quote.author}${zh ? `《${quote.work}》` : `『${quote.work}』`}`}</span>
          </p>
        </div>
        <Toggle label="縦書き text" checked={st.display.vertical} onChange={(v) => updateSettings((s) => (s.display.vertical = v))} />
        <Toggle label="Underline unsure characters" checked={st.display.highlightLowConfidence} onChange={(v) => updateSettings((s) => (s.display.highlightLowConfidence = v))} />
        <Toggle label="Line break ends sentence" checked={st.display.hardLineBreaks} onChange={(v) => updateSettings((s) => (s.display.hardLineBreaks = v))} />
        <label class="field">
          <span>Furigana</span>
          <select value={st.display.furigana} onChange={(e) => updateSettings((s) => (s.display.furigana = (e.target as HTMLSelectElement).value as FuriganaMode))} data-testid="furigana-mode">
            <option value="ruby">Ruby</option>
            <option value="remove">Remove</option>
            <option value="keep">Separate lines</option>
          </select>
        </label>
      </section>

      <DictionarySettings />

      <BackupSettings />

      <AdvancedSettings />

      <section class="card about">
        <p class="small muted" data-testid="app-version">MobileMining {__APP_VERSION__}</p>
        <p class="small muted">
          <a href="https://www.edrdg.org/wiki/index.php/JMdict-EDICT_Dictionary_Project" target="_blank" rel="noreferrer">JMdict</a>,{' '}
          <a href="https://www.edrdg.org/wiki/index.php/KANJIDIC_Project" target="_blank" rel="noreferrer">KANJIDIC2</a> © EDRDG,{' '}
          <a href="https://www.edrdg.org/edrdg/licence.html" target="_blank" rel="noreferrer">CC BY-SA 4.0</a> ·{' '}
          <a href="https://github.com/PaddlePaddle/PaddleOCR" target="_blank" rel="noreferrer">PaddleOCR</a> (Apache-2.0) · Audio: JapanesePod101
        </p>
      </section>
    </div>
  );
}


/**
 * Profiles: each is a separate copy of the app's setup for one language, with its own
 * dictionaries, Anki deck and note type, mined cards, saved scans and known words.
 */
function ProfileSettings() {
  const st = settings.value;
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [language, setLanguage] = useState<Language>('zh');
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try { await fn(); } catch (e) { showToast(String((e as Error).message ?? e), 'error'); } finally { setBusy(false); }
  };
  return (
    <section class="card" data-testid="profiles">
      <h2>Profile</h2>
      <p class="muted small">A profile is its own copy of the app: dictionaries, Anki deck and note type, mined cards, saved scans.</p>
      <ul class="profile-list">
        {st.profileList.map((p) => (
          <li key={p.id} class={p.id === st.profile ? 'current' : ''}>
            <button class="profile-name" disabled={busy || p.id === st.profile} onClick={() => run(() => setProfile(p.id))} data-testid="profile-switch">
              {p.name} <span class="muted small">{p.language === 'zh' ? '中文' : '日本語'}{p.id === st.profile ? ' · in use' : ''}</span>
            </button>
            {p.id !== st.profile && (
              <button
                class="icon-button small danger" disabled={busy} aria-label={`Delete ${p.name}`} data-testid="profile-delete"
                onClick={() => confirm(`Delete the profile “${p.name}”? Its mined cards, saved scans and the dictionaries only it uses are deleted too. Cards already in Anki stay there.`) && run(() => removeProfile(p.id))}
              >✕</button>
            )}
          </li>
        ))}
      </ul>
      {adding ? (
        <form class="row wrap" onSubmit={(e) => { e.preventDefault(); void run(async () => { await createProfile(name, language); setAdding(false); setName(''); }); }}>
          <input class="grow" value={name} placeholder="Name" onInput={(e) => setName((e.target as HTMLInputElement).value)} aria-label="Profile name" data-testid="profile-name" />
          <select value={language} onChange={(e) => setLanguage((e.target as HTMLSelectElement).value as Language)} aria-label="Language" data-testid="profile-language">
            <option value="ja">日本語</option>
            <option value="zh">中文</option>
          </select>
          <button class="button primary" type="submit" disabled={busy} data-testid="profile-create">Add</button>
          <button class="button" type="button" onClick={() => setAdding(false)}>Cancel</button>
        </form>
      ) : (
        <button class="button" onClick={() => setAdding(true)} data-testid="profile-add">Add a profile…</button>
      )}
      {st.language === 'zh' && <Toggle label="Taiwan readings first (臺灣)" checked={st.zh.taiwan} onChange={(v) => updateSettings((s) => (s.zh.taiwan = v))} testid="zh-taiwan" />}
    </section>
  );
}
