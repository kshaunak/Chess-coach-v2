import { useEffect, useMemo, useState } from 'react';
import { CalendarDays } from 'lucide-react';
import type {
  GameAnalysisResult,
  ProfileAnalytics,
  ProgressSnapshot,
  StoredGameHeader,
} from '../types/chess.ts';
import { estimateRatingAim } from '../services/aimEstimator.ts';
import { getAllPuzzleProgress } from '../services/db.ts';

/**
 * Slice E — weekly digest card.
 *
 * One card summarising the week from already-computed numbers only: games
 * played, aim progress, the one habit, and due re-tests. No new Gemini call.
 * Rendered in ProfileTab next to the share-safe card (PlanTab is owned by
 * another slice, so the card lives here until the plan surface can host it).
 */
export interface WeeklyDigestCardProps {
  /** Analysed games (fallback source for the weekly count). */
  games: GameAnalysisResult[];
  /** All archived games when available — preferred for the weekly count. */
  archivedGames?: StoredGameHeader[];
  snapshots: ProgressSnapshot[];
  habit: string | null;
  profile?: ProfileAnalytics | null;
}

function startOfWeekMonday(now: Date): Date {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  const day = d.getDay(); // 0 = Sunday
  const diff = (day + 6) % 7; // days since Monday
  d.setDate(d.getDate() - diff);
  return d;
}

export function WeeklyDigestCard({
  games,
  archivedGames,
  snapshots,
  habit,
  profile,
}: WeeklyDigestCardProps) {
  const [dueRetests, setDueRetests] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getAllPuzzleProgress()
      .then((map) => {
        if (cancelled) return;
        const now = Date.now();
        setDueRetests(
          Object.values(map).filter((p) => p.nextReviewAt <= now).length,
        );
      })
      .catch(() => {
        if (!cancelled) setDueRetests(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const digest = useMemo(() => {
    const weekStart = startOfWeekMonday(new Date());
    const weekStartSec = Math.floor(weekStart.getTime() / 1000);
    const source = archivedGames && archivedGames.length > 0 ? archivedGames : games;
    const gamesThisWeek = source.filter((g) => g.endTime >= weekStartSec).length;
    const aim = estimateRatingAim({ snapshots, games, profile: profile ?? null });
    const weekLabel = weekStart.toLocaleDateString(undefined, {
      month: 'short',
      day: 'numeric',
    });
    return { gamesThisWeek, aim, weekLabel, countedFromArchive: Boolean(archivedGames && archivedGames.length > 0) };
  }, [games, archivedGames, snapshots, profile]);

  const aimLine =
    digest.aim.status === 'ok' && digest.aim.aimRating !== null
      ? digest.aim.currentRating !== null
        ? `Aim ${digest.aim.aimRating} · now ${digest.aim.currentRating} · ${Math.max(0, digest.aim.aimRating - digest.aim.currentRating)} to go`
        : `Aim ${digest.aim.aimRating}`
      : 'Analyse 10+ games to set a rating aim.';

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-2">
          <CalendarDays size={14} className="text-[#15803D]" />
          This week
        </h3>
        <span className="text-[11px] text-[#6B7280] tabular-nums">
          Week of {digest.weekLabel}
        </span>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 border-t border-[#EFEFEA] pt-3">
        <div>
          <div className="text-[11px] text-[#6B7280]">Games played</div>
          <div className="mt-0.5 text-xl font-mono font-semibold text-[#14171A] tabular-nums">
            {digest.gamesThisWeek}
          </div>
          <div className="text-[11px] text-[#6B7280]">
            {digest.countedFromArchive ? 'all games' : 'analysed games'}
          </div>
        </div>
        <div className="col-span-1 sm:col-span-2">
          <div className="text-[11px] text-[#6B7280]">Aim progress</div>
          <div className="mt-0.5 text-sm font-semibold text-[#14171A] tabular-nums">
            {aimLine}
          </div>
          <div className="text-[11px] text-[#6B7280]">
            {digest.aim.status === 'ok'
              ? `${digest.aim.horizonWeeks}-week aim · ${digest.aim.confidence} confidence`
              : 'No aim yet — not a failure, just not enough data.'}
          </div>
        </div>
        <div>
          <div className="text-[11px] text-[#6B7280]">Due re-tests</div>
          <div className="mt-0.5 text-xl font-mono font-semibold text-[#14171A] tabular-nums">
            {dueRetests === null ? '—' : dueRetests}
          </div>
          <div className="text-[11px] text-[#6B7280]">blunder drills due</div>
        </div>
      </div>

      {habit ? (
        <p className="text-sm text-[#14171A] bg-[#FAF9F7] border border-[#EFEFEA] rounded-lg px-3 py-2">
          <span className="font-semibold">One habit to fix: </span>
          {habit}
        </p>
      ) : (
        <p className="text-xs text-[#6B7280]">
          Tag your mistakes to pinpoint your one habit to fix this week.
        </p>
      )}
    </section>
  );
}
