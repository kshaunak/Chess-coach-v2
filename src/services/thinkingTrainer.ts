import { Chess, type Move } from 'chess.js';

/**
 * Thinking-routine trainer — the "checks, captures, threats" scan a human
 * coach drills before letting a student move.
 *
 * Everything here is computed from the position with the repo's chess.js —
 * nothing is hard-coded or invented:
 * - checks: legal moves by the side to move that leave the opponent in check
 * - captures: legal moves by the side to move that capture a piece
 * - threats: the opponent's checks and captures on the NEXT move, found by
 *   flipping the side to move in the FEN and enumerating their legal moves.
 *   The en-passant square is stripped when flipping: it is only legal for
 *   the side to move, so keeping it makes the flipped FEN invalid in
 *   chess.js (an en-passant threat is missed in that rare case instead).
 */

export interface ThinkingScanResult {
  /** Destination squares of the matching moves, de-duplicated, in move order. */
  squares: string[];
  /** SANs of the matching moves (same order as `squares`). */
  sans: string[];
}

export interface ThinkingTargets {
  checks: ThinkingScanResult;
  captures: ThinkingScanResult;
  /** Opponent's checks + captures on their next move (what they threaten). */
  threats: ThinkingScanResult;
  /** True when the opponent-threat scan could not be computed. */
  threatsUnavailable: boolean;
}

function collect(moves: Move[]): ThinkingScanResult {
  const squares: string[] = [];
  const sans: string[] = [];
  const seen = new Set<string>();
  for (const m of moves) {
    if (seen.has(m.to)) continue;
    seen.add(m.to);
    squares.push(m.to);
    sans.push(m.san);
  }
  return { squares, sans };
}

function givesCheck(fen: string, move: Move): boolean {
  try {
    const probe = new Chess(fen);
    const played = probe.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion,
    });
    return Boolean(played) && probe.inCheck();
  } catch {
    return false;
  }
}

function flipTurnFen(fen: string): string {
  const parts = fen.split(' ');
  if (parts.length < 2) return fen;
  parts[1] = parts[1] === 'w' ? 'b' : 'w';
  // The en-passant square is only legal for the side to move: keeping it
  // makes chess.js reject the flipped FEN outright.
  if (parts.length > 3) parts[3] = '-';
  return parts.join(' ');
}

/** Compute the checks / captures / threats answer key for a position. */
export function computeThinkingTargets(fen: string): ThinkingTargets {
  const chess = new Chess(fen);
  const legal = chess.moves({ verbose: true });
  const checks = collect(legal.filter((m) => givesCheck(fen, m)));
  const captures = collect(legal.filter((m) => Boolean(m.captured)));

  let threats: ThinkingScanResult = { squares: [], sans: [] };
  let threatsUnavailable = false;
  try {
    const opponent = new Chess(flipTurnFen(fen));
    const oppMoves = opponent.moves({ verbose: true });
    const oppFen = opponent.fen();
    threats = collect(
      oppMoves.filter((m) => Boolean(m.captured) || givesCheck(oppFen, m)),
    );
  } catch {
    // The flipped position cannot be loaded (e.g. the side to move is in
    // check, so the side not to move is in check in the flipped FEN):
    // report honestly instead of inventing threats.
    threatsUnavailable = true;
  }

  return { checks, captures, threats, threatsUnavailable };
}

export interface ScanGrade {
  /** Squares the student found that are in the answer key. */
  found: string[];
  /** Answer-key squares the student did not tap. */
  missed: string[];
  /** Squares the student tapped that are not in the answer key. */
  extra: string[];
  /** True when the student's set matches the answer key exactly. */
  perfect: boolean;
}

/** Grade a tapped-square answer against the computed answer key. */
export function gradeScan(expectedSquares: string[], selectedSquares: string[]): ScanGrade {
  const expected = new Set(expectedSquares);
  const selected = new Set(selectedSquares);
  const found = expectedSquares.filter((sq) => selected.has(sq));
  const missed = expectedSquares.filter((sq) => !selected.has(sq));
  const extra = selectedSquares.filter((sq) => !expected.has(sq));
  return { found, missed, extra, perfect: missed.length === 0 && extra.length === 0 };
}
