import { ArrowRight, CalendarDays, Flame, TrendingDown, TrendingUp } from 'lucide-react';
import type { StreakInfo, WeeklyCheckIn } from '../services/weeklyCheckIn.ts';

interface WeeklyCheckInPanelProps {
  checkIn: WeeklyCheckIn;
  streak: StreakInfo;
  isGeneratingPlan: boolean;
  onGeneratePlan: () => void;
  onGoToTrain: () => void;
}

function fmtPct(rate: number | null): string {
  return rate === null ? '—' : `${Math.round(rate * 100)}%`;
}

function fmtBpg(value: number | null): string {
  return value === null ? '—' : value.toFixed(2);
}

export function WeeklyCheckInPanel({
  checkIn,
  streak,
  isGeneratingPlan,
  onGeneratePlan,
  onGoToTrain,
}: WeeklyCheckInPanelProps) {
  const { trained, improved, slipped } = checkIn;
  const bpgDelta =
    improved.blundersPerGameThisWeek !== null && improved.blundersPerGameLastWeek !== null
      ? improved.blundersPerGameThisWeek - improved.blundersPerGameLastWeek
      : null;

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-[#14171A] flex items-center gap-1.5">
          <CalendarDays size={16} className="text-[#5C6470]" aria-hidden="true" />
          Weekly check-in · week of {checkIn.weekLabel}
        </h2>
        <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#14171A] tabular-nums">
          <Flame size={14} className={streak.current > 0 ? 'text-[#EA580C]' : 'text-[#9CA3AF]'} aria-hidden="true" />
          {streak.current > 0 ? `${streak.current}-day streak` : 'No active streak'}
        </span>
      </div>

      {streak.needsNudge && streak.lastActiveDate && (
        <div
          role="alert"
          className="bg-[#FFFBEB] border border-[#FDE68A] rounded-lg p-3 text-xs text-[#92400E] flex flex-wrap items-center justify-between gap-2"
        >
          <span>
            You haven&apos;t trained in {streak.daysSinceLastActive} days (last active{' '}
            {streak.lastActiveDate}). Even one puzzle today restarts the streak.
          </span>
          <button
            type="button"
            onClick={onGoToTrain}
            className="font-semibold underline hover:opacity-80 cursor-pointer whitespace-nowrap"
          >
            Open Train
          </button>
        </div>
      )}

      {!checkIn.hasEnoughData ? (
        <p className="text-xs text-[#6B7280] leading-relaxed">{checkIn.notEnoughDataReason}</p>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <h3 className="text-xs font-semibold text-[#14171A]">What you trained</h3>
              <ul className="mt-1.5 space-y-1 text-xs text-[#374151] tabular-nums">
                <li>{trained.gamesPlayed} games played · {trained.gamesAnalysed} analysed</li>
                <li>
                  {trained.puzzlesAttempted > 0
                    ? `${trained.puzzlesAttempted} puzzle attempts`
                    : `${trained.puzzlesTouched} puzzles revisited`}
                  {trained.drillsDone > 0 ? ` · ${trained.drillsDone} drills` : ''}
                </li>
                <li>
                  {trained.lessonsCompleted} lessons completed
                  {trained.minutesTracked > 0 ? ` · ${trained.minutesTracked} min tracked` : ''}
                  {trained.breaksTaken > 0 ? ` · ${trained.breaksTaken} break${trained.breaksTaken === 1 ? '' : 's'} taken after losses` : ''}
                </li>
                <li>
                  {trained.planTasksDone} of {trained.planTasksTotal} plan tasks done ·{' '}
                  {trained.activeDays} active days
                </li>
              </ul>
              {!trained.logHasEntries && (
                <p className="mt-1.5 text-[11px] text-[#6B7280] leading-relaxed">
                  Drills, puzzles and lessons are tracked from today onwards — earlier weeks
                  count games and puzzles only.
                </p>
              )}
            </div>

            <div>
              <h3 className="text-xs font-semibold text-[#14171A]">What improved</h3>
              <ul className="mt-1.5 space-y-1 text-xs text-[#374151] tabular-nums">
                <li className="flex items-center gap-1.5">
                  {improved.ratingDelta !== null && improved.ratingDelta > 0 ? (
                    <TrendingUp size={13} className="text-[#15803D] shrink-0" />
                  ) : improved.ratingDelta !== null && improved.ratingDelta < 0 ? (
                    <TrendingDown size={13} className="text-[#C81E1E] shrink-0" />
                  ) : null}
                  Rating: {improved.ratingDelta === null ? 'not enough games to compare' : `${improved.ratingDelta > 0 ? '+' : ''}${improved.ratingDelta} vs last week`}
                </li>
                <li>
                  Win rate: {fmtPct(improved.winRateThisWeek)} (last week {fmtPct(improved.winRateLastWeek)})
                </li>
                <li>
                  Blunders/game: {fmtBpg(improved.blundersPerGameThisWeek)}
                  {bpgDelta !== null && (
                    <>
                      {' '}
                      ({bpgDelta <= 0 ? '' : '+'}
                      {bpgDelta.toFixed(2)} vs last week)
                    </>
                  )}
                </li>
                <li>
                  {improved.leaksImproving > 0
                    ? `${improved.leaksImproving} leak${improved.leaksImproving === 1 ? '' : 's'} improving`
                    : 'No leaks improving yet'}
                  {improved.leaksWorsening > 0 ? ` · ${improved.leaksWorsening} worsening` : ''}
                </li>
              </ul>
            </div>

            <div>
              <h3 className="text-xs font-semibold text-[#14171A]">What slipped</h3>
              {slipped.unfinishedTasks.length === 0 && slipped.missedDayCount === 0 ? (
                <p className="mt-1.5 text-xs text-[#374151]">Nothing slipped — every task done, no missed days.</p>
              ) : (
                <ul className="mt-1.5 space-y-1 text-xs text-[#374151]">
                  {slipped.unfinishedTasks.length > 0 && (
                    <li>
                      {slipped.unfinishedTasks.length} unfinished task
                      {slipped.unfinishedTasks.length === 1 ? '' : 's'}: {slipped.unfinishedTasks.slice(0, 2).map((t) => t.description).join('; ')}
                      {slipped.unfinishedTasks.length > 2 ? '…' : ''}
                    </li>
                  )}
                  {slipped.missedDayCount > 0 && (
                    <li>
                      {slipped.missedDayCount} missed day{slipped.missedDayCount === 1 ? '' : 's'} this week
                      ({slipped.missedDays.join(', ')})
                    </li>
                  )}
                </ul>
              )}
            </div>
          </div>

          <div className="bg-[#FAF9F7] border border-[#EFEFEA] rounded-lg px-3 py-2.5 space-y-1.5">
            <p className="text-xs text-[#14171A] leading-relaxed">
              <span className="font-semibold">Next week: </span>
              {checkIn.nextFocus}
            </p>
            {checkIn.nextPriorities.length > 0 && (
              <ul className="list-disc pl-5 text-xs text-[#374151] space-y-0.5">
                {checkIn.nextPriorities.map((p, idx) => (
                  <li key={idx}>{p}</li>
                ))}
              </ul>
            )}
            <button
              type="button"
              onClick={onGeneratePlan}
              disabled={isGeneratingPlan}
              className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-[#14171A] hover:underline disabled:opacity-45 cursor-pointer"
            >
              Start next week&apos;s plan
              <ArrowRight size={12} />
            </button>
          </div>
        </>
      )}
    </section>
  );
}
