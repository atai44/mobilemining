import { describe, expect, it } from 'vitest';
import { recognizeLine, type LineGeom, type Tensor } from '../../src/lib/ocr/pipeline';
import { areaReadingFragmented, areaReadingStrong, areaSpan, mapAreaLines, scoreAreaLines, type Area } from '../../src/lib/areas';
import type { OcrLine, RGBAImage } from '../../src/lib/ocr/types';
import { layoutLines } from '../../src/lib/ocr/layout';

function fakeTensor(dict: string[], seq: { ch: string; p: number }[]): Tensor {
  const C = dict.length;
  const T = seq.length * 2 + 1;
  const data = new Float32Array(T * C);
  for (let t = 0; t < T; t++) data[t * C] = 0.99; // blank
  seq.forEach(({ ch, p }, i) => {
    const off = (i * 2 + 1) * C;
    const idx = dict.indexOf(ch);
    data[off] = 1 - p;
    data[off + idx] = p;
  });
  return { data, dims: [1, T, C] };
}

const tinyImg: RGBAImage = { data: new Uint8ClampedArray(64 * 64 * 4).fill(255), width: 64, height: 64 };
const geom: LineGeom = {
  quad: [{ x: 10, y: 10 }, { x: 10, y: 50 }, { x: 2, y: 50 }, { x: 2, y: 10 }],
  vertical: true,
  score: 0.9,
  mid: [{ x: 6, y: 15 }, { x: 6, y: 45 }],
  width: 8,
};

describe('recognizeLine 180° flip gate', () => {
  it('flips a short upside-down line when a symmetric kanji lifts mean conf above 0.8 (中管 -> 中島敦)', async () => {
    const dict = ['', '中', '管', '島', '敦'];
    let calls = 0;
    const runRec = async (): Promise<Tensor> => {
      calls++;
      if (calls === 1) return fakeTensor(dict, [{ ch: '中', p: 0.93 }, { ch: '管', p: 0.77 }]);
      return fakeTensor(dict, [{ ch: '中', p: 1.0 }, { ch: '島', p: 0.99 }, { ch: '敦', p: 1.0 }]);
    };
    const res = await recognizeLine(tinyImg, geom, runRec, dict);
    expect(calls).toBe(2);
    expect(res?.text).toBe('中島敦');
    expect(res?.quad[0]).toEqual(geom.quad[2]);
  });

  it('does not flip noisy low-confidence lines (e.g. furigana) on a marginal gain', async () => {
    const dict = ['', 'あ', 'い', 'う'];
    let calls = 0;
    const runRec = async (): Promise<Tensor> => {
      calls++;
      if (calls === 1) return fakeTensor(dict, [{ ch: 'あ', p: 0.7 }, { ch: 'い', p: 0.7 }]);
      return fakeTensor(dict, [{ ch: 'う', p: 0.78 }, { ch: 'い', p: 0.76 }]);
    };
    const res = await recognizeLine(tinyImg, geom, runRec, dict);
    expect(calls).toBe(2);
    expect(res?.text).toBe('あい');
  });

  it('turns a line read as one confident character when the turned reading fills it (中 -> 中島敦)', async () => {
    const dict = ['', '中', '島', '敦'];
    let calls = 0;
    const runRec = async (): Promise<Tensor> => {
      calls++;
      if (calls === 1) return fakeTensor(dict, [{ ch: '中', p: 0.91 }]);
      return fakeTensor(dict, [{ ch: '中', p: 0.93 }, { ch: '島', p: 0.9 }, { ch: '敦', p: 0.92 }]);
    };
    const res = await recognizeLine(tinyImg, geom, runRec, dict);
    expect(res?.text).toBe('中島敦');
  });

  it('keeps a sparse line when the turned reading is no fuller', async () => {
    const dict = ['', '一', '!'];
    let calls = 0;
    const runRec = async (): Promise<Tensor> => {
      calls++;
      return fakeTensor(dict, calls === 1 ? [{ ch: '一', p: 0.95 }] : [{ ch: '!', p: 0.97 }]);
    };
    const res = await recognizeLine(tinyImg, geom, runRec, dict);
    expect(res?.text).toBe('一');
  });

  it('skips the 180° pass when all characters are confident', async () => {
    const dict = ['', '李', '陵'];
    let calls = 0;
    const runRec = async (): Promise<Tensor> => {
      calls++;
      return fakeTensor(dict, [{ ch: '李', p: 0.98 }, { ch: '陵', p: 0.97 }]);
    };
    const res = await recognizeLine(tinyImg, { ...geom, quad: [{ x: 10, y: 10 }, { x: 10, y: 28 }, { x: 2, y: 28 }, { x: 2, y: 10 }] }, runRec, dict);
    expect(calls).toBe(1);
    expect(res?.text).toBe('李陵');
  });
});

