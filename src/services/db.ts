import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type {
  ChatMessage,
  CoachSummaryRecord,
  ExportedCoachData,
  GameAnalysisResult,
  GameFullEvalRecord,
  LichessThemeStat,
  MoveExplanation,
  MoveTagRecord,
  ProgressSnapshot,
  PuzzleProgress,
  StoredGameHeader,
  StoredGameRecord,
  ThoughtNoteRecord,
  ThoughtPatternsRecord,
  WeeklyPlan,
} from '../types/chess.ts';

const DB_NAME = 'chess_coach_db';
// Version 2 adds secondary indexes for scale (games/analyses by endTime, move
// records by gameId). The upgrade only creates indexes on the existing stores;
// it never deletes or rewrites records, so existing data survives the bump.
// Version 3 (slice E) adds the `outbox` store for offline-created
// notes/tags/plans: a new store only, no existing store is touched.
const DB_VERSION = 3;
const LEGACY_LOCALSTORAGE_KEY = 'chess_coach_analysis_cache_v1';

/**
 * Every localStorage key the app itself owns. `clearAllData` removes all of
 * these; add new keys here (not scattered across components) so a clear can
 * never leave stale progress/preferences behind to resurrect.
 * (ErrorBoundary's crash path calls localStorage.clear() wholesale — that is
 * separate and intentionally broader.)
 */
export const APP_LOCALSTORAGE_KEYS = [
  'chess_coach_endgame_mastered_v1', // EndgameDrillsPanel
  'chess_coach_repertoire_mastery_v1', // OpeningRepertoireTrainer
  'chess_coach_puzzle_elo_v1', // puzzleRating
  'chess_coach_board_theme_v1', // boardTheme
  'chess_coach_sound_enabled', // soundEffects
] as const;

interface StoredExplanation extends MoveExplanation {
  key: string;
  // The by-gameId index is built from these fields, so they must be stored
  // on the row — saveExplanationRecord used to write only {...explanation,
  // key}, which left the index empty and made getExplanationsForGames return
  // nothing on hydration (a fetched tip vanished on reload and the
  // handleExplainMove dedup could never fire for it).
  gameId: string;
  ply: number;
}

interface MetaEntry {
  key: string;
  value: unknown;
}

/**
 * Slice E — offline outbox item. Queued when a note/tag/plan is created
 * while offline (or while a cloud push fails) and retried on reconnect.
 * `id` is the idempotency key: `kind:recordKey`, so re-enqueueing the same
 * record overwrites instead of duplicating, and re-processing the same item
 * writes the same Firestore doc — an item is never applied twice and never
 * silently dropped (failed items stay queued with their last error).
 */
