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
- **Limitation — same-count edits are invisible.** A note edited on another
  device (no net doc change) does not change the count, so the count gate
  skips the collection and the edit is missed until some other change bumps
  the count. A true incremental pull needs an `updatedAt`-cursor query
  (`where ownerId == uid, where updatedAt > lastSync, orderBy updatedAt`),
  which needs a **composite Firestore index per collection** (created in the
  Firebase console — it cannot be created from client code) and a
  `lastSyncAt` watermark the pull can trust. Not implemented.
- **Remaining App.tsx wiring (not this slice's files):** `handleSyncCloudNow`
  still calls `runCloudSync(coachUser, { forceFullPull: true })`. The
  count gate inside `pullAllCloudData` makes that forced pull cheap in the
  common case, but the flag itself should be removed so "Sync now" takes the
  incremental fast path in `runCloudSync` directly. One-line change, owned by
  whoever next touches App.tsx.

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
- **Wiring gap (not this slice's files):** the queue helpers
  (`queueNoteForSync`, `queueTagForSync`, `queuePlanForSync`,
  `queuePuzzleProgressForSync`, `queueThoughtForSync`) exist, but the
  App.tsx call sites that push notes/plans/puzzles do not yet enqueue on
  push failure — today a failed push while online is still only logged.
  Wiring those call sites to enqueue on failure is the remaining step to
  make the outbox cover online failures too; the processor, UI, and retry
  paths are already in place.

## 7. Remaining sync limitations (summary)

1. Same-count cloud edits are missed by the count gate (needs composite
   `ownerId + updatedAt` indexes + an updatedAt-cursor pull).
2. A capped collection re-reads its 12,500 docs on every sync until it
   shrinks below the cap; a capped clear-harvest can resurrect the tail.
3. No cloud-side clear tombstone under current Firestore rules (see §3).
4. `forceFullPull: true` still set on "Sync now" in App.tsx (mitigated by
   the count gate, but the flag should be removed).
5. Outbox producers are not yet wired into App.tsx push call sites (§6).
6. Firestore counts come from `getCountFromServer` per collection per sync
   (7 aggregate reads) — cheap, but a sync is never zero-read.
