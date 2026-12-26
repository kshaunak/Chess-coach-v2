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
import { BlunderDiagnosisCard } from './BlunderDiagnosisCard.tsx';
import {
  ARCHIVE_NOT_LOADED_MESSAGE,
  formatArchiveLine,
  type ArchiveSummary,
} from '../services/archiveSummary.ts';
import { isStaleCoachSummary } from '../services/archiveCoachProfile.ts';
import { MarkdownText } from '../utils/markdown.tsx';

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
  /**
   * Slice B — full-archive summary (profile.archive, parsed in App via
   * parseArchiveSummary). Every summary figure in this tab — blunders per
   * game, the rating aim, the one focus leak, the per-time-class splits —
   * comes from it. When it is null (old profile, offline, fetch failed)
   * the tab shows the not-loaded state instead of falling back to the
   * ~150 games on the device. `games` / `profile` below are still passed
   * for the panels this tab hosts (BeatPastSelfPanel,
   * ChessInsightsSection) and for the local tagging state — not for the
   * summary figures.
   */
  archive?: ArchiveSummary | null;
}

const TIME_CLASS_LABELS: Record<string, string> = {
  rapid: 'Rapid',
  blitz: 'Blitz',
  bullet: 'Bullet',
  daily: 'Daily',
};

function formatTimeClassLabel(timeClass: string): string {
  const key = timeClass.toLowerCase();
  return TIME_CLASS_LABELS[key] ?? (key ? key[0].toUpperCase() + key.slice(1) : 'Other');
}

interface TimeClassSplit {
  timeClass: string;
  label: string;
  games: number;
  winRate: number | null;
  blundersPerGame: number | null;
}

