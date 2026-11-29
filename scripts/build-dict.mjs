#!/usr/bin/env node
// Builds the compact dictionary files the app imports into IndexedDB on first run.
//
//   JMdict_e.gz      -> public/dict/jmdict.json.gz   (terms)
//   kanjidic2.xml.gz -> public/dict/kanjidic.json.gz (kanji)
//                    -> public/dict/tags.json        (JMdict entity descriptions)
//   Kanjium accents  -> public/dict/pitch.zip       (pitch accents, as a Yomitan dictionary)
//   Jiten frequency  -> public/dict/freq.zip        (word frequency ranks, as a Yomitan dictionary)
//   KRADFILE-u       -> public/dict/kanji-parts.json (components and stroke counts, for pattern search)
//                    -> public/dict/headwords.txt    (every headword and reading, commonest first)
//                    -> public/dict/english.txt      (definitions as text, for searching in English)
//   CC-CEDICT        -> public/dict/cedict.json.gz   (Chinese: traditional, simplified, pinyin, definitions)
//
// Sources are the official EDRDG files and Kanjium's pitch accent list (all CC BY-SA 4.0).
// They are cached in .cache/.
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const cacheDir = join(root, '.cache');
const outDir = join(root, 'public', 'dict');

const SOURCES = {
  jmdict: { url: 'https://www.edrdg.org/pub/Nihongo/JMdict_e.gz', file: 'JMdict_e.gz' },
  kanjidic: { url: 'https://www.edrdg.org/kanjidic/kanjidic2.xml.gz', file: 'kanjidic2.xml.gz' },
  // Frequency ranks from jiten.moe's media corpus (CC BY-SA 4.0)
  freq: { url: 'https://api.jiten.moe/api/frequency-list/download', file: 'jiten-frequency.zip' },
  // CC-CEDICT (MDBG), CC BY-SA 4.0: the Chinese profile's built-in dictionary
  cedict: { url: 'https://www.mdbg.net/chinese/export/cedict/cedict_1_0_ts_utf-8_mdbg.txt.gz', file: 'cedict.txt.gz' },
  krad: { url: 'http://ftp.edrdg.org/pub/Nihongo/kradfile-u.gz', file: 'kradfile-u.gz' },
  pitch: { url: 'https://raw.githubusercontent.com/mifunetoshiro/kanjium/master/data/source_files/raw/accents.txt', file: 'kanjium-accents.txt' },
};

async function exists(p) {
  try { await stat(p); return true; } catch { return false; }
}

/**
 * Downloads a source file into .cache/. With DICT_REFRESH=1 a cached copy is refreshed, but kept
 * (with a warning) if the download fails, so an unreachable EDRDG server never breaks a deploy.
 */
async function download({ url, file }) {
  const dest = join(cacheDir, file);
  const cached = await exists(dest);
  if (cached && process.env.DICT_REFRESH !== '1') return dest;
  try {
    await writeFile(dest, await fetchRetry(url));
  } catch (e) {
    if (!cached) throw e;
    console.warn(`Could not refresh ${file} (${e.cause?.code ?? e.message}); using the cached copy.`);
  }
  return dest;
}

const XML_ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
function unescapeXml(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return XML_ENTITIES[e] ?? m;
  });
}

/** All inner texts of <tag>...</tag> inside block. JMdict entity references (&v5r;) are returned as the bare code. */
function all(block, tag) {
  const out = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'g');
  let m;
  while ((m = re.exec(block))) {
    const v = m[1];
    const ent = /^&([\w\-.]+);$/.exec(v);
    out.push(ent && !(ent[1] in XML_ENTITIES) ? ent[1] : unescapeXml(v));
  }
  return out;
}
const one = (block, tag) => all(block, tag)[0];
const has = (block, tag) => new RegExp(`<${tag}\\s*/>`).test(block);

const COMMON_PRI = new Set(['news1', 'ichi1', 'spec1', 'spec2', 'gai1']);

/** Lower is more frequent/important. 0..~100 */
function priorityScore(pris) {
  let best = 1000;
  for (const p of pris) {
    const nf = /^nf(\d+)$/.exec(p);
    if (nf) best = Math.min(best, Number(nf[1]));
    else if (p === 'news1' || p === 'ichi1' || p === 'spec1') best = Math.min(best, 24);
    else if (p === 'spec2' || p === 'gai1') best = Math.min(best, 36);
    else if (p === 'news2' || p === 'ichi2' || p === 'gai2') best = Math.min(best, 60);
  }
  return best;
}

