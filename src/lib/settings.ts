import type { AnkiNotetype } from './apkg';
import { isNative } from './native';
import { looksMisguessed, recommendedFields } from './noteTypes';
import type { Orientation } from './ocr/types';

export type AnkiMethod = 'ankiconnect' | 'ankimobile' | 'ankidroid' | 'local';
export type ImageMode = 'page' | 'line' | 'none';
export type FuriganaMode = 'ruby' | 'remove' | 'keep';
export type DuplicateBehavior = 'prevent' | 'new' | 'overwrite';

export const BUILTIN_JMDICT = 'JMdict (built-in)';
export const BUILTIN_KANJIDIC = 'KANJIDIC2 (built-in)';

export interface DictionarySetting {
  name: string;
  enabled: boolean;
}

export type Language = 'ja' | 'zh';
/** What each language keeps for itself: its dictionaries, where its cards go, and its new-words range. */
export interface Profile {
  dictionaries: DictionarySetting[];
  anki: { deck: string; model: string; fields: Record<string, string>; savedFields: Record<string, Record<string, string>> };
  review: { min: number; max: number };
}

export interface ProfileInfo { id: string; name: string; language: Language }

export interface Settings {
  /** The profile in use (see profileList). A profile is a separate copy of the app's setup for one language. */
  profile: string;
  profileList: ProfileInfo[];
  /** The language of the profile in use. */
  language: Language;
  /** What the profiles not in use right now keep for themselves, by profile id. */
  profiles: Record<string, Profile>;
  /** Built-in dictionaries the user took off the device (not installed again by themselves). */
  removedBuiltins?: string[];
  /** Fast: more workers, and more read ahead of time, at the battery's expense. */
  speed: 'normal' | 'fast';
  zh: {
    /** Taiwan's pronunciation first where it differs from the mainland's. */
    taiwan: boolean;
  };
  ocr: {
    engine: 'local' | 'cloud';
    orientation: Orientation;
    detMaxSide: number;
    boxThresh: number;
    unclipRatio: number;
    cloudApiKey: string;
    /** Detect sideways / upside-down photos and turn them upright. */
    autoRotate: boolean;
  };
  display: {
    fontSize: number;
    vertical: boolean;
    highlightLowConfidence: boolean;
    hardLineBreaks: boolean;
    /** What to do with furigana detected in photos: show as ruby, drop, or keep as separate lines. */
    furigana: FuriganaMode;
    /** Light / dark: follow the device, or fixed. */
    theme: 'auto' | 'light' | 'dark';
    /** Colour of the looked-up word (#rrggbb). */
    highlight: string;
  };
  /** "New words": only words whose frequency rank is in this range are marked (0 = no bound). */
  review: { min: number; max: number };
  /** Dictionaries in priority order (built-in and imported). */
  dictionaries: DictionarySetting[];
  anki: {
    method: AnkiMethod;
    url: string;
    key: string;
    deck: string;
    model: string;
    fields: Record<string, string>;
    /** Field mappings by note type, so switching note types and back keeps each one's mapping. */
    savedFields: Record<string, Record<string, string>>;
    tags: string;
    /** Yomitan semantics: prevent adding, add a new note anyway, or overwrite the existing note's fields. */
    duplicateBehavior: DuplicateBehavior;
    duplicateScope: 'collection' | 'deck' | 'deck-root';
    checkForDuplicates: boolean;
    /** Add with one tap from the popup (✎ opens the editor). Off: always open the editor. */
    quickAdd: boolean;
    /** How "view note" opens it in Anki: card browser or note editor. */
    noteGuiMode: 'browse' | 'edit';
    image: ImageMode;
    audio: boolean;
    mobile: { profile: string; deck: string; model: string; fields: Record<string, string> };
    /** AnkiDroid via Android's share sheet: only the first two fields of its note editor. */
    droid: { fields: Record<string, string> };
    /**
     * Cards for import into Anki: an Anki package (.apkg) built with the user's note type, read
     * from a package they exported from Anki (built-in MobileMining type until then), or a TSV
     * file (empty fields: a fixed set of columns).
     */
    export: { format: 'apkg' | 'tsv'; deck: string; model: string; fields: Record<string, string>; notetype: AnkiNotetype | null };
  };
}

export const BUILTIN_CEDICT = 'CC-CEDICT (built-in)';

export const DEFAULT_SETTINGS: Settings = {
  profile: 'ja',
  profileList: [{ id: 'ja', name: '日本語', language: 'ja' }],
  language: 'ja',
  profiles: {},
  speed: 'normal',
  zh: { taiwan: false },
  ocr: { engine: 'local', orientation: 'auto', detMaxSide: 1536, boxThresh: 0.5, unclipRatio: 1.5, cloudApiKey: '', autoRotate: true },
  display: { fontSize: 22, vertical: false, highlightLowConfidence: true, hardLineBreaks: false, furigana: 'ruby', theme: 'auto', highlight: '#facc15' },
  review: { min: 0, max: 0 },
  dictionaries: [
    { name: BUILTIN_JMDICT, enabled: true },
    { name: BUILTIN_KANJIDIC, enabled: true },
  ],
  anki: {
    method: 'local',
    url: 'http://127.0.0.1:8765',
    key: '',
    deck: '',
    model: '',
    fields: {},
    savedFields: {},
    tags: 'mobilemining',
    duplicateBehavior: 'new',
    duplicateScope: 'collection',
    checkForDuplicates: true,
    quickAdd: true,
    noteGuiMode: 'browse',
    image: 'page',
    audio: true,
    mobile: {
      profile: 'User 1',
      deck: 'Default',
      model: 'Basic',
      fields: { Front: '{cloze-prefix}<b>{cloze-body}</b>{cloze-suffix}', Back: '{furigana}<br>{glossary}' },
    },
    droid: { fields: { Front: '{sentence}', Back: '{expression}【{reading}】\n{glossary-plain-no-dictionary}' } },
    export: { format: 'apkg', deck: '', model: '', fields: {}, notetype: null },
  },
};

