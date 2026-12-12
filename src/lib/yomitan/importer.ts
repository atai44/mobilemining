// Imports Yomitan dictionary .zip files (index.json + term/kanji/meta/tag banks + media)
// into IndexedDB, the same way Yomitan does.
import { unzipSync } from 'fflate';
import { getMeta, openDb, promisify, setMeta, txDone } from '../db';
import type { DictionaryIndex, DictionaryRecord, GlossaryItem, YKanji, YKanjiMeta, YTag, YTerm, YTermMeta } from './types';

export type ImportProgress = (stage: string, done: number, total: number) => void;

const MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  avif: 'image/avif', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff', ico: 'image/x-icon',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac',
};

const BANK_RE = /^(term_bank|term_meta_bank|kanji_bank|kanji_meta_bank|tag_bank)_(\d+)\.json$/;
const yieldToUi = () => new Promise((r) => setTimeout(r, 0));
const splitTags = (s: unknown): string[] => (typeof s === 'string' ? s.split(' ').filter(Boolean) : []);

/** Lists entries of a zip without decompressing them. */
function zipEntries(zip: Uint8Array): string[] {
  const names: string[] = [];
  unzipSync(zip, { filter: (f) => { names.push(f.name); return false; } });
  return names;
}

function readEntry(zip: Uint8Array, name: string): Uint8Array {
  const out = unzipSync(zip, { filter: (f) => f.name === name });
  const data = out[name];
  if (!data) throw new Error(`Missing ${name} in archive`);
  return data;
}

const decoder = new TextDecoder();
function readJson<T>(zip: Uint8Array, name: string): T {
  let text = decoder.decode(readEntry(zip, name));
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return JSON.parse(text) as T;
}

export function convertTermRow(row: unknown[], dict: string, version: number): YTerm {
  const [expression, reading, defTags, rules, score] = row as [string, string, string | null, string, number];
  const glossary = (version >= 3 ? (row[5] as GlossaryItem[]) : (row.slice(5) as GlossaryItem[])) ?? [];
  const exp = String(expression).normalize('NFC');
  return {
    dict,
    expression: exp,
    reading: reading ? String(reading).normalize('NFC') : exp,
    definitionTags: splitTags(defTags),
    rules: splitTags(rules),
    score: Number(score) || 0,
    glossary,
    sequence: version >= 3 && typeof row[6] === 'number' ? (row[6] as number) : undefined,
    termTags: version >= 3 ? splitTags(row[7]) : [],
  };
}

export function convertKanjiRow(row: unknown[], dict: string, version: number): YKanji {
  const [character, onyomi, kunyomi, tags] = row as [string, string, string, string];
  return {
    dict,
    character,
    onyomi: splitTags(onyomi),
    kunyomi: splitTags(kunyomi),
    tags: splitTags(tags),
    meanings: version >= 3 ? ((row[4] as string[]) ?? []) : (row.slice(4) as string[]),
    stats: version >= 3 ? ((row[5] as Record<string, string>) ?? {}) : {},
  };
}

async function putAll(storeName: string, records: unknown[], onBatch?: (n: number) => void) {
  const db = await openDb();
  const BATCH = 5000;
  for (let i = 0; i < records.length; i += BATCH) {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    for (const r of records.slice(i, i + BATCH)) store.put(r);
    await txDone(tx);
    onBatch?.(Math.min(i + BATCH, records.length));
    await yieldToUi();
  }
}

// --- Imports that were cut short -----------------------------------------------------------------

const JOURNAL = 'importing';
/** Imports running in this session (their rows are not leftovers). */
const active = new Set<string>();
const journal = async (): Promise<string[]> => (await getMeta<string[]>(JOURNAL)) ?? [];
const setJournal = (titles: string[]) => setMeta(JOURNAL, titles);
const ROW_STORES = ['yterms', 'ytermMeta', 'ykanji', 'ykanjiMeta', 'ytags', 'media'] as const;

/** Titles that have rows in a store, whether or not a dictionary is listed for them. */
async function titlesIn(store: string): Promise<string[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const out: string[] = [];
    const req = db.transaction(store).objectStore(store).index('dict').openKeyCursor(null, 'nextunique');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => { const c = req.result; if (!c) { resolve(out); return; } out.push(String(c.key)); c.continue(); };
  });
}

/**
 * Clears away an import that was cut short (the app was closed, or it crashed, while a dictionary
 * was being written): its rows belong to no listed dictionary and only take space. Cheap: it
 * reads the note imports leave while they run, nothing else. Returns the titles to import again.
 */
