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
 *
 * Archive profile (`profile.archive`, added for the client summary
 * features — see `docs/supabase-game-store.md` for the full schema):
 * one extra object on the player profile, computed from the FULL library
 * (all games + all analyses, not just the analysed subset the estimator
 * uses). It covers per-time-class splits, win rate by colour, ALL opening
 * lines with >= 3 games, top 5 leaks with example games, tilt
 * (post-loss / post-win blunders, late-night play, UTC hours), winning-
 * position conversion, beat-past-self windows, recent-30-day form, and a
 * single weekly focus. Existing `AggregatesData` / `PlayerProfileData`
 * fields are unchanged — the archive is purely additive.
 *
 * Archive limits (same stored-column limits, restated for the archive):
 * - `conversion` is null: `analyses.evals` is always NULL in practice —
 *   `api/supabase.ts` writes `evals: null` on every row ("full per-ply
 *   evals stay local-only"), so no stored per-ply eval exists to test
 *   for a +300cp winning position. The conversion code below is written
 *   and documented, and runs only if a future writer ever populates
 *   `evals`; until then the field is honestly null, not estimated from
 *   `key_moments` (flagged moves only — a sparse, biased sample that
 *   cannot tell whether a game ever reached +300cp).
 * - `avgEvalAfter10Pawns` on every archive opening is null: the
 *   per-game `evalAfterMove10Cp` is not a stored column either, so
 *   `computeOpeningStats` has nothing to average. (Same `evals` gap.)
 * - `timePressure.share` stays null (no counters stored, as above).
 * - Leaks are opening-line only: `key_moments` carry no theme tags.
 * - Per-move FENs are not stored, so nothing here needs them.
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
    exampleGameIds: string[];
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
  /** Full-library summary for the client summary features; see docs/supabase-game-store.md. */
  archive: ArchiveData;
}

export interface ArchivePerTimeClass {
  games: number;
  gamesAnalysed: number;
  winRate: number | null;
  blundersPerGame: number | null;
  mistakesPerGame: number | null;
  missedWinsPerGame: number | null;
  currentRating: number | null;
}

export interface ArchiveOpening {
  opening: string;
  ecoCode: string;
  color: 'white' | 'black';
  games: number;
  scorePct: number;
  avgEvalAfter10Pawns: number | null;
  /**
   * Representative game ids for this line (most recent first, analysed
   * games first, at most 3). The repertoire trainer fetches one example
   * game's PGN on demand via the fetch-games proxy to quiz its moves —
   * the archive stores no move lists. Old stored profiles have no field;
   * the client treats a missing/empty list as "no fetchable example".
   */
  exampleGameIds: string[];
}

export interface ArchiveTopLeak {
  label: string;
  kind: 'opening';
  games: number;
  count: number;
  ratePerGame: number;
  exampleGameIds: string[];
}

export interface ArchiveWindow {
  label: string;
  games: number;
  winRate: number | null;
  blundersPerGame: number | null;
}

