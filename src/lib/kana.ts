// Kana / kanji helpers. All functions are code-point aware so supplementary-plane
// kanji (CJK Extension B and beyond, e.g. 𠮷) are handled as single characters.

const HAN_RE = /\p{Script=Han}/u;
const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}ー]/u;
const JAPANESE_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー々〆〇ヵヶ]/u;

export function chars(s: string): string[] {
  return Array.from(s);
}

export function isKanji(c: string): boolean {
  return HAN_RE.test(c) || c === '々' || c === '〆' || c === 'ヶ';
}

export function isKana(c: string): boolean {
  return KANA_RE.test(c);
}

export function isJapanese(c: string): boolean {
  return JAPANESE_RE.test(c);
}

export function hasKanji(s: string): boolean {
  for (const c of s) if (isKanji(c)) return true;
  return false;
}

export function isHiragana(c: string): boolean {
  const cp = c.codePointAt(0)!;
  return cp >= 0x3041 && cp <= 0x3096;
}

export function isKatakana(c: string): boolean {
  const cp = c.codePointAt(0)!;
  return cp >= 0x30a1 && cp <= 0x30f6;
}

export function toHiragana(s: string): string {
  let out = '';
  for (const c of s) {
    const cp = c.codePointAt(0)!;
    out += cp >= 0x30a1 && cp <= 0x30f6 ? String.fromCodePoint(cp - 0x60) : c;
  }
  return out;
}

export function toKatakana(s: string): string {
  let out = '';
  for (const c of s) {
    const cp = c.codePointAt(0)!;
    out += cp >= 0x3041 && cp <= 0x3096 ? String.fromCodePoint(cp + 0x60) : c;
  }
  return out;
}

const HALF_KATA = 'ｦｧｨｩｪｫｬｭｮｯｰｱｲｳｴｵｶｷｸｹｺｻｼｽｾｿﾀﾁﾂﾃﾄﾅﾆﾇﾈﾉﾊﾋﾌﾍﾎﾏﾐﾑﾒﾓﾔﾕﾖﾗﾘﾙﾚﾛﾜﾝ';
const FULL_KATA = 'ヲァィゥェォャュョッーアイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワン';

/**
 * Normalizes OCR / user text for dictionary lookup:
 *  - NFC (maps CJK Compatibility Ideographs U+F900.. to their unified forms)
 *  - half-width katakana -> full-width (with voicing marks)
 *  - full-width ASCII -> ASCII
 */
export function normalizeText(s: string): string {
  let out = '';
  const arr = Array.from(s.normalize('NFC'));
  for (let i = 0; i < arr.length; i++) {
    const c = arr[i];
    const hk = HALF_KATA.indexOf(c);
    if (hk >= 0) {
      let k = FULL_KATA[hk];
      const next = arr[i + 1];
      // A voicing mark joins the kana only where that kana exists (ｳﾞ → ヴ, ｶﾞ → ガ; not ｱﾞ).
      const mark = next === 'ﾞ' ? '\u3099' : next === 'ﾟ' ? '\u309a' : '';
      const voiced = mark ? (k + mark).normalize('NFC') : '';
      if (voiced && Array.from(voiced).length === 1) { k = voiced; i++; }
      out += k;
      continue;
    }
    const cp = c.codePointAt(0)!;
    if (cp >= 0xff01 && cp <= 0xff5e) { out += String.fromCodePoint(cp - 0xfee0); continue; }
    if (c === '·' || c === '•') { out += '・'; continue; }
    out += c;
  }
  return out;
}

/**
 * Splits an expression/reading pair into furigana segments, e.g.
 * 食べ物 / たべもの -> [{t:'食', r:'た'}, {t:'べ'}, {t:'物', r:'もの'}]
 */
export interface FuriSeg { t: string; r?: string }

