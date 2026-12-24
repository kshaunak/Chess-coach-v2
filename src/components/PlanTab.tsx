import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, ArrowRight, CheckSquare, Loader2, Minus, Square, Target, TrendingDown, TrendingUp } from 'lucide-react';
import type { GameAnalysisResult, LeakDecaySummary, PlanTask, PlanTaskType, ProgressSnapshot, PuzzleProgress, StoredGameHeader, WeeklyPlan } from '../types/chess.ts';
import { THEME_LABELS } from '../services/coachExplanation.ts';
import { AIM_MIN_GAMES_FOR_ESTIMATE, type AimEstimate } from '../services/aimEstimator.ts';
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

interface PlanTabProps {
  currentPlan: WeeklyPlan | null;
  leakDecay: LeakDecaySummary;
  /** Rating aim computed once in App (same estimate ProfileTab shows). */
  ratingAim: AimEstimate;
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
  leakDecay,
  ratingAim,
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
        leakDecay,
      }),
    [archivedGames, games, snapshots, currentPlan, prevPlan, trainingLog, puzzleProgress, leakDecay],
  );

  const streak = useMemo(() => {
    const active = new Set<string>(Object.keys(trainingLog));
    for (const g of archivedGames) active.add(dateKeyOfMs(g.endTime * 1000));
    for (const p of Object.values(puzzleProgress)) active.add(dateKeyOfMs(p.lastAttemptAt));
    return computeStreak([...active]);
  }, [trainingLog, archivedGames, puzzleProgress]);

  return (
    <div className="space-y-6">
      <WeeklyCheckInPanel
        checkIn={checkIn}
        streak={streak}
        isGeneratingPlan={isGeneratingPlan}
        onGeneratePlan={onGeneratePlan}
        onGoToTrain={onGoToTrain}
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

      {/* Rating aim — the same estimate ProfileTab shows, computed once in
          App and passed in as a prop. It frames what this week's plan is
          working towards: a planning target, never a guarantee. With too
          little data it says how many games are needed instead of inventing
          a number. */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
            <Target size={14} className="text-[#5C6470]" aria-hidden="true" />
            Rating aim
          </h3>
          {ratingAim.status === 'ok' && ratingAim.timeClass && (
            <span className="text-[11px] font-medium text-[#5C6470] bg-[#FAF9F7] border border-[#E5E5E0] rounded-full px-2 py-0.5 capitalize tabular-nums">
              {ratingAim.timeClass} · {ratingAim.horizonWeeks} weeks · {ratingAim.confidence} confidence
            </span>
          )}
        </div>
        {ratingAim.status === 'ok' && ratingAim.aimRating !== null && ratingAim.currentRating !== null && ratingAim.aimDelta !== null ? (
          <>
            <p className="text-sm text-[#1F2937]">
              <span className="font-mono font-semibold text-[#14171A] tabular-nums">{ratingAim.currentRating}</span>
              {' → '}
              <span className="font-mono font-semibold text-[#14171A] tabular-nums">{ratingAim.aimRating}</span>{' '}
              <span className="font-mono text-[#15803D] tabular-nums">(+{ratingAim.aimDelta})</span>
              {' '}over the next {ratingAim.horizonWeeks} weeks
            </p>
            {ratingAim.reasons.length > 0 && (
              <ul className="list-disc pl-5 text-xs text-[#374151] space-y-1">
                {ratingAim.reasons.map((reason, idx) => (
                  <li key={idx}>{reason}</li>
                ))}
              </ul>
            )}
            <p className="text-[11px] text-[#6B7280] leading-relaxed">{ratingAim.explanation}</p>
          </>
        ) : gamesCount < AIM_MIN_GAMES_FOR_ESTIMATE ? (
          <p className="text-xs text-[#6B7280] leading-relaxed">
            Not enough data yet — analyse at least {AIM_MIN_GAMES_FOR_ESTIMATE} games to set a rating aim.
          </p>
        ) : (
          <p className="text-xs text-[#6B7280] leading-relaxed">{ratingAim.explanation}</p>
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

      {/* Automatic leak decay tracker (older half vs newer half of games) */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-[#14171A]">Leak trend</h3>
          <span className="text-[11px] text-[#6B7280] tabular-nums">
            {leakDecay.hasEnoughData
              ? `Older ${leakDecay.olderGamesCount} games vs recent ${leakDecay.newerGamesCount} games (errors/game)`
              : 'Needs 4+ games with tagged mistakes'}
          </span>
        </div>
        {!leakDecay.hasEnoughData || leakDecay.items.length === 0 ? (
          <p className="text-xs text-[#6B7280]">
            Tag mistakes in Profile (or explain moves in Review) across 4+ analyzed games to track whether each leak is actually shrinking over time.
          </p>
        ) : (
          <div className="divide-y divide-[#EFEFEA] border-t border-[#EFEFEA]">
            {leakDecay.items.map((item) => {
              const isFocus = currentPlan?.focus_themes?.includes(item.theme);
              const badgeColor =
                item.status === 'improving'
                  ? 'text-[#15803D]'
                  : item.status === 'worsening'
                    ? 'text-[#C81E1E]'
                    : 'text-[#6B7280]';
              return (
                <div
                  key={item.theme}
                  className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-medium text-[#14171A] truncate">{item.label}</span>
                    {isFocus && (
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-[#F1F1ED] text-[#374151] border border-[#E5E5E0]">
                        Focus
                      </span>
                    )}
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
