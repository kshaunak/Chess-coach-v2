import type { AnalysisSummary } from '../types/chess.ts';

interface SummaryMetricsProps {
  summary: AnalysisSummary;
  isAnalyzing: boolean;
}

/**
 * Slice 3 — stats trim: the ONLY mistake/blunder stat shown here is
 * average blunders per game. Total blunders, total mistakes, mistakes per
 * game and the worst-blunder drop were removed from the UI. The underlying
 * analysis (flaggedMoves) is untouched and still powers blunder drills.
 */
export function SummaryMetrics({ summary, isAnalyzing }: SummaryMetricsProps) {
  const hasData = summary.gamesAnalyzed > 0;

  return (
    <section
      aria-label="Analysis summary"
      className="bg-white border border-[#E5E5E0] rounded-xl overflow-hidden"
    >
      <div className="grid grid-cols-2 divide-x divide-[#E5E5E0]">
        <div className="p-5 sm:p-6">
          <div className="text-[13px] font-medium text-[#5C6470]">
            Games analyzed
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-3xl font-semibold tracking-tight text-[#14171A] font-mono tabular-nums">
              {hasData ? summary.gamesAnalyzed : isAnalyzing ? '0' : '—'}
            </span>
          </div>
          <div className="mt-1.5 text-xs text-[#6B7280] tabular-nums">
            {hasData
              ? summary.cachedGames > 0
                ? `${summary.cachedGames} loaded from cache`
                : 'Evaluated at depth 12'
              : 'Up to 2 latest monthly archives'}
          </div>
        </div>

        <div className="p-5 sm:p-6">
          <div className="text-[13px] font-medium text-[#5C6470]">
            Blunders per game
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-3xl font-semibold tracking-tight text-[#14171A] font-mono tabular-nums">
              {hasData ? summary.blundersPerGame.toFixed(2) : '—'}
            </span>
          </div>
          <div className="mt-1.5 text-xs text-[#6B7280] tabular-nums">
            Excludes positions under −8.00
          </div>
        </div>
      </div>
    </section>
  );
}
