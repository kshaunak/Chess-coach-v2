/**
 * Server-only PostgREST helper for the Supabase game store.
 *
 * The browser NEVER calls Supabase directly — only this server layer talks
 * to PostgREST, using the service-role (secret) key. Supabase Auth is NOT
 * used; users are identified by their Firebase uid, which callers must
 * always scope every query/write to (`user_id=eq.<uid>` / `user_id: uid`).
 *
 * Key handling (new `sb_` key format — Supabase migration docs,
 * https://supabase.com/docs/guides/getting-started/migrating-to-new-api-keys):
 * the publishable (`sb_publishable_...`) and secret (`sb_secret_...`) keys
 * are NOT JWTs and must be sent on the `apikey` header ONLY. If a key is
 * also passed on `Authorization: Bearer`, the platform tries to parse it
 * as a JWT and rejects the request with `Invalid JWT`.
 * So this server layer sends the secret key (`SUPABASE_SERVICE_ROLE_KEY`)
 * ONLY as `apikey` — that carries the service_role role and bypasses RLS
 * — and sends NO `Authorization: Bearer` header at all. The publishable
 * key is not used on the server path: nothing here needs anon-level
 * access, and sending it alongside the secret key is what the docs
 * forbid. A secret key is NEVER sent as a JWT and NEVER appears in an
 * error or log.
 *
 * Expected tables (supabase/migrations/001_game_store.sql):
 * - games:           (user_id, id) PK, played_at timestamptz, opponent,
 *                    opponent_rating, user_rating, result, time_class,
 *                    time_control, opening, opening_eco, pgn,
 *                    white_username, black_username, user_color,
 *                    termination, created_at, updated_at
 * - analyses:        (user_id, game_id) PK, accuracy, blunders, mistakes,
 *                    missed_wins, best_move_missed, key_moments jsonb,
 *                    evals smallint[], analysed_at, created_at, updated_at
 * - aggregates:      user_id PK, version, rating_current, rating_trend
 *                    jsonb, aim_rating, aim_horizon_weeks, openings jsonb,
 *                    top_leaks jsonb, time_pressure jsonb, missed_win_rate,
 *                    games_analysed, created_at, updated_at
 * - player_profiles: user_id PK, profile jsonb, created_at, updated_at
 *
 * Fail closed: if any env var is missing the helpers throw a plain
 * "not configured" error (no key values, no partial config details).
 */

const SB_TIMEOUT_MS = 30_000;

function getConfig(): { baseUrl: string; serviceRoleKey: string } {
  const baseUrl = process.env.SUPABASE_URL?.trim().replace(/\/+$/, '');
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!baseUrl || !serviceRoleKey) {
    throw new Error(
      'Supabase is not configured on the server (SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required).',
    );
  }
  return { baseUrl, serviceRoleKey };
}

