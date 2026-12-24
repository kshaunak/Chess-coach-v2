import type { AnalysisSummary } from '../types/chess.ts';
import {
  ARCHIVE_NOT_LOADED_MESSAGE,
  formatArchiveLine,
  type ArchiveSummary,
} from '../services/archiveSummary.ts';

interface SummaryMetricsProps {
  summary: AnalysisSummary;
  isAnalyzing: boolean;
  /**
   * Slice B — full-archive summary (profile.archive, parsed in App via
   * parseArchiveSummary). Games analysed and blunders per game come from
   * it. `summary` is kept for App compatibility (it still passes the
   * loaded-games summary) but is no longer displayed: when `archive` is
   * null the panel shows the not-loaded state instead of the
   * loaded-games numbers. `archiveLoading` tells a still-loading
   * archive apart from a genuinely absent one, so first open shows
   * "Loading…" instead of implying the figures failed to load.
   */
  archive?: ArchiveSummary | null;
  archiveLoading?: boolean;
}

/**
 * Slice 3 — stats trim: the ONLY mistake/blunder stat shown here is
 * average blunders per game. Total blunders, total mistakes, mistakes per
 * game and the worst-blunder drop were removed from the UI. The underlying
 * analysis (flaggedMoves) is untouched and still powers blunder drills.
 *
 * Slice B: both figures now come from the full archive, not the loaded
 * games.
 */
export function SummaryMetrics({ summary: _summary, isAnalyzing: _isAnalyzing, archive = null, archiveLoading = false }: SummaryMetricsProps) {
  const gamesAnalysed = archive?.gamesAnalysed ?? archive?.gamesTotal ?? null;
  const blundersPerGame = archive?.blundersPerGame ?? null;
  const hasData = gamesAnalysed !== null && blundersPerGame !== null;
  const notLoadedNote = archiveLoading
    ? 'Loading full-archive figures…'
    : ARCHIVE_NOT_LOADED_MESSAGE;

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
              {hasData && gamesAnalysed !== null ? gamesAnalysed.toLocaleString() : '—'}
            </span>
          </div>
          <div className="mt-1.5 text-xs text-[#6B7280] tabular-nums">
            {hasData ? formatArchiveLine(archive) : notLoadedNote}
          </div>
        </div>

        <div className="p-5 sm:p-6">
          <div className="text-[13px] font-medium text-[#5C6470]">
            Blunders per game
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-3xl font-semibold tracking-tight text-[#14171A] font-mono tabular-nums">
              {hasData && blundersPerGame !== null ? blundersPerGame.toFixed(2) : '—'}
            </span>
          </div>
          <div className="mt-1.5 text-xs text-[#6B7280] tabular-nums">
            {hasData ? 'Full archive · excludes positions under −8.00' : notLoadedNote}
          </div>
        </div>
      </div>
    </section>
  );
}
