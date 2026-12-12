// Rating sync from chess.com and Lichess: your rapid rating picks the band your lines follow
// (model.svelte.ts, noteRating). Games are not imported.
import { app, save } from '../state.svelte';
import { rapidRating } from './chesscom';
import { lichessRapid } from './lichess';
import { noteRating } from '../model.svelte';

export const sync = $state({
  running: false,
  text: '',
  error: '',
  /** the rating read last time, and where from */
  rating: null as null | { value: number; from: 'chess.com' | 'Lichess' }
});

/** Once a day on launch, when you gave a username. */
export async function autoSync() {
  if ((!app.username && !app.lichessUser) || Date.now() - app.lastSync < 24 * 36e5) return;
  await syncNow();
}

/** Read your rapid rating: chess.com first; Lichess when there is no chess.com name or rating. */
export async function syncNow() {
  if (sync.running) return;
  if (!app.username && !app.lichessUser) { sync.error = 'Add your chess.com or Lichess username first.'; return; }
  sync.running = true; sync.error = ''; sync.rating = null;
  const errors: string[] = [];
  try {
    if (app.username) {
      sync.text = 'Reading your chess.com rating';
      try {
        const r = await rapidRating(app.username);
        if (r) { await noteRating(r); sync.rating = { value: r, from: 'chess.com' }; }
      } catch (e) { errors.push(e instanceof Error ? e.message : 'chess.com could not be reached'); }
    }
    if (app.lichessUser && !sync.rating) {
      sync.text = 'Reading your Lichess rating';
      const wait = (ms: number) => (sync.text = `Lichess asked Ply to slow down. Trying again in ${Math.round(ms / 1000)} seconds`);
      try {
        const r = await lichessRapid(app.lichessUser, wait);
        // the band rule is chess.com rapid + 350, which is about Lichess's scale already
        if (r) { await noteRating(r - 350); sync.rating = { value: r, from: 'Lichess' }; }
      } catch (e) { errors.push(e instanceof Error ? e.message : 'Lichess could not be reached'); }
    }
    if (!errors.length || sync.rating) { app.lastSync = Date.now(); save(); }
    sync.error = errors.join(' · ');
  } finally {
    sync.text = '';
    sync.running = false;
  }
}
