/**
 * Slice E — offline outbox.
 *
 * Offline-created notes / tags / thought notes / plans / puzzle progress are
 * queued in IndexedDB (the `outbox` store, see db.ts) and retried when the
 * browser comes back online, or from the manual Retry button in
 * OfflineIndicator. Guarantees:
 *
 * - Never silently dropped: a failed item stays queued with `lastError` and
 *   is retried on the next reconnect / manual retry. Only a successful push
 *   marks it `done` (pruned later by clearDoneOutboxItems).
 * - Never applied twice: the item id (`kind:recordKey`) is the idempotency
 *   key. Re-enqueueing the same record overwrites the queued item, and every
 *   push below is an upsert keyed by the same Firestore doc id, so processing
 *   an item twice writes the same document twice — no duplicates.
 * - Producers: App.tsx routes every cloud push through `pushOrQueue`, which
 *   calls the queue* helpers below when a push fails, when the device is
 *   offline, or when Firestore writes are quota-paused (those pushes resolve
 *   without writing). The outbox is flushed from runCloudSync and from
 *   OfflineIndicator (on reconnect / mount / manual Retry).
 */
import {
  clearDoneOutboxItems,
  deleteOutboxItem,
  enqueueOutboxItem,
  getOutboxCounts,
  getOutboxItems,
  updateOutboxItem,
  type OutboxItem,
} from './db.ts';
import {
  pushAnalysisToCloud,
  pushGameToCloud,
  pushNoteToCloud,
  pushPlanToCloud,
  pushPuzzleProgressToCloud,
  pushSnapshotToCloud,
  pushTrainingProgressToCloud,
  saveCloudSettings,
  type CloudUserSettings,
  type TrainingProgressKind,
} from './cloudSync.ts';
import type {
  GameAnalysisResult,
  MoveExplanation,
  MoveTagRecord,
  ProgressSnapshot,
  PuzzleProgress,
  StoredGameRecord,
  ThoughtNoteRecord,
  WeeklyPlan,
} from '../types/chess.ts';

/**
 * Kinds App pushes that db.ts's OutboxItem kind union predates. The union
 * in db.ts cannot be widened from here (db.ts is outside this slice), so
 * producers cast to it; the payload — not the kind string — decides which
 * push runs, and Firestore upserts make re-processing idempotent either way.
 */
export type OutboxKind = OutboxItem['kind'] | 'game' | 'analysis' | 'snapshot' | 'training' | 'settings';

export type { OutboxItem };
export { getOutboxCounts, clearDoneOutboxItems, deleteOutboxItem };

export interface OutboxSummary {
  pending: number;
  failed: number;
  done: number;
  total: number;
  lastError: string | null;
}

export async function getOutboxSummary(): Promise<OutboxSummary> {
  return getOutboxCounts();
}

/** Queue a thought note / explanation note for sync (id = note:<key>). */
export async function queueNoteForSync(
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
): Promise<OutboxItem> {
  return enqueueOutboxItem('note', key, { key, gameId, ply, partial });
}

/** Queue a thought-note record (same Firestore note doc as a note). */
export async function queueThoughtForSync(record: ThoughtNoteRecord): Promise<OutboxItem> {
  return enqueueOutboxItem('thought', record.key, {
    key: record.key,
    gameId: record.gameId,
    ply: record.ply,
    partial: { note: record.note, skipped: record.skipped },
  });
}

/** Queue a move tag for sync (id = tag:<key>). */
export async function queueTagForSync(record: MoveTagRecord): Promise<OutboxItem> {
  return enqueueOutboxItem('tag', record.key, {
    key: record.key,
    gameId: record.gameId,
    ply: record.ply,
    partial: { theme: record.theme, source: record.source },
  });
}

/** Queue a weekly plan for sync (id = plan:<plan id>). */
export async function queuePlanForSync(plan: WeeklyPlan): Promise<OutboxItem> {
  return enqueueOutboxItem('plan', plan.id, { plan });
}

/** Queue puzzle (SRS) progress for sync (id = puzzle:<key>). */
export async function queuePuzzleProgressForSync(
  record: PuzzleProgress,
): Promise<OutboxItem> {
  return enqueueOutboxItem('puzzle', record.key, { record });
}

/** Queue a single archived game for sync (id = game:<gameId>). */
export async function queueGameForSync(game: StoredGameRecord): Promise<OutboxItem> {
  return enqueueOutboxItem('game' as OutboxItem['kind'], game.gameId, { game });
}

