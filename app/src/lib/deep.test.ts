/// <reference types="node" />
// Deep files on the shipped data (docs/DATA_CONTRACT.md, deep files): boots the real model,
// serves public/data as the network, and checks that lines stopping early are carried
// on by the deep file of their opening family. Skipped when the data has no deep files.
// (The default band; the starter repertoire meets 2.Bf4 after 1.d4 d5.)
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dir = new URL('../../public/data/', import.meta.url);
const path = (n: string) => fileURLToPath(new URL(n, dir));
const manifest = existsSync(path('manifest.json')) ? JSON.parse(readFileSync(path('manifest.json'), 'utf8')) : null;

const store = new Map<string, string>();
Object.assign(globalThis, {
  location: { hash: '' },
  addEventListener: () => {},
  localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) }
});
const fetched: string[] = [];
globalThis.fetch = (async (url: string) => {
  const name = String(url).split('/').pop()!;
  fetched.push(name);
  if (!existsSync(path(name))) return new Response(null, { status: 404 });
  return new Response(readFileSync(path(name)));
}) as typeof fetch;

type M = typeof import('./model.svelte');
let m: M;
let chess: typeof import('./chess');
let lines: typeof import('./srs/lines');
const until = async (ok: () => boolean, ms = 20_000) => { const t = Date.now(); while (!ok() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 50)); };

describe.runIf(!!manifest?.deep)('deep files', () => {
  beforeAll(async () => {
    chess = await import('./chess');
    lines = await import('./srs/lines');
    m = await import('./model.svelte');
    await m.boot();
  }, 60_000);

  /** your moves on the deepest line through 1.d4 d5 2.Bf4 in your Black lines */
  const londonDepth = () => {
    const L = m.lines().b!;
    const at = chess.epdAfter(['d2d4', 'd7d5', 'c1f4']);
    let best = 0;
    for (const [e, p] of L.pos) if (e === at || lines.pathTo(L, e).slice(0, 3).join(' ') === 'd2d4 d7d5 c1f4') best = Math.max(best, p.mine);
    return best;
  };

  it('fetches the deep file of the family where lines stop early, and the lines go deeper', async () => {
    const qp = manifest.deep["Queen's Pawn Game"];
    expect(qp).toBeTruthy();
    await until(() => fetched.includes(qp));
    expect(fetched).toContain(qp);
    await until(() => londonDepth() >= 8);
    console.log(`deep files fetched: ${fetched.filter((n) => n.startsWith('deep-')).length}; deepest line through 2.Bf4: ${londonDepth()} of your moves`);
    expect(londonDepth()).toBeGreaterThanOrEqual(8);
  }, 60_000);
});
