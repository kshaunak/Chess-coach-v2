import { formatMoveLabel, isMissedWin } from './analysisService.ts';
import type { EvaluatedMove, GameAnalysisResult } from '../types/chess.ts';

/**
 * Tranche 3 — live post-game debrief.
 *
 * Pure functions over a game the app has already analysed. Nothing here
 * re-analyses, invents a position or fetches anything: every number comes
 * from the stored GameAnalysisResult.
 */

export interface PostGameDebrief {
  gameId: string;
  opponent: string;
  opponentRating: number;
  result: 'win' | 'loss' | 'draw';
  opening: string;
  timeClass: string;
  date: string;
  /** True when the game has no flagged moves at all. */
  cleanGame: boolean;
  /** One-line, result-first summary, e.g. "Lost from +2.10 on move 23." */
  summaryLine: string;
  /** The single biggest eval swing in the game, from your perspective. */
  turningPoint: EvaluatedMove | null;
  /** The most instructive flagged move: a missed win first, else the worst blunder/mistake. */
  moveToRemember: EvaluatedMove | null;
  /** The drill target — always the move to remember, when there is one. */
  drillMove: EvaluatedMove | null;
  /** Why the move to remember matters, in one plain sentence. */
  rememberReason: string | null;
}

/** Format a player-perspective centipawn eval as pawns, e.g. +1.25 / -0.40. */
export function formatEvalCp(cp: number): string {
  const pawns = cp / 100;
  const sign = pawns > 0 ? '+' : pawns < 0 ? '−' : '';
  return `${sign}${Math.abs(pawns).toFixed(2)}`;
}

function byDropDesc(a: EvaluatedMove, b: EvaluatedMove): number {
  return b.evalDrop - a.evalDrop || b.endTime - a.endTime;
}

export function buildPostGameDebrief(game: GameAnalysisResult): PostGameDebrief | null {
  if (!game) return null;

  const flagged = [...game.flaggedMoves].sort(byDropDesc);
  const cleanGame = flagged.length === 0;

  const turningPoint = cleanGame ? null : flagged[0];
  const missedWins = flagged.filter((m) => isMissedWin(m));
  const moveToRemember = cleanGame
    ? null
    : (missedWins[0] ??
      flagged.find((m) => m.classification === 'blunder') ??
      flagged[0]);

  let rememberReason: string | null = null;
  if (moveToRemember) {
    if (isMissedWin(moveToRemember)) {
      // Cloud-loaded moves carry no bestMoveSan (the server stores only
      // ply/SAN/evals): never render "19... undefined" — drop the move
      // label when it is missing instead of interpolating it.
      rememberReason = moveToRemember.bestMoveSan
        ? `You had a winning move here and missed it — ${formatMoveLabel(moveToRemember.moveNumber, moveToRemember.playerColor, moveToRemember.bestMoveSan)} wins on the spot.`
        : 'You had a winning move here and missed it.';
    } else if (moveToRemember.classification === 'blunder') {
      rememberReason = `This one move swung the game by ${formatEvalCp(moveToRemember.evalDrop)} — from ${formatEvalCp(moveToRemember.evalBeforeCp)} to ${formatEvalCp(moveToRemember.evalAfterCp)}.`;
    } else {
      rememberReason = `A quiet slip that cost ${formatEvalCp(moveToRemember.evalDrop)} — the kind of move that decides games without looking like a blunder.`;
    }
  }

  let summaryLine: string;
  if (cleanGame) {
    summaryLine =
      game.result === 'win'
        ? 'A clean game — no mistakes or blunders found.'
        : game.result === 'draw'
          ? 'A clean draw — no mistakes or blunders found.'
          : 'No mistakes or blunders found, so the loss came from elsewhere — position, time, or the opening.';
  } else if (turningPoint) {
    const peak = game.peakEvalCp;
    const hadAdvantage = peak !== undefined && peak >= 300;
    if (game.result === 'loss' && hadAdvantage) {
      summaryLine = `Lost from ${formatEvalCp(peak)} — the game turned on move ${turningPoint.moveNumber}.`;
    } else if (game.result === 'win') {
      summaryLine = `Won despite the slip on move ${turningPoint.moveNumber} (${formatEvalCp(turningPoint.evalDrop)}).`;
    } else if (game.result === 'draw') {
      summaryLine = `Drew after the slip on move ${turningPoint.moveNumber} (${formatEvalCp(turningPoint.evalDrop)}).`;
    } else {
      summaryLine = `Lost — the game turned on move ${turningPoint.moveNumber} (${formatEvalCp(turningPoint.evalDrop)}).`;
    }
  } else {
    summaryLine = 'Game reviewed.';
  }

  return {
    gameId: game.gameId,
    opponent: game.opponent,
    opponentRating: game.opponentRating,
    result: game.result,
    opening: game.opening,
    timeClass: game.timeClass,
    date: game.date,
    cleanGame,
    summaryLine,
    turningPoint,
    moveToRemember,
    drillMove: moveToRemember,
    rememberReason,
  };
}
