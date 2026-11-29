// Checking a page against what is already in Anki: which words on it are new to the user.
import { client, usesApi } from './lib/anki';
import { getMeta, listNotes, setMeta } from './lib/db';
import type { TermResult } from './lib/lookup';
import { enabledDictionaries, installedDictionaries, lookupAt, occurrenceFreqDicts } from './dictionaries';
import { settings } from './store';

export interface ReviewFilter {
  /** Words the user already has (as they appear in the word field of their cards). */
  known: Set<string>;
  /**
   * Frequency rank bounds (1 = most common). A word the frequency dictionary doesn't list is
   * rarer than everything in it: it passes `min`, and passes `max` only when `max` is unset or
   * beyond the end of the dictionary.
   */
  min?: number;
  max?: number;
}

const strip = (html: string) => html.replace(/<[^>]*>/g, '').replace(/\[[^\]]*\]/g, '').replace(/&nbsp;/g, ' ').trim();

const KNOWN = 'knownWords';
interface KnownCache { words: string[]; fromAnki: number; at: number }

/** The list kept on the device from the last time Anki was read (null before the first time). */
export async function cachedKnownWords(): Promise<{ known: Set<string>; fromAnki: number } | null> {
  const c = await getMeta<KnownCache>(KNOWN).catch(() => undefined);
  return c ? { known: new Set(c.words), fromAnki: c.fromAnki } : null;
}

/**
 * The words the user already has, read fresh: the word field of their cards in Anki, for every
 * note type they have set up (each has its own field mapping), plus everything in the Mined
 * list. Kept on the device for next time.
 */
export async function knownWords(): Promise<{ known: Set<string>; fromAnki: number }> {
  const st = settings.value;
  const known = new Set<string>();
  for (const n of await listNotes()) if (n.fields.expression) known.add(n.fields.expression);
  let fromAnki = 0;
  if (usesApi(st)) {
    // Each note type's word field: the one mapped to {expression}.
    const mappings: Record<string, Record<string, string>> = { ...st.anki.savedFields };
    if (st.anki.model) mappings[st.anki.model] = st.anki.fields;
    const wordField = (fields: Record<string, string>) => {
      const entries = Object.entries(fields);
      return (entries.find(([, t]) => t.trim() === '{expression}') ?? entries.find(([, t]) => t.includes('{expression}')))?.[0];
    };
    const c = client(st);
    const available = new Set(await c.modelNames().catch(() => [] as string[]));
    for (const [model, fields] of Object.entries(mappings)) {
      const field = wordField(fields);
      if (!field || (available.size && !available.has(model))) continue;
      // The chosen deck for the note type in use; other note types are read wherever their cards are.
      const values = await c.fieldValues(model, field, model === st.anki.model ? st.anki.deck : '').catch(() => [] as string[]);
      for (const v of values) { const w = strip(v); if (w) { known.add(w); fromAnki++; } }
    }
  }
  await setMeta(KNOWN, { words: [...known], fromAnki, at: Date.now() } satisfies KnownCache).catch(() => {});
  return { known, fromAnki };
}

const JA = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
/** Parts of speech that are grammar, not vocabulary to mine. */
const GRAMMAR = new Set(['prt', 'aux', 'aux-v', 'aux-adj', 'cop', 'cop-da', 'conj', 'pn', 'int', 'suf', 'pref', 'ctr', 'num', 'exp']);

function isGrammar(r: TermResult, ranked: boolean): boolean {
  const pos = r.senses.flatMap((s) => s.p ?? []);
  if (pos.length && pos.every((p) => GRAMMAR.has(p))) return true;
  if (/\p{Script=Han}/u.test(r.source)) return false;
  // A lone kana is a particle or an ending, whatever the dictionary calls it.
  if ([...r.source].length === 1) return true;
  // Kana that happens to spell a word normally written in kanji is usually two words run together
  // (は + まだ read as はま): only words that really are written in kana count.
  // Likewise hiragana that only matches a katakana word (はま ≠ ハマ), and the other way round.
  const kata = (t: string) => /[\u30a1-\u30fa]/.test(t);
  if (kata(r.source) !== kata(r.expression)) return true;
  // With a frequency dictionary installed, a kana word nobody writes that way has no rank (かとん
  // for 河豚): not a word either.
  if (ranked && !r.frequencies.length) return true;
  const e = r.entry;
  // "Usually written in kana" has to be the word's main sense (浜 has one such minor sense).
  if (e) return e.k.length > 0 && !e.s[0]?.m?.includes('uk');
  return /\p{Script=Han}/u.test(r.expression);
}

/**
 * Spans of `text` holding words the user doesn't have yet. The text is cut into words by taking
 * the longest dictionary match at each position, as a tap would.
 */
export async function unknownSpans(text: string[], filter: ReviewFilter, stale: () => boolean = () => false): Promise<{ start: number; end: number }[]> {
  const occ = occurrenceFreqDicts();
  const enabled = enabledDictionaries();
  const freqDicts = settings.value.dictionaries.map((d) => installedDictionaries.value.find((x) => x.title === d.name)).filter((d) => !!d && d.kinds.includes('freq') && enabled.has(d.title) && !occ.has(d.title));
  const ranked = freqDicts.length > 0;
  /** How many entries the frequency dictionary in use has (ranks beyond it don't exist). */
  const listed = freqDicts[0]?.counts.termMeta ?? 0;
  const out: { start: number; end: number }[] = [];
  let steps = 0;
  for (let i = 0; i < text.length; ) {
    if (stale()) return out;
    if (!JA.test(text[i])) { i++; continue; }
    const results = await lookupAt(text, i);
    const top = results[0];
    if (!top) { i++; continue; }
    const span = Math.max(1, top.span ?? top.length);
    const same = results.filter((r) => r.length === top.length);
    const have = same.some((r) => filter.known.has(r.expression) || filter.known.has(r.source));
    const rank = top.frequencies.find((f) => !occ.has(f.dict))?.value;
    const inRange = rank === undefined
      ? filter.max === undefined || filter.max > listed
      : (filter.min === undefined || rank >= filter.min) && (filter.max === undefined || rank <= filter.max);
    if (!have && inRange && !isGrammar(top, ranked)) out.push({ start: i, end: i + span });
    i += span;
    if (++steps % 40 === 0) await new Promise((r) => setTimeout(r)); // keep the page responsive
  }
  return out;
}
