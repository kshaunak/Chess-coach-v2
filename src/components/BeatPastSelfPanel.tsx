import { useMemo } from 'react';
import { TrendingDown, TrendingUp, Minus } from 'lucide-react';
import type { GameAnalysisResult } from '../types/chess.ts';
import {
  beatPastSelfFromArchive,
  type BeatPastSelfVerdict,
} from '../services/beatPastSelf.ts';
import { formatArchiveUpdated, type ArchiveSummary } from '../services/archiveSummary.ts';

interface BeatPastSelfPanelProps {
  /** Full-archive summary (`profile.archive`); null until it loads. */
  archive?: ArchiveSummary | null;
  /**
   * Deprecated, ignored: the comparison used to be computed from loaded
   * games and is now read from the archive. Kept optional so existing
   * call sites keep compiling until the coordinator rewires them.
   */
  games?: GameAnalysisResult[];
}

const VERDICT_STYLE: Record<
  BeatPastSelfVerdict,
  { pill: string; label: string; Icon: typeof TrendingUp }
> = {
  improved: {
    pill: 'bg-[#F0FDF4] text-[#15803D] border-[#BBF7D0]',
    label: 'Improved',
    Icon: TrendingUp,
  },
  same: {
    pill: 'bg-[#FAF9F7] text-[#5C6470] border-[#E5E5E0]',
    label: 'About the same',
    Icon: Minus,
  },
  worse: {
    pill: 'bg-[#FEF2F2] text-[#C81E1E] border-[#FECACA]',
    label: 'Worse',
    Icon: TrendingDown,
  },
};

function formatDelta(
  value: number,
  decimals: number,
  suffix: string,
  invertGood: boolean,
): { text: string; color: string } {
  const sign = value > 0 ? '+' : value < 0 ? '−' : '';
  const good = invertGood ? value < 0 : value > 0;
  return {
    text: `${sign}${Math.abs(value).toFixed(decimals)}${suffix}`,
    color: value === 0 ? 'text-[#6B7280]' : good ? 'text-[#15803D]' : 'text-[#C81E1E]',
  };
}

/**
 * Slice C — "Beat your past self": per-opening then-vs-now comparison,
 * read from the full archive (`archive.beatPastSelf`). The archive carries
 * only blunders per game and win rate per window, so those are the only
 * metrics shown — no W/D/L splits, no flagged-per-game, no accuracy.
 */
export function BeatPastSelfPanel({ archive }: BeatPastSelfPanelProps) {
  const result = useMemo(() => beatPastSelfFromArchive(archive ?? null), [archive]);
  const archiveLine = formatArchiveUpdated(archive?.computedAt ?? null);

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-[#14171A]">Beat your past self</h3>
          <p className="mt-0.5 text-xs text-[#6B7280]">
            Same openings, then vs now — from the full archive
          </p>
        </div>
        <span className="text-[11px] text-[#6B7280] tabular-nums">
          {archiveLine ?? 'Full-archive comparison not loaded yet'}
        </span>
      </div>

      {!result ? (
        <div className="border-t border-[#EFEFEA] pt-4 space-y-2">
          <p className="text-sm text-[#1F2937]">Full-archive comparison not loaded yet.</p>
          <p className="text-xs leading-relaxed text-[#5C6470]">
            The recent-vs-older comparison is computed over your whole archive. It will appear
            here once the archive summary loads — nothing here is computed from the games on
            this device.
          </p>
        </div>
      ) : !result.hasEnoughData || !result.overall ? (
        <div className="border-t border-[#EFEFEA] pt-4 space-y-2">
          <p className="text-sm text-[#1F2937]">Not enough data yet to compare you against your past self.</p>
          <p className="text-xs leading-relaxed text-[#5C6470]">{result.notEnoughDataReason}</p>
        </div>
      ) : (
        <>
          <p className="border-t border-[#EFEFEA] pt-4 text-sm leading-relaxed text-[#1F2937]">
            {result.overall.summaryText}
          </p>
          <p className="text-xs text-[#5C6470] tabular-nums">
            Overall in these openings: {result.overall.then.blundersPerGame.toFixed(2)} →{' '}
            {result.overall.now.blundersPerGame.toFixed(2)} blunders per game ·{' '}
            {result.overall.then.winRate}% → {result.overall.now.winRate}% win rate ·{' '}
            {result.overall.then.games} games {result.overall.then.label.toLowerCase()} ·{' '}
            {result.overall.now.games} games {result.overall.now.label.toLowerCase()}
          </p>

          <ul className="space-y-3">
            {result.comparisons.map((c) => {
              const verdict = VERDICT_STYLE[c.verdict];
              const VerdictIcon = verdict.Icon;
              const blunderDelta = formatDelta(c.blundersPerGameDelta, 2, '', true);
              const winDelta = formatDelta(c.winRateDelta, 0, ' pts', false);
              return (
                <li
                  key={c.key}
                  className="rounded-lg border border-[#EFEFEA] bg-[#FAF9F7] p-3.5 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <span className="text-sm font-semibold text-[#14171A]">{c.opening}</span>{' '}
                      <span className="text-[11px] font-medium text-[#6B7280] capitalize">
                        as {c.playerColor}
                      </span>
                    </div>
                    <span
                      className={`inline-flex items-center gap-1 text-[11px] font-semibold border rounded-full px-2 py-0.5 ${verdict.pill}`}
                    >
                      <VerdictIcon size={12} aria-hidden="true" />
                      {verdict.label}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-3 text-xs tabular-nums">
                    <div>
                      <div className="text-[11px] text-[#6B7280]">Blunders / game</div>
                      <div className="mt-0.5 font-mono font-semibold text-[#14171A]">
                        {c.then.blundersPerGame.toFixed(2)} → {c.now.blundersPerGame.toFixed(2)}{' '}
                        <span className={`font-sans font-medium ${blunderDelta.color}`}>
                          ({blunderDelta.text})
                        </span>
                      </div>
                      <div className="text-[11px] text-[#6B7280]">
                        {c.then.games} games {c.then.label.toLowerCase()} · {c.now.games}{' '}
                        {c.now.label.toLowerCase()}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-[#6B7280]">Win rate</div>
                      <div className="mt-0.5 font-mono font-semibold text-[#14171A]">
                        {c.then.winRate}% → {c.now.winRate}%{' '}
                        <span className={`font-sans font-medium ${winDelta.color}`}>
                          ({winDelta.text})
                        </span>
                      </div>
                      <div className="text-[11px] text-[#6B7280]">
                        {c.then.label} → {c.now.label}
                      </div>
                    </div>
                  </div>

                  <p className="text-xs text-[#4B5563]">{c.verdictText}</p>
                </li>
              );
            })}
          </ul>

          <p className="text-[11px] leading-relaxed text-[#6B7280]">
            Full archive · compared only where an opening has games in both windows. The
            archive stores blunders per game and win rate only — no accuracy or W/D/L split
            is shown here.
          </p>
        </>
      )}
    </section>
  );
}
