# Sync honesty — what the cloud pull does, and what it cannot do yet

> Slice E, 2026-12-24. This doc is the honest contract for `src/services/cloudSync.ts`,
> `src/services/offlineOutbox.ts`, and the sync UI in `OfflineIndicator` /
> `SettingsTab`. Anything marked **limitation** below is a real gap, not a
> TODO someone forgot to file.

## 1. The pull cap — and the warning

- Paged pulls stop at a hard cap per collection: **games 12,500 docs**
  (25 pages × 500), **analyses 12,500**, **notes 15,000**, **puzzles 10,000**.
  Snapshots (365), plans (52) and progress (10) use a single bounded list.
- When a pull returns the full page budget **and** `getCountFromServer` says
  more docs exist, the pull reports `capHit` for that collection, persists a
  `cloud_pull_cap_hit` meta record, and the UI warns visibly:
  **"Showing first 12,500 — some older data not synced."**
  (OfflineIndicator banner + Settings → Storage health.) The warning is
  dismissible and clears automatically once a pull completes uncapped.
- A capped collection's count is **not** persisted as "known", so the next
  sync retries the pull instead of skipping forever on the strength of a
  count match. The price: while a collection stays over the cap, every sync
  re-reads the capped 12,500 docs. That is the honest cost of not silently
  losing the tail.

## 2. "Sync now" is count-gated, not a full re-read

- `pullAllCloudData` first reads server counts (7 cheap aggregate queries)
  and compares them with the persisted `cloud_known_counts` meta. A
  collection whose count is unchanged is **skipped entirely**, so a "Sync
  now" with nothing new in the cloud costs ~7 count reads instead of
  re-reading ~17,000 docs at 8,500-game scale. A collection whose count grew
  falls back to the capped paged pull.
