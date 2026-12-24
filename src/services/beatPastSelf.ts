import type { GameAnalysisResult, GamePhase } from '../types/chess.ts';

/**
 * Slice C — "Beat your past self".
 *
 * Pure comparison of the user's play now vs ~3 months ago, computed only
 * from already-analysed games (GameAnalysisResult). No re-analysis, no
 * Gemini, no new data loading.
 *
 * Windows (relative to "now", overridable for tests):
 * - Recent ("now"):   games finished in the last 30 days.
 * - Baseline ("then"): games finished 90–120 days ago.
 * The 30–90 day gap between the windows keeps the two samples independent
 * instead of comparing overlapping stretches of the same form.
 *
 * Grouping: same opening AND same colour (e.g. "Sicilian Defense" as White
 * is a different repertoire line from the same opening as Black), matching
 * the `${playerColor}::${opening}` key used by openingsService.
 *
 * Metrics per window, per opening:
 * - blunders per game (primary: fewer is better)
 * - flagged moves per game (mistakes + blunders; same direction)
 * - win rate (higher is better)
 * - dominant blunder phase (opening / middlegame / endgame) — the
 *   "same mistake/leak type" dimension, taken from flaggedMoves'
 *   gamePhase, which is stored on every analysed game. Theme-level leaks
 *   need tags/explanations, which ProfileTab does not receive, so phase
 *   is the leak-type comparison available here.
 *
 * Accuracy: NOT compared. Per-game accuracy is computed in Game Review
 * from full per-move evals (GameFullEvalRecord.whiteAccuracy /
 * blackAccuracy) and is not stored on GameAnalysisResult, so there is no
 * honest per-game accuracy number to compare from the data ProfileTab
 * receives. The window stats carry `accuracy: null` and the result
 * carries ACCURACY_UNAVAILABLE so a later slice can fill it in if full
 * evals are ever wired through — but this slice never invents one from
 * partial eval drops.
 *
 * Minimum sample: at least MIN_GAMES_PER_WINDOW (3) analysed games in
 * EACH window for an opening, otherwise that opening is not compared at
 * all. When no opening qualifies, the result is an explicit
 * not-enough-data state — never a comparison built on too few games.
 */

export const BEAT_PAST_SELF_RECENT_DAYS = 30;
export const BEAT_PAST_SELF_BASELINE_START_DAYS_AGO = 120;
export const BEAT_PAST_SELF_BASELINE_END_DAYS_AGO = 90;
export const BEAT_PAST_SELF_MIN_GAMES_PER_WINDOW = 3;
/** Max rows shown, so a large repertoire stays a readable panel. */
export const BEAT_PAST_SELF_MAX_OPENINGS = 8;

/** Blunders/game must fall by at least this much to count as improvement. */
const BLUNDER_IMPROVEMENT_THRESHOLD = 0.2;
/** Win rate must rise by at least this many points to count on its own. */
const WIN_RATE_IMPROVEMENT_THRESHOLD = 10;

export const ACCURACY_UNAVAILABLE =
  'Per-game accuracy is calculated in Game Review from full per-move evals and is not stored with analysed games, so it cannot be compared here yet.';

export type BeatPastSelfVerdict = 'improved' | 'same' | 'worse';

export interface BeatPastSelfWindowStats {
  games: number;
  wins: number;
  draws: number;
  losses: number;
  blunders: number;
  flagged: number;
  blundersPerGame: number;
  flaggedPerGame: number;
  winRate: number;
  /** Most common gamePhase among this window's flagged moves, or null. */
  dominantPhase: GamePhase | null;
  /** Always null: per-game accuracy is not stored on analysed games. */
  accuracy: number | null;
}

export interface BeatPastSelfComparison {
  key: string;
  opening: string;
  playerColor: 'white' | 'black';
  then: BeatPastSelfWindowStats;
  now: BeatPastSelfWindowStats;
  /** now minus then; negative means fewer blunders per game (good). */
  blundersPerGameDelta: number;
  /** now minus then, in percentage points; positive is good. */
  winRateDelta: number;
  verdict: BeatPastSelfVerdict;
  verdictText: string;
}

export interface BeatPastSelfOverall {
  openingsCompared: number;
  improved: number;
  same: number;
  worse: number;
  then: BeatPastSelfWindowStats;
  now: BeatPastSelfWindowStats;
  blundersPerGameDelta: number;
  winRateDelta: number;
  summaryText: string;
}

