import { describe, expect, it } from 'vitest';
import { deinflect } from '../../src/lib/deinflect';
import { ankiFurigana, furiganaSegments, normalizeText, toHiragana, isKanji, chars } from '../../src/lib/kana';
import { extractSentence, findAround, findTerms } from '../../src/lib/lookup';
import type { Entry } from '../../src/lib/db';
import { entryKeys } from '../../src/lib/db';

const has = (src: string, term: string) => deinflect(src).some((d) => d.term === term);
const reasonsFor = (src: string, term: string) => deinflect(src).find((d) => d.term === term)?.reasons;

describe('deinflect', () => {
  it.each([
    ['食べなかった', '食べる'],
    ['食べています', '食べる'],
    ['食べてた', '食べる'],
    ['食べさせられた', '食べる'],
    ['読んでいる', '読む'],
    ['読まない', '読む'],
    ['読める', '読む'],
    ['書いて', '書く'],
    ['泳いだ', '泳ぐ'],
    ['話した', '話す'],
    ['待って', '待つ'],
    ['死んだ', '死ぬ'],
    ['遊ばれた', '遊ぶ'],
    ['行った', '行く'],
    ['買いたくない', '買う'],
    ['来なかった', '来る'],
    ['こない', 'くる'],
    ['しました', 'する'],
    ['勉強する', '勉強'],
    ['高くなかった', '高い'],
    ['美しさ', '美しい'],
    ['やってしまった', 'やる'],
    ['忘れちゃった', '忘れる'],
    ['見られませんでした', '見る'],
    ['分からなければ', '分かる'],
    ['いらっしゃい', 'いらっしゃる'],
  ])('%s -> %s', (src, term) => {
    expect(has(src, term)).toBe(true);
  });

  it('records the inflection chain innermost-first', () => {
    expect(reasonsFor('食べなかった', '食べる')).toEqual(['negative', 'past']);
  });

  it('does not chain end-only rules after constrained ones', () => {
    // "stem" must not be applied on top of another rule
    expect(deinflect('食べた').filter((d) => d.term === '食べたる' && d.reasons.length > 1)).toHaveLength(0);
  });
});

describe('kana / furigana', () => {
  it('converts kana', () => {
    expect(toHiragana('カタカナ')).toBe('かたかな');
  });
  it('treats supplementary-plane kanji as single kanji', () => {
    expect(chars('𠮷野家')).toHaveLength(3);
    expect(isKanji('𠮷')).toBe(true);
  });
  it('normalizes compatibility ideographs and half-width kana', () => {
    expect(normalizeText('欄')).toBe('欄');
    expect(normalizeText('ｶﾞｲﾄﾞ')).toBe('ガイド');
    expect(normalizeText('ＡＢＣ')).toBe('ABC');
  });
  it('aligns furigana', () => {
    expect(furiganaSegments('食べ物', 'たべもの')).toEqual([{ t: '食', r: 'た' }, { t: 'べ' }, { t: '物', r: 'もの' }]);
    // A written kana that also occurs inside a reading: the even split, not the first one found
    expect(ankiFurigana('立待ち月', 'たちまちづき')).toBe('立待[たちま]ち 月[づき]');
    expect(ankiFurigana('受付け中', 'うけつけちゅう')).toBe('受付[うけつ]け 中[ちゅう]');
    expect(ankiFurigana('好き嫌い', 'すききらい')).toBe('好[す]き 嫌[きら]い');
    expect(ankiFurigana('物の怪', 'もののけ')).toBe('物[もの]の 怪[け]');
    expect(ankiFurigana('忌引き休暇', 'きびききゅうか')).toBe('忌引[きび]き 休暇[きゅうか]');
    // Spellings that sound the same, marks that aren't read, ヶ
    expect(ankiFurigana('道づれ', 'みちずれ')).toBe('道[みち]づれ');
    expect(ankiFurigana('あ・うんの呼吸', 'あうんのこきゅう')).toBe('あ・うんの 呼吸[こきゅう]');
    expect(ankiFurigana('関ヶ原', 'せきがはら')).toBe('関ヶ原[せきがはら]');
    expect(ankiFurigana('食べ物', 'たべもの')).toBe('食[た]べ 物[もの]');
    expect(ankiFurigana('お茶', 'おちゃ')).toBe('お 茶[ちゃ]');
    expect(ankiFurigana('ひらがな', 'ひらがな')).toBe('ひらがな');
  });
});