export async function recoverInterruptedImports(): Promise<string[]> {
  const noted = (await journal()).filter((t) => !active.has(t));
  if (!noted.length) return [];
  const known = new Set((await listDictionaries()).map((d) => d.title));
  const removed: string[] = [];
  for (const t of noted) {
    // Noted but listed: it finished, and only the note was left behind.
    if (!known.has(t)) { await deleteDictionary(t); removed.push(t); }
  }
  await setJournal((await journal()).filter((t) => active.has(t)));
  return removed;
}

/**
 * A thorough clean-up of dictionary storage, run on request (it scans every table, which takes
 * a while with big dictionaries):
 *  - rows left by imports that never finished and left no note (versions before notes existed);
 *  - rows doubled up under a listed dictionary by importing it again over such leftovers: the
 *    surplus, which is the older rows, is removed.
 */
export async function cleanDictionaryStorage(onProgress?: (label: string) => void): Promise<{ removed: string[]; repaired: string[] }> {
  const db = await openDb();
  const listed = await listDictionaries();
  const known = new Set(listed.map((d) => d.title));
  const stray = new Set<string>();
  for (const store of ROW_STORES) {
    onProgress?.(`Checking ${store}`);
    for (const t of await titlesIn(store)) if (!known.has(t) && !active.has(t)) stray.add(t);
  }
  const removed: string[] = [];
  for (const t of stray) {
    onProgress?.(`Removing ${t}`);
    await deleteDictionary(t);
    removed.push(t);
  }
  const repaired: string[] = [];
  const counted: [string, keyof DictionaryRecord['counts']][] = [['yterms', 'terms'], ['ytermMeta', 'termMeta'], ['ykanji', 'kanji'], ['ykanjiMeta', 'kanjiMeta']];
  for (const d of listed) {
    if (active.has(d.title)) continue;
    onProgress?.(`Checking ${d.title}`);
    for (const [store, field] of counted) {
      const have = await promisify(db.transaction(store).objectStore(store).index('dict').count(IDBKeyRange.only(d.title)));
      let surplus = have - (d.counts?.[field] ?? have);
      if (surplus <= 0) continue;
      if (!repaired.includes(d.title)) repaired.push(d.title);
      // The leftovers were written first, so they are the rows with the lowest ids.
      while (surplus > 0) {
        const tx = db.transaction(store, 'readwrite');
        const keys = await promisify(tx.objectStore(store).index('dict').getAllKeys(IDBKeyRange.only(d.title), Math.min(surplus, 5000)));
        for (const k of keys) tx.objectStore(store).delete(k);
        await txDone(tx);
        if (!keys.length) break;
        surplus -= keys.length;
        await yieldToUi();
      }
    }
  }
  return { removed, repaired };
}

export async function listDictionaries(): Promise<DictionaryRecord[]> {
  const db = await openDb();
  return (await promisify(db.transaction('dictionaries').objectStore('dictionaries').getAll())) as DictionaryRecord[];
}

export async function deleteDictionary(title: string, onProgress?: ImportProgress): Promise<void> {
  const db = await openDb();
  const stores = ['yterms', 'ytermMeta', 'ykanji', 'ykanjiMeta', 'ytags', 'media'];
  onProgress?.(`Removing ${title}`, 0, 0);
  // Row counts first, so progress can be shown as rows removed out of all of them.
  const totals = await Promise.all(stores.map((name) => promisify(db.transaction(name).objectStore(name).index('dict').count(IDBKeyRange.only(title)))));
  const total = totals.reduce((a, b) => a + b, 0);
  let removed = 0;
  onProgress?.(`Removing ${title}`, 0, total);
  for (const name of stores) {
    // In chunks, so a huge dictionary isn't one giant transaction and progress keeps moving.
    for (;;) {
      const tx = db.transaction(name, 'readwrite');
      const store = tx.objectStore(name);
      const keys = await promisify(store.index('dict').getAllKeys(IDBKeyRange.only(title), 20000));
      // A dictionary's rows were written one after another, so their ids are normally one run:
      // such a run is removed in a single step instead of row by row.
      const first = keys[0], last = keys[keys.length - 1];
      if (keys.length > 1 && typeof first === 'number' && typeof last === 'number' && last - first === keys.length - 1) store.delete(IDBKeyRange.bound(first, last));
      else for (const k of keys) store.delete(k);
      await txDone(tx);
      removed += keys.length;
      onProgress?.(`Removing ${title}`, removed, total);
      if (keys.length < 20000) break;
      await yieldToUi();
    }
  }
  const tx = db.transaction(['dictionaries', 'meta'], 'readwrite');
  tx.objectStore('dictionaries').delete(title);
  tx.objectStore('meta').delete(HEADWORDS + title);
  await txDone(tx);
}

