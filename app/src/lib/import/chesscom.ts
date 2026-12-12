// chess.com public API: a player's rapid rating.
const API = 'https://api.chess.com/pub/player/';

async function get<T>(url: string): Promise<T> {
  const r = await fetch(url, { headers: { Accept: 'application/json' } });
  if (r.status === 404) throw new Error('No chess.com player with that name');
  if (!r.ok) throw new Error(`chess.com answered ${r.status}`);
  return (await r.json()) as T;
}

export async function rapidRating(user: string): Promise<number | null> {
  const j = await get<{ chess_rapid?: { last?: { rating?: number } } }>(`${API}${encodeURIComponent(user.toLowerCase())}/stats`);
  return j.chess_rapid?.last?.rating ?? null;
}
