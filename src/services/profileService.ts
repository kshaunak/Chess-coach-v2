import type {
  BreakdownDatum,
  ExplanationTheme,
  GameAnalysisResult,
  LeakDecayItem,
  LeakDecaySummary,
  MoveExplanation,
  MoveTagRecord,
  ProfileAnalytics,
  ProgressSnapshot,
  ThinkingError,
  ThoughtNoteRecord,
} from '../types/chess.ts';
import { makeMoveKey } from './db.ts';
import { determineGamePhase, THEME_LABELS, THINKING_ERROR_LABELS } from './coachExplanation.ts';
import {
  classifyMoveNature,
  isMissedWin,
  isMoveClockScramble,
  isMoveImpulse,
} from './analysisService.ts';

const TIME_CLASS_LABELS: Record<string, string> = {
  rapid: 'Rapid',
  blitz: 'Blitz',
  bullet: 'Bullet',
  daily: 'Daily',
};

function formatTimeClassLabel(timeClass: string): string {
  const key = timeClass.toLowerCase();
  return TIME_CLASS_LABELS[key] ?? (key ? key[0].toUpperCase() + key.slice(1) : 'Other');
}

export function computeProfileAnalytics(
  games: GameAnalysisResult[],
  explanations: Record<string, MoveExplanation>,
  tags: Record<string, MoveTagRecord>,
  _thoughts: Record<string, ThoughtNoteRecord>,
  timeClassFilter = 'all',
): ProfileAnalytics {
  // Always compute per-time-class summary across all games so the user can compare Rapid vs Blitz vs Bullet.
  const tcMap = new Map<
    string,
    { games: number; blunders: number; mistakes: number; wins: number }
  >();
  for (const game of games) {
    const tc = (game.timeClass || 'rapid').toLowerCase();
    const curr = tcMap.get(tc) ?? { games: 0, blunders: 0, mistakes: 0, wins: 0 };
    curr.games += 1;
    if (game.result === 'win') curr.wins += 1;
    for (const move of game.flaggedMoves) {
      if (move.classification === 'blunder') curr.blunders += 1;
      else curr.mistakes += 1;
    }
    tcMap.set(tc, curr);
  }
  const tcOrder = ['rapid', 'blitz', 'bullet', 'daily'];
  const byTimeClass = Array.from(tcMap.entries())
    .sort((a, b) => {
      const ia = tcOrder.indexOf(a[0]);
      const ib = tcOrder.indexOf(b[0]);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return b[1].games - a[1].games;
    })
    .map(([tc, v]) => ({
      timeClass: tc,
      label: formatTimeClassLabel(tc),
      games: v.games,
      blundersPerGame: v.games > 0 ? Number((v.blunders / v.games).toFixed(2)) : 0,
      mistakesPerGame: v.games > 0 ? Number((v.mistakes / v.games).toFixed(2)) : 0,
      winRate: v.games > 0 ? Math.round((v.wins / v.games) * 100) : 0,
    }));

  const normalizedFilter = timeClassFilter.toLowerCase();
  const filteredGames =
    normalizedFilter === 'all'
      ? games
      : games.filter((g) => (g.timeClass || 'rapid').toLowerCase() === normalizedFilter);

  const gamesAnalyzed = filteredGames.length;
  let totalMovesAnalyzed = 0;
  let totalMistakes = 0;
  let totalBlunders = 0;
  let pressureMoves = 0;
  let pressureFlagged = 0;
  let pressureBlunders = 0;
  let normalMoves = 0;
  let normalFlagged = 0;
  let normalBlunders = 0;

  let impulseMoves = 0;
  let impulseBlunders = 0;
  let scrambleMoves = 0;
  let scrambleBlunders = 0;
  let gamesWithDisciplineCounts = 0;

  let winningGames = 0;
  let convertedWins = 0;
  let threwDraws = 0;
  let threwLosses = 0;
  let gamesWithPeakEval = 0;

  let missedWinsCount = 0;
  let tacticalCount = 0;
  let positionalCount = 0;

  let calmGames = 0;
  let calmBlunders = 0;
  let calmWins = 0;
  let afterLossGames = 0;
  let afterLossBlunders = 0;
  let afterLossWins = 0;
  let streakGames = 0;
  let streakBlunders = 0;
  let streakWins = 0;

  let taggedCount = 0;
  let untaggedCount = 0;

  const themeMap = new Map<string, { blunders: number; mistakes: number }>();
  const phaseMap = new Map<string, { blunders: number; mistakes: number }>([
    ['opening', { blunders: 0, mistakes: 0 }],
    ['middlegame', { blunders: 0, mistakes: 0 }],
    ['endgame', { blunders: 0, mistakes: 0 }],
  ]);
  const colorMap = new Map<string, { blunders: number; mistakes: number }>([
    ['white', { blunders: 0, mistakes: 0 }],
    ['black', { blunders: 0, mistakes: 0 }],
  ]);
  const thinkingMap = new Map<string, { blunders: number; mistakes: number }>();

  type TodBucket = 'morning' | 'afternoon' | 'evening' | 'night';
  const todBuckets: Record<
    TodBucket,
    { games: number; wins: number; draws: number; losses: number; blunders: number; mistakes: number }
  > = {
    morning: { games: 0, wins: 0, draws: 0, losses: 0, blunders: 0, mistakes: 0 },
    afternoon: { games: 0, wins: 0, draws: 0, losses: 0, blunders: 0, mistakes: 0 },
    evening: { games: 0, wins: 0, draws: 0, losses: 0, blunders: 0, mistakes: 0 },
    night: { games: 0, wins: 0, draws: 0, losses: 0, blunders: 0, mistakes: 0 },
  };
  const getTodBucket = (endTimeSec: number): TodBucket | null => {
    if (!endTimeSec || !Number.isFinite(endTimeSec)) return null;
    const hour = new Date(endTimeSec * 1000).getHours();
    if (hour >= 5 && hour < 12) return 'morning';
    if (hour >= 12 && hour < 17) return 'afternoon';
    if (hour >= 17 && hour < 22) return 'evening';
    return 'night';
  };

  // Sort chronologically to track losing streaks and tilt entering each game.
  const orderedGames = [...filteredGames].sort((a, b) => a.endTime - b.endTime);
  let consecutiveLosses = 0;

  for (const game of orderedGames) {
    const gameBlunders = game.flaggedMoves.filter((m) => m.classification === 'blunder').length;
    const gameMistakes = game.flaggedMoves.length - gameBlunders;
    const tod = getTodBucket(game.endTime);
    if (tod) {
      const slot = todBuckets[tod];
      slot.games += 1;
      slot.blunders += gameBlunders;
      slot.mistakes += gameMistakes;
      if (game.result === 'win') slot.wins += 1;
      else if (game.result === 'draw') slot.draws += 1;
      else slot.losses += 1;
    }
    if (consecutiveLosses === 0) {
      calmGames += 1;
      calmBlunders += gameBlunders;
      if (game.result === 'win') calmWins += 1;
    } else {
      afterLossGames += 1;
      afterLossBlunders += gameBlunders;
      if (game.result === 'win') afterLossWins += 1;
      if (consecutiveLosses >= 2) {
        streakGames += 1;
        streakBlunders += gameBlunders;
        if (game.result === 'win') streakWins += 1;
      }
    }
    if (game.result === 'loss') consecutiveLosses += 1;
    else consecutiveLosses = 0;

    totalMovesAnalyzed += game.analyzedMoves;
    const gamePressure = game.timePressureMoves ?? 0;
    pressureMoves += gamePressure;
    normalMoves += Math.max(0, game.analyzedMoves - gamePressure);

    if (typeof game.impulseMoves === 'number' && typeof game.scrambleMoves === 'number') {
      gamesWithDisciplineCounts += 1;
      impulseMoves += game.impulseMoves;
      scrambleMoves += game.scrambleMoves;
    }

    // Conversion tracking (+3.00 advantage reached in game).
    const hasPeak = typeof game.peakEvalCp === 'number' || typeof game.hadWinningAdvantage === 'boolean';
    if (hasPeak) {
      gamesWithPeakEval += 1;
    }
    const hadWinningAdvantage = hasPeak
      ? Boolean(game.hadWinningAdvantage ?? (game.peakEvalCp ?? -9999) >= 300)
      : game.flaggedMoves.some((m) => m.evalBeforeCp >= 300);

    if (hadWinningAdvantage) {
      winningGames += 1;
      if (game.result === 'win') convertedWins += 1;
      else if (game.result === 'draw') threwDraws += 1;
      else threwLosses += 1;
    }

    for (const move of game.flaggedMoves) {
      const key = makeMoveKey(move.gameId, move.ply);
      const isBlunder = move.classification === 'blunder';
      if (isBlunder) totalBlunders += 1;
      else totalMistakes += 1;

      if (isMissedWin(move)) missedWinsCount += 1;
      if (classifyMoveNature(move) === 'tactical') tacticalCount += 1;
      else positionalCount += 1;

      // Time pressure tracking
      if (move.isTimePressure) {
        pressureFlagged += 1;
        if (isBlunder) pressureBlunders += 1;
      } else {
        normalFlagged += 1;
        if (isBlunder) normalBlunders += 1;
      }

      // Split clock scramble vs impulse rushing (with fallback computation for older cached moves).
      const isScramble =
        typeof move.isClockScramble === 'boolean'
          ? move.isClockScramble
          : isMoveClockScramble(move.clockRemainingSec, move.initialClockSec);
      const isImpulse =
        typeof move.isImpulseMove === 'boolean'
          ? move.isImpulseMove
          : isMoveImpulse(move.timeSpentSec, move.clockRemainingSec, move.initialClockSec);

      if (isScramble && isBlunder) scrambleBlunders += 1;
      if (isImpulse && isBlunder) impulseBlunders += 1;

      // Theme (from tags store or explanation store)
      const resolvedTheme = tags[key]?.theme ?? explanations[key]?.theme;
      if (resolvedTheme) {
        taggedCount += 1;
        const curr = themeMap.get(resolvedTheme) ?? { blunders: 0, mistakes: 0 };
        if (isBlunder) curr.blunders += 1;
        else curr.mistakes += 1;
        themeMap.set(resolvedTheme, curr);
      } else {
        untaggedCount += 1;
      }

      // Phase
      const phase = move.gamePhase ?? determineGamePhase(move.moveNumber, move.fenBefore);
      const phaseCurr = phaseMap.get(phase) ?? { blunders: 0, mistakes: 0 };
      if (isBlunder) phaseCurr.blunders += 1;
      else phaseCurr.mistakes += 1;
      phaseMap.set(phase, phaseCurr);

      // Color
      const colorCurr = colorMap.get(move.playerColor) ?? { blunders: 0, mistakes: 0 };
      if (isBlunder) colorCurr.blunders += 1;
      else colorCurr.mistakes += 1;
      colorMap.set(move.playerColor, colorCurr);

      // Thinking error
      const te = explanations[key]?.thinking_error ?? move.thinkingError;
      if (te) {
        const teCurr = thinkingMap.get(te) ?? { blunders: 0, mistakes: 0 };
        if (isBlunder) teCurr.blunders += 1;
        else teCurr.mistakes += 1;
        thinkingMap.set(te, teCurr);
      }
    }
  }

  const byTheme: BreakdownDatum[] = Array.from(themeMap.entries())
    .map(([key, v]) => ({
      key,
      label: THEME_LABELS[key as ExplanationTheme] ?? key,
      count: v.blunders + v.mistakes,
      blunders: v.blunders,
      mistakes: v.mistakes,
    }))
    .sort((a, b) => b.count - a.count);

  const phaseLabels: Record<string, string> = {
    opening: 'Opening',
    middlegame: 'Middlegame',
    endgame: 'Endgame',
  };
  const byPhase: BreakdownDatum[] = ['opening', 'middlegame', 'endgame'].map((key) => {
    const v = phaseMap.get(key) ?? { blunders: 0, mistakes: 0 };
    return {
      key,
      label: phaseLabels[key],
      count: v.blunders + v.mistakes,
      blunders: v.blunders,
      mistakes: v.mistakes,
    };
  });

  const byColor: BreakdownDatum[] = ['white', 'black'].map((key) => {
    const v = colorMap.get(key) ?? { blunders: 0, mistakes: 0 };
    return {
      key,
      label: key === 'white' ? 'White' : 'Black',
      count: v.blunders + v.mistakes,
      blunders: v.blunders,
      mistakes: v.mistakes,
    };
  });

  const byThinkingError: BreakdownDatum[] = Array.from(thinkingMap.entries())
    .map(([key, v]) => ({
      key,
      label: THINKING_ERROR_LABELS[key as ThinkingError] ?? key,
      count: v.blunders + v.mistakes,
      blunders: v.blunders,
      mistakes: v.mistakes,
    }))
    .sort((a, b) => b.count - a.count);

  const totalTagged = byTheme.reduce((sum, d) => sum + d.count, 0);
  const topLeaks = byTheme.slice(0, 3).map((d) => ({
    theme: d.key,
    label: d.label,
    count: d.count,
    percent: totalTagged > 0 ? Math.round((d.count / totalTagged) * 100) : 0,
  }));

  const hasFullMoveCounts = gamesAnalyzed > 0 && gamesWithDisciplineCounts === gamesAnalyzed;
  const hasFullEvalData = gamesAnalyzed > 0 && gamesWithPeakEval === gamesAnalyzed;

  const todMeta: Array<{ bucket: TodBucket; label: string; hoursLabel: string }> = [
    { bucket: 'morning', label: 'Morning', hoursLabel: '5am–12pm' },
    { bucket: 'afternoon', label: 'Afternoon', hoursLabel: '12pm–5pm' },
    { bucket: 'evening', label: 'Evening', hoursLabel: '5pm–10pm' },
    { bucket: 'night', label: 'Night', hoursLabel: '10pm–5am' },
  ];
  const byTimeOfDay = todMeta.map(({ bucket, label, hoursLabel }) => {
    const v = todBuckets[bucket];
    return {
      bucket,
      label,
      hoursLabel,
      games: v.games,
      wins: v.wins,
      draws: v.draws,
      losses: v.losses,
      winRate: v.games > 0 ? Math.round((v.wins / v.games) * 100) : 0,
      blunders: v.blunders,
      mistakes: v.mistakes,
      blundersPerGame: v.games > 0 ? Number((v.blunders / v.games).toFixed(2)) : 0,
      mistakesPerGame: v.games > 0 ? Number((v.mistakes / v.games).toFixed(2)) : 0,
    };
  });

  return {
    gamesAnalyzed,
    totalMovesAnalyzed,
    totalMistakes,
    totalBlunders,
    mistakesPerGame: gamesAnalyzed > 0 ? Number((totalMistakes / gamesAnalyzed).toFixed(2)) : 0,
    blundersPerGame: gamesAnalyzed > 0 ? Number((totalBlunders / gamesAnalyzed).toFixed(2)) : 0,
    byTheme,
    byPhase,
    byColor,
    byThinkingError,
    timePressure: {
      pressureMoves,
      pressureFlagged,
      pressureBlunders,
      pressureBlunderRate:
        pressureMoves > 0 ? Number(((pressureBlunders / pressureMoves) * 100).toFixed(1)) : 0,
      normalMoves,
      normalFlagged,
      normalBlunders,
      normalBlunderRate:
        normalMoves > 0 ? Number(((normalBlunders / normalMoves) * 100).toFixed(1)) : 0,
    },
    clockDiscipline: {
      impulseMoves,
      impulseBlunders,
      impulseBlunderRate:
        impulseMoves > 0 ? Number(((impulseBlunders / impulseMoves) * 100).toFixed(1)) : 0,
      scrambleMoves,
      scrambleBlunders,
      scrambleBlunderRate:
        scrambleMoves > 0 ? Number(((scrambleBlunders / scrambleMoves) * 100).toFixed(1)) : 0,
      hasFullMoveCounts,
    },
    conversion: {
      winningGames,
      wins: convertedWins,
      draws: threwDraws,
      losses: threwLosses,
      conversionRate:
        winningGames > 0 ? Math.round((convertedWins / winningGames) * 100) : 0,
      hasFullEvalData,
    },
    missedWinsCount,
    tacticalCount,
    positionalCount,
    tilt: {
      calmGames,
      calmBlundersPerGame: calmGames > 0 ? Number((calmBlunders / calmGames).toFixed(2)) : 0,
      calmWinRate: calmGames > 0 ? Math.round((calmWins / calmGames) * 100) : 0,
      afterLossGames,
      afterLossBlundersPerGame:
        afterLossGames > 0 ? Number((afterLossBlunders / afterLossGames).toFixed(2)) : 0,
      afterLossWinRate:
        afterLossGames > 0 ? Math.round((afterLossWins / afterLossGames) * 100) : 0,
      streakGames,
      streakBlundersPerGame:
        streakGames > 0 ? Number((streakBlunders / streakGames).toFixed(2)) : 0,
      streakWinRate: streakGames > 0 ? Math.round((streakWins / streakGames) * 100) : 0,
      blunderDeltaAfterLoss:
        calmGames > 0 && afterLossGames > 0
          ? Number((afterLossBlunders / afterLossGames - calmBlunders / calmGames).toFixed(2))
          : 0,
    },
    byTimeClass,
    byTimeOfDay,
    topLeaks,
    taggedCount,
    untaggedCount,
  };
}

