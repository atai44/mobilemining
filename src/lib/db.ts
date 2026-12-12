// IndexedDB storage: dictionary terms, kanji, mined notes, and misc metadata.
import { gunzip } from 'fflate';
import { normalizeText, toHiragana } from './kana';

export interface KEle { t: string; i?: string[]; p?: number; c?: 1 }
export interface REle { t: string; n?: 1; r?: string[]; i?: string[]; p?: number; c?: 1 }
export interface Sense { p: string[]; g: string[]; m?: string[]; f?: string[]; d?: string[]; n?: string; sk?: string[]; sr?: string[]; x?: string[] }
export interface Entry { id: number; k: KEle[]; r: REle[]; s: Sense[]; keys?: string[] }
export interface Kanji { c: string; on: string[]; kun: string[]; m: string[]; na?: string[]; sc?: number; g?: number; f?: number; j?: number; rad?: number }

export interface MinedNote {
  id?: number;
  created: number;
  fields: Record<string, string>; // marker values (expression, reading, sentence, ...)
  image?: Blob;
  status: 'pending' | 'added' | 'error';
  error?: string;
  ankiNoteId?: number;
  /** The profile it was mined in (none: the first, Japanese, profile). */
  profile?: string;
  /** The scan it was mined from (and the PDF page): opens it again if that scan was saved. */
  scan?: { ref: string; page?: number };
}

const DB_NAME = 'mobilemining';
const DB_VERSION = 4;
let dbPromise: Promise<IDBDatabase> | null = null;

export function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (ev) => {
      const db = req.result;
      if (ev.oldVersion < 1) {
        const terms = db.createObjectStore('terms', { keyPath: 'id' });
        terms.createIndex('keys', 'keys', { multiEntry: true });
        db.createObjectStore('kanji', { keyPath: 'c' });
        db.createObjectStore('meta');
        db.createObjectStore('notes', { keyPath: 'id', autoIncrement: true });
      }
      if (ev.oldVersion < 2) {
        // Imported Yomitan-format dictionaries
        db.createObjectStore('dictionaries', { keyPath: 'title' });
        const yt = db.createObjectStore('yterms', { keyPath: 'id', autoIncrement: true });
        yt.createIndex('expression', 'expression');
        yt.createIndex('reading', 'reading');
        yt.createIndex('dict', 'dict');
        const ym = db.createObjectStore('ytermMeta', { keyPath: 'id', autoIncrement: true });
        ym.createIndex('expression', 'expression');
        ym.createIndex('dict', 'dict');
        const yk = db.createObjectStore('ykanji', { keyPath: 'id', autoIncrement: true });
        yk.createIndex('character', 'character');
        yk.createIndex('dict', 'dict');
        const ykm = db.createObjectStore('ykanjiMeta', { keyPath: 'id', autoIncrement: true });
        ykm.createIndex('character', 'character');
        ykm.createIndex('dict', 'dict');
        const tags = db.createObjectStore('ytags', { keyPath: ['dict', 'name'] });
        tags.createIndex('dict', 'dict');
        const media = db.createObjectStore('media', { keyPath: ['dict', 'path'] });
        media.createIndex('dict', 'dict');
      }
      if (ev.oldVersion < 4) {
        // Chinese: CC-CEDICT entries, found by their traditional or simplified form
        const z = db.createObjectStore('zterms', { keyPath: 'id' });
        z.createIndex('keys', 'keys', { multiEntry: true });
      }
      if (ev.oldVersion < 3) {
        // Saved scans: a small record each (listed often), and their photo / PDF kept apart
        db.createObjectStore('scans', { keyPath: 'id' });
        db.createObjectStore('scanFiles');
      }
    };
    req.onsuccess = () => {
      // Another tab wants to upgrade the database: let go of it (it is opened again when next needed).
      req.result.onversionchange = () => { req.result.close(); dbPromise = null; };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('Database is open in another tab; close it and reload.'));
  });
  // A failure isn't kept: the next call tries again.
  dbPromise.catch(() => { dbPromise = null; });
  return dbPromise;
}