export interface OutboxItem {
  /** Idempotency key, e.g. `note:gameId_12` or `plan:2026-12-21`. */
  id: string;
  kind: 'note' | 'tag' | 'thought' | 'plan' | 'puzzle';
  /** Record key the item is about (note key, plan id, puzzle key). */
  recordKey: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'failed' | 'done';
  attempts: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

interface ChessCoachDB extends DBSchema {
  games: {
    key: string;
    value: StoredGameRecord;
    indexes: { 'by-endTime': number };
  };
  analyses: {
    key: string;
    value: GameAnalysisResult;
    indexes: { 'by-endTime': number };
  };
  explanations: {
    key: string;
    value: StoredExplanation;
    indexes: { 'by-gameId': string };
  };
  tags: {
    key: string;
    value: MoveTagRecord;
    indexes: { 'by-gameId': string };
  };
  thoughts: {
    key: string;
    value: ThoughtNoteRecord;
    indexes: { 'by-gameId': string };
  };
  puzzles: {
    key: string;
    value: PuzzleProgress;
  };
  lichessStats: {
    key: string;
    value: LichessThemeStat;
  };
  snapshots: {
    key: string;
    value: ProgressSnapshot;
  };
  plans: {
    key: string;
    value: WeeklyPlan;
  };
  chat: {
    key: string;
    value: ChatMessage;
  };
  meta: {
    key: string;
    value: MetaEntry;
  };
  outbox: {
    key: string;
    value: OutboxItem;
    indexes: { 'by-status': string };
  };
}

let dbPromise: Promise<IDBPDatabase<ChessCoachDB>> | null = null;
let migrationDone = false;

export function makeMoveKey(gameId: string, ply: number): string {
  return `${gameId}_${ply}`;
}

export function getTodayKey(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export async function getDb(): Promise<IDBPDatabase<ChessCoachDB>> {
  if (!dbPromise) {
    dbPromise = openDB<ChessCoachDB>(DB_NAME, DB_VERSION, {
      upgrade(db, _oldVersion, _newVersion, transaction) {
        if (!db.objectStoreNames.contains('games')) {
          db.createObjectStore('games', { keyPath: 'gameId' });
        }
        if (!db.objectStoreNames.contains('analyses')) {
          db.createObjectStore('analyses', { keyPath: 'gameId' });
        }
        if (!db.objectStoreNames.contains('explanations')) {
          db.createObjectStore('explanations', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('tags')) {
          db.createObjectStore('tags', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('thoughts')) {
          db.createObjectStore('thoughts', { keyPath: 'key' });
        }
        // v2 indexes: created on fresh stores above, and added to existing
        // v1 stores in the same versionchange transaction. IndexedDB populates
        // a new index from existing records automatically; no data is lost.
        // Guarded by indexNames so re-running the upgrade is a no-op.
        const gamesStore = transaction.objectStore('games');
        if (!gamesStore.indexNames.contains('by-endTime')) {
          gamesStore.createIndex('by-endTime', 'endTime');
        }
        const analysesStore = transaction.objectStore('analyses');
        if (!analysesStore.indexNames.contains('by-endTime')) {
          analysesStore.createIndex('by-endTime', 'endTime');
        }
        const explanationsStore = transaction.objectStore('explanations');
        if (!explanationsStore.indexNames.contains('by-gameId')) {
          explanationsStore.createIndex('by-gameId', 'gameId');
        }
        const tagsStore = transaction.objectStore('tags');
        if (!tagsStore.indexNames.contains('by-gameId')) {
          tagsStore.createIndex('by-gameId', 'gameId');
        }
        const thoughtsStore = transaction.objectStore('thoughts');
        if (!thoughtsStore.indexNames.contains('by-gameId')) {
          thoughtsStore.createIndex('by-gameId', 'gameId');
        }
        if (!db.objectStoreNames.contains('puzzles')) {
          db.createObjectStore('puzzles', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('lichessStats')) {
          db.createObjectStore('lichessStats', { keyPath: 'theme' });
        }
        if (!db.objectStoreNames.contains('snapshots')) {
          db.createObjectStore('snapshots', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('plans')) {
          db.createObjectStore('plans', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('chat')) {
          db.createObjectStore('chat', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('meta')) {
          db.createObjectStore('meta', { keyPath: 'key' });
        }
        // v3 (slice E): offline outbox. New store only; existing data untouched.
        if (!db.objectStoreNames.contains('outbox')) {
          const outboxStore = db.createObjectStore('outbox', { keyPath: 'id' });
          outboxStore.createIndex('by-status', 'status');
        } else {
          const outboxStore = transaction.objectStore('outbox');
          if (!outboxStore.indexNames.contains('by-status')) {
            outboxStore.createIndex('by-status', 'status');
          }
        }
      },
    });
  }

  const db = await dbPromise;
  if (!migrationDone) {
    migrationDone = true;
    await migrateLegacyLocalStorage(db);
    await backfillExplanationGameIds(db);
  }
  return db;
}

/**
 * One-time data backfill: rows saved by saveExplanationRecord before it
 * stored gameId/ply have no by-gameId index entry, so saved tips were
 * invisible to getExplanationsForGames after a reload. Derive gameId/ply
 * from the row key (`${gameId}:${ply}`) and rewrite those rows. Best-effort
 * and meta-flag guarded — a failure must never break opening the database.
 */
async function backfillExplanationGameIds(db: IDBPDatabase<ChessCoachDB>): Promise<void> {
  try {
    const alreadyDone = await db.get('meta', 'explanations_gameid_backfilled_v1');
    if (alreadyDone?.value === true) return;
    const rows = await db.getAll('explanations');
    for (const row of rows) {
      if (typeof row.gameId === 'string' && typeof row.ply === 'number') continue;
      const idx = row.key.lastIndexOf(':');
      if (idx <= 0) continue;
      const ply = Number(row.key.slice(idx + 1));
      if (!Number.isFinite(ply)) continue;
      await db.put('explanations', {
        ...row,
        gameId: row.key.slice(0, idx),
        ply,
      });
    }
    await db.put('meta', { key: 'explanations_gameid_backfilled_v1', value: true });
  } catch (err) {
    console.warn('[ChessCoach] Failed to backfill explanation gameIds; saved tips may stay hidden after reload:', err);
  }
}

async function migrateLegacyLocalStorage(db: IDBPDatabase<ChessCoachDB>): Promise<void> {
  try {
    const alreadyMigrated = await db.get('meta', 'legacy_migrated_v1');
    if (alreadyMigrated?.value === true) return;

    const raw = window.localStorage.getItem(LEGACY_LOCALSTORAGE_KEY);
    if (raw) {
      let parsed: {
        games?: Record<string, GameAnalysisResult>;
        explanations?: Record<string, MoveExplanation>;
      } | null = null;
      try {
        parsed = JSON.parse(raw) as {
          games?: Record<string, GameAnalysisResult>;
          explanations?: Record<string, MoveExplanation>;
        };
      } catch (parseErr) {
        // Corrupt legacy payload: log it, mark the migration done so we do not
        // retry (and re-warn) on every launch, and keep the IndexedDB data.
        console.warn(
          '[ChessCoach] Legacy localStorage cache is corrupt and will be ignored:',
          parseErr,
        );
        await db.put('meta', { key: 'legacy_migrated_v1', value: true });
        return;
      }
      if (!parsed) return;

      if (parsed.games && typeof parsed.games === 'object') {
        const tx = db.transaction('analyses', 'readwrite');
        for (const game of Object.values(parsed.games)) {
          if (game && game.gameId) {
            await tx.store.put({ ...game, fromCache: undefined });
          }
        }
        await tx.done;
      }

      if (parsed.explanations && typeof parsed.explanations === 'object') {
        const tx = db.transaction(['explanations', 'tags'], 'readwrite');
        for (const [key, exp] of Object.entries(parsed.explanations)) {
          if (exp && exp.explanation) {
            // Legacy keys are `${gameId}_${ply}`. Store gameId/ply on the
            // row so the by-gameId index covers restored tips too; a key
            // that does not parse is skipped (it could never be looked up
            // by move anyway).
            const splitIdx = key.lastIndexOf('_');
            const gameId = splitIdx > 0 ? key.slice(0, splitIdx) : '';
            const ply = splitIdx > 0 ? Number(key.slice(splitIdx + 1)) : NaN;
            if (gameId && !Number.isNaN(ply)) {
              await tx.objectStore('explanations').put({ ...exp, key, gameId, ply });
              if (exp.theme) {
                await tx.objectStore('tags').put({
                  key,
                  gameId,
                  ply,
                  theme: exp.theme,
                  source: 'explain',
                  updatedAt: exp.createdAt ?? Date.now(),
                });
              }
            }
          }
        }
        await tx.done;
      }
    }

    await db.put('meta', { key: 'legacy_migrated_v1', value: true });
  } catch (err) {
    // Non-fatal migration error, but never silent: a corrupt or oversized
    // legacy payload used to abort this silently and leave stale data behind.
    console.warn('[ChessCoach] Legacy localStorage migration skipped:', err);
  }
}

/** Fast movetext tokenizer: extracts the first ~12 SAN plies from a PGN without full chess.js replay. */
export function extractOpeningSanLine(pgn: string, maxPlies = 12): string {
  if (!pgn) return '';
  const body = pgn
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/;[^\n]*/g, ' ')
    .replace(/\([^)]*\)/g, ' ');
  const tokens = body.split(/\s+/);
  const sans: string[] = [];
  for (const tok of tokens) {
    if (!tok) continue;
    if (/^\d+\.+$/.test(tok)) continue;
    if (/^\$\d+$/.test(tok)) continue;
    if (tok === '1-0' || tok === '0-1' || tok === '1/2-1/2' || tok === '*') break;
    const cleaned = tok.replace(/^\d+\.+/, '').replace(/[!?]+$/, '');
    if (!cleaned) continue;
    sans.push(cleaned);
    if (sans.length >= maxPlies) break;
  }
  return sans.join(' ');
}

export function toGameHeader(game: StoredGameRecord): StoredGameHeader {
  const { pgn, ...rest } = game;
  return {
    ...rest,
    openingSanLine: extractOpeningSanLine(pgn, 12),
  };
}

// Games
export async function saveGameRecord(game: StoredGameRecord): Promise<void> {
  const db = await getDb();
  await db.put('games', game);
}

export async function saveGameRecordsBatch(games: StoredGameRecord[]): Promise<void> {
  if (games.length === 0) return;
  const db = await getDb();
  const tx = db.transaction('games', 'readwrite');
  for (const game of games) {
    await tx.store.put(game);
  }
  await tx.done;
}

export async function getGameRecord(gameId: string): Promise<StoredGameRecord | null> {
  const db = await getDb();
  return (await db.get('games', gameId)) ?? null;
}

export async function getAllGameRecords(): Promise<StoredGameRecord[]> {
  const db = await getDb();
  const list = await db.getAll('games');
  return list.sort((a, b) => b.endTime - a.endTime);
}

export async function getAllGameHeaders(): Promise<StoredGameHeader[]> {
  const db = await getDb();
  const headers: StoredGameHeader[] = [];
  const tx = db.transaction('games', 'readonly');
  let cursor = await tx.store.openCursor();
  while (cursor) {
    headers.push(toGameHeader(cursor.value));
    cursor = await cursor.continue();
  }
  await tx.done;
  return headers.sort((a, b) => b.endTime - a.endTime);
}

// Analyses
export async function saveAnalysisResult(result: GameAnalysisResult): Promise<void> {
  const db = await getDb();
  await db.put('analyses', { ...result, fromCache: undefined });
}

export async function getAnalysisResult(gameId: string): Promise<GameAnalysisResult | null> {
  const db = await getDb();
  const res = await db.get('analyses', gameId);
  return res ? { ...res, fromCache: true } : null;
}

export async function getAllAnalysisResults(): Promise<GameAnalysisResult[]> {
  const db = await getDb();
  const list = await db.getAll('analyses');
  return list.sort((a, b) => b.endTime - a.endTime).map((g) => ({ ...g, fromCache: true }));
}

// ---------------------------------------------------------------------------
// Paginated / scale helpers (v2): the app must not load all 8500+ games or
// analyses into memory at startup. Pages walk the `by-endTime` index newest
// first; key cursors skip the offset without deserializing skipped records,
// and only the page's records are fetched (headers strip the PGN).
// ---------------------------------------------------------------------------

export interface LibraryPage<T> {
  items: T[];
  total: number;
}

export async function getGameHeadersPage(
  limit: number,
  offset = 0,
): Promise<LibraryPage<StoredGameHeader>> {
  const db = await getDb();
  const total = await db.count('games');
  const tx = db.transaction('games', 'readonly');
  const index = tx.store.index('by-endTime');
  let keyCursor = await index.openKeyCursor(undefined, 'prev');
  if (offset > 0 && keyCursor) {
    keyCursor = await keyCursor.advance(offset);
  }
  const ids: string[] = [];
  while (keyCursor && ids.length < limit) {
    ids.push(String(keyCursor.primaryKey));
    keyCursor = await keyCursor.continue();
  }
  await tx.done;
  const headers: StoredGameHeader[] = [];
  for (const id of ids) {
    const rec = await db.get('games', id);
    if (rec) headers.push(toGameHeader(rec));
  }
  return { items: headers, total };
}

export async function getAnalysisPage(
  limit: number,
  offset = 0,
): Promise<LibraryPage<GameAnalysisResult>> {
  const db = await getDb();
  const total = await db.count('analyses');
  const tx = db.transaction('analyses', 'readonly');
  const index = tx.store.index('by-endTime');
  let keyCursor = await index.openKeyCursor(undefined, 'prev');
  if (offset > 0 && keyCursor) {
    keyCursor = await keyCursor.advance(offset);
  }
  const ids: string[] = [];
  while (keyCursor && ids.length < limit) {
    ids.push(String(keyCursor.primaryKey));
    keyCursor = await keyCursor.continue();
  }
  await tx.done;
  const items: GameAnalysisResult[] = [];
  for (const id of ids) {
    const rec = await db.get('analyses', id);
    if (rec) items.push({ ...rec, fromCache: true });
  }
  return { items, total };
}

export interface LibraryCounts {
  games: number;
  analyses: number;
  explanations: number;
  tags: number;
  thoughts: number;
  puzzles: number;
  lichessStats: number;
  snapshots: number;
  plans: number;
  chat: number;
  /** Slice E: queued offline items not yet synced (pending + failed). */
  outbox: number;
}

/** Cheap store sizes — use these for badges/totals instead of loading rows. */
export async function getCounts(): Promise<LibraryCounts> {
  const db = await getDb();
  const [
    games,
    analyses,
    explanations,
    tags,
    thoughts,
    puzzles,
    lichessStats,
    snapshots,
    plans,
    chat,
    outbox,
  ] = await Promise.all([
    db.count('games'),
    db.count('analyses'),
    db.count('explanations'),
    db.count('tags'),
    db.count('thoughts'),
    db.count('puzzles'),
    db.count('lichessStats'),
    db.count('snapshots'),
    db.count('plans'),
    db.count('chat'),
    db.count('outbox'),
  ]);
  return { games, analyses, explanations, tags, thoughts, puzzles, lichessStats, snapshots, plans, chat, outbox };
}

/** Key-only id sets for dedup checks (no record bodies loaded). */
export async function getGameIds(): Promise<Set<string>> {
  const db = await getDb();
  return new Set(await db.getAllKeys('games'));
}

export async function getAnalysisIds(): Promise<Set<string>> {
  const db = await getDb();
  return new Set(await db.getAllKeys('analyses'));
}

/**
 * Newest-first headers for games with no analysis yet, up to `limit`.
 * Walks the `by-endTime` key cursor (no PGNs deserialized while scanning)
 * and only fetches records for the games actually returned.
 */
export async function getUnanalyzedGameHeaders(
  limit: number,
  analyzedIds: ReadonlySet<string>,
): Promise<StoredGameHeader[]> {
  const db = await getDb();
  const tx = db.transaction('games', 'readonly');
  let keyCursor = await tx.store.index('by-endTime').openKeyCursor(undefined, 'prev');
  const ids: string[] = [];
  while (keyCursor && ids.length < limit) {
    const gameId = String(keyCursor.primaryKey);
    if (!analyzedIds.has(gameId)) ids.push(gameId);
    keyCursor = await keyCursor.continue();
  }
  await tx.done;
  const headers: StoredGameHeader[] = [];
  for (const id of ids) {
    const rec = await db.get('games', id);
    if (rec) headers.push(toGameHeader(rec));
  }
  return headers;
}

/** Move-level records for just the given games (via the `by-gameId` index). */
export async function getExplanationsForGames(
  gameIds: string[],
): Promise<Record<string, MoveExplanation>> {
  const db = await getDb();
  const map: Record<string, MoveExplanation> = {};
  for (const gameId of gameIds) {
    const rows = await db.getAllFromIndex('explanations', 'by-gameId', gameId);
    for (const row of rows) {
      const { key, ...rest } = row;
      map[key] = rest;
    }
  }
  return map;
}

export async function getTagsForGames(gameIds: string[]): Promise<Record<string, MoveTagRecord>> {
  const db = await getDb();
  const map: Record<string, MoveTagRecord> = {};
  for (const gameId of gameIds) {
    const rows = await db.getAllFromIndex('tags', 'by-gameId', gameId);
    for (const row of rows) {
      map[row.key] = row;
    }
  }
  return map;
}

export async function getThoughtsForGames(
  gameIds: string[],
): Promise<Record<string, ThoughtNoteRecord>> {
  const db = await getDb();
  const map: Record<string, ThoughtNoteRecord> = {};
  for (const gameId of gameIds) {
    const rows = await db.getAllFromIndex('thoughts', 'by-gameId', gameId);
    for (const row of rows) {
      map[row.key] = row;
    }
  }
  return map;
}

export interface LibrarySummary {
  totalGames: number;
  totalAnalyses: number;
  byTimeClass: Record<string, number>;
  byResult: Record<string, number>;
  newestEndTime: number | null;
  oldestEndTime: number | null;
}

/**
 * Compact library summary aggregated from header pages only: no PGNs and no
 * full evals are ever loaded. Chunked so peak memory stays bounded even at
 * 8500+ games. (A future `summaries` store could maintain these counts
 * incrementally and skip the scan entirely.)
 */
export async function getLibrarySummary(): Promise<LibrarySummary> {
  const counts = await getCounts();
  const byTimeClass: Record<string, number> = {};
  const byResult: Record<string, number> = {};
  let newestEndTime: number | null = null;
  let oldestEndTime: number | null = null;
  const PAGE = 500;
  for (let offset = 0; offset < counts.games; offset += PAGE) {
    const { items } = await getGameHeadersPage(PAGE, offset);
    if (items.length === 0) break;
    for (const h of items) {
      byTimeClass[h.timeClass] = (byTimeClass[h.timeClass] ?? 0) + 1;
      byResult[h.result] = (byResult[h.result] ?? 0) + 1;
      if (newestEndTime === null || h.endTime > newestEndTime) newestEndTime = h.endTime;
      if (oldestEndTime === null || h.endTime < oldestEndTime) oldestEndTime = h.endTime;
    }
  }
  return {
    totalGames: counts.games,
    totalAnalyses: counts.analyses,
    byTimeClass,
    byResult,
    newestEndTime,
    oldestEndTime,
  };
}

// Explanations
export async function saveExplanationRecord(
  gameId: string,
  ply: number,
  explanation: MoveExplanation,
): Promise<void> {
  const db = await getDb();
  const key = makeMoveKey(gameId, ply);
  // Store gameId/ply on the row: the by-gameId index is built from them, so
  // without them getExplanationsForGames can never return a saved tip.
  await db.put('explanations', { ...explanation, key, gameId, ply });
  await db.put('tags', {
    key,
    gameId,
    ply,
    theme: explanation.theme,
    source: 'explain',
    updatedAt: explanation.createdAt,
  });
}

export async function getExplanationRecord(
  gameId: string,
  ply: number,
): Promise<MoveExplanation | null> {
  const db = await getDb();
  const row = await db.get('explanations', makeMoveKey(gameId, ply));
  if (!row) return null;
  const { key: _key, ...rest } = row;
  return rest;
}

export async function getAllExplanations(): Promise<Record<string, MoveExplanation>> {
  const db = await getDb();
  const rows = await db.getAll('explanations');
  const map: Record<string, MoveExplanation> = {};
  for (const row of rows) {
    const { key, ...rest } = row;
    map[key] = rest;
  }
  return map;
}

// Tags
export async function saveTagRecords(records: MoveTagRecord[]): Promise<void> {
  const db = await getDb();
  const tx = db.transaction('tags', 'readwrite');
  for (const record of records) {
    await tx.store.put(record);
  }
  await tx.done;
}

export async function getAllTags(): Promise<Record<string, MoveTagRecord>> {
  const db = await getDb();
  const rows = await db.getAll('tags');
  const map: Record<string, MoveTagRecord> = {};
  for (const row of rows) {
    map[row.key] = row;
  }
  return map;
}

// Thoughts
export async function saveThoughtNote(record: ThoughtNoteRecord): Promise<void> {
  const db = await getDb();
  await db.put('thoughts', record);
}

export async function getAllThoughts(): Promise<Record<string, ThoughtNoteRecord>> {
  const db = await getDb();
  const rows = await db.getAll('thoughts');
  const map: Record<string, ThoughtNoteRecord> = {};
  for (const row of rows) {
    map[row.key] = row;
  }
  return map;
}

// Puzzle progress (SRS)
export async function savePuzzleProgress(progress: PuzzleProgress): Promise<void> {
  const db = await getDb();
  await db.put('puzzles', progress);
}

export async function getAllPuzzleProgress(): Promise<Record<string, PuzzleProgress>> {
  const db = await getDb();
  const rows = await db.getAll('puzzles');
  const map: Record<string, PuzzleProgress> = {};
  for (const row of rows) {
    map[row.key] = row;
  }
  return map;
}

// Lichess theme stats
export async function saveLichessThemeStat(stat: LichessThemeStat): Promise<void> {
  const db = await getDb();
  await db.put('lichessStats', stat);
}

export async function getAllLichessThemeStats(): Promise<LichessThemeStat[]> {
  const db = await getDb();
  return db.getAll('lichessStats');
}

// Snapshots
export async function saveSnapshot(snapshot: ProgressSnapshot): Promise<void> {
  const db = await getDb();
  await db.put('snapshots', snapshot);
}

export async function getAllSnapshots(): Promise<ProgressSnapshot[]> {
  const db = await getDb();
  const list = await db.getAll('snapshots');
  return list.sort((a, b) => a.timestamp - b.timestamp);
}

// Plans
export async function savePlan(plan: WeeklyPlan): Promise<void> {
  const db = await getDb();
  await db.put('plans', plan);
}

export async function getAllPlans(): Promise<WeeklyPlan[]> {
  const db = await getDb();
  const list = await db.getAll('plans');
  return list.sort((a, b) => b.createdAt - a.createdAt);
}

// Chat
export async function saveChatMessage(message: ChatMessage): Promise<void> {
  const db = await getDb();
  await db.put('chat', message);
}

export async function getAllChatMessages(): Promise<ChatMessage[]> {
  const db = await getDb();
  const list = await db.getAll('chat');
  return list.sort((a, b) => a.createdAt - b.createdAt);
}

export async function clearChatMessages(): Promise<void> {
  const db = await getDb();
  await db.clear('chat');
}

// ---------------------------------------------------------------------------
// Offline outbox (slice E, v3 store): offline-created notes/tags/plans queue
// here and retry on reconnect. Idempotency key = item id (`kind:recordKey`);
// re-enqueueing the same record overwrites it, so an item is never queued
// twice and never applied twice. Failed items stay queued with lastError —
// nothing is ever silently dropped.
// ---------------------------------------------------------------------------

export function makeOutboxId(
  kind: OutboxItem['kind'],
  recordKey: string,
): string {
  return `${kind}:${recordKey}`;
}

export async function enqueueOutboxItem(
  kind: OutboxItem['kind'],
  recordKey: string,
  payload: Record<string, unknown>,
): Promise<OutboxItem> {
  const db = await getDb();
  const now = Date.now();
  const id = makeOutboxId(kind, recordKey);
  const existing = await db.get('outbox', id);
  const item: OutboxItem = {
    id,
    kind,
    recordKey,
    payload,
    // Re-enqueueing a done/failed item re-opens it as pending with the newest
    // payload; attempts are preserved so a chronically failing item keeps its
    // history instead of looking fresh.
    status: 'pending',
    attempts: existing?.attempts ?? 0,
    lastError: existing?.status === 'failed' ? existing.lastError : null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  await db.put('outbox', item);
  return item;
}

export async function getOutboxItems(
  statuses?: Array<OutboxItem['status']>,
): Promise<OutboxItem[]> {
  const db = await getDb();
  const all = await db.getAll('outbox');
  const filtered = statuses ? all.filter((i) => statuses.includes(i.status)) : all;
  return filtered.sort((a, b) => a.createdAt - b.createdAt);
}

export async function getOutboxCounts(): Promise<{
  pending: number;
  failed: number;
  done: number;
  total: number;
  lastError: string | null;
}> {
  const db = await getDb();
  const all = await db.getAll('outbox');
  let pending = 0;
  let failed = 0;
  let done = 0;
  let lastError: string | null = null;
  let lastErrorAt = 0;
  for (const item of all) {
    if (item.status === 'pending') pending += 1;
    else if (item.status === 'failed') failed += 1;
    else done += 1;
    if (item.lastError && item.updatedAt >= lastErrorAt) {
      lastError = item.lastError;
      lastErrorAt = item.updatedAt;
    }
  }
  return { pending, failed, done, total: all.length, lastError };
}

export async function updateOutboxItem(item: OutboxItem): Promise<void> {
  const db = await getDb();
  await db.put('outbox', { ...item, updatedAt: Date.now() });
}

export async function deleteOutboxItem(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('outbox', id);
}

/** Prunes successfully synced items; pending/failed items are never pruned. */
export async function clearDoneOutboxItems(): Promise<number> {
  const db = await getDb();
  const done = await db.getAllFromIndex('outbox', 'by-status', 'done');
  for (const item of done) {
    await db.delete('outbox', item.id);
  }
  return done.length;
}

// Meta helpers (settings, daily Gemini call count, last activity, coach summary)
export async function getMeta<T>(key: string): Promise<T | null> {
  const db = await getDb();
  const row = await db.get('meta', key);
  return row ? (row.value as T) : null;
}

export async function setMeta<T>(key: string, value: T): Promise<void> {
  const db = await getDb();
  await db.put('meta', { key, value });
}

export async function deleteMeta(key: string): Promise<void> {
  const db = await getDb();
  await db.delete('meta', key);
}

export async function getDailyGeminiCallCount(): Promise<number> {
  const today = getTodayKey();
  const stored = await getMeta<{ date: string; count: number }>('daily_gemini_calls');
  if (!stored || stored.date !== today) return 0;
  return stored.count;
}

export async function incrementDailyGeminiCallCount(): Promise<number> {
  const today = getTodayKey();
  const current = await getDailyGeminiCallCount();
  const next = current + 1;
  await setMeta('daily_gemini_calls', { date: today, count: next });
  return next;
}

export async function touchLastActivity(): Promise<void> {
  await setMeta('last_activity_at', Date.now());
}

export async function getLastActivity(): Promise<number | null> {
  return getMeta<number>('last_activity_at');
}

export async function saveCoachSummary(record: CoachSummaryRecord): Promise<void> {
  await setMeta('coach_summary', record);
}

export async function getCoachSummary(): Promise<CoachSummaryRecord | null> {
  return getMeta<CoachSummaryRecord>('coach_summary');
}

export async function saveThoughtPatterns(record: ThoughtPatternsRecord): Promise<void> {
  await setMeta('thought_patterns', record);
}

export async function getThoughtPatterns(): Promise<ThoughtPatternsRecord | null> {
  return getMeta<ThoughtPatternsRecord>('thought_patterns');
}

export async function saveGameFullEval(record: GameFullEvalRecord): Promise<void> {
  await setMeta(`full_eval_${record.gameId}`, record);
}

export async function getGameFullEval(gameId: string): Promise<GameFullEvalRecord | null> {
  return getMeta<GameFullEvalRecord>(`full_eval_${gameId}`);
}

// Export / Import / Clear
export async function exportAllData(): Promise<ExportedCoachData> {
  const db = await getDb();
  const [
    games,
    analyses,
    explanations,
    tags,
    thoughts,
    puzzles,
    lichessStats,
    snapshots,
    plans,
    chat,
    meta,
  ] = await Promise.all([
    db.getAll('games'),
    db.getAll('analyses'),
    db.getAll('explanations'),
    db.getAll('tags'),
    db.getAll('thoughts'),
    db.getAll('puzzles'),
    db.getAll('lichessStats'),
    db.getAll('snapshots'),
    db.getAll('plans'),
    db.getAll('chat'),
    db.getAll('meta'),
  ]);

  return {
    exportedAt: new Date().toISOString(),
    version: DB_VERSION,
    games,
    analyses,
    explanations,
    tags,
    thoughts,
    puzzles,
    lichessStats,
    snapshots,
    plans,
    chat,
    meta,
  };
}

// ---------------------------------------------------------------------------
// Import validation (slice E). A backup is validated for version, size and
// shape BEFORE anything is written, and a failed import rolls back to the
// pre-import snapshot instead of leaving a half-written library behind.
// ---------------------------------------------------------------------------

/** Sync-state meta keys: never imported from a backup and never trusted after one. */
export const SYNC_STATE_META_KEYS = [
  'cloud_synced_uid',
  'cloud_known_game_ids',
  'cloud_known_analysis_ids',
  'cloud_last_sync_at',
  'cloud_known_counts',
  'cloud_cleared_at',
  'cloud_pull_cap_hit',
  // Supabase sync state (see the Supabase section at the end of this file):
  // the last successful delta-sync timestamp. Like the cloud keys above it
  // is never imported from a backup and never trusted after one.
  'supabase_last_sync_at',
] as const;

/** Hard caps: a backup larger than this is rejected before parsing/writing. */
export const MAX_IMPORT_TOTAL_RECORDS = 60000;
export const MAX_IMPORT_STORE_RECORDS: Record<string, number> = {
  games: 20000,
  analyses: 20000,
  explanations: 60000,
  tags: 60000,
  thoughts: 20000,
  puzzles: 20000,
  lichessStats: 1000,
  snapshots: 2000,
  plans: 200,
  chat: 5000,
  meta: 1000,
};

const IMPORT_STORE_KEY_FIELDS: Record<string, string> = {
  games: 'gameId',
  analyses: 'gameId',
  explanations: 'key',
  tags: 'key',
  thoughts: 'key',
  puzzles: 'key',
  lichessStats: 'theme',
  snapshots: 'id',
  plans: 'id',
  chat: 'id',
  meta: 'key',
};

const IMPORT_STORES = [
  'games',
  'analyses',
  'explanations',
  'tags',
  'thoughts',
  'puzzles',
  'lichessStats',
  'snapshots',
  'plans',
  'chat',
  'meta',
] as const;

type ImportStoreName = (typeof IMPORT_STORES)[number];

function validateBackupShape(raw: unknown): asserts raw is Partial<ExportedCoachData> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid backup file: expected a JSON object.');
  }
  const data = raw as Record<string, unknown>;
  if (typeof data.version !== 'number' || !Number.isInteger(data.version)) {
    throw new Error('Invalid backup file: missing or non-numeric "version".');
  }
  if (data.version < 1 || data.version > DB_VERSION) {
    throw new Error(
      `Unsupported backup version ${data.version} (this app writes version ${DB_VERSION}). ` +
        'Import a backup made by this app version or earlier.',
    );
  }
  if (typeof data.exportedAt !== 'string' || !data.exportedAt) {
    throw new Error('Invalid backup file: missing "exportedAt".');
  }
  let total = 0;
  for (const store of IMPORT_STORES) {
    const items = data[store];
    if (items === undefined) continue;
    if (!Array.isArray(items)) {
      throw new Error(`Invalid backup file: "${store}" must be an array.`);
    }
    const cap = MAX_IMPORT_STORE_RECORDS[store];
    if (items.length > cap) {
      throw new Error(
        `Backup rejected: "${store}" has ${items.length.toLocaleString()} records (limit ${cap.toLocaleString()}).`,
      );
    }
    total += items.length;
    const keyField = IMPORT_STORE_KEY_FIELDS[store];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw new Error(`Invalid backup file: "${store}[${i}]" is not an object.`);
      }
      const keyVal = (item as Record<string, unknown>)[keyField];
      if (typeof keyVal !== 'string' || keyVal.length === 0) {
        throw new Error(
          `Invalid backup file: "${store}[${i}]" is missing a valid "${keyField}".`,
        );
      }
    }
  }
  if (total > MAX_IMPORT_TOTAL_RECORDS) {
    throw new Error(
      `Backup rejected: ${total.toLocaleString()} total records (limit ${MAX_IMPORT_TOTAL_RECORDS.toLocaleString()}).`,
    );
  }
  if (total === 0) {
    throw new Error('Invalid backup file: no records found in any store.');
  }
}

export async function importAllData(raw: unknown): Promise<{ counts: Record<string, number> }> {
  // Validate version / size / shape BEFORE touching IndexedDB.
  validateBackupShape(raw);
  const data = raw as Partial<ExportedCoachData>;
  const db = await getDb();
  const counts: Record<string, number> = {};

  const putAll = async (storeName: ImportStoreName, items: unknown) => {
    if (!Array.isArray(items)) return;
    const tx = db.transaction(storeName, 'readwrite');
    let added = 0;
    for (const item of items) {
      if (item && typeof item === 'object') {
        await tx.store.put(item as never);
        added += 1;
      }
    }
    await tx.done;
    counts[storeName] = added;
  };

  // Snapshot first so a mid-import failure can roll back instead of leaving
  // a half-written library. (IndexedDB has no cross-store transaction here:
  // each store is written in its own transaction.)
  const backup = await exportAllData();

  try {
    await putAll('games', data.games);
    await putAll('analyses', data.analyses);
    await putAll('explanations', data.explanations);
    await putAll('tags', data.tags);
    await putAll('thoughts', data.thoughts);
    await putAll('puzzles', data.puzzles);
    await putAll('lichessStats', data.lichessStats);
    await putAll('snapshots', data.snapshots);
    await putAll('plans', data.plans);
    await putAll('chat', data.chat);
    // Never import sync-state meta: a backup's known-cloud ids / last-sync
    // time describe a different device's sync state and would poison this
    // device's reconciliation (imported rows would be treated as already in
    // the cloud, or cloud rows as already local).
    const importableMeta = Array.isArray(data.meta)
      ? (data.meta as Array<{ key: string; value: unknown }>).filter(
          (m) => !(SYNC_STATE_META_KEYS as readonly string[]).includes(m.key),
        )
      : undefined;
    await putAll('meta', importableMeta);
  } catch (err) {
    // Roll back to the pre-import snapshot, then report the original error.
    console.warn('[ChessCoach] Import failed midway — restoring pre-import data:', err);
    try {
      for (const store of IMPORT_STORES) {
        await db.clear(store);
      }
      await putAll('games', backup.games);
      await putAll('analyses', backup.analyses);
      await putAll('explanations', backup.explanations);
      await putAll('tags', backup.tags);
      await putAll('thoughts', backup.thoughts);
      await putAll('puzzles', backup.puzzles);
      await putAll('lichessStats', backup.lichessStats);
      await putAll('snapshots', backup.snapshots);
      await putAll('plans', backup.plans);
      await putAll('chat', backup.chat);
      await putAll('meta', backup.meta);
    } catch (restoreErr) {
      console.error('[ChessCoach] Import rollback also failed — library may be partial:', restoreErr);
    }
    throw err;
  }

  // Imported rows are not known to be in the cloud: drop this device's
  // sync-state cache so the next sync re-reconciles (count check + upload of
  // local-only rows) instead of assuming the import is already synced.
  for (const key of SYNC_STATE_META_KEYS) {
    await db.delete('meta', key);
  }

  return { counts };
}

export async function clearAllData(): Promise<void> {
  const db = await getDb();
  const storeNames = [
    'games',
    'analyses',
    'explanations',
    'tags',
    'thoughts',
    'puzzles',
    'lichessStats',
    'snapshots',
    'plans',
    'chat',
    'meta',
    'outbox',
  ] as const;
  for (const name of storeNames) {
    await db.clear(name);
  }
  try {
    for (const key of APP_LOCALSTORAGE_KEYS) {
      window.localStorage.removeItem(key);
    }
  } catch {
    // ignore — a blocked localStorage must not abort the IndexedDB clear.
  }
  // Local tombstone, written AFTER the clear so it survives it: the next
  // cloud pull reads this and harvests cloud doc ids WITHOUT re-downloading
  // bodies, so cleared data is not resurrected (see pullAllCloudData).
  // It is per-device: other devices keep syncing normally, and the cloud
  // copy stays intact as a backup. A cloud-side tombstone is NOT written
  // here — firestore.rules has no /meta/ match and the settings-doc update
  // whitelist has no cleared-at field, so the rules would reject it (see
  // docs/sync-honesty.md for the exact rule change that would enable it).
  await db.put('meta', { key: 'cloud_cleared_at', value: Date.now() });
}

// ---------------------------------------------------------------------------
// Supabase sync state + 3-month local cache (Supabase persistent game store).
// ADDITIVE ONLY: nothing above is changed. The local library keeps only the
// last ~90 days of games; older games live in Supabase Postgres and are
// fetched on demand through the /api/supabase proxy (see
// src/services/supabaseSync.ts). The browser never talks to Supabase
// directly and never holds a Supabase key.
// ---------------------------------------------------------------------------

/** Meta key for the last successful Supabase delta-sync timestamp (ISO string). */
export const SUPABASE_LAST_SYNC_META_KEY = 'supabase_last_sync_at';

/** Pinned games: ids the user explicitly saved for offline access. */
export const PINNED_GAMES_META_KEY = 'pinned_game_ids';

/** Ids of games pinned for offline access (empty array when none). */
export async function getPinnedGameIds(): Promise<string[]> {
  const stored = await getMeta<unknown>(PINNED_GAMES_META_KEY);
  if (!Array.isArray(stored)) return [];
  return stored.filter((v): v is string => typeof v === 'string' && v.length > 0);
}

export async function setPinnedGameIds(ids: string[]): Promise<void> {
  const deduped = [...new Set(ids.filter((id) => typeof id === 'string' && id.length > 0))];
  await setMeta(PINNED_GAMES_META_KEY, deduped);
}

/** Last successful Supabase delta sync, as the server's `serverNow` ISO string, or null if never synced. */
export async function getLastSupabaseSyncAt(): Promise<string | null> {
  return getMeta<string>(SUPABASE_LAST_SYNC_META_KEY);
}

/** Persist the last successful Supabase delta-sync timestamp (ISO string). */
export async function setLastSupabaseSyncAt(iso: string): Promise<void> {
  await setMeta(SUPABASE_LAST_SYNC_META_KEY, iso);
}

export interface PruneResult {
  games: number;
  analyses: number;
  explanations: number;
  tags: number;
  thoughts: number;
  /** Per-game full-eval meta rows (`full_eval_<gameId>`) removed. */
  fullEvals: number;
}

/**
 * Collect the ids of records in `games` or `analyses` whose `endTime` is
 * older than `cutoffSec`. Walks the `by-endTime` key cursor, so no record
 * bodies (and no PGNs) are loaded while scanning.
 */
async function collectIdsOlderThan(
  db: IDBPDatabase<ChessCoachDB>,
  store: 'games' | 'analyses',
  cutoffSec: number,
): Promise<string[]> {
  const tx = db.transaction(store, 'readonly');
  const ids: string[] = [];
  let cursor = await tx.store
    .index('by-endTime')
    .openKeyCursor(IDBKeyRange.upperBound(cutoffSec, true));
  while (cursor) {
    // `endTime` is epoch seconds; a missing/zero endTime cannot be dated,
    // so those records are never pruned.
    const endTime = typeof cursor.key === 'number' ? cursor.key : 0;
    if (endTime > 0) ids.push(String(cursor.primaryKey));
    cursor = await cursor.continue();
  }
  await tx.done;
  return ids;
}

/**
 * Delete games (and their analyses, explanations, tags, thoughts and
 * per-game full evals) whose `endTime` is older than `cutoffIso`.
 *
 * `endTime` is stored in epoch SECONDS (Chess.com `end_time`), so the ISO
 * cutoff is converted to seconds for the comparison. Records with a missing
 * or zero `endTime` cannot be dated and are never pruned. Games in
 * `excludeIds` (the user's pinned offline games) are never pruned, even
 * when they are older than the cutoff — a pin is a promise that the game
 * stays on the device.
 *
 * Analyses are pruned by their own `endTime` too, so an orphan analysis
 * whose game record is already gone is still removed. Puzzles, snapshots,
 * plans, chat and the offline outbox are NOT per-game library data and are
 * left untouched.
 */
export async function pruneGamesOlderThan(
  cutoffIso: string,
  excludeIds: ReadonlySet<string> = new Set(),
): Promise<PruneResult> {
  const cutoffMs = Date.parse(cutoffIso);
  if (!Number.isFinite(cutoffMs)) {
    throw new Error(`pruneGamesOlderThan: invalid cutoff ISO date: ${cutoffIso}`);
  }
  const cutoffSec = Math.floor(cutoffMs / 1000);
  const db = await getDb();

  const oldGameIds = await collectIdsOlderThan(db, 'games', cutoffSec);
  const oldAnalysisIds = await collectIdsOlderThan(db, 'analyses', cutoffSec);
  const gameIds = new Set<string>([...oldGameIds, ...oldAnalysisIds]);
  // Pinned games stay on the device whatever their date.
  for (const id of excludeIds) gameIds.delete(id);
  const empty: PruneResult = {
    games: 0,
    analyses: 0,
    explanations: 0,
    tags: 0,
    thoughts: 0,
    fullEvals: 0,
  };
  if (gameIds.size === 0) return empty;

  // Move-level records and per-game full evals for the pruned games.
  const explanationKeys: string[] = [];
  const tagKeys: string[] = [];
  const thoughtKeys: string[] = [];
  for (const gameId of gameIds) {
    const expKeys = await db.getAllKeysFromIndex('explanations', 'by-gameId', gameId);
    const tgKeys = await db.getAllKeysFromIndex('tags', 'by-gameId', gameId);
    const thKeys = await db.getAllKeysFromIndex('thoughts', 'by-gameId', gameId);
    explanationKeys.push(...expKeys.map(String));
    tagKeys.push(...tgKeys.map(String));
    thoughtKeys.push(...thKeys.map(String));
  }
  const metaKeys = await db.getAllKeys('meta');
  const fullEvalKeys = metaKeys
    .map(String)
    .filter((k) => k.startsWith('full_eval_') && gameIds.has(k.slice('full_eval_'.length)));

  const tx = db.transaction(
    ['games', 'analyses', 'explanations', 'tags', 'thoughts', 'meta'],
    'readwrite',
  );
  for (const gameId of gameIds) {
    await tx.objectStore('games').delete(gameId);
    await tx.objectStore('analyses').delete(gameId);
  }
  for (const key of explanationKeys) {
    await tx.objectStore('explanations').delete(key);
  }
  for (const key of tagKeys) {
    await tx.objectStore('tags').delete(key);
  }
  for (const key of thoughtKeys) {
    await tx.objectStore('thoughts').delete(key);
  }
  for (const key of fullEvalKeys) {
    await tx.objectStore('meta').delete(key);
  }
  await tx.done;

  return {
    games: oldGameIds.length,
    analyses: oldAnalysisIds.length,
    explanations: explanationKeys.length,
    tags: tagKeys.length,
    thoughts: thoughtKeys.length,
    fullEvals: fullEvalKeys.length,
  };
}
