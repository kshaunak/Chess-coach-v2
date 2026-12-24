# Supabase game store

The persistent cloud store for ChessCoach games and their analyses.
Postgres at `https://xipelfiinrlbvlohcqfn.supabase.co`.

## Why Supabase, and what it is not

Firestore stays for small things (settings, plans — see
[Firestore vs Supabase](#what-stays-in-firestore-vs-what-moves) below), but
it is a bad fit for 8,500+ games: per-document reads/writes, no SQL
aggregation, and pull caps. Postgres gives one row per game, cheap bulk
upserts, and server-side aggregation (`GROUP BY opening` instead of pulling
thousands of docs into the browser).

What this is **not**:

- **Not an auth migration.** Firebase Auth stays for sign-in; Supabase Auth
  is not used. `user_id` in every table is the **Firebase uid** (TEXT), not
  a Supabase UUID.
- **Not a realtime / multiplayer / leaderboard store.** No leaderboards,
  multiplayer, or push notifications are built on this.
- **Not a re-analysis.** Games already analysed keep their existing
  analysis; nothing is re-analysed as part of moving stores.

## Setup — run the migration by hand

PostgREST cannot create tables, so the schema is created once, manually,
in the Supabase SQL editor. The app and the API proxy never create tables.

1. Open the Supabase dashboard for the project
   (`https://xipelfiinrlbvlohcqfn.supabase.co`) → **SQL Editor** →
   **New query**.
2. Paste the whole contents of `supabase/migrations/001_game_store.sql`
   and run it.
3. Confirm the four tables exist: **Table Editor** should show `games`,
   `analyses`, `aggregates`, `player_profiles`. Check **Authentication →
   Policies** (or run `select tablename, rowsecurity from pg_tables where
   schemaname = 'public'`) — RLS must be **enabled** on all four, with
   **no policies** listed for `anon` / `authenticated`.
4. Re-running the migration is safe: every statement is
   `IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS` / `CREATE OR REPLACE`,
   so a re-run after a partial failure is a no-op for what already exists
   and heals what does not. Never `DROP TABLE` in a migration.

If a later change needs a new column or table, add a new migration file
(`supabase/migrations/002_*.sql`) and run it the same way — do not edit
`001_game_store.sql` after it has been applied.

## Table design

| Table | Key | One row per… |
|---|---|---|
| `games` | PK `(user_id, id)` | Chess.com game. `id` is the Chess.com game id (UUID from the game URL, falling back to an end-time based id). Full PGN is stored — rows are a few KB and 8,500+ games is trivial for Postgres, so unlike Firestore there is no PGN clamp. |
| `analyses` | PK `(user_id, game_id)`, FK → `games` `ON DELETE CASCADE` | Analysed game. Deleting a game deletes its analysis. |
| `aggregates` | PK `user_id` | User. The precomputed coach dashboard; `version` is bumped on every recompute so clients can detect staleness. |
| `player_profiles` | PK `user_id` | User. The compact (few-KB) coach profile document, replaced wholesale on each recompute. |

### Why this shape

- **One row per game, not one document per game plus a mirror.** The
  composite key `(user_id, id)` is the upsert key: the sync writes a game
  with `ON CONFLICT (user_id, id) DO UPDATE`, so re-importing an archive
  never duplicates a game.
- **Compact eval array, not one row per ply.** `analyses.evals` is a
  `SMALLINT[]` of per-ply centipawn evals from the mover's perspective
  (`NULL` where unknown). That is enough to redraw the eval curve and to
  find the big swings, at ~2 bytes per ply, without a ply table and
  without re-running Stockfish. `key_moments` (JSONB array of
  `{ply, san, eval_before, eval_after, label}`) holds only the interesting
  plies.
- **Aggregates precomputed, not queried live.** Opening win rates,
  rating trend, top leaks (max 3), time-pressure stats and missed-win
  rate are computed once when new games/analyses land and stored in
  `aggregates` (plus the profile document in `player_profiles`). The
  dashboard then reads one row instead of scanning 8,500 games on every
  load.
- **No mistake/blunder breakdown stats.** Only the counts the coach
  already computes (`blunders`, `mistakes`, `missed_wins`) are stored;
  the UI shows only average blunders per game.

### Player profile archive (`profile.archive`)

`recomputeAggregates` (`api/aggregates.ts`) adds one object to the
`player_profiles.profile` JSONB, computed from the **full** library (all
games + all analyses, within the 20,000-row page ceiling). No migration
is needed — `profile` is free-form JSONB. All existing profile fields
are unchanged; `archive` is purely additive. Field names are exact —
the client summary features read these names.

| Field | Meaning |
|---|---|
| `computedAt` | ISO timestamp of the recompute. |
| `gamesTotal`, `gamesAnalysed` | Games in `games` / games with an `analyses` row. |
| `currentRating`, `aimRating`, `aimDelta`, `horizonWeeks`, `confidence` (`low`/`medium`/`high`), `aimReasons` (string[]), `ratingTrendPerMonth`, `gamesPerWeek` | Same values as the top-level profile / aggregates (rating aim from `estimateRatingAim`). |
| `blundersPerGame`, `mistakesPerGame`, `missedWinsPerGame` | Overall rates across analysed games, from the stored `blunders` / `mistakes` / `missed_wins` columns (null when nothing is analysed). |
| `perTimeClass` | Object keyed by time class (`blitz`, `rapid`, `bullet`, `daily`, …). Each value: `{ games, gamesAnalysed, winRate (0–100 or null), blundersPerGame, mistakesPerGame, missedWinsPerGame, currentRating }` — `currentRating` is the latest `user_rating` in that class, or null. Win rate is a score % (draws count as half). |
| `winRateByColour` | `{ white: { games, winRate }, black: { games, winRate } }`, score % (draws count as half), null with no games. |
| `openings` | **All** lines with ≥ 3 games (not just the top 20 in `aggregates.openings`): `{ opening, ecoCode, color ('white'/'black'), games, scorePct (0–100), avgEvalAfter10Pawns }`. Reuses `computeOpeningStats`, so analysed games and the unanalysed archive are both counted. |
| `topLeaks` | Up to 5, by opening line (most flagged moves per game, min 3 games): `{ label, kind: 'opening', games, count, ratePerGame, exampleGameIds }` — `exampleGameIds` is up to 3 game ids with the most flagged moves in that line. |
| `tilt` | `{ afterLossBlundersPerGame, afterWinBlundersPerGame, lateNightWinRate, lateNightGames, lateNightBlundersPerGame }`. "After loss/win" = blunders per game in the game immediately following a loss vs following a win, ordering games by `played_at` (results-based only; `games.termination` is not used). "Late night" = games whose `played_at` hour is 22:00–04:59 **UTC** — the hour is read in UTC so the window is identical for every reader regardless of local timezone. Rates are null when the bucket has no (analysed) games. |
| `conversion` | `{ winningPositions, converted, drawn, lost, conversionRate (0–100 or null) }`, **or `null` as a whole** (see below). "Reached a winning position" means the user's eval exceeded +300cp at any point, derived from `analyses.evals`. |
| `timePressure` | `{ share }` — always `null` today (see below). |
| `beatPastSelf` | `{ recent: { label: 'Last 30 days', games, winRate, blundersPerGame }, older: { label: '90–120 days ago', games, winRate, blundersPerGame }, byOpening: [...] }`. `byOpening` holds at most 8 openings, only where **both** windows have ≥ 3 analysed games: `{ opening, color, gamesRecent, gamesOlder, recentBlundersPerGame, olderBlundersPerGame, recentWinRate, olderWinRate }` (`gamesRecent`/`gamesOlder` are analysed-game counts; rates are computed over those analysed games). Sorted by blunder-rate improvement (older minus recent) first. Windows are relative to the recompute time. |
| `recent30d` | Same object as `beatPastSelf.recent`, repeated for convenience. |
| `weeklyFocus` | `{ label, reason }` — the single top leak's label plus a one-sentence reason — or `null` when no leak qualifies (fewer than 3 games per line, or no flagged moves). |

**What is null, and why (do not fake these):**

- `conversion` is `null` as a whole. The conversion rule is
  implemented in `api/aggregates.ts` (`computeConversion`): `evals[i]`
  is the centipawn eval after ply `i` (0-based, White to move on even
  indices) from the **mover's** perspective, so the user's eval at
  index `i` is `evals[i]` when the mover is the user and `-evals[i]`
  otherwise (mover-is-user ⟺ `(i % 2 === 0) === (userColor ===
  'white')`); a game counts as winning only if some user-perspective
  eval exceeds +300cp. But the only writer (`api/supabase.ts`
  `toAnalysisRow`) stores `evals: null` on every row — full per-ply
  evals stay local-only — so no analysed game has a usable evals array
  and the field is honestly null. It is **not** estimated from
  `key_moments` (flagged moves only — a sparse, biased sample that
  cannot say whether a game ever reached +300cp). If a future writer
  populates `evals` under the index convention above, the code computes
  it for real; until then the client must treat `null` as "unknown",
  not "zero".
- `avgEvalAfter10Pawns` is `null` on every archive opening, for the
  same reason: the per-game `evalAfterMove10Cp` is not a stored column,
  so `computeOpeningStats` has nothing to average.
- `timePressure.share` is `null`: the analyses table stores no
  time-pressure move counters.
- Leaks are opening-line only: `key_moments` carry no theme tags, so
  leaks cannot be split by thinking-error or theme, and per-move FENs
  are not stored.

### Indexes

- `games (user_id, played_at DESC)` — history lists, newest first.
- `games (user_id, time_class)` — bullet / blitz / rapid / daily filters.
- `games (user_id, updated_at)` — delta sync (below).
- No separate index on `analyses (user_id, game_id)`: the primary key
  already is exactly that index.

### Row Level Security — deny by default

RLS is **enabled on all four tables with no permissive policies** for
`anon` or `authenticated`. That is deliberate:

- Supabase Auth is not used, so RLS cannot use `auth.uid()` — there is
  no Supabase JWT for a Firebase user.
- The only thing that talks to PostgREST directly is the server — the
  app's Vercel API proxy (`api/supabase.ts`) — which verifies the
  caller's Firebase ID token itself and then uses the
  `SUPABASE_SERVICE_ROLE_KEY`. The `service_role` key bypasses RLS.
- The browser never gets the service-role key and never calls PostgREST
  directly. With RLS on and no policies, `anon` / `authenticated` can
  read and write nothing, even if the anon key leaks.

Do **not** add an open policy (e.g. `FOR ALL USING (true)`) to "make it
work" — that would expose every user's games to anyone with the anon key.
If a direct-from-browser path is ever needed, it must go through the
proxy's Firebase token verification, not a permissive policy.

`updated_at` is maintained by a `set_updated_at()` trigger on every table
(`updated_at = now()` on `UPDATE`); `created_at` is set once by default.

## Environment variables

Set in **Vercel → Project → Settings → Environment Variables**,
**Production** (and Preview if preview deploys should work). Env vars take
effect only on a new deployment — redeploy after changing one. See also
`.env.example` and `docs/deployment-vercel.md` §9.

| Variable | Value | Notes |
|---|---|---|
| `SUPABASE_URL` | `https://xipelfiinrlbvlohcqfn.supabase.co` | Public project URL. Used by the server proxy; safe to expose, but only the proxy needs it. |
| `SUPABASE_ANON_KEY` | (from Supabase → Settings → API) | **No longer used by the server.** The proxy sends the secret key ONLY as the `apikey` header (new `sb_` keys are not JWTs and must never be sent as `Authorization: Bearer` — the platform rejects them with `Invalid JWT`). The publishable key can be removed from Vercel; nothing breaks without it. |
| `SUPABASE_SERVICE_ROLE_KEY` | (from Supabase → Settings → API) | **Server only. Never commit it, never put it in a `VITE_` / `NEXT_PUBLIC_` variable, never ship it to the browser.** It bypasses RLS and can read/write every user's data. Only `api/supabase.ts` (and the cron job, below) may hold it. Rotate it in the Supabase dashboard if it is ever exposed. |

Local development: copy `.env.example` to `.env.local` and fill in the
values; `.env.local` is git-ignored. Never commit real values.

## Delta-sync protocol (brief)

The browser keeps IndexedDB as its working store and syncs with Supabase
through the API proxy only (`api/supabase.ts` — the browser never calls
PostgREST). The protocol, in brief:

1. **Push (client → server):** the client sends new/changed games and
   analyses in batches. The proxy upserts them with
   `ON CONFLICT (user_id, id) DO UPDATE` (games) /
   `ON CONFLICT (user_id, game_id) DO UPDATE` (analyses), so a retry or a
   re-import is idempotent. The proxy stamps `user_id` from the verified
   Firebase token — the client never supplies another user's id.
2. **Pull (server → client):** the client sends its last sync watermark
   (the max `updated_at` it has seen). The proxy returns rows with
   `updated_at > watermark` for that user, ordered by `updated_at`, plus
   the new watermark. The client applies them to IndexedDB and stores the
   watermark. First sync sends no watermark and pulls everything.
3. **Aggregates/profile:** after a push lands, the proxy (or the cron
   job) recomputes `aggregates` and `player_profiles` for that user and
   bumps `aggregates.version`. The client reads the dashboard from that
   one row and skips recomputing locally when `version` is unchanged.
4. **Deletes:** deleting a game row cascades to its analysis row. A
   delete is propagated by the row disappearing from the next pull (the
   client treats "not in the pull and older than the watermark" as gone,
   or the proxy returns an explicit tombstone list — the proxy slice owns
   that detail).

Full endpoint shapes live in `api/supabase.ts`; this doc only fixes the
contract the endpoints must honour (upsert keys, watermark semantics,
proxy-only access).

## Analyzing the Supabase library with Stockfish (browser batch)

The daily cron imports new games into `games` but does not analyse them.
Analysis still runs in the browser with the Stockfish WASM engine, in
batches started from **Settings → Analyze from Supabase**. It shares the
exact engine path as the local archived-batch flow (`runBatchAnalysis`
in `src/App.tsx` — one engine loop, one progress UI, one cloud push);
only the record source and the labels differ.

How it works, end to end:

1. **Server lists what is unanalysed.** The client pages
   `fetchUnanalyzedGameIds` (500 ids per page, oldest first) through the
   proxy until it has collected the requested batch size, or all of them
   for "All". Ids that already have a local analysis are skipped
   (`getAnalysisIds()` is checked once at the start).
2. **Client fetches PGNs in chunks.** `fetchGames` pulls at most 100
   games at a time. Each chunk is analysed, then dropped from memory
   before the next chunk is fetched — fetched game records are **never
   written to local IndexedDB** and the 3-month local cache
   (`ensureThreeMonthCache`) is untouched.
3. **Stockfish analyses in the browser.** Same as the local flow: engine
   init, recycle every 15 games, per-move progress, crash recovery that
   restarts the worker and skips the stalled game. Progress reads
   "Supabase game X/Y".
4. **Finished analyses are saved and uploaded.** Each finished analysis
   is saved locally (`saveAnalysisResult`, plus the full eval) and pushed
   to Supabase in batches of 15 via the existing cloud batch flush, with
   the offline outbox (`queueAnalysisForSync`) as fallback. A failed
   upload never blocks analysis.
5. **Resumable.** Stop anytime with the Stop button: every finished
   analysis is kept and the batch reports how many were done. Re-running
   re-pages the server's unanalysed list, so games finished last time are
   skipped automatically. The count in Settings refreshes after a batch
   finishes or is stopped.

How Shaunak runs it:

1. Open **Settings** (sign in with Google first — the box only appears
   when signed in). Below the archived-batch box, **Analyze from
   Supabase** shows how many Supabase games have no Stockfish analysis
   yet ("Checking Supabase…" while the count loads; "All Supabase games
   analyzed." when there is nothing left).
2. Pick a batch size — 100 / 250 / 500 / 1,000 / All — and press
   **Analyze from Supabase** (or "Analyze next N from Supabase").
3. Leave the tab open on the computer, plugged in. The run switches to
   the Review tab and shows live progress; the screen stays awake while
   analysing. Stop anytime and resume later from the same box — nothing
   is lost and nothing is analysed twice.

## Searching the archive + the offline balance

The Review tab's "By game" list only ever shows games stored locally —
the rolling offline window (below). Everything older is still in
Supabase, and **Review → Search archive** is the path to it.

**How search works**

- Server: `POST /api/supabase` action `search-games`
  (`api/supabase.ts`), Firebase-authenticated and uid-scoped like every
  other action. Filters: opponent (case-insensitive partial match), date
  from/to, time class, result, opening name or ECO code; sort newest- or
  oldest-first; paginated, max 50 headers per page. It returns game
  headers only (id, date, opponent, ratings, result, time class,
  opening) plus a `hasAnalysis` flag per row — **never PGNs** — so a
  search can never download the whole library.
- Client: `searchArchiveGames()` in `src/services/supabaseSync.ts`, and
  `src/components/ArchiveSearchPanel.tsx` in Review (debounced 400 ms,
  online-only with a clear "needs internet" state when offline). Tapping
  a result fetches that one game + its analysis with the existing
  `fetch-games` proxy (`App.handleOpenArchiveGame`) and opens it in the
  review board exactly like a local game. A result with no analysis is
  analysed on the spot in the browser (single engine, same path as
  "review last game") and the finished analysis is uploaded to Supabase.
- Example: to find the first game ever played, open Review → Search
  archive → sort **Oldest first** (or type the opponent and a 2015 date
  range). The first row is 14 Oct 2015 vs saptarshipatnaik; tapping it
  opens the board with its analysis.

**The offline balance (window + pins)**

The device does not keep the whole library: 8,318 games with PGNs and
full evals would be slow to hydrate and heavy on storage, especially on
a phone. Instead it keeps a rolling window for offline use (a flight, no
signal), and the archive search covers everything else while online:

- **Offline window** — Settings → Offline access: Last 3 months
  (default), 6 months, or 12 months. Widening the window pages
  `fetch-recent` down from Supabase until the cache reaches back that
  far (`fillCacheWindow` in `src/services/supabaseSync.ts`); narrowing
  just prunes. The delta sync trims to the chosen window after every
  sync (`ensureLocalCache`). Cost of a wider window: more IndexedDB
  storage and a slower first sync — the default stays 3 months so
  nothing gets heavier unless Shaunak changes it.
- **Pins** — any game (from search results) can be pinned with "Save
  offline". Pinned ids live in IndexedDB meta (`pinned_game_ids`,
  `src/services/db.ts`) and `pruneGamesOlderThan` skips them whatever
  their date, so a few chosen old games stay available offline without
  widening the whole window. Pinning a game that is not cached yet
  fetches + stores it first. Clear all pins from Settings → Offline
  access; unpinned games outside the window are pruned on the next sync.
- **On a flight:** the cached window + pinned games open and review
  fully offline (analysis, drills, coach explanations already saved).
  Archive search, opening an uncached old game, and the coach chat need
  internet. Nothing is lost when the cache is pruned — it all
  re-downloads from Supabase on the next sync.

## Daily Chess.com cron (brief)

Once a day, a Vercel Cron job fetches the user's new Chess.com archive
games and imports them into `games` (via the same proxy upsert path), so
the store stays current without the user opening the app. Schedule: once
daily, early morning IST — the exact time is set when the cron entry is
added to `vercel.json` (see `docs/deployment-vercel.md` §9). The cron
endpoint is server-to-server: it authenticates with a secret / the
service-role key, never with a user's Firebase token, and it only imports
new games — it does not analyse them (analysis still runs in the browser
via Stockfish, as today) and does not recompute aggregates for users with
no new games.

## What stays in Firestore vs what moves

| Data | Stays in Firestore | Moves to Supabase |
|---|---|---|
| Games (PGN, metadata) | No — was a summary store with a 40,000-char PGN clamp and 12,500-doc pull caps | **Yes** — `games`, full PGN |
| Game analyses (accuracy, counts, evals, key moments) | No | **Yes** — `analyses` |
| Coach dashboard aggregates, top leaks, rating trend | No | **Yes** — `aggregates` (precomputed) |
| Coach profile document | No | **Yes** — `player_profiles` |
| Settings, plans, snapshots, notes, puzzles, progress | **Yes** — small, per-user documents under `users/{uid}/` | No |
| Auth | **Firebase Auth** (Google sign-in) | No — Supabase Auth is not used |

Firestore rules (`firestore.rules`) and the Firebase authorized-domains
step are unchanged by this move. IndexedDB remains the local working
store; Supabase replaces Firestore as the cloud store **for games and
analyses only**.