export function promisify<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
  });
}

export async function getMeta<T>(key: string): Promise<T | undefined> {
  const db = await openDb();
  return promisify(db.transaction('meta').objectStore('meta').get(key)) as Promise<T | undefined>;
}

export async function delMeta(key: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').delete(key);
  await txDone(tx);
}

export async function setMeta(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('meta', 'readwrite');
  tx.objectStore('meta').put(value, key);
  await txDone(tx);
}

// --- Dictionary install --------------------------------------------------------------------

export interface DictStatus { jmdict?: { version: string; count: number }; kanjidic?: { version: string; count: number }; cedict?: { version: string; count: number; v?: number } }

/** Bumped when the stored form of CC-CEDICT changes (2: findable by pinyin), so it is installed again. */
export const CEDICT_V = 2;

/** Pinyin as a search key: no tones, spaces or marks; ü as v. */
export const pinyinKey = (p: string) => p.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/u:|ü/g, 'v').replace(/[^a-z]/g, '');

/** A CC-CEDICT entry: traditional and simplified forms, pinyin with tone numbers (Taiwan's where it differs), definitions. */
export interface ZhEntry { id: number; t: string; s: string; p: string; tw?: string; d: string[]; keys: string[] }

export async function dictStatus(): Promise<DictStatus> {
  return (await getMeta<DictStatus>('dicts')) ?? {};
}

export type InstallProgress = (stage: string, done: number, total: number) => void;

async function download(url: string, label: string, onProgress: InstallProgress): Promise<Uint8Array> {
  let res = await fetch(url, { cache: 'no-cache' }).catch(() => null);
  // Android's packager unpacks .gz files in the app and drops the extension.
  if (!res?.ok && url.endsWith('.gz')) res = await fetch(url.slice(0, -3), { cache: 'no-cache' }).catch(() => null);
  if (!res?.ok || !res.body) throw new Error(`Download failed: ${url}${res ? ` (HTTP ${res.status})` : ''}`);
  const total = Number(res.headers.get('content-length')) || 0;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress(`Downloading ${label}`, loaded, total);
  }
  const buf = new Uint8Array(loaded);
  let o = 0;
  for (const c of chunks) { buf.set(c, o); o += c.length; }
  return buf;
}

async function readJsonGz<T>(buf: Uint8Array): Promise<T> {
  // Some servers transparently decode .gz; only gunzip when the gzip magic bytes are present.
  let bytes = buf;
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    bytes = await new Promise<Uint8Array>((resolve, reject) => gunzip(buf, (err, out) => (err ? reject(err) : resolve(out))));
  }
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

export function entryKeys(e: Entry): string[] {
  const keys = new Set<string>();
  for (const k of e.k) keys.add(normalizeText(k.t));
  for (const r of e.r) {
    keys.add(r.t);
    keys.add(toHiragana(r.t));
  }
  return [...keys];
}

const yieldToUi = () => new Promise((r) => setTimeout(r, 0));

