import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, ArrowRight, CheckSquare, Loader2, Minus, Square, Target, TrendingDown, TrendingUp } from 'lucide-react';
import type { GameAnalysisResult, PlanTask, PlanTaskType, ProgressSnapshot, PuzzleProgress, StoredGameHeader, WeeklyPlan } from '../types/chess.ts';
import { THEME_LABELS } from '../services/coachExplanation.ts';
import {
  ARCHIVE_NOT_LOADED_MESSAGE,
  formatArchiveLine,
  type ArchiveSummary,
} from '../services/archiveSummary.ts';
import { findUncarriedTasks, validateWeeklyPlan } from '../services/coachLoop.ts';
import {
  computeStreak,
  computeWeeklyCheckIn,
  dateKeyOfMs,
  getTrainingLog,
  type TrainingLog,
} from '../services/weeklyCheckIn.ts';
import { WeeklyCheckInPanel } from './WeeklyCheckInPanel.tsx';
import { getAllPlans } from '../services/db.ts';
import { DailySessionCard } from './DailySessionCard.tsx';
import { HomeworkTrackerCard } from './HomeworkTrackerCard.tsx';
import { TrainingMixCard } from './TrainingMixCard.tsx';
import { AimReviewCard } from './AimReviewCard.tsx';
import { BoardHomeworkCard } from './BoardHomeworkCard.tsx';
import { computeAimReview, computeTrainingMix } from '../services/planFeatures.ts';

interface PlanTabProps {
  currentPlan: WeeklyPlan | null;
  gamesCount: number;
  isGeneratingPlan: boolean;
  isGeneratingReview: boolean;
  planError: string | null;
  showInactivityReminder: boolean;
  /** Analysed games — blunder / win-rate math for the check-in. */
  games: GameAnalysisResult[];
  /** All archived game headers — preferred source for games played. */
  archivedGames: StoredGameHeader[];
  puzzleProgress: Record<string, PuzzleProgress>;
  snapshots: ProgressSnapshot[];
  onGeneratePlan: () => void;
  onGenerateReview: () => void;
  onToggleTask: (dayIndex: number, taskId: string) => void;
  onGoToTrain: () => void;
  /**
   * Slice B — full-archive summary (profile.archive, parsed in App via
   * parseArchiveSummary). The rating-aim section, the leak trend and the
   * check-in's improved/slipped figures come from it. When `archive` is
   * null the tab shows the not-loaded state instead of numbers computed
   * from loaded games. (Slice D dropped the old `ratingAim` / `leakDecay`
   * props App used to pass; the check-in service keeps `leakDecay`
   * optional as a fallback for when no archive is present.)
   */
  archive?: ArchiveSummary | null;
}

const TASK_TYPE_LABELS: Record<PlanTaskType, string> = {
  own_blunders: 'My blunders',
  lichess_puzzles: 'Lichess puzzles',
  review_game: 'Review game',
  study: 'Study',
  play: 'Play',
};