const fake: Entry[] = [
  { id: 1, k: [{ t: '食べる', c: 1, p: 10 }], r: [{ t: 'たべる', c: 1 }], s: [{ p: ['v1', 'vt'], g: ['to eat'] }] },
  { id: 2, k: [{ t: '食べ物', c: 1, p: 12 }], r: [{ t: 'たべもの' }], s: [{ p: ['n'], g: ['food'] }] },
  { id: 3, k: [{ t: '食' }], r: [{ t: 'しょく' }], s: [{ p: ['n'], g: ['meal'] }] },
  { id: 4, k: [{ t: '勉強', c: 1 }], r: [{ t: 'べんきょう' }], s: [{ p: ['n', 'vs', 'vt'], g: ['study'] }] },
  { id: 5, k: [{ t: '凄い' }], r: [{ t: 'すごい', c: 1 }], s: [{ p: ['adj-i'], g: ['amazing'], m: ['uk'] }] },
  { id: 6, k: [], r: [{ t: 'テレビ', c: 1 }], s: [{ p: ['n'], g: ['television'] }] },
];
const index = new Map<string, Entry[]>();
for (const e of fake) for (const k of entryKeys(e)) index.set(k, [...(index.get(k) ?? []), e]);
const lookup = async (keys: string[]) => new Map(keys.filter((k) => index.has(k)).map((k) => [k, index.get(k)!]));

describe('findTerms', () => {
  it('finds the longest deinflected match first', async () => {
    const r = await findTerms(chars('食べなかったよ'), 0, lookup);
    expect(r[0].expression).toBe('食べる');
    expect(r[0].length).toBe(6);
    expect(r[0].reasons).toEqual(['negative', 'past']);
    // Each dictionary entry's definitions appear once (they used to be doubled on cards)
    expect(r[0].definitions.length).toBe(1);
  });
  it('prefers longer compounds', async () => {
    const r = await findTerms(chars('食べ物が好き'), 0, lookup);
    expect(r[0].expression).toBe('食べ物');
    expect(r.map((x) => x.expression)).toContain('食');
  });
  it('handles suru-nouns', async () => {
    const r = await findTerms(chars('勉強しました'), 0, lookup);
    expect(r[0].expression).toBe('勉強');
  });
  it('keeps usually-kana words in kana and matches katakana via hiragana', async () => {
    expect((await findTerms(chars('すごかった'), 0, lookup))[0].expression).toBe('すごい');
    expect((await findTerms(chars('テレビを'), 0, lookup))[0].expression).toBe('テレビ');
  });
  it('stops at punctuation', async () => {
    const r = await findTerms(chars('食。べる'), 0, lookup);
    expect(r[0].expression).toBe('食');
  });
});

describe('extractSentence', () => {
  it('finds the sentence around a position, joining soft line breaks', () => {
    const t = chars('吾輩は猫である。名前は\nまだ無い。どこで');
    expect(extractSentence(t, 10).sentence).toBe('名前はまだ無い。');
  });
  it('respects quotes', () => {
    const t = chars('彼は「もう帰る。」と言った。');
    expect(extractSentence(t, 4).sentence).toBe('もう帰る。');
    expect(extractSentence(t, 12).sentence).toBe('彼は「もう帰る。」と言った。');
  });
});