export function furiganaSegments(expression: string, reading: string): FuriSeg[] {
  if (!reading || expression === reading || !hasKanji(expression)) return [{ t: expression }];
  // Group expression into alternating kanji / kana runs.
  const groups: { t: string; kanji: boolean }[] = [];
  for (const c of expression) {
    const k = isKanji(c) || !isKana(c);
    const last = groups[groups.length - 1];
    if (last && last.kanji === k) last.t += c;
    else groups.push({ t: c, kanji: k });
  }
  const result = segment(groups, 0, toHiragana(reading), reading);
  return result ?? [{ t: expression, r: reading }];
}

function segment(groups: { t: string; kanji: boolean }[], gi: number, readingH: string, reading: string): FuriSeg[] | null {
  if (gi === groups.length) return readingH.length === 0 ? [] : null;
  const g = groups[gi];
  if (!g.kanji) {
    const kanaH = toHiragana(g.t);
    if (!readingH.startsWith(kanaH)) return null;
    const rest = segment(groups, gi + 1, readingH.slice(kanaH.length), reading.slice(kanaH.length));
    return rest ? [{ t: g.t }, ...rest] : null;
  }
  // kanji run: try every split length (at least one kana per kanji run)
  const maxLen = readingH.length - remainingMinKana(groups, gi + 1);
  for (let len = 1; len <= maxLen; len++) {
    const rest = segment(groups, gi + 1, readingH.slice(len), reading.slice(len));
    if (rest) return [{ t: g.t, r: reading.slice(0, len) }, ...rest];
  }
  return null;
}

function remainingMinKana(groups: { t: string; kanji: boolean }[], from: number): number {
  let n = 0;
  for (let i = from; i < groups.length; i++) n += groups[i].kanji ? 1 : groups[i].t.length;
  return n;
}

/** Anki-style furigana: 食[た]べ 物[もの] */
export function ankiFurigana(expression: string, reading: string): string {
  return furiganaSegments(expression, reading)
    .map((s, i) => (s.r ? `${i > 0 ? ' ' : ''}${s.t}[${s.r}]` : s.t))
    .join('');
}

