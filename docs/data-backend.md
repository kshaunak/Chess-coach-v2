# Data backend: Firestore vs Supabase

> **SUPERSEDED (24 Dec 2026):** the Firestore free-tier quota *did* bite — syncing
> 8,500+ games exhausted the daily read/write quota. Games and analyses have
> moved to Supabase Postgres; see `docs/supabase-game-store.md`. Firestore now
> keeps only small things (settings, plans, notes, puzzles, snapshots,
> progress). The analysis below is kept for the record of why the original
> decision was made.

**Question:** Do we need Supabase instead of Firestore for ChessCoach?
**Short answer:** No — not now. Stay on Firestore + IndexedDB. Revisit only if a
specific Firestore limit (quota, cost, or a cross-user query need) actually bites.

## Current state: what is built

Two layers:

- **IndexedDB (local, `chess_coach_db`)** — the working store. 11 object stores
  (`games`, `analyses`, `explanations`, `tags`, `thoughts`, `puzzles`,
  `lichessStats`, `snapshots`, `plans`, `chat`, `meta`). This is where the full
  8,500+ game history and completed analyses live and where the UI reads from.
- **Firestore (cloud backup + cross-device sync)** — one document tree per user
  under `users/{uid}/`, with subcollections `profile/settings`, `games`,
  `analyses`, `notes`, `puzzles`, `snapshots`, `plans`, `progress`
  (`src/services/cloudSync.ts`). Auth is Firebase Auth (Google sign-in).

Firestore is deliberately a *summary store*, not a mirror of IndexedDB:

| Collection | Pull cap | Notable truncation |
|---|---|---|
| games / analyses | 12,500 docs each (500/page × 25 pages) | PGN clamped to 40,000 chars |
| notes | 15,000 | note text ≤ 4,000 chars |
| puzzles | 10,000 | — |
| snapshots / plans | 365 / 52 | ~1 year of daily / weekly records |
| analyses | — | `flaggedMoves` ≤ 150, opening lists ≤ 40 |

Reads/writes are per-document (a full pull of 8,500 games is ~8,500 reads, plus
analyses), with no SQL aggregation — no `GROUP BY opening`, no server-side sums.
The sync code already defends against this: write pausing on quota errors,
batch chunks of 200 games / 50 analyses, and skip-if-already-known via
`knownGameIds`/`knownAnalysisIds`. The rules are strict and per-user: default-deny, verified-email writes,
`ownerId == uid`, immutable IDs, and per-collection shape validation.

## What Supabase would offer — and what switching costs

Supabase (Postgres) genuinely fixes Firestore's weak spots: **SQL aggregation**
(win rates by opening as one query instead of pulling thousands of docs),
**cheaper bulk storage** (rows are not billed per read/write the way Firestore
documents are), plus RLS and realtime.

But switching is a rewrite of the whole data layer, not a config change:

1. **Auth migration** — Firebase Auth → Supabase Auth. Every user's UID changes,
   so every stored document's `ownerId` must be remapped.
2. **Rules → RLS policies** — the ~600-line `firestore.rules` (shape validation,
   immutable fields, verified-email gates) must be re-expressed as Postgres
   policies and constraints, and re-tested to the same standard.
3. **`cloudSync.ts` rewrite** — every push/pull, batching, quota, pagination,
   and skip-if-known path is Firestore-API-specific.
4. **Data migration** — export 8,500+ games plus analyses, notes, puzzles,
   snapshots and plans into a Postgres schema without breaking the
   IndexedDB ↔ cloud mapping.
5. **Hosting ripple** — the Gemini endpoints (`api/coach.ts`, `api/explain.ts`)
   are serverless functions alongside the app; leaving the Firebase/Vercel
   setup means re-homing those and the `GEMINI_API_KEY` server secret too.

That is a multi-day migration with real regression risk for a single-user app
whose current stack already works.

## Why staying is the right call

- **It is already built and hardened.** Per-user isolation, validation, and
  quota defenses are done and tested; Supabase would mean rebuilding them.
- **8,500 games fits the current shape.** IndexedDB holds the full history
  locally; Firestore's 12,500-doc pull caps are ceilings, not a wall the app
  has hit.
- **SQL aggregation is a nice-to-have, not a need.** Every dashboard number
  today is computed client-side from compact summaries — `analyses` docs already
  carry pre-computed counts and `snapshots` store daily aggregates. Aggregating
  8,500 small summaries in the browser is trivial.
- **Supabase does not fix the real bottlenecks.** The two slow things are (a)
  Stockfish analysis time — a single-threaded Stockfish 19 Lite WASM worker in
  the browser (`src/services/engineWorker.ts`) — and (b) hydrating thousands of
  records from IndexedDB into the UI. Neither is a database problem.

## What to do instead, now

1. **Keep Firestore a summary store.** Keep the 40,000-char PGN clamp, or drop
   PGN from cloud docs entirely — IndexedDB (plus the Lichess/Chess.com archive
   as source of truth) is the PGN home. Cloud docs carry metadata + analysis
   summaries only.
2. **Keep paginating and skipping.** The 500/page pulls and skip-if-known logic
   are the quota defense; do not add a "sync everything, every time" path.
3. **Keep per-user caps.** The pull caps are the safety valve — page older
   data on demand instead of raising them.
4. **Aggregate client-side from summaries.** For a new stat, add a field to
   the analysis doc or snapshot at write time, not a server-side query.
5. **Watch the bill, not the architecture.** Monitor Firestore usage on sync
   days; that is the metric that would ever justify a move.

## When to revisit Supabase

- **Firestore quota or cost becomes the blocker** — syncs regularly hit the
  daily quota pause, or the bill grows disproportionately to usage. (Firestore
  is priced per document read/write, unlike Postgres rows; no hard numbers
  here, as pricing changes.)
- **Server-side SQL across users is needed** — shared leaderboards, global
  opening statistics, or any query spanning users. Firestore's per-user silos
  make this painful by design; Postgres makes it one query.
- **A second app/service needs the same data** with SQL access, or realtime
  multi-user features arrive.

## Rough migration outline (if ever needed)

1. Design the Postgres schema first: `games`, `analyses`, `notes`, `puzzles`,
   `snapshots`, `plans`, `progress` tables keyed by `(user_id, game_id)`, with
   RLS policies mirroring the current rules.
2. Migrate Auth (Supabase Auth, Google provider), then map old Firebase UIDs →
   new Supabase UUIDs.
3. Export Firestore per-user collections, transform to rows, import in
   dependency order; verify counts match.
4. Rewrite `cloudSync.ts` against the Supabase client, keeping the IndexedDB
   layer untouched — it should not care which cloud backs it.
5. Re-home the Gemini serverless endpoints and secrets, then dual-write to
   both backends (read from Firestore) until the Supabase path is proven, then
   cut over.
