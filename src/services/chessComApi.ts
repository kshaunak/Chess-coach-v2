import type { ChessComRawGame } from '../types/chess.ts';

const CHESS_COM_API_BASE = 'https://api.chess.com/pub/player';

export type ChessComErrorKind = 'cors' | 'not_found' | 'rate_limit' | 'network' | 'invalid' | 'empty';

export class ChessComApiError extends Error {
  readonly kind: ChessComErrorKind;
  readonly detail?: string;

  constructor(kind: ChessComErrorKind, message: string, detail?: string) {
    super(message);
    this.name = 'ChessComApiError';
    this.kind = kind;
    this.detail = detail;
  }
}

interface ArchivesResponse {
  archives?: string[];
}

interface MonthlyGamesResponse {
  games?: ChessComRawGame[];
}

function classifyFetchError(err: unknown, url: string): ChessComApiError {
  if (err instanceof ChessComApiError) {
    return err;
  }
  if (err instanceof DOMException && err.name === 'AbortError') {
    return new ChessComApiError('network', 'Request was cancelled.');
  }

  const rawMessage = err instanceof Error ? err.message : String(err);
  const looksLikeCorsOrNetwork =
    err instanceof TypeError ||
    /failed to fetch|networkerror|load failed|cors/i.test(rawMessage);

  if (looksLikeCorsOrNetwork) {
    return new ChessComApiError(
      'cors',
      'Could not reach the Chess.com API from this browser. This is usually a CORS restriction, a browser privacy extension blocking api.chess.com, or a network issue.',
      `Blocked or failed request to ${url}. Try disabling strict tracker blockers for this page, check your connection, or retry in a browser that allows public CORS requests to api.chess.com.`,
    );
  }

  return new ChessComApiError(
    'network',
    'Unexpected error while contacting Chess.com.',
    rawMessage,
  );
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      mode: 'cors',
      headers: {
        Accept: 'application/json',
      },
      signal,
    });
  } catch (err) {
    throw classifyFetchError(err, url);
  }

  if (response.type === 'opaque') {
    throw new ChessComApiError(
      'cors',
      'The browser returned an opaque response blocked by CORS policy when fetching from Chess.com.',
      `Blocked request: ${url}`,
    );
  }

  if (response.status === 404) {
    throw new ChessComApiError(
      'not_found',
      'Chess.com player not found. Check the username spelling and try again.',
    );
  }

  if (response.status === 429) {
    throw new ChessComApiError(
      'rate_limit',
      'Chess.com temporarily rate-limited requests. Wait a few seconds and try again.',
    );
  }

  if (!response.ok) {
    throw new ChessComApiError(
      'network',
      `Chess.com returned HTTP ${response.status} while loading game archives.`,
      url,
    );
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new ChessComApiError(
      'invalid',
      'Chess.com returned an unexpected response format that could not be parsed.',
    );
  }
}

