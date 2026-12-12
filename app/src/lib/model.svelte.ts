// The app model: loaded data, your repertoire and lines, cards and grading.
// Big structures live outside $state (they are large and change wholesale);
// `model.rev` ticks whenever they change, so views re-derive from it.
import { app, save, onSave, replaceSettings, DEFAULTS, type Settings } from './state.svelte';
import { db, rawDb, removeRows, removeReview, SYNCED, type CardRow, type RepRow, type ReviewRow, type Mode, type BookRow } from './db';
import { ensureFiles, loadBand, loadDeep, newerVersion, BANDS, type Loaded, type Opening, type Tree } from './data';
import { START_EPD, child, epdAfter, san, sans, moveOrder, turnOf, fenOf, hashId, type Side } from './chess';
import { branchCues } from './cue';
import { makeCtx, nodeAt, generate, pathTo, coverage, myMoves, replies, lineReplies, otherOrders, moveId, sectionOf, type Ctx, type Lines, type MoveSpec, type Section, type GenOpts, type Pos } from './srs/lines';
import { buildQueue, dayStart, NEAR_R, type QItem } from './srs/queue';
import { grade, retrievability, stageOf, createEmptyCard, revive, Rating, type Stage, type Card } from './srs/fsrs';
import { earnsCredit, HARD_DIFFICULTY } from './srs/credit';
import { segment, deviationText, wholeLineToday } from './srs/segment';
import { rate } from './srs/grade';
import { limitsFor, planCatchUp, dayOf } from './srs/catchup';
import { setWeights } from './srs/fsrs';
import type { Item, Outcome, Ask } from './session';
import { restamp } from './cloud/merge';

export const model = $state({
  status: 'boot' as 'boot' | 'downloading' | 'loading' | 'ready' | 'error',
  progress: 0,
  error: '',
  version: '',
  band: 1200,
  rev: 0,
  notice: ''
});

let D: Loaded | null = null;
let ctx: Ctx | null = null;
/** opening families whose deep files were asked for (with this band's data) */
const deepAsked = new Set<string>();
/** a position's node: the band's tree, else the deep data */
const tnode = (e: string) => (ctx ? nodeAt(ctx, e) : undefined);
const L: Partial<Record<Side, Lines>> = {};
const rep = new Map<string, RepRow>();
/** your own book: opponent replies your lines follow beyond the band's tree */
const book = new Map<string, BookRow>();
const cards = new Map<string, CardRow>();
let reviewsToday: ReviewRow[] = [];
const rk = (side: Side, epd: string) => side + '|' + epd;
const bump = () => { model.rev++; };

export const data = () => D;
/** A position's node: the band's tree, else the deep data your lines loaded (Explore, the move editor). */
export const treeNode = (epd: string) => tnode(epd);
export const lines = () => L;
export const allCards = () => cards;
export const getCtx = () => ctx;

// ---------------------------------------------------------------- settings
/** The bands the data has (the manifest lists them; higher bands appear once the pipeline builds them). */
let bandsHere: number[] = BANDS;
export const bandList = () => bandsHere;
export const bandFor = (rating: number) => bandsHere.reduce((best, b) => (Math.abs(b - (rating + 350)) < Math.abs(best - (rating + 350)) ? b : best), bandsHere[0]);
export const currentBand = () => (app.band >= 1000 ? app.band : app.autoBand || 1200);
export function depthLimit(): number {
  if (app.depth >= 4) return app.depth;
  const r = app.rating;
  if (!r || r < 1000) return 8;
  if (r < 1300) return 10;
  if (r < 1600) return 12;
  return 14;
}
const genOpts = (side: Side): GenOpts => ({ side, depth: depthLimit(), replyPct: app.replyPct / 100, minGames: 50, rootPct: 0.01 });
const today0 = () => dayStart(Date.now(), app.rollover);

// ---------------------------------------------------------------- boot
export async function boot() {
  try {
    navigator.storage?.persist?.();
    const stored = await db.settings.get('app');
    savedApp = { value: (stored?.value ?? {}) as Record<string, unknown>, stamps: stored?.stamps ?? {} };
    floor = ((await db.meta.get('floor'))?.value as number | undefined) ?? 0;
    if (stored?.value) replaceSettings(stored.value as Partial<Settings>);
    setWeights(app.fsrsWeights);
    onSave(mirrorSettings);
    save();
    await loadAll(currentBand());
    void autoUpdate();
  } catch (e) {
    console.error(e);
    model.status = 'error';
    model.error = e instanceof Error ? e.message : String(e);
  }
}

// Settings are one row; sync merges it one setting at a time, so each save stamps the settings
// that changed (lib/cloud/merge.ts, restamp). Choices made during onboarding are stamped 0.
let savedApp: { value: Record<string, unknown>; stamps: Record<string, number> } = { value: {}, stamps: {} };
/** the change time defaults get: 0, or just after an account-wide Reset all progress */
let floor = 0;
function mirrorSettings(s: Settings) {
  const next = s as unknown as Record<string, unknown>;
  const { stamps, changed } = restamp(savedApp.value, savedApp.stamps, next, Date.now(), !savedApp.value.onboarded, DEFAULTS as unknown as Record<string, unknown>, floor);
  if (!changed) return;
  savedApp = { value: next, stamps };
  void db.settings.put({ key: 'app', value: s, stamps });
}

async function loadAll(band: number) {
  model.status = 'downloading';
  model.progress = 0;
  model.version = await ensureFiles(band, (d, t) => (model.progress = t ? d / t : 0));
  try { const m = JSON.parse((await db.data.get('manifest.json'))?.text ?? '{}'); if (Array.isArray(m.bands) && m.bands.length) bandsHere = m.bands; } catch { /* keep the defaults */ }
  model.status = 'loading';
  D = await loadBand(band);
  model.band = band;
  ctx = makeCtx(D.tree, D.openings);
  deepAsked.clear();
  rep.clear();
  for (const r of await db.repertoire.toArray()) rep.set(rk(r.side, r.epd), r);
  book.clear();
  for (const b of await db.book.toArray()) book.set(rk(b.side, b.epd), b);
  if (!rep.size) await chooseStarter();
  cards.clear();
  for (const c of await db.cards.toArray()) cards.set(c.id, c);
  reviewsToday = await db.reviews.where('at').aboveOrEqual(today0()).toArray();
  regenerate();
  model.status = 'ready';
  bump();
}

/** Data updates: a new manifest version downloads the changed files on Wi-Fi. */
async function autoUpdate() {
  const conn = (navigator as unknown as { connection?: { type?: string; saveData?: boolean } }).connection;
  if (conn?.type && conn.type !== 'wifi' && conn.type !== 'ethernet') return;
  const v = await newerVersion();
  if (!v) return;
  await ensureFiles(currentBand(), undefined, true);
  await loadAll(currentBand());
  model.notice = `Opening data updated to ${v}. Your lines were regenerated.`;
}

/** Switch band (Settings lock, or growth): downloads that band's files and regenerates. */
export async function switchBand(band: number) {
  if (band === model.band && D) return;
  await loadAll(band);
}

// ---------------------------------------------------------------- names
export function openingAt(epd: string, path?: string[]): Opening | null {
  if (!D || !ctx) return null;
  const own = ctx.named.get(epd);
  if (own !== undefined) return D.openings[own];
  if (path) {
    let e = START_EPD;
    let best: number | undefined;
    for (const u of path) { e = child(e, u); const id = ctx.named.get(e); if (id !== undefined) best = id; }
    if (best !== undefined) return D.openings[best];
  }
  const o = tnode(epd)?.o;
  return o !== undefined ? D.openings[o] : null;
}
export function nameOf(epd: string, path?: string[]): [eco: string, name: string] {
  const o = openingAt(epd, path);
  return o ? [o.eco, o.name] : ['', 'Starting position'];
}
export const labelOf = (epd: string, path?: string[]) => { const [eco, n] = nameOf(epd, path); return eco ? `${n} (${eco})` : n; };

