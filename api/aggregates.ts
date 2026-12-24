/**
 * Recompute the stored aggregates + compact player profile for one user
 * from their Supabase games + analyses. Used by the Chess.com cron and by
 * the coach path (via api/playerProfile.ts).
 *
 * Schema (supabase/migrations/001_game_store.sql): games are stored in
 * columns (`played_at`, `user_rating`, `user_color`, `opening`, ...),
 * analyses as extracted columns (`blunders`, `mistakes`, `missed_wins`,
 * `key_moments`, `evals`) — NOT as a full GameAnalysisResult JSON blob.
 * Aggregates are stored in columns too (`rating_current`, `rating_trend`,
 * `aim_rating`, `openings`, `top_leaks`, `time_pressure`,
 * `missed_win_rate`, `games_analysed`, `version`); the compact coach
 * profile is the `profile` JSONB column of `player_profiles`.
 *
 * Reuses the existing pure logic server-side — no re-analysis, no new math:
 * - Rating aim / trend: `estimateRatingAim` from
 *   src/services/aimEstimator.ts. That module imports only types, so it
 *   runs unchanged in a serverless function. Its trend is fitted over
 *   ProgressSnapshots; Supabase stores no snapshots, so monthly snapshots
 *   are synthesised below from the games themselves (latest player rating
 *   per month per time class + cumulative game count). With fewer than 2
 *   rated months the trend is null and the aim falls back to rating +
 *   error rate, exactly as the estimator does. Per-game summaries fed to
 *   the estimator are rebuilt from the stored columns (flagged moves from
 *   `key_moments`, ratings/results/openings from the games rows).
 * - Opening stats: `computeOpeningStats` from
 *   src/services/openingsService.ts (type-only imports, pure).
 * - Repertoire advice: `adviseRepertoire` / `lineStatFromOpeningRow` from
 *   src/services/repertoireAdvisor.ts (pure).
 *
 * Limits imposed by the stored columns (documented, not worked around):
 * - Time-pressure share cannot be computed: the analyses table stores no
 *   time-pressure move counters, so `timePressureShare` is null and the
 *   stored `time_pressure` JSONB records that. (If the schema later gains
 *   the counter, wire it here.)
 * - Top leaks are by opening line (most flagged moves per game, min 3
 *   games): per-move theme tags and game phases are not stored, so leaks
 *   cannot be split by theme or phase server-side.
 * - No mistake/blunder breakdown stats are added beyond the counts the
 *   coach already computes (blunders/mistakes/missed wins per game);
 *   the aggregates keep only rating/aim, repertoire scores, top 3 leaks,
 *   time-pressure share, missed-win rate, and games analysed.
 */
import { sbGet, sbUpsert } from './supabaseAdmin.ts';
import { estimateRatingAim } from '../src/services/aimEstimator.ts';
import { computeOpeningStats } from '../src/services/openingsService.ts';
import {
  adviseRepertoire,
  lineStatFromOpeningRow,
} from '../src/services/repertoireAdvisor.ts';
import type {
  GameAnalysisResult,
  ProgressSnapshot,
  StoredGameHeader,
} from '../src/types/chess.ts';

const PAGE_SIZE = 1000;
const MAX_PAGES = 20; // 20,000 rows ceiling per recompute; 8,500+ games fit.

export interface TopLeak {
  label: string;
  games: number;
  count: number;
  ratePerGame: number;
}

export interface AggregatesData {
  version: number;
  computedAt: string;
  gamesTotal: number;
  gamesAnalysed: number;
  timeClass: string | null;
  currentRating: number | null;
  aimRating: number | null;
  aimDelta: number | null;
  horizonWeeks: number;
  confidence: 'low' | 'medium' | 'high';
  aimReasons: string[];
  ratingTrendPerMonth: number | null;
  gamesPerWeek: number;
  timePressureShare: number | null;
  missedWinRate: number | null;
  missedWins: number;
  overallBlundersPerGame: number | null;
  topLeaks: TopLeak[];
  openingStats: Array<{
    opening: string;
    ecoCode: string;
    color: string;
    games: number;
    scorePct: number;
    avgEvalAfter10Pawns: number | null;
  }>;
  repertoire: ReturnType<typeof adviseRepertoire>;
}

export interface PlayerProfileData {
  userId: string;
  username: string | null;
  updatedAt: string;
  rating: number | null;
  timeClass: string | null;
  aimRating: number | null;
  aimDelta: number | null;
  horizonWeeks: number;
  confidence: 'low' | 'medium' | 'high';
  reasons: string[];
  repertoire: AggregatesData['repertoire'];
  topLeaks: TopLeak[];
  timePressureShare: number | null;
  missedWinRate: number | null;
  gamesAnalysed: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function epochSec(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.floor(v);
  if (typeof v === 'string' && v) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return 0;
}

async function fetchAllRows(
  table: string,
  uid: string,
  order: string,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const query =
      `user_id=eq.${encodeURIComponent(uid)}` +
      `&select=*&order=${order}&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`;
    const rows = await sbGet(table, query);
    out.push(...rows);
    if (rows.length < PAGE_SIZE) break;
  }
  return out;
}

