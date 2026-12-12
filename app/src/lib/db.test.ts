// Dexie migrations on an in-memory IndexedDB. Version 5 is a fresh start: whatever an older
// database held, it opens empty but for the opening data (sync-db.test.ts checks the details).
import 'fake-indexeddb/auto';
import { describe, it, expect } from 'vitest';
import Dexie from 'dexie';
import { PlyDB } from './db';

const V1 = { settings: 'key', repertoire: '[side+epd], side', cards: 'id, type, due, suspended, side, epd', reviews: '++id, cardId, at', games: 'url, date, analyzed', data: 'name' };

describe('database migrations', () => {
  it('a version 1 database upgrades through every version and starts fresh', async () => {
    const old = new Dexie('mig-v1');
    old.version(1).stores(V1);
    await old.table('reviews').bulkAdd([
      { cardId: 'a', at: 1, rating: 3, ms: 1, mode: 'extra', stage: 'young' },
      { cardId: 'b', at: 2, rating: 1, ms: 1, mode: 'learn', stage: 'new' }
    ]);
    await old.table('settings').put({ key: 'app', value: { band: 1600 } });
    old.close();
    const db = new PlyDB('mig-v1');
    expect(await db.reviews.count()).toBe(0);
    expect(await db.settings.count()).toBe(0);
    expect(db.verno).toBe(5);
    db.close();
  });
});
