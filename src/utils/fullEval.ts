import type { GameFullEvalRecord, PositionEvalEntry } from '../types/chess';

/**
 * Helpers for the per-ply full-eval record (one entry per position,
 * ply 0..totalPlies). Accuracy, Game Rating and the Great/Brilliant
 * breakdown are all computed from this record, so a missing or partial
 * record is what makes those stats disappear — even when the analysis
 * itself (flagged moves, blunder/mistake counts) is fine.
 *
 * Two invariants these helpers enforce everywhere a record is written:
 *  - a write never shrinks the record (merge, don't overwrite), and
 *  - no ply ever gets shallower (the deeper entry wins per ply).
 * That is what stops a stale writer — a Review scoring run or an
 * auto-repair that started before the record finished loading — from
 * overwriting a complete record with a 2-entry one.
 */

/** Number of positions (plies 0..totalPlies) that have an eval entry. */
export function countFullEvalEntries(
  record: GameFullEvalRecord | null | undefined,
  totalPlies: number,
): number {
  if (!record) return 0;
  let n = 0;
  for (let p = 0; p <= totalPlies; p++) {
    if (record.evalsByPly[p]) n += 1;
  }
  return n;
}

/** Plies (0..totalPlies) with no eval entry, in order. */
export function missingFullEvalPlies(
  record: GameFullEvalRecord | null | undefined,
  totalPlies: number,
): number[] {
  const missing: number[] = [];
  for (let p = 0; p <= totalPlies; p++) {
    if (!record?.evalsByPly?.[p]) missing.push(p);
  }
  return missing;
}

/** True when every position (ply 0..totalPlies) has an eval entry. */
export function isFullEvalComplete(
  record: GameFullEvalRecord | null | undefined,
  totalPlies: number,
): boolean {
  return countFullEvalEntries(record, totalPlies) === totalPlies + 1;
}

/**
 * Merge two full-eval records for the same game: the union of their
 * per-ply entries, with the deeper entry winning per ply (ties go to
 * `incoming`). The merged record keeps `incoming`'s depth/totalPlies.
 * A merge never shrinks a record and never makes any ply shallower.
 */
export function mergeFullEvalRecords(
  base: GameFullEvalRecord | null | undefined,
  incoming: GameFullEvalRecord,
): GameFullEvalRecord {
  if (!base || base.gameId !== incoming.gameId) return incoming;
  const evalsByPly: Record<number, PositionEvalEntry> = { ...base.evalsByPly };
  for (const [key, entry] of Object.entries(incoming.evalsByPly)) {
    const ply = Number(key);
    const prev = evalsByPly[ply];
    if (!prev || (entry.depth ?? 0) >= (prev.depth ?? 0)) {
      evalsByPly[ply] = entry;
    }
  }
  return {
    gameId: incoming.gameId,
    depth: incoming.depth,
    totalPlies: Math.max(base.totalPlies, incoming.totalPlies),
    evalsByPly,
    whiteAccuracy: incoming.whiteAccuracy ?? base.whiteAccuracy,
    blackAccuracy: incoming.blackAccuracy ?? base.blackAccuracy,
    updatedAt: Date.now(),
  };
}
