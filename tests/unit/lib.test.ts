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
