// Creating cards from a lookup: sentence context (with photo furigana), marker values,
// image, and sending according to the configured Anki method.
import { extractSentence, type TermResult } from './lib/lookup';
import { ankiMobileUrl, buildMarkerValues, mergeMarkerValues, CN_MODEL, createChineseModel, client, createMobileMiningModel, isAndroid, MM_FIELDS, sendToAnkiConnect, shareToAnkiDroid, usesApi, type SendResult } from './lib/anki';
import { AnkiDroidClient } from './lib/native';
import { CN_MINING } from './lib/noteTypes';
import { saveNote, tagDescriptions, type MinedNote } from './lib/db';
import { addKnown } from './review';
import type { ImageMode } from './lib/settings';
import { cropImage } from './scanActions';
import { installedDictionaries, occurrenceFreqDicts } from './dictionaries';
import { scopeDictionaryCss } from './lib/yomitan/render';
import { scan, settings, updateSettings, type Scan } from './store';

export interface MiningContext {
  sentence: string;
  /** Code-point offset of the tapped position inside `sentence`. */
  offset: number;
  ruby: { start: number; end: number; text: string }[];
}

/** The sentence around `index`, with soft line breaks removed and furigana re-based onto it. */
export function miningContext(s: Pick<Scan, 'text' | 'ruby'>, index: number, hardBreaks: boolean): MiningContext {
  const { start, end } = extractSentence(s.text, index, hardBreaks);
  const map = new Map<number, number>(); // text index -> sentence index
  const out: string[] = [];
  for (let i = start; i < end; i++) {
    if (s.text[i] === '\n') continue;
    map.set(i, out.length);
    out.push(s.text[i]);
  }
  map.set(end, out.length);
  let lead = 0;
  while (lead < out.length && /\s/.test(out[lead])) lead++;
  let trail = out.length;
  while (trail > lead && /\s/.test(out[trail - 1])) trail--;
  const sentence = out.slice(lead, trail).join('');
  const ruby = s.ruby
    .filter((r) => r.start >= start && r.end <= end)
    .map((r) => ({ start: (map.get(r.start) ?? 0) - lead, end: (map.get(r.end) ?? 0) - lead, text: r.text }))
    .filter((r) => r.start >= 0 && r.end <= trail - lead && r.end > r.start);
  return { sentence, offset: Math.max(0, (map.get(index) ?? lead) - lead), ruby };
}

export async function markerValues(result: TermResult, ctx: { sentence: string; offset: number | null; ruby: MiningContext['ruby']; source: string }, extras: TermResult[] = []) {
  // Dictionary styles travel with the definitions (scoped to their dictionary), as in Yomitan.
  const styles = Object.fromEntries(installedDictionaries.value.filter((d) => d.styles).map((d) => [d.title, scopeDictionaryCss(d.styles!, d.title)]));
  const opts = { ...ctx, tags: await tagDescriptions(), occurrenceFreqDicts: occurrenceFreqDicts(), styles };
  let values = await buildMarkerValues(result, opts);
  for (const x of extras) values = mergeMarkerValues(values, await buildMarkerValues(x, opts));
  return values;
}

/**
 * The values the duplicate check needs: it looks at the card's first field only, which is nearly
 * always just the word. Then nothing else (definitions, styles, pitch graphs) is built.
 */
export async function duplicateValues(result: TermResult, ctx: Parameters<typeof markerValues>[1]): Promise<Record<string, string>> {
  const tpl = Object.values(settings.value.anki.fields)[0] ?? '';
  const used = [...tpl.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]);
  if (used.every((m) => m === 'expression' || m === 'reading')) return { expression: result.expression, reading: result.reading };
  return markerValues(result, ctx);
}

/** Deck used when none was chosen. */
export const DEFAULT_DECK = 'MobileMining';

/**
 * Makes adding work without any setup: asks AnkiDroid for access if it wasn't given yet, and when
 * no deck or note type was chosen, creates (or reuses) the MobileMining deck and note type and
 * remembers them. A choice made in Settings is never touched.
 */
