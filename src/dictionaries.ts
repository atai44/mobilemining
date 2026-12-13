// App-level dictionary wiring: which dictionaries are installed/enabled, in what order, and the
// lookup function the reader uses.
import { signal } from '@preact/signals';
import { isNative } from './lib/native';
import { listScans, listNotes, deleteScan, deleteNote, entriesById, getMeta, installCedict, installDictionaries, lookupKeys, lookupPrefix, CEDICT_V, lookupZh, lookupZhPinyin, openDb, removeBuiltin, prefixesAlive, setMeta, zhEntriesById, type Entry, type InstallProgress } from './lib/db';
import { deleteDictionary, dictionaryHeadwords, importYomitanDictionary } from './lib/yomitan/importer';
import { BUILTIN_DICT, entryResults, findAround, findTerms, type TermResult } from './lib/lookup';
import { BUILTIN_CEDICT, BUILTIN_JMDICT, BUILTIN_KANJIDIC, addProfile, deleteProfile, dictionariesElsewhere, switchProfile, syncDictionaryList, type Language } from './lib/settings';
import { findTermsZh, pinyin, zhEntryResults } from './lib/zh';
import { applyDictionaryStyles, cachedDictionaries, invalidateDictionaryCache, lookupTermMeta, lookupYTerms } from './lib/yomitan/query';
import type { DictionaryRecord } from './lib/yomitan/types';
import { compilePattern, parseKanjiParts, searchHeadwords, type KanjiParts } from './lib/pattern';
import { dicts, refreshDicts, refreshSavedScans, settings, updateSettings } from './store';

export const installedDictionaries = signal<DictionaryRecord[]>([]);