export async function installDictionaries(base: string, onProgress: InstallProgress): Promise<void> {
  const db = await openDb();
  const jmBuf = await download(base + 'dict/jmdict.json.gz', 'JMdict', onProgress);
  onProgress('Unpacking JMdict', 0, 0);
  const jm = await readJsonGz<{ version: string; entries: Entry[] }>(jmBuf);
  {
    const tx = db.transaction('terms', 'readwrite');
    tx.objectStore('terms').clear();
    await txDone(tx);
  }
  const BATCH = 4000;
  for (let i = 0; i < jm.entries.length; i += BATCH) {
    const tx = db.transaction('terms', 'readwrite');
    const store = tx.objectStore('terms');
    for (const e of jm.entries.slice(i, i + BATCH)) {
      e.keys = entryKeys(e);
      store.put(e);
    }
    await txDone(tx);
    onProgress('Importing JMdict', Math.min(i + BATCH, jm.entries.length), jm.entries.length);
    await yieldToUi();
  }

  const kdBuf = await download(base + 'dict/kanjidic.json.gz', 'KANJIDIC2', onProgress);
  const kd = await readJsonGz<{ version: string; kanji: Kanji[] }>(kdBuf);
  {
    const tx = db.transaction('kanji', 'readwrite');
    const store = tx.objectStore('kanji');
    store.clear();
    for (const k of kd.kanji) store.put(k);
    await txDone(tx);
  }
  onProgress('Importing KANJIDIC2', kd.kanji.length, kd.kanji.length);

  const tags = await (await fetch(base + 'dict/tags.json')).json();
  await setMeta('tags', tags);
  tagCache = null;
  await setMeta('dicts', {
    ...(await dictStatus()),
    jmdict: { version: jm.version, count: jm.entries.length },
    kanjidic: { version: kd.version, count: kd.kanji.length },
  } satisfies DictStatus);
}

/** Installs the Chinese dictionary (CC-CEDICT) from the app's files. */
export async function installCedict(base: string, onProgress: InstallProgress): Promise<void> {
  const db = await openDb();
  const buf = await download(base + 'dict/cedict.json.gz', 'CC-CEDICT', onProgress);
  onProgress('Unpacking CC-CEDICT', 0, 0);
  const data = await readJsonGz<{ version: string; rows: [string, string, string, string[], string?][] }>(buf);
  { const tx = db.transaction('zterms', 'readwrite'); tx.objectStore('zterms').clear(); await txDone(tx); }
  const BATCH = 5000;
  for (let i = 0; i < data.rows.length; i += BATCH) {
    const tx = db.transaction('zterms', 'readwrite');
    const store = tx.objectStore('zterms');
    data.rows.slice(i, i + BATCH).forEach(([t, s, p, d, tw], k) => {
      // Found by either written form, and by its pinyin typed without tones (lü as lv or lu).
      const py = pinyinKey(p);
      const keys = new Set([t, s, `py:${py}`, `py:${py.replace(/v/g, 'u')}`]);
      store.put({ id: i + k + 1, t, s, p, tw, d, keys: [...keys] } satisfies ZhEntry);
    });
    await txDone(tx);
    onProgress('Importing CC-CEDICT', Math.min(i + BATCH, data.rows.length), data.rows.length);
    await yieldToUi();
  }
  await setMeta('dicts', { ...(await dictStatus()), cedict: { version: data.version, count: data.rows.length, v: CEDICT_V } } satisfies DictStatus);
}

/** CC-CEDICT entries whose pinyin starts with what was typed (tones ignored), exact matches and short words first. */
export async function lookupZhPinyin(typed: string, limit = 40, keep: (e: ZhEntry) => boolean = () => true): Promise<ZhEntry[]> {
  const q = pinyinKey(typed);
  if (!q) return [];
  const db = await openDb();
  const index = db.transaction('zterms').objectStore('zterms').index('keys');
  const hits = (await promisify(index.getAll(IDBKeyRange.bound(`py:${q}`, `py:${q}\uffff`), 400))) as ZhEntry[];
  const seen = new Set<number>();
  return hits.filter((e) => !seen.has(e.id) && seen.add(e.id)).filter(keep)
    .sort((a, b) => Number(pinyinKey(b.p) === q) - Number(pinyinKey(a.p) === q) || a.t.length - b.t.length || a.id - b.id)
    .slice(0, limit);
}

export async function zhEntriesById(ids: number[]): Promise<ZhEntry[]> {
  const db = await openDb();
  const store = db.transaction('zterms').objectStore('zterms');
  const got = await Promise.all(ids.map((id) => promisify(store.get(id)) as Promise<ZhEntry | undefined>));
  return got.filter((e): e is ZhEntry => !!e);
}

