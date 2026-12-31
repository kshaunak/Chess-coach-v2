/**
 * Vercel serverless endpoint for the Supabase game store (`/api/supabase`).
 *
 * Firebase-authenticated (same `requireAuth` gate as api/coach.ts). The
 * Firebase uid from the verified token is enforced on EVERY action: reads
 * are always scoped `user_id=eq.<uid>`, and writes always force
 * `user_id = uid` — a client can never touch another user's rows, whatever
 * it puts in the body.
 *
 * Actions (POST, `{ action, ... }` — exact names the client slice expects):
 * - delta:          `{ since | sinceIso, offset? }` → game ids changed
 *                   since then (games + analyses, paginated, max 500/call),
 *                   plus the aggregates version and serverNow. Never
 *                   returns all games. No deletions are reported yet
 *                   (`deletedGameIds: []` — there is no tombstone concept).
 * - fetch-games:    `{ ids | gameIds: string[] }` (max 500) → those games
 *                   + their analyses. Without ids, lists most recent
 *                   (limit/offset).
 * - unanalyzed-ids: `{ limit?, offset? }` → ids of this user's games
 *                   with NO row in `analyses`, oldest first (by
 *                   played_at), paginated (max 500/page), plus `total`.
 *                   Used by the Supabase-backed batch analysis in
 *                   Settings: the client pages the ids, fetches the PGNs
 *                   with fetch-games, analyses them in the browser, and
 *                   uploads the analyses. The server computes the
 *                   difference from id-only pages, so no PGN is ever
 *                   returned by this action.
 * - search-games:   `{ opponent?, from?, to?, timeClass?, result?,
 *                   opening?, sort?: 'newest'|'oldest', limit?, offset? }`
 *                   → one page (max 50) of game HEADER rows matching the
 *                   filters, plus `hasAnalysis` per row and `hasMore` /
 *                   `nextOffset`. Headers only — never PGNs. Used by the
 *                   Review tab's "Search archive" (the full 8,318-game
 *                   library is searchable even though only ~150 games are
 *                   cached locally). Tapping a result fetches that one
 *                   game + analysis with fetch-games.
 * - fetch-recent:   `{ limit?, offset? }` → most recent games + analyses,
 *                   default limit 100, max 500.
 * - push-game:      `{ game }` → upsert one game row (minimal shape check).
 * - push-analysis:  `{ analysis }` → upsert one analysis row (minimal
 *                   shape check). Analysis is produced in the browser and
 *                   uploaded here; the server never re-analyses.
 * - aggregates:     → `{ aggregates: row | null, serverNow }`.
 * - player-profile: → `{ playerProfile: doc | null, serverNow }` (the
 *                   profile JSONB document, not the DB row wrapper).
 * - counts:         → `{ games, analyses, serverNow }` — exact PostgREST
 *                   counts of this user's rows in `games` / `analyses`
 *                   (no rows fetched). Used by Settings so the
 *                   "archived · analyzed in cloud" figures reflect
 *                   Supabase reality, not the size of the phone's
 *                   known-ids cache.
 * - recompute-profile: → `{ aggregates, playerProfile, serverNow }` —
 *                   recomputes the stored aggregates + compact player
 *                   profile from all of this user's games + analyses
 *                   (api/aggregates.ts) and returns the fresh result.
 *                   Manual refresh for the Coach tab: the stored profile
 *                   is treated as fresh for 7 days (api/playerProfile.ts),
 *                   so without this the coach keeps using a profile
 *                   computed before the library finished analysing.
 *                   Fails soft on the client — a timeout or error keeps
 *                   the old profile in place.
 *
 * Row mapping: the DB schema (supabase/migrations/001_game_store.sql)
 * stores games in columns (`played_at`, `user_rating`, `user_color`,
 * `opening_eco`, ...) and analyses as extracted columns
 * (`blunders`, `mistakes`, `missed_wins`, `key_moments`, `evals`) — NOT
 * as a full GameAnalysisResult JSON blob. This endpoint therefore maps
 * rows to the client-facing shapes on the way out (game rows get
 * `end_time` in epoch seconds, `player_rating`, `player_color`,
 * `eco_code`, `username`; analysis rows are rebuilt into partial
 * GameAnalysisResult objects whose `flaggedMoves` come from
 * `key_moments`) and maps client payloads to columns on the way in.
 * Full per-ply evals stay local-only and are never stored here.
 *
 * The browser never calls Supabase directly; this endpoint (via
 * api/supabaseAdmin.ts) is the only path to PostgREST.
 */
