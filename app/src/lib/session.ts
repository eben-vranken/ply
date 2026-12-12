// What the training room plays. Every line of your openings becomes an Item: a start
// position, moves set up instantly, then a sequence where the opponent's moves
// auto-play and yours are asked. Moves are UCI throughout.
import type { Side } from './chess';
import type { MoveSpec } from './srs/lines';

export interface Ask {
  /** card answered at this move (Move cards in a line) */
  card?: string;
  /** this answer changes the schedule when correct (due or new) */
  graded?: boolean;
  /** Learn style: arrow and note, then play it */
  intro?: boolean;
  /** any of these is correct (Drill: any of your moves here) */
  accepted?: string[];
  /** your other moves at a branch position */
  other?: string[];
  /** at a branch position: what tells this move apart from your others (lib/cue.ts) */
  cue?: string;
}

export type Kind = 'line' | 'new' | 'drill';

export interface Item {
  kind: Kind;
  side: Side;
  /** EPD or full FEN the item starts from */
  start: string;
  setup: string[];
  moves: string[];
  asks: Record<number, Ask>;
  prompt: string;
  /** "Italian Game: Giuoco Piano (C50)" for the answer screen */
  label: string;
  /** moves from the game start to the card position, for "1.e4 e5 2.?" */
  order: string;
  /** other move orders reaching it, shown on tap */
  others?: string[];
  note?: string;
  /** the line's colour in the skill tree, for your moves from index `from` on (before it the line is still the opening's trunk) */
  tint?: { from: number; colour: string };
  /** a new Move card introduced in this item */
  spec?: MoveSpec;
  /** Drill: replies are drawn live from the tree, any of your moves is accepted */
  drill?: { depth: number; rare: boolean };
  /** a review line from its landmark (srs/segment.ts): moves before this index without an ask play fast */
  scrub?: number;
  /** the opponent reply that sets the line apart: paused on and named */
  callout?: { at: number; text: string };
  /** why this line: "3 moves due on this line" */
  why?: string;
  /** the session's A/B arm for review lines (1: from the landmark), logged with each review */
  seg?: 0 | 1;
  /** Today item came from the daily queue (counts toward Done today) */
  today?: boolean;
}

export interface AskResult {
  wrong: boolean;
  hinted: boolean;
  playable: boolean;
  ms: number;
  /** the move finally played (Drill can branch) */
  uci: string;
  epd: string;
  /** the first wrong move, when there was one */
  tried?: string;
  /** at a branch: your other move was played first */
  sibling?: boolean;
}

export interface Outcome {
  item: Item;
  results: Record<number, AskResult>;
}