export function ProfileTab({
  profile,
  games,
  timeClassFilter,
  onTimeClassFilterChange,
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
  archive = null,
}: ProfileTabProps) {
  // Slice B: the ONLY mistake/blunder stat surfaced in this tab is average
  // blunders per game (headline card below), from the full archive. All
  // other blunder/mistake counts, rates and breakdown charts were removed;
  // flaggedMoves data is still computed and stored for blunder drills.
  const archiveGamesAnalysed = archive?.gamesAnalysed ?? archive?.gamesTotal ?? null;

  // The stored summary predates the whole-archive rewire when it was
  // written from a handful of loaded games (e.g. 50 of 8,318). App
  // auto-regenerates it once when the archive loads; until that lands
  // (or if the attempt failed) the card says so instead of quietly
  // presenting a 50-game summary as the player's profile.
  const summaryIsStale = isStaleCoachSummary(coachSummary, archive);

  // The one focus leak for the week, from the full archive: the server's
  // single weekly focus first, else the top archive leak. The archive
  // carries example game ids only — no example move is invented here.
  const focusLeak = archive?.weeklyFocus?.label
    ? {
        label: archive.weeklyFocus.label,
        evidence: archive.weeklyFocus.reason ?? '',
      }
    : archive?.topLeaks?.[0]?.label
      ? {
          label: archive.topLeaks[0].label,
          evidence:
            archive.topLeaks[0].count !== null &&
            archive.topLeaks[0].count !== undefined &&
            archive.topLeaks[0].games !== null &&
            archive.topLeaks[0].games !== undefined
              ? `${archive.topLeaks[0].count} flagged moves across ${archive.topLeaks[0].games} games` +
                (archive.topLeaks[0].ratePerGame !== null && archive.topLeaks[0].ratePerGame !== undefined
                  ? ` — about ${archive.topLeaks[0].ratePerGame} per game.`
                  : '.')
              : '',
        }
      : null;

  // Per-time-class splits from the full archive (win rates are percents).
  // Without the archive there is no split to show — the filter tabs below
  // render labels only and no loaded-games counts.
  const timeClassSplits: TimeClassSplit[] = useMemo(() => {
    if (!archive?.perTimeClass) return [];
    const order = ['rapid', 'blitz', 'bullet', 'daily'];
    return Object.entries(archive.perTimeClass)
      .map(([tc, v]) => ({
        timeClass: tc,
        label: formatTimeClassLabel(tc),
        games: v.games ?? 0,
        winRate: v.winRate ?? null,
        blundersPerGame: v.blundersPerGame ?? null,
      }))
      .sort((a, b) => {
        const ia = order.indexOf(a.timeClass);
        const ib = order.indexOf(b.timeClass);
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        return b.games - a.games;
      });
  }, [archive]);

  const hasAim =
    archive !== null &&
    archive.currentRating !== null &&
    archive.currentRating !== undefined &&
    archive.aimRating !== null &&
    archive.aimRating !== undefined &&
    archive.aimDelta !== null &&
    archive.aimDelta !== undefined;

  // Tilt, from the full archive: blunders per game after a loss vs after
  // a win. The archive carries no calm/after-loss win rates, so no
  // win-rate comparison is shown here.
  const tilt = archive?.tilt ?? null;
  const tiltsAfterLoss =
    tilt?.afterLossBlundersPerGame !== null &&
    tilt?.afterLossBlundersPerGame !== undefined &&
    tilt?.afterWinBlundersPerGame !== null &&
    tilt?.afterWinBlundersPerGame !== undefined &&
    tilt.afterLossBlundersPerGame > tilt.afterWinBlundersPerGame;

  return (
    <div className="space-y-6">

      {archive && archive.blundersPerGame !== null && archive.blundersPerGame !== undefined ? (
        <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 grid grid-cols-1 md:grid-cols-3 gap-4 items-center">
          <div>
            <div className="text-[11px] font-semibold uppercase tracking-wide text-[#6B7280]">
              Core progress metric
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-3xl font-extrabold text-[#14171A] tabular-nums">
                {archive.blundersPerGame.toFixed(2)}
              </span>
              <span className="text-xs text-[#5C6470]">blunders / game</span>
            </div>
            <p className="mt-0.5 text-[11px] text-[#6B7280] tabular-nums">
              {archiveGamesAnalysed !== null
                ? `Across ${archiveGamesAnalysed.toLocaleString()} analyzed games`
                : 'Across the full archive'}
            </p>
            <p className="mt-0.5 text-[11px] text-[#6B7280]">{formatArchiveLine(archive)}</p>
          </div>
          <div className="md:col-span-2 md:border-l md:border-[#EFEFEA] md:pl-5">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-[#6B7280]">
              This week&apos;s one focus
            </div>
            <p className="mt-1 text-sm font-semibold text-[#14171A]">
              {focusLeak ? focusLeak.label : 'No focus leak in the full-archive profile yet.'}
            </p>
            <p className="mt-0.5 text-xs text-[#5C6470]">
              {focusLeak
                ? focusLeak.evidence
                : 'Refresh your coach profile and the archive will pick your single biggest habit.'}
            </p>
          </div>
        </section>
      ) : (
        <section className="bg-white border border-[#E5E5E0] rounded-xl p-5">
          <p className="text-sm font-medium text-[#14171A]">{ARCHIVE_NOT_LOADED_MESSAGE}</p>
          <p className="mt-1 text-xs text-[#6B7280] leading-relaxed">
            Blunders per game and this week&apos;s one focus come from your full archive, not
            from the games loaded on this device — so they are hidden until the archive
            figures load.
          </p>
        </section>
      )}

      {/* Rating aim, one line: a planning target, never a guarantee. From
          the full archive; no aim is shown from loaded-games data. */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl px-5 py-3">
        {hasAim ? (
          <>
            <p className="text-sm text-[#1F2937]">
              <span className="font-semibold text-[#14171A]">Rating aim:</span>{' '}
              <span className="font-mono font-semibold text-[#14171A] tabular-nums">{archive.currentRating}</span>
              {' → '}
              <span className="font-mono font-semibold text-[#14171A] tabular-nums">{archive.aimRating}</span>{' '}
              <span className="font-mono text-[#15803D] tabular-nums">(+{archive.aimDelta})</span>{' '}
              over {archive.horizonWeeks ?? 10} weeks
              {archive.confidence ? ` · ${archive.confidence} confidence` : ''}
            </p>
            {archive.aimReasons && archive.aimReasons.length > 0 && (
              <ul className="mt-2 list-disc pl-5 text-xs text-[#374151] space-y-1">
                {archive.aimReasons.map((reason, idx) => (
                  <li key={idx}>{reason}</li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-[11px] text-[#6B7280]">{formatArchiveLine(archive)}</p>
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

      {/* ===== Slice C — beat your past self (BEGIN) =====
          Per-opening then-vs-now comparison. Owned by another slice; this
          tab only hosts it. */}
      <BeatPastSelfPanel archive={archive} />
      {/* ===== Slice C — beat your past self (END) ===== */}


      {/* Header action bar */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-[#14171A]">Weakness profile</h2>
            <p className="mt-1 text-xs text-[#5C6470] tabular-nums">
              {archiveGamesAnalysed !== null
                ? `${archiveGamesAnalysed.toLocaleString()} games analyzed · `
                : ''}
              {profile.taggedCount} tagged · {profile.untaggedCount} untagged
            </p>
            {archive && (
              <p className="mt-0.5 text-[11px] text-[#6B7280]">{formatArchiveLine(archive)}</p>
            )}
            {!archive && (
              <p className="mt-0.5 text-[11px] text-[#6B7280]">{ARCHIVE_NOT_LOADED_MESSAGE}</p>
            )}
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
            disabled={isSummarizing || (profile.gamesAnalyzed === 0 && !archive)}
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

        {(timeClassSplits.length > 0 || profile.byTimeClass.length > 0) && (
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
                {(archive ? timeClassSplits : profile.byTimeClass).map((tc) => (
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
                    {tc.label}
                    {archive ? ` (${tc.games})` : ''}
                  </button>
                ))}
              </div>
            </div>

            {archive && timeClassSplits.length > 1 && (
              <div className="flex flex-wrap items-center gap-4 text-[11px] font-mono tabular-nums text-[#5C6470]">
                {timeClassSplits.map((tc) => (
                  <span key={tc.timeClass}>
                    <span className="font-sans font-medium text-[#14171A]">{tc.label}:</span>{' '}
                    {tc.games}g
                    {tc.winRate !== null ? ` · ${Math.round(tc.winRate)}% W` : ''}
                    {tc.blundersPerGame !== null ? ` · ${tc.blundersPerGame.toFixed(2)} bpg` : ''}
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
          {archive && (
            <p className="mt-1 text-[11px] text-[#6B7280] tabular-nums">{formatArchiveLine(archive)}</p>
          )}
          {coachSummary ? (
            <>
              <div className="mt-3 text-sm leading-relaxed text-[#1F2937]">
                <MarkdownText
                  text={coachSummary.summary.split(/(?<=[.!?])\s+/).slice(0, 2).join(' ')}
                />
              </div>
              <p className="mt-2 text-xs text-[#5C6470]">
                Next action: work the one focus above in Train, then follow the weekly plan in Plan.
              </p>
              {summaryIsStale && !isSummarizing && (
                <p className="mt-2 text-xs text-[#92400E]">
                  This summary was written from only {coachSummary.gamesCount} games — tap
                  &ldquo;Generate coach summary&rdquo; above for the full-archive version.
                </p>
              )}
            </>
          ) : (
            <p className="mt-6 text-xs text-[#6B7280]">
              Click &ldquo;Generate coach summary&rdquo; above to get a 150-word honest breakdown based strictly on your full-archive stats.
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

      {tiltsAfterLoss && tilt && (
        <p className="bg-white border border-[#E5E5E0] rounded-xl px-5 py-3 text-xs text-[#4B5563]">
          You blunder more after a loss ({tilt.afterLossBlundersPerGame?.toFixed(2)} per game vs{' '}
          {tilt.afterWinBlundersPerGame?.toFixed(2)} after a win) — take a 5-minute break before queuing again.
        </p>
      )}


      {/* Root-cause blunder diagnosis: phase / piece / cause, from the
          loaded analysed games. Causes are only labelled when the data
          supports them — cloud moves with no clock data stay unclassified. */}
      <BlunderDiagnosisCard games={games} />

      {/* Chess Insights (auto-computed from analyzed games) */}
      <ChessInsightsSection games={games} />

    </div>
  );
}
