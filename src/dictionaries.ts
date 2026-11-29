// App-level dictionary wiring: which dictionaries are installed/enabled, in what order, and the
// lookup function the reader uses.
import { signal } from '@preact/signals';
import { entriesById, getMeta, installCedict, installDictionaries, lookupKeys, lookupZh, openDb, setMeta, type InstallProgress } from './lib/db';
import { dictionaryHeadwords, importYomitanDictionary } from './lib/yomitan/importer';
import { BUILTIN_DICT, entryResults, findAround, findTerms, type TermResult } from './lib/lookup';
import { BUILTIN_CEDICT, BUILTIN_JMDICT, switchLanguage, syncDictionaryList, type Language } from './lib/settings';
import { findTermsZh } from './lib/zh';
import { applyDictionaryStyles, cachedDictionaries, invalidateDictionaryCache, lookupTermMeta, lookupYTerms } from './lib/yomitan/query';
import type { DictionaryRecord } from './lib/yomitan/types';
import { compilePattern, parseKanjiParts, searchHeadwords, type KanjiParts } from './lib/pattern';
import { dicts, refreshDicts, settings, updateSettings } from './store';

export const installedDictionaries = signal<DictionaryRecord[]>([]);

export async function refreshDictionaries() {
  invalidateDictionaryCache();
  const list = await cachedDictionaries();
  installedDictionaries.value = list;
  const synced = syncDictionaryList(settings.value.dictionaries, list.map((d) => d.title), settings.value.language);
  if (JSON.stringify(synced) !== JSON.stringify(settings.value.dictionaries)) updateSettings((s) => (s.dictionaries = synced));
  await applyDictionaryStyles();
}

export function enabledDictionaries(): Set<string> {
  return new Set(settings.value.dictionaries.filter((d) => d.enabled).map((d) => d.name));
}

/** The word under a tap: where it starts (which can be before the tapped character) and its entries. */
export function lookupAround(text: string[], index: number, forward?: TermResult[]): Promise<{ index: number; results: TermResult[] }> {
  return findAround(text, index, (i) => lookupAt(text, i), !settings.value.display.hardLineBreaks, 4, forward);
}

/** Occurrence-based frequency dictionaries (higher number = more common). */
export function occurrenceFreqDicts(): Set<string> {
  return new Set(installedDictionaries.value.filter((d) => d.frequencyMode === 'occurrence-based').map((d) => d.title));
}

export async function lookupAt(text: string[], index: number): Promise<TermResult[]> {
  const enabled = enabledDictionaries();
  const imported = new Set(installedDictionaries.value.map((d) => d.title).filter((t) => enabled.has(t)));
  const common = {
    yomitan: imported.size ? (keys: string[]) => lookupYTerms(keys, imported) : undefined,
    meta: imported.size ? (exprs: string[]) => lookupTermMeta(exprs, imported) : undefined,
    occurrenceFreqDicts: occurrenceFreqDicts(),
    crossLineBreaks: !settings.value.display.hardLineBreaks,
  };
  if (settings.value.language === 'zh') {
    return findTermsZh(text, index, { ...common, builtinZh: enabled.has(BUILTIN_CEDICT) ? lookupZh : null, dictOrder: settings.value.dictionaries.map((d) => d.name), taiwan: settings.value.zh.taiwan });
  }
  const order = settings.value.dictionaries.map((d) => (d.name === BUILTIN_JMDICT ? BUILTIN_DICT : d.name));
  return findTerms(text, index, { ...common, builtin: enabled.has(BUILTIN_JMDICT) ? lookupKeys : null, dictOrder: order });
}

/** Switches the language being read, bringing its own dictionaries and Anki target with it. */
export function setLanguage(to: Language) {
  updateSettings((s) => switchLanguage(s, to, installedDictionaries.value.map((d) => d.title)));
}

const BASE = new URL(import.meta.env.BASE_URL, location.href).href;
/** Dictionaries shipped with the app besides JMdict: each is installed once, so deleting one sticks. */
const EXTRAS = [
  { file: 'pitch.zip', key: 'mobilemining.pitchOffered', label: 'Pitch accents' },
  { file: 'freq.zip', key: 'mobilemining.freqOffered', label: 'Frequency' },
];

/**
 * Everything a new user needs to look words up, in one go: JMdict and KANJIDIC2, then the bundled
 * pitch accent and frequency dictionaries.
 */
export async function installStarterDictionaries(onProgress: InstallProgress): Promise<void> {
  if (settings.value.language === 'zh') {
    if (!dicts.value?.cedict) { await installCedict(BASE, onProgress); await refreshDicts(); }
    return;
  }
  if (!dicts.value?.jmdict) {
    await installDictionaries(BASE, onProgress);
    await refreshDicts();
  }
  for (const x of EXTRAS) {
    let offered = false;
    try { offered = !!localStorage.getItem(x.key); } catch { /* ignore */ }
    if (offered) continue;
    try {
      const res = await fetch(BASE + 'dict/' + x.file, { cache: 'no-cache' });
      if (!res.ok) continue; // not shipped with this build
      await importYomitanDictionary(await res.blob(), (stage, done, total) => onProgress(`${x.label}: ${stage}`, done, total));
      try { localStorage.setItem(x.key, '1'); } catch { /* ignore */ }
      await refreshDictionaries();
    } catch (e) {
      console.warn(x.file, e); // an extra: lookups work without it
    }
  }
}

