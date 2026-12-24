import {
  collection,
  doc,
  documentId,
  getCountFromServer,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  startAfter,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type FieldValue,
  type Query,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase.ts';
import { deleteMeta, getGameRecord, getMeta, setMeta } from './db.ts';
import type {
  GameAnalysisResult,
  LichessThemeStat,
  MoveExplanation,
  MoveTagRecord,
  ProgressSnapshot,
  PuzzleProgress,
  StoredGameRecord,
  ThoughtNoteRecord,
  WeeklyPlan,
} from '../types/chess.ts';
import type { AnalysisScope } from '../components/SettingsTab.tsx';

export interface CloudUserSettings {
  username: string;
  analysisScope: AnalysisScope;
  autoSyncEnabled: boolean;
  autoSyncAnalyze: boolean;
  boardTheme?: string;
  soundEnabled?: boolean;
  archiveCursor?: string;
  archiveCompleted?: boolean;
  lastAutoSyncAt?: number;
}

export type TrainingProgressKind = 'puzzle_elo' | 'lessons' | 'bot_records' | 'lichess_stats';

export interface PulledCloudData {
  settings: CloudUserSettings | null;
  games: StoredGameRecord[];
  analyses: GameAnalysisResult[];
  explanations: Record<string, MoveExplanation>;
  tags: Record<string, MoveTagRecord>;
  thoughts: Record<string, ThoughtNoteRecord>;
  puzzles: Record<string, PuzzleProgress>;
  snapshots: ProgressSnapshot[];
  plans: WeeklyPlan[];
  progress: Partial<Record<TrainingProgressKind, Record<string, unknown>>>;
  knownGameIds: Set<string>;
  knownAnalysisIds: Set<string>;
  // --- Slice E: sync honesty. The pull must never silently stop short. ---
  /** True per collection when the paged pull hit its cap (docs left unread). */
  capHit: Partial<Record<'games' | 'analyses' | 'notes' | 'puzzles', boolean>>;
  /** Server-side doc counts per collection (from getCountFromServer). */
  cloudCounts: Record<string, number>;
  /** Docs actually downloaded per collection this pull. */
  pulledCounts: Record<string, number>;
  /** Collections skipped this pull because their count was unchanged. */
  skippedCollections: string[];
  /**
   * True when a local "Clear local data" happened since the last sync: the
   * pull harvested cloud doc ids WITHOUT re-downloading bodies, so cleared
   * data is not resurrected. The cloud copy stays intact as a backup.
   */
  resurrectionBlocked: boolean;
  /** Cloud game ids whose PGN was at the 40,000-char clamp (see PGN note). */
  truncatedPgnGameIds: string[];
}

const VALID_ID_RE = /^[a-zA-Z0-9_-]+$/;

/**
 * Slice E — pull caps. Paged pulls stop here per collection; hitting the cap
 * must warn in the UI (see `cloud_pull_cap_hit` meta + OfflineIndicator),
 * never silently stop. At 8,500 games the library is ~17,000 docs across
 * games + analyses, so the 12,500-doc cap is reachable — the count-gated
 * skip in pullAllCloudData is what keeps a routine "Sync now" cheap.
 */
export const CLOUD_PULL_PAGE_SIZE = 500;
export const CLOUD_PULL_MAX_PAGES: Record<'games' | 'analyses' | 'notes' | 'puzzles', number> = {
  games: 25, // 12,500 docs
  analyses: 25, // 12,500 docs
  notes: 30, // 15,000 docs
  puzzles: 20, // 10,000 docs
};
/** Firestore rules cap a game doc's `pgn` at this many chars (see firestore.rules). */
export const CLOUD_PGN_CLAMP_CHARS = 40000;

export interface CloudPullCapWarning {
  collections: string[];
  cloudCounts: Record<string, number>;
  pulledCounts: Record<string, number>;
  at: number;
}

/** The persisted cap warning, if the last pull hit a collection cap. */
export async function getCloudPullCapWarning(): Promise<CloudPullCapWarning | null> {
  return getMeta<CloudPullCapWarning>('cloud_pull_cap_hit');
}

/** Dismisses the cap warning (it reappears if a later pull caps again). */
export async function dismissCloudPullCapWarning(): Promise<void> {
  await deleteMeta('cloud_pull_cap_hit');
}

export function safeDocId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  if (!cleaned || !VALID_ID_RE.test(cleaned)) {
    return `id_${Date.now()}`;
  }
  return cleaned;
}

function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)) as unknown as T;
  }
  if (value && typeof value === 'object' && value.constructor === Object) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out as T;
  }
  return value;
}

function clampStr(val: string | undefined, maxLen: number): string {
  if (!val) return '';
  return val.length > maxLen ? val.slice(0, maxLen) : val;
}