// ---------------------------------------------------------------- repertoire
export const mine = (side: Side, epd: string) => rep.get(rk(side, epd))?.moves;
export const movesAt = (side: Side, epd: string) => (ctx ? myMoves(ctx, mine, side, epd) : []);
export const repRow = (side: Side, epd: string) => rep.get(rk(side, epd));
/** opponent replies you added yourself at a position */
export const bookAt = (side: Side, epd: string) => book.get(rk(side, epd))?.replies;
/** what you play at a position now, and whether it is your own choice rather than the default */
export const currentAt = (side: Side, epd: string) => ({ moves: movesAt(side, epd), own: !!mine(side, epd)?.length });
/** every opponent reply your lines follow from a position, with its share of games */
const oppReplies = (side: Side, epd: string, ply = 1) => (ctx ? lineReplies(ctx, bookAt, side, epd, ply === 0 ? 0.01 : app.replyPct / 100, 50) : []);
/** the band's tree knows the position, or your own moves or book carry the line on */
const reached = (side: Side, epd: string) => !!tnode(epd) || !!(turnOf(epd) === side ? mine(side, epd)?.length : bookAt(side, epd)?.length);

function starterRows(section: Section): RepRow[] {
  const rows: RepRow[] = [];
  const at = (side: Side, path: string[], move: string) => rows.push({ side, epd: epdAfter(path), moves: [move] });
  // an opening picked from the full list: your moves along its main line
  const along = (side: Side, path: string) => { let e = START_EPD; for (const u of path.split(' ').filter(Boolean)) { if (turnOf(e) === side) rows.push({ side, epd: e, moves: [u] }); e = child(e, u); } };
  if (section === 'White' && app.whitePath) along('w', app.whitePath);
  else if (section === 'Black vs 1.e4' && app.blackE4Path) along('b', app.blackE4Path);
  else if (section === 'Black vs 1.d4' && app.blackD4Path) along('b', app.blackD4Path);
  else if (section === 'White') {
    if (app.white === "Queen's Gambit") { at('w', [], 'd2d4'); at('w', ['d2d4', 'd7d5'], 'c2c4'); }
    else { at('w', [], 'e2e4'); at('w', ['e2e4', 'e7e5'], 'g1f3'); at('w', ['e2e4', 'e7e5', 'g1f3', 'b8c6'], 'f1c4'); }
  } else if (section === 'Black vs 1.e4') {
    at('b', ['e2e4'], app.blackE4 === 'Sicilian Defense' ? 'c7c5' : 'e7e5');
  } else if (section === 'Black vs 1.d4') {
    if (app.blackD4 === "King's Indian") { at('b', ['d2d4'], 'g8f6'); at('b', ['d2d4', 'g8f6', 'c2c4'], 'g7g6'); }
    else { at('b', ['d2d4'], 'd7d5'); at('b', ['d2d4', 'd7d5', 'c2c4'], 'e7e6'); }
  } else if (D) {
    // every other first move: 1...d5 or 1...e5 by the default-move rule
    for (const [u] of replies(ctx!, START_EPD, 0.01, 50)) {
      if (u === 'e2e4' || u === 'd2d4') continue;
      const e = child(START_EPD, u);
      const n = D.tree[e];
      if (!n) continue;
      const cands = n.m.filter(([m]) => m === 'd7d5' || m === 'e7e5');
      const ok = cands.filter(([m]) => { const c = D!.tree[child(e, m)]; return c && -c.e >= -n.e - 30; });
      const pick = (ok[0] ?? cands[0])?.[0];
      if (pick) rows.push({ side: 'b', epd: e, moves: [pick] });
    }
  }
  return rows;
}

/** Section of a position your lines reach; null when the lines do not reach it (yet). */
function sectionOfEpd(side: Side, epd: string): Section | null {
  const p = L[side]?.pos.get(epd);
  return p ? sectionOf(side, p.root) : null;
}

async function applyStarter(sections: Section[]) {
  // before onboarding is done the starter rows are defaults (updatedAt 0, no tombstones), so on a
  // new device they never replace the repertoire an account already has
  const fresh = !app.onboarded;
  const raw = rawDb();
  for (const s of sections) {
    // drop overrides in this section, then write the starter ones
    const dropRep: [Side, string][] = [];
    for (const r of [...rep.values()]) {
      const sec = r.side === 'w' ? 'White' : sectionOfEpd('b', r.epd);
      if (sec === s) { rep.delete(rk(r.side, r.epd)); dropRep.push([r.side, r.epd]); }
    }
    if (fresh) await raw.repertoire.bulkDelete(dropRep); else await removeRows('repertoire', dropRep);
    const rows = starterRows(s);
    for (const r of rows) rep.set(rk(r.side, r.epd), r);
    if (fresh) await raw.repertoire.bulkPut(rows.map((r) => ({ ...r, updatedAt: floor }))); else await db.repertoire.bulkPut(rows);
    // your own book replies in this section go too
    const dropBook: [Side, string][] = [];
    for (const b of [...book.values()]) {
      const sec = b.side === 'w' ? 'White' : sectionOfEpd('b', b.epd);
      if (sec === s) { book.delete(rk(b.side, b.epd)); dropBook.push([b.side, b.epd]); }
    }
    if (fresh) await raw.book.bulkDelete(dropBook); else await removeRows('book', dropBook);
  }
}

/** Onboarding: write the starter repertoire for the openings picked. */
export async function chooseStarter() {
  await applyStarter(['White', 'Black vs 1.e4', 'Black vs 1.d4']);
  regenerate();
  await applyStarter(['Black vs others']);
  regenerate();
  bump();
}

export async function addCards(rows: CardRow[]) {
  for (const r of rows) if (!cards.has(r.id)) cards.set(r.id, r);
  await db.cards.bulkPut(rows.map((r) => $state.snapshot(r) as CardRow));
  bump();
}
export async function deleteCard(id: string) {
  cards.delete(id);
  await removeRows('cards', [id]);
  bump();
}

export async function resetSection(s: Section) {
  const before = snapshotIds();
  await applyStarter([s]);
  regenerate();
  await retireDropped(before);
  bump();
}

/** Set your move(s) at a position. Cards no longer in your lines below it are retired. */
export async function setMoves(side: Side, epd: string, moves: string[], note?: string) {
  const before = snapshotIds();
  const row: RepRow = { side, epd, moves, note: note ?? rep.get(rk(side, epd))?.note };
  rep.set(rk(side, epd), row);
  await db.repertoire.put(row);
  regenerate();
  await retireDropped(before, epd);
  bump();
}
export async function setNote(side: Side, epd: string, note: string) {
  const row: RepRow = rep.get(rk(side, epd)) ?? { side, epd, moves: movesAt(side, epd) };
  row.note = note;
  rep.set(rk(side, epd), row);
  await db.repertoire.put(row);
  bump();
}
export const noteAt = (side: Side, epd: string) => rep.get(rk(side, epd))?.note;

