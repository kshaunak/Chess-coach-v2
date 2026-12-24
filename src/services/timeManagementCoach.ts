/**
 * timeManagementCoach.ts — Slice C time-management coach.
 *
 * Flags "rushed critical moves": positions where Stockfish's top-2 moves
 * differ by >= 150cp AND the player spent < 5s. The top-2 gap is confirmed
 * with a MultiPV=2 engine check (no new data is invented — positions with
 * no clock data are skipped, never guessed).
 *
 * Cheap path (no engine): a rushed player move whose played move already
 * lost >= 100cp is a candidate — the best move was at least that much
 * better than what was played. The engine confirmation step is what
 * establishes the actual top-2 gap, and only runs on demand (capped).
 */
import type {
  EvaluatedMove,
  PlayerColor,
  PositionEvalEntry,
} from '../types/chess.ts';
import type { StockfishEngineWorker } from './engineWorker.ts';
import { MATE_CLAMP_CP } from './engineWorker.ts';

/** A move is "rushed" when the player spent less than this on it. */
export const RUSHED_TIME_SEC = 5;
/** A position is "critical" when Stockfish's top-2 moves differ by this. */
export const CRITICAL_GAP_CP = 150;
/** Engine depth for the MultiPV confirmation (kept shallow: it is a check, not a full review). */
export const RUSHED_CHECK_DEPTH = 12;
/** Max positions confirmed per game in one pass. */
export const MAX_RUSHED_CHECKS = 6;

export interface RushedCandidate {
  ply: number;
  moveNumber: number;
  san: string;
  fenBefore: string;
  timeSpentSec: number;
  /** Eval drop of the played move, when the cached eval graph covers it. */
  evalDropCp: number | null;
  bestMoveSan: string | null;
}

export interface RushedCriticalMove extends RushedCandidate {
  topMoveSan: string;
  secondMoveSan: string;
  gapCp: number;
  confirmed: true;
}

export interface DebriefPlyLike {
  ply: number;
  moveNumber: number;
  color: PlayerColor;
  san: string;
  fenBefore: string;
}

/** Effective score of one MultiPV line from the side-to-move's perspective. */
function lineScoreCp(scoreCp: number, mate: number | null): number {
  if (mate !== null) {
    if (mate > 0) return MATE_CLAMP_CP;
    if (mate < 0) return -MATE_CLAMP_CP;
    return -MATE_CLAMP_CP;
  }
  return Math.max(-MATE_CLAMP_CP, Math.min(MATE_CLAMP_CP, Math.round(scoreCp)));
}

/**
 * Cheap, engine-free pass: the player's moves played in < 5s (clock data
 * required — moves without clock data are skipped, never estimated). A
 * candidate also needs evidence the position mattered: either the cached
 * eval graph shows the played move dropped >= 100cp, or the move was
 * flagged in analysis. Returns candidates in game order.
 */
export function findRushedCandidates(
  plies: DebriefPlyLike[],
  timeSpentByPly: Map<number, number>,
  evalsByPly: Record<number, PositionEvalEntry>,
  playerColor: PlayerColor,
  flaggedPlies?: ReadonlySet<number>,
): RushedCandidate[] {
  const out: RushedCandidate[] = [];
  for (const p of plies) {
    if (p.color !== playerColor) continue;
    const spent = timeSpentByPly.get(p.ply);
    if (spent === undefined || spent >= RUSHED_TIME_SEC) continue;
    const before = evalsByPly[p.ply - 1];
    const after = evalsByPly[p.ply];
    let dropCp: number | null = null;
    if (before && after) {
      const beforeCp =
        playerColor === 'white' ? before.scoreWhiteCp : -before.scoreWhiteCp;
      const afterCp =
        playerColor === 'white' ? after.scoreWhiteCp : -after.scoreWhiteCp;
      dropCp = Math.round(beforeCp - afterCp);
    }
    const isFlagged = flaggedPlies?.has(p.ply) ?? false;
    if (dropCp !== null && dropCp < 100 && !isFlagged) continue;
    if (dropCp === null && !isFlagged) continue;
    out.push({
      ply: p.ply,
      moveNumber: p.moveNumber,
      san: p.san,
      fenBefore: p.fenBefore,
      timeSpentSec: spent,
      evalDropCp: dropCp,
      bestMoveSan: before?.bestMoveSan ?? null,
    });
  }
  return out;
}

/**
 * Confirms rushed candidates with a real MultiPV=2 check: the position is
 * critical when Stockfish's best and second-best moves differ by
 * >= CRITICAL_GAP_CP from the side-to-move's perspective. Runs sequentially
 * on one worker, capped at MAX_RUSHED_CHECKS positions; aborts cleanly on
 * signal. Candidates that fail to evaluate are skipped, not reported.
 */
export async function confirmRushedCriticalMoves(
  engine: StockfishEngineWorker,
  candidates: RushedCandidate[],
  opts?: { maxChecks?: number; depth?: number; signal?: AbortSignal },
): Promise<RushedCriticalMove[]> {
  const maxChecks = opts?.maxChecks ?? MAX_RUSHED_CHECKS;
  const depth = opts?.depth ?? RUSHED_CHECK_DEPTH;
  const confirmed: RushedCriticalMove[] = [];
  for (const c of candidates.slice(0, maxChecks)) {
    if (opts?.signal?.aborted) break;
    try {
      const lines = await engine.evaluateMultiPv(c.fenBefore, depth, 2, opts?.signal);
      const top = lines.find((l) => l.rank === 1);
      const second = lines.find((l) => l.rank === 2);
      if (!top || !second) continue;
      const gapCp = lineScoreCp(top.scoreCp, top.mate) - lineScoreCp(second.scoreCp, second.mate);
      if (gapCp < CRITICAL_GAP_CP) continue;
      confirmed.push({
        ...c,
        topMoveSan: top.pvSan[0] ?? top.pvUci[0] ?? c.bestMoveSan ?? '—',
        secondMoveSan: second.pvSan[0] ?? second.pvUci[0] ?? '—',
        gapCp,
        confirmed: true,
      });
    } catch {
      // Engine busy/aborted/unavailable for this position — skip it.
      continue;
    }
  }
  return confirmed;
}

/** One-line coach note for a rushed critical move, for the debrief. */
export function rushedMoveNote(m: RushedCriticalMove): string {
  return (
    `Move ${m.moveNumber} ${m.san} was played in ${m.timeSpentSec}s at a position ` +
    `where ${m.topMoveSan} was ${(m.gapCp / 100).toFixed(1)} pawns better than the next best move (${m.secondMoveSan}).`
  );
}

/** Convenience: how many of the player's flagged moves were impulse (<5s) moves. */
export function countImpulseFlagged(moves: EvaluatedMove[]): number {
  return moves.filter((m) => m.isImpulseMove).length;
}
