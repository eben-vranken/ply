// Baked opening data from the pipeline (docs/DATA_CONTRACT.md). Downloaded once
// per band, kept in IndexedDB (`data` table), and parsed into memory at launch.
import { db } from './db';

export interface TreeNode {
  g: number;
  e: number;
  o?: number;
  d: string;
  m: [uci: string, games: number, w: number, dr: number, b: number][];
  /** 1: counts are from every rating (deep data), not the band's */
  p?: 1;
}
export type Tree = Record<string, TreeNode>;

export interface Opening {
  id: number;
  eco: string;
  name: string;
  family: string;
  epd: string;
  uci: string[];
  san: string;
}
/**
 * ideas-<band>.json.gz (docs/DATA_CONTRACT.md): at a position, the opponent's best move if the side to
 * move passed (the threat), what it would gain them, and the common moves there that stop it.
 */
export interface Idea { t: string; g: number; s: string[] }
export type Ideas = Record<string, Idea>;

export interface Manifest {
  version: string;
  month: string;
  built: string;
  bands: number[];
  files: { name: string; bytes: number; sha256: string }[];
  /** opening family → its deep file, which carries lines on past the band's data */
  deep?: Record<string, string>;
}

export const BANDS = [1000, 1200, 1400, 1600, 1800, 2000];
const BASE = (import.meta.env?.BASE_URL ?? '/') + 'data/';

async function gunzipText(buf: ArrayBuffer): Promise<string> {
  const u = new Uint8Array(buf);
  // a dev server may already have decoded it (Content-Encoding: gzip)
  if (!(u[0] === 0x1f && u[1] === 0x8b)) return new TextDecoder().decode(u);
  const stream = new Blob([u]).stream().pipeThrough(new DecompressionStream('gzip'));
  return await new Response(stream).text();
}

async function fetchBytes(name: string, onBytes?: (n: number) => void): Promise<ArrayBuffer> {
  const r = await fetch(BASE + name, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`);
  if (!r.body || !onBytes) return await r.arrayBuffer();
  const reader = r.body.getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); n += value.length; onBytes(value.length);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out.buffer;
}

export async function fetchManifest(): Promise<Manifest> {
  const r = await fetch(BASE + 'manifest.json', { cache: 'no-cache' });
  if (!r.ok) throw new Error(`manifest: HTTP ${r.status}`);
  return await r.json();
}

export const filesFor = (band: number) => ['openings.json', `tree-${band}.json.gz`];
/** Files the app does without: fetched when the manifest lists them, never blocking a launch. */
export const optionalFor = (band: number) => [`ideas-${band}.json.gz`];

export interface Loaded { tree: Tree; openings: Opening[]; ideas: Ideas; version: string; band: number }

/**
 * Make sure every file for `band` is stored locally, downloading what is missing
 * or changed (sha256 differs from the manifest). Works offline once stored.
 */
export async function ensureFiles(band: number, progress?: (done: number, total: number) => void, update = false): Promise<string> {
  const need = filesFor(band);
  const have = await db.data.bulkGet(need);
  const stored = (await db.data.get('manifest.json'))?.text;
  let manifest: Manifest | null = stored ? JSON.parse(stored) : null;
  const missing = have.some((h) => !h);
  const extra = optionalFor(band), haveExtra = await db.data.bulkGet(extra);
  if (missing || update || haveExtra.some((h) => !h)) {
    try { manifest = await fetchManifest(); } catch (e) { if (missing) throw e; return manifest?.version ?? ''; }
  }
  if (!manifest) throw new Error('No data manifest');
  const stale = (names: string[], had: typeof have) => names.filter((n, i) => {
    const f = manifest!.files.find((x) => x.name === n);
    return !had[i] || (f && had[i]!.sha256 !== f.sha256);
  });
  const todo = stale(need, have);
  // an optional file only when this manifest has it; a failed download is tried again next launch
  const todoExtra = stale(extra, haveExtra).filter((n) => manifest!.files.some((x) => x.name === n));
  const total = todo.reduce((s, n) => s + (manifest!.files.find((x) => x.name === n)?.bytes ?? 0), 0);
  let done = 0;
  for (const name of todo) {
    const f = manifest.files.find((x) => x.name === name);
    const bytes = await fetchBytes(name, (n) => { done += n; progress?.(done, total); });
    await db.data.put({ name, bytes, sha256: f?.sha256 ?? '', version: manifest.version });
  }
  for (const name of todoExtra) {
    const f = manifest.files.find((x) => x.name === name)!;
    try { await db.data.put({ name, bytes: await fetchBytes(name, () => {}), sha256: f.sha256, version: manifest.version }); } catch { /* next launch */ }
  }
  await db.data.put({ name: 'manifest.json', text: JSON.stringify(manifest), version: manifest.version, sha256: '' });
  return manifest.version;
}

export async function loadBand(band: number): Promise<Loaded> {
  const [o, t, m] = await db.data.bulkGet(['openings.json', `tree-${band}.json.gz`, 'manifest.json']);
  if (!o?.bytes || !t?.bytes) throw new Error(`Data for band ${band} is not stored`);
  const [openings, tree] = await Promise.all([
    gunzipText(o.bytes).then(JSON.parse),
    gunzipText(t.bytes).then(JSON.parse)
  ]);
  const i = await db.data.get(`ideas-${band}.json.gz`);
  let ideas: Ideas = {};
  try { if (i?.bytes) ideas = JSON.parse(await gunzipText(i.bytes)); } catch { /* without ideas, Learn reads the board only */ }
  return { openings, tree, ideas, version: m?.version ?? '', band };
}

/** The stored manifest, if any. */
export async function storedManifest(): Promise<Manifest | null> {
  const t = (await db.data.get('manifest.json'))?.text;
  try { return t ? JSON.parse(t) : null; } catch { return null; }
}

/**
 * Deep files for these opening families: downloads what is missing or changed (when online),
 * then returns every stored one merged. Families without a deep file are skipped; a failed
 * download is tried again next time.
 */
export async function loadDeep(families: Iterable<string>): Promise<Tree> {
  const m = await storedManifest();
  const names = [...new Set([...families].map((f) => m?.deep?.[f]).filter((n): n is string => !!n))];
  const have = await db.data.bulkGet(names);
  const out: Tree = {};
  for (let i = 0; i < names.length; i++) {
    const f = m!.files.find((x) => x.name === names[i]);
    let row = have[i];
    if (f && (!row || row.sha256 !== f.sha256)) {
      try {
        row = { name: names[i], bytes: await fetchBytes(names[i]), sha256: f.sha256, version: m!.version };
        await db.data.put(row);
      } catch { /* offline: use what is stored */ }
    }
    if (!row?.bytes) continue;
    try { Object.assign(out, JSON.parse(await gunzipText(row.bytes))); } catch { /* a broken file: without it */ }
  }
  return out;
}

/** Is a newer data version published? */
export async function newerVersion(): Promise<string | null> {
  try {
    const m = await fetchManifest();
    const cur = (await db.data.get('manifest.json'))?.version;
    return m.version !== cur ? m.version : null;
  } catch { return null; }
}