- **Same-count edits are now detected.** The pull also probes each
  collection's newest `updatedAt` (one 1-doc query, `orderBy('updatedAt',
  'desc'), limit(1)`, no `where` clause so no composite index is needed)
  and stores a per-collection max-`updatedAt` watermark in local meta
  (`cloud_updated_watermarks`) alongside `cloud_known_counts`. A collection
  is skipped only when **count matches AND newest `updatedAt` ≤ stored
  watermark**; a same-count edit from another device bumps `updatedAt` and
  is pulled. Failed/empty probes fail open to pulling. Capped collections
  persist neither count nor watermark, so the next sync retries instead of
  skipping a known-incomplete pull. Known limits: an edit landing between
  probe and pull can be missed until the next sync, and a same-millisecond
  collision with the watermark is invisible.
- **"Sync now" takes the incremental path.** `handleSyncCloudNow` calls
  `runCloudSync(coachUser)` with no options; the `forceFullPull` flag has
  been removed entirely.

## 3. Clear local data — no resurrection (per-device)

How the pull used to resurrect: `clearAllData` wiped IndexedDB (including the
`cloud_known_game_ids` / `cloud_last_sync_at` meta), so the next sync had no
known ids, did a full pull, and re-downloaded everything from Firestore.

What happens now:

1. `clearAllData` (db.ts) clears every IndexedDB store **and** every
   localStorage key the app owns (`APP_LOCALSTORAGE_KEYS` in db.ts — daily
   streak, coords best, endgame mastery, lessons, repertoire mastery, bot
   records, puzzle-rush bests, puzzle Elo, board theme, sound, kind mode,
   legacy analysis cache), then writes a local tombstone
   `cloud_cleared_at: <ms>` into the `meta` store *after* the clear, so the
   tombstone survives it.
2. The next `pullAllCloudData` sees `cloud_cleared_at > cloud_last_sync_at`
   and switches to **harvest mode**: it reads the cloud docs once to learn
   their ids, keeps only the ids (`knownGameIds` / `knownAnalysisIds`), and
   drops every body. The local library stays empty, the next sync
   count-gates and skips, and the cloud copy stays intact as a backup.
3. The marker is honored exactly once, then cleared. Other devices are
   unaffected (the marker is per-device, stored locally).

**Limitations:**

- The harvest still costs **one capped read** to learn the ids (the web SDK
  has no projection/`select()` query). If the cloud library is over the
  12,500-doc cap, the harvest is capped and the unknown tail **can still
  resurrect** on a later sync; the cap warning surfaces this.
- **A cloud-side tombstone is NOT possible under the current
  `firestore.rules`.** There is no `match /meta/{docId}` rule under
  `match /users/{userId}`, and the `profile/settings` update whitelist
  (`affectedKeys().hasOnly([...])`) has no cleared-at field — a tombstone
  write would be denied. Enabling one needs a rules change (add the `/meta/`
  match + `clearedAt` to the settings whitelist, deploy the rules via the
  Firebase console/CLI — Vercel does not deploy them) **and** an App.tsx
  change to call a `markCloudCleared(uid)` from `handleClearAllData` while
  signed in. Until then, clear is per-device by design: the cloud copy is
  a backup, not deleted.

## 4. Import — validated, rolled back, sync-state safe

- `importAllData` validates **before writing anything**: backup must be an
  object with `version` 1–3 and `exportedAt`, every present store must be an
  array under its per-store cap (games/analyses 20,000; total 60,000
  records), and every record must be an object with its key field
  (`gameId` / `key` / `theme` / `id`). Oversized, wrong-version, or
  malformed backups are rejected with a specific error.
- A pre-import snapshot is taken first; if any store write fails midway,
  the snapshot is restored and the original error rethrown — no half-written
  library.
- Sync-state meta is **never imported** and is **cleared after a successful
  import** (`cloud_synced_uid`, `cloud_known_game_ids`,
  `cloud_known_analysis_ids`, `cloud_last_sync_at`, `cloud_known_counts`,
  `cloud_cleared_at`, `cloud_pull_cap_hit`). A backup's known-cloud ids
  describe another device's sync state; importing them would make the next
  sync treat imported rows as already in the cloud (or vice versa). The next
  sync after an import re-reconciles from scratch.

## 5. PGN truncation — never overwrite a fuller copy

- Cloud game docs clamp `pgn` at **40,000 chars** (enforced by
  `firestore.rules`: `data.pgn.size() <= 40000`). A shorter local PGN must
  never clobber a longer cloud one, and a truncated cloud PGN must never
  clobber a fuller local one.
- Push side (`pushGameToCloud` update path): the existing cloud PGN is read
  first; the longer of cloud/local is kept.
- Pull side (`pullAllCloudData`): a cloud PGN sitting exactly at the clamp
  is checked against the local IndexedDB copy; the longer local PGN wins in
  the returned record, so the App.tsx merge cannot downgrade the library.
  Game ids at the clamp are reported as `truncatedPgnGameIds`.
- **Limitation:** a `pgnTruncated` flag cannot be stored on the cloud doc —
  the rules validator uses `hasOnly` on the exact key set, so any new field
  would be denied. The clamp-boundary heuristic (length ≥ 40,000) is the
  detection mechanism. A genuine 40,000-char PGN triggers one harmless
  local lookup. `pushNewGamesBatchToCloud` only creates new docs, so it has
  no downgrade path.

## 6. Offline outbox — guarantees

- Offline-created notes / tags / thought notes / plans / puzzle progress
  queue in the IndexedDB `outbox` store (db v3) via
  `src/services/offlineOutbox.ts`.
- **Idempotency:** the item id (`kind:recordKey`, e.g. `note:gameId_12`) is
  the key. Re-enqueueing overwrites; every push is a Firestore upsert on
  the same doc id, so processing an item twice writes the same document.
- **Never silently dropped:** failures stay queued with `lastError` and
  `attempts`; only a successful push marks an item `done` (pruned later).
  Retry happens automatically on `online` events / mount while signed in,
  and manually from the Retry button in OfflineIndicator.
- **Wiring done (Dec 2026 batch):** every App.tsx push call site now goes
  through `pushOrQueue` — offline, on push failure, or while Firestore
  writes are quota-paused, the item is enqueued (new producers added for
  games, analyses, snapshots, training progress and settings, alongside
  the existing note/tag/thought/plan/puzzle producers). `runCloudSync`
  flushes the outbox first. The two bulk `pushLocalSnapshotToCloud` calls
  are the deliberate exception: a failure there can be thousands of
  records, and the retry path is `collectUnsyncedLocal` on the next sync.
  See §6 for the full call-site list.

## 7. Remaining sync limitations (summary)

1. Same-count edits are now detected via the `updatedAt` watermark (§2).
   Residual: an edit landing between probe and pull can be missed until the
   next sync; a same-millisecond collision with the watermark is invisible.
2. A capped collection re-reads its 12,500 docs on every sync until it
   shrinks below the cap; a capped clear-harvest can resurrect the tail.
3. No cloud-side clear tombstone under current Firestore rules (see §3).
4. ~~`forceFullPull: true` still set on "Sync now" in App.tsx~~ — removed
   Dec 2026; "Sync now" takes the incremental path.
5. ~~Outbox producers not yet wired into App.tsx push call sites (§6)~~ —
   wired Dec 2026, except the two bulk snapshot pushes (retry via
   `collectUnsyncedLocal`).
6. Firestore counts come from `getCountFromServer` per collection per sync
   (7 aggregate reads) — cheap, but a sync is never zero-read.
