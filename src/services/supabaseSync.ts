import { auth } from '../firebase.ts';
import type { GameAnalysisResult, StoredGameRecord } from '../types/chess.ts';
import {
  getMeta,
  getPinnedGameIds,
  pruneGamesOlderThan,
  saveAnalysisResult,
  saveGameRecord,
  setLastSupabaseSyncAt,
  setMeta,
  type PruneResult,
} from './db.ts';

/**
 * Client Supabase sync layer — ChessCoach persistent game store.
 *
 * The browser NEVER calls Supabase directly and NEVER holds a Supabase key.
 * Every call below goes to the app's own Vercel API proxy (`POST
 * /api/supabase`, body `{ action, ... }`, authenticated with the signed-in
 * user's Firebase ID token in `Authorization: Bearer <token>`). The proxy
 * (api/supabase.ts, built by another slice) is the only thing that talks
 * to Supabase, using its server-side key.
 *
 * Auth follows the same pattern as coachExplanation.ts's `fetchWithAuth`:
 * the current token is sent, and on a 401 it is force-refreshed once and
 * the request retried exactly once; a second 401 fails soft as
 * `unauthorized`. Every request has a 30s timeout via AbortController.
 *
 * All functions fail soft: they return a `SupabaseSyncResult` and never
 * throw, so a sync failure can never crash the app. Check `result.ok`
 * before using `result.data`.
 *
 * ---------------------------------------------------------------------------
 * Assumed proxy contract (for the api/supabase.ts slice — these action
 * names are exact, do not rename one side without the other):
 *
 *   POST /api/supabase  { action, ...params }  + Bearer Firebase ID token
 *
 *   delta         { sinceIso: string, offset?: number }
 *                   -> { changedIds: string[], changedGameIds: string[],
 *                        changedAnalysisIds: string[],
 *                        aggregatesVersion: number, serverNow: string (ISO),
 *                        hasMore: boolean, nextOffset: number }
 *                   `sinceIso` must be a valid ISO timestamp; a first sync
 *                   passes the epoch ('1970-01-01T00:00:00.000Z'). The
 *                   server returns ONLY ids changed since then (max 500
 *                   per page — the client pages with `offset` while
 *                   `hasMore` is true). NOTE: the server reports no
 *                   deletions — there is no deleted-ids/tombstone concept
 *                   yet, so `deletedGameIds` is always [] (see deltaSync).
 *   fetch-games   { ids: string[] } (max 500) -> { games: StoredGameRecord[],
 *                                                analyses: GameAnalysisResult[],
 *                                                serverNow: string }
 *                   Game rows come back as snake_case DB rows (`id`,
 *                   `end_time`, `player_color`, ...); the client normalises
 *                   them to StoredGameRecord. Analyses come back as the
 *                   stored GameAnalysisResult JSON.
 *   unanalyzed-ids { limit?: number, offset?: number }
 *                   -> { gameIds: string[], total: number,
 *                        hasMore: boolean, nextOffset: number,
 *                        serverNow: string }
 *                   Ids of this user's games with no analysis row, oldest
 *                   first (max 500/page). Used by the Supabase-backed
 *                   batch analysis: page the ids, fetch the PGNs with
 *                   fetch-games, analyse in the browser, upload.
 *   search-games  { opponent?, from?, to?, timeClass?, result?,
 *                   opening?, sort?: 'newest'|'oldest', limit?, offset? }
 *                   -> { games: ArchiveSearchHit[], hasMore: boolean,
 *                        nextOffset: number, serverNow: string }
 *                   One page (max 50) of game HEADER rows matching the
 *                   filters, each with `hasAnalysis`; never PGNs. Used by
 *                   Review's "Search archive": the full library is
 *                   searchable even though only the local cache window
 *                   is stored on the device.
 *   fetch-recent  { limit?: number, offset?: number } -> { games, analyses,
 *                                                serverNow } (newest first;
 *                                                default limit 100, max 500)
 *   push-game     { game: StoredGameRecord } -> { ok: true, id, serverNow }
 *   push-analysis { analysis: GameAnalysisResult } -> { ok: true, gameId,
 *                                                serverNow }
 *   aggregates    {}                         -> { aggregates: row | null,
 *                                                serverNow }
 *                                                (null when no row exists yet)
 *   player-profile {}                        -> { playerProfile: row | null,
 *                                                serverNow }
 *                                                (null when no row exists yet)
 *   counts          {}                         -> { games: number,
 *                                                analyses: number, serverNow }
 *                                                Exact counts of this user's
 *                                                rows in `games` / `analyses`
 *                                                (no rows fetched). Used by
 *                                                Settings so the cloud
 *                                                figures reflect Supabase
 *                                                reality, not the phone's
 *                                                known-ids cache size.
 *   recompute-profile {}                       -> { aggregates, playerProfile,
 *                                                serverNow }
 *                                                Recomputes the stored
 *                                                aggregates + compact player
 *                                                profile from all of this
 *                                                user's games + analyses and
 *                                                returns the fresh result.
 *                                                Slow (pages up to 20k rows
 *                                                per table) — the client
 *                                                gives it a 55s timeout and
 *                                                fails soft, keeping the old
 *                                                profile on any error.
 *
 *   Error responses: any non-2xx status, with an optional `{ error: string }`
 *   JSON body whose message is surfaced to the caller.
 * ---------------------------------------------------------------------------
 */