function gameDocPayload(uid: string, game: StoredGameRecord, isUpdate: boolean): Record<string, unknown> {
  const gameId = safeDocId(game.gameId);
  if (isUpdate) {
    return stripUndefined({
      ownerId: uid,
      gameId,
      username: clampStr(game.username, 64),
      url: clampStr(game.url, 300),
      date: clampStr(game.date, 32),
      endTime: game.endTime,
      timeClass: clampStr(game.timeClass, 32),
      playerColor: game.playerColor,
      playerRating: game.playerRating,
      opponent: clampStr(game.opponent, 64),
      opponentRating: game.opponentRating,
      result: game.result,
      opening: clampStr(game.opening, 200),
      ecoCode: clampStr(game.ecoCode, 16),
      pgn: clampStr(game.pgn, 40000),
      initialClockSec: game.initialClockSec,
      incrementSec: game.incrementSec,
      storedAt: game.storedAt,
      updatedAt: serverTimestamp(),
    });
  }
  return stripUndefined({
    ownerId: uid,
    gameId,
    username: clampStr(game.username, 64),
    url: clampStr(game.url, 300),
    date: clampStr(game.date, 32),
    endTime: game.endTime,
    timeClass: clampStr(game.timeClass, 32),
    playerColor: game.playerColor,
    playerRating: game.playerRating,
    opponent: clampStr(game.opponent, 64),
    opponentRating: game.opponentRating,
    result: game.result,
    opening: clampStr(game.opening, 200),
    ecoCode: clampStr(game.ecoCode, 16),
    pgn: clampStr(game.pgn, 40000),
    initialClockSec: game.initialClockSec,
    incrementSec: game.incrementSec,
    storedAt: game.storedAt,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
}

function analysisDocPayload(uid: string, result: GameAnalysisResult): Record<string, unknown> {
  const gameId = safeDocId(result.gameId);
  return stripUndefined({
    ownerId: uid,
    gameId,
    username: clampStr(result.username, 64),
    url: clampStr(result.url, 300),
    date: clampStr(result.date, 32),
    endTime: result.endTime,
    timeClass: clampStr(result.timeClass, 32),
    playerColor: result.playerColor,
    playerRating: result.playerRating,
    opponent: clampStr(result.opponent, 64),
    opponentRating: result.opponentRating,
    result: result.result,
    opening: clampStr(result.opening, 200),
    ecoCode: result.ecoCode ? clampStr(result.ecoCode, 16) : undefined,
    depth: result.depth,
    totalPlayerMoves: result.totalPlayerMoves,
    analyzedMoves: result.analyzedMoves,
    skippedMoves: result.skippedMoves,
    timePressureMoves: result.timePressureMoves,
    impulseMoves: result.impulseMoves,
    scrambleMoves: result.scrambleMoves,
    peakEvalCp: result.peakEvalCp,
    hadWinningAdvantage: result.hadWinningAdvantage,
    evalAfterMove10Cp: result.evalAfterMove10Cp,
    openingDrops: Array.isArray(result.openingDrops) ? result.openingDrops.slice(0, 40) : undefined,
    openingMoves: Array.isArray(result.openingMoves) ? result.openingMoves.slice(0, 40) : undefined,
    flaggedMoves: Array.isArray(result.flaggedMoves) ? result.flaggedMoves.slice(0, 150) : [],
    analyzedAt: result.analyzedAt,
  });
}

const settingsDocExistsUids = new Set<string>();

export async function loadCloudSettings(uid: string): Promise<CloudUserSettings | null> {
  const path = `users/${uid}/profile/settings`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'profile', 'settings'));
    if (!snap.exists()) return null;
    settingsDocExistsUids.add(uid);
    const d = snap.data();
    return {
      username: typeof d.username === 'string' ? d.username : '',
      analysisScope: (d.analysisScope as AnalysisScope) || 'last_3_months',
      autoSyncEnabled: Boolean(d.autoSyncEnabled),
      autoSyncAnalyze: Boolean(d.autoSyncAnalyze),
      boardTheme: typeof d.boardTheme === 'string' ? d.boardTheme : undefined,
      soundEnabled: typeof d.soundEnabled === 'boolean' ? d.soundEnabled : undefined,
      archiveCursor: typeof d.archiveCursor === 'string' ? d.archiveCursor : undefined,
      archiveCompleted: typeof d.archiveCompleted === 'boolean' ? d.archiveCompleted : undefined,
      lastAutoSyncAt: typeof d.lastAutoSyncAt === 'number' ? d.lastAutoSyncAt : undefined,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }
}

