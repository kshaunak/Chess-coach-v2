import { Chess } from 'chess.js';
import { getGameRecord } from '../services/db.ts';
import { fetchGames } from '../services/supabaseSync.ts';
import type { EvaluatedMove, StockfishEval } from '../types/chess.ts';

/**
 * Positions around one ply, rebuilt by replaying a game's PGN.
 *
 * Supabase-stored analyses keep only {ply, san, eval_before, eval_after,
 * label} per flagged move (api/supabase.ts `analysisRowToClient`), so a
 * cloud-loaded flagged move carries no FEN, no played squares and no best
 * move. Anything that shows such a move on a board must rebuild the
 * position from the game's PGN instead of falling back to the starting
 * position — react-chessboard renders startpos for an undefined/empty
 * position, which is how the "My blunders" drill (and the Review inspector)
 * silently showed the wrong board.
 */
export interface PlyPosition {
  fenBefore: string;
  fenAfter: string;
  playedFrom: string;
  playedTo: string;
  playedUci: string;
  playedSan: string;
}

/** Rebuild the positions before/after ply `ply` (1-based) by replaying `pgn`. Returns null when the PGN cannot be replayed to that ply. */
export function plyDetailsFromPgn(pgn: string, ply: number): PlyPosition | null {
  if (!pgn || ply < 1) return null;
  try {
    const loader = new Chess();
    loader.loadPgn(pgn, { strict: false });
    const history = loader.history({ verbose: true });
    if (ply > history.length) return null;
    const replay = new Chess();
    for (let i = 0; i < ply - 1; i++) {
      const mv = history[i];
      if (!replay.move({ from: mv.from, to: mv.to, promotion: mv.promotion })) return null;
    }
    const fenBefore = replay.fen();
    const played = history[ply - 1];
    const executed = replay.move({
      from: played.from,
      to: played.to,
      promotion: played.promotion,
    });
    if (!executed) return null;
    return {
      fenBefore,
      fenAfter: replay.fen(),
      playedFrom: executed.from,
      playedTo: executed.to,
      playedUci: `${executed.from}${executed.to}${executed.promotion ?? ''}`,
      playedSan: executed.san,
    };
  } catch {
    return null;
  }
}

/** Rebuild the position BEFORE ply `ply` (1-based) by replaying the game's PGN. Returns null when the PGN cannot be replayed to that ply. */
export function fenBeforePlyFromPgn(pgn: string, ply: number): string | null {
  return plyDetailsFromPgn(pgn, ply)?.fenBefore ?? null;
}

/** Fetch a game's PGN: the on-device IndexedDB cache first, then the fetch-games proxy. Returns null when the game cannot be loaded. */
export async function fetchGamePgn(gameId: string): Promise<string | null> {
  if (!gameId) return null;
  try {
    const local = await getGameRecord(gameId);
    if (local?.pgn) return local.pgn;
  } catch {
    // Fall through to the proxy.
  }
  try {
    const res = await fetchGames([gameId]);
    if (!res.ok) return null;
    return res.data.games.find((g) => g.gameId === gameId)?.pgn ?? null;
  } catch {
    return null;
  }
}

/**
 * Fill the position fields a cloud-loaded flagged move is missing
 * (fenBefore/fenAfter/playedFrom/playedTo/playedMoveUci) from the game's
 * PGN. Returns null when the PGN cannot be replayed to the move's ply.
 * Fields the move already carries (evals, classification, ...) are kept.
 */
export function enrichMoveFromPgn(move: EvaluatedMove, pgn: string): EvaluatedMove | null {
  const details = plyDetailsFromPgn(pgn, move.ply);
  if (!details) return null;
  return {
    ...move,
    fenBefore: details.fenBefore,
    fenAfter: details.fenAfter,
    playedFrom: details.playedFrom,
    playedTo: details.playedTo,
    playedMoveUci: details.playedUci,
    playedMoveSan: move.playedMoveSan || details.playedSan,
  };
}

/**
 * Fully prepare a cloud-loaded flagged move for a drill/board: rebuild the
 * position from the game's PGN, then ask the on-device engine for the best
 * move (the server stores none), so the drill can be graded "best" exactly
 * instead of only by centipawn tolerance. Throws when the PGN cannot be
 * loaded/replayed or the engine finds no best move — callers show a
 * "position unavailable" state instead of opening a broken drill.
 */
export async function enrichCloudFlaggedMove(
  move: EvaluatedMove,
  evaluate: (fen: string, depth: number) => Promise<StockfishEval>,
): Promise<EvaluatedMove> {
  const pgn = await fetchGamePgn(move.gameId);
  if (!pgn) {
    throw new Error('Could not load this game to rebuild the position.');
  }
  const enriched = enrichMoveFromPgn(move, pgn);
  if (!enriched) {
    throw new Error('Could not rebuild this position from the game record.');
  }
  const best = await evaluate(enriched.fenBefore, 12);
  const bestUci = best.bestMoveUci;
  if (!bestUci || bestUci.length < 4) {
    throw new Error('Stockfish could not find the best move for this position.');
  }
  const probe = new Chess(enriched.fenBefore);
  let bestMove;
  try {
    bestMove = probe.move({
      from: bestUci.slice(0, 2),
      to: bestUci.slice(2, 4),
      promotion: bestUci.length > 4 ? bestUci[4] : undefined,
    });
  } catch {
    bestMove = null;
  }
  if (!bestMove) {
    throw new Error('Stockfish could not find the best move for this position.');
  }
  return {
    ...enriched,
    bestMoveUci: bestUci,
    bestMoveSan: best.pvSan?.[0] ?? bestMove.san,
    bestFrom: bestMove.from,
    bestTo: bestMove.to,
    pvSan: best.pvSan?.length > 0 ? best.pvSan : enriched.pvSan,
  };
}