export function extractGameId(game: ChessComRawGame): string {
  if (game.uuid) {
    return `chesscom_${game.uuid}`;
  }
  const match = game.url.match(/\/game\/(?:live|daily)\/(\d+)/i);
  if (match?.[1]) {
    return `chesscom_${match[1]}`;
  }
  return `chesscom_${game.url.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

export interface FetchRecentGamesOptions {
  username: string;
  /** Maximum number of games to return (null/undefined = no cap when filtering by monthsBack/maxDaysAgo) */
  limit?: number | null;
  /** When set, pulls enough monthly archives to cover this rolling window of days and filters by end_time */
  maxDaysAgo?: number | null;
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
}

export async function fetchRecentChessComGames({
  username,
  limit = null,
  maxDaysAgo = 90,
  signal,
  onStatus,
}: FetchRecentGamesOptions): Promise<ChessComRawGame[]> {
  const cleaned = username.trim().toLowerCase();
  if (!cleaned || cleaned === 'your_username') {
    throw new ChessComApiError(
      'invalid',
      'Enter your real Chess.com username before starting analysis.',
    );
  }

  const archivesUrl = `${CHESS_COM_API_BASE}/${encodeURIComponent(cleaned)}/games/archives`;

  onStatus?.(`Loading monthly game archives for ${cleaned}...`);
  const archivesData = await fetchJson<ArchivesResponse>(archivesUrl, signal);
  const archives = Array.isArray(archivesData.archives) ? archivesData.archives : [];

  if (archives.length === 0) {
    throw new ChessComApiError(
      'empty',
      `No public game archives found for "${cleaned}".`,
    );
  }

  // Pull enough monthly archives to cover a rolling 3-month (90-day) window cleanly,
  // or fall back to the latest 2 archives when using count-only mode.
  const useDateWindow = typeof maxDaysAgo === 'number' && maxDaysAgo > 0;
  const archiveCount = useDateWindow ? Math.min(archives.length, Math.ceil(maxDaysAgo / 28) + 1) : 2;
  const latestArchives = archives.slice(-archiveCount).reverse();
  const cutoffSec = useDateWindow ? Math.floor(Date.now() / 1000) - maxDaysAgo * 86400 : 0;

  const collected: ChessComRawGame[] = [];

  for (let i = 0; i < latestArchives.length; i++) {
    if (signal?.aborted) {
      throw new ChessComApiError('network', 'Request was cancelled.');
    }
    const archiveUrl = latestArchives[i];
    const parts = archiveUrl.split('/');
    const monthLabel = parts.length >= 2 ? `${parts[parts.length - 2]}-${parts[parts.length - 1]}` : 'archive';
    onStatus?.(`Fetching games from ${monthLabel} (${i + 1} of ${latestArchives.length})...`);

    const monthlyData = await fetchJson<MonthlyGamesResponse>(archiveUrl, signal);
    if (Array.isArray(monthlyData.games)) {
      collected.push(...monthlyData.games);
    }
  }

  // Filter to standard chess games with PGN data, optional rolling date window, deduplicate, and sort newest first.
  const seenIds = new Set<string>();
  let filtered = collected
    .filter((game) => {
      if (!game.pgn || !game.pgn.trim()) return false;
      if (game.rules && game.rules !== 'chess') return false;
      if (useDateWindow && (game.end_time ?? 0) < cutoffSec) return false;
      const id = extractGameId(game);
      if (seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    })
    .sort((a, b) => (b.end_time ?? 0) - (a.end_time ?? 0));

  if (typeof limit === 'number' && limit > 0) {
    filtered = filtered.slice(0, Math.floor(limit));
  }

  if (filtered.length === 0) {
    const windowDesc = useDateWindow ? `the last ${Math.round(maxDaysAgo / 30)} months` : 'the latest 2 monthly archives';
    throw new ChessComApiError(
      'empty',
      `No standard chess games with PGN data were found in ${windowDesc} for "${cleaned}".`,
    );
  }

  return filtered;
}

interface ChessComStatsResponse {
  chess_rapid?: { last?: { rating?: number } };
  chess_blitz?: { last?: { rating?: number } };
  chess_bullet?: { last?: { rating?: number } };
  chess_daily?: { last?: { rating?: number } };
}

export async function fetchChessComPlayerStats(
  username: string,
  signal?: AbortSignal,
): Promise<{ rapid?: number; blitz?: number; bullet?: number; daily?: number }> {
  const cleaned = username.trim().toLowerCase();
  if (!cleaned || cleaned === 'your_username') return {};
  const url = `${CHESS_COM_API_BASE}/${encodeURIComponent(cleaned)}/stats`;
  const data = await fetchJson<ChessComStatsResponse>(url, signal);
  return {
    rapid: data.chess_rapid?.last?.rating,
    blitz: data.chess_blitz?.last?.rating,
    bullet: data.chess_bullet?.last?.rating,
    daily: data.chess_daily?.last?.rating,
  };
}

export interface ChessComArchiveEntry {
  url: string;
  monthKey: string; // YYYY-MM
}

/** Returns all public monthly archive URLs for a Chess.com user, newest first. */
export async function fetchChessComArchives(
  username: string,
  signal?: AbortSignal,
): Promise<ChessComArchiveEntry[]> {
  const cleaned = username.trim().toLowerCase();
  if (!cleaned || cleaned === 'your_username') {
    throw new ChessComApiError('invalid', 'Enter your real Chess.com username first.');
  }
  const url = `${CHESS_COM_API_BASE}/${encodeURIComponent(cleaned)}/games/archives`;
  const data = await fetchJson<ArchivesResponse>(url, signal);
  const archives = Array.isArray(data.archives) ? data.archives : [];
  return archives
    .map((archiveUrl) => {
      const parts = archiveUrl.split('/');
      const monthKey =
        parts.length >= 2 ? `${parts[parts.length - 2]}-${parts[parts.length - 1]}` : archiveUrl;
      return { url: archiveUrl, monthKey };
    })
    .reverse();
}

/** Fetches all valid standard chess games from a single monthly archive URL, newest first. */
export async function fetchChessComMonthGames(
  archiveUrl: string,
  signal?: AbortSignal,
): Promise<ChessComRawGame[]> {
  let monthlyData: MonthlyGamesResponse | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      monthlyData = await fetchJson<MonthlyGamesResponse>(archiveUrl, signal);
      break;
    } catch (err) {
      if (err instanceof ChessComApiError && err.kind === 'rate_limit' && attempt < 2 && !signal?.aborted) {
        const delayMs = 900 * (attempt + 1);
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            window.clearTimeout(timer);
            reject(new ChessComApiError('network', 'Request was cancelled.'));
          };
          const timer = window.setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          }, delayMs);
          signal?.addEventListener('abort', onAbort, { once: true });
        });
        continue;
      }
      throw err;
    }
  }
  const raw = Array.isArray(monthlyData?.games) ? monthlyData.games : [];
  const seen = new Set<string>();
  return raw
    .filter((game) => {
      if (!game.pgn || !game.pgn.trim()) return false;
      if (game.rules && game.rules !== 'chess') return false;
      const id = extractGameId(game);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .sort((a, b) => (b.end_time ?? 0) - (a.end_time ?? 0));
}

/** Fast check for newly finished games using only the most recent monthly archive (and previous if empty). */
export async function fetchLatestChessComGames(
  username: string,
  signal?: AbortSignal,
): Promise<ChessComRawGame[]> {
  const archives = await fetchChessComArchives(username, signal);
  if (archives.length === 0) return [];
  const latest = await fetchChessComMonthGames(archives[0].url, signal);
  if (latest.length >= 10 || archives.length === 1) return latest;
  const previous = await fetchChessComMonthGames(archives[1].url, signal);
  const seen = new Set(latest.map(extractGameId));
  return [...latest, ...previous.filter((g) => !seen.has(extractGameId(g)))].sort(
    (a, b) => (b.end_time ?? 0) - (a.end_time ?? 0),
  );
}