export async function refreshDictionaries() {
  invalidateDictionaryCache();
  forgetLookups();
  const list = await cachedDictionaries();
  installedDictionaries.value = list;
  const synced = syncDictionaryList(settings.value.dictionaries, list.map((d) => d.title), settings.value.language, dictionariesElsewhere(settings.value));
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

// Dictionary answers are remembered by key for as long as the same dictionaries are in use: the
// short words and endings that every lookup asks about ("は", "の", "した"…) are then fetched from
// storage once, not at every tap and every position of a page being checked for new words.
type Batch<V> = (keys: string[]) => Promise<Map<string, V[]>>;
const memo = { sig: '', maps: new Map<string, Map<string, unknown[] | null>>(), dead: new Map<string, Set<string>>(), live: new Map<string, Set<string>>() };
export function forgetLookups() { memo.sig = ''; memo.maps.clear(); memo.dead.clear(); memo.live.clear(); }
const setOf = (m: Map<string, Set<string>>, name: string) => { let s = m.get(name); if (!s) { s = new Set(); m.set(name, s); } return s; };
/**
 * `alive` tells which beginnings occur in the dictionary at all. A lookup asks for every length
 * of text from a position (up to 20 characters, each with its uninflected forms), and nearly
 * all the long ones can be ruled out by their first few characters without being asked for.
 */
function remembered<V>(name: string, fetch: Batch<V>, alive?: (prefixes: string[]) => Promise<Set<string>>): Batch<V> {
  return async (keys) => {
    let map = memo.maps.get(name) as Map<string, V[] | null> | undefined;
    if (!map) { map = new Map(); memo.maps.set(name, map as Map<string, unknown[] | null>); }
    const sig = memo.sig;
    let missing = keys.filter((k) => !map!.has(k));
    if (alive && missing.length > 4) {
      const dead = setOf(memo.dead, name), live = setOf(memo.live, name);
      for (const n of [3, 6]) {
        const ask = new Set<string>();
        for (const k of missing) if (k.length > n) { const p = k.slice(0, n); if (!dead.has(p) && !live.has(p)) ask.add(p); }
        if (ask.size) {
          const ok = await alive([...ask]);
          if (memo.sig !== sig) break;
          if (dead.size > 200000) dead.clear();
          if (live.size > 200000) live.clear();
          for (const p of ask) (ok.has(p) ? live : dead).add(p);
        }
        missing = missing.filter((k) => !(k.length > n && dead.has(k.slice(0, n)) && (map!.set(k, null), true)));
      }
    }
    if (missing.length) {
      const got = await fetch(missing);
      // (Answers that arrive after the dictionaries changed are used once, not kept.)
      if (memo.sig !== sig) { const out = new Map<string, V[]>(); for (const k of keys) { const v = got.get(k) ?? map.get(k); if (v) out.set(k, v); } return out; }
      if (map.size > 80000) map.clear();
      for (const k of missing) map.set(k, got.get(k) ?? null);
    }
    const out = new Map<string, V[]>();
    for (const k of keys) { const v = map.get(k); if (v) out.set(k, v); }
    return out;
  };
}
const aliveY = (p: string[]) => prefixesAlive('yterms', ['expression', 'reading'], p);
const aliveBuiltin = (p: string[]) => prefixesAlive('terms', ['keys'], p);
const aliveZh = (p: string[]) => prefixesAlive('zterms', ['keys'], p);

/** Changes whenever lookups could give different results: another profile, or other dictionaries in use. */
export function lookupSig(enabled = enabledDictionaries(), imported = new Set(installedDictionaries.value.map((d) => d.title).filter((t) => enabled.has(t)))): string {
  return `${settings.value.profile}|${dicts.value?.jmdict ? 1 : 0}${dicts.value?.cedict?.v ?? 0}|${[...enabled].sort().join('\u0001')}|${[...imported].sort().join('\u0001')}`;
}

export async function lookupAt(text: string[], index: number): Promise<TermResult[]> {
  const enabled = enabledDictionaries();
  const imported = new Set(installedDictionaries.value.map((d) => d.title).filter((t) => enabled.has(t)));
  const sig = lookupSig(enabled, imported);
  if (memo.sig !== sig) { forgetLookups(); memo.sig = sig; }
  const common = {
    yomitan: imported.size ? remembered('yomitan', (keys: string[]) => lookupYTerms(keys, imported), aliveY) : undefined,
    meta: imported.size ? remembered('meta', (exprs: string[]) => lookupTermMeta(exprs, imported)) : undefined,
    occurrenceFreqDicts: occurrenceFreqDicts(),
    crossLineBreaks: !settings.value.display.hardLineBreaks,
  };
  if (settings.value.language === 'zh') {
    return findTermsZh(text, index, { ...common, builtinZh: enabled.has(BUILTIN_CEDICT) ? remembered('zh', lookupZh, aliveZh) : null, dictOrder: settings.value.dictionaries.map((d) => d.name), taiwan: settings.value.zh.taiwan });
  }
  const order = settings.value.dictionaries.map((d) => (d.name === BUILTIN_JMDICT ? BUILTIN_DICT : d.name));
  return findTerms(text, index, { ...common, builtin: enabled.has(BUILTIN_JMDICT) ? remembered('builtin', lookupKeys, aliveBuiltin) : null, dictOrder: order });
}

/** Switches to another profile, bringing its dictionaries, Anki target, cards and saved scans with it. */
export async function setProfile(id: string) {
  updateSettings((s) => switchProfile(s, id));
  await refreshDictionaries();
  await refreshSavedScans();
}

/** Adds a profile for a language and switches to it. */
export async function createProfile(name: string, language: Language) {
  let id = '';
  updateSettings((s) => { id = addProfile(s, name, language); });
  await setProfile(id);
}

/**
 * Deletes a profile that isn't in use, with what belongs to it alone: its mined cards, its saved
 * scans, and the dictionaries no other profile lists.
 */
export async function removeProfile(id: string) {
  const st = settings.value;
  if (st.profile === id) return;
  const gone = st.profiles[id] ?? { dictionaries: [] };
  const kept = new Set([...st.dictionaries, ...Object.entries(st.profiles).filter(([k]) => k !== id).flatMap(([, p]) => p.dictionaries)].map((d) => d.name));
  for (const d of gone.dictionaries) if (!kept.has(d.name) && installedDictionaries.value.some((x) => x.title === d.name)) await deleteDictionary(d.name);
  for (const n of await listNotes()) if ((n.profile ?? 'ja') === id && n.id !== undefined) await deleteNote(n.id);
  for (const sc of await listScans()) if ((sc.profile ?? 'ja') === id) await deleteScan(sc.id);
  updateSettings((s) => deleteProfile(s, id));
  await refreshDictionaries();
}

// Dictionary files are downloaded from the site when the user asks, in the Android app too
// (they are not packed into it).
const SITE = 'https://atai44.github.io/mobilemining/';
const LOCAL = new URL(import.meta.env.BASE_URL, location.href).href;
let basePromise: Promise<string> | null = null;
/**
 * Where dictionary files are fetched from: beside the app in a browser; from the site in the
 * Android app, or beside the app if the site can't be reached (an older build that still
 * carries them, or no connection).
 */
function dictBase(): Promise<string> {
  if (!isNative()) return Promise.resolve(LOCAL);
  basePromise ??= fetch(SITE + 'dict/manifest.json', { cache: 'no-cache', signal: AbortSignal.timeout(6000) }).then((r) => (r.ok ? SITE : LOCAL), () => LOCAL);
  return basePromise;
}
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
  const back = (...names: string[]) => updateSettings((s) => {
    s.removedBuiltins = (s.removedBuiltins ?? []).filter((n) => !names.includes(n));
    for (const d of s.dictionaries) if (names.includes(d.name)) d.enabled = true;
  });
  if (settings.value.language === 'zh') {
    if (dicts.value?.cedict?.v !== CEDICT_V) { await installCedict(await dictBase(), onProgress); await refreshDicts(); back(BUILTIN_CEDICT); }
    return;
  }
  if (!dicts.value?.jmdict || !dicts.value?.kanjidic) {
    await installDictionaries(await dictBase(), onProgress);
    await refreshDicts();
    back(BUILTIN_JMDICT, BUILTIN_KANJIDIC);
  }
  for (const x of EXTRAS) {
    let offered = false;
    try { offered = !!localStorage.getItem(x.key); } catch { /* ignore */ }
    if (offered) continue;
    try {
      const res = await fetch((await dictBase()) + 'dict/' + x.file, { cache: 'no-cache' });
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
/**
 * A search data file (word lists, definitions as text). Kept on the device after the first
 * download, so searching works without a connection from then on.
 */
const fetchDict = async (file: string): Promise<Response> => {
  const url = (await dictBase()) + 'dict/' + file;
  const store = typeof caches === 'undefined' ? null : await caches.open('mobilemining-search-data').catch(() => null);
  // Kept per dictionary version: these files go with the dictionary that is installed.
  const version = (file.startsWith('zh-') ? dicts.value?.cedict?.version : dicts.value?.jmdict?.version) ?? 'none';
  const key = `${version}/${file}`;
  const kept = await store?.match(key);
  if (kept) return kept;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Search data is missing (${file})`);
  await store?.put(key, res.clone()).catch(() => {});
  return res;
};

let patternData: Promise<{ parts: KanjiParts; headwords: string }> | null = null;
let patternLanguage: Language | null = null;
/**
 * The data pattern search runs on, loaded the first time it is used and kept in memory. The
 * word list is the user's own (built from their dictionaries in Settings) when there is one.
 */
function loadPatternData() {
  const lang = settings.value.language;
  if (patternLanguage !== lang) { patternData = null; patternLanguage = lang; }
  patternData ??= (async () => {
    // Chinese has its own word list (CC-CEDICT's words in both scripts); the one built from the
    // user's dictionaries is the Japanese profile's.
    const own = lang === 'zh' ? undefined : await getMeta<string>(HEADWORDS_KEY).catch(() => undefined);
    // Without the components file, patterns still work; only <…> descriptions don't.
    const [parts, headwords] = await Promise.all([fetchDict('kanji-parts.json').then((r) => r.json()).catch(() => ({ parts: '', names: {} })), own || fetchDict(lang === 'zh' ? 'zh-headwords.txt' : 'headwords.txt').then((r) => r.text())]);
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

/**
 * Words to offer for what was typed: the ones that start with it, then the ones that contain it,
 * commonest first (腰が → 腰が重い, 腰が引ける…; こしが finds them by reading), and last what may
 * have been meant instead: the same kana voiced differently (こしが → こじか).
 */
export async function relatedWords(typed: string, shown: string[], limit = 40): Promise<string[]> {
  if (settings.value.language === 'zh') return [];
  const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\<>\/]/g, '\\$&');
  const none = { matches: [] as string[] };
  const kanaOnly = /^[\u3041-\u3096\u30a1-\u30faー]+$/.test(typed);
  const variants = kanaOnly ? voicingVariants(typed) : [];
  const [starts, read, contains, near] = await Promise.all([
    patternSearch(`${esc(typed)}*`, limit).catch(() => none),
    kanaOnly && enabledDictionaries().has(BUILTIN_JMDICT) ? lookupPrefix(typed, 200).catch(() => [] as Entry[]) : [],
    patternSearch(`*${esc(typed)}*`, limit).catch(() => none),
    variants.length ? patternSearch(`/^(?:${variants.map(esc).join('|')})$/`, 12).catch(() => none) : none,
  ]);
  // Words found by their reading are offered as they are written (腰が重い), the common ones first.
  const entries = read.filter((e) => e.r.some((r) => r.t.startsWith(typed)))
    .sort((a, b) => Number(!!b.r[0]?.c || !!b.k[0]?.c) - Number(!!a.r[0]?.c || !!a.k[0]?.c) || a.r[0].t.length - b.r[0].t.length);
  const spelled = new Set(entries.filter((e) => e.k.length && !e.s.some((x) => x.m?.includes('uk'))).flatMap((e) => e.r.map((r) => r.t)));
  const skip = new Set([typed, ...shown]);
  const words = [...entries.map((e) => (e.s.some((x) => x.m?.includes('uk')) ? undefined : e.k[0]?.t) ?? e.r.find((r) => r.t.startsWith(typed))!.t), ...starts.matches.filter((w) => !spelled.has(w)), ...contains.matches.filter((w) => !spelled.has(w))];
  const list = [...new Set([...words.filter((w) => !skip.has(w)).slice(0, limit), ...near.matches.filter((w) => !skip.has(w))])];
  // A word listed in kana is offered as it is written, when it has kanji.
  const KANA = /^[\u3041-\u3096\u30a1-\u30faー]+$/;
  const written = await Promise.all(list.map(async (w) => {
    if (!KANA.test(w)) return w;
    const t = Array.from(w);
    return (await lookupAt(t, 0).catch(() => [])).find((r) => r.length === t.length)?.expression ?? w;
  }));
  return [...new Set(written)].filter((w) => !skip.has(w));
}

const VOICING = ['かが', 'きぎ', 'くぐ', 'けげ', 'こご', 'さざ', 'しじ', 'すず', 'せぜ', 'そぞ', 'ただ', 'ちぢ', 'つづっ', 'てで', 'とど', 'はばぱ', 'ひびぴ', 'ふぶぷ', 'へべぺ', 'ほぼぽ', 'やゃ', 'ゆゅ', 'よょ', 'あぁ', 'いぃ', 'うぅ', 'えぇ', 'おぉ'];
const FAMILY = new Map<string, string[]>();
for (const f of VOICING) for (const c of f) FAMILY.set(c, Array.from(f));
/** The other ways a kana string can be voiced (が for か, っ for つ…), at most `limit` of them. */
export function voicingVariants(kana: string, limit = 64): string[] {
  const hira = Array.from(kana).map((c) => (c >= '\u30a1' && c <= '\u30f6' ? String.fromCharCode(c.charCodeAt(0) - 0x60) : c));
  let out = [''];
  for (const c of hira) {
    const next: string[] = [];
    for (const head of out) for (const alt of FAMILY.get(c) ?? [c]) if (next.length < limit * 4) next.push(head + alt);
    out = next;
  }
  const same = hira.join('');
  // The fewest changes first.
  const changes = (v: string) => Array.from(v).filter((c, i) => c !== hira[i]).length;
  return out.filter((v) => v !== same).sort((a, b) => changes(a) - changes(b)).slice(0, limit);
}

// --- Searching in English ----------------------------------------------------------------------

const englishTexts: Partial<Record<Language, Promise<string>>> = {};
/**
 * Entries of the built-in dictionary whose definitions contain the English word(s), best first:
 * the word as a whole definition ("to eat" for eat) before it inside a longer one, common
 * words before rare ones. The definitions are searched as plain text, loaded on first use.
 */
export async function englishSearch(query: string, limit = 30): Promise<TermResult[]> {
  const q = query.trim().toLowerCase().replace(/\s+/g, ' ');
  if (q.length < 2) return [];
  const lang = settings.value.language;
  const zh = lang === 'zh';
  englishTexts[lang] ??= fetchDict(zh ? 'zh-english.txt' : 'english.txt').then((r) => r.text());
  englishTexts[lang]!.catch(() => { delete englishTexts[lang]; });
  const text = await englishTexts[lang]!;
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
    // Japanese: the file is in order of how common entries are, so earlier lines win ties.
    // Chinese has no such order: the entry that says least besides the word wins.
    hits.push({ id: Number(text.slice(start, tab)), score: best * 1000 - (zh ? Math.min(999, end - tab) : order++) });
    re.lastIndex = end;
  }
  hits.sort((a, b) => b.score - a.score);
  const ids = hits.slice(0, limit).map((h) => h.id);
  return zh ? zhEntryResults(await zhEntriesById(ids), settings.value.zh.taiwan) : entryResults(await entriesById(ids));
}

// --- Chinese: searching by pinyin ----------------------------------------------------------------

/** Words whose pinyin starts with what was typed ("tushu", "tu2 shu1", "túshū" all find 图书 and 图书馆). */
export async function pinyinSearch(typed: string): Promise<TermResult[]> {
  // Tones that were typed (pin1yin1, pīnyīn) must match; without any, every tone does.
  const toned = /[1-5]|[^\x00-\x7f]/.test(typed);
  const marks = (p: string) => pinyin(p).toLowerCase().replace(/[\s']/g, '');
  const want = marks(typed);
  const exact = toned ? await lookupZhPinyin(typed, 40, (e) => marks(e.p).startsWith(want)) : [];
  return zhEntryResults(exact.length ? exact : await lookupZhPinyin(typed), settings.value.zh.taiwan);
}

/** Takes a built-in dictionary off the device. It stays in the list, switched off, and can be installed again. */
export async function removeBuiltinDictionary(name: string) {
  const which = name === BUILTIN_JMDICT ? 'jmdict' : name === BUILTIN_CEDICT ? 'cedict' : 'kanjidic';
  await removeBuiltin(which);
  updateSettings((s) => {
    s.removedBuiltins = [...new Set([...(s.removedBuiltins ?? []), name])];
    const d = s.dictionaries.find((x) => x.name === name);
    if (d) d.enabled = false;
  });
  await refreshDicts();
}