export const SUPABASE_PROXY_URL = '/api/supabase';
export const PROXY_TIMEOUT_MS = 30_000;
/** Longer timeout for the manual coach-profile recompute: it pages up to
    20,000 game + 20,000 analysis rows, so it can legitimately take
    longer than the 30s default. Still under the 60s server maxDuration
    (vercel.json) so a client timeout means "try again", not a hung UI. */
export const RECOMPUTE_PROFILE_TIMEOUT_MS = 55_000;
/** Local cache window: the app keeps only the last ~3 months of games. */
export const THREE_MONTH_CACHE_DAYS = 90;
/** Offline cache window choices (days) offered in Settings. */
export const OFFLINE_WINDOW_DAYS_OPTIONS = [90, 180, 365] as const;
export const DEFAULT_OFFLINE_WINDOW_DAYS = 90;
/** IndexedDB meta key for the chosen offline window (days). */
export const OFFLINE_WINDOW_DAYS_META_KEY = 'offline_window_days';
/** fetchGames splits large id lists into proxy calls of at most this size (the server caps `ids` at 500). */
export const FETCH_GAMES_CHUNK_SIZE = 500;
/** First-sync delta watermark: the server requires a valid `sinceIso`, so "no previous sync" means the epoch. */
export const DELTA_EPOCH_ISO = '1970-01-01T00:00:00.000Z';

export type SupabaseProxyAction =
  | 'delta'
  | 'fetch-games'
  | 'unanalyzed-ids'
  | 'search-games'
  | 'fetch-recent'
  | 'push-game'
  | 'push-analysis'
  | 'aggregates'
  | 'player-profile'
  | 'counts'
  | 'recompute-profile';

export type SupabaseSyncErrorCode =
  | 'not-signed-in'
  | 'offline'
  | 'timeout'
  | 'cancelled'
  | 'unauthorized'
  | 'server'
  | 'bad-response'
  | 'local';

/** Typed sync failure — returned in `{ ok: false, error }`, never thrown. */
export class SupabaseSyncError extends Error {
  readonly code: SupabaseSyncErrorCode;
  readonly status?: number;

  constructor(code: SupabaseSyncErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'SupabaseSyncError';
    this.code = code;
    this.status = status;
  }
}

export type SupabaseSyncResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: SupabaseSyncError };

function fail<T>(
  code: SupabaseSyncErrorCode,
  message: string,
  status?: number,
): SupabaseSyncResult<T> {
  return { ok: false, error: new SupabaseSyncError(code, message, status) };
}

function succeed<T>(data: T): SupabaseSyncResult<T> {
  return { ok: true, data };
}

export interface DeltaSyncData {
  changedGameIds: string[];
  /** Always [] for now: the proxy reports no deletions yet (see deltaSync). */
  deletedGameIds: string[];
  aggregatesVersion: number;
  /** Server clock at the time of the sync (ISO string) — the next delta's `sinceIso`. */
  serverNow: string;
}

export interface FetchedGamesData {
  games: StoredGameRecord[];
  analyses: GameAnalysisResult[];
}

/** One page of game ids with no analysis row, oldest first. */
export interface UnanalyzedIdsData {
  gameIds: string[];
  total: number;
  hasMore: boolean;
  nextOffset: number;
}

/** Filters for archive search (all optional; no filter = whole library). */
export interface ArchiveSearchFilters {
  opponent?: string;
  /** Inclusive start date, `YYYY-MM-DD`. */
  from?: string;
  /** Inclusive end date, `YYYY-MM-DD`. */
  to?: string;
  timeClass?: string;
  result?: string;
  /** Matched against the opening name and the ECO code. */
  opening?: string;
  sort?: 'newest' | 'oldest';
}

/** One archive search hit: a game header only — never a PGN. */
export interface ArchiveSearchHit {
  gameId: string;
  playedAt: string | null;
  endTime: number;
  date: string;
  opponent: string;
  opponentRating: number;
  userRating: number;
  result: 'win' | 'loss' | 'draw';
  timeClass: string;
  opening: string;
  ecoCode: string;
  hasAnalysis: boolean;
}

/** One page of archive search hits. */
export interface ArchiveSearchData {
  games: ArchiveSearchHit[];
  hasMore: boolean;
  nextOffset: number;
}

/** Aggregates row + version. The row's own fields are owned by api/supabase.ts. */
export interface AggregatesData {
  version: number;
  updatedAt: string | null;
  row: Record<string, unknown>;
}

/**
 * Compact player-profile document for the coach (few KB, shape owned by
 * api/supabase.ts). Known fields are listed; anything else the server
 * returns is passed through untouched.
 */
export interface PlayerProfileData {
  username?: string;
  updatedAt?: string | null;
  version?: number;
  [key: string]: unknown;
}

/** Current user's Firebase ID token, or null when signed out / unobtainable. */
async function currentIdToken(forceRefresh: boolean): Promise<string | null> {
  const user = auth.currentUser;
  if (!user) return null;
  try {
    return await user.getIdToken(forceRefresh);
  } catch {
    return null;
  }
}

function mapFetchError(
  err: unknown,
  signal?: AbortSignal,
  timeoutMs: number = PROXY_TIMEOUT_MS,
): SupabaseSyncError {
  if (err instanceof DOMException && err.name === 'AbortError') {
    if (signal?.aborted) {
      return new SupabaseSyncError('cancelled', 'Sync request was cancelled.');
    }
    return new SupabaseSyncError(
      'timeout',
      `Sync request timed out after ${Math.round(timeoutMs / 1000)}s. Nothing was changed locally.`,
    );
  }
  if (err instanceof TypeError) {
    return new SupabaseSyncError(
      'offline',
      'Could not reach the sync server. Check your connection — nothing was changed locally.',
    );
  }
  return new SupabaseSyncError(
    'server',
    err instanceof Error ? err.message : 'Network error reaching the sync server.',
  );
}