export function computeWeeklyComparison(
  snapshots: ProgressSnapshot[],
  currentProfile: ProfileAnalytics,
  completedTasksPercent: number,
): {
  thisWeekBlundersPerGame: number;
  lastWeekBlundersPerGame: number;
  thisWeekMistakesPerGame: number;
  lastWeekMistakesPerGame: number;
  completedTasksPercent: number;
  gamesDelta: number;
} {
  const now = Date.now();
  const weekMs = 7 * 24 * 60 * 60 * 1000;
  const thisWeekSnaps = snapshots.filter((s) => now - s.timestamp <= weekMs);
  const lastWeekSnaps = snapshots.filter(
    (s) => now - s.timestamp > weekMs && now - s.timestamp <= weekMs * 2,
  );

  const avg = (list: ProgressSnapshot[], fn: (s: ProgressSnapshot) => number) =>
    list.length > 0
      ? Number((list.reduce((sum, item) => sum + fn(item), 0) / list.length).toFixed(2))
      : 0;

  const thisWeekBlunders =
    thisWeekSnaps.length > 0
      ? avg(thisWeekSnaps, (s) => s.blundersPerGame)
      : currentProfile.blundersPerGame;
  const thisWeekMistakes =
    thisWeekSnaps.length > 0
      ? avg(thisWeekSnaps, (s) => s.mistakesPerGame)
      : currentProfile.mistakesPerGame;

  const lastSnap = lastWeekSnaps[lastWeekSnaps.length - 1];
  const latestSnap = thisWeekSnaps[thisWeekSnaps.length - 1];

  return {
    thisWeekBlundersPerGame: thisWeekBlunders,
    lastWeekBlundersPerGame: lastWeekSnaps.length > 0 ? avg(lastWeekSnaps, (s) => s.blundersPerGame) : thisWeekBlunders,
    thisWeekMistakesPerGame: thisWeekMistakes,
    lastWeekMistakesPerGame: lastWeekSnaps.length > 0 ? avg(lastWeekSnaps, (s) => s.mistakesPerGame) : thisWeekMistakes,
    completedTasksPercent,
    gamesDelta: latestSnap && lastSnap ? latestSnap.gamesCount - lastSnap.gamesCount : currentProfile.gamesAnalyzed,
  };
}

