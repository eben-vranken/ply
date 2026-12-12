// Backup export / import (docs/backup-format.md). One JSON file with every
// user table; the baked opening data is left out and re-downloaded.
import { db, BACKUP_VERSION, LEGACY_MODES, type CardRow, type ReviewRow, type RepRow, type SettingRow, type BookRow } from './db';

export interface Backup {
  app: 'ply';
  schemaVersion: number;
  exportedAt: string;
  dataVersion?: string;
  /** `book` from format 3 on; older files have none. Files before format 5 also hold `games`, which is ignored */
  tables: { settings: SettingRow[]; repertoire: RepRow[]; cards: CardRow[]; reviews: ReviewRow[]; book?: BookRow[] };
}

export async function makeBackup(): Promise<Backup> {
  const [settings, repertoire, cards, reviews, book, manifest] = await Promise.all([
    db.settings.toArray(), db.repertoire.toArray(), db.cards.toArray(), db.reviews.toArray(), db.book.toArray(), db.data.get('manifest.json')
  ]);
  return { app: 'ply', schemaVersion: BACKUP_VERSION, exportedAt: new Date().toISOString(), dataVersion: manifest?.version, tables: { settings, repertoire, cards, reviews, book } };
}

export function parseBackup(text: string): Backup {
  const j = JSON.parse(text) as Backup;
  if (j?.app !== 'ply' || typeof j.schemaVersion !== 'number' || !j.tables) throw new Error("That file isn't a Ply backup");
  if (j.schemaVersion > BACKUP_VERSION) throw new Error('This backup is from a newer version of Ply');
  for (const k of ['settings', 'repertoire', 'cards', 'reviews'] as const) if (!Array.isArray(j.tables[k])) throw new Error(`Backup is missing the ${k} table`);
  if (!Array.isArray(j.tables.book)) j.tables.book = [];
  // openings only (format 5): an older file's games, trap and puzzle cards and Arcade memory stay behind
  delete (j.tables as { games?: unknown }).games;
  j.tables.cards = j.tables.cards.filter((c) => ((c.type as string | undefined) ?? 'move') === 'move');
  const kept = new Set(j.tables.cards.map((c) => c.id));
  j.tables.reviews = j.tables.reviews.filter((r) => kept.has(r.cardId));
  j.tables.settings = j.tables.settings.filter((r) => r.key !== 'arcade');
  // JSON turns dates into strings; FSRS wants Dates back
  for (const c of j.tables.cards) {
    c.fsrs.due = new Date(c.fsrs.due);
    if (c.fsrs.last_review) c.fsrs.last_review = new Date(c.fsrs.last_review);
  }
  for (const r of j.tables.reviews) if (r.mode in LEGACY_MODES) r.mode = LEGACY_MODES[r.mode];
  for (const r of j.tables.reviews) if (r.prev) { r.prev.due = new Date(r.prev.due); if (r.prev.last_review) r.prev.last_review = new Date(r.prev.last_review); }
  return j;
}

/**
 * Replace every user table with the backup's contents. With an account, the next sync starts
 * over and merges: rows on the account that the backup lacks come back, and the backup's rows
 * count as changed now (a card still keeps its later review), so an old file never wipes newer
 * progress from your other devices.
 */
export async function restoreBackup(b: Backup) {
  await db.transaction('rw', [db.settings, db.repertoire, db.cards, db.reviews, db.book, db.tomb, db.meta], async () => {
    await Promise.all([db.settings.clear(), db.repertoire.clear(), db.cards.clear(), db.reviews.clear(), db.book.clear(), db.tomb.clear(), db.meta.delete('sync')]);
    // reviews get new local ids; their key is card + time
    for (const r of b.tables.reviews) delete r.id;
    await db.book.bulkPut(b.tables.book ?? []);
    await db.settings.bulkPut(b.tables.settings);
    await db.repertoire.bulkPut(b.tables.repertoire);
    await db.cards.bulkPut(b.tables.cards);
    await db.reviews.bulkPut(b.tables.reviews);
  });
}

export const backupName = (d = new Date()) => `ply-backup-${d.toISOString().slice(0, 10)}.json`;

/** Hand the file to the Android share sheet, or download it. */
export const shareBackup = (b: Backup) => shareFile(backupName(), JSON.stringify(b), 'application/json');

/** Hand a file to the share sheet where the browser has one, else download it. False when the sheet was dismissed. */
export async function shareFile(name: string, text: string, type: string): Promise<boolean> {
  const blob = new Blob([text], { type });
  const file = new File([blob], name, { type });
  try {
    if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: name }); return true; }
  } catch (e) {
    if ((e as Error).name === 'AbortError') return false;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  return true;
}
