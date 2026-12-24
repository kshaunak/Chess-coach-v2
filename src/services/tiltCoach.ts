/**
 * tiltCoach.ts — Tranche 2: time and tilt coaching.
 *
 * Pure helpers (no Gemini, no network, no re-analysis) that turn analysed
 * games into the patterns a coach would name: thrown wins, time-trouble
 * losses, and tilt streaks. Everything is computed from data the app
 * already has.
 *
 * Honest limit, recorded here because it shapes the UI copy: the analysis
 * records carry no termination reason, so "lost on time" cannot be
 * determined from them. A loss is reported as a time-trouble loss when the
 * player was in a clock scramble or under time pressure — the copy says
 * "with very little time left", never "on time".
 */
import type { EvaluatedMove, GameAnalysisResult } from '../types/chess.ts';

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

export interface TiltStreak {
  /** Consecutive losses at the head of the (newest-first) game list. */
  consecutiveLosses: number;
  /** True when the streak is live: 2+ losses and the latest within 24h. */
  inTilt: boolean;
  lastLossAt: number | null;
  /** Losses in the last 7 days, for the pattern line. */
  lossesLast7Days: number;
  gamesLast7Days: number;
  /** Blunders per game in games played within 60 minutes after a loss. */
  afterLossBlundersPerGame: number | null;
  /** Blunders per game overall, for comparison. */
  overallBlundersPerGame: number | null;
}

export interface TiltSummary {
  thrownWins: ThrownWin[];
  timeTroubleLosses: TimeTroubleLoss[];
  tilt: TiltStreak;
  /** One plain-language pattern line, grounded in the numbers above. */
  patternNote: string | null;
  hasEnoughData: boolean;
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

const SESSION_GAP_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function detectTiltStreak(games: GameAnalysisResult[], now = Date.now()): TiltStreak {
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
  const inTilt = consecutiveLosses >= 2 && lastLossAt !== null && now - lastLossAt <= DAY_MS;

  const weekAgo = now - 7 * DAY_MS;
  const lastWeek = sorted.filter((g) => g.endTime * 1000 >= weekAgo);
  const lossesLast7Days = lastWeek.filter((g) => g.result === 'loss').length;

  // Games played within 60 minutes after a loss, and their blunder rate.
  const lossTimes = sorted.filter((g) => g.result === 'loss').map((g) => g.endTime * 1000);
  const afterLossGames = sorted.filter((g) =>
    lossTimes.some((t) => g.endTime * 1000 > t && g.endTime * 1000 - t <= 60 * 60 * 1000),
  );
  const blundersOf = (list: GameAnalysisResult[]): number | null => {
    if (list.length === 0) return null;
    const blunders = list.reduce(
      (sum, g) => sum + g.flaggedMoves.filter((m) => m.classification === 'blunder').length,
      0,
    );
    return Number((blunders / list.length).toFixed(2));
  };

  return {
    consecutiveLosses,
    inTilt,
    lastLossAt,
    lossesLast7Days,
    gamesLast7Days: lastWeek.length,
    afterLossBlundersPerGame: blundersOf(afterLossGames),
    overallBlundersPerGame: blundersOf(sorted),
  };
}

export function buildTiltSummary(games: GameAnalysisResult[], now = Date.now()): TiltSummary {
  const thrownWins = findThrownWins(games);
  const timeTroubleLosses = findTimeTroubleLosses(games);
  const tilt = detectTiltStreak(games, now);

  let patternNote: string | null = null;
  if (tilt.inTilt) {
    patternNote = `${tilt.consecutiveLosses} losses in a row — this is the point where most players keep playing and play worse. Take a break; the games will still be there tomorrow.`;
  } else if (
    tilt.afterLossBlundersPerGame !== null &&
    tilt.overallBlundersPerGame !== null &&
    tilt.afterLossBlundersPerGame > tilt.overallBlundersPerGame
  ) {
    patternNote = `After a loss you blunder ${tilt.afterLossBlundersPerGame} times per game, against ${tilt.overallBlundersPerGame} overall. The pattern is not the chess — it is playing on tilt. One short break after a loss is worth more than another game.`;
  } else if (thrownWins.length >= 2) {
    patternNote = `${thrownWins.length} games where you were winning and did not convert. The leak is not finding the win — it is the one fast move after it. Slow down once the position is won.`;
  } else if (timeTroubleLosses.length >= 2) {
    patternNote = `${timeTroubleLosses.length} losses with very little time left on the clock. The fix is earlier in the game: bank time on the obvious moves so the hard ones still have time.`;
  }

  return {
    thrownWins,
    timeTroubleLosses,
    tilt,
    patternNote,
    hasEnoughData: games.length >= 3,
  };
}