export interface ArchiveData {
  computedAt: string;
  gamesTotal: number;
  gamesAnalysed: number;
  currentRating: number | null;
  aimRating: number | null;
  aimDelta: number | null;
  horizonWeeks: number;
  confidence: 'low' | 'medium' | 'high';
  aimReasons: string[];
  ratingTrendPerMonth: number | null;
  gamesPerWeek: number;
  blundersPerGame: number | null;
  mistakesPerGame: number | null;
  missedWinsPerGame: number | null;
  perTimeClass: Record<string, ArchivePerTimeClass>;
  winRateByColour: {
    white: { games: number; winRate: number | null };
    black: { games: number; winRate: number | null };
  };
  openings: ArchiveOpening[];
  topLeaks: ArchiveTopLeak[];
  tilt: {
    afterLossBlundersPerGame: number | null;
    afterWinBlundersPerGame: number | null;
    lateNightWinRate: number | null;
    lateNightGames: number;
    lateNightBlundersPerGame: number | null;
  };
  /** Null while `analyses.evals` is unpopulated (see header comment). */
  conversion: {
    winningPositions: number;
    converted: number;
    drawn: number;
    lost: number;
    conversionRate: number | null;
  } | null;
  timePressure: { share: number | null };
  beatPastSelf: {
    recent: ArchiveWindow;
    older: ArchiveWindow;
    byOpening: Array<{
      opening: string;
      color: 'white' | 'black';
      gamesRecent: number;
      gamesOlder: number;
      recentBlundersPerGame: number | null;
      olderBlundersPerGame: number | null;
      recentWinRate: number | null;
      olderWinRate: number | null;
    }>;
  };
  recent30d: ArchiveWindow;
  weeklyFocus: { label: string; reason: string } | null;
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
  select: string,
): Promise<Array<Record<string, unknown>>> {
  const out: Array<Record<string, unknown>> = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const query =
      `user_id=eq.${encodeURIComponent(uid)}` +
      `&select=${encodeURIComponent(select)}&order=${order}&limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`;
    const rows = await sbGet(table, query);
    out.push(...rows);
    if (rows.length < PAGE_SIZE) break;
  }
  return out;
}

// Columns fetched per table: only what recomputeAggregates uses. `games.pgn`
// is kilobytes per row and is never needed here, so it is never selected.
const GAME_COLUMNS =
  'id,played_at,user_rating,user_color,result,time_class,opening,opening_eco,white_username,black_username,opponent,opponent_rating';
const ANALYSIS_COLUMNS =
  'game_id,blunders,mistakes,missed_wins,key_moments,evals,analysed_at';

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
      // ply is 1-based: move number is ceil(ply/2) — see
      // analysisRowToClient in api/supabase.ts.
      moveNumber: Math.floor((ply + 1) / 2),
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

/** Score percentage (0–100): wins + half a draw, or null with no games. */
function scorePctOf(wins: number, draws: number, games: number): number | null {
  return games > 0 ? round2(((wins + 0.5 * draws) / games) * 100) : null;
}

function meanOrNull(total: number, n: number): number | null {
  return n > 0 ? round2(total / n) : null;
}

interface AnalysisCounts {
  blunders: number;
  mistakes: number;
  missedWins: number;
  flagged: number;
}

/** Top 5 leaks by opening line, with up to 3 example games each (most flagged moves first). */
function computeArchiveTopLeaks(
  analyses: GameAnalysisResult[],
): ArchiveTopLeak[] {
  const byOpening = new Map<
    string,
    { games: number; flagged: number; perGame: Array<{ id: string; flagged: number; endTime: number }> }
  >();
  for (const game of analyses) {
    const key = game.opening || 'Standard Game';
    const entry = byOpening.get(key) ?? { games: 0, flagged: 0, perGame: [] };
    entry.games += 1;
    entry.flagged += game.flaggedMoves.length;
    entry.perGame.push({ id: game.gameId, flagged: game.flaggedMoves.length, endTime: game.endTime });
    byOpening.set(key, entry);
  }
  return [...byOpening.entries()]
    .filter(([, v]) => v.games >= 3 && v.flagged > 0)
    .sort((a, b) => b[1].flagged / b[1].games - a[1].flagged / a[1].games)
    .slice(0, 5)
    .map(([label, v]) => ({
      label,
      kind: 'opening' as const,
      games: v.games,
      count: v.flagged,
      ratePerGame: round2(v.flagged / v.games),
      exampleGameIds: [...v.perGame]
        .sort((a, b) => b.flagged - a.flagged || b.endTime - a.endTime)
        .slice(0, 3)
        .map((g) => g.id),
    }));
}

