/**
 * Slice 3 — Rating aim / potential estimator.
 *
 * Pure functions only: no network, no IndexedDB, no Gemini. Everything runs
 * on already-analysed / already-summarised data (ProgressSnapshot rows,
 * GameAnalysisResult summaries and the aggregated ProfileAnalytics), so it
 * never needs to load all ~8,500 full games or re-analyse anything.
 *
 * The aim is a planning target, never a guarantee: it is the current rating
 * plus a capped, explained delta (+25 to +150 over 8–12 weeks) driven by the
 * observed rating trend, recent playing volume and blunder rate.
 *
 * Small / empty samples return `status: 'not_enough_data'` with a null aim
 * instead of inventing a number.
 */
import type {
  ChessComRatings,
  GameAnalysisResult,
  ProfileAnalytics,
  ProgressSnapshot,
} from '../types/chess.ts';

export type AimConfidence = 'low' | 'medium' | 'high';

export interface BlunderRateRow {
  key: string;
  label: string;
  games: number;
  moves: number;
  blunders: number;
  /** Blunders per 100 of the player's own moves (null when no moves seen). */
  blundersPer100Moves: number | null;
  /** Blunders per game (null when no games seen). */
  blundersPerGame: number | null;
}

export interface RatingTrend {
  /** Rating points per month, from a least-squares fit over snapshots. Null when not computable. */
  perMonth: number | null;
  /** Rating points per 100 games, derived from the same fit + games rate. Null when not computable. */
  per100Games: number | null;
  /** Games per week over the fitted window. */
  gamesPerWeek: number;
  /** Number of snapshots that carried a rating for the chosen time class. */
  snapshotsUsed: number;
  /** Days spanned by the fitted snapshots. */
  daysSpanned: number;
}

export interface AimEstimate {
  status: 'ok' | 'not_enough_data';
  /** Time class the estimate is about (e.g. 'rapid'). Null when unknown. */
  timeClass: string | null;
  /** Best current-rating estimate, or null when nothing usable exists. */
  currentRating: number | null;
  trend: RatingTrend;
  blunderRateByPhase: BlunderRateRow[];
  blunderRateByColour: BlunderRateRow[];
  blunderRateByTimeControl: BlunderRateRow[];
  /** Overall blunders per game across the analysed sample (null when no games). */
  overallBlundersPerGame: number | null;
  /** Share of the player's moves played under time pressure, 0–1 (null when unknown). */
  timePressureShare: number | null;
  /** Realistic rating aim for the horizon, or null when there is not enough data. */
  aimRating: number | null;
  /** aimRating - currentRating, or null when there is no aim. */
  aimDelta: number | null;
  horizonWeeks: number;
  confidence: AimConfidence;
  /** 2–3 concrete reasons for the aim, grounded in the inputs. */
  reasons: string[];
  /** One plain-language sentence explaining the aim (and its limits). */
  explanation: string;
}

export interface AimEstimatorInput {
  snapshots?: ProgressSnapshot[];
  /** Already-analysed game summaries. Only flaggedMoves / counters are read. */
  games?: GameAnalysisResult[];
  profile?: ProfileAnalytics | null;
  /** Explicit current ratings (e.g. from Chess.com stats). Overrides snapshots. */
  ratings?: ChessComRatings | null;
  /** Preferred time class, e.g. 'rapid'. Defaults to the class with most games. */
  timeClass?: string | null;
  /** Aim horizon in weeks. Defaults to 10 (the middle of 8–12). Clamped to 8–12. */
  horizonWeeks?: number;
}

export const AIM_MIN_GAMES_FOR_ESTIMATE = 10;
export const AIM_MIN_RATED_SNAPSHOTS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