const snapshotIds = () => new Set([...(L.w?.cards.keys() ?? []), ...(L.b?.cards.keys() ?? [])]);
async function retireDropped(before: Set<string>, under?: string) {
  const now = new Set([...(L.w?.cards.keys() ?? []), ...(L.b?.cards.keys() ?? [])]);
  const gone: CardRow[] = [];
  for (const id of before) {
    if (now.has(id)) continue;
    const c = cards.get(id);
    if (!c || c.suspended) continue;
    if (under && !(c.path ?? []).some((_, i) => epdAfter((c.path ?? []).slice(0, i)) === under) && c.epd !== under) continue;
    c.suspended = 1;
    gone.push(c);
  }
  if (gone.length) await db.cards.bulkPut(gone.map((c) => $state.snapshot(c) as CardRow));
}

// ---------------------------------------------------------------- lines and candidates
let newMoveSpecs: MoveSpec[] = [];
export const candidates = () => ({ moves: newMoveSpecs });

export function regenerate() {
  if (!ctx) return;
  L.w = generate(ctx, mine, genOpts('w'), bookAt);
  L.b = generate(ctx, mine, genOpts('b'), bookAt);
  newMoveSpecs = [...L.w.cards.values(), ...L.b.cards.values()].filter((s) => !cards.has(s.id));
  bump();
  void extendDeep();
}

/**
 * Lines that stop before your depth limit go on in the deep data of their opening family
 * (docs/DATA_CONTRACT.md): fetch those families' deep files (stored for offline use), then
 * regenerate. Each family is asked for once per data load, so this settles in a few rounds.
 */
async function extendDeep() {
  if (!ctx || !D) return;
  const want = new Set<string>();
  const limit = depthLimit();
  for (const Ls of [L.w, L.b]) {
    if (!Ls) continue;
    for (const leaf of Ls.leaves) {
      const p = Ls.pos.get(leaf);
      if (!p || p.mine >= limit) continue;
      const o = (tnode(leaf) ?? (p.parent ? tnode(p.parent) : undefined))?.o;
      const fam = o !== undefined ? D.openings[o]?.family : undefined;
      if (fam && !deepAsked.has(fam)) want.add(fam);
    }
  }
  if (!want.size) return;
  for (const f of want) deepAsked.add(f);
  const before = ctx;
  let more: Tree;
  try { more = await loadDeep(deepAsked); } catch { return; }
  if (ctx !== before || !Object.keys(more).length) return; // the band changed meanwhile, or nothing new
  ctx.deep = more;
  regenerate();
}

/** Move cards whose position your lines no longer reach. */
export function rareCards(): CardRow[] {
  return [...cards.values()].filter((c) => !c.suspended && !L[c.side]?.cards.has(c.id));
}
export async function retireRare() {
  const r = rareCards();
  for (const c of r) c.suspended = 1;
  await db.cards.bulkPut(r.map((c) => $state.snapshot(c) as CardRow));
  bump();
}

// ---------------------------------------------------------------- today
export function doneToday() {
  const t0 = today0();
  const rs = reviewsToday.filter((r) => r.at >= t0);
  return {
    // moves credited on the way (not due) do not use up the day's review limit
    reviews: rs.filter((r) => r.stage !== 'new' && r.mode !== 'learn' && !r.implicit).length,
    newMoves: rs.filter((r) => r.stage === 'new').length,
    all: rs.length
  };
}

/** Extra new moves (+5) count for the study day they were granted on. */
export function grantExtraNew(n: number) {
  if (app.extraDay !== today0()) { app.extraNew = 0; app.extraDay = today0(); }
  app.extraNew += n;
  save();
  bump();
}

export function todayQueue(): QItem[] {
  const now = Date.now();
  return buildQueue({
    now,
    cards: [...cards.values()],
    lines: L,
    newMoves: newMoveSpecs,
    focus: focusSpecs(),
    focusOnly: learningAny(),
    limits: limitsFor({ newMoves: app.newMoves, maxReviews: app.maxReviews }, app.catchUp, today0()),
    done: doneToday(),
    extraNew: app.extraDay === today0() ? app.extraNew : 0,
    retrievability: (c) => retrievability(c.fsrs, new Date(now), app.retention / 100)
  });
}

/** Today counts: due (your moves to review), new (to introduce), done. */
export function todayCounts() {
  void model.rev;
  const q = todayQueue();
  let due = 0, fresh = 0;
  for (const i of q) {
    if (i.kind === 'line') due += i.due.length;
    else fresh++;
  }
  // every due review, whether or not today's limits leave room for it: the honest number
  let dueAll = 0;
  for (const c of cards.values()) if (!c.suspended && c.fsrs.state !== 0 && c.due <= now()) dueAll++;
  return { due, dueAll, fresh, done: doneToday().all, queue: q };
}
const now = () => Date.now();

/** The catch-up plan's day (0-based) today, or null when none runs (a finished plan simply stops counting). */
export const catchUpDay = (): number | null => dayOf(app.catchUp, today0());
/** Spread the due backlog over `days` days; new cards wait until it is cleared. */
export function startCatchUp(backlog: number, days: number) {
  app.catchUp = planCatchUp(backlog, days, today0());
  save(); bump();
}
export function stopCatchUp(declined = false) {
  app.catchUp = null;
  if (declined) app.catchUpDeclined = today0();
  save(); bump();
}
export const studyDay = () => today0();

// ---------------------------------------------------------------- items
const ask = (a: Ask): Ask => a;

/** One colour per main branch of an opening: the skill tree paints its lines with these, and the trainer echoes them. */
export const LINE_COLOURS = ['#52db9c', '#edb333', '#fea387', '#a0bdff', '#d1a9ff', '#0fd4f1', '#fe99c7', '#a2d060'];
const tintTrees = { rev: -1, by: new Map<string, TreeMove[]>() };
/**
 * The colour a line has in its opening's skill tree: the tree starts where the opening's name
 * first appears on the line, stays uncoloured along its trunk, and gives each branch of the
 * first split its own colour. `from` is the index in `path` of the branch's first move.
 */
function lineTint(side: Side, path: string[]): Item['tint'] {
  if (!D) return;
  const family = (e: string) => { const o = D!.tree[e]?.o; return o === undefined ? undefined : D!.openings[o].family; };
  const epds = [START_EPD];
  for (const u of path.slice(0, -1)) epds.push(child(epds[epds.length - 1], u));
  let fam: string | undefined;
  for (let i = epds.length - 1; i >= 0 && !fam; i--) fam = family(epds[i]);
  if (!fam) return;
  const root = path.slice(0, epds.findIndex((e) => family(e) === fam));
  if (tintTrees.rev !== model.rev) { tintTrees.rev = model.rev; tintTrees.by.clear(); }
  const key = side + root.join(' ');
  let top = tintTrees.by.get(key);
  if (!top) tintTrees.by.set(key, (top = openingTree(side, root)));
  const yours = (ms: TreeMove[]) => ms.flatMap((r) => (r.mine ? [r] : r.children.filter((c) => c.mine)));
  const line = path.join(' ') + ' ';
  for (let steps = yours(top), i = 0; steps.length && i < 40; i++) {
    const at = steps.findIndex((n) => line.startsWith([...n.path, n.uci].join(' ') + ' '));
    if (at < 0) return;
    if (steps.length > 1) return { from: steps[at].path.length, colour: LINE_COLOURS[at % LINE_COLOURS.length] };
    steps = yours(steps[at].children);
  }
}

