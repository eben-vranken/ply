import { describe, it, expect } from 'vitest';
import { parseBackup, backupName } from './backup';
import { createEmptyCard } from 'ts-fsrs';

describe('backup format', () => {
  const card = { id: 'm1', fsrs: createEmptyCard(new Date(2026, 0, 1)) };
  const good = { app: 'ply', schemaVersion: 1, exportedAt: '2026-11-14T00:00:00Z', tables: { settings: [], repertoire: [], cards: [card], reviews: [] } };
  it('round-trips through JSON with dates restored', () => {
    const b = parseBackup(JSON.stringify(good));
    expect(b.tables.cards[0].fsrs.due).toBeInstanceOf(Date);
    expect(+b.tables.cards[0].fsrs.due).toBe(+card.fsrs.due);
  });
  it('rejects other files and newer schemas', () => {
    expect(() => parseBackup('{"hello":1}')).toThrow();
    expect(() => parseBackup(JSON.stringify({ ...good, schemaVersion: 99 }))).toThrow(/newer/);
    expect(() => parseBackup(JSON.stringify({ ...good, tables: { ...good.tables, cards: undefined } }))).toThrow(/cards/);
  });
  it("still imports a backup with Keep going's 'extra' reviews, as Today reviews", () => {
    const review = { id: 1, cardId: 'm1', at: 1, rating: 3, ms: 900, mode: 'extra', stage: 'young' };
    const b = parseBackup(JSON.stringify({ ...good, tables: { ...good.tables, reviews: [review] } }));
    expect(b.tables.reviews[0].mode).toBe('today');
  });
  it('an older backup comes in as openings only: no games, trap or puzzle cards, or Arcade memory', () => {
    const trap = { id: 't1', type: 'punish', fsrs: createEmptyCard(new Date(2026, 0, 1)) };
    const old = { ...good, schemaVersion: 4, tables: { ...good.tables, cards: [{ ...card, type: 'move' }, trap], games: [{ url: 'g' }],
      reviews: [{ id: 1, cardId: 'm1', at: 1, rating: 3, ms: 1, mode: 'today', stage: 'young' }, { id: 2, cardId: 't1', at: 2, rating: 3, ms: 1, mode: 'today', stage: 'young' }],
      settings: [{ key: 'app', value: {} }, { key: 'arcade', value: { miss: {}, recent: [] } }] } };
    const b = parseBackup(JSON.stringify(old));
    expect(b.tables.cards.map((c) => c.id)).toEqual(['m1']);
    expect(b.tables.reviews.map((r) => r.cardId)).toEqual(['m1']);
    expect(b.tables.settings.map((r) => r.key)).toEqual(['app']);
    expect('games' in b.tables).toBe(false);
  });
  it('names the file by date', () => {
    expect(backupName(new Date('2026-11-14T10:00:00Z'))).toBe('ply-backup-2026-11-14.json');
  });
});
