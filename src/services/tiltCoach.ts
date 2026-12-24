/**
 * tiltCoach.ts — Tranche 2: time and tilt coaching (Slice C rewire).
 *
 * Two data sources, kept separate on purpose:
 * - ARCHIVE tilt patterns (blunders after a loss vs after a win, late-night
 *   play) come from `profile.archive.tilt` — the full archive, never from
 *   the ~150 games on the device. See `tiltPatternFromArchive`.
 * - LIVE session tilt (2+ losses in a row right now) still comes from
 *   recent local games — it is, by definition, about this session, not
 *   history. See `detectLiveSessionTilt`.
 *
 * Thrown wins and time-trouble losses are per-game lists, not summary
 * figures: the archive stores no per-game lists, so those two lists still
 * come from analysed games on the device and are labelled as such in the
 * panel. They are not summary figures and are never presented as archive
 * figures.
 *
 * Honest limit, recorded here because it shapes the UI copy: the analysis
 * records carry no termination reason, so "lost on time" cannot be
 * determined from them. A loss is reported as a time-trouble loss when the
 * player was in a clock scramble or under time pressure — the copy says
 * "with very little time left", never "on time".
 */
import type { EvaluatedMove, GameAnalysisResult } from '../types/chess.ts';
import type { ArchiveSummary, ArchiveTilt } from './archiveSummary.ts';

export interface ThrownWin {
  gameId: string;
  date: string;
  opponent: string;
  timeClass: string;
  result: 'loss' | 'draw';
  /** Best eval reached from the player's perspective (centipawns). */
  peakEvalCp: number;
  /** The flagged move that lost the most, if one was recorded. */
  worstMove: EvaluatedMove | null;
}

export interface TimeTroubleLoss {
  gameId: string;
  date: string;
  opponent: string;
  timeClass: string;
  scrambleMoves: number;
  timePressureMoves: number;
  worstMove: EvaluatedMove | null;
}

export interface ArchiveTiltPattern {
  afterLossBlundersPerGame: number | null;
  afterWinBlundersPerGame: number | null;
  lateNightWinRate: number | null;
  lateNightGames: number | null;
  lateNightBlundersPerGame: number | null;
}

/** Live-session streak only: consecutive losses at the head of the newest-first list. */
export interface LiveSessionTilt {
  consecutiveLosses: number;
  /** True when the streak is live: 2+ losses and the latest within 24h. */
  inTilt: boolean;
  lastLossAt: number | null;
}

function worstFlagged(game: GameAnalysisResult): EvaluatedMove | null {
  if (game.flaggedMoves.length === 0) return null;
  return game.flaggedMoves.reduce((worst, m) => (m.evalDrop > worst.evalDrop ? m : worst));
}

export function findThrownWins(games: GameAnalysisResult[]): ThrownWin[] {
  return games
    .filter((g) => g.hadWinningAdvantage && (g.result === 'loss' || g.result === 'draw'))
    .map((g): ThrownWin => ({
      gameId: g.gameId,
      date: g.date,
      opponent: g.opponent,
      timeClass: g.timeClass,
      result: g.result === 'loss' ? 'loss' : 'draw',
      peakEvalCp: g.peakEvalCp ?? 0,
      worstMove: worstFlagged(g),
    }))
    .sort((a, b) => b.peakEvalCp - a.peakEvalCp);
}

export function findTimeTroubleLosses(games: GameAnalysisResult[]): TimeTroubleLoss[] {
  return games
    .filter((g) => {
      if (g.result !== 'loss') return false;
      const scramble = g.scrambleMoves ?? 0;
      const pressure = g.timePressureMoves ?? 0;
      const hasScrambleFlag = g.flaggedMoves.some((m) => m.isClockScramble);
      return scramble >= 1 || pressure >= 3 || hasScrambleFlag;
    })
    .map((g) => ({
      gameId: g.gameId,
      date: g.date,
      opponent: g.opponent,
      timeClass: g.timeClass,
      scrambleMoves: g.scrambleMoves ?? 0,
      timePressureMoves: g.timePressureMoves ?? 0,
      worstMove: worstFlagged(g),
    }))
    .sort((a, b) => b.scrambleMoves + b.timePressureMoves - (a.scrambleMoves + a.timePressureMoves));
}