import { requireAuth, type AuthRequestLike, type AuthResponseLike } from './auth.ts';
import { sbCount, sbGet, sbUpsert } from './supabaseAdmin.ts';
import { recomputeAggregates } from './aggregates.ts';

interface HttpRequestLike extends AuthRequestLike {
  method?: string;
  body?: unknown;
}

interface HttpResponseLike extends AuthResponseLike {
  status(code: number): HttpResponseLike;
  json(payload: unknown): void;
}

const DELTA_MAX = 500;
const RECENT_DEFAULT_LIMIT = 100;
const RECENT_MAX_LIMIT = 500;
const SEARCH_DEFAULT_LIMIT = 20;
const SEARCH_MAX_LIMIT = 50;
const VALID_TIME_CLASSES = ['bullet', 'blitz', 'rapid', 'daily'];
const VALID_RESULTS = ['win', 'loss', 'draw'];

/**
 * Escape PostgREST/SQL LIKE pattern metacharacters in a user search term so
 * a search string can never change the shape of the query — a literal `_`
 * in a username (e.g. "Maman_207134") must match itself, not act as a
 * single-character wildcard, and a literal `%` must never widen the match.
 * Backslash is the LIKE escape character, so `\` itself is escaped first.
 * PostgREST-structural characters (`,`, `(`, `)`, `*`) stay stripped: a
 * comma or paren would break the `or=` / `in.()` query syntax, and `*` is
 * PostgREST's own wildcard. Terms are capped at 64 chars before escaping,
 * so an escape sequence is never cut in half by the cap.
 */
function sanitizeSearchTerm(raw: unknown, maxLen = 64): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().slice(0, maxLen);
  return trimmed
    .replace(/\\/g, '\\\\')
    .replace(/[%_]/g, (ch) => `\\${ch}`)
    .replace(/[,()*]/g, '');
}

/**
 * Parse a search date (`YYYY-MM-DD` or any ISO string the client sends)
 * to an ISO timestamp: start of day, or end of day when `endOfDay` is
 * true (so a `to` date is inclusive). Returns null for empty/invalid input.
 */
function parseSearchDate(raw: unknown, endOfDay: boolean): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const s = raw.trim();
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(s)
    ? Date.parse(`${s}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`)
    : Date.parse(s);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function clampLimit(raw: unknown, def: number, max: number): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : def;
  return Math.min(Math.max(n, 1), max);
}

function clampOffset(raw: unknown): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : 0;
  return Math.max(n, 0);
}

function pick(row: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (row[key] !== undefined && row[key] !== null) return row[key];
  }
  return undefined;
}

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.trim().length > 0 ? v : null;
}

function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function epochSec(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.floor(v);
  if (typeof v === 'string' && v) {
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) return Math.floor(ms / 1000);
  }
  return 0;
}

function isoFromEpochSec(sec: number): string | null {
  return sec > 0 ? new Date(sec * 1000).toISOString() : null;
}

/** Mirrors `isMissedWinCp` in src/utils/moveNotation.ts (same thresholds). */
function isMissedWin(move: { evalBeforeCp: number; evalAfterCp: number }): boolean {
  return (
    move.evalBeforeCp >= 200 &&
    move.evalAfterCp < 100 &&
    move.evalAfterCp > -200 &&
    move.evalBeforeCp - move.evalAfterCp >= 150
  );
}

// --- DB row -> client shape -------------------------------------------------

function gameRowToClient(row: Record<string, unknown>): Record<string, unknown> {
  const id = typeof row.id === 'string' ? row.id : '';
  const color = row.user_color === 'black' ? 'black' : 'white';
  const username =
    color === 'white'
      ? (asString(row.white_username) ?? '')
      : (asString(row.black_username) ?? '');
  const endTime = epochSec(row.played_at);
  return {
    gameId: id,
    id,
    username,
    url: '',
    date: endTime > 0 ? new Date(endTime * 1000).toISOString().slice(0, 10) : '',
    endTime,
    end_time: endTime,
    timeClass: asString(row.time_class) ?? 'rapid',
    time_class: asString(row.time_class) ?? 'rapid',
    timeControl: asString(row.time_control) ?? undefined,
    playerColor: color,
    player_color: color,
    playerRating: asNumber(row.user_rating) ?? 0,
    player_rating: asNumber(row.user_rating) ?? 0,
    opponent: asString(row.opponent) ?? '',
    opponentRating: asNumber(row.opponent_rating) ?? 0,
    opponent_rating: asNumber(row.opponent_rating) ?? 0,
    result:
      row.result === 'win' || row.result === 'loss' ? row.result : 'draw',
    opening: asString(row.opening) ?? '',
    ecoCode: asString(row.opening_eco) ?? '',
    eco_code: asString(row.opening_eco) ?? '',
    pgn: typeof row.pgn === 'string' ? row.pgn : '',
  };
}