function serverErrorMessage(json: unknown, fallback: string): string {
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    const err = (json as Record<string, unknown>).error;
    if (typeof err === 'string' && err.trim()) return err.trim();
  }
  return fallback;
}

/**
 * One authenticated POST to the proxy. 401 handling mirrors
 * coachExplanation.ts: force-refresh the token once and retry exactly
 * once; a second 401 fails soft as `unauthorized`. `timeoutMs` overrides
 * the default 30s timeout (the profile recompute uses 55s).
 */
async function callProxy(
  action: SupabaseProxyAction,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
  timeoutMs: number = PROXY_TIMEOUT_MS,
): Promise<SupabaseSyncResult<Record<string, unknown>>> {
  const token = await currentIdToken(false);
  if (!token) {
    return fail('not-signed-in', 'Sign in to sync games with Supabase.');
  }

  const attempt = async (idToken: string): Promise<Response> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    const onCallerAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        window.clearTimeout(timer);
        throw new DOMException('Request cancelled', 'AbortError');
      }
      signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    try {
      return await fetch(SUPABASE_PROXY_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ action, ...payload }),
        signal: controller.signal,
      });
    } finally {
      window.clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
    }
  };

  let response: Response;
  try {
    response = await attempt(token);
  } catch (err) {
    return { ok: false, error: mapFetchError(err, signal, timeoutMs) };
  }

  if (response.status === 401) {
    const refreshedToken = await currentIdToken(true);
    if (refreshedToken) {
      try {
        response = await attempt(refreshedToken);
      } catch (err) {
        return { ok: false, error: mapFetchError(err, signal, timeoutMs) };
      }
    }
    if (response.status === 401) {
      return fail('unauthorized', 'Your sign-in expired. Please sign in again.', 401);
    }
  }

  let json: unknown = null;
  try {
    json = await response.json();
  } catch {
    // Empty / non-JSON body: handled below as a bad response (or, for a
    // non-2xx status, as a server error with the fallback message).
  }
  if (!response.ok) {
    return fail(
      'server',
      serverErrorMessage(json, `Supabase sync failed (HTTP ${response.status}).`),
      response.status,
    );
  }
  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    return fail('bad-response', 'Supabase proxy returned an empty or invalid response.');
  }
  return succeed(json as Record<string, unknown>);
}

// --- Response validation ---------------------------------------------------
// Server rows are validated defensively: a malformed row is dropped (and
// warned about) instead of failing the whole sync, and missing optional
// fields fall back to the same defaults cloudSync.ts uses when parsing
// Firestore docs.

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.length > 0);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function pickString(row: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    if (typeof row[key] === 'string' && (row[key] as string).length > 0) {
      return row[key] as string;
    }
  }
  return '';
}

function pickNumber(row: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    if (typeof row[key] === 'number' && Number.isFinite(row[key] as number)) {
      return row[key] as number;
    }
  }
  return 0;
}

/**
 * Normalise a game row to StoredGameRecord. Accepts both the camelCase
 * StoredGameRecord shape and the snake_case DB rows the proxy returns
 * (`id`, `end_time`, `player_color`, `player_rating`, `opponent_rating`,
 * `eco_code`). The server stores no `date` or `storedAt`, so `date` is
 * derived from `endTime` (YYYY-MM-DD) when absent.
 */
function asGameRecord(value: unknown): StoredGameRecord | null {
  if (!isRecord(value)) return null;
  const gameId = pickString(value, 'gameId', 'id');
  if (!gameId) return null;
  const endTime = pickNumber(value, 'endTime', 'end_time');
  const date =
    pickString(value, 'date') ||
    (endTime > 0 ? new Date(endTime * 1000).toISOString().slice(0, 10) : '');
  const playerColor = pickString(value, 'playerColor', 'player_color');
  const result = pickString(value, 'result');
  return {
    gameId,
    username: pickString(value, 'username'),
    url: pickString(value, 'url'),
    date,
    endTime,
    timeClass: pickString(value, 'timeClass', 'time_class') || 'rapid',
    playerColor: playerColor === 'black' ? 'black' : 'white',
    playerRating: pickNumber(value, 'playerRating', 'player_rating'),
    opponent: pickString(value, 'opponent'),
    opponentRating: pickNumber(value, 'opponentRating', 'opponent_rating'),
    result: result === 'win' || result === 'loss' ? result : 'draw',
    opening: pickString(value, 'opening'),
    ecoCode: pickString(value, 'ecoCode', 'eco_code'),
    pgn: typeof value.pgn === 'string' ? value.pgn : '',
    initialClockSec:
      typeof value.initialClockSec === 'number'
        ? value.initialClockSec
        : typeof value.initial_clock_sec === 'number'
          ? value.initial_clock_sec
          : undefined,
    incrementSec:
      typeof value.incrementSec === 'number'
        ? value.incrementSec
        : typeof value.increment_sec === 'number'
          ? value.increment_sec
          : undefined,
    storedAt: typeof value.storedAt === 'number' ? value.storedAt : Date.now(),
  };
}