describe('kanaVariants', () => {
  it('offers the small, voiced and half-voiced forms', async () => {
    const { kanaVariants } = await import('../../src/lib/kana');
    expect(kanaVariants('つ').slice(0, 2)).toEqual(['づ', 'っ']);
    expect(kanaVariants('っ')).toEqual(expect.arrayContaining(['つ', 'づ']));
    expect(kanaVariants('は')).toEqual(expect.arrayContaining(['ば', 'ぱ']));
    expect(kanaVariants('バ')).toEqual(expect.arrayContaining(['ハ', 'パ', '八']));
    expect(kanaVariants('ー')).toEqual(['一']);
    expect(kanaVariants('漢')).toEqual([]);
    for (const c of 'つっはバー') expect(kanaVariants(c)).not.toContain(c);
  });
});

describe('romajiToHiragana', () => {
  it('reads Hepburn and kunrei, doubled consonants and n', async () => {
    const { romajiToHiragana: r } = await import('../../src/lib/kana');
    expect(r('taberu')).toBe('たべる');
    expect(r('shashin')).toBe('しゃしん');
    expect(r('syasin')).toBe('しゃしん');
    expect(r('gakkou')).toBe('がっこう');
    expect(r('matcha')).toBe('まっちゃ');
    expect(r("kon'ya")).toBe('こんや');
    expect(r('konnichiha')).toBe('こんにちは');
    expect(r('onna')).toBe('おんな');
    expect(r('shinbun')).toBe('しんぶん');
    expect(r('ryokou')).toBe('りょこう');
    expect(r('tsuzuku')).toBe('つづく'.replace('づ', 'ず'));
    expect(r('hello!')).toBeNull();
    expect(r('日本')).toBeNull();
    expect(r('xq')).toBeNull();
  });
});

describe('words split across lines, and taps on the later part of a word', () => {
  const src = { builtin: lookup, crossLineBreaks: true };
  const around = (text: string, at: number) => findAround(chars(text), at, (i) => findTerms(chars(text), i, src), true);
  it('finds every kind of word across a line break when its first character is tapped', async () => {
    expect((await findTerms(chars('食べ\n物が好き'), 0, src))[0].expression).toBe('食べ物'); // noun
    expect((await findTerms(chars('勉\n強しました'), 0, src))[0].expression).toBe('勉強'); // noun + する
    expect((await findTerms(chars('食べなか\nった'), 0, src))[0].expression).toBe('食べる'); // verb
    expect((await findTerms(chars('すご\nい'), 0, src))[0].expression).toBe('すごい'); // adjective
    expect((await findTerms(chars('テレ\nビを'), 0, src))[0].expression).toBe('テレビ'); // katakana
  });
  it('takes the word of the line over one that runs into the next line (祿山 | 臣: not 山臣)', async () => {
    const r = (expression: string, span?: number) => [{ expression, length: 2, span } as never];
    const verse = chars('外祿山\n臣妾人');
    const look = async (i: number) => (i === 2 ? r('山臣', 3) : i === 1 ? r('祿山') : []);
    expect((await findAround(verse, 2, look, true)).results[0].expression).toBe('祿山');
    // No word of its own line ends there: the one across the break stays
    const prose = chars('外有山\n臣妾人');
    const look2 = async (i: number) => (i === 2 ? r('山臣', 3) : []);
    expect((await findAround(prose, 2, look2, true)).results[0].expression).toBe('山臣');
  });
  it('finds the word when its later part is tapped, also on the next line', async () => {
    const a = await around('食べ\n物が好き', 3); // 物, after the break
    expect([a.index, a.results[0].expression]).toEqual([0, '食べ物']);
    const b = await around('テレ\nビを', 3); // ビ
    expect([b.index, b.results[0].expression]).toEqual([0, 'テレビ']);
    const c = await around('毎日食べなかった', 6); // っ, inside the inflection
    expect([c.index, c.results[0].expression]).toEqual([2, '食べる']);
  });
  it('reads the words before the tap in order, so a word boundary is respected', async () => {
    // 食べ物|食: the 食 after 食べ物 starts a new word; 物食 is not looked for
    const a = await around('食べ物食', 3);
    expect([a.index, a.results[0].expression]).toEqual([3, '食']);
  });
  it('leaves a tap on the start of a word alone', async () => {
    const a = await around('毎日勉強した', 2);
    expect([a.index, a.results[0].expression]).toEqual([2, '勉強']);
    const b = await around('食べ物。勉強', 4); // nothing is read back across punctuation
    expect(b.index).toBe(4);
  });
});

