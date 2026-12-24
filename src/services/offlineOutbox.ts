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
 * - Producers: call the queue* helpers below when a cloud push fails or
 *   while offline, instead of dropping the record. (Wiring the App.tsx call
 *   sites to enqueue on push failure is a follow-up — see docs/sync-honesty.md.)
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
  pushNoteToCloud,
  pushPlanToCloud,
  pushPuzzleProgressToCloud,
} from './cloudSync.ts';
import type {
  MoveExplanation,
  MoveTagRecord,
  PuzzleProgress,
  ThoughtNoteRecord,
  WeeklyPlan,
} from '../types/chess.ts';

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

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function pushItem(uid: string, item: OutboxItem): Promise<void> {
  const p = item.payload as Record<string, unknown>;
  switch (item.kind) {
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
  }
}

export interface ProcessOutboxResult {
  attempted: number;
  succeeded: number;
  failed: number;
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
    return { attempted: 0, succeeded: 0, failed: 0, failures: [] };
  }
  const items = await getOutboxItems(['pending', 'failed']);
  const result: ProcessOutboxResult = {
    attempted: items.length,
    succeeded: 0,
    failed: 0,
    failures: [],
  };
  for (const item of items) {
    try {
      await pushItem(uid, item);
      await updateOutboxItem({ ...item, status: 'done', attempts: item.attempts + 1, lastError: null });
      result.succeeded += 1;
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