describe('area rotation mapping & scoring', () => {
  const mkLine = (chars: { c: string; p: number }[]): OcrLine => ({
    text: chars.map((x) => x.c).join(''),
    chars,
    vertical: false,
    quad: [{ x: 10, y: 10 }, { x: 30, y: 10 }, { x: 30, y: 20 }, { x: 10, y: 20 }],
    box: { x: 10, y: 10, w: 20, h: 10 },
    score: 0.9,
    mid: [{ x: 20, y: 15 }],
  });

  it('maps 90° and 180° rotated crop coordinates back to source pixels and swaps vertical on quarter turns', () => {
    const area: Area = { id: 'u1', cx: 100, cy: 200, w: 40, h: 20, angle: 0 };
    const [m180] = mapAreaLines([mkLine([{ c: '雁', p: 1 }])], area, 40, 20, Math.PI, false);
    // Point (10, 10) is (-10, 0) from crop centre (20, 10) -> rotates by 180° to (+10, 0) -> (110, 200).
    expect(m180.quad[0].x).toBeCloseTo(110, 5);
    expect(m180.quad[0].y).toBeCloseTo(200, 5);
    expect(m180.vertical).toBe(false);

    const [m90] = mapAreaLines([mkLine([{ c: '雁', p: 1 }])], area, 20, 40, Math.PI / 2, true);
    // Point (10, 10) is (0, -10) from crop centre (10, 20) -> rotates by +90° to (+10, 0) -> (110, 200).
    expect(m90.quad[0].x).toBeCloseTo(110, 5);
    expect(m90.quad[0].y).toBeCloseTo(200, 5);
    expect(m90.vertical).toBe(true);
    expect(m90.mid?.[0].x).toBeCloseTo(105, 5);
    expect(m90.mid?.[0].y).toBeCloseTo(210, 5);
  });

  it('ranks 中島敦 (99.7%, 3 chars) above 中管 (85%, 2 chars) and marks strong readings for early exit', () => {
    const wrong = scoreAreaLines([mkLine([{ c: '中', p: 0.93 }, { c: '管', p: 0.77 }])]);
    const right = scoreAreaLines([mkLine([{ c: '中', p: 1 }, { c: '島', p: 0.99 }, { c: '敦', p: 1 }])]);
    expect(areaReadingStrong(wrong)).toBe(false);
    expect(areaReadingStrong(right)).toBe(true);
    expect(right.score).toBeGreaterThan(wrong.score + 0.03);
    expect(areaReadingStrong(scoreAreaLines([mkLine([{ c: '雁', p: 0.99 }])]))).toBe(true);
    expect(areaReadingStrong(scoreAreaLines([mkLine([{ c: '雁', p: 0.8 }])]))).toBe(false);
  });

  it('a title read as separate one-character lines loses to the same characters as one line', () => {
    const apart = scoreAreaLines([mkLine([{ c: '敦', p: 1 }]), mkLine([{ c: '島', p: 1 }]), mkLine([{ c: '中', p: 1 }])]);
    const whole = scoreAreaLines([mkLine([{ c: '中', p: 1 }, { c: '島', p: 0.99 }, { c: '敦', p: 1 }])]);
    expect(areaReadingFragmented(apart)).toBe(true);
    expect(areaReadingStrong(apart)).toBe(false);
    expect(areaReadingFragmented(whole)).toBe(false);
    expect(whole.score).toBeGreaterThan(apart.score + 0.03);
  });

  it('measures how much of the box the text spans', () => {
    const box: Area = { id: 'u2', cx: 20, cy: 60, w: 30, h: 100, angle: 0 };
    expect(areaSpan([mkLine([{ c: '敦', p: 1 }])], box)).toBeCloseTo(0.1, 5); // a 10-px-tall line in a 100-px-tall box
    expect(areaSpan([], box)).toBe(0);
  });
});

describe('reading order', () => {
  // A column as its slanted quad's bounding box: wider than the text.
  const col = (text: string, x: number, y: number, h: number): OcrLine => ({
    text, chars: Array.from(text).map((c, i) => ({ c, p: 1, t: (i + 0.5) / text.length })) as never, vertical: true,
    quad: [{ x: x + 90, y }, { x: x + 90, y: y + h }, { x: x + 30, y: y + h }, { x: x + 30, y }] as never,
    box: { x, y, w: 90, h }, score: 1, width: 60, key: text,
  });
  it('reads the columns of a tilted page right to left when more text sits below them', () => {
    // Columns lean, so each lower piece lies under two upper columns; the page tilts, so
    // columns further left start a little higher.
    const lines = [0, 1, 2, 3].flatMap((i) => [col('上' + i, 490 - 72 * i, 770 - 8 * i, 330), col('下' + i, 455 - 72 * i, 1190 - 8 * i, 200)]);
    const order = layoutLines(lines).map((l) => l.text);
    expect(order.filter((t) => t.startsWith('上'))).toEqual(['上0', '上1', '上2', '上3']);
    expect(order.filter((t) => t.startsWith('下'))).toEqual(['下0', '下1', '下2', '下3']);
  });
});