/** Removes a built-in dictionary's data from the device (it can be installed again from the app's files). */
export async function removeBuiltin(which: 'jmdict' | 'kanjidic' | 'cedict'): Promise<void> {
  const db = await openDb();
  const store = which === 'jmdict' ? 'terms' : which === 'kanjidic' ? 'kanji' : 'zterms';
  const tx = db.transaction(store, 'readwrite');
  tx.objectStore(store).clear();
  await txDone(tx);
  const status = await dictStatus();
  delete status[which];
  await setMeta('dicts', status);
}

/** CC-CEDICT entries for many forms (traditional or simplified) in one transaction. */
export async function lookupZh(keys: string[]): Promise<Map<string, ZhEntry[]>> {
  const db = await openDb();
  const index = db.transaction('zterms').objectStore('zterms').index('keys');
  const out = new Map<string, ZhEntry[]>();
  await Promise.all(keys.map(async (k) => { const hit = (await promisify(index.getAll(k))) as ZhEntry[]; if (hit.length) out.set(k, hit); }));
  return out;
}

// --- Lookup ----------------------------------------------------------------------------------

/** Built-in dictionary entries by id, in the order asked for. */
export async function entriesById(ids: number[]): Promise<Entry[]> {
  const db = await openDb();
  const store = db.transaction('terms').objectStore('terms');
  const got = await Promise.all(ids.map((id) => promisify(store.get(id)) as Promise<Entry | undefined>));
  return got.filter((e): e is Entry => !!e);
}

/** Looks up many keys in one transaction. */
export async function lookupKeys(keys: string[]): Promise<Map<string, Entry[]>> {
  const db = await openDb();
  const tx = db.transaction('terms');
  const index = tx.objectStore('terms').index('keys');
  const out = new Map<string, Entry[]>();
  await Promise.all(
    keys.map(async (k) => {
      const res = (await promisify(index.getAll(k))) as Entry[];
      if (res.length) out.set(k, res);
    }),
  );
  return out;
}

/**
 * Which of `prefixes` begin at least one key of one of the store's `indexes`. One cheap seek
 * each: used to skip asking for the many longer strings that cannot be in a dictionary.
 */
export async function prefixesAlive(storeName: string, indexes: string[], prefixes: string[]): Promise<Set<string>> {
  const db = await openDb();
  const store = db.transaction(storeName).objectStore(storeName);
  const out = new Set<string>();
  await Promise.all(prefixes.flatMap((p) => indexes.map(async (ix) => {
    const hit = await promisify(store.index(ix).getKey(IDBKeyRange.bound(p, p + '\uffff')));
    if (hit !== undefined) out.add(p);
  })));
  return out;
}

export async function getKanji(c: string): Promise<Kanji | undefined> {
  const db = await openDb();
  return promisify(db.transaction('kanji').objectStore('kanji').get(c)) as Promise<Kanji | undefined>;
}

let tagCache: Record<string, string> | null = null;
export async function tagDescriptions(): Promise<Record<string, string>> {
  tagCache ??= (await getMeta<Record<string, string>>('tags')) ?? {};
  return tagCache;
}

// --- Mined notes -----------------------------------------------------------------------------

export async function saveNote(note: MinedNote): Promise<number> {
  const db = await openDb();
  const tx = db.transaction('notes', 'readwrite');
  const id = await promisify(tx.objectStore('notes').put(note));
  await txDone(tx);
  return id as number;
}

export async function listNotes(): Promise<MinedNote[]> {
  const db = await openDb();
  const all = (await promisify(db.transaction('notes').objectStore('notes').getAll())) as MinedNote[];
  return all.sort((a, b) => b.created - a.created);
}

export async function deleteNote(id: number): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('notes', 'readwrite');
  tx.objectStore('notes').delete(id);
  await txDone(tx);
}