/**
 * Validate the flagged-moves array of a fetched analysis. The old code
 * cast the server array wholesale, so a server-built analysis (whose
 * flagged moves carry no `id` — see api/supabase.ts) left every move with
 * `id === undefined`: the Review tab's flagged-move rows all shared the
 * same key (React duplicate-key warning) and row selection never matched.
 * Malformed entries (not an object, no numeric ply) are dropped instead
 * of crashing the render that consumes them; every kept move gets a
 * stable `id` (`<gameId>_ply_<ply>`, the same shape the browser-built
 * analysis uses). Other fields are passed through untouched so a future
 * server field (e.g. bestMoveSan) keeps flowing to the UI.
 *
 * Game context (opponent, date, time class, ...) lives on the parent
 * analysis — the stored flagged move itself carries only ply/san/evals/
 * label (see api/supabase.ts `analysisRowToClient` + `toAnalysisRow`,
 * which strip a flagged move down to key_moments). `game` carries the
 * parent's already-validated context and is filled in here whenever the
 * move's own value is blank, so a Supabase-loaded move never renders
 * "vs" with no name or a dateless row. A move's own value wins when
 * present (browser-built analyses already carry it). An opponent that
 * is blank on both sides becomes "Unknown opponent" rather than blank.
 */
interface FlaggedMoveGameContext {
  gameUrl: string;
  gameDate: string;
  endTime: number;
  timeClass: string;
  opponent: string;
  opponentRating: number;
  playerRating: number;
  playerColor: 'white' | 'black';
  result: 'win' | 'loss' | 'draw';
  opening: string;
}

function asFlaggedMoves(
  value: unknown,
  gameId: string,
  game: FlaggedMoveGameContext,
): GameAnalysisResult['flaggedMoves'] {
  if (!Array.isArray(value)) return [];
  const out: GameAnalysisResult['flaggedMoves'] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const ply =
      typeof item.ply === 'number' && Number.isFinite(item.ply) ? item.ply : null;
    if (ply === null) continue;
    const evalBeforeCp =
      typeof item.evalBeforeCp === 'number' ? item.evalBeforeCp : 0;
    const evalAfterCp = typeof item.evalAfterCp === 'number' ? item.evalAfterCp : 0;
    const nonEmptyString = (v: unknown): string | null =>
      typeof v === 'string' && v.length > 0 ? v : null;
    const positiveNumber = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
    out.push({
      ...(item as unknown as Record<string, unknown>),
      id:
        typeof item.id === 'string' && item.id.length > 0
          ? item.id
          : `${gameId}_ply_${ply}`,
      gameId,
      ply,
      // Derived from the 1-based ply — the single source of truth.
      // Never trust a stored moveNumber: the server used to compute
      // it as floor(ply/2)+1, which numbers every Black move one too
      // high (ply 14, Black's 7th move, came out as 8). Local
      // analyses compute it correctly from a 0-based index, so
      // deriving it from ply changes nothing for them.
      moveNumber: Math.floor((ply + 1) / 2),
      playedMoveSan:
        typeof item.playedMoveSan === 'string' ? item.playedMoveSan : '',
      evalBeforeCp,
      evalAfterCp,
      evalDrop:
        typeof item.evalDrop === 'number'
          ? item.evalDrop
          : evalBeforeCp - evalAfterCp,
      classification: item.classification === 'blunder' ? 'blunder' : 'mistake',
      playerColor:
        item.playerColor === 'black' || item.playerColor === 'white'
          ? item.playerColor
          : game.playerColor,
      // Game context from the parent analysis (see the doc comment above).
      gameUrl: nonEmptyString(item.gameUrl) ?? game.gameUrl,
      gameDate: nonEmptyString(item.gameDate) ?? game.gameDate,
      endTime: positiveNumber(item.endTime) ?? game.endTime,
      timeClass: nonEmptyString(item.timeClass) ?? game.timeClass,
      opponent:
        nonEmptyString(item.opponent) ?? nonEmptyString(game.opponent) ?? 'Unknown opponent',
      opponentRating: positiveNumber(item.opponentRating) ?? game.opponentRating,
      playerRating: positiveNumber(item.playerRating) ?? game.playerRating,
      result:
        item.result === 'win' || item.result === 'loss' || item.result === 'draw'
          ? item.result
          : game.result,
      opening: nonEmptyString(item.opening) ?? game.opening,
    } as GameAnalysisResult['flaggedMoves'][number]);
  }
  return out;
}