function headers(config: { serviceRoleKey: string }): Record<string, string> {
  return {
    // Secret key ONLY on `apikey` — never on `Authorization: Bearer`
    // (it is not a JWT; the platform rejects it with `Invalid JWT`).
    apikey: config.serviceRoleKey,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
}

async function sbFetch(path: string, init: RequestInit): Promise<unknown> {
  const config = getConfig();
  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}/rest/v1/${path}`, {
      ...init,
      headers: { ...headers(config), ...((init.headers as Record<string, string> | undefined) ?? {}) },
      signal: AbortSignal.timeout(SB_TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new Error('Supabase request timed out.');
    }
    throw new Error('Could not reach Supabase. Please try again.');
  }
  if (!response.ok) {
    // Never surface the response body: PostgREST errors can echo query
    // details. Map to a generic message keyed only by status.
    if (response.status === 401 || response.status === 403) {
      throw new Error('Supabase rejected the server credentials.');
    }
    throw new Error(`Supabase request failed (HTTP ${response.status}).`);
  }
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error('Supabase returned an unexpected response.');
  }
}

/**
 * GET rows from a table. `query` is the PostgREST query string WITHOUT the
 * leading `?`, e.g. `user_id=eq.<uid>&select=*&order=end_time.desc&limit=100`.
 * Callers must URL-encode values and always scope to their user's user_id.
 * Returns the rows as an array (empty array when nothing matches).
 */
export async function sbGet(
  table: string,
  query: string,
): Promise<Array<Record<string, unknown>>> {
  const result = await sbFetch(`${table}?${query}`, { method: 'GET' });
  if (result === null) return [];
  if (!Array.isArray(result)) {
    throw new Error('Supabase returned an unexpected response.');
  }
  return result as Array<Record<string, unknown>>;
}

/**
 * Exact row count for a table query, without fetching any rows.
 * Uses PostgREST `Prefer: count=exact` with `limit=0` and reads the total
 * from the `content-range` response header (`*\/N` when no rows are
 * returned). Callers must always scope `query` to their user's user_id.
 *
 * The select list must be a column the table actually has: it used to
 * be `select=id`, which made PostgREST 400 the `analyses` count
 * (that table has no `id` column — its key is (user_id, game_id)) and
 * took the whole `counts` action down with it, so the client kept
 * showing the known-ids cache size (~502) as the cloud total forever.
 * `select=*` works for every table and returns no rows with limit=0.
 * A missing/unparseable header throws instead of returning 0, so a
 * broken count fails loudly and the client falls back to the stored
 * archive figure rather than displaying a wrong 0.
 */
export async function sbCount(table: string, query: string): Promise<number> {
  const config = getConfig();
  const separator = query.includes('?') ? '&' : '?';
  let response: Response;
  try {
    response = await fetch(
      `${config.baseUrl}/rest/v1/${table}${separator}${query}&select=*&limit=0`,
      {
        method: 'GET',
        headers: {
          ...headers(config),
          Prefer: 'count=exact',
        },
        signal: AbortSignal.timeout(SB_TIMEOUT_MS),
      },
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') {
      throw new Error('Supabase request timed out.');
    }
    throw new Error('Could not reach Supabase. Please try again.');
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new Error('Supabase rejected the server credentials.');
    }
    throw new Error(`Supabase request failed (HTTP ${response.status}).`);
  }
  const contentRange = response.headers.get('content-range');
  const match = contentRange ? /\/(\d+)\s*$/.exec(contentRange) : null;
  if (!match) {
    throw new Error('Supabase count response was missing the total.');
  }
  return Number(match[1]);
}

/**
 * Upsert rows into a table (insert or update on conflict).
 * `onConflict` is the comma-separated conflict target, e.g. `id` for games,
 * `user_id,game_id` for analyses, `user_id` for aggregates/player_profiles.
 * Returns the upserted rows as returned by PostgREST.
 */
export async function sbUpsert(
  table: string,
  rows: Array<Record<string, unknown>>,
  onConflict: string,
): Promise<Array<Record<string, unknown>>> {
  if (rows.length === 0) return [];
  const result = await sbFetch(
    `${table}?on_conflict=${encodeURIComponent(onConflict)}`,
    {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify(rows),
    },
  );
  if (result === null) return [];
  if (!Array.isArray(result)) {
    throw new Error('Supabase returned an unexpected response.');
  }
  return result as Array<Record<string, unknown>>;
}

/**
 * Delete rows matching a PostgREST query string (same shape as sbGet's
 * `query`, e.g. `user_id=eq.<uid>&id=eq.<gameId>`). Callers must always
 * scope the query to their user's user_id. Returns the deleted rows.
 */
export async function sbDelete(
  table: string,
  query: string,
): Promise<Array<Record<string, unknown>>> {
  const result = await sbFetch(`${table}?${query}`, {
    method: 'DELETE',
    headers: { Prefer: 'return=representation' },
  });
  if (result === null) return [];
  if (!Array.isArray(result)) {
    throw new Error('Supabase returned an unexpected response.');
  }
  return result as Array<Record<string, unknown>>;
}