const KEY = 'mobilemining.settings';

function merge<T>(base: T, over: unknown): T {
  if (!over || typeof over !== 'object' || Array.isArray(base) || typeof base !== 'object' || base === null) return (over ?? base) as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) {
    const b = (base as Record<string, unknown>)[k];
    out[k] = b && typeof b === 'object' && !Array.isArray(b) && Object.keys(b).length ? merge(b, v) : v;
  }
  return out as T;
}

/** Settings from a backup or older version, completed with current defaults. */
export function completeSettings(over: unknown): Settings {
  const s = merge(structuredClone(DEFAULT_SETTINGS), over);
  migrateProfiles(s, (over ?? {}) as Parameters<typeof migrateProfiles>[1]);
  return s;
}

export function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      // v1 -> v2: allowDuplicates became duplicateBehavior
      if (parsed?.anki && 'allowDuplicates' in parsed.anki) {
        parsed.anki.duplicateBehavior ??= parsed.anki.allowDuplicates ? 'new' : 'prevent';
        delete parsed.anki.allowDuplicates;
      }
      const s = merge(DEFAULT_SETTINGS, parsed);
      migrateProfiles(s, parsed);
      // Earlier versions guessed too eagerly and filled switch fields (IsSentenceCard …):
      // replace such a mapping with the recommended one for its note type.
      if (looksMisguessed(s.anki.fields)) s.anki.fields = recommendedFields(Object.keys(s.anki.fields));
      if (looksMisguessed(s.anki.export.fields)) s.anki.export.fields = recommendedFields(Object.keys(s.anki.export.fields));
      return s;
    }
  } catch { /* ignore */ }
  const fresh = structuredClone(DEFAULT_SETTINGS);
  // The Android app adds straight to AnkiDroid by default.
  if (isNative()) fresh.anki.method = 'ankidroid';
  return fresh;
}

export function saveSettings(s: Settings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch { /* storage may be unavailable */ }
}

/** Merges installed dictionary titles into the ordered settings list (new ones go last, enabled). */
/** The dictionaries that come with the app for a language. */
export const builtinDictionaries = (language: Language) => (language === 'zh' ? [BUILTIN_CEDICT] : [BUILTIN_JMDICT, BUILTIN_KANJIDIC]);

/**
 * Switches to another profile: the current one's dictionaries, Anki target and new-words range
 * are put away, and the other's are brought back (a fresh setup the first time: its language's
 * built-in dictionary, and nothing else).
 */
export function switchProfile(s: Settings, to: string) {
  const info = s.profileList.find((p) => p.id === to);
  if (!info || s.profile === to) return;
  s.profiles[s.profile] = { dictionaries: s.dictionaries, anki: { deck: s.anki.deck, model: s.anki.model, fields: s.anki.fields, savedFields: s.anki.savedFields }, review: s.review };
  const p: Profile = s.profiles[to] ?? {
    dictionaries: builtinDictionaries(info.language).map((name) => ({ name, enabled: true })),
    anki: { deck: '', model: '', fields: {}, savedFields: {} },
    review: { min: 0, max: 0 },
  };
  delete s.profiles[to];
  s.dictionaries = p.dictionaries;
  Object.assign(s.anki, p.anki);
  s.review = p.review;
  s.profile = to;
  s.language = info.language;
}

/** Adds a profile and returns its id. */
export function addProfile(s: Settings, name: string, language: Language): string {
  const id = `p${Date.now().toString(36)}`;
  s.profileList.push({ id, name: name.trim() || (language === 'zh' ? '中文' : '日本語'), language });
  return id;
}

/** Removes a profile that isn't in use (its cards, scans and dictionaries are the caller's to clear). */
export function deleteProfile(s: Settings, id: string) {
  if (s.profile === id || s.profileList.length < 2) return;
  s.profileList = s.profileList.filter((p) => p.id !== id);
  delete s.profiles[id];
}

/** Dictionaries listed by the profiles that aren't in use. */
export const dictionariesElsewhere = (s: Settings) => new Set(Object.values(s.profiles).flatMap((p) => p.dictionaries.map((d) => d.name)));

/** Brings settings from before profiles had names (one per language) up to date. */
function migrateProfiles(s: Settings, raw: { profileList?: unknown; language?: Language; profiles?: Record<string, unknown> }) {
  if (Array.isArray(raw.profileList) && raw.profileList.length) return;
  const list: ProfileInfo[] = [{ id: 'ja', name: '日本語', language: 'ja' }];
  if (raw.language === 'zh' || raw.profiles?.zh) list.push({ id: 'zh', name: '中文', language: 'zh' });
  s.profileList = list;
  s.profile = raw.language === 'zh' ? 'zh' : 'ja';
  s.language = raw.language === 'zh' ? 'zh' : 'ja';
}

/**
 * A profile's dictionary list, brought in line with what is installed: dictionaries that are gone
 * leave it, and a newly imported one joins it (not one another profile already lists: that one
 * was imported there).
 */
export function syncDictionaryList(list: DictionarySetting[], installed: string[], language: Language = 'ja', elsewhere: Set<string> = new Set()): DictionarySetting[] {
  const builtin = builtinDictionaries(language);
  const all = new Set([...builtin, ...installed.filter((t) => !elsewhere.has(t) || list.some((d) => d.name === t))]);
  const out = list.filter((d) => all.has(d.name));
  for (const name of all) if (!out.some((d) => d.name === name)) out.push({ name, enabled: true });
  return out;
}
