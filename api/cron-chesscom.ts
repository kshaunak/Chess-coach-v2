/**
 * Vercel cron endpoint (`/api/cron-chesscom`, daily 02:00 UTC — see
 * vercel.json). Pulls newly finished Chess.com games into Supabase and
 * recomputes aggregates. It NEVER stores analysis — analysis happens in
 * the browser and is uploaded later via `/api/supabase` push-analysis.
 *
 * CRON AUTH (chosen mechanism)
 * -----------------------------
 * - If `CRON_SECRET` is set, the request must carry
 *   `Authorization: Bearer <CRON_SECRET>`. Set the same secret on the
 *   Vercel cron configuration / environment so scheduled runs pass it.
 * - If `CRON_SECRET` is NOT set, the request must carry Vercel's own cron
 *   header `x-vercel-cron: 1`, which Vercel adds to invocations it
 *   triggers from vercel.json `crons` and which cannot be spoofed from
 *   outside Vercel's edge (it is stripped on external requests).
 * Either way an unauthenticated request gets 401. Prefer setting
 * CRON_SECRET in production; the header fallback exists so the scheduled
 * job works with no extra configuration.
 *
 * USER / USERNAME RESOLUTION (single-user app)
 * --------------------------------------------
 * The cron has no Firebase token, so it cannot derive a uid from auth.
 * It resolves the user in this order:
 * 1. `?uid=` query param (manual runs / a future multi-user scheduler).
 * 2. `CHESS_COM_UID` env var (the Firebase uid to sync).
 * The username is then resolved in this order:
 * 1. The user's stored `player_profiles` row (`profile.username` —
 *    populated by recomputeAggregates from the games already synced).
 * 2. The most recent stored game row (the username on the user's colour).
 * 3. `CHESS_COM_USERNAME` env var.
 * 4. `?username=` query param.
 * The app should store the Chess.com username in the user's settings row
 * (Firestore, where settings already live) and pass it as `?username=`
 * or set `CHESS_COM_USERNAME`; no new table was invented for it.
 *
 * SCOPE: by default only the latest 2 monthly archives are fetched (new
 * games since the last run). Full backfill is the browser import's job;
 * pass `?full=1` on a manual run to fetch every archive instead. Only
 * games not already present (checked by id) are upserted.
 *
 * Chess.com fetching here re-implements the small archive logic from
 * src/services/chessComApi.ts (archives list → monthly games, 429 retry,
 * standard-chess + PGN filter, dedupe, newest first) in server code —
 * browser code is not imported.
 */
import { sbGet, sbUpsert } from './supabaseAdmin.ts';
import { recomputeAggregates } from './aggregates.ts';

const CHESS_COM_API_BASE = 'https://api.chess.com/pub/player';
const FETCH_TIMEOUT_MS = 30_000;

interface HttpRequestLike {
  method?: string;
  headers?: Record<string, string | string[] | undefined>;
  query?: Record<string, string | string[] | undefined>;
}

interface HttpResponseLike {
  status(code: number): HttpResponseLike;
  json(payload: unknown): void;
}

interface ChessComRawGame {
  url: string;
  pgn?: string;
  time_control?: string;
  end_time: number;
  rated?: boolean;
  uuid?: string;
  time_class?: string;
  rules?: string;
  eco?: string;
  white: { rating: number; result: string; username: string };
  black: { rating: number; result: string; username: string };
}

function headerValue(
  headers: HttpRequestLike['headers'],
  name: string,
): string | undefined {
  const value = headers?.[name.toLowerCase()] ?? headers?.[name];
  return Array.isArray(value) ? value[0] : value;
}

function queryValue(
  query: HttpRequestLike['query'],
  name: string,
): string | undefined {
  const value = query?.[name];
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === 'string' && first.trim() ? first.trim() : undefined;
}

/** Constant-time-ish comparison for the cron secret (no timing oracle on a short secret). */
function secretsEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function isAuthorized(req: HttpRequestLike): boolean {
  const configuredSecret = process.env.CRON_SECRET?.trim();
  if (configuredSecret) {
    const auth = headerValue(req.headers, 'authorization') ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    return !!match && secretsEqual(match[1].trim(), configuredSecret);
  }
  // No secret configured: trust only Vercel's own cron header.
  return headerValue(req.headers, 'x-vercel-cron') === '1';
}