interface GameRowView {
  id: string;
  endTime: number;
  timeClass: string;
  playerColor: 'white' | 'black';
  playerRating: number;
  opponent: string;
  opponentRating: number;
  result: 'win' | 'loss' | 'draw';
  opening: string;
  ecoCode: string;
  username: string;
}

function gameRowToView(row: Record<string, unknown>): GameRowView | null {
  const id = typeof row.id === 'string' ? row.id : '';
  if (!id) return null;
  const color = row.user_color === 'black' ? 'black' : 'white';
  const result = row.result === 'win' || row.result === 'loss' ? row.result : 'draw';
  return {
    id,
    endTime: epochSec(row.played_at),
    timeClass: typeof row.time_class === 'string' ? row.time_class : 'rapid',
    playerColor: color,
    playerRating: typeof row.user_rating === 'number' ? row.user_rating : 0,
    opponent: typeof row.opponent === 'string' ? row.opponent : '',
    opponentRating: typeof row.opponent_rating === 'number' ? row.opponent_rating : 0,
    result,
    opening: typeof row.opening === 'string' ? row.opening : '',
    ecoCode: typeof row.opening_eco === 'string' ? row.opening_eco : '',
    username:
      color === 'white'
        ? (typeof row.white_username === 'string' ? row.white_username : '')
        : (typeof row.black_username === 'string' ? row.black_username : ''),
  };
}

function gameViewToHeader(view: GameRowView): StoredGameHeader {
  return {
    gameId: view.id,
    username: view.username,
    url: '',
    date: view.endTime > 0 ? new Date(view.endTime * 1000).toISOString().slice(0, 10) : '',
    endTime: view.endTime,
    timeClass: view.timeClass,
    playerColor: view.playerColor,
    playerRating: view.playerRating,
    opponent: view.opponent,
    opponentRating: view.opponentRating,
    result: view.result,
    opening: view.opening,
    ecoCode: view.ecoCode,
    pgn: '',
    storedAt: 0,
  } as StoredGameHeader;
}

interface KeyMoment {
  ply?: unknown;
  san?: unknown;
  eval_before?: unknown;
  eval_after?: unknown;
  label?: unknown;
}

/** Rebuild a partial GameAnalysisResult from a stored analysis row + its game. */
function analysisRowToSummary(
  row: Record<string, unknown>,
  game: GameRowView,
): GameAnalysisResult {
  const keyMoments = Array.isArray(row.key_moments)
    ? (row.key_moments as KeyMoment[])
    : [];
  const flaggedMoves = keyMoments.map((km) => {
    const ply = typeof km.ply === 'number' ? km.ply : 0;
    const evalBeforeCp = typeof km.eval_before === 'number' ? km.eval_before : 0;
    const evalAfterCp = typeof km.eval_after === 'number' ? km.eval_after : 0;
    const classification =
      km.label === 'blunder' || km.label === 'mistake' || km.label === 'miss'
        ? (km.label as 'blunder' | 'mistake' | 'miss')
        : 'mistake';
    return {
      gameId: game.id,
      gameUrl: '',
      gameDate: '',
      endTime: game.endTime,
      timeClass: game.timeClass,
      opponent: game.opponent,
      opponentRating: game.opponentRating,
      playerRating: game.playerRating,
      playerColor: game.playerColor,
      result: game.result,
      opening: game.opening,
      moveNumber: Math.floor(ply / 2) + 1,
      ply,
      fenBefore: '',
      fenAfter: '',
      playedMoveSan: typeof km.san === 'string' ? km.san : '',
      playedMoveUci: '',
      playedFrom: '',
      playedTo: '',
      bestMoveSan: '',
      bestMoveUci: '',
      bestFrom: '',
      bestTo: '',
      pvUci: [],
      evalBeforeCp,
      evalAfterCp,
      evalDrop: evalBeforeCp - evalAfterCp,
      classification,
    };
  });
  const analysedAt =
    typeof row.analysed_at === 'string' ? Date.parse(row.analysed_at) : NaN;
  return {
    gameId: game.id,
    username: game.username,
    url: '',
    date: '',
    endTime: game.endTime,
    timeClass: game.timeClass,
    playerColor: game.playerColor,
    playerRating: game.playerRating,
    opponent: game.opponent,
    opponentRating: game.opponentRating,
    result: game.result,
    opening: game.opening,
    ecoCode: game.ecoCode || undefined,
    depth: 12,
    totalPlayerMoves: 0,
    analyzedMoves: 0,
    skippedMoves: 0,
    flaggedMoves: flaggedMoves as unknown as GameAnalysisResult['flaggedMoves'],
    analyzedAt: Number.isFinite(analysedAt) ? analysedAt : Date.now(),
  };
}