interface KeyMoment {
  ply?: unknown;
  san?: unknown;
  eval_before?: unknown;
  eval_after?: unknown;
  label?: unknown;
  // Mate distances in the mover's perspective (matching eval_before /
  // eval_after). Optional: rows stored before this field existed lack them.
  mate_before?: unknown;
  mate_after?: unknown;
}

/** Rebuild a partial GameAnalysisResult from a stored analysis row + its game row. */
function analysisRowToClient(
  row: Record<string, unknown>,
  game: Record<string, unknown> | null,
): Record<string, unknown> {
  const gameId = typeof row.game_id === 'string' ? row.game_id : '';
  const gameClient = game ? gameRowToClient(game) : null;
  const keyMoments = Array.isArray(row.key_moments)
    ? (row.key_moments as KeyMoment[])
    : [];
  const flaggedMoves = keyMoments.map((km) => {
    const ply = typeof km.ply === 'number' ? km.ply : 0;
    const evalBeforeCp = typeof km.eval_before === 'number' ? km.eval_before : 0;
    const evalAfterCp = typeof km.eval_after === 'number' ? km.eval_after : 0;
    const classification =
      typeof km.label === 'string' && km.label ? km.label : 'mistake';
    // Mate distances survive the round-trip only for rows written after
    // the fields were added; older rows have neither, so the Review tab
    // falls back to the clamped cp (and re-evaluates on view).
    const mateBefore = typeof km.mate_before === 'number' ? km.mate_before : null;
    const mateAfter = typeof km.mate_after === 'number' ? km.mate_after : null;
    return {
      // Stable id, same shape as the browser-built analysis
      // (analysisService.ts): the Review tab keys flagged-move rows by it
      // and uses it for selection. Omitting it left every Supabase-loaded
      // flagged move with id `undefined` (duplicate-key warning, selection
      // never highlighting).
      id: `${gameId}_ply_${ply}`,
      gameId,
      ply,
      // ply is 1-based: move number is ceil(ply/2). The 0-based form
      // floor(ply/2)+1 numbers every Black move one too high (ply 14,
      // Black's 7th move, came out as 8), so the trainer panel, drill
      // and continuations disagreed about the same move.
      moveNumber: Math.floor((ply + 1) / 2),
      playedMoveSan: typeof km.san === 'string' ? km.san : '',
      evalBeforeCp,
      evalAfterCp,
      mateBefore,
      mateAfter,
      evalDrop: evalBeforeCp - evalAfterCp,
      classification,
      playerColor: gameClient?.playerColor ?? 'white',
    };
  });
  const analysedAt =
    typeof row.analysed_at === 'string' ? Date.parse(row.analysed_at) : NaN;
  return {
    gameId,
    username: (gameClient?.username as string | undefined) ?? '',
    url: '',
    date: (gameClient?.date as string | undefined) ?? '',
    endTime: (gameClient?.endTime as number | undefined) ?? 0,
    timeClass: (gameClient?.timeClass as string | undefined) ?? 'rapid',
    playerColor: (gameClient?.playerColor as string | undefined) ?? 'white',
    playerRating: (gameClient?.playerRating as number | undefined) ?? 0,
    opponent: (gameClient?.opponent as string | undefined) ?? '',
    opponentRating: (gameClient?.opponentRating as number | undefined) ?? 0,
    result: (gameClient?.result as string | undefined) ?? 'draw',
    opening: (gameClient?.opening as string | undefined) ?? '',
    ecoCode: (gameClient?.ecoCode as string | undefined) ?? undefined,
    depth: 12,
    totalPlayerMoves: 0,
    analyzedMoves: 0,
    skippedMoves: 0,
    flaggedMoves,
    analyzedAt: Number.isFinite(analysedAt) ? analysedAt : Date.now(),
  };
}