function asAnalysisResult(value: unknown): GameAnalysisResult | null {
  if (!isRecord(value) || typeof value.gameId !== 'string' || !value.gameId) return null;
  const date = typeof value.date === 'string' ? value.date : '';
  const endTime = typeof value.endTime === 'number' ? value.endTime : 0;
  const timeClass = typeof value.timeClass === 'string' ? value.timeClass : 'rapid';
  const playerColor: 'white' | 'black' =
    value.playerColor === 'black' ? 'black' : 'white';
  const playerRating = typeof value.playerRating === 'number' ? value.playerRating : 0;
  const opponent = typeof value.opponent === 'string' ? value.opponent : '';
  const opponentRating =
    typeof value.opponentRating === 'number' ? value.opponentRating : 0;
  const result: 'win' | 'loss' | 'draw' =
    value.result === 'win' || value.result === 'loss' ? value.result : 'draw';
  const opening = typeof value.opening === 'string' ? value.opening : '';
  return {
    gameId: value.gameId,
    username: typeof value.username === 'string' ? value.username : '',
    url: typeof value.url === 'string' ? value.url : '',
    date,
    endTime,
    timeClass,
    playerColor,
    playerRating,
    opponent,
    opponentRating,
    result,
    opening,
    ecoCode: typeof value.ecoCode === 'string' ? value.ecoCode : undefined,
    depth: typeof value.depth === 'number' ? value.depth : 12,
    totalPlayerMoves: typeof value.totalPlayerMoves === 'number' ? value.totalPlayerMoves : 0,
    analyzedMoves: typeof value.analyzedMoves === 'number' ? value.analyzedMoves : 0,
    skippedMoves: typeof value.skippedMoves === 'number' ? value.skippedMoves : 0,
    timePressureMoves: typeof value.timePressureMoves === 'number' ? value.timePressureMoves : undefined,
    impulseMoves: typeof value.impulseMoves === 'number' ? value.impulseMoves : undefined,
    scrambleMoves: typeof value.scrambleMoves === 'number' ? value.scrambleMoves : undefined,
    peakEvalCp: typeof value.peakEvalCp === 'number' ? value.peakEvalCp : undefined,
    hadWinningAdvantage:
      typeof value.hadWinningAdvantage === 'boolean' ? value.hadWinningAdvantage : undefined,
    evalAfterMove10Cp: typeof value.evalAfterMove10Cp === 'number' ? value.evalAfterMove10Cp : undefined,
    openingDrops: Array.isArray(value.openingDrops)
      ? (value.openingDrops as GameAnalysisResult['openingDrops'])
      : undefined,
    openingMoves: Array.isArray(value.openingMoves)
      ? (value.openingMoves as GameAnalysisResult['openingMoves'])
      : undefined,
    flaggedMoves: asFlaggedMoves(value.flaggedMoves, value.gameId, {
      gameUrl: typeof value.url === 'string' ? value.url : '',
      gameDate: date,
      endTime,
      timeClass,
      opponent,
      opponentRating,
      playerRating,
      playerColor,
      result,
      opening,
    }),
    analyzedAt: typeof value.analyzedAt === 'number' ? value.analyzedAt : Date.now(),
  };
}

function asGameArray(value: unknown, label: string): StoredGameRecord[] {
  if (!Array.isArray(value)) return [];
  const out: StoredGameRecord[] = [];
  for (const item of value) {
    const game = asGameRecord(item);
    if (game) out.push(game);
    else console.warn('[ChessCoach] Supabase sync: dropped a malformed game record in', label);
  }
  return out;
}

function asAnalysisArray(value: unknown, label: string): GameAnalysisResult[] {
  if (!Array.isArray(value)) return [];
  const out: GameAnalysisResult[] = [];
  for (const item of value) {
    const result = asAnalysisResult(item);
    if (result) out.push(result);
    else console.warn('[ChessCoach] Supabase sync: dropped a malformed analysis record in', label);
  }
  return out;
}

function parseFetchedGames(body: Record<string, unknown>, label: string): FetchedGamesData {
  return {
    games: asGameArray(body.games, label),
    analyses: asAnalysisArray(body.analyses, label),
  };
}

// --- Sync operations -------------------------------------------------------

/**
 * Delta sync: ask the server what changed since `sinceIso` (the previous
 * successful sync's `serverNow`, or null on first sync — the server
 * requires a valid timestamp, so null is sent as the epoch). The server
 * returns ONLY changed game ids (max 500 per page; this pages with
 * `offset` while `hasMore` is true) — never a full pull. Callers then
 * backfill the changed games with fetchGames().
 *
 * GAP (server-side, not fixable from this slice): the proxy reports no
 * deletions — there is no tombstone/deleted-ids concept yet — so
 * `deletedGameIds` is always []. A game deleted server-side will not be
 * removed locally by delta sync until the server slice adds that.
 *
 * On success the last-sync timestamp is persisted (from the server's
 * `serverNow`) and the local cache is trimmed to the user's chosen
 * offline window (best-effort, in the background — a prune failure never
 * fails the sync). On failure nothing is persisted and no local data is
 * touched.
 */
export async function deltaSync(
  sinceIso: string | null,
  signal?: AbortSignal,
): Promise<SupabaseSyncResult<DeltaSyncData>> {
  const since = typeof sinceIso === 'string' && sinceIso ? sinceIso : DELTA_EPOCH_ISO;
  const changed = new Set<string>();
  let aggregatesVersion = 0;
  let serverNow = new Date().toISOString();
  let offset = 0;
  for (;;) {
    const res = await callProxy('delta', { sinceIso: since, offset }, signal);
    if (!res.ok) return res;
    const body = res.data;
    for (const id of asStringArray(body.changedIds)) changed.add(id);
    for (const id of asStringArray(body.changedGameIds)) changed.add(id);
    for (const id of asStringArray(body.changedAnalysisIds)) changed.add(id);
    if (typeof body.aggregatesVersion === 'number') {
      aggregatesVersion = body.aggregatesVersion;
    }
    if (typeof body.serverNow === 'string' && body.serverNow) {
      serverNow = body.serverNow;
    }
    if (body.hasMore !== true) break;
    const nextOffset =
      typeof body.nextOffset === 'number' && Number.isFinite(body.nextOffset)
        ? Math.floor(body.nextOffset)
        : offset + 500;
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }
  const data: DeltaSyncData = {
    changedGameIds: [...changed],
    // The server reports no deletions yet (see the note above).
    deletedGameIds: [],
    aggregatesVersion,
    serverNow,
  };
  try {
    await setLastSupabaseSyncAt(data.serverNow);
  } catch (err) {
    console.warn('[ChessCoach] Supabase sync: could not persist last-sync timestamp:', err);
  }
  // Best-effort background trim; ensureLocalCache never throws, so
  // this cannot turn a successful sync into a failure.
  void ensureLocalCache();
  return succeed(data);
}

