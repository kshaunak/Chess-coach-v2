/**
 * retestLoop.ts — Slice C re-test loop.
 *
 * Failed blunders / lichess puzzles re-appear at +1 / +3 / +7 days until
 * they are passed twice, then retire. Storage lives in the existing `meta`
 * IndexedDB store (getMeta/setMeta) — no db.ts schema change and no
 * version bump, so there is nothing for another slice to conflict with.
 *
 * Lifecycle per item:
 *   fail  -> failCount+1, dueAt = now + INTERVALS[min(failCount-1, 2)] days
 *   pass  -> passes+1; passes >= 2 retires the item, otherwise due tomorrow
 *            so the second pass is a genuine re-test, not same-session luck.
 */
import type { EvaluatedMove } from '../types/chess.ts';
import { getMeta, makeMoveKey, setMeta } from './db.ts';
import type { ArchiveSummary } from './archiveSummary.ts';

export const RETEST_META_KEY = 'retest_items_v1';
/** Days until the next re-test after the 1st / 2nd / 3rd+ failure. */
export const RETEST_INTERVAL_DAYS = [1, 3, 7] as const;
/** Consecutive passes after which the item retires. */
export const RETEST_PASSES_TO_RETIRE = 2;

export type RetestKind = 'blunder' | 'lichess';

export interface RetestItem {
  key: string;
  kind: RetestKind;
  /** Blunder re-tests: the game + ply that failed. */
  gameId?: string;
  ply?: number;
  fenBefore?: string;
  /** Lichess re-tests: the puzzle that failed (re-tested by theme + rating band). */
  puzzleId?: string;
  theme?: string;
  puzzleRating?: number;
  label: string;
  passes: number;
  failCount: number;
  dueAt: number;
  createdAt: number;
  lastAttemptAt: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function isRetestItem(v: unknown): v is RetestItem {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.key === 'string' &&
    (r.kind === 'blunder' || r.kind === 'lichess') &&
    typeof r.passes === 'number' &&
    typeof r.failCount === 'number' &&
    typeof r.dueAt === 'number'
  );
}

export async function getAllRetests(): Promise<RetestItem[]> {
  const raw = await getMeta<unknown>(RETEST_META_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRetestItem);
}

async function saveAllRetests(items: RetestItem[]): Promise<void> {
  await setMeta(RETEST_META_KEY, items);
}

/** Items whose re-test date has arrived (or passed), oldest due first. */
export async function getDueRetests(now = Date.now()): Promise<RetestItem[]> {
  const all = await getAllRetests();
  return all
    .filter((i) => i.dueAt <= now)
    .sort((a, b) => a.dueAt - b.dueAt);
}

/**
 * Slice C: prioritise due re-tests by the archive's leak labels.
 *
 * What stays local, and why: the re-test RECORDS themselves (which items
 * exist, their pass/fail counts, due dates) live in IndexedDB on this
 * device — they are the user's own practice history, and the archive
 * stores no per-item practice state. Only the ORDER changes: an item
 * whose game is one of an archive top leak's example games, or whose
 * label names a leak, is shown first (in leak order, most frequent leak
 * first), because re-testing the worst leak first is worth more than
 * re-testing in due-date order. Items matching no leak keep their
 * due-date order after the leak items. With no archive, the order is
 * unchanged (due date only).
 */
export function sortRetestsByArchiveLeaks(
  items: RetestItem[],
  archive: ArchiveSummary | null | undefined,
): RetestItem[] {
  const leaks = archive?.topLeaks ?? [];
  if (leaks.length === 0) return [...items].sort((a, b) => a.dueAt - b.dueAt);
  const leakRank = (item: RetestItem): number => {
    for (let i = 0; i < leaks.length; i++) {
      const leak = leaks[i];
      const label = (leak.label ?? '').toLowerCase();
      if (item.gameId && (leak.exampleGameIds ?? []).includes(item.gameId)) return i;
      if (label && item.label.toLowerCase().includes(label)) return i;
    }
    return Number.POSITIVE_INFINITY;
  };
  return [...items].sort((a, b) => {
    const ra = leakRank(a);
    const rb = leakRank(b);
    if (ra !== rb) return ra - rb;
    return a.dueAt - b.dueAt;
  });
}

