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
  // Group expression into alternating kanji / kana runs. ヶ and ヵ are read (か, が, こ), like kanji.
  const groups: Run[] = [];
  for (const c of expression) {
    const k = isKanji(c) || !isKana(c) || c === 'ヶ' || c === 'ヵ';
    const last = groups[groups.length - 1];
    if (last && last.kanji === k) { last.t += c; last.n++; }
    else groups.push({ t: c, kanji: k, n: 1 });
  }
  // Marks between words (あ・うんの呼吸) are written but not read.
  for (const g of groups) if (g.kanji && /^[・･\s=＝、,]+$/.test(g.t)) g.silent = true;
  const result = segment(groups, Array.from(reading));
  return result ?? [{ t: expression, r: reading }];
}

const CANNOT_START = /^[ぁぃぅぇぉっゃゅょゎんァィゥェォッャュョヮンー]$/;
const PARTICLE = /^[のにとはをがも]$/;
interface Run { t: string; kanji: boolean; n: number; silent?: boolean }

/** Kana as they are compared: hiragana, with the spellings that sound the same taken as one. */
const sound = (c: string) => { const h = toHiragana(c); return h === 'ぢ' ? 'じ' : h === 'づ' ? 'ず' : h; };

/** How many reading characters the kana run `t` covers from `pos`, or -1 when it isn't read there. */
function kanaAt(t: string, reading: string[], pos: number): number {
  let p = pos;
  for (const c of t) {
    const r = reading[p];
    if (r === undefined) return -1;
    // A long mark stands for whichever vowel the reading spells out (ラーメン / らあめん).
    if (sound(c) !== sound(r) && c !== 'ー') return -1;
    p++;
  }
  return p - pos;
}

/**
 * The split of the reading over the runs. Kana that are written out must be read where they
 * stand, which often leaves one choice; when the same kana also occurs inside a neighbouring
 * reading (立待ち月 たちまちづき: the ち of たち, or the written ち?), the split that spreads the
 * reading most evenly over the kanji wins (立待 たちま, 月 づき; not 立待 た, 月 まちづき).
 */
function segment(groups: Run[], reading: string[]): FuriSeg[] | null {
  const memo = new Map<number, { cost: number; segs: FuriSeg[] } | null>();
  const best = (gi: number, pos: number): { cost: number; segs: FuriSeg[] } | null => {
    if (gi === groups.length) return pos === reading.length ? { cost: 0, segs: [] } : null;
    const key = gi * 1000 + pos;
    const known = memo.get(key);
    if (known !== undefined) return known;
    const g = groups[gi];
    let out: { cost: number; segs: FuriSeg[] } | null = null;
    if (g.silent) {
      const rest = best(gi + 1, pos);
      out = rest && { cost: rest.cost, segs: [{ t: g.t }, ...rest.segs] };
    } else if (!g.kanji) {
      const n = kanaAt(g.t, reading, pos);
      const rest = n < 0 ? null : best(gi + 1, pos + n);
      out = rest && { cost: rest.cost, segs: [{ t: g.t }, ...rest.segs] };
    } else {
      // No reading starts with a small kana, ん or a long mark: those belong to what is before.
      for (let len = CANNOT_START.test(reading[pos] ?? '') ? Infinity : 1; pos + len <= reading.length; len++) {
        const rest = best(gi + 1, pos + len);
        if (!rest) continue;
        const cost = rest.cost + (len * len) / g.n;
        // Equally even splits: kana written out are read as early as they can be (好き嫌い
        // す・き・きら), except a particle, which follows a whole word (物の怪 もの・の・け).
        if (!out || cost < out.cost || (cost === out.cost && PARTICLE.test(groups[gi + 1]?.t ?? ''))) out = { cost, segs: [{ t: g.t, r: reading.slice(pos, pos + len).join('') }, ...rest.segs] };
      }
    }
    memo.set(key, out);
    return out;
  };
  return best(0, 0)?.segs ?? null;
}

/** Can the reading be laid over the expression (its written kana read where they stand)? */
export function readingFits(expression: string, reading: string): boolean {
  const segs = furiganaSegments(expression, reading);
  return segs.length > 1 || segs[0].t !== expression || !Array.from(expression).some(isKana);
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
