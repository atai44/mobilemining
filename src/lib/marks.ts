// New-word marks: which of a page's words to mark, given the words the user has.
export interface WordSpan { start: number; end: number; /** The word as the dictionary has it. */ word: string; /** Every form that counts as having it. */ forms: string[] }

/** What to mark: each word the user doesn't have, where it first comes up on the page. */
export function marksOf(spans: WordSpan[], known: Set<string>): { marks: Set<number>; words: Map<number, string> } {
  const marks = new Set<number>(), words = new Map<number, string>(), seen = new Set<string>();
  for (const sp of spans) {
    if (seen.has(sp.word) || sp.forms.some((f) => known.has(f))) continue;
    seen.add(sp.word);
    for (let i = sp.start; i < sp.end; i++) { marks.add(i); words.set(i, sp.word); }
  }
  return { marks, words };
}