/**
 * Full game records + analyses for exactly the given ids — used for opening
 * an older game on demand and for backfilling games a delta sync reported
 * as changed. Large id lists are split into chunked proxy calls; if any
 * chunk fails, the whole call fails soft with no partial data.
 */
export async function fetchGames(
  gameIds: string[],
  signal?: AbortSignal,
): Promise<SupabaseSyncResult<FetchedGamesData>> {
  const ids = [...new Set(gameIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) return succeed({ games: [], analyses: [] });
  const games: StoredGameRecord[] = [];
  const analyses: GameAnalysisResult[] = [];
  for (let i = 0; i < ids.length; i += FETCH_GAMES_CHUNK_SIZE) {
    const chunk = ids.slice(i, i + FETCH_GAMES_CHUNK_SIZE);
    const res = await callProxy('fetch-games', { ids: chunk }, signal);
    if (!res.ok) return res;
    const parsed = parseFetchedGames(res.data, 'fetch-games');
    games.push(...parsed.games);
    analyses.push(...parsed.analyses);
  }
  return succeed({ games, analyses });
}

/**
 * One page of this user's unanalysed game ids, oldest first — the
 * Supabase-backed batch analysis pages this, then fetches the PGNs with
 * fetchGames(). `limit` is clamped to 1..500 (the server's max).
 */
export async function fetchUnanalyzedGameIds(
  limit = 500,
  offset = 0,
  signal?: AbortSignal,
): Promise<SupabaseSyncResult<UnanalyzedIdsData>> {
  const safeLimit = Number.isFinite(limit)
    ? Math.min(Math.max(Math.floor(limit), 1), 500)
    : 500;
  const safeOffset = Number.isFinite(offset) ? Math.max(Math.floor(offset), 0) : 0;
  const res = await callProxy(
    'unanalyzed-ids',
    { limit: safeLimit, offset: safeOffset },
    signal,
  );
  if (!res.ok) return res;
  return succeed({
    gameIds: asStringArray(res.data.gameIds),
    total: typeof res.data.total === 'number' ? res.data.total : 0,
    hasMore: res.data.hasMore === true,
    nextOffset:
      typeof res.data.nextOffset === 'number' ? res.data.nextOffset : safeOffset,
  });
}

/**
 * The most recent games + analyses, newest first — used for the initial
 * cache fill. `limit` is clamped to 1..500 (the server's max;
 * default 500). `offset` pages through older games.
 */
export async function fetchRecentGames(
  limit = 500,
  offset = 0,
  signal?: AbortSignal,
): Promise<SupabaseSyncResult<FetchedGamesData>> {
  const safeLimit = Number.isFinite(limit)
    ? Math.min(Math.max(Math.floor(limit), 1), 500)
    : 500;
  const safeOffset = Number.isFinite(offset) ? Math.max(Math.floor(offset), 0) : 0;
  const res = await callProxy(
    'fetch-recent',
    { limit: safeLimit, offset: safeOffset },
    signal,
  );
  if (!res.ok) return res;
  return succeed(parseFetchedGames(res.data, 'fetch-recent'));
}

/** Parse one archive search hit defensively; malformed rows are dropped. */
function asArchiveSearchHit(value: unknown): ArchiveSearchHit | null {
  if (!isRecord(value)) return null;
  const gameId = pickString(value, 'gameId', 'id');
  if (!gameId) return null;
  const result = pickString(value, 'result');
  return {
    gameId,
    playedAt: typeof value.playedAt === 'string' ? value.playedAt : null,
    endTime: pickNumber(value, 'endTime'),
    date: pickString(value, 'date'),
    opponent: pickString(value, 'opponent'),
    opponentRating: pickNumber(value, 'opponentRating'),
    userRating: pickNumber(value, 'userRating'),
    result: result === 'win' || result === 'loss' ? result : 'draw',
    timeClass: pickString(value, 'timeClass') || 'rapid',
    opening: pickString(value, 'opening'),
    ecoCode: pickString(value, 'ecoCode'),
    hasAnalysis: value.hasAnalysis === true,
  };
}

/**
 * Search the full Supabase archive (all 8,318 games), not just the local
 * cache. Headers only — the server never returns PGNs for this action, so
 * a search can never download the whole library. `limit` is clamped to
 * 1..50 (the server's max; default 20). Pass `offset` = the previous
 * page's `nextOffset` while `hasMore` is true.
 */
export async function searchArchiveGames(
  filters: ArchiveSearchFilters,
  limit = 20,
  offset = 0,
  signal?: AbortSignal,
): Promise<SupabaseSyncResult<ArchiveSearchData>> {
  const safeLimit = Number.isFinite(limit)
    ? Math.min(Math.max(Math.floor(limit), 1), 50)
    : 20;
  const safeOffset = Number.isFinite(offset) ? Math.max(Math.floor(offset), 0) : 0;
  const payload: Record<string, unknown> = { limit: safeLimit, offset: safeOffset };
  if (filters.opponent?.trim()) payload.opponent = filters.opponent.trim();
  if (filters.from?.trim()) payload.from = filters.from.trim();
  if (filters.to?.trim()) payload.to = filters.to.trim();
  if (filters.timeClass) payload.timeClass = filters.timeClass;
  if (filters.result) payload.result = filters.result;
  if (filters.opening?.trim()) payload.opening = filters.opening.trim();
  if (filters.sort) payload.sort = filters.sort;
  const res = await callProxy('search-games', payload, signal);
  if (!res.ok) return res;
  const games: ArchiveSearchHit[] = [];
  if (Array.isArray(res.data.games)) {
    for (const item of res.data.games) {
      const hit = asArchiveSearchHit(item);
      if (hit) games.push(hit);
      else console.warn('[ChessCoach] Supabase sync: dropped a malformed archive search hit');
    }
  }
  return succeed({
    games,
    hasMore: res.data.hasMore === true,
    nextOffset:
      typeof res.data.nextOffset === 'number' ? res.data.nextOffset : safeOffset + games.length,
  });
}

/**
 * Upsert one game via the proxy (used by the offline outbox flush path).
 * The payload is the full stored record, PGN included — the server owns
 * the upsert. Returns the gameId on success.
 */
export async function pushGame(
  game: StoredGameRecord,
  signal?: AbortSignal,
): Promise<SupabaseSyncResult<{ gameId: string }>> {
  const res = await callProxy('push-game', { game }, signal);
  if (!res.ok) return res;
  return succeed({ gameId: game.gameId });
}

/**
 * Upsert one analysis via the proxy (used by the offline outbox flush
 * path). The payload is the stored analysis result as-is: its `flaggedMoves`
 * array is the compact eval payload (only flagged moves carry evals).
 * Full per-ply evals (`GameFullEvalRecord`, stored locally in meta) are
 * NOT pushed — they stay local-only. `fromCache` is stripped.
 */
export async function pushAnalysis(
  result: GameAnalysisResult,
  signal?: AbortSignal,
): Promise<SupabaseSyncResult<{ gameId: string }>> {
  const { fromCache: _fromCache, ...analysis } = result;
  const res = await callProxy('push-analysis', { analysis }, signal);
  if (!res.ok) return res;
  return succeed({ gameId: result.gameId });
}

/**
 * The aggregates row + its version (used to decide whether locally cached
 * aggregates are stale after a delta sync reports a new version).
 */
export async function fetchAggregates(
  signal?: AbortSignal,
): Promise<SupabaseSyncResult<AggregatesData>> {
  const res = await callProxy('aggregates', {}, signal);
  if (!res.ok) return res;
  // Server returns `{ aggregates: row | null, serverNow }`; null means no
  // aggregates row exists yet — that is a valid empty result, not an error.
  if (res.data.aggregates === null || res.data.aggregates === undefined) {
    return succeed({ version: 0, updatedAt: null, row: {} });
  }
  if (!isRecord(res.data.aggregates)) {
    return fail('bad-response', 'Supabase proxy returned an invalid aggregates row.');
  }
  const body = res.data.aggregates;
  const { version, updatedAt, updated_at, ...row } = body;
  return succeed({
    version: typeof version === 'number' ? version : 0,
    updatedAt:
      typeof updatedAt === 'string'
        ? updatedAt
        : typeof updated_at === 'string'
          ? updated_at
          : null,
    row,
  });
}

/** The compact player-profile document (few KB) for the coach. Returns an empty object when no profile row exists yet. */
export async function getPlayerProfile(
  signal?: AbortSignal,
): Promise<SupabaseSyncResult<PlayerProfileData>> {
  const res = await callProxy('player-profile', {}, signal);
  if (!res.ok) return res;
  // Server returns `{ playerProfile: row | null, serverNow }`.
  if (res.data.playerProfile === null || res.data.playerProfile === undefined) {
    return succeed({});
  }
  const doc = isRecord(res.data.playerProfile)
    ? res.data.playerProfile
    : isRecord(res.data.profile)
      ? res.data.profile
      : null;
  if (!doc) {
    return fail('bad-response', 'Supabase proxy returned an invalid player-profile row.');
  }
  return succeed(doc as PlayerProfileData);
}

/** Exact Supabase row counts for this user (games + analyses). */
export interface CloudCountsData {
  games: number;
  analyses: number;
}

/**
 * True cloud counts from the proxy's `counts` action (PostgREST exact
 * counts — no rows fetched). Used for the Settings "archived · analyzed
 * in cloud" figures, which used to show the size of the phone's
 * known-ids cache (500 after the first-run fill) instead of the real
 * library. Fails soft: callers keep the known-ids numbers on any error.
 */
export async function fetchCloudCounts(
  signal?: AbortSignal,
): Promise<SupabaseSyncResult<CloudCountsData>> {
  const res = await callProxy('counts', {}, signal);
  if (!res.ok) return res;
  const games = typeof res.data.games === 'number' ? res.data.games : 0;
  const analyses = typeof res.data.analyses === 'number' ? res.data.analyses : 0;
  return succeed({ games, analyses });
}

/** Fresh aggregates + player profile returned by a manual recompute. */
export interface RecomputeProfileData {
  profile: PlayerProfileData;
  aggregates: Record<string, unknown>;
  serverNow: string;
}

/**
 * Manual coach-profile refresh: asks the proxy to recompute the stored
 * aggregates + compact player profile from all of this user's games +
 * analyses and returns the fresh result. The coach reads the stored
 * profile on its next call, so a success here means the next coach
 * reply uses the new profile (rating, aim, top leaks). Fails soft —
 * on any error (including the 55s timeout) the caller keeps the old
 * profile and shows the error with a "try again" hint.
 */
export async function recomputeCoachProfile(
  signal?: AbortSignal,
): Promise<SupabaseSyncResult<RecomputeProfileData>> {
  const res = await callProxy(
    'recompute-profile',
    {},
    signal,
    RECOMPUTE_PROFILE_TIMEOUT_MS,
  );
  if (!res.ok) return res;
  if (!isRecord(res.data.playerProfile)) {
    return fail('bad-response', 'Supabase proxy returned an invalid player profile.');
  }
  return succeed({
    profile: res.data.playerProfile as PlayerProfileData,
    aggregates: isRecord(res.data.aggregates) ? res.data.aggregates : {},
    serverNow: typeof res.data.serverNow === 'string' ? res.data.serverNow : '',
  });
}

// --- Local cache window + offline pins -------------------------------------
//
// The device keeps a rolling window of recent games for offline access
// (a flight, no signal) — it does NOT keep the whole library: 8,318 games
// with PGNs and full evals would be slow to hydrate and heavy on storage,
// especially on a phone. The window is a user choice (Settings): 3 months
// (default), 6 months or 12 months. Pinned games are exempt from pruning
// whatever their date, so a few chosen old games stay available offline
// without widening the whole window.

/** The user's chosen offline window, in days (90 when never set/invalid). */
export async function getOfflineWindowDays(): Promise<number> {
  try {
    const stored = await getMeta<unknown>(OFFLINE_WINDOW_DAYS_META_KEY);
    if (
      typeof stored === 'number' &&
      (OFFLINE_WINDOW_DAYS_OPTIONS as readonly number[]).includes(stored)
    ) {
      return stored;
    }
  } catch {
    // Fall through to the default.
  }
  return DEFAULT_OFFLINE_WINDOW_DAYS;
}

export async function setOfflineWindowDays(days: number): Promise<void> {
  const safe = (OFFLINE_WINDOW_DAYS_OPTIONS as readonly number[]).includes(days)
    ? days
    : DEFAULT_OFFLINE_WINDOW_DAYS;
  await setMeta(OFFLINE_WINDOW_DAYS_META_KEY, safe);
}

/**
 * Trim the local library to the chosen offline window (default: the
 * stored choice, 90 days when unset), keeping pinned games whatever their
 * date. Called automatically (best-effort, in the background) after a
 * successful deltaSync, and exported so a caller can run it standalone
 * (e.g. after the user narrows the window). Never throws: a prune failure
 * is returned as `{ ok: false, error }` with code `local`.
 */
export async function ensureLocalCache(
  days?: number,
): Promise<SupabaseSyncResult<PruneResult>> {
  try {
    const windowDays = days ?? (await getOfflineWindowDays());
    const cutoff = new Date(Date.now() - windowDays * 86_400_000).toISOString();
    const pinned = new Set(await getPinnedGameIds());
    const pruned = await pruneGamesOlderThan(cutoff, pinned);
    return succeed(pruned);
  } catch (err) {
    console.warn('[ChessCoach] Supabase cache prune failed:', err);
    return fail(
      'local',
      err instanceof Error ? err.message : 'Could not prune the local game cache.',
    );
  }
}

/**
 * Trim the local library to the last ~3 months (90 days) of games.
 * Kept for existing callers; new code should use ensureLocalCache(),
 * which honours the user's chosen offline window and pinned games.
 */
export async function ensureThreeMonthCache(): Promise<SupabaseSyncResult<PruneResult>> {
  return ensureLocalCache(THREE_MONTH_CACHE_DAYS);
}

/**
 * Fill the local cache out to the chosen offline window by paging the
 * most-recent games from Supabase until the oldest fetched game is older
 * than the window (or the library runs out), saving each page's games and
 * analyses to IndexedDB. Used on first sync and when the user widens the
 * window. Stops on the first failed page and returns what was saved so
 * far — a partial fill is still useful, and the next sync's delta covers
 * anything newer that arrived meanwhile.
 */
export async function fillCacheWindow(
  days?: number,
  signal?: AbortSignal,
): Promise<
  SupabaseSyncResult<{
    games: number;
    analyses: number;
    gameIds: string[];
    analysisIds: string[];
  }>
> {
  const windowDays = days ?? (await getOfflineWindowDays());
  const cutoffSec = Math.floor((Date.now() - windowDays * 86_400_000) / 1000);
  let savedGames = 0;
  let savedAnalyses = 0;
  const gameIds: string[] = [];
  const analysisIds: string[] = [];
  let offset = 0;
  for (;;) {
    if (signal?.aborted) {
      return fail('cancelled', 'Offline cache fill was cancelled.');
    }
    const page = await fetchRecentGames(500, offset, signal);
    if (!page.ok) {
      // A partial fill is still useful — report what was saved.
      if (savedGames + savedAnalyses > 0) {
        return succeed({ games: savedGames, analyses: savedAnalyses, gameIds, analysisIds });
      }
      return page;
    }
    const games = page.data.games;
    if (games.length === 0) break;
    let oldestEndTime = Number.POSITIVE_INFINITY;
    for (const g of games) {
      await saveGameRecord(g);
      savedGames += 1;
      gameIds.push(g.gameId);
      if (g.endTime > 0 && g.endTime < oldestEndTime) oldestEndTime = g.endTime;
    }
    for (const a of page.data.analyses) {
      await saveAnalysisResult(a);
      savedAnalyses += 1;
      analysisIds.push(a.gameId);
    }
    offset += games.length;
    // Oldest game on this page is already outside the window: the cache
    // now reaches back far enough; stop paging.
    if (oldestEndTime <= cutoffSec || games.length < 500) break;
  }
  return succeed({ games: savedGames, analyses: savedAnalyses, gameIds, analysisIds });
}
