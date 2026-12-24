import { useMemo } from 'react';
import { TrendingDown, TrendingUp, Minus } from 'lucide-react';
import type { GameAnalysisResult } from '../types/chess.ts';
import {
  BEAT_PAST_SELF_BASELINE_END_DAYS_AGO,
  BEAT_PAST_SELF_BASELINE_START_DAYS_AGO,
  BEAT_PAST_SELF_MIN_GAMES_PER_WINDOW,
  BEAT_PAST_SELF_RECENT_DAYS,
  computeBeatPastSelf,
  describePhaseShift,
  type BeatPastSelfVerdict,
} from '../services/beatPastSelf.ts';

interface BeatPastSelfPanelProps {
  games: GameAnalysisResult[];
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
 * Slice C — "Beat your past self": per-opening then-vs-now comparison.
 * Renders only the headline stats the tab allows (games analysed +
 * blunders per game); the per-opening blunders-per-game deltas here ARE
 * the comparison itself, not a new breakdown dashboard. Accuracy is not
 * shown: it is not stored on analysed games (see beatPastSelf.ts).
 */
export function BeatPastSelfPanel({ games }: BeatPastSelfPanelProps) {
  const result = useMemo(() => computeBeatPastSelf(games), [games]);

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-[#14171A]">Beat your past self</h3>
          <p className="mt-0.5 text-xs text-[#6B7280]">
            Same openings, then vs now — last {BEAT_PAST_SELF_RECENT_DAYS} days vs{' '}
            {BEAT_PAST_SELF_BASELINE_START_DAYS_AGO}–{BEAT_PAST_SELF_BASELINE_END_DAYS_AGO} days ago
          </p>
        </div>
        <span className="text-[11px] text-[#6B7280] tabular-nums">
          {result.recentGames} recent · {result.baselineGames} from ~3 months ago
        </span>
      </div>

      {!result.hasEnoughData || !result.overall ? (
        <div className="border-t border-[#EFEFEA] pt-4 space-y-2">
          <p className="text-sm text-[#1F2937]">Not enough data yet to compare you against your past self.</p>
          <p className="text-xs leading-relaxed text-[#5C6470]">{result.notEnoughDataReason}</p>
          <p className="text-xs leading-relaxed text-[#6B7280]">
            Each opening needs at least {BEAT_PAST_SELF_MIN_GAMES_PER_WINDOW} analysed games in the
            last {BEAT_PAST_SELF_RECENT_DAYS} days and at least{' '}
            {BEAT_PAST_SELF_MIN_GAMES_PER_WINDOW} from {BEAT_PAST_SELF_BASELINE_START_DAYS_AGO}–
            {BEAT_PAST_SELF_BASELINE_END_DAYS_AGO} days ago. Analyse more games in the openings
            you play most and this comparison will appear.
          </p>
        </div>
      ) : (
        <>
          <p className="border-t border-[#EFEFEA] pt-4 text-sm leading-relaxed text-[#1F2937]">
            {result.overall.summaryText}
          </p>
          <p className="text-xs text-[#5C6470] tabular-nums">
            Overall in these openings: {result.overall.then.blundersPerGame.toFixed(2)} →{' '}
            {result.overall.now.blundersPerGame.toFixed(2)} blunders per game ·{' '}
            {result.overall.then.winRate}% → {result.overall.now.winRate}% win rate
          </p>

          <ul className="space-y-3">
            {result.comparisons.map((c) => {
              const verdict = VERDICT_STYLE[c.verdict];
              const VerdictIcon = verdict.Icon;
              const phaseShift = describePhaseShift(c);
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

                  <div className="grid grid-cols-3 gap-3 text-xs tabular-nums">
                    <div>
                      <div className="text-[11px] text-[#6B7280]">Blunders / game</div>
                      <div className="mt-0.5 font-mono font-semibold text-[#14171A]">
                        {c.then.blundersPerGame.toFixed(2)} → {c.now.blundersPerGame.toFixed(2)}{' '}
                        <span className={`font-sans font-medium ${blunderDelta.color}`}>
                          ({blunderDelta.text})
                        </span>
                      </div>
                      <div className="text-[11px] text-[#6B7280]">
                        {c.then.games} games then · {c.now.games} now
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
                        {c.then.wins}W / {c.then.draws}D / {c.then.losses}L → {c.now.wins}W /{' '}
                        {c.now.draws}D / {c.now.losses}L
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-[#6B7280]">Flagged / game</div>
                      <div className="mt-0.5 font-mono font-semibold text-[#14171A]">
                        {c.then.flaggedPerGame.toFixed(2)} → {c.now.flaggedPerGame.toFixed(2)}
                      </div>
                      <div className="text-[11px] text-[#6B7280]">mistakes + blunders</div>
                    </div>
                  </div>

                  <p className="text-xs text-[#4B5563]">
                    {c.verdictText}
                    {phaseShift ? ` ${phaseShift}` : ''}
                  </p>
                </li>
              );
            })}
          </ul>

          <p className="text-[11px] leading-relaxed text-[#6B7280]">
            Compared only where an opening has at least {BEAT_PAST_SELF_MIN_GAMES_PER_WINDOW}{' '}
            analysed games in each window. Accuracy isn&apos;t shown here — it is calculated in
            Game Review from full per-move evals and isn&apos;t stored with analysed games.
          </p>
        </>
      )}
    </section>
  );
}
