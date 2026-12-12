// How deep the opening data lets a line go, per band: from a start position, your side plays the
// tree's default move and every opponent reply the app would teach (≥ 3% and ≥ 50 games) is followed.
// Prints how many of your moves each line has after the start, and why lines end
// (nodeMissing: the position is below the 50-game cut; noReplies: no reply passes 3% and 50 games).
//   npm run line-depth -- "d4 d5 Bf4" b
//   npm run line-depth -- "e4 e5 Nf3 Nc6 Bc4" w
import { readFileSync } from 'fs';
import { gunzipSync } from 'zlib';
import { Chess } from 'chess.js';

type Node = { g: number; d: string; m: [string, number, ...number[]][] };
const [startSan = 'd4 d5 Bf4', side = 'b'] = process.argv.slice(2);
const dir = new URL('../public/data/', import.meta.url);
const bands: number[] = JSON.parse(readFileSync(new URL('manifest.json', dir), 'utf8')).bands ?? [1000, 1200, 1400, 1600, 1800, 2000, 2200, 2400];

/** Ply's EPD: en passant only when a capture is legal */
const epd = (c: Chess) => {
  const f = c.fen().split(' ');
  if (f[3] !== '-' && !c.moves({ verbose: true }).some((m) => m.flags.includes('e'))) f[3] = '-';
  return f.slice(0, 4).join(' ');
};
const play = (c: Chess, u: string) => { const x = new Chess(c.fen()); x.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }); return x; };

console.log(`From ${startSan}, playing ${side === 'w' ? 'White' : 'Black'}: your moves after the start position`);
for (const band of bands) {
  let T: Record<string, Node>;
  try { T = JSON.parse(gunzipSync(readFileSync(new URL(`tree-${band}.json.gz`, dir))).toString()); } catch { continue; }
  const c0 = new Chess();
  for (const s of startSan.split(' ')) c0.move(s);
  const lens: number[] = [];
  const why: Record<string, number> = {};
  const end = (mine: number, k: string) => { lens.push(mine); why[k] = (why[k] ?? 0) + 1; };
  const walk = (c: Chess, mine: number, ply: number) => {
    const n = T[epd(c)];
    if (!n) return end(mine, 'nodeMissing');
    if (mine >= 20 || ply > 60) return end(mine, 'cap');
    if (c.turn() === side) return walk(play(c, n.d), mine + 1, ply + 1);
    const rs = n.m.filter(([, g]) => g >= 50 && g / n.g >= 0.03);
    if (!rs.length) return end(mine, 'noReplies');
    for (const [u] of rs) walk(play(c, u), mine, ply + 1);
  };
  walk(c0, 0, 0);
  lens.sort((a, b) => a - b);
  console.log(`${band}: ${T[epd(c0)]?.g ?? 0} games at the start · ${lens.length} lines · median ${lens[lens.length >> 1]} · longest ${lens.at(-1)} · ends ${JSON.stringify(why)}`);
}