async function buildJmdict() {
  const xml = gunzipSync(await readFile(await download(SOURCES.jmdict))).toString('utf8');

  // Entity descriptions (part of speech, misc, field, dialect tags).
  const tags = {};
  for (const m of xml.matchAll(/<!ENTITY ([\w\-.]+) "([^"]*)">/g)) tags[m[1]] = m[2];

  const entries = [];
  const body = xml.slice(xml.indexOf('<JMdict>'));
  const entryRe = /<entry>([\s\S]*?)<\/entry>/g;
  let m;
  while ((m = entryRe.exec(body))) {
    const e = m[1];
    const seq = Number(one(e, 'ent_seq'));
    const k = [];
    for (const kb of all(e, 'k_ele')) {
      const kpri = all(kb, 'ke_pri');
      const item = { t: one(kb, 'keb') };
      const inf = all(kb, 'ke_inf');
      if (inf.length) item.i = inf;
      if (kpri.length) item.p = priorityScore(kpri);
      if (kpri.some((p) => COMMON_PRI.has(p))) item.c = 1;
      k.push(item);
    }
    const r = [];
    for (const rb of all(e, 'r_ele')) {
      const rpri = all(rb, 're_pri');
      const item = { t: one(rb, 'reb') };
      if (has(rb, 're_nokanji')) item.n = 1;
      const restr = all(rb, 're_restr');
      if (restr.length) item.r = restr;
      const inf = all(rb, 're_inf');
      if (inf.length) item.i = inf;
      if (rpri.length) item.p = priorityScore(rpri);
      if (rpri.some((p) => COMMON_PRI.has(p))) item.c = 1;
      r.push(item);
    }
    const s = [];
    let lastPos = [];
    for (const sb of all(e, 'sense')) {
      let pos = all(sb, 'pos');
      if (pos.length) lastPos = pos; else pos = lastPos;
      const sense = { p: pos, g: all(sb, 'gloss') };
      const misc = all(sb, 'misc');
      if (misc.length) sense.m = misc;
      const field = all(sb, 'field');
      if (field.length) sense.f = field;
      const dial = all(sb, 'dial');
      if (dial.length) sense.d = dial;
      const info = all(sb, 's_inf');
      if (info.length) sense.n = info.join('; ');
      const stagk = all(sb, 'stagk');
      if (stagk.length) sense.sk = stagk;
      const stagr = all(sb, 'stagr');
      if (stagr.length) sense.sr = stagr;
      const xref = all(sb, 'xref');
      if (xref.length) sense.x = xref.map((x) => x.split('・')[0]);
      if (sense.g.length) s.push(sense);
    }
    if (!s.length) continue;
    entries.push({ id: seq, k, r, s });
  }
  console.log(`JMdict: ${entries.length} entries, ${Object.keys(tags).length} tags`);
  return { entries, tags };
}

/** Names of radicals (のぎへん → 禾), from KANJIDIC2. */
const radNames = {};

async function buildKanjidic() {
  const xml = gunzipSync(await readFile(await download(SOURCES.kanjidic))).toString('utf8');
  const out = [];
  const re = /<character>([\s\S]*?)<\/character>/g;
  let m;
  while ((m = re.exec(xml))) {
    const c = m[1];
    const k = { c: one(c, 'literal') };
    const readings = [...c.matchAll(/<reading r_type="(ja_on|ja_kun)"[^>]*>([^<]*)<\/reading>/g)];
    k.on = readings.filter((x) => x[1] === 'ja_on').map((x) => x[2]);
    k.kun = readings.filter((x) => x[1] === 'ja_kun').map((x) => x[2]);
    k.m = [...c.matchAll(/<meaning>([^<]*)<\/meaning>/g)].map((x) => unescapeXml(x[1]));
    const nanori = all(c, 'nanori');
    if (nanori.length) k.na = nanori;
    const sc = one(c, 'stroke_count');
    if (sc) k.sc = Number(sc);
    const g = one(c, 'grade');
    if (g) k.g = Number(g);
    const f = one(c, 'freq');
    if (f) k.f = Number(f);
    const j = one(c, 'jlpt');
    if (j) k.j = Number(j);
    const rad = /<rad_value rad_type="classical">(\d+)<\/rad_value>/.exec(c);
    if (rad) k.rad = Number(rad[1]);
    for (const name of all(c, 'rad_name')) radNames[name] ??= k.c;
    out.push(k);
  }
  console.log(`KANJIDIC2: ${out.length} kanji`);
  return out;
}

