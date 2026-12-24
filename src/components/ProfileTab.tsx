import { useMemo } from 'react';
import { AlertCircle, Loader2, Tag, Target } from 'lucide-react';
import type {
  CoachSummaryRecord,
  GameAnalysisResult,
  ProfileAnalytics,
  ProgressSnapshot,
  StoredGameHeader,
  ThoughtPatternsRecord,
} from '../types/chess.ts';
import { ChessInsightsSection } from './ChessInsightsSection.tsx';
import { BeatPastSelfPanel } from './BeatPastSelfPanel.tsx';
import { getWeeklyFocusLeak } from '../services/profileService.ts';
import {
  AIM_MIN_GAMES_FOR_ESTIMATE,
  estimateRatingAim,
  pickDominantTimeClass,
} from '../services/aimEstimator.ts';

interface ProfileTabProps {
  profile: ProfileAnalytics;
  games: GameAnalysisResult[];
  archivedGames?: StoredGameHeader[];
  timeClassFilter: string;
  onTimeClassFilterChange: (tc: string) => void;
  snapshots: ProgressSnapshot[];
  coachSummary: CoachSummaryRecord | null;
  thoughtNoteCount: number;
  thoughtPatterns: ThoughtPatternsRecord | null;
  isTagging: boolean;
  taggingProgress: { done: number; total: number; message: string } | null;
  tagError: string | null;
  isSummarizing: boolean;
  summaryError: string | null;
  isAnalyzingThoughts: boolean;
  thoughtPatternsError: string | null;
  onTagAll: () => void;
  onGenerateSummary: () => void;
  onAnalyzeThoughts: () => void;
}