export interface BeatPastSelfResult {
  hasEnoughData: boolean;
  comparisons: BeatPastSelfComparison[];
  overall: BeatPastSelfOverall | null;
  /** Analysed games landing in each window (all openings, before the per-opening minimum). */
  recentGames: number;
  baselineGames: number;
  /** Human-readable reason when hasEnoughData is false. */
  notEnoughDataReason: string | null;
  accuracyUnavailableReason: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function dominantPhaseOf(games: GameAnalysisResult[]): GamePhase | null {
  const counts = new Map<GamePhase, number>();
  for (const game of games) {
    for (const move of game.flaggedMoves) {
      const phase = move.gamePhase;
      if (!phase) continue;
      counts.set(phase, (counts.get(phase) ?? 0) + 1);
    }
  }
  let best: GamePhase | null = null;
  let bestCount = 0;
  for (const [phase, count] of counts) {
    if (count > bestCount) {
      best = phase;
      bestCount = count;
    }
  }
  return best;
}

function summarizeWindow(games: GameAnalysisResult[]): BeatPastSelfWindowStats {
  let wins = 0;
  let draws = 0;
  let losses = 0;
  let blunders = 0;
  let flagged = 0;
  for (const game of games) {
    if (game.result === 'win') wins += 1;
    else if (game.result === 'draw') draws += 1;
    else losses += 1;
    for (const move of game.flaggedMoves) {
      flagged += 1;
      if (move.classification === 'blunder') blunders += 1;
    }
  }
  const n = games.length;
  return {
    games: n,
    wins,
    draws,
    losses,
    blunders,
    flagged,
    blundersPerGame: n > 0 ? round2(blunders / n) : 0,
    flaggedPerGame: n > 0 ? round2(flagged / n) : 0,
    winRate: n > 0 ? Math.round((wins / n) * 100) : 0,
    dominantPhase: dominantPhaseOf(games),
    // Accuracy is not stored on analysed games; see module docstring.
    accuracy: null,
  };
}

function phaseLabel(phase: GamePhase | null): string {
  if (phase === 'opening') return 'opening';
  if (phase === 'middlegame') return 'middlegame';
  if (phase === 'endgame') return 'endgame';
  return 'no clear phase';
}

function verdictFor(blundersPerGameDelta: number, winRateDelta: number): BeatPastSelfVerdict {
  const blundersBetter = blundersPerGameDelta <= -BLUNDER_IMPROVEMENT_THRESHOLD;
  const blundersWorse = blundersPerGameDelta >= BLUNDER_IMPROVEMENT_THRESHOLD;
  const blundersNotWorse = blundersPerGameDelta < BLUNDER_IMPROVEMENT_THRESHOLD;
  const blundersNotBetter = blundersPerGameDelta > -BLUNDER_IMPROVEMENT_THRESHOLD;
  const winRateBetter = winRateDelta >= WIN_RATE_IMPROVEMENT_THRESHOLD;
  const winRateWorse = winRateDelta <= -WIN_RATE_IMPROVEMENT_THRESHOLD;

  if ((blundersBetter && !winRateWorse) || (winRateBetter && blundersNotWorse)) {
    return 'improved';
  }
  if ((blundersWorse && !winRateBetter) || (winRateWorse && blundersNotBetter)) {
    return 'worse';
  }
  return 'same';
}

function verdictTextFor(
  verdict: BeatPastSelfVerdict,
  blundersPerGameDelta: number,
  winRateDelta: number,
): string {
  const blunderBit =
    blundersPerGameDelta < 0
      ? `${Math.abs(blundersPerGameDelta).toFixed(2)} fewer blunders per game`
      : blundersPerGameDelta > 0
        ? `${blundersPerGameDelta.toFixed(2)} more blunders per game`
        : 'same blunders per game';
  const winBit =
    winRateDelta > 0
      ? `${winRateDelta} pts higher win rate`
      : winRateDelta < 0
        ? `${Math.abs(winRateDelta)} pts lower win rate`
        : 'same win rate';
  if (verdict === 'improved') return `Improved — ${blunderBit}, ${winBit}.`;
  if (verdict === 'worse') return `Worse — ${blunderBit}, ${winBit}.`;
  return `About the same — ${blunderBit}, ${winBit}.`;
}

/**
 * Compare recent play (last 30 days) against play ~3 months ago
 * (90–120 days ago), per opening. Pure function of analysed games.
 */
export function computeBeatPastSelf(
  games: GameAnalysisResult[],
  nowMs: number = Date.now(),
): BeatPastSelfResult {
  const recentStart = nowMs - BEAT_PAST_SELF_RECENT_DAYS * DAY_MS;
  const baselineStart = nowMs - BEAT_PAST_SELF_BASELINE_START_DAYS_AGO * DAY_MS;
  const baselineEnd = nowMs - BEAT_PAST_SELF_BASELINE_END_DAYS_AGO * DAY_MS;

  const recentGames: GameAnalysisResult[] = [];
  const baselineGames: GameAnalysisResult[] = [];
  for (const game of games) {
    const endMs = game.endTime > 0 ? game.endTime * 1000 : 0;
    if (endMs <= 0) continue;
    if (endMs > recentStart && endMs <= nowMs) recentGames.push(game);
    else if (endMs > baselineStart && endMs <= baselineEnd) baselineGames.push(game);
  }

  const emptyResult = (reason: string): BeatPastSelfResult => ({
    hasEnoughData: false,
    comparisons: [],
    overall: null,
    recentGames: recentGames.length,
    baselineGames: baselineGames.length,
    notEnoughDataReason: reason,
    accuracyUnavailableReason: ACCURACY_UNAVAILABLE,
  });

  if (recentGames.length < BEAT_PAST_SELF_MIN_GAMES_PER_WINDOW) {
    return emptyResult(
      `Only ${recentGames.length} analysed ${recentGames.length === 1 ? 'game' : 'games'} in the last ${BEAT_PAST_SELF_RECENT_DAYS} days — analyse at least ${BEAT_PAST_SELF_MIN_GAMES_PER_WINDOW} recent games to compare against 3 months ago.`,
    );
  }
  if (baselineGames.length < BEAT_PAST_SELF_MIN_GAMES_PER_WINDOW) {
    return emptyResult(
      `Only ${baselineGames.length} analysed ${baselineGames.length === 1 ? 'game' : 'games'} from 90–120 days ago — analyse at least ${BEAT_PAST_SELF_MIN_GAMES_PER_WINDOW} games from that window to compare against your recent play.`,
    );
  }

  const group = (
    list: GameAnalysisResult[],
  ): Map<string, { opening: string; playerColor: 'white' | 'black'; games: GameAnalysisResult[] }> => {
    const map = new Map<string, { opening: string; playerColor: 'white' | 'black'; games: GameAnalysisResult[] }>();
    for (const game of list) {
      const opening = (game.opening || 'Standard Game').trim() || 'Standard Game';
      const key = `${game.playerColor}::${opening}`;
      const entry = map.get(key) ?? { opening, playerColor: game.playerColor, games: [] };
      entry.games.push(game);
      map.set(key, entry);
    }
    return map;
  };

  const recentByOpening = group(recentGames);
  const baselineByOpening = group(baselineGames);

  const comparisons: BeatPastSelfComparison[] = [];
  for (const [key, recent] of recentByOpening) {
    const baseline = baselineByOpening.get(key);
    if (!baseline) continue;
    if (
      recent.games.length < BEAT_PAST_SELF_MIN_GAMES_PER_WINDOW ||
      baseline.games.length < BEAT_PAST_SELF_MIN_GAMES_PER_WINDOW
    ) {
      continue;
    }
    const then = summarizeWindow(baseline.games);
    const now = summarizeWindow(recent.games);
    const blundersPerGameDelta = round2(now.blundersPerGame - then.blundersPerGame);
    const winRateDelta = now.winRate - then.winRate;
    const verdict = verdictFor(blundersPerGameDelta, winRateDelta);
    comparisons.push({
      key,
      opening: recent.opening,
      playerColor: recent.playerColor,
      then,
      now,
      blundersPerGameDelta,
      winRateDelta,
      verdict,
      verdictText: verdictTextFor(verdict, blundersPerGameDelta, winRateDelta),
    });
  }

  if (comparisons.length === 0) {
    return emptyResult(
      `No opening has at least ${BEAT_PAST_SELF_MIN_GAMES_PER_WINDOW} analysed games in both windows (${recentGames.length} recent, ${baselineGames.length} from 90–120 days ago). Analyse more games in the same openings to unlock the comparison.`,
    );
  }

  // Best improvement first, then most games — the openings you fixed most stand out.
  comparisons.sort((a, b) => {
    if (a.blundersPerGameDelta !== b.blundersPerGameDelta) {
      return a.blundersPerGameDelta - b.blundersPerGameDelta;
    }
    return b.now.games + b.then.games - (a.now.games + a.then.games);
  });
  const shown = comparisons.slice(0, BEAT_PAST_SELF_MAX_OPENINGS);

  // Overall line: same two windows, pooled across only the compared
  // openings, so the summary matches the rows shown.
  const overallThenGames = shown.flatMap((c) => {
    const entry = baselineByOpening.get(c.key);
    return entry ? entry.games : [];
  });
  const overallNowGames = shown.flatMap((c) => {
    const entry = recentByOpening.get(c.key);
    return entry ? entry.games : [];
  });
  const overallThen = summarizeWindow(overallThenGames);
  const overallNow = summarizeWindow(overallNowGames);
  const overallBlunderDelta = round2(overallNow.blundersPerGame - overallThen.blundersPerGame);
  const overallWinDelta = overallNow.winRate - overallThen.winRate;
  const improved = shown.filter((c) => c.verdict === 'improved').length;
  const worse = shown.filter((c) => c.verdict === 'worse').length;
  const same = shown.length - improved - worse;
  const overallVerdict = verdictFor(overallBlunderDelta, overallWinDelta);
  // Describe whichever metric actually moved; the verdict can be driven
  // by win rate alone (e.g. blunders flat but win rate down), so never
  // attribute it to blunders when the blunder delta is zero.
  const driverBits: string[] = [];
  if (overallBlunderDelta < 0) {
    driverBits.push(`${Math.abs(overallBlunderDelta).toFixed(2)} fewer blunders per game`);
  } else if (overallBlunderDelta > 0) {
    driverBits.push(`${overallBlunderDelta.toFixed(2)} more blunders per game`);
  }
  if (overallWinDelta > 0) {
    driverBits.push(`${overallWinDelta} pts higher win rate`);
  } else if (overallWinDelta < 0) {
    driverBits.push(`${Math.abs(overallWinDelta)} pts lower win rate`);
  }
  const driver = driverBits.length > 0 ? driverBits.join(' and ') : 'no change in blunders per game or win rate';
  const counts = `(${improved} improved, ${same} about the same, ${worse} worse)`;
  const openingsWord = shown.length === 1 ? 'opening' : 'openings';
  const summaryText =
    overallVerdict === 'improved'
      ? `You're beating your past self: ${driver} than 3 months ago across ${shown.length} ${openingsWord} ${counts}.`
      : overallVerdict === 'worse'
        ? `Your past self is ahead for now: ${driver} than 3 months ago across ${shown.length} ${openingsWord} ${counts}.`
        : `Holding steady vs 3 months ago across ${shown.length} ${openingsWord} ${counts} — ${driver}.`;

  return {
    hasEnoughData: true,
    comparisons: shown,
    overall: {
      openingsCompared: shown.length,
      improved,
      same,
      worse,
      then: overallThen,
      now: overallNow,
      blundersPerGameDelta: overallBlunderDelta,
      winRateDelta: overallWinDelta,
      summaryText,
    },
    recentGames: recentGames.length,
    baselineGames: baselineGames.length,
    notEnoughDataReason: null,
    accuracyUnavailableReason: ACCURACY_UNAVAILABLE,
  };
}

/** Plain-language label for a window's dominant blunder phase, for the panel. */
export function describePhaseShift(comparison: BeatPastSelfComparison): string | null {
  const thenPhase = comparison.then.dominantPhase;
  const nowPhase = comparison.now.dominantPhase;
  if (!thenPhase && !nowPhase) return null;
  if (thenPhase === nowPhase) {
    return `Most blunders still in the ${phaseLabel(nowPhase)}.`;
  }
  return `Most blunders moved from the ${phaseLabel(thenPhase)} to the ${phaseLabel(nowPhase)}.`;
}