/**
 * Pattern search data. Components of every kanji (KRADFILE-u, EDRDG, CC BY-SA 4.0) with its
 * stroke count, one kanji per line as "亜7｜一口"; and names for the components.
 */
async function buildParts(kanji) {
  const strokes = new Map(kanji.map((k) => [k.c, k.sc ?? 0]));
  const lines = [];
  // The components file is kept in the repository (scripts/data): its server is often unreachable
  // from build machines, and it rarely changes.
  const local = join(root, 'scripts', 'data', 'kradfile-u.gz');
  for (const line of gunzipSync(await readFile((await exists(local)) ? local : await download(SOURCES.krad))).toString('utf8').split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const [k, parts] = line.split(' : ');
    if (!k || !parts) continue;
    lines.push(`${k.trim()}${strokes.get(k.trim()) ?? 0}${parts.trim().split(/\s+/).join('')}`);
  }
  // Forms that are parts of kanji but not kanji themselves have names of their own.
  const names = {
    ...radNames,
    さんずい: '氵', にんべん: '⺅', てへん: '扌', りっしんべん: '忄', くさかんむり: '⺾', しんにょう: '辶', しんにゅう: '辶',
    けものへん: '犭', しめすへん: '礻', ころもへん: '衤', れっか: '灬', れんが: '灬', おおざと: '⻏', こざとへん: '⻖', こざと: '⻖',
    あみがしら: '罒', おいかんむり: '⺹', ひとやね: '𠆢', りっとう: '刂', やまいだれ: '疒', まだれ: '广', がんだれ: '厂',
    うかんむり: '宀', わかんむり: '冖', なべぶた: '亠', にすい: '冫', ぎょうにんべん: '彳', しかばね: '尸', くにがまえ: '囗',
    いとへん: '糸', ごんべん: '言', きへん: '木', かねへん: '金', うおへん: '魚', さかなへん: '魚', つちへん: '土', おんなへん: '女',
    くちへん: '口', にくづき: '月', つきへん: '月', めへん: '目', いしへん: '石', のぎへん: '禾', こめへん: '米', むしへん: '虫',
    かいへん: '貝', あしへん: '足', くるまへん: '車', とりへん: '酉', しょくへん: '食', うまへん: '馬', ゆみへん: '弓', やまへん: '山',
    おうへん: '王', たまへん: '王', たへん: '田', ひへん: '日', にちへん: '日', たけかんむり: '竹', あめかんむり: '雨', おおがい: '頁',
    ふるとり: '隹', したごころ: '心', かわへん: '革', ほねへん: '骨', みみへん: '耳', ふねへん: '舟', うしへん: '牛', ひつじへん: '羊',
    もんがまえ: '門', えんにょう: '廴', ぼくづくり: '攵', のぶん: '攵', さんづくり: '彡', はつがしら: '癶', とらがしら: '虍',
  };
  const json = JSON.stringify({ parts: lines.join('\n'), names });
  await writeFile(join(outDir, 'kanji-parts.json'), json);
  console.log(`Kanji parts: ${lines.length} kanji, ${Object.keys(names).length} names (${(json.length / 1e3).toFixed(0)} kB)`);
  return { file: 'kanji-parts.json', size: Buffer.byteLength(json), count: lines.length };
}

/**
 * English search: one line per entry, "id<TAB>gloss; gloss | gloss…" (senses apart with |), the
 * commonest entries first. Searched as text on the device, like grep.
 */
async function buildEnglish(entries) {
  const rank = (e) => Math.min(...[...e.k, ...e.r].map((f) => f.p ?? 1000)) - ([...e.k, ...e.r].some((f) => f.c) ? 2000 : 0);
  const lines = [...entries].sort((a, b) => rank(a) - rank(b)).map((e) => `${e.id}\t${e.s.map((s) => s.g.join('; ')).join(' | ').replace(/[\t\n]/g, ' ')}`);
  const text = lines.join('\n');
  await writeFile(join(outDir, 'english.txt'), text);
  console.log(`English index: ${lines.length} entries (${(Buffer.byteLength(text) / 1e6).toFixed(1)} MB)`);
  return { file: 'english.txt', size: Buffer.byteLength(text), count: lines.length };
}

/**
 * CC-CEDICT as rows of [traditional, simplified, pinyin, definitions, Taiwan pinyin?] (pinyin
 * with tone numbers, as in the source; the app writes the tone marks).
 */
