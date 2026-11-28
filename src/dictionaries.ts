// App-level dictionary wiring: which dictionaries are installed/enabled, in what order, and the
// lookup function the reader uses.
import { signal } from '@preact/signals';
import { installDictionaries, lookupKeys, type InstallProgress } from './lib/db';
import { importYomitanDictionary } from './lib/yomitan/importer';
import { BUILTIN_DICT, findTerms, type TermResult } from './lib/lookup';
import { BUILTIN_JMDICT, syncDictionaryList } from './lib/settings';
import { applyDictionaryStyles, cachedDictionaries, invalidateDictionaryCache, lookupTermMeta, lookupYTerms } from './lib/yomitan/query';
import type { DictionaryRecord } from './lib/yomitan/types';
import { compilePattern, parseKanjiParts, searchHeadwords, type KanjiParts } from './lib/pattern';
import { dicts, refreshDicts, settings, updateSettings } from './store';

export const installedDictionaries = signal<DictionaryRecord[]>([]);

export async function refreshDictionaries() {
  invalidateDictionaryCache();
  const list = await cachedDictionaries();
  installedDictionaries.value = list;
  const synced = syncDictionaryList(settings.value.dictionaries, list.map((d) => d.title));
  if (JSON.stringify(synced) !== JSON.stringify(settings.value.dictionaries)) updateSettings((s) => (s.dictionaries = synced));
  await applyDictionaryStyles();
}

export function enabledDictionaries(): Set<string> {
  return new Set(settings.value.dictionaries.filter((d) => d.enabled).map((d) => d.name));
}

/** Occurrence-based frequency dictionaries (higher number = more common). */
export function occurrenceFreqDicts(): Set<string> {
  return new Set(installedDictionaries.value.filter((d) => d.frequencyMode === 'occurrence-based').map((d) => d.title));
}

export async function lookupAt(text: string[], index: number): Promise<TermResult[]> {
  const enabled = enabledDictionaries();
  const imported = new Set(installedDictionaries.value.map((d) => d.title).filter((t) => enabled.has(t)));
  const order = settings.value.dictionaries.map((d) => (d.name === BUILTIN_JMDICT ? BUILTIN_DICT : d.name));
  return findTerms(text, index, {
    builtin: enabled.has(BUILTIN_JMDICT) ? lookupKeys : null,
    yomitan: imported.size ? (keys) => lookupYTerms(keys, imported) : undefined,
    meta: imported.size ? (exprs) => lookupTermMeta(exprs, imported) : undefined,
    dictOrder: order,
    occurrenceFreqDicts: occurrenceFreqDicts(),
    crossLineBreaks: !settings.value.display.hardLineBreaks,
  });
}

const BASE = new URL(import.meta.env.BASE_URL, location.href).href;
const PITCH_KEY = 'mobilemining.pitchOffered';

/**
 * Everything a new user needs to look words up, in one go: JMdict and KANJIDIC2, then the bundled
 * pitch accent dictionary. The pitch dictionary is only ever installed once, so deleting it sticks.
 */
export async function installStarterDictionaries(onProgress: InstallProgress): Promise<void> {
  if (!dicts.value?.jmdict) {
    await installDictionaries(BASE, onProgress);
    await refreshDicts();
  }
  let offered = false;
  try { offered = !!localStorage.getItem(PITCH_KEY); } catch { /* ignore */ }
  if (offered) return;
  try {
    const res = await fetch(BASE + 'dict/pitch.zip', { cache: 'no-cache' });
    if (!res.ok) return; // not shipped with this build
    await importYomitanDictionary(await res.blob(), (stage, done, total) => onProgress(`Pitch accents: ${stage}`, done, total));
    try { localStorage.setItem(PITCH_KEY, '1'); } catch { /* ignore */ }
    await refreshDictionaries();
  } catch (e) {
    console.warn('pitch dictionary', e); // an extra: lookups work without it
  }
}

// --- Pattern search (wildcards, kanji by parts) -------------------------------------------------

let patternData: Promise<{ parts: KanjiParts; headwords: string }> | null = null;
/** The data pattern search runs on, fetched the first time it is used and kept in memory. */
function loadPatternData() {
  patternData ??= (async () => {
    const get = async (file: string) => {
      const res = await fetch(BASE + 'dict/' + file);
      if (!res.ok) throw new Error(`Pattern search data is missing (${file})`);
      return res;
    };
    const [parts, headwords] = await Promise.all([get('kanji-parts.json').then((r) => r.json()), get('headwords.txt').then((r) => r.text())]);
    return { parts: parseKanjiParts(parts), headwords };
  })();
  patternData.catch(() => { patternData = null; });
  return patternData;
}

/** Headwords of the built-in dictionary matching a pattern (see lib/pattern.ts), commonest first. */
export async function patternSearch(query: string, limit = 200): Promise<{ matches: string[]; more: boolean }> {
  const data = await loadPatternData();
  return searchHeadwords(compilePattern(query, data.parts), data.headwords, limit);
}
