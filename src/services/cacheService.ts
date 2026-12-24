import type { GameAnalysisResult, MoveExplanation } from '../types/chess.ts';

/**
 * LEGACY localStorage cache — nothing in the app imports this anymore
 * (IndexedDB in services/db.ts is the store of record). Kept only so old
 * callers keep compiling. It reads/writes the ENTIRE payload on every call,
 * so it is hard-capped below: it must never be used to hold a full history
 * (8500+ games would blow the ~5MB localStorage quota and crash the tab).
 */
const CACHE_KEY = 'chess_coach_analysis_cache_v1';
const ENGINE_DEPTH = 12;
/** Max games kept in this legacy cache; oldest entries are dropped first. */
const MAX_CACHED_GAMES = 300;

interface CachePayload {
  version: number;
  depth: number;
  games: Record<string, GameAnalysisResult>;
  explanations?: Record<string, MoveExplanation>;
}

function readCache(): CachePayload {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    if (!raw) {
      return { version: 1, depth: ENGINE_DEPTH, games: {}, explanations: {} };
    }
    const parsed = JSON.parse(raw) as Partial<CachePayload>;
    if (
      parsed.version !== 1 ||
      parsed.depth !== ENGINE_DEPTH ||
      typeof parsed.games !== 'object' ||
      parsed.games === null
    ) {
      return { version: 1, depth: ENGINE_DEPTH, games: {}, explanations: {} };
    }
    return {
      version: 1,
      depth: ENGINE_DEPTH,
      games: parsed.games,
      explanations:
        typeof parsed.explanations === 'object' && parsed.explanations !== null
          ? parsed.explanations
          : {},
    };
  } catch {
    return { version: 1, depth: ENGINE_DEPTH, games: {}, explanations: {} };
  }
}

function writeCache(payload: CachePayload): void {
  // Hard cap: never persist more than MAX_CACHED_GAMES games to localStorage,
  // even if the caller added more — an uncapped payload is what used to
  // exhaust the quota and crash the tab on large histories.
  const entries = Object.entries(payload.games);
  if (entries.length > MAX_CACHED_GAMES) {
    const keep = entries
      .sort((a, b) => (b[1].analyzedAt ?? 0) - (a[1].analyzedAt ?? 0))
      .slice(0, MAX_CACHED_GAMES);
    payload = { ...payload, games: Object.fromEntries(keep) };
  }
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(payload));
  } catch {
    // If localStorage is full, prune oldest entries and retry once.
    try {
      const entries = Object.entries(payload.games).sort(
        (a, b) => (a[1].analyzedAt ?? 0) - (b[1].analyzedAt ?? 0),
      );
      const keep = entries.slice(Math.floor(entries.length / 2));
      const trimmed: CachePayload = {
        version: payload.version,
        depth: payload.depth,
        games: Object.fromEntries(keep),
        explanations: payload.explanations ?? {},
      };
      window.localStorage.setItem(CACHE_KEY, JSON.stringify(trimmed));
    } catch {
      // Ignore storage quota errors silently; analysis still runs in memory.
    }
  }
}

export function getCachedGame(gameId: string): GameAnalysisResult | null {
  const payload = readCache();
  const entry = payload.games[gameId];
  if (!entry) return null;
  return { ...entry, fromCache: true };
}

export function setCachedGame(result: GameAnalysisResult): void {
  const payload = readCache();
  const toStore: GameAnalysisResult = { ...result, fromCache: undefined };
  payload.games[result.gameId] = toStore;
  writeCache(payload);
}

export function getCachedGameCount(): number {
  const payload = readCache();
  return Object.keys(payload.games).length;
}

export function getCachedGamesForUsername(username: string): GameAnalysisResult[] {
  const normalized = username.trim().toLowerCase();
  if (!normalized) return [];
  const payload = readCache();
  return Object.values(payload.games)
    .filter((game) => game.username.toLowerCase() === normalized)
    .sort((a, b) => b.endTime - a.endTime)
    .map((game) => ({ ...game, fromCache: true }));
}

export function clearAnalysisCache(): void {
  try {
    window.localStorage.removeItem(CACHE_KEY);
  } catch {
    // Ignore storage removal errors.
  }
}

export function makeExplanationCacheKey(gameId: string, ply: number): string {
  return `${gameId}_${ply}`;
}

export function getCachedExplanation(
  gameId: string,
  ply: number,
): MoveExplanation | null {
  const payload = readCache();
  const key = makeExplanationCacheKey(gameId, ply);
  return payload.explanations?.[key] ?? null;
}

export function setCachedExplanation(
  gameId: string,
  ply: number,
  explanation: MoveExplanation,
): void {
  const payload = readCache();
  const key = makeExplanationCacheKey(gameId, ply);
  payload.explanations = {
    ...(payload.explanations ?? {}),
    [key]: explanation,
  };
  writeCache(payload);
}