async function fetchAnalysesForGameIds(
  uid: string,
  gameIds: string[],
  gamesById: Map<string, Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
  if (gameIds.length === 0) return [];
  const out: Array<Record<string, unknown>> = [];
  for (let i = 0; i < gameIds.length; i += 100) {
    const chunk = gameIds.slice(i, i + 100);
    const list = chunk.map((id) => encodeURIComponent(id)).join(',');
    const rows = await sbGet(
      'analyses',
      `user_id=eq.${encodeURIComponent(uid)}&game_id=in.(${list})&select=*&limit=100`,
    );
    for (const row of rows) {
      out.push(analysisRowToClient(row, gamesById.get(String(row.game_id)) ?? null));
    }
  }
  return out;
}

// --- Client payload -> DB columns -------------------------------------------

/** Normalise a client-supplied game (StoredGameRecord) to a games row. */
function toGameRow(uid: string, raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  const id = asString(pick(raw, 'gameId', 'id'));
  const endTime = asNumber(pick(raw, 'endTime', 'end_time')) ?? epochSec(raw.played_at);
  if (!id || endTime <= 0) return null;
  const result = asString(pick(raw, 'result'));
  const color = asString(pick(raw, 'playerColor', 'player_color'));
  const playerColor = color === 'black' ? 'black' : 'white';
  const username = asString(pick(raw, 'username')) ?? '';
  const opponent = asString(pick(raw, 'opponent')) ?? '';
  const initialClockSec = asNumber(pick(raw, 'initialClockSec', 'initial_clock_sec'));
  const incrementSec = asNumber(pick(raw, 'incrementSec', 'increment_sec'));
  const timeControl =
    asString(pick(raw, 'timeControl', 'time_control')) ??
    (initialClockSec !== null
      ? `${initialClockSec}${incrementSec !== null ? `+${incrementSec}` : ''}`
      : null);
  return {
    user_id: uid,
    id,
    played_at: isoFromEpochSec(endTime),
    opponent,
    opponent_rating: asNumber(pick(raw, 'opponentRating', 'opponent_rating')) ?? 0,
    user_rating: asNumber(pick(raw, 'playerRating', 'player_rating')) ?? 0,
    result: result === 'win' || result === 'loss' || result === 'draw' ? result : 'draw',
    time_class: asString(pick(raw, 'timeClass', 'time_class')) ?? 'rapid',
    time_control: timeControl,
    opening: asString(pick(raw, 'opening')) ?? '',
    opening_eco: asString(pick(raw, 'ecoCode', 'eco_code')) ?? '',
    pgn: typeof raw.pgn === 'string' ? raw.pgn : null,
    white_username: playerColor === 'white' ? username : opponent,
    black_username: playerColor === 'white' ? opponent : username,
    user_color: playerColor,
    termination: null,
    updated_at: new Date().toISOString(),
  };
}

/**
 * Map a client-supplied analysis (full GameAnalysisResult) to an analyses
 * row. Only the compact summary the schema stores: counts, key moments
 * (flagged moves only) and analysed_at. Full per-ply evals stay local.
 */
