import { useEffect, useState } from 'react';

export interface PuzzleRatingState {
  rating: number;
  peak: number;
  lastDelta: number | null;
  solved: number;
  failed: number;
  history: number[]; // last 25 rating snapshots
}

const STORAGE_KEY = 'chess_coach_puzzle_elo_v1';
export const PUZZLE_ELO_CHANGE_EVENT = 'chess-coach-puzzle-elo-change';
const EVENT_NAME = PUZZLE_ELO_CHANGE_EVENT;
const DEFAULT_RATING = 1100;

function defaultState(): PuzzleRatingState {
  return {
    rating: DEFAULT_RATING,
    peak: DEFAULT_RATING,
    lastDelta: null,
    solved: 0,
    failed: 0,
    history: [DEFAULT_RATING],
  };
}

export function loadPuzzleRating(): PuzzleRatingState {
  if (typeof window === 'undefined') return defaultState();
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaultState();
    const p = JSON.parse(raw) as Partial<PuzzleRatingState>;
    const rating = typeof p.rating === 'number' && Number.isFinite(p.rating) ? Math.round(p.rating) : DEFAULT_RATING;
    const peak = typeof p.peak === 'number' && Number.isFinite(p.peak) ? Math.max(rating, Math.round(p.peak)) : rating;
    const history = Array.isArray(p.history)
      ? p.history.filter((n): n is number => typeof n === 'number' && Number.isFinite(n)).slice(-25)
      : [rating];
    return {
      rating,
      peak,
      lastDelta: typeof p.lastDelta === 'number' ? p.lastDelta : null,
      solved: typeof p.solved === 'number' ? p.solved : 0,
      failed: typeof p.failed === 'number' ? p.failed : 0,
      history: history.length > 0 ? history : [rating],
    };
  } catch {
    return defaultState();
  }
}

export function recordPuzzleRatingResult(puzzleRating: number, solved: boolean): PuzzleRatingState {
  const cur = loadPuzzleRating();
  const opponent = Number.isFinite(puzzleRating) && puzzleRating > 200 ? puzzleRating : cur.rating;
  const expected = 1 / (1 + Math.pow(10, (opponent - cur.rating) / 400));
  const actual = solved ? 1 : 0;
  const k = cur.solved + cur.failed < 15 ? 36 : 24;
  // No minimum |delta|: forcing +/-4 lets trivial puzzles farm rating
  // (e.g. a 2000-rated user beating an 800 puzzle would still gain +4,
  // inflating the rating toward the 3000 clamp). The Elo expectation
  // already shrinks the gain for mismatched puzzles.
  const delta = Math.round(k * (actual - expected));

  const nextRating = clampRating(cur.rating + delta);
  const next: PuzzleRatingState = {
    rating: nextRating,
    peak: Math.max(cur.peak, nextRating),
    lastDelta: nextRating - cur.rating,
    solved: cur.solved + (solved ? 1 : 0),
    failed: cur.failed + (solved ? 0 : 1),
    history: [...cur.history, nextRating].slice(-25),
  };

  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
    window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: next }));
  }
  return next;
}

const MIN_RATING = 400;
const MAX_RATING = 3000;

function clampRating(rating: number): number {
  return Math.max(MIN_RATING, Math.min(MAX_RATING, Math.round(rating)));
}

export function applyCloudPuzzleRating(remote: Partial<PuzzleRatingState>): PuzzleRatingState {
  const cur = loadPuzzleRating();
  const remSolved = typeof remote.solved === 'number' ? remote.solved : 0;
  const remFailed = typeof remote.failed === 'number' ? remote.failed : 0;
  const remTotal = remSolved + remFailed;
  const curTotal = cur.solved + cur.failed;
  // The remote snapshot is only a strict superset when its total is larger,
  // but a device that recorded solves (and no failures) can still be ahead
  // on `solved` while its total is smaller. Discarding it outright would
  // move `solved` backwards, so accept any remote state that adds at least
  // one recorded result on either counter, and merge counters with max() so
  // neither counter ever moves backwards.
  if (remSolved <= cur.solved && remFailed <= cur.failed) return cur;

  const remoteRating =
    typeof remote.rating === 'number' && Number.isFinite(remote.rating)
      ? clampRating(remote.rating)
      : cur.rating;
  // The remote rating only reflects the remote device's games; when the
  // local record has more games overall, keep the local rating and just
  // advance the counters.
  const rating = remTotal > curTotal ? remoteRating : cur.rating;
  const peak = Math.max(
    cur.peak,
    typeof remote.peak === 'number' && Number.isFinite(remote.peak)
      ? clampRating(remote.peak)
      : rating,
    rating,
  );
  const history = Array.isArray(remote.history)
    ? remote.history.filter((n): n is number => typeof n === 'number' && Number.isFinite(n)).slice(-25)
    : cur.history;
  const merged: PuzzleRatingState = {
    rating,
    peak,
    lastDelta: remTotal > curTotal && typeof remote.lastDelta === 'number' ? remote.lastDelta : cur.lastDelta,
    solved: Math.max(cur.solved, remSolved),
    failed: Math.max(cur.failed, remFailed),
    history: remTotal > curTotal && history.length > 0 ? history : cur.history,
  };
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
    } catch {
      // ignore storage errors
    }
    window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: merged }));
  }
  return merged;
}

export function usePuzzleRating(): PuzzleRatingState {
  const [state, setState] = useState<PuzzleRatingState>(() => loadPuzzleRating());

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<PuzzleRatingState>).detail;
      if (detail) setState(detail);
    };
    window.addEventListener(EVENT_NAME, handler);
    return () => window.removeEventListener(EVENT_NAME, handler);
  }, []);

  return state;
}
