import { ArrowRight, CalendarDays, Flame, TrendingDown, TrendingUp } from 'lucide-react';
import type { StreakInfo, WeeklyCheckIn } from '../services/weeklyCheckIn.ts';
import {
  ARCHIVE_NOT_LOADED_MESSAGE,
  formatArchiveLine,
  type ArchiveSummary,
} from '../services/archiveSummary.ts';

interface WeeklyCheckInPanelProps {
  checkIn: WeeklyCheckIn;
  streak: StreakInfo;
  isGeneratingPlan: boolean;
  onGeneratePlan: () => void;
  onGoToTrain: () => void;
  /**
   * Slice B — full-archive summary (profile.archive, parsed in App via
   * parseArchiveSummary). "What improved" and the performance part of
   * "what slipped" come from archive.recent30d vs
   * archive.beatPastSelf.older (PlanTab already feeds the archive into
   * computeWeeklyCheckIn, so checkIn.improved is archive-derived when
   * the archive is present). "What you trained" still comes from the
   * local training log via checkIn.trained. When `archive` is null the
   * improved/slipped performance columns show the not-loaded state
   * instead of loaded-games numbers.
   */
  archive?: ArchiveSummary | null;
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
  archive = null,
}: WeeklyCheckInPanelProps) {
  const { trained, improved, slipped } = checkIn;
  const bpgDelta =
    improved.blundersPerGameThisWeek !== null && improved.blundersPerGameLastWeek !== null
      ? improved.blundersPerGameThisWeek - improved.blundersPerGameLastWeek
      : null;

  // Slice B — "what slipped", performance half, from the full archive:
  // recent-30-days form vs the older beat-past-self window, plus the
  // openings whose blunders per game got worse. Unfinished plan tasks
  // and missed days (local plan/training records) are shown below these.
  const recent = archive?.recent30d ?? null;
  const older = archive?.beatPastSelf?.older ?? null;
  const archiveRegressions: string[] = [];
  if (archive && recent && older) {
    if (
      typeof recent.blundersPerGame === 'number' &&
      typeof older.blundersPerGame === 'number' &&
      recent.blundersPerGame > older.blundersPerGame
    ) {
      archiveRegressions.push(
        `Blunders/game rose ${older.blundersPerGame.toFixed(2)} → ${recent.blundersPerGame.toFixed(2)} vs ${older.label ?? 'the older window'}`,
      );
    }
    if (
      typeof recent.winRate === 'number' &&
      typeof older.winRate === 'number' &&
      recent.winRate < older.winRate
    ) {
      archiveRegressions.push(
        `Win rate fell ${Math.round(older.winRate)}% → ${Math.round(recent.winRate)}% vs ${older.label ?? 'the older window'}`,
      );
    }
  }
  const worsenedOpenings = (archive?.beatPastSelf?.byOpening ?? [])
    .filter(
      (row) =>
        typeof row.recentBlundersPerGame === 'number' &&
        typeof row.olderBlundersPerGame === 'number' &&
        row.recentBlundersPerGame > row.olderBlundersPerGame,
    )
    .slice(0, 2);
  const improvedLabel = archive
    ? `Last 30 days${older?.label ? ` vs ${older.label}` : ''}`
    : 'This week vs last week';
  // The improved column is archive figures only: when the archive is
  // present but carries no recent/older window, show that instead of the
  // locally computed fallback inside checkIn.improved.
  const archiveImprovedAvailable = Boolean(archive && (recent || older));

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
      {archive && (
        <p className="text-[11px] text-[#6B7280]">{formatArchiveLine(archive)}</p>
      )}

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
              {!archiveImprovedAvailable ? (
                <p className="mt-1.5 text-xs text-[#6B7280] leading-relaxed">
                  {archive
                    ? 'The full-archive profile has no recent-form window yet — refresh your coach profile.'
                    : ARCHIVE_NOT_LOADED_MESSAGE}
                </p>
              ) : (
                <ul className="mt-1.5 space-y-1 text-xs text-[#374151] tabular-nums">
                  <li className="flex items-center gap-1.5">
                    {archive?.ratingTrendPerMonth !== null && archive?.ratingTrendPerMonth !== undefined ? (
                      archive.ratingTrendPerMonth > 0 ? (
                        <TrendingUp size={13} className="text-[#15803D] shrink-0" />
                      ) : archive.ratingTrendPerMonth < 0 ? (
                        <TrendingDown size={13} className="text-[#C81E1E] shrink-0" />
                      ) : null
                    ) : null}
                    Rating trend: {archive?.ratingTrendPerMonth !== null && archive?.ratingTrendPerMonth !== undefined
                      ? `${archive.ratingTrendPerMonth > 0 ? '+' : ''}${archive.ratingTrendPerMonth} pts/month`
                      : 'not enough data to compare'}
                  </li>
                  <li>
                    Win rate: {fmtPct(improved.winRateThisWeek)} (previous {fmtPct(improved.winRateLastWeek)})
                  </li>
                  <li>
                    Blunders/game: {fmtBpg(improved.blundersPerGameThisWeek)}
                    {bpgDelta !== null && (
                      <>
                        {' '}
                        ({bpgDelta <= 0 ? '' : '+'}
                        {bpgDelta.toFixed(2)} vs previous)
                      </>
                    )}
                  </li>
                  <li>
                    {improved.leaksImproving > 0
                      ? `${improved.leaksImproving} leak${improved.leaksImproving === 1 ? '' : 's'} improving`
                      : 'No leaks improving yet'}
                    {improved.leaksWorsening > 0 ? ` · ${improved.leaksWorsening} worsening` : ''}
                  </li>
                  <li className="text-[11px] text-[#6B7280]">{improvedLabel} · full archive</li>
                </ul>
              )}
            </div>

            <div>
              <h3 className="text-xs font-semibold text-[#14171A]">What slipped</h3>
              {/* Unfinished plan tasks and missed days are local plan /
                  training records, so they show with or without the
                  archive; only the performance regressions need it. */}
              {!archive &&
              slipped.unfinishedTasks.length === 0 &&
              slipped.missedDayCount === 0 ? (
                <p className="mt-1.5 text-xs text-[#6B7280] leading-relaxed">
                  {ARCHIVE_NOT_LOADED_MESSAGE}
                </p>
              ) : archive &&
                archiveRegressions.length === 0 &&
                worsenedOpenings.length === 0 &&
                slipped.unfinishedTasks.length === 0 &&
                slipped.missedDayCount === 0 ? (
                <p className="mt-1.5 text-xs text-[#374151]">Nothing slipped — every task done, no missed days.</p>
              ) : (
                <ul className="mt-1.5 space-y-1 text-xs text-[#374151]">
                  {!archive && (
                    <li className="text-[#6B7280]">{ARCHIVE_NOT_LOADED_MESSAGE}</li>
                  )}
                  {archiveRegressions.map((r, idx) => (
                    <li key={`regression-${idx}`}>{r}</li>
                  ))}
                  {worsenedOpenings.map((row) => (
                    <li key={`opening-${row.opening}-${row.color ?? ''}`}>
                      {row.opening} got worse: {row.olderBlundersPerGame?.toFixed(2)} → {row.recentBlundersPerGame?.toFixed(2)} blunders/game
                    </li>
                  ))}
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