describe('text files', () => {
  it('reads subtitle files as plain lines', async () => {
    const { subtitleLines, paginate } = await import('../../src/lib/textFormats');
    const srt = '1\n00:00:01,000 --> 00:00:02,500\n<i>こんにちは</i>\n\n2\n00:00:03,000 --> 00:00:04,000\nお元気ですか。\nはい。\n';
    expect(subtitleLines(srt, 'srt')).toEqual(['こんにちは', 'お元気ですか。\nはい。']);
    const ass = '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,{\\an8}今日は、いい天気\\Nですね\nComment: 0,0:00:00.00,0:00:00.00,Default,,0,0,0,,note';
    expect(subtitleLines(ass, 'ass')).toEqual(['今日は、いい天気\nですね']);
    expect(paginate([['a', '', 'b'], ['c']])).toEqual(['a\nb', 'c']);
    const long = Array.from({ length: 10 }, () => 'あ'.repeat(600));
    expect(paginate([long]).length).toBeGreaterThan(1);
  });
});

describe('merging two results into one card', () => {
  it('adds the other result\'s definitions and reading, and leaves structured fields alone', async () => {
    const { mergeMarkerValues } = await import('../../src/lib/anki');
    const a = { expression: '辛い', reading: 'からい', furigana: '<ruby>辛<rt>から</rt></ruby>い', glossary: '<ol><li>spicy</li></ol>', 'glossary-plain': 'spicy', sentence: '辛い。' };
    const b = { expression: '辛い', reading: 'つらい', furigana: '<ruby>辛<rt>つら</rt></ruby>い', glossary: '<ol><li>painful</li></ol>', 'glossary-plain': 'painful', sentence: '辛い。' };
    const m = mergeMarkerValues(a, b);
    expect(m.expression).toBe('辛い');
    expect(m.furigana).toBe(a.furigana);
    expect(m.sentence).toBe(a.sentence);
    expect(m.reading).toBe('からい<br>つらい');
    expect(m.glossary).toContain('spicy');
    expect(m.glossary).toContain('辛い【つらい】');
    expect(m.glossary.indexOf('spicy')).toBeLessThan(m.glossary.indexOf('painful'));
    expect(m['glossary-plain']).toBe('spicy\n辛い【つらい】\npainful');
  });
});

describe('Chinese', () => {
  it('writes pinyin with tone marks', async () => {
    const { pinyin } = await import('../../src/lib/zh');
    expect(pinyin('pin3 zhi4')).toBe('pǐnzhì');
    expect(pinyin('gu3 ci2')).toBe('gǔcí');
    expect(pinyin('jie3 jie5')).toBe('jiějie');
    expect(pinyin('yi1 lu:4')).toBe('yīlǜ');
    expect(pinyin('xia4hai2')).toBe('xiàhái');
    expect(pinyin('liu2 shui3')).toBe('liúshuǐ');
    expect(pinyin('Zhong1 guo2')).toBe('Zhōngguó');
    expect(pinyin('dou4 fu5')).toBe('dòufu');
  });
  it('finds the longest word, in the form it was read in, with Taiwan readings first when asked', async () => {
    const { findTermsZh, BUILTIN_CEDICT } = await import('../../src/lib/zh');
    const rows = [
      { id: 1, t: '圖書館', s: '图书馆', p: 'tu2 shu1 guan3', d: ['library'], keys: ['圖書館', '图书馆'] },
      { id: 2, t: '圖書', s: '图书', p: 'tu2 shu1', d: ['books'], keys: ['圖書', '图书'] },
      { id: 3, t: '下頦', s: '下颏', p: 'xia4 ke1', tw: 'xia4hai2', d: ['chin', 'Taiwan pr. [xia4hai2]'], keys: ['下頦', '下颏'] },
    ];
    const builtinZh = async (keys: string[]) => new Map(keys.map((k) => [k, rows.filter((r) => r.keys.includes(k))] as const).filter(([, v]) => v.length));
    const simp = await findTermsZh(Array.from('图书馆在哪里'), 0, { builtinZh });
    expect(simp.map((r) => [r.expression, r.reading, r.length])).toEqual([['图书馆', 'túshūguǎn', 3], ['图书', 'túshū', 2]]);
    expect(simp[0].alternates).toEqual(['圖書館']);
    expect(simp[0].definitions[0]).toMatchObject({ dict: BUILTIN_CEDICT, glossary: ['library'] });
    const trad = await findTermsZh(Array.from('圖書館'), 0, { builtinZh });
    expect(trad[0].expression).toBe('圖書館');
    const tw = await findTermsZh(Array.from('下頦'), 0, { builtinZh, taiwan: true });
    expect(tw[0].reading).toBe('xiàhái (CH: xiàkē)');
    expect(tw[0].definitions[0].glossary).toEqual(['chin']);
  });
});

