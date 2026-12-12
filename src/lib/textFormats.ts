// Files that are text underneath (books, subtitles, documents): read into pages of plain text
// for the text reader. A page is a chapter, or a stretch of one short enough to show at once.
import { unzipSync, strFromU8 } from 'fflate';

export const TEXT_EXTENSIONS = ['txt', 'md', 'html', 'htm', 'srt', 'vtt', 'ass', 'ssa', 'epub', 'docx'];
export const isTextFile = (name: string) => TEXT_EXTENSIONS.includes(name.split('.').pop()?.toLowerCase() ?? '');

/** About this many characters to a page: more makes the reader slow to draw on a phone. */
const PAGE_CHARS = 2500;

/** Bytes as text: UTF-8, or Shift_JIS / UTF-16 when it clearly isn't UTF-8 (older Japanese files). */
export function decodeText(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    try { return new TextDecoder('shift_jis', { fatal: true }).decode(bytes); } catch { return new TextDecoder('utf-8').decode(bytes); }
  }
}

/** Splits chapters (each a list of paragraphs) into pages. */
export function paginate(chapters: string[][]): string[] {
  const pages: string[] = [];
  for (const paragraphs of chapters) {
    let cur: string[] = [], n = 0;
    for (const p of paragraphs.map((x) => x.replace(/[ \t　]+$/g, '')).filter((x) => x.trim())) {
      if (n && n + p.length > PAGE_CHARS) { pages.push(cur.join('\n')); cur = []; n = 0; }
      cur.push(p);
      n += p.length;
    }
    if (cur.length) pages.push(cur.join('\n'));
  }
  return pages;
}

/** Subtitle cues as lines: numbering, timings and styling removed. */
export function subtitleLines(text: string, ext: string): string[] {
  const clean = (s: string) => s.replace(/\{[^}]*\}/g, '').replace(/<[^>]+>/g, '').replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' ').trim();
  if (ext === 'ass' || ext === 'ssa') {
    return text.split(/\r?\n/).filter((l) => /^Dialogue:/i.test(l)).map((l) => clean(l.split(',').slice(9).join(','))).filter(Boolean);
  }
  // SRT / VTT: blocks of [number], timing line, text lines
  return text.replace(/\r/g, '').split(/\n{2,}/).map((block) => clean(block.split('\n').filter((l) => !/^\d+$/.test(l.trim()) && !l.includes('-->') && !/^(WEBVTT|NOTE|STYLE)\b/.test(l)).join('\n'))).filter(Boolean);
}

/** The readable paragraphs of an (X)HTML document; furigana (rt) is left out. */
export function htmlParagraphs(html: string): string[] {
  const doc = new DOMParser().parseFromString(html, html.trimStart().startsWith('<?xml') ? 'application/xhtml+xml' : 'text/html');
  const root = doc.body ?? doc.documentElement;
  for (const el of root.querySelectorAll('rt, rp, script, style, head, nav')) el.remove();
  for (const br of root.querySelectorAll('br')) br.replaceWith('\n');
  const out: string[] = [];
  const BLOCK = 'p, div, h1, h2, h3, h4, h5, h6, li, blockquote, section, tr';
  const blocks = [...root.querySelectorAll(BLOCK)].filter((el) => !el.querySelector(BLOCK));
  if (!blocks.length) return (root.textContent ?? '').split(/\n+/);
  for (const el of blocks) out.push(...(el.textContent ?? '').split(/\n+/));
  return out;
}

function epubChapters(zip: Record<string, Uint8Array>): string[][] {
  const read = (path: string) => (zip[path] ? strFromU8(zip[path]) : '');
  const container = read('META-INF/container.xml');
  const opfPath = /full-path="([^"]+)"/.exec(container)?.[1];
  if (!opfPath) throw new Error('Not an EPUB (no package file)');
  const opf = new DOMParser().parseFromString(read(opfPath), 'application/xml');
  const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const items = new Map([...opf.getElementsByTagName('item')].map((it) => [it.getAttribute('id') ?? '', it.getAttribute('href') ?? '']));
  const chapters: string[][] = [];
  for (const ref of opf.getElementsByTagName('itemref')) {
    const href = items.get(ref.getAttribute('idref') ?? '');
    if (!href) continue;
    const path = decodeURIComponent(new URL((base + href).split('#')[0], 'https://x/').pathname.slice(1)); // (resolves ../ however deep)
    const html = read(path);
    if (html) chapters.push(htmlParagraphs(html));
  }
  if (!chapters.length) throw new Error('This EPUB has no readable chapters');
  return chapters;
}

function docxParagraphs(zip: Record<string, Uint8Array>): string[] {
  const xml = zip['word/document.xml'];
  if (!xml) throw new Error('Not a Word document');
  const doc = new DOMParser().parseFromString(strFromU8(xml), 'application/xml');
  return [...doc.getElementsByTagName('w:p')].map((p) => [...p.getElementsByTagName('*')].map((el) => (el.tagName === 'w:t' ? el.textContent ?? '' : el.tagName === 'w:br' || el.tagName === 'w:tab' ? ' ' : '')).join(''));
}

/** Reads a text-like file into pages of plain text. */
export async function readTextFile(file: Blob, name: string): Promise<string[]> {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  const bytes = new Uint8Array(await file.arrayBuffer());
  // (Only the text is unpacked: not the pictures and fonts.)
  if (ext === 'epub') return paginate(epubChapters(unzipSync(bytes, { filter: (f) => /\.(xml|opf|x?html?|ncx)$/i.test(f.name) })));
  if (ext === 'docx') return paginate([docxParagraphs(unzipSync(bytes, { filter: (f) => f.name === 'word/document.xml' }))]);
  const text = decodeText(bytes);
  if (['srt', 'vtt', 'ass', 'ssa'].includes(ext)) return paginate([subtitleLines(text, ext).flatMap((c) => c.split('\n'))]);
  if (ext === 'html' || ext === 'htm') return paginate([htmlParagraphs(text)]);
  return paginate([text.split(/\r?\n/)]);
}