/**
 * Winning-position conversion from `analyses.evals`.
 *
 * CONVERSION RULE (exact): `evals[i]` is the centipawn eval after ply `i`
 * (0-based: index 0 is the position after White's 1st move) from the
 * MOVER's perspective — White to move on even indices, Black on odd
 * ones. The user's perspective at index `i` is therefore
 * `evals[i]` when the mover is the user, `-evals[i]` otherwise, i.e.
 * mover-is-user ⟺ `(i % 2 === 0) === (userColor === 'white')`. A game
 * counts as "reached a winning position" only if some user-perspective
 * eval exceeds +300cp; it is then converted / drawn / lost by result.
 *
 * In practice this returns null: the only writer (`api/supabase.ts`
 * `toAnalysisRow`) stores `evals: null` on every row — full per-ply
 * evals stay local-only — so no analysed game has a usable evals array.
 * It is NOT estimated from `key_moments`: those hold flagged moves only,
 * a sparse biased sample that cannot say whether a game ever reached
 * +300cp. If a future writer populates `evals` under the index
 * convention above, this computes for real.
 */
function computeConversion(
  analyses: GameAnalysisResult[],
  evalsByGameId: Map<string, number[] | null>,
): ArchiveData['conversion'] {
  let winningPositions = 0;
  let converted = 0;
  let drawn = 0;
  let lost = 0;
  let usable = 0;
  for (const game of analyses) {
    const evals = evalsByGameId.get(game.gameId);
    if (!evals || evals.length === 0) continue;
    usable += 1;
    const userIsWhite = game.playerColor === 'white';
    let reachedWinning = false;
    for (let i = 0; i < evals.length; i++) {
      const evalCp = evals[i];
      if (typeof evalCp !== 'number' || !Number.isFinite(evalCp)) continue;
      const moverIsUser = (i % 2 === 0) === userIsWhite;
      const userEvalCp = moverIsUser ? evalCp : -evalCp;
      if (userEvalCp > 300) {
        reachedWinning = true;
        break;
      }
    }
    if (!reachedWinning) continue;
    winningPositions += 1;
    if (game.result === 'win') converted += 1;
    else if (game.result === 'draw') drawn += 1;
    else lost += 1;
  }
  if (usable === 0) return null;
  return {
    winningPositions,
    converted,
    drawn,
    lost,
    conversionRate:
      winningPositions > 0 ? round2((converted / winningPositions) * 100) : null,
  };
}

/**
 * Representative game ids per opening line, keyed `${color}::${opening}`.
 * At most 3 per line, most recent first, analysed games first (their PGN
 * is what the repertoire trainer quizzes). Games with no played_at sort
 * last. Pure helper — shared by the archive `openings` and the aggregates
 * row's `openingStats` so both carry the same ids.
 */
function exampleGameIdsByOpening(
  games: GameRowView[],
  analysedIds: Set<string>,
): Map<string, string[]> {
  const ordered = [...games].sort((a, b) => {
    const aAn = analysedIds.has(a.id) ? 0 : 1;
    const bAn = analysedIds.has(b.id) ? 0 : 1;
    if (aAn !== bAn) return aAn - bAn;
    return b.endTime - a.endTime;
  });
  const out = new Map<string, string[]>();
  for (const g of ordered) {
    const key = `${g.playerColor}::${g.opening || 'Standard Game'}`;
    const list = out.get(key) ?? [];
    if (list.length >= 3) continue;
    list.push(g.id);
    out.set(key, list);
  }
  return out;
}