function isFiniteNumber(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Pick the time class with the most analysed games, falling back to the one with a rating. */
export function pickDominantTimeClass(
  games: GameAnalysisResult[],
  ratings?: ChessComRatings | null,
): string | null {
  const counts = new Map<string, number>();
  for (const g of games) {
    const tc = (g.timeClass || 'rapid').toLowerCase();
    counts.set(tc, (counts.get(tc) ?? 0) + 1);
  }
  if (counts.size > 0) {
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  if (ratings) {
    for (const tc of ['rapid', 'blitz', 'bullet', 'daily'] as const) {
      if (isFiniteNumber(ratings[tc]) && (ratings[tc] as number) > 0) return tc;
    }
  }
  return null;
}

function ratingForTimeClass(ratings: ChessComRatings | undefined, timeClass: string | null): number | null {
  if (!ratings || !timeClass) return null;
  const v = ratings[timeClass.toLowerCase() as keyof ChessComRatings];
  return isFiniteNumber(v) && (v as number) > 0 ? (v as number) : null;
}

/**
 * Best current-rating estimate.
 * Priority: explicit ratings > latest snapshot rating > latest analysed game's
 * player rating. Returns null when nothing usable exists.
 */
export function estimateCurrentRating(input: AimEstimatorInput): { rating: number | null; timeClass: string | null } {
  const games = input.games ?? [];
  const snapshots = input.snapshots ?? [];
  const timeClass = input.timeClass?.toLowerCase() ?? pickDominantTimeClass(games, input.ratings ?? null);

  const explicit = ratingForTimeClass(input.ratings ?? undefined, timeClass);
  if (explicit !== null) return { rating: explicit, timeClass };

  const orderedSnapshots = [...snapshots]
    .filter((s) => s.timestamp > 0)
    .sort((a, b) => b.timestamp - a.timestamp);
  for (const snap of orderedSnapshots) {
    const r = ratingForTimeClass(snap.ratings, timeClass);
    if (r !== null) return { rating: r, timeClass };
    // Fall back to any rated time class in the newest snapshot.
    for (const tc of ['rapid', 'blitz', 'bullet', 'daily'] as const) {
      const any = ratingForTimeClass(snap.ratings, tc);
      if (any !== null) return { rating: any, timeClass: tc };
    }
  }

  const orderedGames = [...games]
    .filter((g) => isFiniteNumber(g.playerRating) && g.playerRating > 0)
    .sort((a, b) => b.endTime - a.endTime);
  if (orderedGames.length > 0) {
    return { rating: orderedGames[0].playerRating, timeClass: orderedGames[0].timeClass?.toLowerCase() ?? timeClass };
  }
  return { rating: null, timeClass };
}

/** Least-squares slope of rating vs time for one time class, from snapshots. */
export function computeRatingTrend(
  snapshots: ProgressSnapshot[],
  timeClass: string | null,
): RatingTrend {
  const empty: RatingTrend = {
    perMonth: null,
    per100Games: null,
    gamesPerWeek: 0,
    snapshotsUsed: 0,
    daysSpanned: 0,
  };
  if (!timeClass) return empty;
  const points = [...snapshots]
    .map((s) => ({
      t: s.timestamp,
      rating: ratingForTimeClass(s.ratings, timeClass),
      games: s.gamesCount,
    }))
    .filter((p) => p.rating !== null && p.t > 0)
    .sort((a, b) => a.t - b.t);
  if (points.length < AIM_MIN_RATED_SNAPSHOTS) return empty;

  const daysSpanned = (points[points.length - 1].t - points[0].t) / DAY_MS;
  if (daysSpanned < 14) return { ...empty, snapshotsUsed: points.length, daysSpanned: Math.round(daysSpanned) };

  // Least squares: rating = a + b * daysSinceFirst.
  const xs = points.map((p) => (p.t - points[0].t) / DAY_MS);
  const ys = points.map((p) => p.rating as number);
  const n = points.length;
  const meanX = xs.reduce((s, x) => s + x, 0) / n;
  const meanY = ys.reduce((s, y) => s + y, 0) / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - meanX) * (ys[i] - meanY);
    den += (xs[i] - meanX) ** 2;
  }
  if (den === 0) return { ...empty, snapshotsUsed: n, daysSpanned: Math.round(daysSpanned) };
  const perDay = num / den;
  const perMonth = perDay * (365.25 / 12);

  const gamesDelta = (points[points.length - 1].games ?? 0) - (points[0].games ?? 0);
  const gamesPerWeek = daysSpanned > 0 ? (gamesDelta / daysSpanned) * 7 : 0;
  const per100Games =
    gamesDelta > 0 ? ((ys[ys.length - 1] - ys[0]) / gamesDelta) * 100 : null;

  return {
    perMonth: round1(perMonth),
    per100Games: per100Games === null ? null : round1(per100Games),
    gamesPerWeek: round1(Math.max(0, gamesPerWeek)),
    snapshotsUsed: n,
    daysSpanned: Math.round(daysSpanned),
  };
}

