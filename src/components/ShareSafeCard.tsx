import { useMemo, useState } from 'react';
import { Check, Copy, Heart, Share2 } from 'lucide-react';
import type {
  GameAnalysisResult,
  ProfileAnalytics,
  ProgressSnapshot,
} from '../types/chess.ts';
import {
  estimateRatingAim,
  pickDominantTimeClass,
} from '../services/aimEstimator.ts';

/**
 * Slice E — share-safe profile card.
 *
 * Whitelist ONLY (never more): average blunders per game, rating + trend,
 * aim rating, streak, one habit to fix. No per-theme / per-phase counts, no
 * charts, no game totals beyond the blunder average's sample size. The copy
 * button produces the same plain-text card — nothing else is shared.
 *
 * Kind mode (toggle in the card, persisted in localStorage): hides the
 * aim/streak pressure wording — and the rating trend with it — and shows
 * only encouragement + the one habit (+ the core blunders-per-game metric).
 */
export const KIND_MODE_STORAGE_KEY = 'chess_coach_kind_mode_v1';

export interface ShareSafeCardData {
  blundersPerGame: number;
  gamesAnalyzed: number;
  rating: number | null;
  ratingTimeClass: string | null;
  /** Latest rating minus earliest snapshot rating for the time class. */
  ratingTrend: number | null;
  aimRating: number | null;
  streakDays: number;
  habit: string | null;
}

export interface ShareSafeCardProps {
  blundersPerGame: number;
  gamesAnalyzed: number;
  games: GameAnalysisResult[];
  snapshots: ProgressSnapshot[];
  habit: string | null;
  profile?: ProfileAnalytics | null;
}

function dateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** Consecutive calendar days with ≥1 analysed game, ending today/yesterday. */
export function computePlayStreakDays(games: GameAnalysisResult[]): number {
  const days = new Set<string>();
  for (const g of games) {
    if (g.endTime > 0) days.add(dateKey(new Date(g.endTime * 1000)));
  }
  if (days.size === 0) return 0;
  let streak = 0;
  const cursor = new Date();
  cursor.setHours(0, 0, 0, 0);
  // A streak ending yesterday still counts if today has no game yet.
  if (!days.has(dateKey(cursor))) cursor.setDate(cursor.getDate() - 1);
  while (days.has(dateKey(cursor))) {
    streak += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

function latestSnapshotRating(
  snapshots: ProgressSnapshot[],
  timeClass: string | null,
): number | null {
  if (!timeClass) return null;
  const key = timeClass.toLowerCase() as keyof ProgressSnapshot['ratings'];
  for (let i = snapshots.length - 1; i >= 0; i--) {
    const v = snapshots[i].ratings[key];
    if (typeof v === 'number' && v > 0) return v;
  }
  return null;
}

function snapshotRatingTrend(
  snapshots: ProgressSnapshot[],
  timeClass: string | null,
): number | null {
  if (!timeClass || snapshots.length < 2) return null;
  const key = timeClass.toLowerCase() as keyof ProgressSnapshot['ratings'];
  const rated = snapshots.filter(
    (s) => typeof s.ratings[key] === 'number' && (s.ratings[key] as number) > 0,
  );
  if (rated.length < 2) return null;
  const first = rated[0].ratings[key] as number;
  const last = rated[rated.length - 1].ratings[key] as number;
  return last - first;
}

export function deriveShareSafeData(props: ShareSafeCardProps): ShareSafeCardData {
  const { games, snapshots } = props;
  const timeClass = pickDominantTimeClass(games);
  let rating = latestSnapshotRating(snapshots, timeClass);
  if (rating === null && timeClass) {
    const latest = [...games]
      .filter((g) => (g.timeClass || '').toLowerCase() === timeClass && g.playerRating > 0)
      .sort((a, b) => b.endTime - a.endTime)[0];
    rating = latest?.playerRating ?? null;
  }
  const aim = estimateRatingAim({ snapshots, games, profile: props.profile ?? null });
  return {
    blundersPerGame: props.blundersPerGame,
    gamesAnalyzed: props.gamesAnalyzed,
    rating,
    ratingTimeClass: timeClass,
    ratingTrend: snapshotRatingTrend(snapshots, timeClass),
    aimRating: aim.status === 'ok' ? aim.aimRating : null,
    streakDays: computePlayStreakDays(games),
    habit: props.habit,
  };
}

export function buildShareSafeText(data: ShareSafeCardData, kindMode: boolean): string {
  const lines = ['My Chess Coach card'];
  if (kindMode) {
    lines.push('Small steps, every day. You are improving — one habit at a time.');
    lines.push(`Blunders: ${data.blundersPerGame.toFixed(2)} per game`);
    if (data.habit) lines.push(`One habit to fix: ${data.habit}`);
    return lines.join('\n');
  }
  if (data.rating !== null) {
    const tc = data.ratingTimeClass
      ? ` ${data.ratingTimeClass.charAt(0).toUpperCase() + data.ratingTimeClass.slice(1)}`
      : '';
    const trend =
      data.ratingTrend !== null && data.ratingTrend !== 0
        ? ` (${data.ratingTrend > 0 ? '+' : ''}${data.ratingTrend} lately)`
        : '';
    lines.push(`Rating:${tc} ${data.rating}${trend}`);
  }
  if (data.aimRating !== null) lines.push(`Aim: ${data.aimRating}`);
  lines.push(`Blunders: ${data.blundersPerGame.toFixed(2)} per game`);
  if (data.streakDays > 0) {
    lines.push(`Streak: ${data.streakDays} day${data.streakDays === 1 ? '' : 's'}`);
  }
  if (data.habit) lines.push(`One habit to fix: ${data.habit}`);
  return lines.join('\n');
}

export function ShareSafeCard(props: ShareSafeCardProps) {
  const { blundersPerGame, gamesAnalyzed, games, snapshots, habit, profile } = props;
  const [kindMode, setKindMode] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(KIND_MODE_STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [copied, setCopied] = useState(false);
  // Memo on the stable inputs (games/snapshots are memoized upstream);
  // deriveShareSafeData walks the analysed games, so it must not run on
  // every ProfileTab render.
  const data = useMemo(
    () =>
      deriveShareSafeData({
        blundersPerGame,
        gamesAnalyzed,
        games,
        snapshots,
        habit,
        profile: profile ?? null,
      }),
    [blundersPerGame, gamesAnalyzed, games, snapshots, habit, profile],
  );

  const toggleKindMode = () => {
    const next = !kindMode;
    setKindMode(next);
    try {
      window.localStorage.setItem(KIND_MODE_STORAGE_KEY, next ? '1' : '0');
    } catch {
      // Private mode etc.: kind mode just doesn't persist.
    }
  };

  const handleCopy = async () => {
    const text = buildShareSafeText(data, kindMode);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard API unavailable (permissions / insecure context): fallback.
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
      } catch {
        // Give up quietly — the text is visible in the card itself.
      }
      document.body.removeChild(ta);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  const tcLabel = data.ratingTimeClass
    ? data.ratingTimeClass.charAt(0).toUpperCase() + data.ratingTimeClass.slice(1)
    : null;

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-2">
            <Share2 size={14} className="text-[#15803D]" />
            Share your progress
          </h3>
          <p className="mt-0.5 text-xs text-[#6B7280]">
            Safe to share — only these five things ever leave the app. No mistake counts, no charts.
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <label className="flex items-center gap-1.5 text-xs text-[#4B5563] cursor-pointer">
            <Heart size={13} className={kindMode ? 'text-[#DC2626]' : 'text-[#9CA3AF]'} />
            <span>Kind mode</span>
            <input
              type="checkbox"
              checked={kindMode}
              onChange={toggleKindMode}
              className="accent-[#14171A]"
              aria-label="Kind mode: hide aim and streak pressure wording"
            />
          </label>
          <button
            type="button"
            onClick={() => void handleCopy()}
            className="h-8 inline-flex items-center gap-1.5 px-3 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? 'Copied!' : 'Copy card'}
          </button>
        </div>
      </div>

      {kindMode ? (
        <div className="space-y-2">
          <p className="text-sm text-[#14171A]">
            Small steps, every day. You are improving — one habit at a time.
          </p>
          <p className="text-xs text-[#4B5563] tabular-nums">
            Blunders: <span className="font-semibold text-[#14171A]">{data.blundersPerGame.toFixed(2)}</span> per
            game
          </p>
          {data.habit ? (
            <p className="text-sm text-[#14171A] bg-[#FAF9F7] border border-[#EFEFEA] rounded-lg px-3 py-2">
              <span className="font-semibold">One habit to fix: </span>
              {data.habit}
            </p>
          ) : (
            <p className="text-xs text-[#6B7280]">
              Tag your mistakes to pinpoint your one habit to fix.
            </p>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div>
            <div className="text-[11px] text-[#6B7280]">Blunders / game</div>
            <div className="mt-0.5 text-xl font-mono font-semibold text-[#14171A] tabular-nums">
              {data.blundersPerGame.toFixed(2)}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-[#6B7280]">
              Rating{tcLabel ? ` (${tcLabel})` : ''}
            </div>
            <div className="mt-0.5 text-xl font-mono font-semibold text-[#14171A] tabular-nums">
              {data.rating !== null ? data.rating : '—'}
              {data.ratingTrend !== null && data.ratingTrend !== 0 && (
                <span
                  className={`ml-1.5 text-xs font-sans ${data.ratingTrend > 0 ? 'text-[#15803D]' : 'text-[#C81E1E]'}`}
                >
                  {data.ratingTrend > 0 ? '▲' : '▼'} {Math.abs(data.ratingTrend)}
                </span>
              )}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-[#6B7280]">Aim rating</div>
            <div className="mt-0.5 text-xl font-mono font-semibold text-[#14171A] tabular-nums">
              {data.aimRating !== null ? data.aimRating : '—'}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-[#6B7280]">Streak</div>
            <div className="mt-0.5 text-xl font-mono font-semibold text-[#14171A] tabular-nums">
              {data.streakDays > 0 ? `${data.streakDays}d` : '—'}
            </div>
          </div>
        </div>
      )}

      {!kindMode && data.habit && (
        <p className="text-sm text-[#14171A] bg-[#FAF9F7] border border-[#EFEFEA] rounded-lg px-3 py-2">
          <span className="font-semibold">One habit to fix: </span>
          {data.habit}
        </p>
      )}
      {!kindMode && !data.habit && (
        <p className="text-xs text-[#6B7280]">
          Tag your mistakes to pinpoint your one habit to fix.
        </p>
      )}
    </section>
  );
}