/** Ask every one of your moves along a path; due cards change schedule. */
function lineItem(side: Side, path: string[], dueIds: Set<string>, opts: { intro?: MoveSpec; kind?: Item['kind']; segment?: boolean; target?: string } = {}): Item {
  const asks: Record<number, Ask> = {};
  let e = START_EPD;
  path.forEach((u, i) => {
    if (turnOf(e) === side) {
      const id = moveId(side, e, u);
      const mineHere = movesAt(side, e);
      const other = mineHere.filter((m) => m !== u);
      const at = e, node = tnode(at);
      // a branch: Birch says which of your moves this line wants
      const cue = other.length ? branchCues(at, mineHere, {
        share: (x) => { const row = node?.m.find((r) => r[0] === x); return node?.g && row ? row[1] / node.g : undefined; },
        name: (x) => nameOf(child(at, x), [...path.slice(0, i), x])[1]
      })[mineHere.indexOf(u)] : undefined;
      const isIntro = opts.intro && opts.intro.id === id;
      asks[i] = ask({ card: cards.has(id) || isIntro ? id : undefined, graded: dueIds.has(id) || !!isIntro, intro: !!isIntro, other: other.length ? other : undefined, cue: cue || undefined });
    }
    e = child(e, u);
  });
  const seg = opts.segment ? segmentOf(side, path, asks, opts.target) : undefined;
  const last = path.length - 1;
  const cardEpd = epdAfter(path.slice(0, last));
  const Ls = L[side];
  const others = Ls ? otherOrders(Ls, cardEpd).map((p) => moveOrder(sans(p))) : [];
  const note = noteAt(side, cardEpd);
  return {
    kind: opts.kind ?? (opts.intro ? 'new' : 'line'),
    side, start: START_EPD, setup: [], moves: path, asks,
    prompt: opts.intro ? 'New move' : 'Your move',
    label: labelOf(cardEpd, path.slice(0, last)),
    order: moveOrder(sans(path.slice(0, last)), true),
    others, note, tint: lineTint(side, path), spec: opts.intro, ...seg
  };
}

/**
 * A review line from its landmark (srs/segment.ts): the trunk before it plays fast unless a move there
 * is nearly due or weak, the reply that sets the line apart is named, and the line says how many
 * moves are due on it. Changes `asks` in place.
 */
function segmentOf(side: Side, path: string[], asks: Record<number, Ask>, target?: string): Pick<Item, 'scrub' | 'callout' | 'why' | 'seg'> {
  const epds = [START_EPD];
  for (const u of path.slice(0, -1)) epds.push(child(epds[epds.length - 1], u));
  const Ls = L[side];
  // a branch twin's line is about its target move, which is not due itself
  const due = Object.entries(asks).filter(([, a]) => a.graded || (target && a.card === target)).map(([k]) => +k);
  const node = (e: string) => tnode(e);
  const top = (e: string) => node(e)?.m.reduce<[string, number] | null>((b, r) => (!b || r[1] > b[1] ? [r[0], r[1]] : b), null)?.[0];
  const { scrub, deviation } = segment({
    side, path, epds, due, top,
    landmark: (e) => !!Ls && (Ls.branches.has(e) || !!Ls.pos.get(e)?.others?.length),
    full: wholeLineToday(path, today0())
  });
  const now = new Date();
  // a trunk move is still asked when it is nearly due, still in a learning step, or hard
  const weak = (id?: string) => {
    const c = id ? cards.get(id) : undefined;
    return !!c && (c.fsrs.state !== 2 || c.fsrs.difficulty >= HARD_DIFFICULTY || retrievability(c.fsrs, now, app.retention / 100) < NEAR_R);
  };
  for (let i = 0; i < scrub; i++) if (asks[i] && !asks[i].graded && !weak(asks[i].card)) delete asks[i];
  let callout: Item['callout'];
  if (deviation !== undefined) {
    const e = epds[deviation], u = path[deviation], n = node(e), row = n?.m.find((r) => r[0] === u);
    callout = { at: deviation, text: deviationText(san(e, u), n?.g && row ? row[1] / n.g : undefined, turnOf(e) === 'b') };
  }
  const why = target ? 'Now your other move here' : due.length ? `${due.length} move${due.length === 1 ? '' : 's'} due on this line` : undefined;
  return { scrub, callout, why, seg: 1 };
}

function newMoveItem(spec: MoveSpec): Item {
  const Ls = L[spec.side]!;
  const path = [...pathTo(Ls, spec.epd), spec.move];
  // the line plays up to the new move (your known moves are asked as usual)
  return lineItem(spec.side, path, new Set(), { intro: spec });
}

/**
 * Phase 2's A/B (docs/ROADMAP.md): each session plays its review lines from their landmark (1) or
 * from move 1 as before (0), chosen at random unless Settings fixes it. Every review logs which.
 */
let lastArm: 0 | 1 = 0;
function sessionArm(fresh: boolean): 0 | 1 {
  if (fresh) lastArm = app.segments === 'on' ? 1 : app.segments === 'off' ? 0 : Math.random() < 0.5 ? 1 : 0;
  return lastArm;
}

/** @param fresh a new session (the A/B arm is drawn again); false for cards coming back in the same one */
export function itemsFor(q: QItem[], fresh = true): Item[] {
  const arm = sessionArm(fresh);
  const out: Item[] = [];
  for (const i of q) {
    let it: Item | null = null;
    if (i.kind === 'line') { it = lineItem(i.side, i.path, new Set(i.due), { segment: arm === 1, target: i.target }); it.seg = arm; }
    else it = newMoveItem(i.spec);
    if (it) { it.today = true; out.push(it); }
  }
  return out;
}

/** Drill a list of cards (Weakest cards): plays them without touching the schedule. */
export function drillItemsFor(list: CardRow[]): Item[] {
  return list.map(cardItem).map((i) => {
    const asks = Object.fromEntries(Object.entries(i.asks).map(([k, a]) => [k, { ...a, graded: false, intro: false }]));
    return { ...i, asks, kind: 'drill' as const };
  });
}
/** A move card's line, played up to and including its move. */
const cardPath = (c: CardRow) => [...(L[c.side]?.pos.has(c.epd) ? pathTo(L[c.side]!, c.epd) : c.path ?? []), c.move];
const cardItem = (c: CardRow): Item => lineItem(c.side, cardPath(c), new Set([c.id]));

/** Learning cards due again within the session come back while the app is open. */
export function requeue(): Item[] {
  const soon = Date.now() + 10 * 60_000;
  const due = [...cards.values()].filter((c) => !c.suspended && (c.fsrs.state === 1 || c.fsrs.state === 3) && c.due <= soon);
  const q: QItem[] = due.map((c) => ({ kind: 'line', side: c.side, path: cardPath(c), due: [c.id] }));
  return itemsFor(q, false);
}

// ---------------------------------------------------------------- Learn and Drill
/** Your moves on the path to here that differ from your repertoire. */
export function deviations(side: Side, path: string[]): { epd: string; uci: string; ply: number }[] {
  const out: { epd: string; uci: string; ply: number }[] = [];
  let e = START_EPD;
  path.forEach((u, i) => {
    if (turnOf(e) === side && !movesAt(side, e).includes(u)) out.push({ epd: e, uci: u, ply: i });
    e = child(e, u);
  });
  return out;
}
export async function adoptPath(side: Side, path: string[]) {
  // the opponent's moves on the way that your lines would not follow become your own book replies
  let e = START_EPD;
  for (const u of path) {
    if (turnOf(e) !== side && !oppReplies(side, e, e === START_EPD ? 0 : 1).some(([m]) => m === u)) {
      const row: BookRow = { side, epd: e, replies: [...(bookAt(side, e) ?? []), u] };
      book.set(rk(side, e), row);
      await db.book.put(row);
    }
    e = child(e, u);
  }
  for (const d of deviations(side, path)) {
    const cur = mine(side, d.epd);
    await setMoves(side, d.epd, cur?.length ? [d.uci, ...cur.filter((m) => m !== d.uci)].slice(0, 1) : [d.uci]);
  }
  regenerate();
}