// --- Headwords of each dictionary (for pattern search) -------------------------------------------

const HEADWORDS = 'headwords:';

/**
 * Every headword and reading of an imported dictionary, one per line. Kept from the import;
 * for a dictionary imported before that was done, read from its rows once and kept from then on.
 */
export async function dictionaryHeadwords(title: string, onProgress?: (done: number, total: number) => void): Promise<string> {
  const kept = await getMeta<string>(HEADWORDS + title);
  if (kept !== undefined) return kept;
  const db = await openDb();
  const edge = (dir: IDBCursorDirection) => new Promise<number | null>((resolve, reject) => {
    const req = db.transaction('yterms').objectStore('yterms').index('dict').openKeyCursor(IDBKeyRange.only(title), dir);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => resolve(req.result ? Number(req.result.primaryKey) : null);
  });
  const [lo, hi] = [await edge('next'), await edge('prev')];
  const words = new Set<string>();
  if (lo !== null && hi !== null) {
    for (let from = lo; from <= hi; ) {
      const rows = (await promisify(db.transaction('yterms').objectStore('yterms').getAll(IDBKeyRange.bound(from, hi), 2000))) as YTerm[];
      if (!rows.length) break;
      for (const t of rows) if (t.dict === title) { if (t.expression) words.add(t.expression); if (t.reading) words.add(t.reading); }
      from = Number(rows[rows.length - 1].id) + 1;
      onProgress?.(from - lo, hi - lo + 1);
      await yieldToUi();
    }
  }
  const text = [...words].filter((w) => !w.includes('\n')).join('\n');
  await setMeta(HEADWORDS + title, text);
  return text;
}

/** Imports one Yomitan dictionary archive. Replaces an installed dictionary with the same title. */
export async function importYomitanDictionary(file: Blob, onProgress: ImportProgress = () => {}): Promise<DictionaryRecord> {
  onProgress('Reading archive', 0, 0);
  const zip = new Uint8Array(await file.arrayBuffer());
  let names: string[];
  try {
    names = zipEntries(zip);
  } catch {
    throw new Error('Not a zip file. Yomitan dictionaries are .zip archives containing index.json.');
  }
  // Some archives wrap everything in a single top-level folder.
  const indexName = names.find((n) => n === 'index.json') ?? names.find((n) => /^[^/]+\/index\.json$/.test(n));
  if (!indexName) throw new Error('index.json not found: this does not look like a Yomitan dictionary.');
  const prefix = indexName.slice(0, -'index.json'.length);
  const index = readJson<DictionaryIndex>(zip, indexName);
  const version = Number(index.format ?? index.version ?? 0);
  if (!index.title || !index.revision || ![1, 2, 3].includes(version)) {
    throw new Error(`Unsupported dictionary (title "${index.title ?? '?'}", format ${version || '?'}).`);
  }
  const dict = index.title;

  // Whatever is stored under this title goes first: an installed copy, or rows left by an import
  // that never finished (those have no entry in the list, but would double up with the new ones).
  await deleteDictionary(dict, onProgress);
  // The title is noted while its rows are being written: if the app is closed before the end,
  // the next start finds the note and clears the half-imported rows away.
  active.add(dict);
  await setJournal([...(await journal()).filter((t) => t !== dict), dict]);
  try {
    return await writeDictionary(dict, version, index, indexName, prefix, names, zip, onProgress);
  } finally {
    active.delete(dict);
    // Reached on success and on failure alike. After a failure the rows are removed here; if the
    // app is closed instead, the note is still there for the next start.
    const done = (await listDictionaries()).some((d) => d.title === dict);
    if (!done) await deleteDictionary(dict).catch(() => {});
    await setJournal((await journal()).filter((t) => t !== dict));
  }
}