/** HTML ruby furigana. */
export function rubyHtml(expression: string, reading: string): string {
  return furiganaSegments(expression, reading)
    .map((s) => (s.r ? `<ruby>${escapeHtml(s.t)}<rt>${escapeHtml(s.r)}</rt></ruby>` : escapeHtml(s.t)))
    .join('');
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

// --- Look-alikes offered when correcting a misread character -----------------------------------

const SMALL_KANA = 'あぁいぃうぅえぇおぉつっやゃゆゅよょわゎかゕけゖアァイィウゥエェオォツッヤャユュヨョワヮカヵケヶ';
const LOOKALIKES = ['ー一', 'ニ二', 'カ力', 'ロ口', 'エ工', 'タ夕', 'ト卜', 'ハ八', 'へヘ', 'りリ', 'ペぺ', 'べベ', 'ソン', 'シツ', 'クワ', 'チテ', 'ぬめ', 'れわね', 'るろ', 'はほ', 'さき', 'こに', 'いり'];

/**
 * Characters a kana (or a kanji shaped like one) is commonly confused with: its small / full-size
 * form, its voiced (゛) and half-voiced (゜) forms, then other look-alikes. Never includes `c`.
 */
export function kanaVariants(c: string): string[] {
  const out: string[] = [];
  const add = (x: string) => { if (x && x !== c && Array.from(x).length === 1 && !out.includes(x)) out.push(x); };
  const size = (x: string) => { const i = SMALL_KANA.indexOf(x); return i < 0 ? '' : SMALL_KANA[i ^ 1]; };
  if (/[\u3041-\u3096\u30a1-\u30fa]/.test(c)) {
    const plain = c.normalize('NFD')[0];
    const full = SMALL_KANA.indexOf(plain) % 2 === 1 ? size(plain) : plain;
    for (const b of [full, size(full)]) {
      if (!b) continue;
      add(b);
      for (const mark of ['\u3099', '\u309a']) add((b + mark).normalize('NFC'));
    }
  }
  const plain = c.normalize('NFD')[0];
  for (const g of LOOKALIKES) if (g.includes(c) || g.includes(plain)) for (const x of g) add(x);
  return out;
}

// --- Romaji typed into the search box ----------------------------------------------------------

const ROMAJI: Record<string, string> = (() => {
  const t: Record<string, string> = {
    a: 'あ', i: 'い', u: 'う', e: 'え', o: 'お', n: 'ん', vu: 'ゔ', '-': 'ー',
    shi: 'し', chi: 'ち', tsu: 'つ', fu: 'ふ', ji: 'じ', di: 'ぢ', du: 'づ', dzu: 'づ', wo: 'を', wa: 'わ',
    sha: 'しゃ', shu: 'しゅ', she: 'しぇ', sho: 'しょ', cha: 'ちゃ', chu: 'ちゅ', che: 'ちぇ', cho: 'ちょ',
    ja: 'じゃ', ju: 'じゅ', je: 'じぇ', jo: 'じょ', fa: 'ふぁ', fi: 'ふぃ', fe: 'ふぇ', fo: 'ふぉ',
    ti: 'てぃ', thi: 'てぃ', dhi: 'でぃ', tu: 'つ', si: 'し', zi: 'じ', hu: 'ふ', xtu: 'っ', ltu: 'っ',
  };
  const rows: [string, string][] = [
    ['k', 'かきくけこ'], ['g', 'がぎぐげご'], ['s', 'さしすせそ'], ['z', 'ざじずぜぞ'], ['t', 'たちつてと'], ['d', 'だぢづでど'],
    ['n', 'なにぬねの'], ['h', 'はひふへほ'], ['b', 'ばびぶべぼ'], ['p', 'ぱぴぷぺぽ'], ['m', 'まみむめも'], ['r', 'らりるれろ'],
  ];
  for (const [c, kana] of rows) 'aiueo'.split('').forEach((v, i) => { t[c + v] ??= kana[i]; });
  Object.assign(t, { ya: 'や', yu: 'ゆ', yo: 'よ' });
  // きゃ きゅ きょ …
  for (const [c, kana] of rows) for (const [v, y] of [['a', 'ゃ'], ['u', 'ゅ'], ['o', 'ょ']]) t[`${c}y${v}`] ??= kana[1] + y;
  for (const [v, y] of [['a', 'ゃ'], ['u', 'ゅ'], ['o', 'ょ']]) { t[`jy${v}`] = 'じ' + y; t[`sy${v}`] = 'し' + y; t[`ty${v}`] = 'ち' + y; t[`zy${v}`] = 'じ' + y; }
  return t;
})();

/**
 * Romaji as hiragana (Hepburn or kunrei: "shashin", "syasin", "gakkou", "kon'ya"), or null when
 * the text isn't all romaji.
 */
export function romajiToHiragana(input: string): string | null {
  const s = input.trim().toLowerCase();
  if (!s || !/^[a-z'\- ]+$/.test(s)) return null;
  let out = '';
  for (let i = 0; i < s.length; ) {
    const c = s[i];
    if (c === ' ' || c === "'") { i++; continue; }
    // っ: a doubled consonant (tch for cch)
    if (/[bcdfghjkmpqrstvwyz]/.test(c) && (s[i + 1] === c || (c === 't' && s[i + 1] === 'c'))) { out += 'っ'; i++; continue; }
    // ん before a consonant, at the end, or written nn / n'
    if (c === 'n' && (i + 1 >= s.length || !/[aiueoy]/.test(s[i + 1]))) { out += 'ん'; i += s[i + 1] === 'n' && !/[aiueoy]/.test(s[i + 2] ?? '') ? 2 : 1; continue; }
    let hit = '';
    for (const len of [3, 2, 1]) { const k = s.slice(i, i + len); if (ROMAJI[k]) { hit = k; break; } }
    if (!hit) return null;
    out += ROMAJI[hit];
    i += hit.length;
  }
  return out;
}
