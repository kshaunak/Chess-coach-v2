import type { EvaluatedMove, GameAnalysisResult } from '../types/chess.ts';
import { causeOfBlunder } from './blunderDiagnosis.ts';

/**
 * gameOfTheWeek.ts — the coach picks the single most instructive loss to
 * review deeply, instead of reviewing everything.
 *
 * Selection, from the loaded analysed games only (the archive aggregates
 * carry no per-game flagged moves, so the pick cannot come from the full
 * archive — the card says so):
 * - Losses with at least one flagged move, in the last 7 days.
 * - If there is no such loss, the window widens to the last 30 days and
 *   the card labels the pick as such.
 * - If there is no loss with flagged moves in 30 days, there is no pick.
 * - "Most instructive" = teachability score: 2 points per blunder, 1 per
 *   mistake; ties break on the largest single eval drop, then recency.
 *
 * The one-line verdict is composed from the game's own numbers only:
 * the opponent, the blunder/mistake counts, whether a winning position
 * was held and lost, and the dominant cause of that game's blunders
 * (from blunderDiagnosis.causeOfBlunder — a cause is only named when
 * the clock data supports it).
 */

export interface GameOfTheWeekPick {
  game: GameAnalysisResult;
  windowDays: 7 | 30;
  windowLabel: string;
  teachableScore: number;
  verdict: string;
  /** Key flagged moves, worst eval drop first (at most 3). */
  keyMoves: EvaluatedMove[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

function teachableScore(game: GameAnalysisResult): number {
  let score = 0;
  for (const move of game.flaggedMoves) {
    score += move.classification === 'blunder' ? 2 : 1;
  }
  return score;
}

function buildVerdict(game: GameAnalysisResult): string {
  const blunders = game.flaggedMoves.filter((m) => m.classification === 'blunder');
  const mistakes = game.flaggedMoves.filter((m) => m.classification !== 'blunder');
  const parts: string[] = [];
  parts.push(
    `Lost to ${game.opponent} (${game.opponentRating}) in the ${game.opening || 'unknown opening'} — ${blunders.length} blunder${blunders.length === 1 ? '' : 's'}, ${mistakes.length} mistake${mistakes.length === 1 ? '' : 's'}.`,
  );
  if (game.hadWinningAdvantage) {
    parts.push('You were winning and let it slip.');
  }
  const causes = blunders.map((m) => causeOfBlunder(m));
  const timeTrouble = causes.filter((c) => c === 'timeTrouble').length;
  const rushed = causes.filter((c) => c === 'rushed').length;
  if (blunders.length > 0 && timeTrouble > 0 && timeTrouble >= Math.ceil(blunders.length / 2)) {
    parts.push('Most of the damage came in time trouble.');
  } else if (blunders.length > 0 && rushed > 0 && rushed >= Math.ceil(blunders.length / 2)) {
    parts.push('Most of the damage came from rushing with time on the clock.');
  }
  return parts.join(' ');
}

export function pickGameOfTheWeek(
  games: GameAnalysisResult[],
  now = Date.now(),
): GameOfTheWeekPick | null {
  const losses = games.filter(
    (g) => g.result === 'loss' && g.flaggedMoves.length > 0 && Number.isFinite(g.endTime),
  );
  if (losses.length === 0) return null;

  for (const windowDays of [7, 30] as const) {
    const cutoff = now - windowDays * DAY_MS;
    const inWindow = losses.filter((g) => g.endTime * 1000 >= cutoff);
    if (inWindow.length === 0) continue;
    const ranked = [...inWindow].sort((a, b) => {
      const scoreDiff = teachableScore(b) - teachableScore(a);
      if (scoreDiff !== 0) return scoreDiff;
      const dropA = Math.max(...a.flaggedMoves.map((m) => m.evalDrop));
      const dropB = Math.max(...b.flaggedMoves.map((m) => m.evalDrop));
      if (dropB !== dropA) return dropB - dropA;
      return b.endTime - a.endTime;
    });
    const game = ranked[0];
    const keyMoves = [...game.flaggedMoves]
      .sort((a, b) => b.evalDrop - a.evalDrop)
      .slice(0, 3);
    return {
      game,
      windowDays,
      windowLabel:
        windowDays === 7
          ? 'Most instructive loss of the last 7 days'
          : 'No loss in the last 7 days — most instructive loss of the last 30 days',
      teachableScore: teachableScore(game),
      verdict: buildVerdict(game),
      keyMoves,
    };
  }
  return null;
}