function emptyRow(key: string, label: string): BlunderRateRow {
  return { key, label, games: 0, moves: 0, blunders: 0, blundersPer100Moves: null, blundersPerGame: null };
}

function finalizeRow(row: BlunderRateRow): BlunderRateRow {
  return {
    ...row,
    blundersPer100Moves: row.moves > 0 ? round2((row.blunders / row.moves) * 100) : null,
    blundersPerGame: row.games > 0 ? round2(row.blunders / row.games) : null,
  };
}

const PHASE_LABELS: Record<string, string> = {
  opening: 'Opening',
  middlegame: 'Middlegame',
  endgame: 'Endgame',
};

/**
 * Blunder rates split by phase / colour / time control.
 * Prefers the per-game summaries (flaggedMoves + analysedMoves); when no
 * games are supplied it falls back to the aggregated profile breakdowns,
 * which only support a per-game rate (no move denominator).
 */
export function computeBlunderRates(
  games: GameAnalysisResult[],
  profile?: ProfileAnalytics | null,
): {
  byPhase: BlunderRateRow[];
  byColour: BlunderRateRow[];
  byTimeControl: BlunderRateRow[];
  overallBlundersPerGame: number | null;
} {
  const byPhase = new Map<string, BlunderRateRow>();
  const byColour = new Map<string, BlunderRateRow>();
  const byTimeControl = new Map<string, BlunderRateRow>();
  let totalGames = 0;
  let totalBlunders = 0;

  for (const key of ['opening', 'middlegame', 'endgame']) {
    byPhase.set(key, emptyRow(key, PHASE_LABELS[key]));
  }
  for (const key of ['white', 'black']) {
    byColour.set(key, emptyRow(key, key === 'white' ? 'White' : 'Black'));
  }

  for (const game of games) {
    totalGames += 1;
    const tcKey = (game.timeClass || 'rapid').toLowerCase();
    const tcRow = byTimeControl.get(tcKey) ?? emptyRow(tcKey, tcKey[0].toUpperCase() + tcKey.slice(1));
    tcRow.games += 1;
    tcRow.moves += game.analyzedMoves || 0;
    byTimeControl.set(tcKey, tcRow);

    for (const move of game.flaggedMoves) {
      if (move.classification !== 'blunder') continue;
      totalBlunders += 1;
      tcRow.blunders += 1;
      const phaseKey = move.gamePhase ?? 'middlegame';
      const phaseRow = byPhase.get(phaseKey) ?? emptyRow(phaseKey, PHASE_LABELS[phaseKey] ?? phaseKey);
      phaseRow.blunders += 1;
      byPhase.set(phaseKey, phaseRow);
      const colourRow = byColour.get(move.playerColor) ?? emptyRow(move.playerColor, move.playerColor);
      colourRow.blunders += 1;
      byColour.set(move.playerColor, colourRow);
    }
    // Attribute the game's moves to each phase/colour row's denominator
    // only via the game's own totals (per-phase move counts are not stored).
    // Denominators below are therefore per-game for phase/colour rows.
    for (const row of byPhase.values()) row.games = totalGames;
    for (const row of byColour.values()) row.games = totalGames;
  }

  // Move denominators are only meaningful per time control (analysedMoves
  // is per game). Phase/colour rows use blunders-per-game, not per-move.
  const phaseRows = [...byPhase.values()].map((r) => ({ ...r, moves: 0 })).map(finalizeRow);
  const colourRows = [...byColour.values()].map((r) => ({ ...r, moves: 0 })).map(finalizeRow);
  const tcRows = [...byTimeControl.values()]
    .map(finalizeRow)
    .sort((a, b) => b.games - a.games);

  if (games.length === 0 && profile) {
    const gamesAnalyzed = profile.gamesAnalyzed;
    const fromProfile = (
      data: Array<{ key: string; label: string; blunders?: number }>,
    ): BlunderRateRow[] =>
      data.map((d) => ({
        key: d.key,
        label: d.label,
        games: gamesAnalyzed,
        moves: 0,
        blunders: d.blunders ?? 0,
        blundersPer100Moves: null,
        blundersPerGame: gamesAnalyzed > 0 ? round2((d.blunders ?? 0) / gamesAnalyzed) : null,
      }));
    return {
      byPhase: fromProfile(profile.byPhase),
      byColour: fromProfile(profile.byColor),
      byTimeControl: profile.byTimeClass.map((tc) => ({
        key: tc.timeClass,
        label: tc.label,
        games: tc.games,
        moves: 0,
        blunders: Math.round(tc.blundersPerGame * tc.games),
        blundersPer100Moves: null,
        blundersPerGame: tc.games > 0 ? round2(tc.blundersPerGame) : null,
      })),
      overallBlundersPerGame: gamesAnalyzed > 0 ? round2(profile.blundersPerGame) : null,
    };
  }

  return {
    byPhase: phaseRows,
    byColour: colourRows,
    byTimeControl: tcRows,
    overallBlundersPerGame: totalGames > 0 ? round2(totalBlunders / totalGames) : null,
  };
}

