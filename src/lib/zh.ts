// Chinese: pinyin, and looking words up. Chinese has no endings to undo, so a lookup is the
// longest run of characters from the tapped one that is a dictionary word. A word is found by
// its traditional or its simplified form, and is given back in the form it was read in.
import type { ZhEntry } from './db';
import { scanWindow, type Definition, type LookupSources, type TermResult } from './lookup';
import { parseFrequency } from './lookup';
import type { YTerm } from './yomitan/types';

import { BUILTIN_CEDICT } from './settings';
export { BUILTIN_CEDICT };

const TONES: Record<string, string> = { a: 'āáǎàa', e: 'ēéěèe', i: 'īíǐìi', o: 'ōóǒòo', u: 'ūúǔùu', ü: 'ǖǘǚǜü' };

/** One syllable with a tone number ("zhong1", "lu:4", "r5") with its tone mark ("zhōng", "lǜ", "r"). */
export function pinyinSyllable(s: string): string {
  const m = /^([a-zü:]+?)([1-5])?$/i.exec(s.replace(/u:/gi, 'ü').replace(/v/g, 'ü'));
  if (!m) return s;
  const body = m[1], tone = Number(m[2] ?? 5);
  if (tone === 5) return body;
  const low = body.toLowerCase();
  // The mark goes on a or e; on the o of ou; otherwise on the last vowel.
  let at = low.search(/[ae]/);
  if (at < 0) at = low.indexOf('ou');
  if (at < 0) for (let i = low.length - 1; i >= 0; i--) if ('aeiouü'.includes(low[i])) { at = i; break; }
  if (at < 0) return body;
  const marked = TONES[low[at]][tone - 1];
  return body.slice(0, at) + (body[at] === low[at] ? marked : marked.toUpperCase()) + body.slice(at + 1);
}

/** CC-CEDICT pinyin ("pin3 zhi4", "xia4hai2") as it is usually written ("pǐnzhì"). */
export function pinyin(numbered: string): string {
  return numbered.split(/\s+/).flatMap((w) => w.match(/[a-zü:]+[1-5]?|[^a-zü:1-5]+/gi) ?? [w]).map(pinyinSyllable).join('');
}

/** Pinyin references inside definitions ("CL:個|个[ge4]") with tone marks. */
const prettyDef = (d: string) => d.replace(/\[([a-z:0-9 ]+)\]/gi, (_, p: string) => `[${pinyin(p)}]`);

export interface ZhSources extends Omit<LookupSources, 'builtin'> {
  builtinZh?: ((keys: string[]) => Promise<Map<string, ZhEntry[]>>) | null;
  /** Show Taiwan's pronunciation first where it differs from the mainland's. */
  taiwan?: boolean;
}