function toAnalysisRow(uid: string, raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  const gameId = asString(pick(raw, 'gameId', 'game_id', 'id'));
  if (!gameId) return null;
  if (raw.flaggedMoves !== undefined && !Array.isArray(raw.flaggedMoves)) return null;
  const flagged = Array.isArray(raw.flaggedMoves) ? raw.flaggedMoves : [];
  let blunders = 0;
  let mistakes = 0;
  let missedWins = 0;
  let bestMoveMissed: string | null = null;
  const keyMoments = [];
  for (const m of flagged) {
    if (!isRecord(m)) continue;
    const classification = typeof m.classification === 'string' ? m.classification : '';
    if (classification === 'blunder') blunders += 1;
    else if (classification === 'mistake') mistakes += 1;
    const evalBeforeCp = asNumber(m.evalBeforeCp) ?? 0;
    const evalAfterCp = asNumber(m.evalAfterCp) ?? 0;
    if (isMissedWin({ evalBeforeCp, evalAfterCp })) {
      missedWins += 1;
      if (bestMoveMissed === null && typeof m.bestMoveSan === 'string') {
        bestMoveMissed = m.bestMoveSan;
      }
    }
    keyMoments.push({
      ply: asNumber(m.ply) ?? 0,
      san: typeof m.playedMoveSan === 'string' ? m.playedMoveSan : '',
      eval_before: evalBeforeCp,
      eval_after: evalAfterCp,
      label: classification,
      // Mate distances (mover's perspective; null = no forced mate).
      // Only written when the analysis recorded one, so old clients and
      // old rows keep working unchanged.
      ...(typeof m.mateBefore === 'number' ? { mate_before: m.mateBefore } : {}),
      ...(typeof m.mateAfter === 'number' ? { mate_after: m.mateAfter } : {}),
    });
  }
  const analysedAt = asNumber(raw.analyzedAt);
  return {
    user_id: uid,
    game_id: gameId,
    accuracy: null,
    blunders,
    mistakes,
    missed_wins: missedWins,
    best_move_missed: bestMoveMissed,
    key_moments: keyMoments,
    evals: null,
    analysed_at: analysedAt ? new Date(analysedAt).toISOString() : new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

/** Minimal games row derivable from an analysis alone (used when the analysis arrives before its game). */
function minimalGameRowFromAnalysis(
  uid: string,
  raw: Record<string, unknown>,
): Record<string, unknown> | null {
  const gameId = asString(pick(raw, 'gameId', 'game_id', 'id'));
  const endTime = asNumber(pick(raw, 'endTime', 'end_time'));
  if (!gameId || endTime === null || endTime <= 0) return null;
  const playerColor = raw.playerColor === 'black' ? 'black' : 'white';
  const username = asString(raw.username) ?? '';
  const opponent = asString(raw.opponent) ?? '';
  const result = asString(raw.result);
  return {
    user_id: uid,
    id: gameId,
    played_at: isoFromEpochSec(endTime),
    opponent,
    opponent_rating: asNumber(pick(raw, 'opponentRating', 'opponent_rating')) ?? 0,
    user_rating: asNumber(pick(raw, 'playerRating', 'player_rating')) ?? 0,
    result: result === 'win' || result === 'loss' || result === 'draw' ? result : 'draw',
    time_class: asString(pick(raw, 'timeClass', 'time_class')) ?? 'rapid',
    time_control: null,
    opening: asString(raw.opening) ?? '',
    opening_eco: asString(pick(raw, 'ecoCode', 'eco_code')) ?? '',
    pgn: null,
    white_username: playerColor === 'white' ? username : opponent,
    black_username: playerColor === 'white' ? opponent : username,
    user_color: playerColor,
    termination: null,
    updated_at: new Date().toISOString(),
  };
}

function aggregatesRowToClient(row: Record<string, unknown>): Record<string, unknown> {
  const updatedAt = typeof row.updated_at === 'string' ? row.updated_at : null;
  return {
    version: typeof row.version === 'number' ? row.version : 0,
    updatedAt,
    updated_at: updatedAt,
    rating_current: row.rating_current ?? null,
    ratingCurrent: row.rating_current ?? null,
    rating_trend: row.rating_trend ?? [],
    ratingTrend: row.rating_trend ?? [],
    aim_rating: row.aim_rating ?? null,
    aimRating: row.aim_rating ?? null,
    aim_horizon_weeks: row.aim_horizon_weeks ?? null,
    aimHorizonWeeks: row.aim_horizon_weeks ?? null,
    openings: row.openings ?? [],
    top_leaks: row.top_leaks ?? [],
    topLeaks: row.top_leaks ?? [],
    time_pressure: row.time_pressure ?? {},
    timePressure: row.time_pressure ?? {},
    missed_win_rate: row.missed_win_rate ?? null,
    missedWinRate: row.missed_win_rate ?? null,
    games_analysed: row.games_analysed ?? 0,
    gamesAnalysed: row.games_analysed ?? 0,
  };
}

export default async function handler(
  req: HttpRequestLike,
  res: HttpResponseLike,
): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed. Use POST.' });
    return;
  }

  const uid = await requireAuth(req, res);
  if (!uid) return;

  const body = isRecord(req.body) ? req.body : {};
  const action = typeof body.action === 'string' ? body.action : '';
  const serverNow = new Date().toISOString();

  try {
    if (action === 'delta') {
      const sinceRaw = pick(body, 'since', 'sinceIso');
      const sinceIso = typeof sinceRaw === 'string' ? sinceRaw : '';
      // First sync passes null (or the epoch) — both mean "everything".
      const since = sinceIso ? Date.parse(sinceIso) : 0;
      if (!Number.isFinite(since)) {
        res.status(400).json({ error: 'delta requires a valid since/sinceIso timestamp.' });
        return;
      }
      const offset = clampOffset(body.offset);
      const sinceParam = encodeURIComponent(new Date(since).toISOString());
      const gameRows = await sbGet(
        'games',
        `user_id=eq.${encodeURIComponent(uid)}&updated_at=gt.${sinceParam}` +
          `&select=id&order=updated_at.asc&limit=${DELTA_MAX}&offset=${offset}`,
      );
      const analysisRows = await sbGet(
        'analyses',
        `user_id=eq.${encodeURIComponent(uid)}&updated_at=gt.${sinceParam}` +
          `&select=game_id&order=updated_at.asc&limit=${DELTA_MAX}&offset=${offset}`,
      );
      const changedGameIds = gameRows
        .map((r) => r.id)
        .filter((v): v is string => typeof v === 'string');
      const changedAnalysisIds = analysisRows
        .map((r) => r.game_id)
        .filter((v): v is string => typeof v === 'string');
      const changedIds = [...new Set([...changedGameIds, ...changedAnalysisIds])];
      const aggRows = await sbGet(
        'aggregates',
        `user_id=eq.${encodeURIComponent(uid)}&select=version&limit=1`,
      );
      const aggregatesVersion =
        aggRows.length > 0 && typeof aggRows[0].version === 'number'
          ? aggRows[0].version
          : 0;
      res.status(200).json({
        changedIds,
        changedGameIds,
        changedAnalysisIds,
        deletedGameIds: [],
        aggregatesVersion,
        serverNow,
        hasMore: gameRows.length === DELTA_MAX || analysisRows.length === DELTA_MAX,
        nextOffset: offset + DELTA_MAX,
      });
      return;
    }

    if (action === 'fetch-games') {
      const rawIds = Array.isArray(body.ids)
        ? body.ids
        : Array.isArray(body.gameIds)
          ? body.gameIds
          : [];
      const ids = rawIds
        .filter((v): v is string => typeof v === 'string')
        .slice(0, RECENT_MAX_LIMIT);
      let games: Array<Record<string, unknown>>;
      if (ids.length > 0) {
        const list = ids.map((id) => encodeURIComponent(id)).join(',');
        games = await sbGet(
          'games',
          `user_id=eq.${encodeURIComponent(uid)}&id=in.(${list})&select=*&order=played_at.desc&limit=${RECENT_MAX_LIMIT}`,
        );
      } else {
        const limit = clampLimit(body.limit, RECENT_DEFAULT_LIMIT, RECENT_MAX_LIMIT);
        const offset = clampOffset(body.offset);
        games = await sbGet(
          'games',
          `user_id=eq.${encodeURIComponent(uid)}&select=*&order=played_at.desc&limit=${limit}&offset=${offset}`,
        );
      }
      const gamesById = new Map<string, Record<string, unknown>>();
      for (const g of games) {
        if (typeof g.id === 'string') gamesById.set(g.id, g);
      }
      const gameIds = [...gamesById.keys()];
      const analyses = await fetchAnalysesForGameIds(uid, gameIds, gamesById);
      res.status(200).json({
        games: games.map(gameRowToClient),
        analyses,
        serverNow,
      });
      return;
    }

    if (action === 'unanalyzed-ids') {
      // Id-only pages, oldest game first. PostgREST has no anti-join, so
      // the difference is computed here in memory from id lists only —
      // no PGN or analysis payload is fetched for this action. At the
      // current library size (~8.5k games) that is ~17 pages per table.
      const collectIds = async (
        table: string,
        selectCol: string,
        orderCol: string,
      ): Promise<string[]> => {
        const ids: string[] = [];
        let offset = 0;
        for (;;) {
          const rows = await sbGet(
            table,
            `user_id=eq.${encodeURIComponent(uid)}&select=${selectCol}` +
              `&order=${orderCol}.asc&limit=${DELTA_MAX}&offset=${offset}`,
          );
          for (const row of rows) {
            const v = row[selectCol];
            if (typeof v === 'string' && v) ids.push(v);
          }
          if (rows.length < DELTA_MAX) break;
          offset += DELTA_MAX;
        }
        return ids;
      };
      const gameIds = await collectIds('games', 'id', 'played_at');
      const analysedIds = new Set(await collectIds('analyses', 'game_id', 'game_id'));
      const unanalyzed = gameIds.filter((id) => !analysedIds.has(id));
      const limit = clampLimit(body.limit, DELTA_MAX, DELTA_MAX);
      const offset = clampOffset(body.offset);
      const page = unanalyzed.slice(offset, offset + limit);
      res.status(200).json({
        gameIds: page,
        total: unanalyzed.length,
        hasMore: offset + page.length < unanalyzed.length,
        nextOffset: offset + page.length,
        serverNow,
      });
      return;
    }

    if (action === 'search-games') {
      // Archive search: headers only, paginated, never PGNs. Every
      // filter is ANDed; opponent/opening are case-insensitive partial
      // matches. The `or=` opening clause searches both the opening
      // name and the ECO code.
      const opponent = sanitizeSearchTerm(body.opponent);
      const opening = sanitizeSearchTerm(body.opening);
      const timeClass = asString(body.timeClass);
      const result = asString(body.result);
      const sort = asString(body.sort) ?? 'newest';
      if (timeClass !== null && !VALID_TIME_CLASSES.includes(timeClass)) {
        res.status(400).json({ error: 'search-games: timeClass must be bullet, blitz, rapid or daily.' });
        return;
      }
      if (result !== null && !VALID_RESULTS.includes(result)) {
        res.status(400).json({ error: 'search-games: result must be win, loss or draw.' });
        return;
      }
      if (sort !== 'newest' && sort !== 'oldest') {
        res.status(400).json({ error: "search-games: sort must be 'newest' or 'oldest'." });
        return;
      }
      const fromRaw = pick(body, 'from', 'dateFrom');
      const toRaw = pick(body, 'to', 'dateTo');
      const fromIso = parseSearchDate(fromRaw, false);
      const toIso = parseSearchDate(toRaw, true);
      if (fromRaw !== undefined && fromIso === null) {
        res.status(400).json({ error: 'search-games: from must be a valid date (YYYY-MM-DD).' });
        return;
      }
      if (toRaw !== undefined && toIso === null) {
        res.status(400).json({ error: 'search-games: to must be a valid date (YYYY-MM-DD).' });
        return;
      }
      const limit = clampLimit(body.limit, SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT);
      const offset = clampOffset(body.offset);
      const parts = [`user_id=eq.${encodeURIComponent(uid)}`];
      if (opponent) {
        parts.push(`opponent=ilike.*${encodeURIComponent(opponent)}*`);
      }
      if (fromIso) parts.push(`played_at=gte.${encodeURIComponent(fromIso)}`);
      if (toIso) parts.push(`played_at=lte.${encodeURIComponent(toIso)}`);
      if (timeClass) parts.push(`time_class=eq.${encodeURIComponent(timeClass)}`);
      if (result) parts.push(`result=eq.${encodeURIComponent(result)}`);
      if (opening) {
        parts.push(
          `or=(opening.ilike.*${encodeURIComponent(opening)}*,opening_eco.ilike.${encodeURIComponent(opening)}*)`,
        );
      }
      const order = sort === 'oldest' ? 'played_at.asc' : 'played_at.desc';
      const rows = await sbGet(
        'games',
        `${parts.join('&')}&select=id,played_at,opponent,opponent_rating,user_rating,result,time_class,opening,opening_eco&order=${order}&limit=${limit}&offset=${offset}`,
      );
      // Whether each returned game has an analysis row (id-only lookup).
      const ids = rows
        .map((r) => r.id)
        .filter((v): v is string => typeof v === 'string' && v.length > 0);
      const analysed = new Set<string>();
      if (ids.length > 0) {
        const list = ids.map((id) => encodeURIComponent(id)).join(',');
        const arows = await sbGet(
          'analyses',
          `user_id=eq.${encodeURIComponent(uid)}&game_id=in.(${list})&select=game_id&limit=${SEARCH_MAX_LIMIT}`,
        );
        for (const r of arows) {
          if (typeof r.game_id === 'string') analysed.add(r.game_id);
        }
      }
      const games = rows.map((row) => {
        const id = typeof row.id === 'string' ? row.id : '';
        const endTime = epochSec(row.played_at);
        return {
          gameId: id,
          id,
          playedAt: typeof row.played_at === 'string' ? row.played_at : null,
          endTime,
          date: endTime > 0 ? new Date(endTime * 1000).toISOString().slice(0, 10) : '',
          opponent: asString(row.opponent) ?? '',
          opponentRating: asNumber(row.opponent_rating) ?? 0,
          userRating: asNumber(row.user_rating) ?? 0,
          result: row.result === 'win' || row.result === 'loss' ? row.result : 'draw',
          timeClass: asString(row.time_class) ?? 'rapid',
          opening: asString(row.opening) ?? '',
          ecoCode: asString(row.opening_eco) ?? '',
          hasAnalysis: analysed.has(id),
        };
      });
      res.status(200).json({
        games,
        hasMore: rows.length === limit,
        nextOffset: offset + rows.length,
        serverNow,
      });
      return;
    }

    if (action === 'fetch-recent') {
      const limit = clampLimit(body.limit, RECENT_DEFAULT_LIMIT, RECENT_MAX_LIMIT);
      const offset = clampOffset(body.offset);
      const games = await sbGet(
        'games',
        `user_id=eq.${encodeURIComponent(uid)}&select=*&order=played_at.desc&limit=${limit}&offset=${offset}`,
      );
      const gamesById = new Map<string, Record<string, unknown>>();
      for (const g of games) {
        if (typeof g.id === 'string') gamesById.set(g.id, g);
      }
      const gameIds = [...gamesById.keys()];
      const analyses = await fetchAnalysesForGameIds(uid, gameIds, gamesById);
      res.status(200).json({
        games: games.map(gameRowToClient),
        analyses,
        serverNow,
      });
      return;
    }

    if (action === 'push-game') {
      const row = toGameRow(uid, body.game);
      if (!row) {
        res.status(400).json({
          error: 'Invalid game: a gameId (or id) string and an endTime (or end_time) number are required.',
        });
        return;
      }
      await sbUpsert('games', [row], 'user_id,id');
      res.status(200).json({ ok: true, id: row.id, serverNow });
      return;
    }

    if (action === 'push-analysis') {
      const row = toAnalysisRow(uid, body.analysis);
      if (!row) {
        res.status(400).json({
          error: 'Invalid analysis: a gameId string is required and flaggedMoves must be an array when present.',
        });
        return;
      }
      // analyses has a FK to games — make sure the game row exists first.
      // Only a minimal row is inserted when missing, so an existing game's
      // PGN/opening is never overwritten by the analysis payload.
      const existing = await sbGet(
        'games',
        `user_id=eq.${encodeURIComponent(uid)}&id=eq.${encodeURIComponent(String(row.game_id))}&select=id&limit=1`,
      );
      if (existing.length === 0 && isRecord(body.analysis)) {
        const minimal = minimalGameRowFromAnalysis(uid, body.analysis);
        if (minimal) await sbUpsert('games', [minimal], 'user_id,id');
      }
      await sbUpsert('analyses', [row], 'user_id,game_id');
      res.status(200).json({ ok: true, gameId: row.game_id, serverNow });
      return;
    }

    if (action === 'aggregates') {
      const rows = await sbGet(
        'aggregates',
        `user_id=eq.${encodeURIComponent(uid)}&select=*&limit=1`,
      );
      res.status(200).json({
        aggregates: rows.length > 0 ? aggregatesRowToClient(rows[0]) : null,
        serverNow,
      });
      return;
    }

    if (action === 'player-profile') {
      const rows = await sbGet(
        'player_profiles',
        `user_id=eq.${encodeURIComponent(uid)}&select=profile,updated_at&limit=1`,
      );
      const doc =
        rows.length > 0 && isRecord(rows[0].profile) ? rows[0].profile : null;
      res.status(200).json({ playerProfile: doc, serverNow });
      return;
    }

    if (action === 'counts') {
      // Exact counts only — no rows are fetched, so this is cheap even
      // for the full 8,318-game library. Both counts are scoped to this
      // user; a failure throws and is reported as a 500, and the client
      // falls back to the known-ids numbers it already has.
      const scope = `user_id=eq.${encodeURIComponent(uid)}`;
      const [games, analyses] = await Promise.all([
        sbCount('games', scope),
        sbCount('analyses', scope),
      ]);
      res.status(200).json({ games, analyses, serverNow });
      return;
    }

    if (action === 'recompute-profile') {
      // Manual coach-profile refresh. Same recompute the nightly cron
      // runs (api/cron-chesscom.ts): pages all of this user's games +
      // analyses (up to 20,000 rows each), rebuilds the aggregates and
      // the compact player profile, and stores both rows. The coach
      // reads the stored profile on its next call, so no client state
      // needs updating beyond the "last refreshed" note. This is the
      // slow action on this endpoint — see vercel.json maxDuration —
      // and the client gives it a longer timeout and fails soft.
      const { aggregates, profile } = await recomputeAggregates(uid);
      res.status(200).json({ aggregates, playerProfile: profile, serverNow });
      return;
    }

    res.status(400).json({ error: `Unknown supabase action: ${String(action)}` });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected server error.';
    res.status(500).json({ error: message });
  }
}
