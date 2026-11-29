// Opening lines of works in the public domain (Aozora Bunko has their full texts): one a day, as
// sample text.
export interface Quote { text: string; work: string; author: string }

const QUOTES: Quote[] = [
  { text: '吾輩は猫である。名前はまだ無い。', work: '吾輩は猫である', author: '夏目漱石' },
  { text: '親譲りの無鉄砲で小供の時から損ばかりしている。', work: '坊っちゃん', author: '夏目漱石' },
  { text: '山路を登りながら、こう考えた。智に働けば角が立つ。情に棹させば流される。', work: '草枕', author: '夏目漱石' },
  { text: 'ある日の暮方の事である。一人の下人が、羅生門の下で雨やみを待っていた。', work: '羅生門', author: '芥川龍之介' },
  { text: '禅智内供の鼻と云えば、池の尾で知らない者はない。', work: '鼻', author: '芥川龍之介' },
  { text: 'メロスは激怒した。必ず、かの邪智暴虐の王を除かなければならぬと決意した。', work: '走れメロス', author: '太宰治' },
  { text: '恥の多い生涯を送って来ました。', work: '人間失格', author: '太宰治' },
  { text: 'ではみなさんは、そういうふうに川だと云われたり、乳の流れたあとだと云われたりしていたこのぼんやりと白いものがほんとうは何かご承知ですか。', work: '銀河鉄道の夜', author: '宮沢賢治' },
  { text: '二人の若い紳士が、すっかりイギリスの兵隊のかたちをして、ぴかぴかする鉄砲をかついで、白熊のような犬を二疋つれて、だいぶ山奥の、木の葉のかさかさしたとこを、こんなことを云いながら、あるいておりました。', work: '注文の多い料理店', author: '宮沢賢治' },
  { text: '石炭をば早や積み果てつ。', work: '舞姫', author: '森鷗外' },
  { text: '高瀬舟は京都の高瀬川を上下する小舟である。', work: '高瀬舟', author: '森鷗外' },
  { text: '木曾路はすべて山の中である。', work: '夜明け前', author: '島崎藤村' },
  { text: 'えたいの知れない不吉な塊が私の心を始終圧えつけていた。', work: '檸檬', author: '梶井基次郎' },
  { text: '桜の樹の下には屍体が埋まっている！', work: '桜の樹の下には', author: '梶井基次郎' },
];

// (Classical works as they are usually printed, in traditional characters; the modern ones in the
// simplified characters of their current editions.)
const QUOTES_ZH: Quote[] = [
  { text: '話說天下大勢，分久必合，合久必分。', work: '三國演義', author: '羅貫中' },
  { text: '學而時習之，不亦說乎？有朋自遠方來，不亦樂乎？', work: '論語', author: '孔子' },
  { text: '道可道，非常道；名可名，非常名。', work: '道德經', author: '老子' },
  { text: '北冥有魚，其名為鯤。鯤之大，不知其幾千里也。', work: '逍遙遊', author: '莊子' },
  { text: '滿紙荒唐言，一把辛酸淚。都云作者痴，誰解其中味？', work: '紅樓夢', author: '曹雪芹' },
  { text: '床前明月光，疑是地上霜。舉頭望明月，低頭思故鄉。', work: '靜夜思', author: '李白' },
  { text: '白日依山盡，黃河入海流。欲窮千里目，更上一層樓。', work: '登鸛雀樓', author: '王之渙' },
  { text: '春眠不覺曉，處處聞啼鳥。夜來風雨聲，花落知多少。', work: '春曉', author: '孟浩然' },
  { text: '在我的后园，可以看见墙外有两株树，一株是枣树，还有一株也是枣树。', work: '秋夜', author: '鲁迅' },
  { text: '我冒了严寒，回到相隔二千余里，别了二十余年的故乡去。', work: '故乡', author: '鲁迅' },
  { text: '今天晚上，很好的月光。', work: '狂人日记', author: '鲁迅' },
  { text: '我与父亲不相见已二年余了，我最不能忘记的是他的背影。', work: '背影', author: '朱自清' },
  { text: '这几天心里颇不宁静。', work: '荷塘月色', author: '朱自清' },
  { text: '燕子去了，有再来的时候；杨柳枯了，有再青的时候；桃花谢了，有再开的时候。', work: '匆匆', author: '朱自清' },
];

export function quoteOfTheDay(now = new Date(), language: 'ja' | 'zh' = 'ja'): Quote {
  const list = language === 'zh' ? QUOTES_ZH : QUOTES;
  const day = Math.floor((now.getTime() - now.getTimezoneOffset() * 60000) / 86400000);
  return list[((day % list.length) + list.length) % list.length];
}

/** Sentences shorter than this say little; longer than the other fill the sample box. */
export const OWN_MIN = 8, OWN_MAX = 60;

/**
 * The day's sentence from the user's own mined cards: one that fits the box, a different one each
 * day (and the same one all day). Nothing when no card has a sentence of a fitting length.
 */
export function ownQuoteOfTheDay(cards: { sentence?: string; expression?: string }[], now = new Date()): Quote | null {
  const seen = new Set<string>();
  const fit: Quote[] = [];
  for (const c of cards) {
    const text = (c.sentence ?? '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    const n = Array.from(text).length;
    if (n < OWN_MIN || n > OWN_MAX || seen.has(text)) continue;
    seen.add(text);
    fit.push({ text, work: (c.expression ?? '').replace(/<[^>]*>/g, '').trim(), author: '' });
  }
  if (!fit.length) return null;
  // A step that shares no factor with the count walks through every sentence before repeating,
  // without neighbouring days showing neighbouring cards.
  const day = Math.floor((now.getTime() - now.getTimezoneOffset() * 60000) / 86400000);
  let step = Math.max(1, Math.round(fit.length * 0.618));
  const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
  while (gcd(step, fit.length) !== 1) step++;
  return fit[(((day * step) % fit.length) + fit.length) % fit.length];
}
