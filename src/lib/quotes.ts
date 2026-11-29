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

export function quoteOfTheDay(now = new Date()): Quote {
  const day = Math.floor((now.getTime() - now.getTimezoneOffset() * 60000) / 86400000);
  return QUOTES[((day % QUOTES.length) + QUOTES.length) % QUOTES.length];
}
