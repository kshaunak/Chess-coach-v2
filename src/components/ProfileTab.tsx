import { useMemo } from 'react';
import {
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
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
import { ShareSafeCard } from './ShareSafeCard.tsx';
import { WeeklyDigestCard } from './WeeklyDigestCard.tsx';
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
  const archiveStats = useMemo(() => {
    if (archivedGames.length === 0) return null;
    let wins = 0;
    let draws = 0;
    let losses = 0;
    const byTc = new Map<string, { games: number; wins: number; latestRating: number; latestEnd: number }>();

    for (const g of archivedGames) {
      if (g.result === 'win') wins += 1;
      else if (g.result === 'draw') draws += 1;
      else losses += 1;

      const tc = (g.timeClass || 'rapid').toLowerCase();
      const entry = byTc.get(tc) ?? { games: 0, wins: 0, latestRating: 0, latestEnd: 0 };
      entry.games += 1;
      if (g.result === 'win') entry.wins += 1;
      if (g.endTime >= entry.latestEnd && g.playerRating > 0) {
        entry.latestEnd = g.endTime;
        entry.latestRating = g.playerRating;
      }
      byTc.set(tc, entry);
    }

    // Build chronological rating series sampled to max 120 points for fast charting across 8,000+ games
    const sorted = [...archivedGames]
      .filter((g) => g.playerRating > 0 && g.endTime > 0)
      .sort((a, b) => a.endTime - b.endTime);

    const byMonthOrDay = new Map<
      string,
      { label: string; rapid: number | null; blitz: number | null; bullet: number | null }
    >();
    const useMonthlyBuckets = sorted.length > 400;
    for (const g of sorted) {
      const d = new Date(g.endTime * 1000);
      const key = useMonthlyBuckets
        ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
        : g.date || `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const bucket = byMonthOrDay.get(key) ?? {
        label: key,
        rapid: null,
        blitz: null,
        bullet: null,
      };
      const tc = (g.timeClass || '').toLowerCase();
      if (tc === 'rapid') bucket.rapid = g.playerRating;
      else if (tc === 'blitz') bucket.blitz = g.playerRating;
      else if (tc === 'bullet') bucket.bullet = g.playerRating;
      byMonthOrDay.set(key, bucket);
    }

    const rawSeries = Array.from(byMonthOrDay.values());
    const step = rawSeries.length > 120 ? Math.ceil(rawSeries.length / 120) : 1;
    const ratingSeries = rawSeries.filter((_, idx) => idx % step === 0 || idx === rawSeries.length - 1);

    const tcRows = Array.from(byTc.entries())
      .map(([tc, v]) => ({
        tc,
        label: tc.charAt(0).toUpperCase() + tc.slice(1),
        games: v.games,
        winRate: v.games > 0 ? Math.round((v.wins / v.games) * 100) : 0,
        latestRating: v.latestRating,
      }))
      .sort((a, b) => b.games - a.games);

    return {
      total: archivedGames.length,
      wins,
      draws,
      losses,
      winRate: Math.round((wins / archivedGames.length) * 100),
      tcRows,
      ratingSeries,
    };
  }, [archivedGames]);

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

  const trendData = snapshots.map((s) => ({
    date: s.date,
    rapid: s.ratings.rapid ?? null,
    blitz: s.ratings.blitz ?? null,
    bullet: s.ratings.bullet ?? null,
  }));

  const hasRatings = trendData.some((d) => d.rapid !== null || d.blitz !== null || d.bullet !== null);

  return (
    <div className="space-y-6">
      {archiveStats && (
        <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-[#14171A]">All-time archive overview</h2>
              <p className="mt-0.5 text-xs text-[#6B7280] tabular-nums">
                {archiveStats.total.toLocaleString()} games archived · {archiveStats.winRate}% win rate ({archiveStats.wins.toLocaleString()}W / {archiveStats.draws.toLocaleString()}D / {archiveStats.losses.toLocaleString()}L)
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs font-mono tabular-nums text-[#374151]">
              {archiveStats.tcRows.slice(0, 4).map((row) => (
                <span key={row.tc} className="bg-[#FAF9F7] border border-[#E5E5E0] rounded-md px-2.5 py-1">
                  <span className="font-sans font-semibold text-[#14171A]">{row.label}:</span>{' '}
                  {row.latestRating > 0 ? `${row.latestRating} · ` : ''}
                  {row.games.toLocaleString()}g ({row.winRate}% W)
                </span>
              ))}
            </div>
          </div>

          {archiveStats.ratingSeries.length >= 2 && (
            <div className="h-[220px] w-full pt-1">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={archiveStats.ratingSeries} margin={{ left: 0, right: 16 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#EFEFEA" />
                  <XAxis dataKey="label" tick={{ fontSize: 11 }} />
                  <YAxis domain={['auto', 'auto']} tick={{ fontSize: 11 }} />
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  <Line type="monotone" dataKey="rapid" name="Rapid" stroke="#16A34A" strokeWidth={2} dot={false} connectNulls />
                  <Line type="monotone" dataKey="blitz" name="Blitz" stroke="#2563EB" strokeWidth={2} dot={false} connectNulls />
                  <Line type="monotone" dataKey="bullet" name="Bullet" stroke="#7C3AED" strokeWidth={2} dot={false} connectNulls />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
        </section>
      )}
      {/* Action-first Focus Now headline card */}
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

      {/* Rating aim — slice B: planning target from snapshots + analysed
          games. The aim is a target, never a guarantee; with too little data
          it says how many games are needed instead of inventing a number. */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
            <Target size={14} className="text-[#5C6470]" aria-hidden="true" />
            Rating aim
          </h3>
          {aim.status === 'ok' && aim.timeClass && (
            <span className="text-[11px] font-medium text-[#5C6470] bg-[#FAF9F7] border border-[#E5E5E0] rounded-full px-2 py-0.5 capitalize tabular-nums">
              {aim.timeClass} · {aim.horizonWeeks} weeks · {aim.confidence} confidence
            </span>
          )}
        </div>
        {aim.status === 'ok' && aim.aimRating !== null && aim.currentRating !== null && aim.aimDelta !== null ? (
          <>
            <p className="text-sm text-[#1F2937]">
              <span className="font-mono font-semibold text-[#14171A] tabular-nums">{aim.currentRating}</span>
              {' → '}
              <span className="font-mono font-semibold text-[#14171A] tabular-nums">{aim.aimRating}</span>{' '}
              <span className="font-mono text-[#15803D] tabular-nums">(+{aim.aimDelta})</span>
              {' '}over the next {aim.horizonWeeks} weeks
            </p>
            {aim.reasons.length > 0 && (
              <ul className="list-disc pl-5 text-xs text-[#374151] space-y-1">
                {aim.reasons.map((reason, idx) => (
                  <li key={idx}>{reason}</li>
                ))}
              </ul>
            )}
            <p className="text-[11px] text-[#6B7280] leading-relaxed">{aim.explanation}</p>
          </>
        ) : games.length < AIM_MIN_GAMES_FOR_ESTIMATE ? (
          <p className="text-xs text-[#6B7280] leading-relaxed">
            Not enough data yet — analyse at least {AIM_MIN_GAMES_FOR_ESTIMATE} games to set a rating aim.
          </p>
        ) : (
          <p className="text-xs text-[#6B7280] leading-relaxed">{aim.explanation}</p>
        )}
      </section>

      {/* ===== Slice E — share-safe card + weekly digest (BEGIN) =====
          Deliberately separate from the aim section (owned by slice B): this
          block shows ONLY the share-safe whitelist — average blunders per
          game, rating + trend, aim rating, streak, one habit to fix — plus
          the weekly digest built from already-computed numbers. Do not add
          per-theme/per-phase counts or charts here, and do not move this
          block into the aim section. */}
      <ShareSafeCard
        blundersPerGame={profile.blundersPerGame}
        gamesAnalyzed={profile.gamesAnalyzed}
        games={games}
        snapshots={snapshots}
        habit={focusLeak?.label ?? thoughtPatterns?.habitToFix ?? null}
        profile={profile}
      />
      {/* WeeklyDigestCard lives here (not PlanTab) because PlanTab is owned
          by another slice; move it to the plan surface when that is free. */}
      <WeeklyDigestCard
        games={games}
        archivedGames={archivedGames}
        snapshots={snapshots}
        habit={focusLeak?.label ?? thoughtPatterns?.habitToFix ?? null}
        profile={profile}
      />
      {/* ===== Slice E — share-safe card + weekly digest (END) ===== */}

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
        <section className="lg:col-span-5 bg-white border border-[#E5E5E0] rounded-xl p-5">
          <h3 className="text-sm font-semibold text-[#14171A]">This week&apos;s one focus</h3>
          <p className="mt-0.5 text-xs text-[#6B7280]">
            Your single biggest leak — everything else is maintenance this week
          </p>
          {focusLeak ? (
            <div className="mt-4 space-y-2">
              <p className="text-sm font-medium text-[#14171A]">{focusLeak.label}</p>
              <p className="text-xs leading-relaxed text-[#4B5563]">{focusLeak.evidence}</p>
              <p className="text-xs leading-relaxed text-[#4B5563]">{focusLeak.suggestion}</p>
              {focusLeak.example && (
                <p className="text-xs text-[#6B7280] tabular-nums">
                  Example: {focusLeak.example.move} vs {focusLeak.example.opponent} ({focusLeak.example.date}) — best was {focusLeak.example.bestMove}.
                </p>
              )}
            </div>
          ) : (
            <p className="mt-6 text-xs text-[#6B7280]">
              Tag your mistakes or request explanations in Review to pinpoint your single biggest habit.
            </p>
          )}
        </section>

        <section className="lg:col-span-7 bg-white border border-[#E5E5E0] rounded-xl p-5 flex flex-col">
          <div className="flex items-baseline justify-between gap-2">
            <h3 className="text-sm font-semibold text-[#14171A]">Coach summary</h3>
            {coachSummary && (
              <span className="text-[11px] text-[#6B7280] tabular-nums">
                {new Date(coachSummary.createdAt).toLocaleDateString()}
              </span>
            )}
          </div>
          {coachSummary ? (
            <p className="mt-3 text-sm leading-relaxed text-[#1F2937] whitespace-pre-line">
              {coachSummary.summary}
            </p>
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

      {/* Clock discipline — slice 3: shown as move behaviour (how often you
          play fast / on low clock), not as blunder counts or blunder rates. */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-8 bg-white border border-[#E5E5E0] rounded-xl p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2 mb-4">
            <h3 className="text-sm font-semibold text-[#14171A]">Clock discipline</h3>
            <span className="text-xs text-[#6B7280]">
              How often you move fast or on low clock — not a mistake count
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 border-t border-[#EFEFEA] pt-4">
            <div>
              <div className="text-xs text-[#6B7280]">Fast moves (impulse)</div>
              <div className="mt-1 text-2xl font-mono font-semibold text-[#14171A] tabular-nums">
                {profile.clockDiscipline.impulseMoves}
              </div>
              <div className="text-[11px] text-[#6B7280] tabular-nums">
                {profile.totalMovesAnalyzed > 0
                  ? `${((profile.clockDiscipline.impulseMoves / profile.totalMovesAnalyzed) * 100).toFixed(1)}% of ${profile.totalMovesAnalyzed.toLocaleString()} moves`
                  : '<5s spent with ≥25% clock left'}
              </div>
            </div>
            <div>
              <div className="text-xs text-[#6B7280]">Low-clock moves</div>
              <div className="mt-1 text-2xl font-mono font-semibold text-[#14171A] tabular-nums">
                {profile.clockDiscipline.scrambleMoves}
              </div>
              <div className="text-[11px] text-[#6B7280] tabular-nums">
                {profile.totalMovesAnalyzed > 0
                  ? `${((profile.clockDiscipline.scrambleMoves / profile.totalMovesAnalyzed) * 100).toFixed(1)}% of ${profile.totalMovesAnalyzed.toLocaleString()} moves`
                  : 'Under 10% clock remaining'}
              </div>
            </div>
            <div>
              <div className="text-xs text-[#6B7280]">Moves under time pressure</div>
              <div className="mt-1 text-2xl font-mono font-semibold text-[#14171A] tabular-nums">
                {profile.timePressure.pressureMoves}
              </div>
              <div className="text-[11px] text-[#6B7280] tabular-nums">
                {profile.timePressure.pressureMoves + profile.timePressure.normalMoves > 0
                  ? `${(((profile.timePressure.pressureMoves) / (profile.timePressure.pressureMoves + profile.timePressure.normalMoves)) * 100).toFixed(1)}% of your moves`
                  : 'Under 10% clock or under 3s spent'}
              </div>
            </div>
          </div>
          {!profile.clockDiscipline.hasFullMoveCounts && profile.gamesAnalyzed > 0 && (
            <p className="mt-3 pt-2.5 border-t border-[#F3F4F6] text-[11px] text-[#6B7280]">
              Move counts include all games; re-analyze newly fetched games to calculate exact per-move clock shares.
            </p>
          )}
        </section>

        <section className="lg:col-span-4 bg-white border border-[#E5E5E0] rounded-xl p-5 flex flex-col">
          <div className="flex flex-wrap items-baseline justify-between gap-2 mb-4">
            <h3 className="text-sm font-semibold text-[#14171A]">Conversion (+3.00)</h3>
            <span className="text-[11px] text-[#6B7280]">Winning positions</span>
          </div>
          <div className="border-t border-[#EFEFEA] pt-4 flex-1 flex flex-col justify-between gap-3">
            {profile.conversion.winningGames === 0 ? (
              <p className="text-xs text-[#6B7280]">
                No games reached +3.00 or better yet in this selection.
              </p>
            ) : (
              <>
                <div>
                  <div
                    className={`text-3xl font-mono font-semibold tabular-nums ${
                      profile.conversion.conversionRate >= 75
                        ? 'text-[#15803D]'
                        : profile.conversion.conversionRate >= 50
                          ? 'text-[#B45309]'
                          : 'text-[#C81E1E]'
                    }`}
                  >
                    {profile.conversion.conversionRate}%
                  </div>
                  <div className="mt-1 text-xs text-[#4B5563] tabular-nums">
                    {profile.conversion.wins}W · {profile.conversion.draws}D · {profile.conversion.losses}L
                    {' '}from {profile.conversion.winningGames} winning {profile.conversion.winningGames === 1 ? 'game' : 'games'}
                  </div>
                </div>
                {!profile.conversion.hasFullEvalData && (
                  <p className="text-[11px] text-[#6B7280]">
                    Estimated from flagged moves on older cached games; new analyses track peak eval across every move.
                  </p>
                )}
              </>
            )}
          </div>
        </section>
      </div>

      {/* Tilt & momentum — slice 3: win rate by game state only, no blunders-per-game. */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <section className="lg:col-span-12 bg-white border border-[#E5E5E0] rounded-xl p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2 mb-4">
            <h3 className="text-sm font-semibold text-[#14171A]">Tilt &amp; streak impact</h3>
            <span className="text-xs text-[#6B7280]">
              Win rate based on prior game result
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 border-t border-[#EFEFEA] pt-4">
            <div>
              <div className="text-xs text-[#6B7280]">Calm games ({profile.tilt.calmGames})</div>
              <div className="mt-1 text-2xl font-mono font-semibold text-[#14171A] tabular-nums">
                {profile.tilt.calmWinRate}%
              </div>
              <div className="text-[11px] text-[#6B7280] tabular-nums">
                win rate
              </div>
            </div>
            <div>
              <div className="text-xs text-[#6B7280]">After a loss ({profile.tilt.afterLossGames})</div>
              <div className="mt-1 text-2xl font-mono font-semibold tabular-nums text-[#14171A]">
                {profile.tilt.afterLossGames > 0
                  ? `${profile.tilt.afterLossWinRate}%`
                  : '—'}
              </div>
              <div className="text-[11px] text-[#6B7280] tabular-nums">
                {profile.tilt.afterLossGames > 0
                  ? 'win rate'
                  : 'No post-loss games'}
              </div>
            </div>
            <div>
              <div className="text-xs text-[#6B7280]">2+ loss streak ({profile.tilt.streakGames})</div>
              <div className="mt-1 text-2xl font-mono font-semibold tabular-nums text-[#14171A]">
                {profile.tilt.streakGames > 0
                  ? `${profile.tilt.streakWinRate}%`
                  : '—'}
              </div>
              <div className="text-[11px] text-[#6B7280] tabular-nums">
                {profile.tilt.streakGames > 0
                  ? 'win rate'
                  : 'No streak games'}
              </div>
            </div>
          </div>
          {profile.tilt.afterLossGames >= 2 && profile.tilt.afterLossWinRate < profile.tilt.calmWinRate - 10 && (
            <p className="mt-3 pt-2.5 border-t border-[#F3F4F6] text-[11px] text-[#4B5563]">
              Your win rate drops after a loss — take a 5-minute break before queuing again.
            </p>
          )}
        </section>
      </div>

      {/* Time of day performance (uses stored game end timestamps in local browser time).
          Slice 3: win rate + games only — blunders-per-game and the
          blunder/mistake bar chart were removed. */}
      {(() => {
        const eligibleTod = profile.byTimeOfDay.filter((d) => d.games >= 3);
        const bestTod =
          eligibleTod.length >= 2
            ? [...eligibleTod].sort((a, b) => b.winRate - a.winRate)[0]
            : null;
        const worstTod =
          eligibleTod.length >= 2
            ? [...eligibleTod].sort((a, b) => a.winRate - b.winRate)[0]
            : null;
        const tz =
          typeof Intl !== 'undefined' ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'local time';
        const hasAnyTod = profile.byTimeOfDay.some((d) => d.games > 0);
        return (
          <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h3 className="text-sm font-semibold text-[#14171A]">Performance by time of day</h3>
              <span className="text-xs text-[#6B7280]">
                Local time ({tz}) · from game finish timestamps
              </span>
            </div>

            {!hasAnyTod ? (
              <p className="text-xs text-[#6B7280]">
                Analyze games to see which hours of the day produce your highest win rate.
              </p>
            ) : (
              <>
                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 border-t border-[#EFEFEA] pt-4">
                  {profile.byTimeOfDay.map((slot) => {
                    const isBest = bestTod?.bucket === slot.bucket;
                    const isWorst = worstTod?.bucket === slot.bucket && bestTod?.bucket !== slot.bucket;
                    return (
                      <div
                        key={slot.bucket}
                        className={`rounded-lg border p-3 ${
                          isBest
                            ? 'bg-[#F0FDF4] border-[#BBF7D0]'
                            : isWorst
                              ? 'bg-[#FEF2F2] border-[#FECACA]'
                              : 'bg-[#FAF9F7] border-[#EFEFEA]'
                        }`}
                      >
                        <div className="flex items-baseline justify-between gap-1">
                          <span className="text-xs font-semibold text-[#14171A]">{slot.label}</span>
                          <span className="text-[10px] text-[#6B7280]">{slot.hoursLabel}</span>
                        </div>
                        {slot.games === 0 ? (
                          <div className="mt-2 text-xs text-[#9CA3AF]">No games</div>
                        ) : (
                          <>
                            <div className="mt-1.5 text-xl font-mono font-semibold text-[#14171A] tabular-nums">
                              {slot.winRate}%{' '}
                              <span className="text-[11px] font-sans font-normal text-[#6B7280]">win rate</span>
                            </div>
                            <div className="mt-0.5 text-[11px] text-[#4B5563] font-mono tabular-nums">
                              {slot.games} {slot.games === 1 ? 'game' : 'games'}
                            </div>
                            {(isBest || isWorst) && (
                              <div
                                className={`mt-1 text-[10px] font-semibold ${
                                  isBest ? 'text-[#15803D]' : 'text-[#C81E1E]'
                                }`}
                              >
                                {isBest ? 'Best window' : 'Lowest win rate'}
                              </div>
                            )}
                          </>
                        )}
                      </div>
                    );
                  })}
                </div>

                {bestTod && worstTod && bestTod.bucket !== worstTod.bucket ? (
                  <p className="text-xs text-[#4B5563]">
                    Your sharpest results are in the <span className="font-semibold text-[#14171A]">{bestTod.label.toLowerCase()}</span> ({bestTod.winRate}% win rate), compared to <span className="font-semibold text-[#14171A]">{worstTod.label.toLowerCase()}</span> ({worstTod.winRate}% win rate).
                  </p>
                ) : (
                  <p className="text-[11px] text-[#6B7280]">
                    Play 3+ games in at least two time windows to highlight your best and worst hours.
                  </p>
                )}
              </>
            )}
          </section>
        );
      })()}

      {/* Chess Insights (auto-computed from analyzed games) */}
      <ChessInsightsSection games={games} />

      {/* Rating trend — slice 3: the blunder/mistake error-rate trend chart
          was removed; only the Chess.com rating trend remains. */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 lg:col-span-2">
          <h3 className="text-sm font-semibold text-[#14171A] mb-4">
            Chess.com rating trend
          </h3>
          {!hasRatings ? (
            <p className="text-xs text-[#6B7280] py-12 text-center">
              Ratings are fetched automatically from Chess.com stats after each analysis run.
            </p>
          ) : (
            <div className="h-[240px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={trendData} margin={{ left: 0, right: 16 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#EFEFEA" />
                  <XAxis dataKey="date" tick={{ fontSize: 11 }} />
                  <YAxis domain={['auto', 'auto']} tick={{ fontSize: 11 }} />
                  <Tooltip />
                  <Legend wrapperStyle={{ fontSize: 12 }} />
                  <Line type="monotone" dataKey="rapid" name="Rapid" stroke="#16A34A" strokeWidth={2} connectNulls />
                  <Line type="monotone" dataKey="blitz" name="Blitz" stroke="#2563EB" strokeWidth={2} connectNulls />
                  <Line type="monotone" dataKey="bullet" name="Bullet" stroke="#7C3AED" strokeWidth={2} connectNulls />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