function buildArchive(args: {
  computedAt: string;
  games: GameRowView[];
  analyses: GameAnalysisResult[];
  countsByGameId: Map<string, AnalysisCounts>;
  evalsByGameId: Map<string, number[] | null>;
  openingRows: ReturnType<typeof computeOpeningStats>;
  aim: ReturnType<typeof estimateRatingAim>;
  totals: { blunders: number; mistakes: number; missedWins: number };
}): ArchiveData {
  const { computedAt, games, analyses, countsByGameId, evalsByGameId, openingRows, aim, totals } = args;
  const gamesTotal = games.length;
  const gamesAnalysed = analyses.length;
  const analysedIds = new Set(analyses.map((a) => a.gameId));

  const winLossDraw = (list: GameRowView[]) => {
    let wins = 0;
    let draws = 0;
    for (const g of list) {
      if (g.result === 'win') wins += 1;
      else if (g.result === 'draw') draws += 1;
    }
    return { wins, draws };
  };
  const analysedTotals = (list: GameRowView[]) => {
    let n = 0;
    let blunders = 0;
    let mistakes = 0;
    let missedWins = 0;
    for (const g of list) {
      const c = countsByGameId.get(g.id);
      if (!c) continue;
      n += 1;
      blunders += c.blunders;
      mistakes += c.mistakes;
      missedWins += c.missedWins;
    }
    return { n, blunders, mistakes, missedWins };
  };

  // Per time class (all games for games/winRate/currentRating; analysed
  // games only for the per-game error rates).
  const perTimeClass: Record<string, ArchivePerTimeClass> = {};
  const byTimeClass = new Map<string, GameRowView[]>();
  for (const g of games) {
    const tc = (g.timeClass || 'rapid').toLowerCase();
    const list = byTimeClass.get(tc) ?? [];
    list.push(g);
    byTimeClass.set(tc, list);
  }
  for (const [tc, list] of byTimeClass) {
    const { wins, draws } = winLossDraw(list);
    const at = analysedTotals(list);
    const latestRated = [...list]
      .filter((g) => g.endTime > 0 && g.playerRating > 0)
      .sort((a, b) => b.endTime - a.endTime)[0];
    perTimeClass[tc] = {
      games: list.length,
      gamesAnalysed: at.n,
      winRate: scorePctOf(wins, draws, list.length),
      blundersPerGame: meanOrNull(at.blunders, at.n),
      mistakesPerGame: meanOrNull(at.mistakes, at.n),
      missedWinsPerGame: meanOrNull(at.missedWins, at.n),
      currentRating: latestRated ? latestRated.playerRating : null,
    };
  }

  // Win rate by colour (score %: draws count as half).
  const winRateByColour = {
    white: { games: 0, winRate: null as number | null },
    black: { games: 0, winRate: null as number | null },
  };
  for (const color of ['white', 'black'] as const) {
    const list = games.filter((g) => g.playerColor === color);
    const { wins, draws } = winLossDraw(list);
    winRateByColour[color] = { games: list.length, winRate: scorePctOf(wins, draws, list.length) };
  }

  // All opening lines with >= 3 games (reuses computeOpeningStats, which
  // already merges analysed games with the unanalysed archive).
  // avgEvalAfter10Pawns is null for every line today: the per-game
  // evalAfterMove10Cp is not a stored column, so there is nothing to
  // average (same evals gap as `conversion`).
  const exampleIds = exampleGameIdsByOpening(games, analysedIds);
  const openings: ArchiveOpening[] = openingRows
    .filter((r) => r.games >= 3)
    .map((r) => ({
      opening: r.opening,
      ecoCode: r.ecoCode,
      color: r.color,
      games: r.games,
      scorePct: r.winRate,
      avgEvalAfter10Pawns: r.avgEvalAfter10Pawns,
      exampleGameIds: exampleIds.get(`${r.color}::${r.opening}`) ?? [],
    }));

  // Tilt: games ordered by played_at. "After loss/win" = the blunder rate
  // of the game immediately following a loss vs following a win.
  // Games with no played_at cannot be ordered and are skipped here.
  const ordered = [...games].filter((g) => g.endTime > 0).sort((a, b) => a.endTime - b.endTime);
  let afterLossBlunders = 0;
  let afterLossGames = 0;
  let afterWinBlunders = 0;
  let afterWinGames = 0;
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1];
    const curr = countsByGameId.get(ordered[i].id);
    if (!curr) continue;
    if (prev.result === 'loss') {
      afterLossBlunders += curr.blunders;
      afterLossGames += 1;
    } else if (prev.result === 'win') {
      afterWinBlunders += curr.blunders;
      afterWinGames += 1;
    }
  }
  // Late night = played_at hour 22:00–04:59 UTC (played_at is stored as
  // timestamptz; the hour is read in UTC so the window is the same for
  // every reader regardless of local timezone).
  const lateNight = games.filter((g) => {
    if (g.endTime <= 0) return false;
    const hour = new Date(g.endTime * 1000).getUTCHours();
    return hour >= 22 || hour < 5;
  });
  const lateNightAnalysed = analysedTotals(lateNight);
  const { wins: lnWins, draws: lnDraws } = winLossDraw(lateNight);

  const topLeaks = computeArchiveTopLeaks(analyses);

  // Beat past self: last 30 days vs 90–120 days ago, relative to now.
  // `games` counts all games in the window; winRate is over all of them;
  // blundersPerGame is over the analysed games in the window.
  const nowMs = Date.parse(computedAt);
  const DAY_MS = 24 * 60 * 60 * 1000;
  const inWindow = (g: GameRowView, fromMs: number, toMs: number) =>
    g.endTime > 0 && g.endTime * 1000 >= fromMs && g.endTime * 1000 < toMs;
  const windowStats = (fromMs: number, toMs: number, label: string): ArchiveWindow => {
    const list = games.filter((g) => inWindow(g, fromMs, toMs));
    const { wins, draws } = winLossDraw(list);
    const at = analysedTotals(list);
    return {
      label,
      games: list.length,
      winRate: scorePctOf(wins, draws, list.length),
      blundersPerGame: meanOrNull(at.blunders, at.n),
    };
  };
  const recent = windowStats(nowMs - 30 * DAY_MS, nowMs, 'Last 30 days');
  const older = windowStats(nowMs - 120 * DAY_MS, nowMs - 90 * DAY_MS, '90–120 days ago');
  // byOpening: only openings where BOTH windows have >= 3 analysed
  // games. gamesRecent/gamesOlder are analysed-game counts in each
  // window; winRate/blunders are computed over those analysed games.
  // Sorted by blunder-rate improvement (older minus recent) first, so the
  // lines that improved most come first.
  const byOpeningMap = new Map<
    string,
    {
      opening: string;
      color: 'white' | 'black';
      recent: GameRowView[];
      older: GameRowView[];
    }
  >();
  const pushWindowGame = (g: GameRowView, which: 'recent' | 'older') => {
    if (!analysedIds.has(g.id)) return;
    const key = `${g.playerColor}::${g.opening || 'Standard Game'}`;
    const entry = byOpeningMap.get(key) ?? {
      opening: g.opening || 'Standard Game',
      color: g.playerColor,
      recent: [],
      older: [],
    };
    entry[which].push(g);
    byOpeningMap.set(key, entry);
  };
  for (const g of games) {
    if (inWindow(g, nowMs - 30 * DAY_MS, nowMs)) pushWindowGame(g, 'recent');
    else if (inWindow(g, nowMs - 120 * DAY_MS, nowMs - 90 * DAY_MS)) pushWindowGame(g, 'older');
  }
  const byOpening = [...byOpeningMap.values()]
    .filter((e) => e.recent.length >= 3 && e.older.length >= 3)
    .map((e) => {
      const r = analysedTotals(e.recent);
      const o = analysedTotals(e.older);
      const rw = winLossDraw(e.recent);
      const ow = winLossDraw(e.older);
      return {
        opening: e.opening,
        color: e.color,
        gamesRecent: e.recent.length,
        gamesOlder: e.older.length,
        recentBlundersPerGame: meanOrNull(r.blunders, r.n),
        olderBlundersPerGame: meanOrNull(o.blunders, o.n),
        recentWinRate: scorePctOf(rw.wins, rw.draws, e.recent.length),
        olderWinRate: scorePctOf(ow.wins, ow.draws, e.older.length),
      };
    })
    .sort(
      (a, b) =>
        (b.olderBlundersPerGame ?? 0) - (b.recentBlundersPerGame ?? 0) -
        ((a.olderBlundersPerGame ?? 0) - (a.recentBlundersPerGame ?? 0)) ||
        b.gamesRecent + b.gamesOlder - (a.gamesRecent + a.gamesOlder),
    )
    .slice(0, 8);

  const weeklyFocus =
    topLeaks.length > 0
      ? {
          label: topLeaks[0].label,
          reason: `${topLeaks[0].label} costs ${topLeaks[0].ratePerGame} flagged moves per game across ${topLeaks[0].games} games — drill it this week.`,
        }
      : null;

  return {
    computedAt,
    gamesTotal,
    gamesAnalysed,
    currentRating: aim.currentRating,
    aimRating: aim.aimRating,
    aimDelta: aim.aimDelta,
    horizonWeeks: aim.horizonWeeks,
    confidence: aim.confidence,
    aimReasons: aim.reasons,
    ratingTrendPerMonth: aim.trend.perMonth,
    gamesPerWeek: aim.trend.gamesPerWeek,
    blundersPerGame: meanOrNull(totals.blunders, gamesAnalysed),
    mistakesPerGame: meanOrNull(totals.mistakes, gamesAnalysed),
    missedWinsPerGame: meanOrNull(totals.missedWins, gamesAnalysed),
    perTimeClass,
    winRateByColour,
    openings,
    topLeaks,
    tilt: {
      afterLossBlundersPerGame: meanOrNull(afterLossBlunders, afterLossGames),
      afterWinBlundersPerGame: meanOrNull(afterWinBlunders, afterWinGames),
      lateNightWinRate: scorePctOf(lnWins, lnDraws, lateNight.length),
      lateNightGames: lateNight.length,
      lateNightBlundersPerGame: meanOrNull(lateNightAnalysed.blunders, lateNightAnalysed.n),
    },
    conversion: computeConversion(analyses, evalsByGameId),
    // No time-pressure counters are stored in the analyses table.
    timePressure: { share: null },
    beatPastSelf: { recent, older, byOpening },
    recent30d: recent,
    weeklyFocus,
  };
}

