import { Chess, type Square } from 'chess.js';
import type { PlayerColor } from '../types/chess.ts';

/** The four pieces a pawn may promote to (UCI promotion letters). */
export type PromotionPiece = 'q' | 'r' | 'b' | 'n';

export const PROMOTION_PIECES: PromotionPiece[] = ['q', 'r', 'b', 'n'];

export const PROMOTION_PIECE_NAMES: Record<PromotionPiece, string> = {
  q: 'Queen',
  r: 'Rook',
  b: 'Bishop',
  n: 'Knight',
};

/** Text glyphs for the picker buttons (not emoji — they render in the board font). */
export const PROMOTION_PIECE_GLYPHS: Record<PlayerColor, Record<PromotionPiece, string>> = {
  white: { q: '♕', r: '♖', b: '♗', n: '♘' },
  black: { q: '♛', r: '♜', b: '♝', n: '♞' },
};

/**
 * True when from -> to is a legal promotion move in the given position.
 * The pawn must be moving to its last rank and chess.js must list the move
 * as a promotion (so a non-promotion move to the same squares can never
 * be mistaken for one).
 */
export function isPromotionMove(fen: string, from: string, to: string): boolean {
  try {
    const chess = new Chess(fen);
    const piece = chess.get(from as Square);
    if (!piece || piece.type !== 'p') return false;
    const lastRank = piece.color === 'w' ? '8' : '1';
    if (!to.endsWith(lastRank)) return false;
    return chess
      .moves({ square: from as Square, verbose: true })
      .some((m) => m.to === to && m.promotion !== undefined);
  } catch {
    return false;
  }
}

/** The promotion letter of a UCI string, if the move promotes. */
export function promotionOfUci(uci: string): PromotionPiece | undefined {
  if (!uci || uci.length <= 4) return undefined;
  const piece = uci[4];
  return piece === 'q' || piece === 'r' || piece === 'b' || piece === 'n'
    ? piece
    : undefined;
}

/**
 * True when the played move promotes to a different piece than the
 * expected/best move (including when exactly one of them promotes).
 * Puzzle grading must never let a tolerance window paper over this:
 * a queen where the solution needs a knight is a different move, even if
 * the evals are close.
 */
export function hasDifferentPromotion(playedUci: string, expectedUci: string): boolean {
  return promotionOfUci(playedUci) !== promotionOfUci(expectedUci);
}

/** UCI for a promotion the user just chose, e.g. `e7e8n`. */
export function promotionUci(from: string, to: string, piece: PromotionPiece): string {
  return `${from}${to}${piece}`;
}