export function PlanTab({
  currentPlan,
  gamesCount,
  isGeneratingPlan,
  isGeneratingReview,
  planError,
  showInactivityReminder,
  games,
  archivedGames,
  puzzleProgress,
  snapshots,
  onGeneratePlan,
  onGenerateReview,
  onToggleTask,
  onGoToTrain,
  archive = null,
}: PlanTabProps) {
  const allTasks = currentPlan ? currentPlan.days.flatMap((d) => d.tasks) : [];
  const completedCount = allTasks.filter((t) => t.completed).length;
  const completionPct =
    allTasks.length > 0 ? Math.round((completedCount / allTasks.length) * 100) : 0;

  // Slice C merged plan: PlanTab owns the single weekly plan. Validation runs
  // locally (task types + 15–45 min/day); carry-over is computed against the
  // previous stored plan. WeeklyPrescriptionPanel is only the single-focus
  // banner and never generates a WeeklyPlan — there is no second plan path.
  const validationIssues = useMemo(
    () => (currentPlan ? validateWeeklyPlan(currentPlan) : []),
    [currentPlan],
  );

  const [prevPlan, setPrevPlan] = useState<WeeklyPlan | null>(null);
  useEffect(() => {
    let cancelled = false;
    void getAllPlans()
      .then((plans) => {
        if (cancelled) return;
        const prev =
          plans.find(
            (p) => currentPlan && p.id !== currentPlan.id && p.createdAt < currentPlan.createdAt,
          ) ?? null;
        setPrevPlan(prev);
      })
      .catch(() => {
        if (!cancelled) setPrevPlan(null);
      });
    return () => {
      cancelled = true;
    };
  }, [currentPlan?.id, currentPlan?.createdAt]);

  const uncarriedTasks: PlanTask[] = useMemo(
    () => findUncarriedTasks(prevPlan, currentPlan),
    [currentPlan, prevPlan],
  );

  // Tranche 1 — weekly coach check-in. The training log loads on mount (the
  // tab remounts on every visit, so the log is fresh each time). The
  // check-in and the streak are computed from real data only: games played
  // and analysed, puzzle attempts, plan tasks, and the training log.
  const [trainingLog, setTrainingLog] = useState<TrainingLog>({});
  useEffect(() => {
    let cancelled = false;
    void getTrainingLog()
      .then((log) => {
        if (!cancelled) setTrainingLog(log);
      })
      .catch(() => {
        if (!cancelled) setTrainingLog({});
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const checkIn = useMemo(
    () =>
      computeWeeklyCheckIn({
        archivedGames,
        analyses: games,
        snapshots,
        currentPlan,
        prevPlan,
        trainingLog,
        puzzleProgress,
        // Slice B: improved/slipped + next-week focus come from the full
        // archive when it is present; "trained" still comes from the
        // local training log / plan / puzzle records above.
        archive,
      }),
    [archivedGames, games, snapshots, currentPlan, prevPlan, trainingLog, puzzleProgress, archive],
  );

  const streak = useMemo(() => {
    const active = new Set<string>(Object.keys(trainingLog));
    for (const g of archivedGames) active.add(dateKeyOfMs(g.endTime * 1000));
    for (const p of Object.values(puzzleProgress)) active.add(dateKeyOfMs(p.lastAttemptAt));
    return computeStreak([...active]);
  }, [trainingLog, archivedGames, puzzleProgress]);

  // Worker 2 batch — the five Plan features. All computed from the same
  // props the tab already receives; nothing here invents a number.
  const trainingMix = useMemo(
    () => computeTrainingMix({ trainingLog, puzzleProgress, archivedGames }),
    [trainingLog, puzzleProgress, archivedGames],
  );
  const aimReview = useMemo(
    () => computeAimReview(snapshots, archive),
    [snapshots, archive],
  );
  const hasBlunders = useMemo(
    () =>
      games.some((g) =>
        g.flaggedMoves.some(
          (m) => m.classification === 'blunder' || m.classification === 'mistake',
        ),
      ),
    [games],
  );

  // Slice B — leak trend from the full archive: beat-past-self per opening
  // (recent vs older window, blunders per game). The loaded-games
  // leakDecay prop is no longer displayed; when the archive is null the
  // section shows the not-loaded state.
  const archiveLeakRows = useMemo(() => {
    const rows = (archive?.beatPastSelf?.byOpening ?? [])
      .filter(
        (row) =>
          typeof row.recentBlundersPerGame === 'number' &&
          typeof row.olderBlundersPerGame === 'number',
      )
      .map((row) => {
        const olderPerGame = row.olderBlundersPerGame as number;
        const newerPerGame = row.recentBlundersPerGame as number;
        const deltaPerGame = Number((newerPerGame - olderPerGame).toFixed(2));
        return {
          opening: row.opening ?? '',
          color: row.color ?? '',
          gamesRecent: row.gamesRecent ?? 0,
          gamesOlder: row.gamesOlder ?? 0,
          olderPerGame,
          newerPerGame,
          deltaPerGame,
          status: (deltaPerGame <= -0.05 ? 'improving' : deltaPerGame >= 0.05 ? 'worsening' : 'steady') as 'improving' | 'worsening' | 'steady',
        };
      })
      .sort((a, b) => Math.abs(b.deltaPerGame) - Math.abs(a.deltaPerGame));
    return rows.slice(0, 6);
  }, [archive]);

  return (
    <div className="space-y-6">
      <WeeklyCheckInPanel
        checkIn={checkIn}
        streak={streak}
        isGeneratingPlan={isGeneratingPlan}
        onGeneratePlan={onGeneratePlan}
        onGoToTrain={onGoToTrain}
        archive={archive}
      />

      {showInactivityReminder && (
        <div className="bg-[#FFFBEB] border border-[#FDE68A] rounded-xl p-4 text-xs text-[#92400E] flex flex-wrap items-center justify-between gap-2">
          <span>
            It has been 7+ days since your last session. Even one quick puzzle or game review keeps your progress moving.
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

      {/* Worker 2 batch — daily session, checked homework, training mix,
          aim review, board homework. All additive; the weekly plan and
          check-in above are untouched. */}
      <DailySessionCard
        neglectedArea={trainingMix.neglected}
        hasBlunders={hasBlunders}
        onGoToTrain={onGoToTrain}
      />
      <HomeworkTrackerCard archivedGames={archivedGames} games={games} />
      <TrainingMixCard mix={trainingMix} />
      <AimReviewCard review={aimReview} />
      <BoardHomeworkCard games={games} />

      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold text-[#14171A]">Weekly study plan</h2>
          <p className="mt-1 text-xs text-[#5C6470] tabular-nums">
            {currentPlan
              ? `Week of ${currentPlan.weekStart} · ${completedCount} of ${allTasks.length} tasks done (${completionPct}%)`
              : 'Generate a personalized 7-day plan based on your weakness profile and progress trend.'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onGenerateReview}
            disabled={isGeneratingReview || !currentPlan}
            className="h-9 inline-flex items-center gap-1.5 px-4 text-xs font-semibold bg-white text-[#14171A] border border-[#D1D5DB] rounded-lg hover:bg-[#F6F6F4] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
          >
            {isGeneratingReview ? (
              <>
                <Loader2 size={13} className="animate-spin" />
                Reviewing...
              </>
            ) : (
              'Weekly review'
            )}
          </button>
          <button
            type="button"
            onClick={onGeneratePlan}
            disabled={isGeneratingPlan || gamesCount === 0}
            className="h-9 inline-flex items-center gap-1.5 px-4 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer whitespace-nowrap"
          >
            {isGeneratingPlan ? (
              <>
                <Loader2 size={13} className="animate-spin" />
                Generating...
              </>
            ) : (
              "Generate this week's plan"
            )}
          </button>
        </div>
      </section>

      {/* Rating aim — from the full archive (same estimate ProfileTab
          shows). It frames what this week's plan is working towards: a
          planning target, never a guarantee. With no archive loaded it
          says so instead of showing an aim computed from loaded games. */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
            <Target size={14} className="text-[#5C6470]" aria-hidden="true" />
            Rating aim
          </h3>
          {archive && archive.currentRating !== null && archive.currentRating !== undefined && archive.aimRating !== null && archive.aimRating !== undefined && archive.aimDelta !== null && archive.aimDelta !== undefined && (
            <span className="text-[11px] font-medium text-[#5C6470] bg-[#FAF9F7] border border-[#E5E5E0] rounded-full px-2 py-0.5 capitalize tabular-nums">
              {archive.horizonWeeks ?? 10} weeks · {archive.confidence ?? 'low'} confidence
            </span>
          )}
        </div>
        {archive && archive.currentRating !== null && archive.currentRating !== undefined && archive.aimRating !== null && archive.aimRating !== undefined && archive.aimDelta !== null && archive.aimDelta !== undefined ? (
          <>
            <p className="text-sm text-[#1F2937]">
              <span className="font-mono font-semibold text-[#14171A] tabular-nums">{archive.currentRating}</span>
              {' → '}
              <span className="font-mono font-semibold text-[#14171A] tabular-nums">{archive.aimRating}</span>{' '}
              <span className="font-mono text-[#15803D] tabular-nums">(+{archive.aimDelta})</span>
              {' '}over the next {archive.horizonWeeks ?? 10} weeks
            </p>
            {archive.aimReasons && archive.aimReasons.length > 0 && (
              <ul className="list-disc pl-5 text-xs text-[#374151] space-y-1">
                {archive.aimReasons.map((reason, idx) => (
                  <li key={idx}>{reason}</li>
                ))}
              </ul>
            )}
            <p className="text-[11px] text-[#6B7280] leading-relaxed">
              A realistic aim for the next {archive.horizonWeeks ?? 10} weeks. This is a planning
              target, not a guarantee: it assumes you keep playing and work on your one focus leak.
            </p>
            <p className="text-[11px] text-[#6B7280]">{formatArchiveLine(archive)}</p>
          </>
        ) : archive ? (
          <p className="text-xs text-[#6B7280] leading-relaxed">
            No rating aim in the full-archive profile yet — refresh your coach profile to
            compute one from your whole library.
          </p>
        ) : (
          <p className="text-xs text-[#6B7280] leading-relaxed">{ARCHIVE_NOT_LOADED_MESSAGE}</p>
        )}
      </section>

      {planError && (
        <div
          role="alert"
          className="bg-[#FEF2F2] border border-[#FECACA] rounded-xl p-4 flex items-start gap-2 text-xs text-[#991B1B]"
        >
          <AlertCircle size={15} className="shrink-0 mt-0.5 text-[#C81E1E]" />
          <span>{planError}</span>
        </div>
      )}

      {validationIssues.length > 0 && (
        <div
          role="alert"
          className="bg-[#FFFBEB] border border-[#FDE68A] rounded-xl p-4 text-xs text-[#92400E] space-y-1"
        >
          <div className="font-semibold flex items-center gap-1.5">
            <AlertCircle size={14} />
            This plan needs a tweak
          </div>
          <ul className="list-disc pl-5 space-y-0.5">
            {validationIssues.map((issue, idx) => (
              <li key={idx}>
                {issue.day}: {issue.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {uncarriedTasks.length > 0 && (
        <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-2">
          <h3 className="text-sm font-semibold text-[#14171A]">
            Carried over from last week ({uncarriedTasks.length})
          </h3>
          <p className="text-xs text-[#5C6470] leading-relaxed">
            These tasks were left incomplete last week and are not in this week&apos;s plan yet.
            New plans merge them in automatically going forward — pick them up below or fold
            them into a day when you regenerate.
          </p>
          <ul className="divide-y divide-[#EFEFEA] border-t border-[#EFEFEA]">
            {uncarriedTasks.map((task) => (
              <li key={task.id} className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-[#1F2937]">{task.description}</span>
                <span className="text-[11px] text-[#6B7280] tabular-nums">
                  {TASK_TYPE_LABELS[task.type] ?? task.type} · {task.minutes} min
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {currentPlan?.weeklyReview && (
        <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold text-[#14171A]">Weekly review</h3>
            <span className="text-xs font-mono text-[#6B7280] tabular-nums">
              Blunders/game: {currentPlan.weeklyReview.comparison.lastWeekBlundersPerGame} →{' '}
              {currentPlan.weeklyReview.comparison.thisWeekBlundersPerGame} · Tasks:{' '}
              {currentPlan.weeklyReview.comparison.completedTasksPercent}%
            </span>
          </div>
          <p className="text-sm leading-relaxed text-[#1F2937]">
            {currentPlan.weeklyReview.summary}
          </p>
          {currentPlan.weeklyReview.wins.length > 0 && (
            <ul className="list-disc pl-5 text-xs text-[#374151] space-y-1">
              {currentPlan.weeklyReview.wins.map((win, idx) => (
                <li key={idx}>{win}</li>
              ))}
            </ul>
          )}
          <div className="text-xs text-[#14171A] bg-[#FAF9F7] border border-[#EFEFEA] rounded-lg px-3 py-2">
            <span className="font-semibold">Next week focus: </span>
            {currentPlan.weeklyReview.nextFocus}
          </div>
        </section>
      )}

      {/* Leak trend from the full archive (recent vs older window, per
          opening, blunders/game). The archive's beat-past-self windows
          replace the loaded-games older-half/newer-half split. */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-[#14171A]">Leak trend</h3>
          <span className="text-[11px] text-[#6B7280] tabular-nums">
            {archive
              ? `${archive.beatPastSelf?.recent?.label ?? 'Recent'} vs ${archive.beatPastSelf?.older?.label ?? 'older'} (blunders/game)`
              : ARCHIVE_NOT_LOADED_MESSAGE}
          </span>
        </div>
        {!archive ? (
          <p className="text-xs text-[#6B7280]">
            The leak trend comes from your full archive, not from the games loaded on this
            device — refresh your coach profile to see whether each leak is shrinking.
          </p>
        ) : archiveLeakRows.length === 0 ? (
          <p className="text-xs text-[#6B7280]">
            No per-opening comparison in the full-archive profile yet — refresh your coach
            profile after more games are analysed.
          </p>
        ) : (
          <div className="divide-y divide-[#EFEFEA] border-t border-[#EFEFEA]">
            {archiveLeakRows.map((item) => {
              const badgeColor =
                item.status === 'improving'
                  ? 'text-[#15803D]'
                  : item.status === 'worsening'
                    ? 'text-[#C81E1E]'
                    : 'text-[#6B7280]';
              return (
                <div
                  key={`${item.opening}-${item.color}`}
                  className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-medium text-[#14171A] truncate">
                      {item.opening}
                      {item.color ? ` (${item.color})` : ''}
                    </span>
                  </div>
                  <div className="flex items-center gap-3 font-mono tabular-nums shrink-0">
                    <span className="text-[#6B7280]">
                      {item.olderPerGame.toFixed(2)} → <span className="text-[#14171A] font-semibold">{item.newerPerGame.toFixed(2)}</span>
                    </span>
                    <span className={`inline-flex items-center gap-1 font-medium w-[92px] justify-end ${badgeColor}`}>
                      {item.status === 'improving' ? (
                        <>
                          <TrendingDown size={13} />
                          {item.deltaPerGame.toFixed(2)}
                        </>
                      ) : item.status === 'worsening' ? (
                        <>
                          <TrendingUp size={13} />
                          +{item.deltaPerGame.toFixed(2)}
                        </>
                      ) : (
                        <>
                          <Minus size={13} />
                          Steady
                        </>
                      )}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {archive && <p className="text-[11px] text-[#6B7280]">{formatArchiveLine(archive)}</p>}
      </section>

      {currentPlan ? (
        <div className="space-y-4">
          <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-medium text-[#6B7280]">Weekly goal</div>
              <div className="flex flex-wrap items-center gap-1.5">
                {currentPlan.focus_themes.map((theme) => (
                  <span
                    key={theme}
                    className="px-2 py-0.5 text-[11px] font-medium rounded-md bg-[#F1F1ED] text-[#374151] border border-[#E5E5E0]"
                  >
                    {THEME_LABELS[theme as keyof typeof THEME_LABELS] ?? theme}
                  </span>
                ))}
              </div>
            </div>
            <p className="text-sm font-medium text-[#14171A]">{currentPlan.weekly_goal}</p>
            <div className="mt-2 h-2 bg-[#EFEFEA] rounded-full overflow-hidden">
              <div
                className="h-full bg-[#14171A] origin-left transition-[transform] duration-200"
                style={{ transform: `scaleX(${completionPct / 100})` }}
              />
            </div>
          </section>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {currentPlan.days.map((day, dayIndex) => (
              <section
                key={day.day}
                className="bg-white border border-[#E5E5E0] rounded-xl p-4 space-y-3"
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-[#14171A]">{day.day}</h3>
                  <span className="text-[11px] font-mono text-[#6B7280] tabular-nums">
                    {day.tasks.reduce((sum, t) => sum + (t.minutes || 0), 0)} min
                  </span>
                </div>

                <ul className="divide-y divide-[#EFEFEA]">
                  {day.tasks.map((task) => {
                    const isPuzzleTask =
                      task.type === 'own_blunders' || task.type === 'lichess_puzzles';
                    return (
                      <li key={task.id} className="py-2.5 flex items-start gap-2.5">
                        <button
                          type="button"
                          onClick={() => onToggleTask(dayIndex, task.id)}
                          aria-label={task.completed ? 'Mark task incomplete' : 'Mark task complete'}
                          className="mt-0.5 text-[#374151] hover:text-[#14171A] shrink-0 cursor-pointer"
                        >
                          {task.completed ? (
                            <CheckSquare size={16} className="text-[#16A34A]" />
                          ) : (
                            <Square size={16} className="text-[#9CA3AF]" />
                          )}
                        </button>
                        <div className="min-w-0 flex-1">
                          <div
                            className={`text-xs leading-relaxed ${
                              task.completed
                                ? 'line-through text-[#9CA3AF]'
                                : 'text-[#1F2937]'
                            }`}
                          >
                            {task.description}
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[#6B7280] tabular-nums">
                            <span>{TASK_TYPE_LABELS[task.type] ?? task.type}</span>
                            <span aria-hidden="true">·</span>
                            <span>{task.minutes} min</span>
                            {task.carriedOver && (
                              <span className="px-1.5 py-0.5 text-[10px] font-medium rounded bg-[#EFF6FF] text-[#1D4ED8] border border-[#DBEAFE]">
                                Carried over
                              </span>
                            )}
                            {isPuzzleTask && (
                              <>
                                <span aria-hidden="true">·</span>
                                <button
                                  type="button"
                                  onClick={onGoToTrain}
                                  className="inline-flex items-center gap-0.5 font-medium text-[#14171A] hover:underline cursor-pointer"
                                >
                                  Open Train
                                  <ArrowRight size={10} />
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        </div>
      ) : (
        <div className="bg-white border border-[#E5E5E0] rounded-xl py-16 px-6 text-center">
          <p className="text-sm font-medium text-[#14171A]">No weekly plan yet</p>
          <p className="mt-1 text-xs text-[#6B7280]">
            Analyze games in Review first, then generate your tailored 7-day study checklist.
          </p>
        </div>
      )}
    </div>
  );
}