import { ownQuoteOfTheDay, OWN_MAX } from '../../src/lib/quotes';
describe('the day\'s sentence from the user\'s cards', () => {
  const cards = [
    { sentence: '短い。', expression: '短い' },
    { sentence: '<b>吾輩</b>は猫である。名前はまだ無い。', expression: '吾輩' },
    { sentence: 'あ'.repeat(OWN_MAX + 1), expression: '長い' },
    { sentence: 'どこで生れたかとんと見当がつかぬ。', expression: '見当' },
    { sentence: '昨日は図書館で本を読まなかった。', expression: '図書館' },
  ];
  it('takes only sentences that fit, without markup', () => {
    const texts = new Set<string>();
    for (let d = 0; d < 9; d++) texts.add(ownQuoteOfTheDay(cards, new Date(2026, 0, 1 + d))!.text);
    expect([...texts].sort()).toEqual(['どこで生れたかとんと見当がつかぬ。', '吾輩は猫である。名前はまだ無い。', '昨日は図書館で本を読まなかった。'].sort());
  });
  it('is the same all day and has nothing to show without a fitting sentence', () => {
    expect(ownQuoteOfTheDay(cards, new Date(2026, 0, 5, 1))).toEqual(ownQuoteOfTheDay(cards, new Date(2026, 0, 5, 23)));
    expect(ownQuoteOfTheDay([{ sentence: '短い。' }])).toBeNull();
  });
});

import { marksOf } from '../../src/lib/marks';
describe('new-word marks', () => {
  const spans = [
    { start: 0, end: 2, word: '薄暗い', forms: ['薄暗い', '薄暗'] },
    { start: 5, end: 7, word: '記憶', forms: ['記憶'] },
    { start: 9, end: 11, word: '薄暗い', forms: ['薄暗い', '薄暗'] },
    { start: 12, end: 14, word: '書生', forms: ['書生'] },
  ];
  it('marks a word once a page, where it first comes up, and never a word the user has', () => {
    const { marks, words } = marksOf(spans, new Set(['記憶']));
    expect([...marks]).toEqual([0, 1, 12, 13]);
    expect(words.get(1)).toBe('薄暗い');
  });
  it('drops a word as soon as it joins the known list', () => {
    const known = new Set<string>();
    expect(marksOf(spans, known).marks.size).toBe(6);
    known.add('薄暗');
    expect([...marksOf(spans, known).marks]).toEqual([5, 6, 12, 13]);
  });
});

describe('review fixes', () => {
  it('half-width katakana take a voicing mark only where the voiced kana exists', async () => {
    const { normalizeText } = await import('../../src/lib/kana');
    expect(normalizeText('ｳﾞｧｲｵﾘﾝ')).toBe('ヴァイオリン');
    expect(normalizeText('ｶﾞﾊﾟ')).toBe('ガパ');
    expect(normalizeText('ｱﾞ')).toBe('アﾞ');
  });
  it('image sizes from a dictionary cannot break out of the style attribute', async () => {
    const { renderGlossaryItem } = await import('../../src/lib/yomitan/render');
    const html = renderGlossaryItem({ type: 'image', path: 'a.png', width: '10px" onerror="alert(1)" data-x="' } as never, { dict: 'd' } as never);
    expect(html).not.toContain('onerror="');
    expect(renderGlossaryItem({ type: 'image', path: 'a.png', width: 12, height: 3 } as never, { dict: 'd' } as never)).toContain('width:12px;height:3px');
  });
});