export async function getRetestItem(key: string): Promise<RetestItem | null> {
  const all = await getAllRetests();
  return all.find((i) => i.key === key) ?? null;
}

async function upsertRetest(item: RetestItem): Promise<void> {
  const all = await getAllRetests();
  const idx = all.findIndex((i) => i.key === item.key);
  if (idx === -1) all.push(item);
  else all[idx] = item;
  await saveAllRetests(all);
}

export async function removeRetest(key: string): Promise<void> {
  const all = await getAllRetests();
  await saveAllRetests(all.filter((i) => i.key !== key));
}

/** Schedule (or re-schedule) a failed own blunder for re-testing. */
export async function scheduleBlunderRetest(
  move: EvaluatedMove,
  now = Date.now(),
): Promise<RetestItem> {
  const key = `blunder:${makeMoveKey(move.gameId, move.ply)}`;
  const existing = await getRetestItem(key);
  const failCount = (existing?.failCount ?? 0) + 1;
  const interval = RETEST_INTERVAL_DAYS[Math.min(failCount - 1, RETEST_INTERVAL_DAYS.length - 1)];
  const item: RetestItem = {
    key,
    kind: 'blunder',
    gameId: move.gameId,
    ply: move.ply,
    fenBefore: move.fenBefore,
    label: `${move.moveNumber}. ${move.playedMoveSan} vs ${move.opponent}`,
    passes: existing?.passes ?? 0,
    failCount,
    dueAt: now + interval * DAY_MS,
    createdAt: existing?.createdAt ?? now,
    lastAttemptAt: now,
  };
  await upsertRetest(item);
  return item;
}

/** Schedule (or re-schedule) a failed Lichess puzzle for re-testing. */
export async function schedulePuzzleRetest(
  puzzleId: string,
  theme: string | null,
  puzzleRating: number | null,
  now = Date.now(),
): Promise<RetestItem> {
  const key = `lichess:${puzzleId}`;
  const existing = await getRetestItem(key);
  const failCount = (existing?.failCount ?? 0) + 1;
  const interval = RETEST_INTERVAL_DAYS[Math.min(failCount - 1, RETEST_INTERVAL_DAYS.length - 1)];
  const item: RetestItem = {
    key,
    kind: 'lichess',
    puzzleId,
    theme: theme ?? undefined,
    puzzleRating: puzzleRating ?? undefined,
    label: theme ? `Lichess puzzle (${theme})` : 'Lichess puzzle',
    passes: existing?.passes ?? 0,
    failCount,
    dueAt: now + interval * DAY_MS,
    createdAt: existing?.createdAt ?? now,
    lastAttemptAt: now,
  };
  await upsertRetest(item);
  return item;
}

/**
 * Record one re-test attempt. Returns the updated item, or null when the
 * item retired (passed twice) and was removed.
 */
export async function recordRetestAttempt(
  key: string,
  passed: boolean,
  now = Date.now(),
): Promise<RetestItem | null> {
  const item = await getRetestItem(key);
  if (!item) return null;
  if (passed) {
    const passes = item.passes + 1;
    if (passes >= RETEST_PASSES_TO_RETIRE) {
      await removeRetest(key);
      return null;
    }
    const updated: RetestItem = {
      ...item,
      passes,
      dueAt: now + DAY_MS,
      lastAttemptAt: now,
    };
    await upsertRetest(updated);
    return updated;
  }
  const failCount = item.failCount + 1;
  const interval = RETEST_INTERVAL_DAYS[Math.min(failCount - 1, RETEST_INTERVAL_DAYS.length - 1)];
  const updated: RetestItem = {
    ...item,
    failCount,
    dueAt: now + interval * DAY_MS,
    lastAttemptAt: now,
  };
  await upsertRetest(updated);
  return updated;
}

/** Human-readable due date for the Train tab ("today", "tomorrow", "in 3 days"). */
export function formatRetestDue(dueAt: number, now = Date.now()): string {
  const days = Math.round((dueAt - now) / DAY_MS);
  if (days <= 0) return 'due today';
  if (days === 1) return 'due tomorrow';
  return `due in ${days} days`;
}