export async function findTermsZh(text: string[], start: number, src: ZhSources, maxResults = 24): Promise<TermResult[]> {
  const order = src.dictOrder ?? [BUILTIN_CEDICT];
  const rank = (dict: string) => { const i = order.indexOf(dict); return i < 0 ? order.length : i; };
  const win = scanWindow(text, start, 12, !!src.crossLineBreaks);
  if (!win.length) return [];
  const winIndex = win.index ?? win.map((_, i) => start + i);
  const prefixes = win.map((_, i) => win.slice(0, i + 1).join(''));
  const [found, yfound] = await Promise.all([
    src.builtinZh ? src.builtinZh(prefixes) : Promise.resolve(new Map<string, ZhEntry[]>()),
    src.yomitan ? src.yomitan(prefixes) : Promise.resolve(new Map<string, YTerm[]>()),
  ]);
  type Group = TermResult & { key: string; ids: Set<string> };
  const groups = new Map<string, Group>();
  const group = (expression: string, reading: string, length: number, alternates: string[]): Group => {
    const key = expression + '\u0000' + reading.replace(/\s+/g, '').toLowerCase();
    let g = groups.get(key);
    if (!g) {
      g = { key, ids: new Set(), length, source: expression, term: expression, reasons: [], expression, reading, senses: [], definitions: [], frequencies: [], pitches: [], common: false, priority: 1000, score: 0, alternates };
      groups.set(key, g);
    }
    return g;
  };
  prefixes.forEach((word, i) => {
    const length = i + 1;
    for (const e of found.get(word) ?? []) {
      const cn = pinyin(e.p), tw = e.tw ? pinyin(e.tw) : '';
      const reading = tw && tw !== cn ? (src.taiwan ? `${tw} (CH: ${cn})` : `${cn} (TW: ${tw})`) : cn;
      const g = group(word, reading, length, [e.t, e.s].filter((f) => f !== word));
      if (g.ids.has('z' + e.id)) continue;
      g.ids.add('z' + e.id);
      g.definitions.push({ dict: BUILTIN_CEDICT, glossary: e.d.filter((d) => !/^Taiwan pr\./.test(d)).map(prettyDef), tags: [], termTags: [], score: 0, sequence: e.id } satisfies Definition);
    }
    for (const t of yfound.get(word) ?? []) {
      if (t.expression !== word) continue; // found by its reading: not a match for Chinese text
      const g = group(word, t.reading || '', length, []);
      if (g.ids.has('y' + t.id)) continue;
      g.ids.add('y' + t.id);
      g.score = Math.max(g.score, t.score);
      g.definitions.push({ dict: t.dict, glossary: t.glossary, tags: t.definitionTags, termTags: t.termTags, score: t.score, sequence: t.sequence });
    }
  });
  const results = [...groups.values()];
  // An imported dictionary without readings joins the entry that has one for the same word.
  for (const g of results) {
    if (g.reading) continue;
    const host = results.find((h) => h !== g && h.expression === g.expression && h.reading);
    if (host) { host.definitions.push(...g.definitions); groups.delete(g.key); }
  }
  const out = [...groups.values()];
  for (const g of out) g.definitions.sort((a, b) => rank(a.dict) - rank(b.dict) || b.score - a.score);
  if (src.meta && out.length) {
    const meta = await src.meta([...new Set(out.map((g) => g.expression))]);
    for (const g of out) {
      for (const m of meta.get(g.expression) ?? []) {
        if (m.mode !== 'freq') continue;
        const f = parseFrequency(m.data, g.reading) ?? parseFrequency((m.data as { frequency?: unknown })?.frequency ?? m.data, '');
        if (f) g.frequencies.push({ dict: m.dict, ...f });
      }
      g.frequencies.sort((a, b) => rank(a.dict) - rank(b.dict) || a.value - b.value);
    }
  }
  out.sort((a, b) => b.length - a.length || rank(a.definitions[0]?.dict ?? '') - rank(b.definitions[0]?.dict ?? '') || b.score - a.score);
  return out.slice(0, maxResults).map(({ key: _k, ids: _i, ...r }) => ({ ...r, span: winIndex[r.length - 1] - start + 1 }) as TermResult);
}

/** CC-CEDICT entries as results (for searches that find entries, not text), written in the script in use. */
export function zhEntryResults(entries: ZhEntry[], taiwan: boolean): TermResult[] {
  return entries.map((e) => {
    const word = taiwan ? e.t : e.s;
    const cn = pinyin(e.p), tw = e.tw ? pinyin(e.tw) : '';
    const reading = tw && tw !== cn ? (taiwan ? `${tw} (CH: ${cn})` : `${cn} (TW: ${tw})`) : cn;
    const length = Array.from(word).length;
    return {
      length, span: length, source: word, term: word, reasons: [], expression: word, reading, senses: [], frequencies: [], pitches: [], common: false, priority: 1000, score: 0,
      alternates: [e.t, e.s].filter((f) => f !== word),
      definitions: [{ dict: BUILTIN_CEDICT, glossary: e.d.filter((d) => !/^Taiwan pr\./.test(d)).map(prettyDef), tags: [], termTags: [], score: 0, sequence: e.id }],
    } satisfies TermResult;
  });
}