describe('OCR hot paths give the same output as the plain versions', () => {
  it('ctcDecode', async () => {
    const { ctcDecode } = await import('../../src/lib/ocr/pipeline');
    const T = 60, C = 400;
    let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const data = new Float32Array(T * C);
    for (let t = 0; t < T; t++) {
      const kind = rnd();
      const row = new Float32Array(C);
      if (kind < 0.6) { row[0] = 0.9 + rnd() * 0.09; row[1 + Math.floor(rnd() * (C - 1))] = 1 - row[0]; }
      else if (kind < 0.8) { const c = 1 + Math.floor(rnd() * (C - 1)); row[c] = 0.999; row[0] = 0.001; }
      else { let sum = 0; for (let c = 0; c < C; c++) { row[c] = rnd() ** 8; sum += row[c]; } for (let c = 0; c < C; c++) row[c] /= sum; }
      data.set(row, t * C);
    }
    const dict = Array.from({ length: C }, (_, i) => (i ? String.fromCodePoint(0x4e00 + i) : ''));
    // The plain decode: best class per step, every alternative of 0.5% or more looked for.
    const plain: { c: string; p: number; t: number; alts?: { c: string; p: number }[] }[] = [];
    let prev = 0;
    for (let t = 0; t < T; t++) {
      let best = 0, bestP = -Infinity;
      for (let c = 0; c < C; c++) if (data[t * C + c] > bestP) { bestP = data[t * C + c]; best = c; }
      if (best !== 0 && best !== prev) {
        const top = Array.from({ length: C - 1 }, (_, i) => ({ c: i + 1, p: data[t * C + i + 1] })).filter((a) => a.c !== best && a.p >= 0.005).sort((a, b) => b.p - a.p).slice(0, 12);
        const alts = top.filter((a, i) => i < 5 || a.p >= 0.05).map((a) => ({ c: dict[a.c], p: a.p }));
        plain.push({ c: dict[best], p: bestP, t, ...(alts.length ? { alts } : {}) });
      }
      prev = best;
    }
    expect(ctcDecode({ data, dims: [1, T, C] }, dict)).toEqual(plain);
    expect(plain.length).toBeGreaterThan(5);
  });
  it('recTensor', async () => {
    const { recTensor } = await import('../../src/lib/ocr/pipeline');
    const w = 200, h = 90, data = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < data.length; i++) data[i] = (i * 2654435761) >>> 24;
    for (const quad of [[{ x: 5, y: 8 }, { x: 190, y: 20 }, { x: 186, y: 70 }, { x: 1, y: 58 }], [{ x: -3, y: 30 }, { x: 40, y: 30 }, { x: 40, y: 44 }, { x: -3, y: 44 }]] as const) {
      const out = recTensor({ data, width: w, height: h }, quad as never);
      const [, , H, W] = out.dims, plane = H * W;
      const [p0, p1, , p3] = quad, du = { x: p1.x - p0.x, y: p1.y - p0.y }, dv = { x: p3.x - p0.x, y: p3.y - p0.y };
      const ss = Math.max(Math.hypot(du.x, du.y) / W, Math.hypot(dv.x, dv.y) / H) > 1.8 ? 2 : 1;
      const px = (x: number, y: number, c: number) => {
        x = Math.min(Math.max(x, 0), w - 1); y = Math.min(Math.max(y, 0), h - 1);
        const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1), fx = x - x0, fy = y - y0;
        return (data[(y0 * w + x0) * 4 + c] * (1 - fx) + data[(y0 * w + x1) * 4 + c] * fx) * (1 - fy) + (data[(y1 * w + x0) * 4 + c] * (1 - fx) + data[(y1 * w + x1) * 4 + c] * fx) * fy;
      };
      let worst = 0;
      for (let y = 0; y < H; y += 5) for (let x = 0; x < W; x += 3) for (let c = 0; c < 3; c++) {
        let v = 0;
        for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) v += px(p0.x + ((x + (sx + 0.5) / ss) / W) * du.x + ((y + (sy + 0.5) / ss) / H) * dv.x - 0.5, p0.y + ((x + (sx + 0.5) / ss) / W) * du.y + ((y + (sy + 0.5) / ss) / H) * dv.y - 0.5, c);
        worst = Math.max(worst, Math.abs(out.data[(2 - c) * plane + y * W + x] - (v / (ss * ss * 127.5) - 1)));
      }
      expect(worst).toBeLessThan(1e-6);
    }
  });
});