export async function ensureAnkiSetup(): Promise<void> {
  const a = settings.value.anki;
  if (!usesApi(settings.value) || (a.deck && a.model)) return;
  const c = client(settings.value);
  if (c instanceof AnkiDroidClient) {
    const ok = await c.version().then(() => true, () => false);
    if (!ok && (await c.requestPermission()).permission !== 'granted') throw new Error('AnkiDroid did not allow access');
  }
  // Chinese goes to its own deck and note type ("CN mining").
  const zh = settings.value.language === 'zh';
  let deck = a.deck, model = a.model;
  if (!deck) {
    const name = zh ? CN_MODEL : DEFAULT_DECK;
    if (!(await c.deckNames()).includes(name)) await c.createDeck(name);
    deck = name;
  }
  if (!model) model = zh ? await createChineseModel(settings.value) : await createMobileMiningModel(settings.value);
  updateSettings((s) => {
    s.anki.deck = deck;
    if (!s.anki.model) { s.anki.model = model; s.anki.fields = zh ? { ...CN_MINING } : { ...MM_FIELDS }; }
  });
}

export interface MineOutcome { note: MinedNote; sent: SendResult | null; error: string | null }

/** Saves a card locally and sends it with the configured method. */
export async function mineTerm(
  result: TermResult,
  values: Record<string, string>,
  image: Blob | null,
  force?: 'new' | 'overwrite',
  doc: Scan | null = scan.value,
): Promise<MineOutcome> {
  const st = settings.value;
  const from = doc;
  const note: MinedNote = { created: Date.now(), fields: values, image: image ?? undefined, status: 'pending', profile: st.profile, scan: from ? { ref: from.ref, page: from.doc?.page } : undefined };
  let sent: SendResult | null = null;
  let error: string | null = null;
  if (st.anki.method === 'ankidroid' && !usesApi(st)) {
    // Share first: the browser only allows it right after the tap.
    try {
      await shareToAnkiDroid(st, values);
      note.status = 'added';
    } catch (e) {
      if ((e as Error).name !== 'AbortError') { error = String((e as Error).message ?? e); note.status = 'error'; note.error = error; }
    }
    note.id = await saveNote(note);
    void addKnown(note.fields.expression);
    return { note, sent, error };
  }
  if (st.anki.method === 'ankimobile' && isAndroid()) {
    error = 'AnkiMobile is iPhone/iPad only. On Android use AnkiDroid or AnkiConnect (Settings → Anki).';
    note.status = 'error';
    note.error = error;
  }
  note.id = await saveNote(note);
  void addKnown(note.fields.expression); // it is in the Mined list now: no longer a new word
  if (error) return { note, sent, error };
  if (usesApi(st)) {
    try {
      await ensureAnkiSetup();
      sent = await sendToAnkiConnect(settings.value, note, force);
      note.status = 'added';
      note.ankiNoteId = sent.noteId;
    } catch (e) {
      error = String((e as Error).message ?? e);
      note.status = 'error';
      note.error = error;
    }
    await saveNote(note);
  } else if (st.anki.method === 'ankimobile') {
    note.status = 'added';
    await saveNote(note);
    location.href = ankiMobileUrl(st, values);
  }
  return { note, sent, error };
}

/** One-tap mining from the popup: default sentence, default image. */
export async function quickMine(result: TermResult, index: number, force?: 'new' | 'overwrite', doc?: Scan, extras: TermResult[] = []): Promise<MineOutcome> {
  const s = doc ?? scan.value!;
  const st = settings.value;
  const ctx = miningContext(s, index, st.display.hardLineBreaks);
  const values = await markerValues(result, { ...ctx, source: s.source }, extras);
  const image = await defaultImage(s, index, st.anki.image);
  return mineTerm(result, values, image, force, s);
}

export async function defaultImage(s: Scan, index: number, mode: ImageMode): Promise<Blob | null> {
  if (!s.canvas || mode === 'none') return null;
  const li = s.lineOf[index] ?? -1;
  return cropImage(s.canvas, mode === 'line' && li >= 0 ? s.lines[li] : null);
}