/**
 * Monthly snapshots synthesised from games, so the aim estimator's
 * least-squares rating trend has something to fit. One snapshot per
 * calendar month: the latest player rating seen that month (per time
 * class) and the cumulative game count.
 */
function buildSnapshotsFromGames(games: GameRowView[]): ProgressSnapshot[] {
  const ordered = [...games]
    .filter((g) => g.endTime > 0 && g.playerRating > 0)
    .sort((a, b) => a.endTime - b.endTime);
  const byMonth = new Map<string, { lastRating: Record<string, number>; lastEndTime: number; count: number }>();
  let cumulative = 0;
  for (const game of ordered) {
    cumulative += 1;
    const d = new Date(game.endTime * 1000);
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const tc = (game.timeClass || 'rapid').toLowerCase();
    const entry = byMonth.get(key) ?? { lastRating: {}, lastEndTime: 0, count: 0 };
    entry.lastRating[tc] = game.playerRating;
    entry.lastEndTime = game.endTime;
    entry.count = cumulative;
    byMonth.set(key, entry);
  }
  return [...byMonth.entries()].map(([month, entry]) => ({
    id: `supabase-${month}`,
    date: `${month}-01`,
    timestamp: entry.lastEndTime * 1000,
    gamesCount: entry.count,
    mistakesPerGame: 0,
    blundersPerGame: 0,
    themeCounts: {},
    ratings: entry.lastRating,
  }));
}

/** Top 3 leaks by opening line: most flagged moves per game (min 3 games). */
function computeTopLeaks(
  analyses: GameAnalysisResult[],
): TopLeak[] {
  const byOpening = new Map<string, { games: number; flagged: number }>();
  for (const game of analyses) {
    const key = game.opening || 'Standard Game';
    const entry = byOpening.get(key) ?? { games: 0, flagged: 0 };
    entry.games += 1;
    entry.flagged += game.flaggedMoves.length;
    byOpening.set(key, entry);
  }
  return [...byOpening.entries()]
    .filter(([, v]) => v.games >= 3 && v.flagged > 0)
    .sort((a, b) => b[1].flagged / b[1].games - a[1].flagged / a[1].games)
    .slice(0, 3)
    .map(([label, v]) => ({
      label,
      games: v.games,
      count: v.flagged,
      ratePerGame: round2(v.flagged / v.games),
    }));
}

function buildPlayerProfile(
  uid: string,
  username: string | null,
  agg: AggregatesData,
): PlayerProfileData {
  return {
    userId: uid,
    username,
    updatedAt: agg.computedAt,
    rating: agg.currentRating,
    timeClass: agg.timeClass,
    aimRating: agg.aimRating,
    aimDelta: agg.aimDelta,
    horizonWeeks: agg.horizonWeeks,
    confidence: agg.confidence,
    reasons: agg.aimReasons,
    repertoire: agg.repertoire,
    topLeaks: agg.topLeaks,
    timePressureShare: agg.timePressureShare,
    missedWinRate: agg.missedWinRate,
    gamesAnalysed: agg.gamesAnalysed,
  };
}

/**
 * Recompute aggregates + player profile for `uid` from Supabase and store
 * both rows. Returns the aggregates data and the compact player profile.
 */
