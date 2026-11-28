export interface RGBAImage {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

export interface OcrChar {
  c: string;
  p: number; // confidence 0..1
  alts?: { c: string; p: number }[]; // other likely characters for this position
  /** Position of the character's centre along its line, 0 (start) .. 1 (end). */
  u?: number;
  /** Changed after OCR: picked by the user from the alternatives, or fixed using the furigana. */
  fixed?: 'user' | 'furigana';
}

/** Furigana attached to characters [from, to) of a line. */
export interface Ruby { from: number; to: number; text: string }

export interface Point { x: number; y: number }

export interface OcrLine {
  text: string;
  chars: OcrChar[];
  vertical: boolean;
  /** Quadrilateral in source-image pixels: [start-top, end-top, end-bottom, start-bottom] in reading frame. */
  quad: [Point, Point, Point, Point];
  /** Axis-aligned bounding box in source-image pixels. */
  box: { x: number; y: number; w: number; h: number };
  score: number;
  ruby?: Ruby[];
  /** Stable identity (detected line index, or area re-read id) used by section edits. */
  key?: string;
  /** Curve-following centre line (src px) and true text thickness, from detection. */
  mid?: Point[];
  width?: number;
}

export interface LineGeomMsg {
  quad: [Point, Point, Point, Point];
  vertical: boolean;
  score: number;
  mid?: Point[];
  width?: number;
}

export type Orientation = 'auto' | 'horizontal' | 'vertical';

export interface OcrOptions {
  orientation: Orientation;
  boxThresh: number;
  unclipRatio: number;
}

export type WorkerRequest =
  /** Helpers work alongside the main worker (finding and reading lines); they skip the orientation model. */
  | { type: 'init'; base: string; helper?: boolean }
  | { type: 'run'; id: number; det: RGBAImage; src: RGBAImage; opts: OcrOptions }
  /** Finds lines on `det` (the photo scaled down); quads come back in the photo's own pixels. */
  | { type: 'detect'; id: number; det: RGBAImage; width: number; height: number; opts: OcrOptions }
  /** The detector's probability map for one band of the scaled-down photo. */
  | { type: 'detProb'; id: number; det: RGBAImage }
  /** Lines from a probability map stitched together from bands. */
  | { type: 'detPost'; id: number; prob: Float32Array; pw: number; ph: number; width: number; height: number; opts: OcrOptions }
  /** Reads one line from a crop of the photo around it (geometry in the crop's pixels). */
  | { type: 'rec'; id: number; src: RGBAImage; geom: LineGeomMsg }
  | { type: 'orient'; id: number; crops: RGBAImage[] }
  /** One hand-drawn character. */
  | { type: 'write'; id: number; src: RGBAImage };

export type WorkerResponse =
  | { type: 'progress'; file: string; loaded: number; total: number }
  | { type: 'ready'; backend: string }
  | { type: 'error'; id?: number; message: string }
  | { type: 'result'; id: number; lines: OcrLine[]; ms: { det: number; rec: number } }
  | { type: 'detected'; id: number; geoms: LineGeomMsg[] }
  | { type: 'prob'; id: number; data: Float32Array; width: number; height: number }
  | { type: 'recognized'; id: number; line: OcrLine | null }
  | { type: 'oriented'; id: number; rotate: number; scores: number[] }
  | { type: 'written'; id: number; chars: { c: string; p: number }[] };
