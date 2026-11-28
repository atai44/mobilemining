import { describe, expect, it } from 'vitest';
import { compilePattern, isPattern, kanjiMatching, parseKanjiParts, searchHeadwords } from '../../src/lib/pattern';

const db = parseKanjiParts({
  parts: ['河8口氵亅一', '海9氵母毋', '語14言五口', '話13言口舌', '読14言士儿', '紙10糸氏', '花7⺅匕⺾', '通10マ用辶', '人2人', '時10日寺土寸', '々3々', '陽12⻖日勿'].join('\n'),
  names: { さんずい: '氵', いとへん: '糸' },
});
const words = ['通る', '交通', '通り道', '人々', '時時', '河', '海', '河海', '語る', '紙', '花', 'かみ', '読む', '太陽'].join('\n');
const find = (q: string) => searchHeadwords(compilePattern(q, db), words).matches;

describe('pattern search', () => {
  it('tells patterns from plain words', () => {
    expect(isPattern('通る')).toBe(false);
    expect(isPattern('taberu')).toBe(false);
    for (const q of ['*通*', '通？', '<氵>', '＜氵＞', '[食飲]む', '/^(.)\\1$/']) expect(isPattern(q)).toBe(true);
  });
  it('matches wildcards against whole words', () => {
    expect(find('*通*')).toEqual(['通る', '交通', '通り道']);
    expect(find('通*')).toEqual(['通る', '通り道']);
    expect(find('?通')).toEqual(['交通']);
    expect(find('＊通')).toEqual(['交通']);
  });
  it('keeps regular-expression syntax', () => {
    expect(find('[河海]')).toEqual(['河', '海']);
    expect(find('(.)\\1')).toEqual(['時時']);
    expect(find('/^(.)\\1$/')).toEqual(['時時']);
    expect(find('.々')).toEqual(['人々']);
  });
  it('finds kanji by parts, strokes and part names', () => {
    expect(kanjiMatching('氵', db)).toEqual(['河', '海']);
    expect(kanjiMatching('言口', db)).toEqual(['語', '話']);
    expect(kanjiMatching('言,14', db)).toEqual(['語', '読']);
    expect(kanjiMatching(',8-9', db)).toEqual(['河', '海']);
    expect(kanjiMatching('さんずい', db)).toEqual(['河', '海']);
    expect(kanjiMatching('亻', db)).toEqual(['花']);
    expect(kanjiMatching('阝', db)).toEqual(['陽']);
    expect(find('<氵><氵>')).toEqual(['河海']);
    expect(find('<いとへん>')).toEqual(['紙']);
    expect(find('＜言，１４＞*')).toEqual(['語る', '読む']);
    expect(find('<金>*')).toEqual([]);
  });
  it('reports what it cannot read', () => {
    expect(() => compilePattern('<氵', db)).toThrow();
    expect(() => compilePattern('<ふしぎへん>', db)).toThrow();
    expect(() => compilePattern('<氵,abc>', db)).toThrow();
  });
});