/**
 * Archive tilt pattern, or null when the archive (or its tilt block) has
 * not loaded yet. Every field stays nullable: a partially-filled tilt
 * block renders what it has and says nothing about the rest.
 */
export function tiltPatternFromArchive(
  archive: ArchiveSummary | null | undefined,
): ArchiveTiltPattern | null {
  const tilt: ArchiveTilt | null | undefined = archive?.tilt;
  if (!tilt) return null;
  const pattern: ArchiveTiltPattern = {
    afterLossBlundersPerGame: tilt.afterLossBlundersPerGame ?? null,
    afterWinBlundersPerGame: tilt.afterWinBlundersPerGame ?? null,
    lateNightWinRate: tilt.lateNightWinRate ?? null,
    lateNightGames: tilt.lateNightGames ?? null,
    lateNightBlundersPerGame: tilt.lateNightBlundersPerGame ?? null,
  };
  const hasAnything = Object.values(pattern).some((v) => v !== null);
  return hasAnything ? pattern : null;
}

const SESSION_GAP_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Live session tilt from recent local games: how many losses in a row
 * right now. This is deliberately local — the archive cannot know whether
 * the player is mid-streak in this session.
 */
export function detectLiveSessionTilt(
  games: GameAnalysisResult[],
  now = Date.now(),
): LiveSessionTilt {
  const sorted = [...games].sort((a, b) => b.endTime - a.endTime);
  let consecutiveLosses = 0;
  for (const g of sorted) {
    if (g.result !== 'loss') break;
    // A loss more than a day after the previous one is a new session, not a streak.
    if (consecutiveLosses > 0) {
      const prev = sorted[consecutiveLosses - 1];
      if (prev.endTime * 1000 - g.endTime * 1000 > SESSION_GAP_MS) break;
    }
    consecutiveLosses += 1;
  }
  const lastLoss = sorted.find((g) => g.result === 'loss');
  const lastLossAt = lastLoss ? lastLoss.endTime * 1000 : null;
  return {
    consecutiveLosses,
    inTilt: consecutiveLosses >= 2 && lastLossAt !== null && now - lastLossAt <= DAY_MS,
    lastLossAt,
  };
}

/**
 * One plain-language pattern line, grounded in the archive pattern first
 * and the live streak second. Returns null when neither says anything.
 */
export function buildArchiveTiltPatternNote(
  pattern: ArchiveTiltPattern | null,
  live: LiveSessionTilt,
): string | null {
  if (live.inTilt) {
    return `${live.consecutiveLosses} losses in a row right now — this is the point where most players keep playing and play worse. Take a break; the games will still be there tomorrow.`;
  }
  if (
    pattern &&
    pattern.afterLossBlundersPerGame !== null &&
    pattern.afterWinBlundersPerGame !== null &&
    pattern.afterLossBlundersPerGame > pattern.afterWinBlundersPerGame
  ) {
    return `After a loss you blunder ${pattern.afterLossBlundersPerGame} times per game, against ${pattern.afterWinBlundersPerGame} after a win. The pattern is not the chess — it is playing on tilt. One short break after a loss is worth more than another game.`;
  }
  if (
    pattern &&
    pattern.lateNightWinRate !== null &&
    pattern.lateNightGames !== null &&
    pattern.lateNightGames >= 10 &&
    pattern.lateNightWinRate < 40
  ) {
    return `Late-night games are your weakest slot: ${pattern.lateNightWinRate}% win rate over ${pattern.lateNightGames} games. The clock on the wall is beating the clock on the board — play the serious games earlier.`;
  }
  return null;
}