async function buildCedict() {
  const rows = [];
  for (const line of gunzipSync(await readFile(await download(SOURCES.cedict))).toString('utf8').split('\n')) {
    const m = /^(\S+) (\S+) \[([^\]]*)\] \/(.*)\/\s*$/.exec(line);
    if (!m) continue;
    const defs = m[4].split('/').filter(Boolean);
    const tw = /Taiwan pr\. \[([^\]]+)\]/.exec(m[4])?.[1];
    rows.push(tw ? [m[1], m[2], m[3], defs, tw] : [m[1], m[2], m[3], defs]);
  }
  if (rows.length < 50000) throw new Error(`only ${rows.length} entries`);
  // For searching in English (as for Japanese): "id<TAB>definitions", ids being the rows' positions.
  const english = rows.map((r, i) => `${i + 1}\t${r[3].filter((d) => !/^(Taiwan pr\.|CL:|variant of|old variant of|see )/.test(d)).join('; ').replace(/[\t\n]/g, ' ')}`).join('\n');
  await writeFile(join(outDir, 'zh-english.txt'), english);
  // For pattern search: every word, in both scripts.
  const words = new Set();
  for (const r of rows) { words.add(r[0]); words.add(r[1]); }
  await writeFile(join(outDir, 'zh-headwords.txt'), [...words].join('\n'));
  const gz = gzipSync(JSON.stringify({ format: 1, title: 'CC-CEDICT', version: new Date().toISOString().slice(0, 10), rows }), { level: 9 });
  await writeFile(join(outDir, 'cedict.json.gz'), gz);
  console.log(`CC-CEDICT: ${rows.length} entries, cedict.json.gz (${(gz.length / 1e6).toFixed(1)} MB)`);
  return { file: 'cedict.json.gz', size: gz.length, count: rows.length };
}

/** Every headword and reading in JMdict, one per line, the commonest entries first. */
async function buildHeadwords(entries) {
  const rank = (e) => Math.min(...[...e.k, ...e.r].map((f) => f.p ?? 1000)) - ([...e.k, ...e.r].some((f) => f.c) ? 2000 : 0);
  const seen = new Set();
  for (const e of [...entries].sort((a, b) => rank(a) - rank(b))) for (const f of [...e.k, ...e.r]) seen.add(f.t);
  const text = [...seen].join('\n');
  await writeFile(join(outDir, 'headwords.txt'), text);
  console.log(`Headwords: ${seen.size} (${(Buffer.byteLength(text) / 1e6).toFixed(1)} MB)`);
  return { file: 'headwords.txt', size: Buffer.byteLength(text), count: seen.size };
}

/**
 * Jiten's frequency dictionary, cut to the commonest FREQ_MAX ranks (the full list is 600,000
 * rows, slow to import on a phone for words too rare to matter).
 */
const FREQ_MAX = 150000;
const FREQ_TITLE = 'Jiten frequency';
async function buildFreq(version) {
  const zip = unzipSync(new Uint8Array(await readFile(await download(SOURCES.freq))));
  const rank = (d) => (typeof d === 'number' ? d : typeof d?.value === 'number' ? d.value : d?.frequency?.value ?? (typeof d?.frequency === 'number' ? d.frequency : Infinity));
  const rows = [];
  for (const [name, data] of Object.entries(zip)) {
    if (!/^term_meta_bank_\d+\.json$/.test(name)) continue;
    for (const row of JSON.parse(strFromU8(data))) if (row[1] === 'freq' && rank(row[2]) <= FREQ_MAX) rows.push(row);
  }
  if (!rows.length) throw new Error('no rows');
  const files = {
    'index.json': strToU8(JSON.stringify({
      title: FREQ_TITLE, revision: version, format: 3, author: 'Jiten', url: 'https://jiten.moe', frequencyMode: 'rank-based',
      attribution: 'Frequency ranks from jiten.moe, CC BY-SA 4.0', description: `How common a word is across the media on jiten.moe (1 = most common; the first ${FREQ_MAX.toLocaleString('en')} ranks).`,
    })),
  };
  const BANK = 20000;
  for (let i = 0; i < rows.length; i += BANK) files[`term_meta_bank_${i / BANK + 1}.json`] = strToU8(JSON.stringify(rows.slice(i, i + BANK)));
  const out = zipSync(files, { level: 9 });
  await writeFile(join(outDir, 'freq.zip'), out);
  console.log(`Frequency: ${rows.length} entries, freq.zip (${(out.length / 1e6).toFixed(1)} MB)`);
  return { file: 'freq.zip', size: out.length, count: rows.length, title: FREQ_TITLE };
}