function buildPlayerProfile(
  uid: string,
  username: string | null,
  agg: AggregatesData,
  archive: ArchiveData,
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
    archive,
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
    fetchAllRows('games', uid, 'played_at.desc', GAME_COLUMNS),
    fetchAllRows('analyses', uid, 'updated_at.desc', ANALYSIS_COLUMNS),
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
  const countsByGameId = new Map<string, AnalysisCounts>();
  const evalsByGameId = new Map<string, number[] | null>();
  let totalBlunders = 0;
  let totalMistakes = 0;
  let totalMissedWins = 0;
  for (const row of analysisRows) {
    if (typeof row.game_id !== 'string') continue;
    const game = gamesById.get(row.game_id);
    if (!game) continue;
    const summary = analysisRowToSummary(row, game);
    analyses.push(summary);
    const blunders = typeof row.blunders === 'number' ? row.blunders : 0;
    const mistakes = typeof row.mistakes === 'number' ? row.mistakes : 0;
    const missedWins = typeof row.missed_wins === 'number' ? row.missed_wins : 0;
    totalBlunders += blunders;
    totalMistakes += mistakes;
    totalMissedWins += missedWins;
    countsByGameId.set(row.game_id, {
      blunders,
      mistakes,
      missedWins,
      flagged: summary.flaggedMoves.length,
    });
    // Stored evals are SMALLINT[] from the mover's perspective, or NULL
    // (today: always NULL — see computeConversion). Kept as-is; a
    // non-array value is treated as absent rather than guessed at.
    evalsByGameId.set(
      row.game_id,
      Array.isArray(row.evals) && row.evals.every((v) => typeof v === 'number')
        ? (row.evals as number[])
        : null,
    );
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
  // Same representative game ids as the archive openings, so the
  // aggregates-row fallback path carries them too.
  const openingExampleIds = exampleGameIdsByOpening(
    gameViews,
    new Set(analyses.map((a) => a.gameId)),
  );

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
      exampleGameIds: openingExampleIds.get(`${r.color}::${r.opening}`) ?? [],
    })),
    repertoire,
  };
  const archive = buildArchive({
    computedAt,
    games: gameViews,
    analyses,
    countsByGameId,
    evalsByGameId,
    openingRows,
    aim,
    totals: { blunders: totalBlunders, mistakes: totalMistakes, missedWins: totalMissedWins },
  });
  const profile = buildPlayerProfile(uid, username, aggregates, archive);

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
