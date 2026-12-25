import { Chess } from 'chess.js';
import { getGameRecord } from '../services/db.ts';
import { fetchGames } from '../services/supabaseSync.ts';
import type { EvaluatedMove, StockfishEval, StoredGameRecord } from '../types/chess.ts';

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

/** Fetch a game's full record (PGN + headers): the on-device IndexedDB cache first, then the fetch-games proxy. Returns null when the game cannot be loaded. */
export async function fetchGameRecord(gameId: string): Promise<StoredGameRecord | null> {
  if (!gameId) return null;
  try {
    const local = await getGameRecord(gameId);
    if (local) return local;
  } catch {
    // Fall through to the proxy.
  }
  try {
    const res = await fetchGames([gameId]);
    if (!res.ok) return null;
    return res.data.games.find((g) => g.gameId === gameId) ?? null;
  } catch {
    return null;
  }
}

/** Fetch a game's PGN: the on-device IndexedDB cache first, then the fetch-games proxy. Returns null when the game cannot be loaded. */
export async function fetchGamePgn(gameId: string): Promise<string | null> {
  const record = await fetchGameRecord(gameId);
  return record?.pgn ?? null;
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
 * instead of only by centipawn tolerance. Also carries the opponent from
 * the parent game record — a cloud move's own opponent field is blank when
 * the move came through a path that never enriched it, and the drill prompt
 * reads "vs {opponent}".
 *
 * The engine evaluation is retried (up to 3 attempts): the engine worker
 * is created lazily, and the first search on a cold worker can come back
 * with no usable best move (a cold WASM start can run past the search
 * timer and resolve from a bound info line with no PV). Retrying on the
 * now-warm engine answers immediately — exactly what the manual "Try
 * again" did — instead of surfacing the error on first open. The PGN
 * load/replay is not retried: that failure is deterministic.
 *
 * Throws when the PGN cannot be loaded/replayed or the engine finds no
 * best move after all attempts — callers show a "position unavailable"
 * state instead of opening a broken drill. An aborted evaluation is
 * never retried.
 */
const ENRICH_ENGINE_ATTEMPTS = 3;
// Depth the enrich asks Stockfish for. The panel and the drills both use
// this function, so they must agree on the best move for a position.
const ENRICH_DEPTH = 12;
const ENRICH_ENGINE_RETRY_DELAY_MS = 500;

export async function enrichCloudFlaggedMove(
  move: EvaluatedMove,
  evaluate: (fen: string, depth: number) => Promise<StockfishEval>,
): Promise<EvaluatedMove> {
  const record = await fetchGameRecord(move.gameId);
  if (!record?.pgn) {
    throw new Error('Could not load this game to rebuild the position.');
  }
  const enriched = enrichMoveFromPgn(move, record.pgn);
  if (!enriched) {
    throw new Error('Could not rebuild this position from the game record.');
  }
  let lastError: Error | null = null;
  for (let attempt = 0; attempt < ENRICH_ENGINE_ATTEMPTS; attempt++) {
    try {
      const best = await evaluate(enriched.fenBefore, ENRICH_DEPTH);
      const bestUci = best.bestMoveUci;
      // A timer-salvaged search can report a best move from a shallow depth
      // (cold worker): that move can disagree with a full-depth search — the
      // panel showed Kg7 while the drill's full-depth run showed Bd7 for the
      // same position. Only accept a best move from a search that reached
      // (nearly) the requested depth; otherwise retry on the now-warm engine.
      // Depth-1 is tolerated: a completed search whose final line is a bound
      // line reports one below the requested depth.
      if (typeof best.depth === 'number' && best.depth < ENRICH_DEPTH - 1) {
        lastError = new Error(
          `Stockfish reached only depth ${best.depth} of ${ENRICH_DEPTH} for this position.`,
        );
      } else if (bestUci && bestUci.length >= 4) {
        const probe = new Chess(enriched.fenBefore);
        let bestMove = null;
        try {
          bestMove = probe.move({
            from: bestUci.slice(0, 2),
            to: bestUci.slice(2, 4),
            promotion: bestUci.length > 4 ? bestUci[4] : undefined,
          });
        } catch {
          bestMove = null;
        }
        if (bestMove) {
          return {
            ...enriched,
            opponent: move.opponent || record.opponent || '',
            bestMoveUci: bestUci,
            bestMoveSan: best.pvSan?.[0] ?? bestMove.san,
            bestFrom: bestMove.from,
            bestTo: bestMove.to,
            pvSan: best.pvSan?.length > 0 ? best.pvSan : enriched.pvSan,
          };
        }
        lastError = new Error('Stockfish could not find the best move for this position.');
      } else {
        lastError = new Error('Stockfish could not find the best move for this position.');
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') throw err;
      lastError =
        err instanceof Error
          ? err
          : new Error('Stockfish could not find the best move for this position.');
    }
    if (attempt + 1 < ENRICH_ENGINE_ATTEMPTS) {
      await new Promise((resolve) => window.setTimeout(resolve, ENRICH_ENGINE_RETRY_DELAY_MS));
    }
  }
  throw lastError ?? new Error('Stockfish could not find the best move for this position.');
}