export async function saveCloudSettings(
  uid: string,
  settings: CloudUserSettings,
): Promise<void> {
  const path = `users/${uid}/profile/settings`;
  const ref = doc(db, 'users', uid, 'profile', 'settings');
  try {
    let exists = settingsDocExistsUids.has(uid);
    if (!exists) {
      const existing = await getDoc(ref);
      exists = existing.exists();
    }
    const cleaned = stripUndefined({
      username: clampStr(settings.username, 64),
      analysisScope: settings.analysisScope,
      autoSyncEnabled: settings.autoSyncEnabled,
      autoSyncAnalyze: settings.autoSyncAnalyze,
      boardTheme: settings.boardTheme ? clampStr(settings.boardTheme, 32) : undefined,
      soundEnabled: settings.soundEnabled,
      archiveCursor: settings.archiveCursor ? clampStr(settings.archiveCursor, 32) : undefined,
      archiveCompleted: settings.archiveCompleted,
      lastAutoSyncAt: settings.lastAutoSyncAt,
      updatedAt: serverTimestamp() as FieldValue,
    });
    if (exists) {
      await updateDoc(ref, cleaned);
    } else {
      await setDoc(ref, {
        ...cleaned,
        ownerId: uid,
        createdAt: serverTimestamp(),
      });
    }
    settingsDocExistsUids.add(uid);
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function pushGameToCloud(uid: string, game: StoredGameRecord): Promise<void> {
  const gameId = safeDocId(game.gameId);
  const path = `users/${uid}/games/${gameId}`;
  const ref = doc(db, 'users', uid, 'games', gameId);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      // Slice E — PGN truncation must never overwrite a fuller copy: the
      // cloud doc stores at most 40,000 chars (Firestore rules cap `pgn` at
      // 40,000), so a short local PGN must not clobber a longer cloud one.
      // Keep whichever PGN is longer; the same guard runs on the pull side.
      const existingPgn = typeof snap.data().pgn === 'string' ? (snap.data().pgn as string) : '';
      const localPgn = clampStr(game.pgn, 40000);
      const pgn = existingPgn.length > localPgn.length ? existingPgn : localPgn;
      await updateDoc(
        ref,
        stripUndefined({
          opening: clampStr(game.opening, 200),
          ecoCode: clampStr(game.ecoCode, 16),
          pgn,
          initialClockSec: game.initialClockSec,
          incrementSec: game.incrementSec,
          storedAt: game.storedAt,
          updatedAt: serverTimestamp(),
        }),
      );
    } else {
      await setDoc(ref, gameDocPayload(uid, game, false));
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

let quotaWritesPausedUntilMs = 0;

/**
 * Slice E — a quota-paused push resolves WITHOUT writing (the batch/single
 * push functions return early instead of throwing), so callers cannot tell
 * success from a silent skip by awaiting alone. App's push-or-queue helper
 * checks this after a push resolves and enqueues the record when paused.
 */
export function isCloudWritesPaused(): boolean {
  return Date.now() < quotaWritesPausedUntilMs;
}

function isQuotaError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /quota|resource[-_]exhausted/i.test(msg);
}

async function commitBatchWithTimeout(
  batch: ReturnType<typeof writeBatch>,
  timeoutMs = 8000,
): Promise<void> {
  if (Date.now() < quotaWritesPausedUntilMs) {
    throw new Error('Firestore daily quota temporarily paused; saved locally in IndexedDB.');
  }
  let timer: number | null = null;
  try {
    await Promise.race([
      batch.commit(),
      new Promise<never>((_resolve, reject) => {
        timer = window.setTimeout(() => {
          reject(new Error('Firestore batch commit timed out; saved locally in IndexedDB.'));
        }, timeoutMs);
      }),
    ]);
  } catch (err) {
    if (isQuotaError(err)) {
      quotaWritesPausedUntilMs = Date.now() + 10 * 60 * 1000;
    }
    throw err;
  } finally {
    if (timer !== null) {
      window.clearTimeout(timer);
    }
  }
}

/** Batch-creates new archived games (skips IDs already in knownGameIds to save writes & protect createdAt). */
export async function pushNewGamesBatchToCloud(
  uid: string,
  games: StoredGameRecord[],
  knownGameIds: Set<string>,
): Promise<number> {
  if (Date.now() < quotaWritesPausedUntilMs) return 0;
  const fresh = games.filter((g) => !knownGameIds.has(safeDocId(g.gameId)));
  if (fresh.length === 0) return 0;

  let written = 0;
  const CHUNK = 200;
  const path = `users/${uid}/games`;
  try {
    for (let i = 0; i < fresh.length; i += CHUNK) {
      const slice = fresh.slice(i, i + CHUNK);
      const batch = writeBatch(db);
      for (const game of slice) {
        const gameId = safeDocId(game.gameId);
        const ref = doc(db, 'users', uid, 'games', gameId);
        batch.set(ref, gameDocPayload(uid, game, false));
      }
      await commitBatchWithTimeout(batch);
      for (const game of slice) {
        knownGameIds.add(safeDocId(game.gameId));
      }
      written += slice.length;
    }
    return written;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function pushAnalysisToCloud(uid: string, result: GameAnalysisResult): Promise<void> {
  if (Date.now() < quotaWritesPausedUntilMs) return;
  const gameId = safeDocId(result.gameId);
  const path = `users/${uid}/analyses/${gameId}`;
  const ref = doc(db, 'users', uid, 'analyses', gameId);
  try {
    const snap = await getDoc(ref);
    const body = analysisDocPayload(uid, result);
    if (snap.exists()) {
      const { ownerId: _o, gameId: _g, username: _u, url: _url, date: _d, endTime: _e, timeClass: _tc, playerColor: _pc, playerRating: _pr, opponent: _op, opponentRating: _or, result: _r, ...updatable } = body;
      await updateDoc(ref, { ...updatable, updatedAt: serverTimestamp() });
    } else {
      await setDoc(ref, { ...body, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
    }
  } catch (error) {
    if (isQuotaError(error)) {
      quotaWritesPausedUntilMs = Date.now() + 10 * 60 * 1000;
    }
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

/** Batch-creates newly analyzed games (skips knownAnalysisIds, no per-doc read). */
export async function pushNewAnalysesBatchToCloud(
  uid: string,
  results: GameAnalysisResult[],
  knownAnalysisIds: Set<string>,
): Promise<number> {
  if (Date.now() < quotaWritesPausedUntilMs) return 0;
  const fresh = results.filter((r) => !knownAnalysisIds.has(safeDocId(r.gameId)));
  if (fresh.length === 0) return 0;

  let written = 0;
  const CHUNK = 50;
  const path = `users/${uid}/analyses`;
  try {
    for (let i = 0; i < fresh.length; i += CHUNK) {
      const slice = fresh.slice(i, i + CHUNK);
      const batch = writeBatch(db);
      for (const res of slice) {
        const gameId = safeDocId(res.gameId);
        const ref = doc(db, 'users', uid, 'analyses', gameId);
        batch.set(ref, {
          ...analysisDocPayload(uid, res),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }
      await commitBatchWithTimeout(batch);
      for (const res of slice) {
        knownAnalysisIds.add(safeDocId(res.gameId));
      }
      written += slice.length;
    }
    return written;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function pushNoteToCloud(
  uid: string,
  key: string,
  gameId: string,
  ply: number,
  partial: {
    note?: string;
    skipped?: boolean;
    theme?: string;
    source?: 'explain' | 'batch';
    explanation?: MoveExplanation;
  },
): Promise<void> {
  const noteKey = safeDocId(key);
  const safeGame = safeDocId(gameId);
  const path = `users/${uid}/notes/${noteKey}`;
  const ref = doc(db, 'users', uid, 'notes', noteKey);
  try {
    const snap = await getDoc(ref);
    const patch = stripUndefined({
      note: partial.note !== undefined ? clampStr(partial.note, 4000) : undefined,
      skipped: partial.skipped,
      theme: partial.theme ? clampStr(partial.theme, 40) : undefined,
      source: partial.source,
      explanation: partial.explanation ? stripUndefined(partial.explanation) : undefined,
      updatedAt: serverTimestamp(),
    });
    if (snap.exists()) {
      await updateDoc(ref, patch);
    } else {
      await setDoc(ref, {
        ...patch,
        ownerId: uid,
        key: noteKey,
        gameId: safeGame,
        ply,
        createdAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function pushPuzzleProgressToCloud(uid: string, rec: PuzzleProgress): Promise<void> {
  const puzzleKey = safeDocId(rec.key);
  const safeGame = safeDocId(rec.gameId);
  const path = `users/${uid}/puzzles/${puzzleKey}`;
  const ref = doc(db, 'users', uid, 'puzzles', puzzleKey);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      await updateDoc(ref, {
        box: rec.box,
        nextReviewAt: rec.nextReviewAt,
        attempts: rec.attempts,
        correctCount: rec.correctCount,
        wrongCount: rec.wrongCount,
        lastAttemptAt: rec.lastAttemptAt,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ownerId: uid,
        key: puzzleKey,
        gameId: safeGame,
        ply: rec.ply,
        box: rec.box,
        nextReviewAt: rec.nextReviewAt,
        attempts: rec.attempts,
        correctCount: rec.correctCount,
        wrongCount: rec.wrongCount,
        lastAttemptAt: rec.lastAttemptAt,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function pushSnapshotToCloud(uid: string, snapshot: ProgressSnapshot): Promise<void> {
  const snapshotId = safeDocId(snapshot.id);
  const path = `users/${uid}/snapshots/${snapshotId}`;
  const ref = doc(db, 'users', uid, 'snapshots', snapshotId);
  try {
    const snap = await getDoc(ref);
    const ratings = stripUndefined(snapshot.ratings ?? {});
    const themeCounts = stripUndefined(snapshot.themeCounts ?? {});
    if (snap.exists()) {
      await updateDoc(ref, {
        gamesCount: snapshot.gamesCount,
        mistakesPerGame: snapshot.mistakesPerGame,
        blundersPerGame: snapshot.blundersPerGame,
        themeCounts,
        ratings,
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ownerId: uid,
        id: snapshotId,
        date: clampStr(snapshot.date, 32),
        timestamp: snapshot.timestamp,
        gamesCount: snapshot.gamesCount,
        mistakesPerGame: snapshot.mistakesPerGame,
        blundersPerGame: snapshot.blundersPerGame,
        themeCounts,
        ratings,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function pushPlanToCloud(uid: string, plan: WeeklyPlan): Promise<void> {
  const planId = safeDocId(plan.id);
  const path = `users/${uid}/plans/${planId}`;
  const ref = doc(db, 'users', uid, 'plans', planId);
  try {
    const snap = await getDoc(ref);
    const body = stripUndefined({
      focus_themes: plan.focus_themes.slice(0, 20),
      weekly_goal: clampStr(plan.weekly_goal, 1000),
      days: plan.days.slice(0, 14),
      weeklyReview: plan.weeklyReview,
      updatedAt: serverTimestamp(),
    });
    if (snap.exists()) {
      await updateDoc(ref, body);
    } else {
      await setDoc(ref, {
        ...body,
        ownerId: uid,
        id: planId,
        weekStart: clampStr(plan.weekStart, 32),
        createdAtMs: plan.createdAt,
        createdAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function pushTrainingProgressToCloud(
  uid: string,
  kind: TrainingProgressKind,
  data: Record<string, unknown>,
): Promise<void> {
  const path = `users/${uid}/progress/${kind}`;
  const ref = doc(db, 'users', uid, 'progress', kind);
  try {
    const snap = await getDoc(ref);
    const cleaned = stripUndefined(data);
    if (snap.exists()) {
      await updateDoc(ref, { data: cleaned, updatedAt: serverTimestamp() });
    } else {
      await setDoc(ref, {
        ownerId: uid,
        kind,
        data: cleaned,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

/**
 * Slice E — same-count-edit detection. Every cloud doc carries an `updatedAt`
 * server timestamp (set by every push function), so the pull keeps a
 * per-collection max-`updatedAt` watermark in local meta
 * (`cloud_updated_watermarks`) next to the counts. A collection is skipped
 * only when its count AND its newest `updatedAt` are both unchanged — an
 * edit that replaces a document without changing the count bumps `updatedAt`
 * and is pulled. No new server schema: `updatedAt` already exists on every
 * doc, and the probe below needs no composite index (single-field
 * `orderBy('updatedAt')` on the user-scoped path; the `where ownerId == uid`
 * filter is left off deliberately — the path already scopes to this user).
 *
 * Honest limits: the probe reads the newest `updatedAt` just before the
 * pull, so an edit landing between probe and pull can still be missed until
 * the next sync; and a same-millisecond collision with the stored watermark
 * is invisible. A local push also bumps the cloud `updatedAt` above the
 * stored watermark, so the next full pull re-downloads that collection once
 * (idempotent merge) and re-arms the watermark — the gate still makes the
 * common no-change sync cheap. A failed probe never blocks a sync: unknown
 * means "pull the collection".
 */
function updatedAtToMillis(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (
    value &&
    typeof value === 'object' &&
    typeof (value as { toMillis?: unknown }).toMillis === 'function'
  ) {
    const ms = (value as { toMillis: () => number }).toMillis();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function maxUpdatedAtMillis(
  docs: ReadonlyArray<QueryDocumentSnapshot<DocumentData>>,
): number {
  let max = 0;
  for (const d of docs) {
    const ms = updatedAtToMillis(d.data().updatedAt);
    if (ms !== null && ms > max) max = ms;
  }
  return max;
}

/** One-time or count-checked bounded pull of user data from Firestore. */
export async function pullAllCloudData(
  uid: string,
  knownCache?: { gameIds: Set<string>; analysisIds: Set<string> },
): Promise<PulledCloudData> {
  const settings = await loadCloudSettings(uid);

  const listScoped = async (sub: string, maxDocs: number) => {
    const path = `users/${uid}/${sub}`;
    try {
      const q = query(collection(db, 'users', uid, sub), where('ownerId', '==', uid), limit(maxDocs));
      return await getDocs(q);
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  };

  const countScoped = async (sub: string): Promise<number> => {
    const path = `users/${uid}/${sub}`;
    try {
      const q = query(collection(db, 'users', uid, sub), where('ownerId', '==', uid));
      const snap = await getCountFromServer(q);
      return snap.data().count;
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  };

  const listPaginated = async (sub: string, pageSize: number, maxPages: number) => {
    const path = `users/${uid}/${sub}`;
    const docs: QueryDocumentSnapshot<DocumentData>[] = [];
    let cursor: QueryDocumentSnapshot<DocumentData> | null = null;
    try {
      const colRef = collection(db, 'users', uid, sub);
      for (let page = 0; page < maxPages; page++) {
        const q: Query<DocumentData> = cursor
          ? query(
              colRef,
              where('ownerId', '==', uid),
              orderBy(documentId()),
              startAfter(cursor),
              limit(pageSize),
            )
          : query(
              colRef,
              where('ownerId', '==', uid),
              orderBy(documentId()),
              limit(pageSize),
            );
        const snap: QuerySnapshot<DocumentData> = await getDocs(q);
        snap.forEach((d) => {
          docs.push(d);
        });
        if (snap.size < pageSize) break;
        cursor = snap.docs[snap.docs.length - 1] ?? null;
        if (!cursor) break;
      }
      return docs;
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, path);
    }
  };

  // --- Slice E: count-gated pull + cap honesty + clear-marker handling. ---
  // Server counts are cheap aggregate reads. A collection whose count is
  // unchanged since the last successful pull is skipped entirely, so a
  // "Sync now" with nothing new in the cloud costs ~7 count reads instead
  // of re-reading ~17,000 docs at 8,500-game scale. When a count grew, that
  // collection falls back to the capped paged pull below.
  //
  // Count alone cannot see a same-count edit (a note edited on another
  // device, no net doc change), so the gate ALSO checks the per-collection
  // max-`updatedAt` watermark: a 1-doc probe (`orderBy updatedAt desc,
  // limit 1` — no composite index needed, see the helpers above) returns
  // the newest cloud write, and the collection is skipped only when the
  // count matches AND that newest write is no newer than the watermark
  // stored after the last successful pull. A failed/empty probe fails open
  // to pulling the collection.
  const cachedCounts = (await getMeta<Record<string, number>>('cloud_known_counts')) ?? {};
  const cachedWatermarks =
    (await getMeta<Record<string, number>>('cloud_updated_watermarks')) ?? {};
  const cachedLastSyncAt = (await getMeta<number>('cloud_last_sync_at')) ?? 0;
  const clearedAt = (await getMeta<number>('cloud_cleared_at')) ?? 0;
  // A clear since the last sync means this device wiped its library on
  // purpose; the pull must not resurrect it (harvest path below).
  const clearMarkerActive = clearedAt > 0 && clearedAt > cachedLastSyncAt;

  const countSubs = ['games', 'analyses', 'notes', 'puzzles', 'snapshots', 'plans', 'progress'] as const;
  const cloudCountsArr = await Promise.all(countSubs.map((sub) => countScoped(sub)));
  const cloudCounts: Record<string, number> = {};
  countSubs.forEach((sub, i) => {
    cloudCounts[sub] = cloudCountsArr[i];
  });

  // Newest cloud `updatedAt` per collection (one doc read each). `null`
  // means the collection is empty OR the probe failed — both fail open to
  // pulling, except an empty collection, where the count alone decides.
  const probeMaxUpdatedAt = async (sub: string): Promise<number | null> => {
    try {
      const q = query(
        collection(db, 'users', uid, sub),
        orderBy('updatedAt', 'desc'),
        limit(1),
      );
      const snap = await getDocs(q);
      if (snap.empty) return null;
      return updatedAtToMillis(snap.docs[0]?.data().updatedAt);
    } catch {
      return null;
    }
  };
  const probeMaxArr = await Promise.all(countSubs.map((sub) => probeMaxUpdatedAt(sub)));
  const probeMax: Record<string, number | null> = {};
  countSubs.forEach((sub, i) => {
    probeMax[sub] = probeMaxArr[i];
  });

  /** True when neither the count nor the newest write has moved. */
  const watermarkOk = (sub: string): boolean => {
    if (cloudCounts[sub] === 0) return cachedCounts[sub] === 0;
    const cached = cachedWatermarks[sub];
    const max = probeMax[sub];
    return typeof cached === 'number' && max !== null && max <= cached;
  };

  const shouldSkip = (sub: string): boolean => {
    if (clearMarkerActive) return false; // the harvest path handles the marker
    const cached = cachedCounts[sub];
    return typeof cached === 'number' && cloudCounts[sub] === cached && watermarkOk(sub);
  };

  // Back-compat with the previous skip signal: knownCache id sets. Like the
  // count gate, it is only trusted when the watermark also agrees — a
  // same-count edit must not hide behind a matching id-set size.
  let skipGamesPull = shouldSkip('games');
  let skipAnalysesPull = shouldSkip('analyses');
  if (knownCache && (knownCache.gameIds.size > 0 || knownCache.analysisIds.size > 0)) {
    if (cloudCounts.games <= knownCache.gameIds.size && watermarkOk('games')) skipGamesPull = true;
    if (cloudCounts.analyses <= knownCache.analysisIds.size && watermarkOk('analyses')) skipAnalysesPull = true;
  }
  const skipNotesPull = shouldSkip('notes');
  const skipPuzzlesPull = shouldSkip('puzzles');
  const skipSnapshotsPull = shouldSkip('snapshots');
  const skipPlansPull = shouldSkip('plans');
  const skipProgressPull = shouldSkip('progress');

  const skippedCollections: string[] = [];
  if (skipGamesPull) skippedCollections.push('games');
  if (skipAnalysesPull) skippedCollections.push('analyses');
  if (skipNotesPull) skippedCollections.push('notes');
  if (skipPuzzlesPull) skippedCollections.push('puzzles');
  if (skipSnapshotsPull) skippedCollections.push('snapshots');
  if (skipPlansPull) skippedCollections.push('plans');
  if (skipProgressPull) skippedCollections.push('progress');

  const [gamesDocs, analysesDocs, notesDocs, puzzlesDocs, snapshotsSnap, plansSnap, progressSnap] =
    await Promise.all([
      skipGamesPull
        ? Promise.resolve([] as QueryDocumentSnapshot<DocumentData>[])
        : listPaginated('games', CLOUD_PULL_PAGE_SIZE, CLOUD_PULL_MAX_PAGES.games),
      skipAnalysesPull
        ? Promise.resolve([] as QueryDocumentSnapshot<DocumentData>[])
        : listPaginated('analyses', CLOUD_PULL_PAGE_SIZE, CLOUD_PULL_MAX_PAGES.analyses),
      skipNotesPull
        ? Promise.resolve([] as QueryDocumentSnapshot<DocumentData>[])
        : listPaginated('notes', CLOUD_PULL_PAGE_SIZE, CLOUD_PULL_MAX_PAGES.notes),
      skipPuzzlesPull
        ? Promise.resolve([] as QueryDocumentSnapshot<DocumentData>[])
        : listPaginated('puzzles', CLOUD_PULL_PAGE_SIZE, CLOUD_PULL_MAX_PAGES.puzzles),
      skipSnapshotsPull ? Promise.resolve(undefined) : listScoped('snapshots', 365),
      skipPlansPull ? Promise.resolve(undefined) : listScoped('plans', 52),
      skipProgressPull ? Promise.resolve(undefined) : listScoped('progress', 10),
    ]);

  // Paged-pull caps: a collection is capped when the pull returned the
  // maximum page budget AND the server says more docs exist. A capped pull
  // is reported (capHit + persisted meta warning for OfflineIndicator),
  // never silently treated as complete — and its count is NOT persisted, so
  // the next sync retries the pull instead of skipping forever.
  const pulledCounts: Record<string, number> = {
    games: gamesDocs.length,
    analyses: analysesDocs.length,
    notes: notesDocs.length,
    puzzles: puzzlesDocs.length,
    snapshots: snapshotsSnap?.size ?? 0,
    plans: plansSnap?.size ?? 0,
    progress: progressSnap?.size ?? 0,
  };
  const capHit: PulledCloudData['capHit'] = {
    games:
      gamesDocs.length >= CLOUD_PULL_PAGE_SIZE * CLOUD_PULL_MAX_PAGES.games &&
      cloudCounts.games > gamesDocs.length,
    analyses:
      analysesDocs.length >= CLOUD_PULL_PAGE_SIZE * CLOUD_PULL_MAX_PAGES.analyses &&
      cloudCounts.analyses > analysesDocs.length,
    notes:
      notesDocs.length >= CLOUD_PULL_PAGE_SIZE * CLOUD_PULL_MAX_PAGES.notes &&
      cloudCounts.notes > notesDocs.length,
    puzzles:
      puzzlesDocs.length >= CLOUD_PULL_PAGE_SIZE * CLOUD_PULL_MAX_PAGES.puzzles &&
      cloudCounts.puzzles > puzzlesDocs.length,
  };

  let resurrectionBlocked = false;
  if (clearMarkerActive) {
    // "Clear local data" happened since the last sync: harvest cloud doc ids
    // WITHOUT re-downloading bodies, so the cleared library is not
    // resurrected. The parsing loops below keep only the ids (knownGameIds /
    // knownAnalysisIds) and drop every body, so the next sync count-gates
    // and skips; the cloud copy stays intact as a backup and other devices
    // are unaffected (the marker is per-device).
    // Cost: one capped read to learn the ids — cheaper than re-downloading
    // bodies, and unavoidable without a projection query (the web SDK has
    // none) or a cloud tombstone (blocked by firestore.rules — see
    // docs/sync-honesty.md). If the harvest itself hits the cap, the tail
    // past 12,500 docs is unknown and can still resurrect on a later sync.
    resurrectionBlocked = true;
    pulledCounts.games = 0;
    pulledCounts.analyses = 0;
    pulledCounts.notes = 0;
    pulledCounts.puzzles = 0;
    pulledCounts.snapshots = 0;
    pulledCounts.plans = 0;
    pulledCounts.progress = 0;
    // Marker honored exactly once; the persisted counts below make future
    // syncs skip via the count gate.
    await setMeta('cloud_cleared_at', 0);
  }

  const games: StoredGameRecord[] = [];
  const knownGameIds = skipGamesPull && knownCache ? new Set<string>(knownCache.gameIds) : new Set<string>();
  for (const d of gamesDocs) {
    const v = d.data() as Record<string, unknown>;
    const gameId = String(v.gameId ?? d.id);
    knownGameIds.add(gameId);
    // Clear-marker harvest: ids only, bodies dropped (see above).
    if (clearMarkerActive) continue;
    games.push({
      gameId,
      username: String(v.username ?? ''),
      url: String(v.url ?? ''),
      date: String(v.date ?? ''),
      endTime: Number(v.endTime ?? 0),
      timeClass: String(v.timeClass ?? 'rapid'),
      playerColor: v.playerColor === 'black' ? 'black' : 'white',
      playerRating: Number(v.playerRating ?? 0),
      opponent: String(v.opponent ?? ''),
      opponentRating: Number(v.opponentRating ?? 0),
      result: v.result === 'win' || v.result === 'loss' ? v.result : 'draw',
      opening: String(v.opening ?? ''),
      ecoCode: String(v.ecoCode ?? ''),
      pgn: String(v.pgn ?? ''),
      initialClockSec: typeof v.initialClockSec === 'number' ? v.initialClockSec : undefined,
      incrementSec: typeof v.incrementSec === 'number' ? v.incrementSec : undefined,
      storedAt: Number(v.storedAt ?? Date.now()),
    });
  }
  games.sort((a, b) => b.endTime - a.endTime);

  // Slice E — PGN truncation must not overwrite a fuller local copy: cloud
  // PGNs are clamped at 40,000 chars on upload, so a cloud PGN sitting
  // exactly at the clamp may be a truncated copy of a longer local PGN.
  // When that happens, keep the longer local PGN in the pulled record so
  // the merge in App.tsx does not downgrade the local library. (The push
  // side has the mirror guard in pushGameToCloud.)
  const truncatedPgnGameIds: string[] = [];
  for (const g of games) {
    if (g.pgn.length >= CLOUD_PGN_CLAMP_CHARS) {
      truncatedPgnGameIds.push(g.gameId);
      try {
        const local = await getGameRecord(g.gameId);
        if (local && local.pgn.length > g.pgn.length) {
          g.pgn = local.pgn;
        }
      } catch {
        // Local read failure: keep the cloud PGN rather than failing the pull.
      }
    }
  }

  const analyses: GameAnalysisResult[] = [];
  const knownAnalysisIds =
    skipAnalysesPull && knownCache ? new Set<string>(knownCache.analysisIds) : new Set<string>();
  for (const d of analysesDocs) {
    const v = d.data() as Record<string, unknown>;
    const gameId = String(v.gameId ?? d.id);
    knownAnalysisIds.add(gameId);
    // Clear-marker harvest: ids only, bodies dropped (see above).
    if (clearMarkerActive) continue;
    analyses.push({
      gameId,
      username: String(v.username ?? ''),
      url: String(v.url ?? ''),
      date: String(v.date ?? ''),
      endTime: Number(v.endTime ?? 0),
      timeClass: String(v.timeClass ?? 'rapid'),
      playerColor: v.playerColor === 'black' ? 'black' : 'white',
      playerRating: Number(v.playerRating ?? 0),
      opponent: String(v.opponent ?? ''),
      opponentRating: Number(v.opponentRating ?? 0),
      result: v.result === 'win' || v.result === 'loss' ? v.result : 'draw',
      opening: String(v.opening ?? ''),
      ecoCode: typeof v.ecoCode === 'string' ? v.ecoCode : undefined,
      depth: Number(v.depth ?? 12),
      totalPlayerMoves: Number(v.totalPlayerMoves ?? 0),
      analyzedMoves: Number(v.analyzedMoves ?? 0),
      skippedMoves: Number(v.skippedMoves ?? 0),
      timePressureMoves: typeof v.timePressureMoves === 'number' ? v.timePressureMoves : undefined,
      impulseMoves: typeof v.impulseMoves === 'number' ? v.impulseMoves : undefined,
      scrambleMoves: typeof v.scrambleMoves === 'number' ? v.scrambleMoves : undefined,
      peakEvalCp: typeof v.peakEvalCp === 'number' ? v.peakEvalCp : undefined,
      hadWinningAdvantage: typeof v.hadWinningAdvantage === 'boolean' ? v.hadWinningAdvantage : undefined,
      evalAfterMove10Cp: typeof v.evalAfterMove10Cp === 'number' ? v.evalAfterMove10Cp : undefined,
      openingDrops: Array.isArray(v.openingDrops) ? (v.openingDrops as GameAnalysisResult['openingDrops']) : undefined,
      openingMoves: Array.isArray(v.openingMoves) ? (v.openingMoves as GameAnalysisResult['openingMoves']) : undefined,
      flaggedMoves: Array.isArray(v.flaggedMoves) ? (v.flaggedMoves as GameAnalysisResult['flaggedMoves']) : [],
      analyzedAt: Number(v.analyzedAt ?? Date.now()),
      fromCache: true,
    });
  }
  analyses.sort((a, b) => b.endTime - a.endTime);

  const explanations: Record<string, MoveExplanation> = {};
  const tags: Record<string, MoveTagRecord> = {};
  const thoughts: Record<string, ThoughtNoteRecord> = {};
  for (const d of notesDocs) {
    // Clear-marker harvest: bodies dropped (see above).
    if (clearMarkerActive) continue;
    const v = d.data() as Record<string, unknown>;
    const key = String(v.key ?? d.id);
    const gameId = String(v.gameId ?? '');
    const ply = Number(v.ply ?? 0);
    if (typeof v.note === 'string' || typeof v.skipped === 'boolean') {
      thoughts[key] = {
        key,
        gameId,
        ply,
        note: typeof v.note === 'string' ? v.note : '',
        skipped: Boolean(v.skipped),
        updatedAt: Date.now(),
      };
    }
    if (typeof v.theme === 'string') {
      tags[key] = {
        key,
        gameId,
        ply,
        theme: v.theme as MoveTagRecord['theme'],
        source: v.source === 'explain' ? 'explain' : 'batch',
        updatedAt: Date.now(),
      };
    }
    if (v.explanation && typeof v.explanation === 'object') {
      explanations[key] = v.explanation as MoveExplanation;
    }
  }

  const puzzles: Record<string, PuzzleProgress> = {};
  for (const d of puzzlesDocs) {
    // Clear-marker harvest: bodies dropped (see above).
    if (clearMarkerActive) continue;
    const v = d.data() as Record<string, unknown>;
    const key = String(v.key ?? d.id);
    puzzles[key] = {
      key,
      gameId: String(v.gameId ?? ''),
      ply: Number(v.ply ?? 0),
      box: Number(v.box ?? 1),
      nextReviewAt: Number(v.nextReviewAt ?? 0),
      attempts: Number(v.attempts ?? 0),
      correctCount: Number(v.correctCount ?? 0),
      wrongCount: Number(v.wrongCount ?? 0),
      lastAttemptAt: Number(v.lastAttemptAt ?? 0),
    };
  }

  const snapshots: ProgressSnapshot[] = [];
  // Clear-marker harvest drops these bodies too; `?.` because the pull may
  // have been skipped via the count gate.
  if (!clearMarkerActive) snapshotsSnap?.forEach((d) => {
    const v = d.data() as Record<string, unknown>;
    snapshots.push({
      id: String(v.id ?? d.id),
      date: String(v.date ?? ''),
      timestamp: Number(v.timestamp ?? 0),
      gamesCount: Number(v.gamesCount ?? 0),
      mistakesPerGame: Number(v.mistakesPerGame ?? 0),
      blundersPerGame: Number(v.blundersPerGame ?? 0),
      themeCounts: (v.themeCounts as Record<string, number>) ?? {},
      ratings: (v.ratings as ProgressSnapshot['ratings']) ?? {},
    });
  });
  snapshots.sort((a, b) => a.timestamp - b.timestamp);

  const plans: WeeklyPlan[] = [];
  if (!clearMarkerActive) plansSnap?.forEach((d) => {
    const v = d.data() as Record<string, unknown>;
    plans.push({
      id: String(v.id ?? d.id),
      weekStart: String(v.weekStart ?? ''),
      createdAt: Number(v.createdAtMs ?? 0),
      focus_themes: Array.isArray(v.focus_themes) ? (v.focus_themes as string[]) : [],
      weekly_goal: String(v.weekly_goal ?? ''),
      days: Array.isArray(v.days) ? (v.days as WeeklyPlan['days']) : [],
      weeklyReview: v.weeklyReview ? (v.weeklyReview as WeeklyPlan['weeklyReview']) : undefined,
    });
  });
  plans.sort((a, b) => b.createdAt - a.createdAt);

  const progress: Partial<Record<TrainingProgressKind, Record<string, unknown>>> = {};
  if (!clearMarkerActive) progressSnap?.forEach((d) => {
    const v = d.data() as Record<string, unknown>;
    const kind = v.kind as TrainingProgressKind;
    if (v.data && typeof v.data === 'object') {
      progress[kind] = v.data as Record<string, unknown>;
    }
  });

  // Persist the fresh counts so the next pull can count-gate. A collection
  // that hit its cap is NOT persisted: its count would make the next sync
  // skip a pull that is known-incomplete, silently losing the tail.
  const countsToPersist: Record<string, number> = { ...cloudCounts };
  for (const sub of ['games', 'analyses', 'notes', 'puzzles'] as const) {
    if (capHit[sub]) delete countsToPersist[sub];
  }
  await setMeta('cloud_known_counts', countsToPersist);

  // Persist the fresh max-`updatedAt` watermarks the same way: only for
  // collections actually pulled uncapped this run (skipped ones keep their
  // stored watermark; capped ones keep none, so the next sync retries the
  // pull instead of trusting a watermark from a partial head). A watermark
  // is the newest write seen — probe, pulled docs, or the stored value,
  // whichever is greatest — so it only ever moves forward.
  const watermarksToPersist: Record<string, number> = { ...cachedWatermarks };
  const pulledDocMax: Record<string, number> = {
    games: maxUpdatedAtMillis(gamesDocs),
    analyses: maxUpdatedAtMillis(analysesDocs),
    notes: maxUpdatedAtMillis(notesDocs),
    puzzles: maxUpdatedAtMillis(puzzlesDocs),
    snapshots: maxUpdatedAtMillis(snapshotsSnap?.docs ?? []),
    plans: maxUpdatedAtMillis(plansSnap?.docs ?? []),
    progress: maxUpdatedAtMillis(progressSnap?.docs ?? []),
  };
  const skippedBySub: Record<string, boolean> = {
    games: skipGamesPull,
    analyses: skipAnalysesPull,
    notes: skipNotesPull,
    puzzles: skipPuzzlesPull,
    snapshots: skipSnapshotsPull,
    plans: skipPlansPull,
    progress: skipProgressPull,
  };
  for (const sub of countSubs) {
    if (skippedBySub[sub]) continue;
    if ((capHit as Partial<Record<string, boolean>>)[sub]) {
      delete watermarksToPersist[sub];
      continue;
    }
    const seen = Math.max(
      cachedWatermarks[sub] ?? 0,
      probeMax[sub] ?? 0,
      pulledDocMax[sub] ?? 0,
    );
    if (seen > 0) watermarksToPersist[sub] = seen;
  }
  await setMeta('cloud_updated_watermarks', watermarksToPersist);

  // Cap warning for the UI (OfflineIndicator reads this meta key): visible,
  // dismissible, and cleared automatically once a pull completes uncapped.
  const cappedCollections = (Object.keys(capHit) as Array<keyof typeof capHit>).filter(
    (k) => capHit[k],
  );
  if (cappedCollections.length > 0) {
    await setMeta('cloud_pull_cap_hit', {
      collections: cappedCollections,
      cloudCounts,
      pulledCounts,
      at: Date.now(),
    });
  } else {
    await deleteMeta('cloud_pull_cap_hit');
  }

  return {
    settings,
    games,
    analyses,
    explanations,
    tags,
    thoughts,
    puzzles,
    snapshots,
    plans,
    progress,
    knownGameIds,
    knownAnalysisIds,
    capHit,
    cloudCounts,
    pulledCounts,
    skippedCollections,
    resurrectionBlocked,
    truncatedPgnGameIds,
  };
}

/** Uploads any local-only records to Firestore so existing IndexedDB history is backed up immediately. */
export async function pushLocalSnapshotToCloud(
  uid: string,
  payload: {
    games: StoredGameRecord[];
    analyses: GameAnalysisResult[];
    knownGameIds: Set<string>;
    knownAnalysisIds: Set<string>;
    lichessStats?: LichessThemeStat[];
  },
): Promise<{ gamesUploaded: number; analysesUploaded: number }> {
  const gamesUploaded = await pushNewGamesBatchToCloud(uid, payload.games, payload.knownGameIds);
  const analysesUploaded = await pushNewAnalysesBatchToCloud(
    uid,
    payload.analyses,
    payload.knownAnalysisIds,
  );
  if (payload.lichessStats && payload.lichessStats.length > 0) {
    const map: Record<string, unknown> = {};
    for (const s of payload.lichessStats) {
      map[safeDocId(s.theme)] = s;
    }
    await pushTrainingProgressToCloud(uid, 'lichess_stats', map);
  }
  return { gamesUploaded, analysesUploaded };
}