/** Queue a single game analysis for sync (id = analysis:<gameId>). */
export async function queueAnalysisForSync(
  result: GameAnalysisResult,
): Promise<OutboxItem> {
  return enqueueOutboxItem('analysis' as OutboxItem['kind'], result.gameId, { result });
}

/** Queue a progress snapshot for sync (id = snapshot:<snapshot id>). */
export async function queueSnapshotForSync(
  snapshot: ProgressSnapshot,
): Promise<OutboxItem> {
  return enqueueOutboxItem('snapshot' as OutboxItem['kind'], snapshot.id, { snapshot });
}

/** Queue a training-progress map for sync (id = training:<kind>). */
export async function queueTrainingProgressForSync(
  kind: TrainingProgressKind,
  data: Record<string, unknown>,
): Promise<OutboxItem> {
  return enqueueOutboxItem('training' as OutboxItem['kind'], kind, { kind, data });
}

/** Queue the user settings doc for sync (id = settings:settings). */
export async function queueSettingsForSync(
  settings: CloudUserSettings,
): Promise<OutboxItem> {
  return enqueueOutboxItem('settings' as OutboxItem['kind'], 'settings', { settings });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function pushItem(uid: string, item: OutboxItem): Promise<void> {
  const p = item.payload as Record<string, unknown>;
  // `kind` is widened by the producers (see OutboxKind): switch on the
  // plain string so kinds db.ts's union predates still dispatch.
  switch (item.kind as string) {
    case 'note':
    case 'thought':
    case 'tag': {
      const partial = p.partial as {
        note?: string;
        skipped?: boolean;
        theme?: string;
        source?: 'explain' | 'batch';
        explanation?: MoveExplanation;
      };
      await pushNoteToCloud(
        uid,
        String(p.key),
        String(p.gameId),
        Number(p.ply),
        partial,
      );
      return;
    }
    case 'plan':
      await pushPlanToCloud(uid, p.plan as WeeklyPlan);
      return;
    case 'puzzle':
      await pushPuzzleProgressToCloud(uid, p.record as PuzzleProgress);
      return;
    case 'game':
      await pushGameToCloud(uid, p.game as StoredGameRecord);
      return;
    case 'analysis':
      await pushAnalysisToCloud(uid, p.result as GameAnalysisResult);
      return;
    case 'snapshot':
      await pushSnapshotToCloud(uid, p.snapshot as ProgressSnapshot);
      return;
    case 'training':
      await pushTrainingProgressToCloud(
        uid,
        p.kind as TrainingProgressKind,
        p.data as Record<string, unknown>,
      );
      return;
    case 'settings':
      await saveCloudSettings(uid, p.settings as CloudUserSettings);
      return;
  }
}

export interface ProcessOutboxResult {
  attempted: number;
  succeeded: number;
  failed: number;
  /** Items that succeeded this run (callers mark them known in the cloud). */
  succeededItems: Array<{ id: string; kind: string; recordKey: string }>;
  /** Items that failed this run (still queued, with lastError set). */
  failures: Array<{ id: string; kind: OutboxItem['kind']; error: string }>;
}

/**
 * Retries every pending/failed outbox item against Firestore. Items are
 * processed oldest-first; a success marks the item done, a failure records
 * the error and leaves the item queued. Returns a summary — callers surface
 * failures in the UI instead of dropping them.
 */
export async function processOutbox(uid: string): Promise<ProcessOutboxResult> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return { attempted: 0, succeeded: 0, failed: 0, succeededItems: [], failures: [] };
  }
  const items = await getOutboxItems(['pending', 'failed']);
  const result: ProcessOutboxResult = {
    attempted: items.length,
    succeeded: 0,
    failed: 0,
    succeededItems: [],
    failures: [],
  };
  for (const item of items) {
    try {
      await pushItem(uid, item);
      await updateOutboxItem({ ...item, status: 'done', attempts: item.attempts + 1, lastError: null });
      result.succeeded += 1;
      result.succeededItems.push({ id: item.id, kind: item.kind, recordKey: item.recordKey });
    } catch (err) {
      const message = errorMessage(err);
      await updateOutboxItem({
        ...item,
        status: 'failed',
        attempts: item.attempts + 1,
        lastError: message,
      });
      result.failed += 1;
      result.failures.push({ id: item.id, kind: item.kind, error: message });
    }
  }
  // Prune successes so the store stays small; pending/failed are never pruned.
  if (result.succeeded > 0) {
    await clearDoneOutboxItems().catch(() => {});
  }
  return result;
}
