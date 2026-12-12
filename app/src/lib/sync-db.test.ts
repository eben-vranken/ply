// Dexie version 4: change stamps, tombstones and the migration of existing rows. Version 5: the fresh start.
import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';
import Dexie from 'dexie';
import { PlyDB } from './db';

const V3 = { settings: 'key', repertoire: '[side+epd], side', cards: 'id, type, due, suspended, side, epd', reviews: '++id, cardId, at', games: 'url, date, analyzed', data: 'name', book: '[side+epd], side' };

describe('change stamps (sync)', () => {
  it('stamps every write through the app connection, not through the raw one', async () => {
    const db = new PlyDB('hooks');
    const raw = new PlyDB('hooks', false);
    await db.cards.put({ id: 'c', updatedAt: 1 } as never);
    const a = (await db.cards.get('c'))!.updatedAt!;
    expect(a).toBeGreaterThan(1);
    await new Promise((r) => setTimeout(r, 5));
    await db.cards.put({ id: 'c', updatedAt: 1, x: 1 } as never);
    expect((await db.cards.get('c'))!.updatedAt).toBeGreaterThan(a);
    await db.cards.bulkPut([{ id: 'd' } as never, { id: 'c', x: 2 } as never]);
    expect((await db.cards.get('d'))!.updatedAt).toBeGreaterThan(0);
    await db.cards.update('c', { suspended: 1 });
    await db.book.add({ side: 'w', epd: 'g', replies: [] } as never);
    await db.book.where('side').equals('w').modify({ replies: ['e7e5'] } as never);
    expect((await db.book.get(['w', 'g']))!.updatedAt).toBeGreaterThan(0);
    await raw.cards.put({ id: 'r', updatedAt: 42 } as never);
    expect((await db.cards.get('r'))!.updatedAt).toBe(42);
    db.close(); raw.close();
  });
});

describe('database version 5 (openings only, a fresh start)', () => {
  it('drops the games table and clears every bit of progress, keeping the opening data', async () => {
    // a version 4 database with progress in it
    const old = new Dexie('mig-v5');
    old.version(4).stores({ ...V3, settings: 'key, updatedAt', repertoire: '[side+epd], side, updatedAt', book: '[side+epd], side, updatedAt', cards: 'id, type, due, suspended, side, epd, updatedAt', reviews: '++id, cardId, at, [cardId+at], updatedAt', games: 'url, date, analyzed, updatedAt', tomb: '[t+k], at', meta: 'key' });
    await old.table('settings').put({ key: 'app', value: { onboarded: true } });
    await old.table('cards').put({ id: 'c', type: 'punish' });
    await old.table('games').put({ url: 'g' });
    await old.table('meta').put({ key: 'sync', value: 1 });
    await old.table('data').put({ name: 'openings.json', text: '[]' });
    old.close();
    const db = new PlyDB('mig-v5');
    await db.open();
    expect(db.tables.map((t) => t.name)).not.toContain('games');
    expect(await db.settings.count()).toBe(0);
    expect(await db.cards.count()).toBe(0);
    expect(await db.meta.count()).toBe(0);
    expect(await db.data.get('openings.json')).toBeDefined();
    db.close();
  });
});