// --- Pattern search (wildcards, kanji by parts) -------------------------------------------------

const HEADWORDS_KEY = 'headwords';
const fetchDict = async (file: string) => {
  const res = await fetch(BASE + 'dict/' + file);
  if (!res.ok) throw new Error(`Pattern search data is missing (${file})`);
  return res;
};

let patternData: Promise<{ parts: KanjiParts; headwords: string }> | null = null;
/**
 * The data pattern search runs on, loaded the first time it is used and kept in memory. The
 * word list is the user's own (built from their dictionaries in Settings) when there is one.
 */
function loadPatternData() {
  patternData ??= (async () => {
    const own = await getMeta<string>(HEADWORDS_KEY).catch(() => undefined);
    const [parts, headwords] = await Promise.all([fetchDict('kanji-parts.json').then((r) => r.json()), own ?? fetchDict('headwords.txt').then((r) => r.text())]);
    return { parts: parseKanjiParts(parts), headwords };
  })();
  patternData.catch(() => { patternData = null; });
  return patternData;
}

/** How many words pattern search covers, and whether the list was built from the user's dictionaries. */
export async function headwordStatus(): Promise<{ own: boolean; count: number | null }> {
  const own = await getMeta<string>(HEADWORDS_KEY).catch(() => undefined);
  return { own: !!own, count: own ? own.split('\n').length : null };
}

/**
 * Builds the word list for pattern search: the built-in list (commonest first), then the
 * headwords and readings that only the switched-on imported dictionaries have.
 */
export async function rebuildHeadwords(onProgress: (label: string) => void): Promise<number> {
  const base = (await fetchDict('headwords.txt').then((r) => r.text())).split('\n');
  const seen = new Set(base);
  const extra: string[] = [];
  // Only the dictionaries that are switched on, in the order they are listed.
  const enabled = enabledDictionaries();
  const mine = settings.value.dictionaries.map((d) => installedDictionaries.value.find((x) => x.title === d.name)).filter((d): d is DictionaryRecord => !!d && enabled.has(d.title) && d.counts.terms > 0);
  for (const d of mine) {
    onProgress(d.title);
    const text = await dictionaryHeadwords(d.title, (done, total) => onProgress(`${d.title} ${Math.round((done / Math.max(1, total)) * 100)}%`));
    for (const w of text.split('\n')) if (w && !seen.has(w)) { seen.add(w); extra.push(w); }
  }
  extra.sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
  await setMeta(HEADWORDS_KEY, [...base, ...extra].join('\n'));
  patternData = null;
  return base.length + extra.length;
}

/** Goes back to the built-in word list. */
export async function resetHeadwords(): Promise<void> {
  await setMeta(HEADWORDS_KEY, '');
  patternData = null;
}

/** Headwords of the built-in dictionary matching a pattern (see lib/pattern.ts), commonest first. */
export async function patternSearch(query: string, limit = 200): Promise<{ matches: string[]; more: boolean }> {
  const data = await loadPatternData();
  return searchHeadwords(compilePattern(query, data.parts), data.headwords, limit);
}

// --- Searching in English ----------------------------------------------------------------------

let englishText: Promise<string> | null = null;
/**
 * Entries of the built-in dictionary whose definitions contain the English word(s), best first:
 * the word as a whole definition ("to eat" for eat) before it inside a longer one, common
 * words before rare ones. The definitions are searched as plain text, loaded on first use.
 */
export async function englishSearch(query: string, limit = 30): Promise<TermResult[]> {
  const q = query.trim().toLowerCase().replace(/\s+/g, ' ');
  if (q.length < 2) return [];
  englishText ??= fetchDict('english.txt').then((r) => r.text());
  englishText.catch(() => { englishText = null; });
  const text = await englishText;
  const re = new RegExp(`(?<![a-z])${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z])`, 'gi');
  const hits: { id: number; score: number }[] = [];
  let lastLine = -1;
  for (let m = re.exec(text), order = 0; m && hits.length < 600; m = re.exec(text)) {
    const start = text.lastIndexOf('\n', m.index) + 1;
    if (start === lastLine) continue;
    lastLine = start;
    let end = text.indexOf('\n', m.index);
    if (end < 0) end = text.length;
    const tab = text.indexOf('\t', start);
    let best = 0;
    text.slice(tab + 1, end).toLowerCase().split(' | ').forEach((sense, si) => {
      for (const gloss of sense.split('; ')) {
        const g = gloss.replace(/\s*\([^)]*\)/g, '').trim();
        const s = g === q || g === `to ${q}` || g === `a ${q}` || g === `the ${q}` ? 100 : g.startsWith(`${q} `) || g.endsWith(` ${q}`) ? 45 : g.includes(q) ? 20 : 0;
        best = Math.max(best, s - Math.min(si, 5) * 6);
      }
    });
    // The file is in order of how common entries are: earlier lines win ties.
    hits.push({ id: Number(text.slice(start, tab)), score: best * 1000 - order++ });
    re.lastIndex = end;
  }
  hits.sort((a, b) => b.score - a.score);
  return entryResults(await entriesById(hits.slice(0, limit).map((h) => h.id)));
}