/**
 * Import a repertoire (lib/import/repertoire.ts makes the rows from a PGN): your moves and notes per
 * position, and the opponent's replies as your own book. Cards for moves you no longer play are retired.
 */
export async function importRepertoire(a: { rep: { side: Side; epd: string; moves: string[]; note?: string }[]; book: { side: Side; epd: string; replies: string[] }[] }) {
  const before = snapshotIds();
  const repRows: RepRow[] = a.rep.map((r) => ({ side: r.side, epd: r.epd, moves: r.moves, note: r.note ?? rep.get(rk(r.side, r.epd))?.note }));
  const bookRows: BookRow[] = a.book.map((b) => ({ side: b.side, epd: b.epd, replies: [...new Set([...(bookAt(b.side, b.epd) ?? []), ...b.replies])] }));
  for (const r of repRows) rep.set(rk(r.side, r.epd), r);
  for (const b of bookRows) book.set(rk(b.side, b.epd), b);
  await db.transaction('rw', db.repertoire, db.book, async () => { await db.repertoire.bulkPut(repRows); await db.book.bulkPut(bookRows); });
  regenerate();
  await retireDropped(before);
  bump();
  return { positions: repRows.length, replies: bookRows.length };
}

/** New Move cards in the subtree below a position (same rules as line generation). */
export function subtreeNew(side: Side, path: string[]): MoveSpec[] {
  const Ls = L[side];
  if (!Ls) return [];
  const at = epdAfter(path);
  if (!Ls.pos.has(at)) return [];
  const inside = (s: MoveSpec) => {
    let p: Pos | undefined = Ls.pos.get(s.epd);
    while (p) { if (p.epd === at) return true; p = p.parent ? Ls.pos.get(p.parent) : undefined; }
    return false;
  };
  return [...Ls.cards.values()].filter((s) => !cards.has(s.id) && inside(s)).sort((a, b) => b.prob - a.prob || a.ply - b.ply);
}