describe('a kana match folded into its kanji entry', () => {
  it('moves the built-in definition once and leaves other dictionaries with the kana form', async () => {
    const y = (dict: string, expression: string, id: number) => ({ id, dict, expression, reading: 'たべる', definitionTags: [], rules: ['v1'], score: 0, glossary: ['to eat'], termTags: [] });
    const terms = [y('Jitendex', '食べる', 2001), y('KanaDict', 'たべる', 2002)];
    const r = await findTerms(chars('たべる'), 0, {
      builtin: lookup,
      yomitan: async (keys) => new Map(keys.filter((k) => k === 'たべる').map((k) => [k, terms])),
      dictOrder: ['Jitendex', 'JMdict (built-in)', 'KanaDict'],
    });
    const kanji = r.find((x) => x.expression === '食べる')!, kana = r.find((x) => x.expression === 'たべる')!;
    expect(kanji.definitions.map((d) => d.dict)).toEqual(['Jitendex', 'JMdict (built-in)']);
    expect(kana.definitions.map((d) => d.dict)).toEqual(['KanaDict']);
    expect(kana.entry).toBeUndefined();
    expect(kana.senses).toEqual([]);
    expect(kana.common).toBe(false);
  });
});

describe('handwriting', async () => {
  const { readFileSync } = await import('node:fs');
  const { Recog, candidates } = await import('../../src/lib/handwriting');
  const csv = new TextDecoder().decode(readFileSync(new URL('../../public/handwriting/strokes.csv', import.meta.url)));
  const rec = Recog(csv);
  const A = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_';
  const rows = new Map(csv.trim().split('\n').slice(1).map((l) => { const i = l.indexOf(','); return [l.slice(0, i), l.slice(i + 1)] as const; }));
  /** The template's strokes on a 300px pad, pushed about a little, optionally out of order. */
  const drawn = (ch: string, shuffle = false) => {
    const s = rows.get(ch)!, st: [number, number][][] = [];
    for (let i = 0; i < s.length; i += 10) st.push([0, 2, 4, 6, 8].map((k): [number, number] => [40 + A.indexOf(s[i + k]) / 63 * 220 + ((i + k) % 7) - 3, 40 + A.indexOf(s[i + k + 1]) / 63 * 220 + ((i * 3 + k) % 5) - 2]));
    return shuffle ? st.reverse() : st;
  };
  it('has kana, old kana and kanji, each once', () => {
    for (const c of 'あんアンがパヴゐゑヰヱゝヽ々猫鬱龍们學') expect(rec.has(c), c).toBe(true);
    expect(new Set(rows.keys()).size).toBe(csv.trim().split('\n').length - 1);
  });
  it('reads kana and kanji', () => {
    for (const c of 'あきすねをアシツンゐヱ猫語鬱') expect(rec.match(drawn(c), 3).map((m) => m.k), c).toContain(c);
    for (const c of 'あ猫語') expect(rec.match(drawn(c), 1)[0].k).toBe(c);
  });
  it('does not mind the stroke order', () => {
    expect(rec.match(drawn('語', true), 1)[0].k).toBe('語');
  });
  it('offers the small kana beside the full-size one', () => {
    const c = candidates(rec, drawn('つ'));
    expect(c.indexOf('っ')).toBe(c.indexOf('つ') + 1);
  });
});