/** Entries with a key starting with `prefix` (e.g. 這入 → 這入る), for checking furigana. */
export async function lookupPrefix(prefix: string, limit = 60): Promise<Entry[]> {
  const db = await openDb();
  const index = db.transaction('terms').objectStore('terms').index('keys');
  return (await promisify(index.getAll(IDBKeyRange.bound(prefix, prefix + '￿'), limit))) as Entry[];
}

// --- Saved scans -----------------------------------------------------------------------------

/** One read page as it was left: its lines (with corrections), sections and boxes. */
export interface PageSnap {
  lines: unknown[];
  sections: string[][] | null;
  areas: unknown[];
  areaReads: [string, string[]][];
  /** Text typed over the reading by hand. */
  text?: string[];
}

export interface SavedScan {
  id: string;
  name: string;
  /** The profile it was saved in (none: the first, Japanese, profile). */
  profile?: string;
  /** 'album': several photos taken as one document (multi-scan). */
  kind: 'image' | 'pdf' | 'text' | 'album';
  created: number;
  opened: number;
  /** Bytes used (photo or PDF plus the readings). */
  size: number;
  thumb?: string;
  /** Page it was saved on (PDFs). */
  page: number;
  pageCount: number;
  /** Pages whose reading is saved (kept apart from this record, which is listed often). */
  readPages?: number[];
  /** Readings inside the record itself: how earlier versions stored them (moved out when found). */
  pages?: Record<number, PageSnap>;
  text?: string;
}

const pagesKey = (id: string) => `${id}:pages`;

export async function listScans(): Promise<SavedScan[]> {
  const db = await openDb();
  const all = (await promisify(db.transaction('scans').objectStore('scans').getAll())) as SavedScan[];
  // Earlier versions kept the readings inside these records, which made every listing load all
  // of them: move them out.
  for (const rec of all) {
    if (!rec.pages) continue;
    const pages = rec.pages;
    delete rec.pages;
    rec.readPages = Object.keys(pages).map(Number);
    const tx = db.transaction(['scans', 'scanFiles'], 'readwrite');
    tx.objectStore('scans').put(rec);
    tx.objectStore('scanFiles').put(pages, pagesKey(rec.id));
    await txDone(tx);
  }
  return all.sort((a, b) => b.opened - a.opened);
}

/** Saves a scan's record; its photo / PDF and its pages' readings only when given. */
export async function putScan(scan: SavedScan, file?: Blob, pages?: Record<number, PageSnap>): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(['scans', 'scanFiles'], 'readwrite');
  const rec = { ...scan };
  delete rec.pages;
  if (pages) rec.readPages = Object.keys(pages).map(Number);
  tx.objectStore('scans').put(rec);
  if (file) tx.objectStore('scanFiles').put(file, scan.id);
  if (pages) tx.objectStore('scanFiles').put(pages, pagesKey(scan.id));
  await txDone(tx);
}

export async function getScan(id: string): Promise<{ scan: SavedScan; file?: Blob; pages: Record<number, PageSnap> } | null> {
  const db = await openDb();
  const tx = db.transaction(['scans', 'scanFiles']);
  const [scan, file, pages] = await Promise.all([promisify(tx.objectStore('scans').get(id)), promisify(tx.objectStore('scanFiles').get(id)), promisify(tx.objectStore('scanFiles').get(pagesKey(id)))]);
  if (!scan) return null;
  const rec = scan as SavedScan;
  return { scan: rec, file: file as Blob | undefined, pages: (pages as Record<number, PageSnap> | undefined) ?? rec.pages ?? {} };
}

export async function deleteScan(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(['scans', 'scanFiles'], 'readwrite');
  tx.objectStore('scans').delete(id);
  tx.objectStore('scanFiles').delete(id);
  tx.objectStore('scanFiles').delete(pagesKey(id));
  await txDone(tx);
}
