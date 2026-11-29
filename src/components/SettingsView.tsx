import { settings, updateSettings, ocrState, textLang } from '../store';
import type { FuriganaMode } from '../lib/settings';
import { Toggle } from './ui';
import { quoteOfTheDay } from '../lib/quotes';
import { setLanguage } from '../dictionaries';
import { AnkiSettings } from './settings/AnkiSettings';
import { DictionarySettings } from './settings/DictionarySettings';
import { BackupSettings } from './settings/BackupSettings';
import { AdvancedSettings } from './settings/AdvancedSettings';

export function SettingsView() {
  const st = settings.value;
  const quote = quoteOfTheDay();
  return (
    <div class="page settings">
      <header class="page-header"><h1>Settings</h1></header>
      <section class="card">
        <h2>Language</h2>
        <p class="muted small">Each language keeps its own dictionaries, Anki deck and note type.</p>
        <div class="segmented" data-testid="language">
          <button class={st.language === 'ja' ? 'active' : ''} onClick={() => setLanguage('ja')}>日本語</button>
          <button class={st.language === 'zh' ? 'active' : ''} onClick={() => setLanguage('zh')}>中文</button>
        </div>
        {st.language === 'zh' && <Toggle label="Taiwan readings first (臺灣)" checked={st.zh.taiwan} onChange={(v) => updateSettings((s) => (s.zh.taiwan = v))} testid="zh-taiwan" />}
      </section>
      <AnkiSettings />

      <section class="card">
        <h2>OCR</h2>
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
            <span class="sample-source">{quote.author}『{quote.work}』</span>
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