export async function recomputeAggregates(uid: string): Promise<{
  aggregates: AggregatesData;
  profile: PlayerProfileData;
}> {
  const [gameRows, analysisRows, existingAgg] = await Promise.all([
    fetchAllRows('games', uid, 'played_at.desc'),
    fetchAllRows('analyses', uid, 'updated_at.desc'),
    sbGet(
      'aggregates',
      `user_id=eq.${encodeURIComponent(uid)}&select=version&limit=1`,
    ),
  ]);

  const gameViews = gameRows
    .map(gameRowToView)
    .filter((v): v is GameRowView => v !== null);
  const gamesById = new Map(gameViews.map((v) => [v.id, v]));
  const gamesTotal = gameViews.length;
  const headers = gameViews.map(gameViewToHeader);

  const analyses: GameAnalysisResult[] = [];
  let totalBlunders = 0;
  let totalMissedWins = 0;
  for (const row of analysisRows) {
    if (typeof row.game_id !== 'string') continue;
    const game = gamesById.get(row.game_id);
    if (!game) continue;
    analyses.push(analysisRowToSummary(row, game));
    totalBlunders += typeof row.blunders === 'number' ? row.blunders : 0;
    totalMissedWins += typeof row.missed_wins === 'number' ? row.missed_wins : 0;
  }
  const gamesAnalysed = analyses.length;

  // Most frequent username across the user's games — the cron reads this
  // back (via the player profile) to resolve the Chess.com username.
  const usernameCounts = new Map<string, number>();
  for (const view of gameViews) {
    if (view.username) {
      usernameCounts.set(view.username, (usernameCounts.get(view.username) ?? 0) + 1);
    }
  }
  const username =
    [...usernameCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;

  // Rating aim + trend (estimator reuses its own snapshot trend logic).
  const snapshots = buildSnapshotsFromGames(gameViews);
  const latestRatings: Record<string, number> = {};
  for (const snap of [...snapshots].reverse()) {
    for (const [tc, rating] of Object.entries(snap.ratings)) {
      if (latestRatings[tc] === undefined) latestRatings[tc] = rating;
    }
  }
  const aim = estimateRatingAim({
    games: analyses,
    snapshots,
    ratings: Object.keys(latestRatings).length > 0 ? latestRatings : null,
  });

  // Opening stats + repertoire advice (analysed games + unanalysed archive).
  const openingRows = computeOpeningStats(analyses, headers);
  const repertoire = adviseRepertoire(
    {
      colour: 'white',
      lines: openingRows
        .filter((r) => r.color === 'white')
        .map((r) => lineStatFromOpeningRow({ ...r, scorePct: r.winRate })),
    },
    {
      colour: 'black',
      lines: openingRows
        .filter((r) => r.color === 'black')
        .map((r) => lineStatFromOpeningRow({ ...r, scorePct: r.winRate })),
    },
    { dominantTimeClass: aim.timeClass ?? undefined },
  );

  const prevVersion =
    existingAgg.length > 0 && typeof existingAgg[0].version === 'number'
      ? existingAgg[0].version
      : 0;
  const computedAt = new Date().toISOString();
  // Blunder rate from the stored counts (authoritative), not from the
  // rebuilt flagged-move lists, which only carry key moments.
  const overallBlundersPerGame =
    gamesAnalysed > 0 ? round2(totalBlunders / gamesAnalysed) : null;

  const aggregates: AggregatesData = {
    version: prevVersion + 1,
    computedAt,
    gamesTotal,
    gamesAnalysed,
    timeClass: aim.timeClass,
    currentRating: aim.currentRating,
    aimRating: aim.aimRating,
    aimDelta: aim.aimDelta,
    horizonWeeks: aim.horizonWeeks,
    confidence: aim.confidence,
    aimReasons: aim.reasons,
    ratingTrendPerMonth: aim.trend.perMonth,
    gamesPerWeek: aim.trend.gamesPerWeek,
    // Not stored in the analyses table (no time-pressure counters), so null.
    timePressureShare: null,
    missedWinRate: gamesAnalysed > 0 ? round2(totalMissedWins / gamesAnalysed) : null,
    missedWins: totalMissedWins,
    overallBlundersPerGame,
    topLeaks: computeTopLeaks(analyses),
    openingStats: openingRows.slice(0, 20).map((r) => ({
      opening: r.opening,
      ecoCode: r.ecoCode,
      color: r.color,
      games: r.games,
      scorePct: r.winRate,
      avgEvalAfter10Pawns: r.avgEvalAfter10Pawns,
    })),
    repertoire,
  };
  const profile = buildPlayerProfile(uid, username, aggregates);

  await sbUpsert(
    'aggregates',
    [
      {
        user_id: uid,
        version: aggregates.version,
        rating_current: aggregates.currentRating,
        rating_trend: {
          perMonth: aggregates.ratingTrendPerMonth,
          per100Games: aim.trend.per100Games,
          gamesPerWeek: aggregates.gamesPerWeek,
          snapshotsUsed: aim.trend.snapshotsUsed,
          daysSpanned: aim.trend.daysSpanned,
        },
        aim_rating: aggregates.aimRating,
        aim_horizon_weeks: aggregates.horizonWeeks,
        openings: aggregates.openingStats,
        top_leaks: aggregates.topLeaks,
        time_pressure: { share: aggregates.timePressureShare },
        missed_win_rate: aggregates.missedWinRate,
        games_analysed: aggregates.gamesAnalysed,
        updated_at: computedAt,
      },
    ],
    'user_id',
  );
  await sbUpsert(
    'player_profiles',
    [{ user_id: uid, profile, updated_at: computedAt }],
    'user_id',
  );

  return { aggregates, profile };
}