async function fetchJson<T>(url: string): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch {
    throw new Error('Could not reach Chess.com.');
  }
  if (response.status === 404) {
    throw new Error('Chess.com player not found. Check the username spelling.');
  }
  if (response.status === 429) {
    const err = new Error('Chess.com rate-limited the request.');
    (err as Error & { retryable?: boolean }).retryable = true;
    throw err;
  }
  if (!response.ok) {
    throw new Error(`Chess.com returned HTTP ${response.status}.`);
  }
  try {
    return (await response.json()) as T;
  } catch {
    throw new Error('Chess.com returned an unexpected response.');
  }
}

function extractGameId(game: ChessComRawGame): string {
  if (game.uuid) return `chesscom_${game.uuid}`;
  const match = game.url.match(/\/game\/(?:live|daily)\/(\d+)/i);
  if (match?.[1]) return `chesscom_${match[1]}`;
  return `chesscom_${game.url.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

async function fetchMonthGames(archiveUrl: string): Promise<ChessComRawGame[]> {
  let data: { games?: ChessComRawGame[] } | null = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      data = await fetchJson<{ games?: ChessComRawGame[] }>(archiveUrl);
      break;
    } catch (err) {
      const retryable =
        err instanceof Error &&
        (err as Error & { retryable?: boolean }).retryable === true;
      if (retryable && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 900 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  const raw = Array.isArray(data?.games) ? data.games : [];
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

function toGameRow(uid: string, game: ChessComRawGame): Record<string, unknown> {
  // Maps the raw payload to the games columns
  // (supabase/migrations/001_game_store.sql). Player-specific fields
  // (colour, ratings, opponent, result) are filled in by the handler,
  // which knows the username the cron ran for.
  return {
    user_id: uid,
    id: extractGameId(game),
    played_at: new Date(game.end_time * 1000).toISOString(),
    opponent: '',
    opponent_rating: 0,
    user_rating: 0,
    result: 'draw',
    time_class: game.time_class ?? 'rapid',
    time_control: game.time_control ?? null,
    opening: '',
    opening_eco: typeof game.eco === 'string' ? game.eco : '',
    pgn: game.pgn ?? null,
    white_username: game.white.username,
    black_username: game.black.username,
    user_color: 'white',
    termination: null,
    updated_at: new Date().toISOString(),
  };
}

export default async function handler(
  req: HttpRequestLike,
  res: HttpResponseLike,
): Promise<void> {
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'Method not allowed. Use GET.' });
    return;
  }
  if (!isAuthorized(req)) {
    res.status(401).json({ error: 'Unauthorized: this endpoint only runs as a Vercel cron.' });
    return;
  }

  try {
    const uid = queryValue(req.query, 'uid') ?? process.env.CHESS_COM_UID?.trim();
    if (!uid) {
      res.status(400).json({
        error:
          'No user to sync: set CHESS_COM_UID env (Firebase uid) or pass ?uid= on a manual run.',
      });
      return;
    }

    // Username: stored player profile → most recent game row → env → ?username=.
    let username: string | undefined;
    const profileRows = await sbGet(
      'player_profiles',
      `user_id=eq.${encodeURIComponent(uid)}&select=profile&limit=1`,
    );
    const storedProfile =
      profileRows.length > 0 && profileRows[0].profile && typeof profileRows[0].profile === 'object'
        ? (profileRows[0].profile as Record<string, unknown>)
        : null;
    if (storedProfile && typeof storedProfile.username === 'string' && storedProfile.username) {
      username = storedProfile.username;
    }
    if (!username) {
      const latestGame = await sbGet(
        'games',
        `user_id=eq.${encodeURIComponent(uid)}&select=user_color,white_username,black_username&order=played_at.desc&limit=1`,
      );
      if (latestGame.length > 0) {
        const g = latestGame[0];
        username =
          g.user_color === 'black'
            ? (typeof g.black_username === 'string' ? g.black_username : undefined)
            : (typeof g.white_username === 'string' ? g.white_username : undefined);
      }
    }
    username =
      username ??
      (process.env.CHESS_COM_USERNAME?.trim() ||
        queryValue(req.query, 'username'));
    if (!username) {
      res.status(400).json({
        error:
          'No Chess.com username: store it in the user settings row (or set CHESS_COM_USERNAME env, or pass ?username=).',
      });
      return;
    }
    const cleanedUsername = username.trim().toLowerCase();

    // Existing game ids, so only new games are upserted.
    const existingIds = new Set<string>();
    for (let page = 0; ; page++) {
      const rows = await sbGet(
        'games',
        `user_id=eq.${encodeURIComponent(uid)}&select=id&limit=1000&offset=${page * 1000}`,
      );
      for (const row of rows) {
        if (typeof row.id === 'string') existingIds.add(row.id);
      }
      if (rows.length < 1000) break;
    }

    // Archives, newest first. Default: latest 2 (new games). ?full=1: all.
    const archivesData = await fetchJson<{ archives?: string[] }>(
      `${CHESS_COM_API_BASE}/${encodeURIComponent(cleanedUsername)}/games/archives`,
    );
    const archives = Array.isArray(archivesData.archives) ? archivesData.archives : [];
    if (archives.length === 0) {
      res.status(200).json({ ok: true, username: cleanedUsername, fetched: 0, inserted: 0, skippedExisting: 0 });
      return;
    }
    const full = queryValue(req.query, 'full') === '1';
    const toFetch = full ? [...archives].reverse() : archives.slice(-2).reverse();

    const collected: ChessComRawGame[] = [];
    for (const archiveUrl of toFetch) {
      collected.push(...(await fetchMonthGames(archiveUrl)));
    }
    const fresh = collected.filter((g) => !existingIds.has(extractGameId(g)));
    // Newest-first dedupe (a game could appear in two archives).
    const seen = new Set<string>();
    const deduped = fresh.filter((g) => {
      const id = extractGameId(g);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });

    let inserted = 0;
    for (let i = 0; i < deduped.length; i += 100) {
      const batch = deduped.slice(i, i + 100).map((game) => {
        const row = toGameRow(uid, game);
        const playerIsWhite =
          game.white.username.toLowerCase() === cleanedUsername;
        const player = playerIsWhite ? game.white : game.black;
        const opponent = playerIsWhite ? game.black : game.white;
        row.user_color = playerIsWhite ? 'white' : 'black';
        row.user_rating = player.rating;
        row.opponent = opponent.username;
        row.opponent_rating = opponent.rating;
        // Chess.com per-player result is e.g. 'win' / 'checkmated' /
        // 'agreed' / 'resigned'. The stored result is win/loss/draw; the
        // raw outcome string is kept as termination.
        const result = player.result;
        const drawResults = new Set(['agreed', 'repetition', 'stalemate', 'insufficient', '50move', 'draw']);
        row.result = result === 'win' ? 'win' : drawResults.has(result) ? 'draw' : 'loss';
        row.termination = result === 'win' || drawResults.has(result) ? null : result;
        return row;
      });
      await sbUpsert('games', batch, 'user_id,id');
      inserted += batch.length;
    }

    let aggregatesVersion = 0;
    if (inserted > 0) {
      const { aggregates } = await recomputeAggregates(uid);
      aggregatesVersion = aggregates.version;
    } else {
      const aggRows = await sbGet(
        'aggregates',
        `user_id=eq.${encodeURIComponent(uid)}&select=version&limit=1`,
      );
      if (aggRows.length > 0 && typeof aggRows[0].version === 'number') {
        aggregatesVersion = aggRows[0].version;
      }
    }

    res.status(200).json({
      ok: true,
      username: cleanedUsername,
      fetched: collected.length,
      inserted,
      skippedExisting: collected.length - deduped.length,
      aggregatesVersion,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unexpected server error.';
    res.status(500).json({ error: message });
  }
}
