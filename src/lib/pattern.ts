// Pattern search over dictionary headwords: wildcards, regular-expression syntax, and kanji
// described by their parts and stroke counts.
//
//   *通*        contains 通            ?通?       three characters, 通 in the middle
//   [食飲]む    either character       *(.)\\1*   a character twice in a row
//   <氵>        a kanji containing 氵   <氵言>     … containing both parts
//   <氵,10>     … with 10 strokes      <,8-12>    any kanji of 8 to 12 strokes
//   <いとへん>*  a part by its name      /…/        a raw regular expression
//
// Everything outside * ? < > is passed to the regular-expression engine as written.

export interface KanjiParts {
  /** kanji → its parts. */
  parts: Map<string, string>;
  strokes: Map<string, number>;
  /** Name of a part (いとへん) → the part. */
  names: Record<string, string>;
}

/** Reads the file the dictionary build writes: lines of "亜7｜一口" (kanji, strokes, parts). */
export function parseKanjiParts(json: { parts: string; names: Record<string, string> }): KanjiParts {
  const parts = new Map<string, string>(), strokes = new Map<string, number>();
  for (const line of json.parts.split('\n')) {
    const m = /^(.)(\d+)(.*)$/u.exec(line);
    if (!m) continue;
    parts.set(m[1], m[3]);
    strokes.set(m[1], Number(m[2]));
  }
  return { parts, strokes, names: json.names };
}

/** Full-width forms typed from a Japanese keyboard. */
const FULLWIDTH: Record<string, string> = { '＊': '*', '？': '?', '＜': '<', '＞': '>', '〈': '<', '〉': '>', '，': ',', '、': ',', '［': '[', '］': ']', '（': '(', '）': ')', '－': '-', '～': '-', '〜': '-', '／': '/', '．': '.' };
const normalize = (q: string) => q.trim().replace(/[＊？＜＞〈〉，、［］（）－～〜／．]/g, (c) => FULLWIDTH[c]).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

/** Is this search a pattern (and not a word to look up)? */
export function isPattern(q: string): boolean {
  const n = normalize(q);
  return /[*?<\[]/.test(n) || /^\/.+\/$/.test(n);
}

/** The same part as it is typed and as the data has it. A part with two forms matches either. */
const ALIAS: Record<string, string> = {
  亻: '⺅', 艹: '⺾', 艸: '⺾', '⺿': '⺾', 辶: '辶', '⻌': '辶', '⻍': '辶', 阝: '⻏⻖', '⺍': '⺌', 耂: '⺹', 丨: '｜', '|': '｜', 丿: 'ノ', 八: 'ハ',
  个: '𠆢', '𠂉': 'ノ',
};
const KANA_ONLY = /^[\u3041-\u3096\u30a1-\u30faー]+$/;
const toHira = (s: string) => s.replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));

/** The kanji a <…> description stands for. */
export function kanjiMatching(spec: string, db: KanjiParts): string[] {
  const [what = '', count = ''] = spec.split(',').map((x) => x.trim());
  let lo = 0, hi = Infinity;
  if (count) {
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(count);
    if (!m) throw new Error(`Stroke count not understood: ${count}`);
    lo = Number(m[1]);
    hi = Number(m[2] ?? m[1]);
  }
  // Each wanted part, as the alternatives that satisfy it.
  const wanted: string[] = [];
  for (const token of what.split(/\s+/).filter(Boolean)) {
    if (KANA_ONLY.test(token)) {
      const part = db.names[toHira(token)];
      if (!part) throw new Error(`No part called ${token}`);
      wanted.push(part);
    } else {
      for (const c of Array.from(token)) wanted.push(ALIAS[c] ?? c);
    }
  }
  if (!wanted.length && !count) throw new Error('Nothing inside < >');
  const out: string[] = [];
  for (const [k, parts] of db.parts) {
    const n = db.strokes.get(k) ?? 0;
    if (n < lo || n > hi) continue;
    if (wanted.every((alts) => Array.from(alts).some((p) => p === k || parts.includes(p)))) out.push(k);
  }
  return out;
}

/** Compiles a search pattern to a regular expression that must match a whole headword. */
export function compilePattern(query: string, db: KanjiParts): RegExp {
  const q = normalize(query);
  const raw = /^\/(.+)\/$/.exec(q);
  if (raw) return new RegExp(raw[1], 'u');
  let src = '';
  for (let i = 0; i < q.length; ) {
    const c = q[i];
    if (c === '\\') { src += q.slice(i, i + 2); i += 2; continue; }
    if (c === '*') { src += '.*'; i++; continue; }
    if (c === '?') { src += '.'; i++; continue; }
    if (c === '<') {
      const end = q.indexOf('>', i);
      if (end < 0) throw new Error('< without >');
      const set = kanjiMatching(q.slice(i + 1, end), db);
      src += set.length ? `[${set.join('')}]` : '(?!)';
      i = end + 1;
      continue;
    }
    src += c;
    i++;
  }
  return new RegExp(`^(?:${src})$`, 'u');
}

/** Headwords (one per line, commonest first) matching the pattern, up to `limit`. */
export function searchHeadwords(pattern: RegExp, headwords: string, limit = 200): { matches: string[]; more: boolean } {
  const matches: string[] = [];
  let start = 0;
  while (start < headwords.length) {
    let end = headwords.indexOf('\n', start);
    if (end < 0) end = headwords.length;
    const w = headwords.slice(start, end);
    start = end + 1;
    if (!pattern.test(w)) continue;
    if (matches.length >= limit) return { matches, more: true };
    matches.push(w);
  }
  return { matches, more: false };
}
