// Checking a page against what is already in Anki: which words on it are new to the user.
import { client, usesApi } from './lib/anki';
import { delMeta, getMeta, listNotes, setMeta } from './lib/db';
import type { TermResult } from './lib/lookup';
import { enabledDictionaries, installedDictionaries, lookupAt, lookupSig, occurrenceFreqDicts } from './dictionaries';
import { knownRev, reviewFilter, settings } from './store';
import { marksOf, type WordSpan } from './lib/marks';
export { marksOf, type WordSpan };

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

const knownKey = () => `knownWords:${settings.value.profile}`;
interface KnownCache { words: string[]; fromAnki: number; at: number }
/** Words the user said they know although they have no card for them: kept apart, so reading Anki again doesn't lose them. */
const extraKey = () => `knownExtra:${settings.value.profile}`;
const extraKnown = async () => (await getMeta<string[]>(extraKey()).catch(() => undefined)) ?? [];

/**
 * A word joins the known list now: it was just added to Anki, or (`ignore`) the user marked it
 * as known. Its marks go at once, on this page and the others.
 */
export async function addKnown(word: string, ignore = false) {
  if (!word) return;
  reviewFilter.value?.known.add(word);
  knownRev.value++;
  try {
    if (ignore) { const x = await extraKnown(); if (!x.includes(word)) await setMeta(extraKey(), [...x, word]); }
    const c = await getMeta<KnownCache>(knownKey());
    if (c && !c.words.includes(word)) await setMeta(knownKey(), { ...c, words: [...c.words, word] });
  } catch (e) { console.warn('known words', e); }
}

/** The list kept on the device from the last time Anki was read (null before the first time). */
export async function cachedKnownWords(): Promise<{ known: Set<string>; fromAnki: number } | null> {
  const c = await getMeta<KnownCache>(knownKey()).catch(() => undefined);
  return c ? { known: new Set(c.words), fromAnki: c.fromAnki } : null;
}

/**
 * The words the user already has, read fresh: the word field of their cards in Anki, for every
 * note type they have set up (each has its own field mapping), plus everything in the Mined
 * list. Kept on the device for next time.
 */