/**
 * Compares recurring leak themes per game between the older half and newer half of analyzed games.
 */
export function computeLeakDecay(
  games: GameAnalysisResult[],
  explanations: Record<string, MoveExplanation>,
  tags: Record<string, MoveTagRecord>,
  focusThemes: string[] = [],
): LeakDecaySummary {
  if (games.length < 4) {
    return {
      hasEnoughData: false,
      olderGamesCount: 0,
      newerGamesCount: games.length,
      items: [],
    };
  }

  const ordered = [...games].sort((a, b) => a.endTime - b.endTime);
  const splitIdx = Math.floor(ordered.length / 2);
  const olderGames = ordered.slice(0, splitIdx);
  const newerGames = ordered.slice(splitIdx);

  const countThemes = (subset: GameAnalysisResult[]) => {
    const counts = new Map<string, number>();
    for (const game of subset) {
      for (const move of game.flaggedMoves) {
        const key = makeMoveKey(move.gameId, move.ply);
        const theme = tags[key]?.theme ?? explanations[key]?.theme;
        if (!theme) continue;
        counts.set(theme, (counts.get(theme) ?? 0) + 1);
      }
    }
    return counts;
  };

  const olderCounts = countThemes(olderGames);
  const newerCounts = countThemes(newerGames);
  const themeKeys = new Set<string>([...olderCounts.keys(), ...newerCounts.keys()]);

  if (themeKeys.size === 0) {
    return {
      hasEnoughData: false,
      olderGamesCount: olderGames.length,
      newerGamesCount: newerGames.length,
      items: [],
    };
  }

  const focusSet = new Set(focusThemes);
  const items: LeakDecayItem[] = Array.from(themeKeys).map((theme) => {
    const olderCount = olderCounts.get(theme) ?? 0;
    const newerCount = newerCounts.get(theme) ?? 0;
    const olderPerGame = Number((olderCount / olderGames.length).toFixed(2));
    const newerPerGame = Number((newerCount / newerGames.length).toFixed(2));
    const deltaPerGame = Number((newerPerGame - olderPerGame).toFixed(2));
    const status: LeakDecayItem['status'] =
      deltaPerGame <= -0.05 ? 'improving' : deltaPerGame >= 0.05 ? 'worsening' : 'steady';
    return {
      theme,
      label: THEME_LABELS[theme as ExplanationTheme] ?? theme,
      olderCount,
      newerCount,
      olderPerGame,
      newerPerGame,
      deltaPerGame,
      status,
    };
  });

  items.sort((a, b) => {
    const aFocus = focusSet.has(a.theme) ? 1 : 0;
    const bFocus = focusSet.has(b.theme) ? 1 : 0;
    if (aFocus !== bFocus) return bFocus - aFocus;
    const aTotal = a.olderCount + a.newerCount;
    const bTotal = b.olderCount + b.newerCount;
    if (aTotal !== bTotal) return bTotal - aTotal;
    return a.deltaPerGame - b.deltaPerGame;
  });

  return {
    hasEnoughData: true,
    olderGamesCount: olderGames.length,
    newerGamesCount: newerGames.length,
    items: items.slice(0, 6),
  };
}