/**
 * Share of the player's moves played under time pressure (0–1).
 * Prefers per-game counters; falls back to the aggregated profile.
 */
export function computeTimePressureShare(
  games: GameAnalysisResult[],
  profile?: ProfileAnalytics | null,
): number | null {
  let pressure = 0;
  let total = 0;
  let sawCounters = false;
  for (const game of games) {
    if (isFiniteNumber(game.timePressureMoves) && isFiniteNumber(game.analyzedMoves)) {
      sawCounters = true;
      pressure += game.timePressureMoves as number;
      total += game.analyzedMoves;
    }
  }
  if (sawCounters && total > 0) return round2(pressure / total);
  if (profile) {
    const p = profile.timePressure;
    const denom = p.pressureMoves + p.normalMoves;
    if (denom > 0) return round2(p.pressureMoves / denom);
  }
  return null;
}

/** Worst (highest blunder-rate) row with a meaningful sample, or null. */
export function worstBlunderRow(rows: BlunderRateRow[], minGames = 5): BlunderRateRow | null {
  const eligible = rows.filter(
    (r) => r.games >= minGames && r.blundersPerGame !== null && (r.blundersPerGame as number) > 0,
  );
  if (eligible.length === 0) return null;
  return [...eligible].sort(
    (a, b) => (b.blundersPerGame as number) - (a.blundersPerGame as number),
  )[0];
}

/**
 * Main entry point. Returns 'not_enough_data' (aim null) when there is no
 * usable rating and fewer than AIM_MIN_GAMES_FOR_ESTIMATE analysed games.
 */