async function writeDictionary(
  dict: string, version: number, index: DictionaryIndex, indexName: string, prefix: string, names: string[], zip: Uint8Array, onProgress: ImportProgress,
): Promise<DictionaryRecord> {

  const banks = names
    .filter((n) => n.startsWith(prefix))
    .map((n) => ({ name: n, m: BANK_RE.exec(n.slice(prefix.length)) }))
    .filter((b): b is { name: string; m: RegExpExecArray } => !!b.m)
    .sort((a, b) => a.m[1].localeCompare(b.m[1]) || Number(a.m[2]) - Number(b.m[2]));

  const counts = { terms: 0, termMeta: 0, kanji: 0, kanjiMeta: 0, tags: 0, media: 0 };
  const headwords = new Set<string>();
  const kinds = new Set<string>();

  // Tags from index.json (format 1)
  if (index.tagMeta) {
    const tags: YTag[] = Object.entries(index.tagMeta).map(([name, t]) => ({ dict, name, category: t.category ?? '', order: t.order ?? 0, notes: t.notes ?? '', score: t.score ?? 0 }));
    await putAll('ytags', tags);
    counts.tags += tags.length;
  }

  for (const [bi, bank] of banks.entries()) {
    const kind = bank.m[1];
    const label = `Importing ${dict} (${bi + 1}/${banks.length})`;
    onProgress(label, bi, banks.length);
    const rows = readJson<unknown[][]>(zip, bank.name);
    if (!Array.isArray(rows)) continue;
    if (kind === 'term_bank') {
      const terms = rows.map((r) => convertTermRow(r, dict, version));
      for (const t of terms) { if (t.expression) headwords.add(t.expression); if (t.reading) headwords.add(t.reading); }
      await putAll('yterms', terms);
      counts.terms += rows.length;
      kinds.add('terms');
    } else if (kind === 'term_meta_bank') {
      const recs: YTermMeta[] = rows.map(([expression, mode, data]) => ({ dict, expression: String(expression).normalize('NFC'), mode: mode as YTermMeta['mode'], data }));
      await putAll('ytermMeta', recs);
      counts.termMeta += recs.length;
      for (const r of recs) kinds.add(r.mode);
    } else if (kind === 'kanji_bank') {
      await putAll('ykanji', rows.map((r) => convertKanjiRow(r, dict, version)));
      counts.kanji += rows.length;
      kinds.add('kanji');
    } else if (kind === 'kanji_meta_bank') {
      const recs: YKanjiMeta[] = rows.map(([character, mode, data]) => ({ dict, character: String(character), mode: mode as 'freq', data: data as YKanjiMeta['data'] }));
      await putAll('ykanjiMeta', recs);
      counts.kanjiMeta += recs.length;
      kinds.add('kanji-freq');
    } else if (kind === 'tag_bank') {
      const recs: YTag[] = rows.map(([name, category, order, notes, score]) => ({ dict, name: String(name), category: String(category ?? ''), order: Number(order) || 0, notes: String(notes ?? ''), score: Number(score) || 0 }));
      await putAll('ytags', recs);
      counts.tags += recs.length;
    }
    await yieldToUi();
  }

  // Media referenced by structured content (images), plus the optional dictionary stylesheet.
  let styles: string | undefined;
  const mediaNames = names.filter((n) => n.startsWith(prefix) && !n.endsWith('/') && !n.endsWith('.json') && n !== indexName);
  if (mediaNames.includes(prefix + 'styles.css')) styles = decoder.decode(readEntry(zip, prefix + 'styles.css'));
  const wanted = mediaNames.filter((n) => MIME[n.split('.').pop()?.toLowerCase() ?? '']);
  // A batch at a time: the archive is gone through once per batch (not once per file), each batch
  // is stored before the next is unpacked, and the page stays responsive in between.
  const BATCH = 150;
  for (let at = 0; at < wanted.length; at += BATCH) {
    const batch = new Set(wanted.slice(at, at + BATCH));
    const files = unzipSync(zip, { filter: (f) => batch.has(f.name) });
    const media = Object.entries(files).map(([name, data]) => ({ dict, path: name.slice(prefix.length), blob: new Blob([data as BlobPart], { type: MIME[name.split('.').pop()!.toLowerCase()] }) }));
    if (media.length) await putAll('media', media);
    counts.media += media.length;
    onProgress(`Importing media for ${dict}`, Math.min(at + BATCH, wanted.length), wanted.length);
    await yieldToUi();
  }

  const { tagMeta: _tm, ...rest } = index;
  const record: DictionaryRecord = { ...rest, title: dict, revision: String(index.revision), importDate: Date.now(), styles, counts, kinds: [...kinds] };
  const db = await openDb();
  const tx = db.transaction('dictionaries', 'readwrite');
  tx.objectStore('dictionaries').put(record);
  await txDone(tx);
  if (headwords.size) await setMeta(HEADWORDS + dict, [...headwords].filter((w) => !w.includes('\n')).join('\n'));
  onProgress(`Imported ${dict}`, 1, 1);
  return record;
}