/** Kanjium's "word<TAB>reading<TAB>positions" list as a Yomitan pitch dictionary (a zip). */
async function buildPitch(version) {
  const rows = [];
  for (const line of (await readFile(await download(SOURCES.pitch), 'utf8')).split('\n')) {
    const [word, reading, pos] = line.trim().split('\t');
    if (!word || pos === undefined) continue;
    const pitches = pos.split(',').map((p) => Number(p.replace(/\(.*?\)/g, ''))).filter((n) => Number.isInteger(n) && n >= 0).map((position) => ({ position }));
    if (pitches.length) rows.push([word, 'pitch', { reading: reading || word, pitches }]);
  }
  const files = {
    'index.json': strToU8(JSON.stringify({
      title: PITCH_TITLE, revision: version, format: 3, author: 'Kanjium (mifunetoshiro)',
      url: 'https://github.com/mifunetoshiro/kanjium', attribution: 'Pitch accents from Kanjium, CC BY-SA 4.0',
      description: 'Pitch accent positions.',
    })),
  };
  const BANK = 20000;
  for (let i = 0; i < rows.length; i += BANK) files[`term_meta_bank_${i / BANK + 1}.json`] = strToU8(JSON.stringify(rows.slice(i, i + BANK)));
  const zip = zipSync(files, { level: 9 });
  await writeFile(join(outDir, 'pitch.zip'), zip);
  console.log(`Pitch: ${rows.length} entries, pitch.zip (${(zip.length / 1e6).toFixed(1)} MB)`);
  return { file: 'pitch.zip', size: zip.length, count: rows.length, title: PITCH_TITLE };
}
const PITCH_TITLE = 'Pitch accent (Kanjium)';

await mkdir(cacheDir, { recursive: true });
await mkdir(outDir, { recursive: true });

const { entries, tags } = await buildJmdict();
const kanji = await buildKanjidic();
const version = new Date().toISOString().slice(0, 10);

const jm = gzipSync(JSON.stringify({ format: 1, title: 'JMdict (English)', version, entries }), { level: 9 });
await writeFile(join(outDir, 'jmdict.json.gz'), jm);
const kd = gzipSync(JSON.stringify({ format: 1, title: 'KANJIDIC2', version, kanji }), { level: 9 });
await writeFile(join(outDir, 'kanjidic.json.gz'), kd);
await writeFile(join(outDir, 'tags.json'), JSON.stringify(tags));
// The pitch list is an extra: a failed download must not stop a deploy.
// Pattern search data is an extra too.
const parts = await buildParts(kanji).catch((e) => { console.warn(`No kanji parts: ${e.message}`); return null; });
const headwords = await buildHeadwords(entries);
const english = await buildEnglish(entries);
const cedict = await buildCedict().catch((e) => { console.warn(`No CC-CEDICT: ${e.message}`); return null; });
const freq = await buildFreq(version).catch((e) => { console.warn(`No frequency dictionary: ${e.message}`); return null; });
const pitch = await buildPitch(version).catch((e) => { console.warn(`No pitch dictionary: ${e.message}`); return null; });
await writeFile(
  join(outDir, 'manifest.json'),
  JSON.stringify({ version, files: { jmdict: { file: 'jmdict.json.gz', size: jm.length, count: entries.length }, kanjidic: { file: 'kanjidic.json.gz', size: kd.length, count: kanji.length }, ...(pitch ? { pitch } : {}), ...(freq ? { freq } : {}), ...(parts ? { parts } : {}), headwords, english, ...(cedict ? { cedict } : {}) } }, null, 1),
);
console.log(`Wrote jmdict.json.gz (${(jm.length / 1e6).toFixed(1)} MB), kanjidic.json.gz (${(kd.length / 1e6).toFixed(1)} MB)`);

/** fetch with retries and exponential backoff (CI networks occasionally time out). */
async function fetchRetry(url, attempts = 5) {
  for (let i = 1; ; i++) {
    try {
      console.log(`Downloading ${url}${i > 1 ? ` (attempt ${i})` : ''}`);
      const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
      if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      if (i >= attempts) throw e;
      const wait = 2000 * 2 ** (i - 1);
      console.warn(`  failed (${e.cause?.code ?? e.message}); retrying in ${wait / 1000}s`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}