export function estimateRatingAim(input: AimEstimatorInput): AimEstimate {
  const games = input.games ?? [];
  const snapshots = input.snapshots ?? [];
  const horizonWeeks = clamp(Math.round(input.horizonWeeks ?? 10), 8, 12);

  const { rating: currentRating, timeClass } = estimateCurrentRating(input);
  const trend = computeRatingTrend(snapshots, timeClass);
  const rates = computeBlunderRates(games, input.profile ?? null);
  const timePressureShare = computeTimePressureShare(games, input.profile ?? null);

  const notEnough = (explanation: string): AimEstimate => ({
    status: 'not_enough_data',
    timeClass,
    currentRating,
    trend,
    blunderRateByPhase: rates.byPhase,
    blunderRateByColour: rates.byColour,
    blunderRateByTimeControl: rates.byTimeControl,
    overallBlundersPerGame: rates.overallBlundersPerGame,
    timePressureShare,
    aimRating: null,
    aimDelta: null,
    horizonWeeks,
    confidence: 'low',
    reasons: [],
    explanation,
  });

  if (currentRating === null && games.length < AIM_MIN_GAMES_FOR_ESTIMATE) {
    return notEnough(
      'Not enough data yet — analyse at least 10 games (or connect Chess.com ratings) before setting a rating aim.',
    );
  }
  if (currentRating === null) {
    return notEnough(
      'No Chess.com rating was found in your snapshots or analysed games, so no aim can be set yet.',
    );
  }

  const gamesPerWeek = trend.gamesPerWeek > 0
    ? trend.gamesPerWeek
    : games.length > 0
      ? round1(games.length / 4)
      : 0;
  const volumeFactor = gamesPerWeek >= 5 ? 1 : gamesPerWeek >= 2 ? 0.7 : 0.4;
  const overallBpg = rates.overallBlundersPerGame ?? input.profile?.blundersPerGame ?? null;
  const blunderFactor = overallBpg === null ? 0.7 : overallBpg < 0.5 ? 1 : overallBpg < 1 ? 0.8 : 0.6;

  // Project the observed trend over the horizon, then temper it by how much
  // the player actually plays and how error-prone their games are. A flat or
  // negative trend still earns a small positive aim: the aim is a target to
  // work towards by fixing the one focus leak, not a forecast.
  const months = horizonWeeks / (365.25 / 12 / 7);
  const projected = trend.perMonth !== null ? trend.perMonth * months : 0;
  const rawDelta = projected * volumeFactor * blunderFactor + 25;
  const aimDelta = clamp(Math.round(rawDelta / 5) * 5, 25, 150);
  const aimRating = currentRating + aimDelta;

  const reasons: string[] = [];
  if (trend.perMonth !== null && trend.snapshotsUsed >= AIM_MIN_RATED_SNAPSHOTS) {
    reasons.push(
      trend.perMonth >= 5
        ? `Your rating has been climbing about ${trend.perMonth > 0 ? '+' : ''}${trend.perMonth} points per month over ${trend.daysSpanned} days.`
        : trend.perMonth <= -5
          ? `Your rating has been drifting about ${trend.perMonth} points per month, so the aim assumes you first stabilise it by fixing your one focus leak.`
          : 'Your rating has been roughly flat recently, so the aim is modest and built on cutting errors rather than on past gains.',
    );
  } else {
    reasons.push('No clear rating trend yet, so the aim is based on your current rating and error rate alone.');
  }
  if (gamesPerWeek > 0) {
    reasons.push(
      gamesPerWeek >= 5
        ? `You play about ${gamesPerWeek} games a week, which is enough volume for rating gains to show.`
        : `You play about ${gamesPerWeek} games a week, so the aim stays modest — more games would make it more achievable.`,
    );
  }
  const worstPhase = worstBlunderRow(rates.byPhase);
  const worstTc = worstBlunderRow(rates.byTimeControl);
  if (worstPhase && worstPhase.blundersPerGame !== null) {
    reasons.push(
      `Your weakest phase is the ${worstPhase.label.toLowerCase()} (${worstPhase.blundersPerGame} blunders per game) — fixing that one leak is what makes this aim realistic.`,
    );
  } else if (worstTc && worstTc.blundersPerGame !== null) {
    reasons.push(
      `Your weakest time control is ${worstTc.label} (${worstTc.blundersPerGame} blunders per game) — fixing that one leak is what makes this aim realistic.`,
    );
  } else if (overallBpg !== null) {
    reasons.push(`You average ${overallBpg} blunders per game; bringing that down is the main lever for this aim.`);
  }
  if (timePressureShare !== null && timePressureShare >= 0.15) {
    reasons.push(
      `${Math.round(timePressureShare * 100)}% of your moves are played under time pressure, so clock discipline is part of reaching this aim.`,
    );
  }

  const confidence: AimConfidence =
    trend.snapshotsUsed >= 4 && games.length >= 50
      ? 'high'
      : trend.snapshotsUsed >= AIM_MIN_RATED_SNAPSHOTS && games.length >= AIM_MIN_GAMES_FOR_ESTIMATE
        ? 'medium'
        : 'low';

  return {
    status: 'ok',
    timeClass,
    currentRating,
    trend,
    blunderRateByPhase: rates.byPhase,
    blunderRateByColour: rates.byColour,
    blunderRateByTimeControl: rates.byTimeControl,
    overallBlundersPerGame: rates.overallBlundersPerGame,
    timePressureShare,
    aimRating,
    aimDelta,
    horizonWeeks,
    confidence,
    reasons: reasons.slice(0, 3),
    explanation:
      `A realistic aim for the next ${horizonWeeks} weeks is ${aimRating} (from ${currentRating}, +${aimDelta}). ` +
      `This is a planning target, not a guarantee: it assumes you keep playing and work on your one focus leak. ` +
      `If your trend or volume changes, the aim should be re-checked.`,
  };
}
