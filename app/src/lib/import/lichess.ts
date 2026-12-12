// Lichess public API: study PGN (repertoire import) and a player's rating.
// No token: only public data. The API asks for one request at a time and a minute's wait after
// HTTP 429, so every request goes through one queue that does exactly that.
//
// Lichess also asks for a User-Agent naming the client. A web page cannot set one: Lichess's CORS
// rules do not allow the header, so a browser that sends it fails the request. The browser's own
// User-Agent and the Origin header (the site Ply is served from) go with every request instead.
export const LICHESS = 'https://lichess.org';
export const RETRY_AFTER_429 = 60_000;

let queue: Promise<unknown> = Promise.resolve();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One request at a time; on 429 wait a minute and try again (up to 3 tries). */
export function lichessFetch(path: string, init: RequestInit = {}, onWait?: (ms: number) => void): Promise<Response> {
  const run = async () => {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(LICHESS + path, init);
      if (r.status !== 429 || attempt >= 2) return r;
      onWait?.(RETRY_AFTER_429);
      await sleep(RETRY_AFTER_429);
    }
  };
  const p = queue.then(run, run);
  // the next request waits for this one, body included, whatever happens to it
  queue = p.then((r) => r.clone().arrayBuffer().catch(() => undefined), () => undefined);
  return p;
}

// ---------------------------------------------------------------- studies
/** Study (and chapter) id from a Lichess study address, or a bare 8-character id. */
export function studyRef(input: string): { study: string; chapter?: string } | null {
  const s = input.trim();
  const m = /(?:lichess\.org\/study\/)?([A-Za-z0-9]{8})(?:\/([A-Za-z0-9]{8}))?(?:[/?#].*)?$/.exec(s);
  if (!m || (!s.includes('lichess.org/study/') && s.length !== 8)) return null;
  return { study: m[1], chapter: m[2] };
}

/** A public study's PGN, every chapter (or the one in the address), with each chapter's orientation. */
export async function studyPgn(input: string, onWait?: (ms: number) => void): Promise<string> {
  const ref = studyRef(input);
  if (!ref) throw new Error('That is not a Lichess study address (lichess.org/study/…)');
  const q = 'clocks=false&comments=true&variations=true&orientation=true';
  const r = await lichessFetch(`/api/study/${ref.study}${ref.chapter ? '/' + ref.chapter : ''}.pgn?${q}`, { headers: { Accept: 'application/x-chess-pgn' } }, onWait);
  if (r.status === 404 || r.status === 403) throw new Error('No public study at that address. Private and unlisted studies need a Lichess login, which Ply does not have: make the study public, or export its PGN on Lichess and paste it here.');
  if (r.status === 429) throw new Error('Lichess is busy. Try again in a few minutes.');
  if (!r.ok) throw new Error(`Lichess answered ${r.status}`);
  const text = await r.text();
  if (!text.trim()) throw new Error('That study has no public chapters');
  return text;
}

// ---------------------------------------------------------------- players
/** Rapid rating of a Lichess player (null when they have no rapid games). */
export async function lichessRapid(user: string, onWait?: (ms: number) => void): Promise<number | null> {
  const r = await lichessFetch(`/api/user/${encodeURIComponent(user)}`, { headers: { Accept: 'application/json' } }, onWait);
  if (r.status === 404) throw new Error('No Lichess player with that name');
  if (!r.ok) throw new Error(`Lichess answered ${r.status}`);
  const j = (await r.json()) as { disabled?: boolean; perfs?: { rapid?: { rating?: number; games?: number; prov?: boolean } } };
  if (j.disabled) throw new Error('That Lichess account is closed');
  const rapid = j.perfs?.rapid;
  return rapid?.games ? rapid.rating ?? null : null;
}
