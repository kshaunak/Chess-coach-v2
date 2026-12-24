import { auth } from '../firebase.ts';
import type { GameAnalysisResult, StoredGameRecord } from '../types/chess.ts';
import {
  pruneGamesOlderThan,
  setLastSupabaseSyncAt,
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
 *
 *   Error responses: any non-2xx status, with an optional `{ error: string }`
 *   JSON body whose message is surfaced to the caller.
 * ---------------------------------------------------------------------------
 */

export const SUPABASE_PROXY_URL = '/api/supabase';
export const PROXY_TIMEOUT_MS = 30_000;
/** Local cache window: the app keeps only the last ~3 months of games. */
export const THREE_MONTH_CACHE_DAYS = 90;
/** fetchGames splits large id lists into proxy calls of at most this size (the server caps `ids` at 500). */
export const FETCH_GAMES_CHUNK_SIZE = 500;
/** First-sync delta watermark: the server requires a valid `sinceIso`, so "no previous sync" means the epoch. */
export const DELTA_EPOCH_ISO = '1970-01-01T00:00:00.000Z';

export type SupabaseProxyAction =
  | 'delta'
  | 'fetch-games'
  | 'unanalyzed-ids'
  | 'fetch-recent'
  | 'push-game'
  | 'push-analysis'
  | 'aggregates'
  | 'player-profile';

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

function mapFetchError(err: unknown, signal?: AbortSignal): SupabaseSyncError {
  if (err instanceof DOMException && err.name === 'AbortError') {
    if (signal?.aborted) {
      return new SupabaseSyncError('cancelled', 'Sync request was cancelled.');
    }
    return new SupabaseSyncError(
      'timeout',
      'Sync request timed out after 30s. Nothing was changed locally.',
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
 * once; a second 401 fails soft as `unauthorized`.
 */
async function callProxy(
  action: SupabaseProxyAction,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<SupabaseSyncResult<Record<string, unknown>>> {
  const token = await currentIdToken(false);
  if (!token) {
    return fail('not-signed-in', 'Sign in to sync games with Supabase.');
  }

  const attempt = async (idToken: string): Promise<Response> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), PROXY_TIMEOUT_MS);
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
    return { ok: false, error: mapFetchError(err, signal) };
  }

  if (response.status === 401) {
    const refreshedToken = await currentIdToken(true);
    if (refreshedToken) {
      try {
        response = await attempt(refreshedToken);
      } catch (err) {
        return { ok: false, error: mapFetchError(err, signal) };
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

function asAnalysisResult(value: unknown): GameAnalysisResult | null {
  if (!isRecord(value) || typeof value.gameId !== 'string' || !value.gameId) return null;
  return {
    gameId: value.gameId,
    username: typeof value.username === 'string' ? value.username : '',
    url: typeof value.url === 'string' ? value.url : '',
    date: typeof value.date === 'string' ? value.date : '',
    endTime: typeof value.endTime === 'number' ? value.endTime : 0,
    timeClass: typeof value.timeClass === 'string' ? value.timeClass : 'rapid',
    playerColor: value.playerColor === 'black' ? 'black' : 'white',
    playerRating: typeof value.playerRating === 'number' ? value.playerRating : 0,
    opponent: typeof value.opponent === 'string' ? value.opponent : '',
    opponentRating: typeof value.opponentRating === 'number' ? value.opponentRating : 0,
    result: value.result === 'win' || value.result === 'loss' ? value.result : 'draw',
    opening: typeof value.opening === 'string' ? value.opening : '',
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
    flaggedMoves: Array.isArray(value.flaggedMoves)
      ? (value.flaggedMoves as GameAnalysisResult['flaggedMoves'])
      : [],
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
 * `serverNow`) and the local cache is trimmed to the last ~3 months
 * (best-effort, in the background — a prune failure never fails the sync).
 * On failure nothing is persisted and no local data is touched.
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
  // Best-effort background trim; ensureThreeMonthCache never throws, so
  // this cannot turn a successful sync into a failure.
  void ensureThreeMonthCache();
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
 * 3-month cache fill. `limit` is clamped to 1..500 (the server's max;
 * default 500).
 */
export async function fetchRecentGames(
  limit = 500,
  signal?: AbortSignal,
): Promise<SupabaseSyncResult<FetchedGamesData>> {
  const safeLimit = Number.isFinite(limit)
    ? Math.min(Math.max(Math.floor(limit), 1), 500)
    : 500;
  const res = await callProxy('fetch-recent', { limit: safeLimit }, signal);
  if (!res.ok) return res;
  return succeed(parseFetchedGames(res.data, 'fetch-recent'));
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

// --- Local 3-month cache ---------------------------------------------------

/**
 * Trim the local library to the last ~3 months (90 days) of games, using
 * db.ts's pruneGamesOlderThan. Called automatically (best-effort, in the
 * background) after a successful deltaSync, and exported so a caller can
 * run it standalone (e.g. on first cache fill). Never throws: a prune
 * failure is returned as `{ ok: false, error }` with code `local`.
 */
export async function ensureThreeMonthCache(): Promise<SupabaseSyncResult<PruneResult>> {
  try {
    const cutoff = new Date(Date.now() - THREE_MONTH_CACHE_DAYS * 86_400_000).toISOString();
    const pruned = await pruneGamesOlderThan(cutoff);
    return succeed(pruned);
  } catch (err) {
    console.warn('[ChessCoach] Supabase cache prune failed:', err);
    return fail(
      'local',
      err instanceof Error ? err.message : 'Could not prune the local game cache.',
    );
  }
}