export async function knownWords(): Promise<{ known: Set<string>; fromAnki: number }> {
  const st = settings.value;
  const known = new Set<string>(await extraKnown());
  for (const n of await listNotes()) if (n.fields.expression && (n.profile ?? 'ja') === st.profile) known.add(n.fields.expression);
  let fromAnki = 0;
  if (usesApi(st)) {
    // Every note in the deck counts, whatever its note type. The word is the field mapped to
    // {expression} for note types that have a mapping here, and the first field for the others.
    const mappings: Record<string, Record<string, string>> = { ...st.anki.savedFields };
    if (st.anki.model) mappings[st.anki.model] = st.anki.fields;
    const wordField: Record<string, string> = {};
    for (const [model, fields] of Object.entries(mappings)) {
      const entries = Object.entries(fields);
      const f = (entries.find(([, t]) => t.trim() === '{expression}') ?? entries.find(([, t]) => t.includes('{expression}')))?.[0];
      if (f) wordField[model] = f;
    }
    for (const v of await client(st).deckWords(st.anki.deck, wordField)) { const w = strip(v); if (w) { known.add(w); fromAnki++; } }
  }
  await setMeta(knownKey(), { words: [...known], fromAnki, at: Date.now() } satisfies KnownCache).catch(() => {});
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
 * Spans of `text` holding words worth mining (in the frequency range, not grammar), whether the
 * user has them or not. The text is cut into words by taking
 * the longest dictionary match at each position, as a tap would.
 */
export async function unknownSpans(text: string[], filter: ReviewFilter, stale: () => boolean = () => false): Promise<WordSpan[]> {
  const occ = occurrenceFreqDicts();
  const enabled = enabledDictionaries();
  const freqDicts = settings.value.dictionaries.map((d) => installedDictionaries.value.find((x) => x.title === d.name)).filter((d) => !!d && d.kinds.includes('freq') && enabled.has(d.title) && !occ.has(d.title));
  const ranked = freqDicts.length > 0;
  /** How many entries the frequency dictionary in use has (ranks beyond it don't exist). */
  const listed = freqDicts[0]?.counts.termMeta ?? 0;
  const out: WordSpan[] = [];
  let steps = 0;
  // Lookups are started for a stretch of positions ahead of the one being decided, so several
  // run at once. (Some are for positions a longer word then skips over: a little wasted work
  // for a lot less waiting.)
  const AHEAD = 12;
  const started = new Map<number, Promise<TermResult[]>>();
  const look = (from: number) => {
    for (let j = from, n = 0; j < text.length && n < AHEAD; j++) {
      if (!JA.test(text[j])) continue;
      n++;
      if (!started.has(j)) { const p = lookupAt(text, j); p.catch(() => {}); started.set(j, p); }
    }
    return started.get(from)!;
  };
  for (let i = 0; i < text.length; ) {
    if (stale()) return out;
    if (!JA.test(text[i])) { i++; continue; }
    const results = await look(i);
    started.delete(i);
    const top = results[0];
    if (!top) { i++; continue; }
    const span = Math.max(1, top.span ?? top.length);
    const same = results.filter((r) => r.length === top.length);
    const rank = top.frequencies.find((f) => !occ.has(f.dict))?.value;
    const inRange = rank === undefined
      ? filter.max === undefined || filter.max > listed
      : (filter.min === undefined || rank >= filter.min) && (filter.max === undefined || rank <= filter.max);
    // (Whether the user has the word is decided when the marks are drawn: the list changes as they mine.)
    if (inRange && !isGrammar(top, ranked)) out.push({ start: i, end: i + span, word: top.expression, forms: [...new Set(same.flatMap((r) => [r.expression, r.source]))] });
    for (let j = i + 1; j < i + span; j++) started.delete(j); // lookups begun inside this word aren't needed
    i += span;
    if (++steps % 40 === 0) await new Promise((r) => setTimeout(r)); // keep the page responsive
  }
  return out;
}

// --- Words kept per page --------------------------------------------------------------------------
// Cutting a page into words takes a second or two. It is done once per page: ahead of time when
// the page is read, kept for the session, and kept on the device for when the page is opened again.
// (Which of the words the user has is decided when the marks are drawn, so mining or reading
// Anki again changes nothing here.)

type Bounds = { min?: number; max?: number };
interface KeptSpans { sig: string; text: string; spans: WordSpan[] }
const spansCache = new Map<string, KeptSpans>();
const inflight = new Map<string, Promise<WordSpan[] | null>>();
const KEEP = 600;
const spansKey = (pageKey: string) => `spans:${pageKey}`;
const sigOf = (b: Bounds) => `${lookupSig()}|${b.min ?? ''}-${b.max ?? ''}`;
/** Short stand-in for a page's text (kept instead of the text itself). */
const digest = (t: string) => { let h = 5381; for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0; return `${t.length}:${h}`; };

async function keepSpans(pageKey: string, rec: KeptSpans) {
  try {
    await setMeta(spansKey(pageKey), rec);
    // The oldest pages are forgotten.
    const index = ((await getMeta<string[]>('spansIndex')) ?? []).filter((k) => k !== pageKey);
    index.push(pageKey);
    for (const old of index.splice(0, Math.max(0, index.length - KEEP))) await delMeta(spansKey(old));
    await setMeta('spansIndex', index);
  } catch (e) { console.warn('new words', e); }
}

async function spansFor(pageKey: string, text: string[], bounds: Bounds, stale: () => boolean): Promise<{ spans: WordSpan[]; cached: boolean } | null> {
  const sig = sigOf(bounds), dg = digest(text.join(''));
  const fits = (r: KeptSpans | undefined) => !!r && r.sig === sig && r.text === dg;
  const hit = spansCache.get(pageKey);
  if (fits(hit)) return { spans: hit!.spans, cached: true };
  const id = `${pageKey}|${sig}|${dg}`;
  // Already being worked out (ahead of time, usually): wait for that.
  const running = inflight.get(id);
  if (running) { const spans = await running; return spans ? { spans, cached: false } : null; }
  const kept = await getMeta<KeptSpans>(spansKey(pageKey)).catch(() => undefined);
  if (fits(kept)) { spansCache.set(pageKey, kept!); return { spans: kept!.spans, cached: true }; }
  const job = (async () => {
    const filter: ReviewFilter = { known: new Set(), ...bounds };
    const spans = await unknownSpans(text, filter, stale);
    if (stale() || sigOf(bounds) !== sig) return null;
    if (spansCache.size > 300) spansCache.delete(spansCache.keys().next().value!);
    const rec = { sig, text: dg, spans };
    spansCache.set(pageKey, rec);
    void keepSpans(pageKey, rec);
    return spans;
  })().finally(() => inflight.delete(id));
  inflight.set(id, job);
  const spans = await job;
  return spans ? { spans, cached: false } : null;
}

/** The characters of `text` that belong to words the user doesn't have (and which word each belongs to); remembered under `pageKey`. */
export async function unknownMarksFor(pageKey: string, text: string[], filter: ReviewFilter, stale: () => boolean = () => false): Promise<{ marks: Set<number>; words: Map<number, string>; cached: boolean } | null> {
  const res = await spansFor(pageKey, text, { min: filter.min, max: filter.max }, stale);
  if (!res || stale()) return null;
  return { ...marksOf(res.spans, filter.known), cached: res.cached };
}

/** Whether the user uses New words (it has been on before): pages are then prepared ahead of time. */
let used: boolean | null = null;
async function usesNewWords() {
  if (reviewFilter.value) used = true;
  return (used ??= !!(await getMeta(knownKey()).catch(() => undefined)));
}
let warming: Promise<unknown> = Promise.resolve();
/** A page was read: work out its words now, one page at a time, so New words shows at once. */
export function prepareNewWords(pageKey: string, text: string[]) {
  if (!text.length) return;
  warming = warming.then(async () => {
    if (!(await usesNewWords())) return;
    const { min, max } = settings.value.review;
    await spansFor(pageKey, text, { min: min > 0 ? min : undefined, max: max > 0 ? max : undefined }, () => false);
  }).catch((e) => console.warn('new words', e));
}