export function ProfileTab({
  profile,
  games,
  archivedGames = [],
  timeClassFilter,
  onTimeClassFilterChange,
  snapshots,
  coachSummary,
  thoughtNoteCount,
  thoughtPatterns,
  isTagging,
  taggingProgress,
  tagError,
  isSummarizing,
  summaryError,
  isAnalyzingThoughts,
  thoughtPatternsError,
  onTagAll,
  onGenerateSummary,
  onAnalyzeThoughts,
}: ProfileTabProps) {

  // Slice 3: the ONLY mistake/blunder stat surfaced in this tab is average
  // blunders per game (headline card below). All other blunder/mistake
  // counts, rates and breakdown charts were removed; flaggedMoves data is
  // still computed and stored for blunder drills.
  const focusLeak = useMemo(() => getWeeklyFocusLeak(profile, games), [games, profile]);

  // Slice B: rating aim from already-loaded data (snapshots + analysed games
  // + aggregated profile). No new data loading; no invented numbers — a
  // 'not_enough_data' result renders a graceful empty state below instead.
  // App holds no separate explicit-ratings state, so no `ratings` input is
  // passed: the estimator falls back to the latest snapshot rating.
  const aim = useMemo(
    () =>
      estimateRatingAim({
        snapshots,
        games,
        profile,
        timeClass: pickDominantTimeClass(games),
        horizonWeeks: 10,
      }),
    [games, profile, snapshots],
  );


  return (
    <div className="space-y-6">

      {profile.gamesAnalyzed > 0 && (
        <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 grid grid-cols-1 md:grid-cols-3 gap-4 items-center">
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-wide text-[#6B7280]">
              Core progress metric
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-3xl font-extrabold text-[#14171A] tabular-nums">
                {profile.blundersPerGame.toFixed(2)}
              </span>
              <span className="text-xs text-[#5C6470]">blunders / game</span>
            </div>
            <p className="mt-0.5 text-[11px] text-[#6B7280] tabular-nums">
              Across {profile.gamesAnalyzed} analyzed {profile.gamesAnalyzed === 1 ? 'game' : 'games'}
            </p>
          </div>
          <div className="md:col-span-2 md:border-l md:border-[#EFEFEA] md:pl-5">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-[#6B7280]">
              This week&apos;s one focus
            </div>
            <p className="mt-1 text-sm font-semibold text-[#14171A]">
              {focusLeak
                ? focusLeak.label
                : profile.byPhase[0]
                  ? `${profile.byPhase[0].label} phase`
                  : 'Run "Tag all mistakes" to pinpoint your single biggest habit.'}
            </p>
            <p className="mt-0.5 text-xs text-[#5C6470]">
              {focusLeak
                ? focusLeak.evidence
                : 'Detailed breakdowns below exist only to diagnose where those blunders happen.'}
            </p>
            {focusLeak?.example && (
              <p className="mt-0.5 text-xs text-[#5C6470] tabular-nums">
                Example: {focusLeak.example.move} vs {focusLeak.example.opponent} ({focusLeak.example.date}) — best was {focusLeak.example.bestMove}.
              </p>
            )}
          </div>
        </section>
      )}

      {/* Rating aim, one line: a planning target, never a guarantee. */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl px-5 py-3">
        {aim.status === 'ok' && aim.aimRating !== null && aim.currentRating !== null && aim.aimDelta !== null ? (
          <p className="text-sm text-[#1F2937]">
            <span className="font-semibold text-[#14171A]">Rating aim:</span>{' '}
            <span className="font-mono font-semibold text-[#14171A] tabular-nums">{aim.currentRating}</span>
            {' → '}
            <span className="font-mono font-semibold text-[#14171A] tabular-nums">{aim.aimRating}</span>{' '}
            <span className="font-mono text-[#15803D] tabular-nums">(+{aim.aimDelta})</span>{' '}
            over {aim.horizonWeeks} weeks{aim.timeClass ? ` · ${aim.timeClass}` : ''}
          </p>
        ) : (
          <p className="text-xs text-[#6B7280] leading-relaxed">{aim.explanation}</p>
        )}
      </section>

      {/* ===== Slice C — beat your past self (BEGIN) =====
          Per-opening then-vs-now comparison from already-analysed games
          (last 30 days vs 90–120 days ago, min 3 games per window per
          opening). Renders its own not-enough-data state; the
          blunders-per-game deltas inside it are the comparison itself. */}
      <BeatPastSelfPanel games={games} />
      {/* ===== Slice C — beat your past self (END) ===== */}


      {/* Header action bar */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-[#14171A]">Weakness profile</h2>
            <p className="mt-1 text-xs text-[#5C6470] tabular-nums">
              {profile.gamesAnalyzed} games analyzed ·{' '}
              {profile.taggedCount} tagged · {profile.untaggedCount} untagged
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={onTagAll}
            disabled={isTagging || profile.untaggedCount === 0}
            className="h-9 inline-flex items-center gap-1.5 px-4 text-xs font-semibold bg-white text-[#14171A] border border-[#D1D5DB] rounded-lg hover:bg-[#F6F6F4] disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap cursor-pointer"
          >
            {isTagging ? (
              <>
                <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                Tagging...
              </>
            ) : (
              <>
                <Tag size={13} aria-hidden="true" />
                Tag all mistakes ({profile.untaggedCount})
              </>
            )}
          </button>

          <button
            type="button"
            onClick={onGenerateSummary}
            disabled={isSummarizing || profile.gamesAnalyzed === 0}
            className="h-9 inline-flex items-center gap-1.5 px-4 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap cursor-pointer"
          >
            {isSummarizing ? (
              <>
                <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                Generating...
              </>
            ) : (
              'Generate coach summary'
            )}
          </button>
          </div>
        </div>

        {profile.byTimeClass.length > 0 && (
          <div className="pt-3 border-t border-[#EFEFEA] flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-[#6B7280]">Time control:</span>
              <div
                role="tablist"
                aria-label="Filter profile by time control"
                className="inline-flex items-center p-0.5 bg-[#F1F1ED] rounded-lg"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={timeClassFilter === 'all'}
                  onClick={() => onTimeClassFilterChange('all')}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                    timeClassFilter === 'all'
                      ? 'bg-white text-[#14171A] shadow-xs'
                      : 'text-[#5C6470] hover:text-[#14171A]'
                  }`}
                >
                  All
                </button>
                {profile.byTimeClass.map((tc) => (
                  <button
                    key={tc.timeClass}
                    type="button"
                    role="tab"
                    aria-selected={timeClassFilter === tc.timeClass}
                    onClick={() => onTimeClassFilterChange(tc.timeClass)}
                    className={`px-3 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap tabular-nums ${
                      timeClassFilter === tc.timeClass
                        ? 'bg-white text-[#14171A] shadow-xs'
                        : 'text-[#5C6470] hover:text-[#14171A]'
                    }`}
                  >
                    {tc.label} ({tc.games})
                  </button>
                ))}
              </div>
            </div>

            {profile.byTimeClass.length > 1 && (
              <div className="flex flex-wrap items-center gap-4 text-[11px] font-mono tabular-nums text-[#5C6470]">
                {profile.byTimeClass.map((tc) => (
                  <span key={tc.timeClass}>
                    <span className="font-sans font-medium text-[#14171A]">{tc.label}:</span>{' '}
                    {tc.games}g · {tc.winRate}% W
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Tagging progress */}
      {taggingProgress && (
        <section className="bg-white border border-[#E5E5E0] rounded-xl p-4">
          <div className="flex items-center justify-between text-xs text-[#374151] tabular-nums">
            <span>{taggingProgress.message}</span>
            <span className="font-mono font-medium">
              {taggingProgress.done} / {taggingProgress.total}
            </span>
          </div>
          <div className="mt-2 h-2 bg-[#EFEFEA] rounded-full overflow-hidden">
            <div
              className="h-full bg-[#14171A] origin-left transition-[transform] duration-200"
              style={{
                transform: `scaleX(${
                  taggingProgress.total > 0 ? taggingProgress.done / taggingProgress.total : 0
                })`,
              }}
            />
          </div>
        </section>
      )}

      {(tagError || summaryError) && (
        <div
          role="alert"
          className="bg-[#FEF2F2] border border-[#FECACA] rounded-xl p-4 flex items-start gap-2.5 text-xs text-[#991B1B]"
        >
          <AlertCircle size={15} className="shrink-0 mt-0.5 text-[#C81E1E]" aria-hidden="true" />
          <span>{tagError ?? summaryError}</span>
        </div>
      )}

      {/* One focus leak + KPI — slice 3: the plan and UI surface exactly one leak. */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-12 bg-white border border-[#E5E5E0] rounded-xl p-5 flex flex-col">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold text-[#14171A]">Coach summary</h3>
            {coachSummary && (
              <span className="text-[11px] text-[#6B7280] tabular-nums">
                {new Date(coachSummary.createdAt).toLocaleDateString()}
              </span>
            )}
          </div>
          {coachSummary ? (
            <>
              <p className="mt-3 text-sm leading-relaxed text-[#1F2937]">
                {coachSummary.summary.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ')}
              </p>
              <p className="mt-2 text-xs text-[#5C6470]">
                Next action: work the one focus above in Train, then follow the weekly plan in Plan.
              </p>
            </>
          ) : (
            <p className="mt-6 text-xs text-[#6B7280]">
              Click &ldquo;Generate coach summary&rdquo; above to get a 150-word honest breakdown based strictly on your aggregated stats.
            </p>
          )}
        </section>
      </div>

      {/* Thought-note pattern synthesis (explicit Gemini button) */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-[#14171A]">Thought-note patterns</h3>
            <p className="mt-0.5 text-xs text-[#6B7280] tabular-nums">
              {thoughtNoteCount} saved {thoughtNoteCount === 1 ? 'note' : 'notes'} from &ldquo;What were you thinking?&rdquo; in Review
            </p>
          </div>
          <button
            type="button"
            onClick={onAnalyzeThoughts}
            disabled={isAnalyzingThoughts || thoughtNoteCount < 2}
            className="h-8 inline-flex items-center gap-1.5 px-3.5 text-xs font-semibold bg-white text-[#14171A] border border-[#D1D5DB] rounded-lg hover:bg-[#F6F6F4] disabled:opacity-45 disabled:cursor-not-allowed transition-colors whitespace-nowrap cursor-pointer shrink-0"
          >
            {isAnalyzingThoughts ? (
              <>
                <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                Analyzing...
              </>
            ) : (
              'Analyze my thought notes'
            )}
          </button>
        </div>

        {thoughtPatternsError && (
          <div
            role="alert"
            className="bg-[#FEF2F2] border border-[#FECACA] rounded-lg px-3 py-2 flex items-start gap-2 text-xs text-[#991B1B]"
          >
            <AlertCircle size={14} className="shrink-0 mt-0.5 text-[#C81E1E]" aria-hidden="true" />
            <span>{thoughtPatternsError}</span>
          </div>
        )}

        {thoughtPatterns ? (
          <div className="space-y-2.5 pt-2 border-t border-[#EFEFEA]">
            <p className="text-xs leading-relaxed text-[#1F2937]">{thoughtPatterns.summary}</p>
            {thoughtPatterns.patterns.length > 0 && (
              <ul className="list-disc pl-5 text-xs text-[#374151] space-y-1">
                {thoughtPatterns.patterns.map((p, idx) => (
                  <li key={idx}>{p}</li>
                ))}
              </ul>
            )}
            <div className="text-xs text-[#14171A] bg-[#FAF9F7] border border-[#EFEFEA] rounded-lg px-3 py-2">
              <span className="font-semibold">Habit to fix: </span>
              {thoughtPatterns.habitToFix}
            </div>
            <div className="text-[11px] text-[#6B7280] tabular-nums">
              Based on {thoughtPatterns.noteCount} notes · {new Date(thoughtPatterns.createdAt).toLocaleDateString()}
            </div>
          </div>
        ) : (
          <p className="text-xs text-[#6B7280]">
            {thoughtNoteCount < 2
              ? 'Save at least 2 thought notes before asking Gemini to spot your recurring reasoning habits.'
              : 'Click "Analyze my thought notes" to spot recurring blind spots across your saved reasoning notes.'}
          </p>
        )}
      </section>

      {profile.tilt.afterLossGames >= 2 && profile.tilt.afterLossWinRate < profile.tilt.calmWinRate - 10 && (
        <p className="bg-white border border-[#E5E5E0] rounded-xl px-5 py-3 text-xs text-[#4B5563]">
          Your win rate drops after a loss — take a 5-minute break before queuing again.
        </p>
      )}


      {/* Chess Insights (auto-computed from analyzed games) */}
      <ChessInsightsSection games={games} />

    </div>
  );
}