// ---------------------------------------------------------------- search
export interface OpeningHit { side: Side; name: string; eco: string; path: string[] }
let hitIndex: { rev: number; rows: { side: Side; name: string; eco: string; epd: string; prob: number; hay: string }[] } | null = null;
/** Every named opening and variation your lines pass through, matched on name, ECO code or moves. */
export function searchOpenings(query: string): OpeningHit[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length || !D || !ctx) return [];
  if (!hitIndex || hitIndex.rev !== model.rev) {
    const best = new Map<string, { side: Side; name: string; eco: string; epd: string; prob: number; hay: string }>();
    for (const side of ['w', 'b'] as Side[]) for (const p of L[side]?.pos.values() ?? []) {
      const id = ctx.named.get(p.epd);
      if (id === undefined) continue;
      // several catalogue entries can share a name: keep the one you reach most often
      const o = D.openings[id], k = side + o.name, cur = best.get(k);
      if (!cur || p.prob > cur.prob) best.set(k, { side, name: o.name, eco: o.eco, epd: p.epd, prob: p.prob, hay: `${o.name} ${o.eco} ${o.san} ${side === 'w' ? 'white' : 'black'}`.toLowerCase().replace(/[\u2019']/g, '') });
    }
    hitIndex = { rev: model.rev, rows: [...best.values()].sort((a, b) => b.prob - a.prob) };
  }
  const clean = words.map((w) => w.replace(/[\u2019']/g, ''));
  return hitIndex.rows.filter((r) => clean.every((w) => r.hay.includes(w))).slice(0, 40).map((r) => ({ side: r.side, name: r.name, eco: r.eco, path: pathTo(L[r.side]!, r.epd) }));
}

// ---------------------------------------------------------------- openings you are mastering
const focusKey = (side: Side) => (side === 'w' ? 'focusW' : 'focusB') as 'focusW' | 'focusB';
/** The openings a colour is mastering, each as a move path. */
export const focusList = (side: Side): string[][] => (app[focusKey(side)] ?? '').split('|').map((p) => p.split(' ').filter(Boolean)).filter((p) => p.length > 0);
export const isFocus = (side: Side, path: string[]) => focusList(side).some((p) => p.join(' ') === path.join(' '));
/** Start or stop mastering an opening; says whether it is mastered now. */
export function toggleFocus(side: Side, path: string[]): boolean {
  if (!path.length) return false;
  const key = path.join(' '), cur = focusList(side).map((p) => p.join(' '));
  const on = !cur.includes(key);
  const next = on ? [...cur, key] : cur.filter((k) => k !== key);
  app[focusKey(side)] = next.length ? next.join('|') : null;
  save();
  bump();
  return on;
}
/** Every opening you are mastering, with its name and how far along it is. */
export interface Chapter { name: string; total: number; learned: number; path: string[] }
/** An opening's chapters: the main branches your opponent can choose, most played first. */
export function chapters(side: Side, path: string[]): Chapter[] {
  void model.rev;
  const base = nameOf(epdAfter(path), path)[1], family = base.split(':')[0];
  type Step = { n: TreeMove; reply: TreeMove | null };
  const next = (ms: TreeMove[]): Step[] => ms.flatMap((r): Step[] => (r.mine ? [{ n: r, reply: null }] : r.children.filter((c) => c.mine).map((c) => ({ n: c, reply: r }))));
  let steps = next(openingTree(side, path));
  for (let i = 0; i < 12 && steps.length === 1; i++) { const k = next(steps[0].n.children); if (!k.length) break; steps = k; }
  return steps.map((s) => {
    let name = s.reply ? branchName(s.reply, base)[1] : base;
    if (name === base && s.reply) name = `After ${s.reply.san}`;
    else if (name.startsWith(family + ': ')) name = name.slice(family.length + 2);
    return { name, total: s.n.sum.total, learned: s.n.sum.total - s.n.sum.stages[0], path: [...s.n.path, s.n.uci] };
  });
}
export interface Mastery {
  side: Side; path: string[]; name: string; eco: string; total: number; learned: number; stages: number[]; fresh: number; pct: number; chapters: Chapter[];
  /** every move learned and most of them past their learning steps */
  done: boolean;
  /** what to learn after it, when done: the biggest opening of the same section not learned yet */
  next: OpeningSummary | null;
}
/** Openings are set as learning: every new move comes from them (docs/ROADMAP.md, phase 4). */
export const learningAny = () => focusList('w').length + focusList('b').length > 0;
export function mastering(): Mastery[] {
  void model.rev;
  const out: Mastery[] = [];
  for (const side of ['w', 'b'] as Side[]) for (const path of focusList(side)) {
    if (!L[side]?.pos.has(epdAfter(path))) continue;
    const stages = [0, 0, 0, 0];
    for (const r of openingTree(side, path)) r.sum.stages.forEach((n, i) => (stages[i] += n));
    const total = stages.reduce((a, b) => a + b, 0);
    const [eco, name] = nameOf(epdAfter(path), path);
    // mastery: a learning move counts a quarter, a young one half, a mature one in full
    const pct = total ? Math.round(((stages[1] * 0.25 + stages[2] * 0.5 + stages[3]) / total) * 100) : 0;
    const fresh = subtreeNew(side, path).length;
    const done = total > 0 && fresh === 0 && stages[1] <= Math.max(2, total * 0.2);
    out.push({ side, path, name, eco, total, learned: total - stages[0], stages, fresh, pct, chapters: chapters(side, path), done, next: done ? nextOpening(side, path) : null });
  }
  return out;
}
/** The biggest opening of the same section (White, Black vs 1.e4, …) that you are not learning and have not learned. */
function nextOpening(side: Side, path: string[]): OpeningSummary | null {
  const sec = sectionOf(side, path[0] ?? null);
  return summaries().filter((o) => o.side === side && o.section === sec && o.path.length && !isFocus(o.side, o.path) && o.learned < o.total && !path.join(' ').startsWith(o.path.join(' ')) && !o.path.join(' ').startsWith(path.join(' ')))
    .sort((a, b) => b.total - b.learned - (a.total - a.learned))[0] ?? null;
}
/** Done with one opening: stop learning it (its reviews go on) and start the next. */
export function learnNext(m: Mastery) {
  if (!m.next) return;
  toggleFocus(m.side, m.path);
  toggleFocus(m.next.side, m.next.path);
}
/**
 * Before another Learn round: a word from Birch when the moves still in learning steps pile up, or
 * tomorrow already has more reviews than the daily limit. Only advice: you can go on.
 */
export function learnBrake(): string | null {
  let learning = 0, tomorrow = 0;
  const end = today0() + 2 * 864e5;
  for (const c of cards.values()) {
    if (c.suspended || c.fsrs.state === 0) continue;
    if (c.fsrs.state === 1 || c.fsrs.state === 3) learning++;
    else if (c.due < end) tomorrow++;
  }
  if (learning > 20) return `${learning} moves are still settling in. They stick better if you see them again before taking on more: a few minutes' break, or tomorrow.`;
  if (tomorrow > app.maxReviews) return `Tomorrow already has ${tomorrow} reviews, more than your limit of ${app.maxReviews}. More new moves now means more reviews later.`;
  return null;
}
/**
 * Unlearned moves of the openings you are mastering, in teaching order: for each one the moves
 * that lead to it and then everything below it, most probable first; the two colours take turns.
 */
function focusSpecs(): MoveSpec[] {
  const per = (['w', 'b'] as Side[]).map((side) => {
    const Ls = L[side], seen = new Map<string, MoveSpec>();
    for (const path of focusList(side)) {
      if (!Ls || !Ls.pos.has(epdAfter(path))) continue;
      const way = new Map<string, string>();
      let e = START_EPD;
      for (const u of path) { way.set(e, u); e = child(e, u); }
      for (const s of newMoveSpecs) if (s.side === side && way.get(s.epd) === s.move) seen.set(s.id, s);
      for (const s of subtreeNew(side, path)) seen.set(s.id, s);
    }
    return [...seen.values()].sort((a, b) => b.prob - a.prob || a.ply - b.ply);
  });
  const out: MoveSpec[] = [];
  for (let i = 0; i < Math.max(per[0].length, per[1].length); i++) for (const p of per) if (p[i]) out.push(p[i]);
  return out;
}

/** One Learn round: 5 new moves shown Learn style, then quizzed in their lines. */
export function learnRound(side: Side, path: string[]): Item[] {
  const specs = subtreeNew(side, path).slice(0, 5);
  const intro = specs.map((s) => newMoveItem(s));
  const quiz = specs.map((s) => { const it = lineItem(s.side, [...pathTo(L[s.side]!, s.epd), s.move], new Set()); it.prompt = 'Your move'; return it; });
  return [...intro, ...quiz];
}

/** Drill's "Learn these": missed positions in your lines that are not cards yet, Learn style. */
export function learnItemsFor(missed: { side: Side; epd: string; uci: string }[]): Item[] {
  const out: Item[] = [];
  for (const m of missed) {
    const spec = L[m.side]?.cards.get(moveId(m.side, m.epd, m.uci));
    if (spec && !cards.has(spec.id)) out.push(newMoveItem(spec));
  }
  return out;
}

/** Drill: a line from `path`, opponent replies drawn by frequency (or evenly with Rare replies). */
export function drillLine(side: Side, path: string[], rare: boolean): Item | null {
  if (!D) return null;
  let e = epdAfter(path);
  const moves: string[] = [];
  const asks: Record<number, Ask> = {};
  const limit = depthLimit();
  let mineCount = 0;
  { let x = START_EPD; for (const u of path) { if (turnOf(x) === side) mineCount++; x = child(x, u); } }
  for (let guard = 0; guard < 60 && mineCount < limit; guard++) {
    if (!reached(side, e)) break;
    if (turnOf(e) === side) {
      const ms = movesAt(side, e);
      if (!ms.length) break;
      asks[moves.length] = { accepted: ms, other: undefined };
      moves.push(ms[0]); mineCount++;
      e = child(e, ms[0]);
    } else {
      const rs = oppReplies(side, e, path.length + moves.length);
      if (!rs.length) break;
      let r = Math.random() * (rare ? rs.length : rs.reduce((s, x) => s + x[1], 0));
      let pick = rs[0][0];
      for (const [u, f] of rs) { r -= rare ? 1 : f; if (r <= 0) { pick = u; break; } }
      moves.push(pick);
      e = child(e, pick);
    }
  }
  if (!Object.keys(asks).length) return null;
  return {
    kind: 'drill', side, start: START_EPD, setup: path, moves, asks, prompt: 'Your move',
    label: labelOf(epdAfter(path), path), order: moveOrder(sans(path), true), drill: { depth: limit, rare }
  };
}
/** Drill continuation after you picked a different one of your moves. */
export function drillContinue(side: Side, epd: string, rare: boolean, movesSoFar: number): string[] {
  const out: string[] = [];
  let e = epd;
  let mineCount = movesSoFar;
  for (let g = 0; g < 60 && mineCount < depthLimit(); g++) {
    if (!reached(side, e)) break;
    if (turnOf(e) === side) { const ms = movesAt(side, e); if (!ms.length) break; out.push(ms[0]); e = child(e, ms[0]); mineCount++; }
    else {
      const rs = oppReplies(side, e);
      if (!rs.length) break;
      let r = Math.random() * (rare ? rs.length : rs.reduce((s, x) => s + x[1], 0));
      let pick = rs[0][0];
      for (const [u, f] of rs) { r -= rare ? 1 : f; if (r <= 0) { pick = u; break; } }
      out.push(pick); e = child(e, pick);
    }
  }
  return out;
}

// ---------------------------------------------------------------- grading
export interface Applied { rating: number; due: number | null; undo: () => Promise<void> }

function newCardRow(item: Item, id: string, epd: string, move: string, now: Date): CardRow {
  const path = L[item.side]?.pos.has(epd) ? pathTo(L[item.side]!, epd) : [];
  return {
    id, type: 'move', side: item.side, epd, move, label: labelOf(epd, path), path,
    fsrs: createEmptyCard(now), due: +now, suspended: 0, created: +now, lapses: 0, opening: openingAt(epd, path)?.id
  };
}

async function review(c: CardRow, rating: Rating.Again | Rating.Hard | Rating.Good, ms: number, mode: Mode, now: Date, log: { card: CardRow; prev: CardRow | null; rid: number }[], tags: { implicit?: boolean; seg?: 0 | 1; played?: string; sibling?: boolean; sib?: boolean } = {}) {
  const prev = cards.has(c.id) ? (structuredClone($state.snapshot(c)) as CardRow) : null;
  const stage = stageOf(c.fsrs);
  const next: Card = grade(c.fsrs, rating, now, app.retention / 100);
  c.fsrs = next;
  c.due = +next.due;
  if (rating === Rating.Again && stage !== 'new') c.lapses++;
  c.suspended = 0;
  cards.set(c.id, c);
  await db.cards.put($state.snapshot(c) as CardRow);
  const r: ReviewRow = { cardId: c.id, at: +now, rating, ms: Math.round(ms), mode, stage, prev: prev?.fsrs ?? null, ...(tags.implicit ? { implicit: 1 as const } : {}), ...(tags.seg !== undefined ? { seg: tags.seg } : {}), ...(tags.played ? { played: tags.played } : {}), ...(tags.sibling ? { sibling: 1 as const } : {}), ...(tags.sib ? { sib: 1 as const } : {}) };
  const rid = await db.reviews.add(r);
  r.id = rid;
  reviewsToday.push(r);
  log.push({ card: c, prev, rid });
}

/** Apply one finished item to the schedule. Drill never gets here. */
export async function applyOutcome(o: Outcome, mode: Mode): Promise<Applied> {
  const now = new Date();
  const it = o.item;
  const log: { card: CardRow; prev: CardRow | null; rid: number }[] = [];
  let shown = Rating.Good as number;
  let due: number | null = null;
  let worst = 0;
  for (const [k, a] of Object.entries(it.asks)) {
    const res = o.results[+k];
    if (!res || !a.card) continue;
    let c = cards.get(a.card);
    if (a.intro) {
      // a new move enters learning step 1
      if (!c) c = newCardRow(it, a.card, res.epd, res.uci, now);
      await review(c, Rating.Again, res.ms, mode, now, log);
      due = c.due; shown = 0;
      continue;
    }
    if (!c) continue;
    const tags = { implicit: !a.graded, seg: it.seg, played: res.wrong ? res.tried : undefined, sibling: res.sibling, sib: res.wrong && siblingRecent(it.side, res.epd, c.move, now) };
    if (res.wrong) { await review(c, Rating.Again, res.ms, mode, now, log, tags); worst = Math.max(worst, 3); due = c.due; continue; }
    const r = rate({ wrong: false, hinted: res.hinted, playable: res.playable, times: [res.ms] }, app.hardSeconds);
    if (!a.graded) {
      // a move that was not due, played right on the way: it counts too (srs/credit.ts)
      const t0 = today0();
      if (earnsCredit(revive(c.fsrs), reviewsToday.some((x) => x.cardId === c!.id && x.at >= t0))) await review(c, r, res.ms, mode, now, log, tags);
      continue;
    }
    await review(c, r, res.ms, mode, now, log, tags);
    const sev = r === Rating.Hard ? 2 : 1;
    if (sev > worst || due === null) due = c.due;
    worst = Math.max(worst, sev);
  }
  if (shown !== 0) shown = worst === 3 ? Rating.Again : worst === 2 ? Rating.Hard : Rating.Good;
  newMoveSpecs = newMoveSpecs.filter((s) => !cards.has(s.id));
  bump();
  return {
    rating: shown, due,
    undo: async () => {
      for (const l of [...log].reverse()) {
        await removeReview(l.rid);
        reviewsToday = reviewsToday.filter((r) => r.id !== l.rid);
        if (l.prev) { cards.set(l.prev.id, l.prev); await db.cards.put(l.prev); }
        else { cards.delete(l.card.id); await removeRows('cards', [l.card.id]); }
      }
      regenerateCandidates();
      bump();
    }
  };
}

/** Your next move in the line after this one and the most played reply to it (lib/teach.ts, "prepares"). */
export function nextInLine(side: Side, epd: string, uci: string): { reply: string; move: string } | undefined {
  const q = child(epd, uci), n = tnode(q);
  if (!n?.m.length) return;
  const reply = n.m.reduce((b, r) => (r[1] > b[1] ? r : b))[0];
  const move = movesAt(side, child(q, reply))[0];
  return move ? { reply, move } : undefined;
}

/** Your other move at this position was reviewed in the last 3 days (srs: interference between branch twins). */
function siblingRecent(side: Side, epd: string, move: string, now: Date): boolean {
  return movesAt(side, epd).some((o) => {
    if (o === move) return false;
    const last = cards.get(moveId(side, epd, o))?.fsrs.last_review;
    return !!last && +now - +new Date(last) < 3 * 864e5;
  });
}

function regenerateCandidates() {
  newMoveSpecs = [...(L.w?.cards.values() ?? []), ...(L.b?.cards.values() ?? [])].filter((s) => !cards.has(s.id));
}

/** Drill summary: Mark missed as Again (existing cards only). */
export async function markAgain(missed: { side: Side; epd: string; uci: string }[]) {
  const now = new Date();
  const log: { card: CardRow; prev: CardRow | null; rid: number }[] = [];
  for (const m of missed) {
    const c = cards.get(moveId(m.side, m.epd, m.uci));
    if (c) await review(c, Rating.Again, 0, 'drill-again', now, log);
  }
  bump();
  return log.length;
}
export const isCard = (side: Side, epd: string, uci: string) => cards.has(moveId(side, epd, uci));

// ---------------------------------------------------------------- per-move stage (Explorer, Repertoire)
export function stageAt(side: Side, epd: string, uci: string): Stage | null {
  const c = cards.get(moveId(side, epd, uci));
  if (!c) return L[side]?.cards.has(moveId(side, epd, uci)) ? 'new' : null;
  return c.suspended ? null : stageOf(c.fsrs);
}

// ---------------------------------------------------------------- repertoire summary
export interface OpeningSummary {
  key: string;
  section: Section;
  side: Side;
  family: string;
  name: string;
  eco: string;
  path: string[];
  lines: number;
  learned: number;
  total: number;
  coverage: number;
  stages: [number, number, number, number];
}

export function summaries(): OpeningSummary[] {
  void model.rev;
  if (!D || !ctx) return [];
  const out = new Map<string, OpeningSummary>();
  for (const side of ['w', 'b'] as Side[]) {
    const Ls = L[side];
    if (!Ls) continue;
    const fams = new Map<string, string>();
    const famOf = (e: string): string => {
      const hit = fams.get(e);
      if (hit) return hit;
      const o = D!.tree[e]?.o;
      // a position past the band's tree (your own lines) belongs to the opening it came from
      const parent = o === undefined ? Ls.pos.get(e)?.parent : null;
      const f = o !== undefined ? D!.openings[o].family : parent ? famOf(parent) : 'First moves';
      fams.set(e, f);
      return f;
    };
    const entry = new Map<string, Pos>();
    for (const p of Ls.pos.values()) {
      const sec = sectionOf(side, p.root);
      const k = sec + '|' + famOf(p.epd);
      const cur = entry.get(k);
      if (!cur || p.ply < cur.ply || (p.ply === cur.ply && p.prob > cur.prob)) entry.set(k, p);
    }
    for (const [k, p] of entry) {
      const [sec, fam] = k.split('|') as [Section, string];
      if (sec !== 'White' && p.ply === 0) continue;
      const path = pathTo(Ls, p.epd);
      const o = openingAt(p.epd, path);
      out.set(k, { key: k, section: sec, side, family: fam, name: fam === 'First moves' ? 'First moves' : o?.family ?? fam, eco: o?.eco ?? '', path, lines: 0, learned: 0, total: 0, coverage: 0, stages: [0, 0, 0, 0] });
    }
    for (const s of Ls.cards.values()) {
      const p = Ls.pos.get(s.epd)!;
      const g = out.get(sectionOf(side, p.root) + '|' + famOf(s.epd));
      if (!g) continue;
      g.total++;
      const st = stageAt(side, s.epd, s.move) ?? 'new';
      g.stages[['new', 'learning', 'young', 'mature'].indexOf(st)]++;
      if (st !== 'new') g.learned++;
    }
    for (const e of Ls.leaves) {
      const p = Ls.pos.get(e)!;
      const g = out.get(sectionOf(side, p.root) + '|' + famOf(e));
      if (g) g.lines++;
    }
    for (const g of out.values()) {
      if (g.side !== side) continue;
      const p = Ls.pos.get(epdAfter(g.path))!;
      g.coverage = Math.round(coverage(ctx, mine, genOpts(side), p.epd, p.mine, p.ply) * 100);
    }
  }
  return [...out.values()].filter((g) => g.total > 0 || g.lines > 0).sort((a, b) => b.total - a.total);
}

/** Section coverage (share of games through your depth) */
export function sectionCoverage(side: Side): number {
  if (!ctx) return 0;
  return coverage(ctx, mine, genOpts(side));
}

// ---------------------------------------------------------------- opening skill tree
export interface TreeMove {
  /** position before the move */
  epd: string;
  /** moves from the start to `epd` */
  path: string[];
  uci: string;
  san: string;
  ply: number;
  mine: boolean;
  /** opponent replies: share of games at the parent position */
  freq: number;
  /** line probability after this move */
  prob: number;
  stage: Stage | null;
  lapses: number;
  /** the move leads into a position your lines reach by another move order */
  joins?: boolean;
  children: TreeMove[];
  /** totals for this move and everything below it (your moves only) */
  sum: { total: number; stages: [number, number, number, number]; lapses: number };
}

/** Your lines below a position as a tree of moves, with mastery totals per branch. */
export function openingTree(side: Side, path: string[]): TreeMove[] {
  void model.rev;
  const Ls = L[side];
  if (!Ls) return [];
  const STAGES: Stage[] = ['new', 'learning', 'young', 'mature'];
  const opts = genOpts(side);
  // every move your lines play from a position: your moves, or the replies above the threshold
  const movesFrom = (epd: string, ply: number): [string, number][] => {
    const p = Ls.pos.get(epd);
    if (!p || p.mine >= Ls.depth || !reached(side, epd)) return [];
    if (turnOf(epd) === side) return (p.moves ?? []).map((u) => [u, 1] as [string, number]);
    return lineReplies(ctx!, bookAt, side, epd, ply === 0 ? opts.rootPct! : opts.replyPct, opts.minGames!).filter(([u]) => Ls.pos.has(child(epd, u)));
  };
  const build = (epd: string, at: string[], ply: number, prob: number): TreeMove[] =>
    movesFrom(epd, ply).map(([u, f]) => {
      const mine = turnOf(epd) === side;
      const st = mine ? stageAt(side, epd, u) ?? 'new' : null;
      const c = mine ? cards.get(moveId(side, epd, u)) : undefined;
      const next = [...at, u];
      const q = Ls.pos.get(child(epd, u))!;
      // follow a position only from its most probable parent; elsewhere it is a leaf that joins another line
      const joins = q.parent !== epd || q.via !== u;
      const children = joins ? [] : build(q.epd, next, ply + 1, q.prob);
      const sum = { total: 0, stages: [0, 0, 0, 0] as [number, number, number, number], lapses: 0 };
      if (st) { sum.total++; sum.stages[STAGES.indexOf(st)]++; sum.lapses += c?.lapses ?? 0; }
      for (const ch of children) { sum.total += ch.sum.total; ch.sum.stages.forEach((n, i) => (sum.stages[i] += n)); sum.lapses += ch.sum.lapses; }
      return { epd, path: at, uci: u, san: san(epd, u), ply, mine, freq: f, prob: prob * f, stage: st, lapses: c?.lapses ?? 0, joins, children, sum };
    }).sort((a, b) => b.prob - a.prob);
  const start = epdAfter(path);
  const p = Ls.pos.get(start);
  return p ? build(start, path, path.length, p.prob) : [];
}

/** The name a branch is known by: the first opening name along its main line that differs from where it split. */
export function branchName(m: TreeMove, parentName: string): [eco: string, name: string] {
  let cur: TreeMove | undefined = m;
  let first: [string, string] | null = null;
  for (let i = 0; cur && i < 16; i++) {
    const after = child(cur.epd, cur.uci);
    const nm = nameOf(after, [...cur.path, cur.uci]);
    first ??= nm;
    if (nm[1] !== parentName) return nm;
    cur = cur.children[0];
  }
  return first ?? ['', parentName];
}

// ---------------------------------------------------------------- reviews (Stats)
export const reviewsSince = (t: number) => db.reviews.where('at').aboveOrEqual(t).toArray();

// ---------------------------------------------------------------- band growth
/** Called after each sync with the chess.com rapid rating. */
export async function noteRating(rating: number) {
  const depthBefore = depthLimit();
  app.rating = rating;
  // the first rating sets the band at once; later changes must hold for 7 days
  if (!app.bandSet && app.band < 1000) {
    app.bandSet = true; app.pendingBand = 0;
    const b = bandFor(rating);
    if (b !== app.autoBand) {
      app.autoBand = b;
      save();
      await switchBand(b);
      model.notice = `Your lines now follow what ${b} players play (chess.com rapid ${rating} + 350).`;
      return;
    }
    save();
  }
  // crossing 1000 / 1300 / 1600 deepens the lines; the deeper moves join the new-moves queue
  if (depthLimit() !== depthBefore) {
    regenerate();
    model.notice = `Your lines now go ${depthLimit()} moves deep.`;
  }
  const b = bandFor(rating);
  if (app.band >= 1000) { save(); return; } // locked
  if (b === app.autoBand) { app.pendingBand = 0; app.pendingSince = 0; save(); return; }
  if (app.pendingBand !== b) { app.pendingBand = b; app.pendingSince = Date.now(); save(); return; }
  if (Date.now() - app.pendingSince >= 7 * 864e5) {
    app.autoBand = b; app.pendingBand = 0;
    save();
    await switchBand(b);
    model.notice = `Your rating has held at the ${b} band for a week. Lines now follow what ${b} players play.`;
  } else save();
}

// ---------------------------------------------------------------- reset / backup support
export async function reloadFromDb() { setWeights(app.fsrsWeights); if (D) await loadAll(model.band); }
/**
 * Empty every user table on this device (Reset all progress, logging out). The opening data stays.
 * `after`: the time of an account-wide reset; what this device writes next counts as newer.
 */
export async function resetAllProgress(after?: number) {
  await db.transaction('rw', [...SYNCED.map((t) => db.table(t)), db.tomb, db.meta], async () => {
    await Promise.all([...SYNCED.map((t) => db.table(t).clear()), db.tomb.clear(), db.meta.clear()]);
    if (after) await db.meta.put({ key: 'floor', value: after });
  });
  floor = after ?? 0;
  cards.clear(); rep.clear(); book.clear(); reviewsToday = [];
  savedApp = { value: {}, stamps: {} };
}

/** After a sync brought rows in: reload what changed, regenerate lines, follow a band change. */
export async function applyRemote(changed: Set<string>) {
  if (!D) return;
  if (changed.has('settings')) {
    const row = await db.settings.get('app');
    if (row?.value) {
      savedApp = { value: row.value as Record<string, unknown>, stamps: row.stamps ?? {} };
      replaceSettings(row.value as Partial<Settings>);
    }
    setWeights(app.fsrsWeights);
  }
  if (changed.has('repertoire')) { rep.clear(); for (const r of await db.repertoire.toArray()) rep.set(rk(r.side, r.epd), r); }
  if (changed.has('book')) { book.clear(); for (const b of await db.book.toArray()) book.set(rk(b.side, b.epd), b); }
  if (changed.has('cards')) { cards.clear(); for (const c of await db.cards.toArray()) cards.set(c.id, c); }
  if (changed.has('reviews')) reviewsToday = await db.reviews.where('at').aboveOrEqual(today0()).toArray();
  if (currentBand() !== model.band) { await switchBand(currentBand()); return; }
  regenerate();
  bump();
}
export { hashId, fenOf };
