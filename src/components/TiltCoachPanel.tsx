/**
 * TiltCoachPanel.tsx — Tranche 2: time and tilt coaching.
 *
 * Shows the patterns a coach would name, computed from analysed games
 * (see tiltCoach.ts): thrown wins, time-trouble losses, and the live tilt
 * streak. When the user has lost two games in a row, it nudges them to
 * take a break — and records the break in the training log, so the weekly
 * check-in sees it.
 *
 * Copy is careful about what the data cannot prove: the analysis records
 * carry no termination reason, so a loss is described as "with very little
 * time left", never "on time".
 */
import { useMemo, useState } from 'react';
import { AlertTriangle, Clock3, Coffee, TrendingDown } from 'lucide-react';
import type { GameAnalysisResult } from '../types/chess.ts';
import { buildTiltSummary } from '../services/tiltCoach.ts';
import { recordTrainingActivity } from '../services/weeklyCheckIn.ts';

const BREAK_DISMISS_KEY = 'chess_coach_tilt_break_dismissed_v1';

function loadDismissed(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(BREAK_DISMISS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, boolean>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function TiltCoachPanel({ games }: { games: GameAnalysisResult[] }) {
  const summary = useMemo(() => buildTiltSummary(games), [games]);
  const [dismissed, setDismissed] = useState<Record<string, boolean>>(() => loadDismissed());
  const [breakTaken, setBreakTaken] = useState(false);

  if (!summary.hasEnoughData) return null;

  const tiltKey = summary.tilt.lastLossAt ? String(summary.tilt.lastLossAt) : null;
  const showNudge = summary.tilt.inTilt && tiltKey !== null && !dismissed[tiltKey] && !breakTaken;

  const handleBreak = () => {
    void recordTrainingActivity('breaks');
    setBreakTaken(true);
  };

  const handleDismiss = () => {
    if (!tiltKey) return;
    const next = { ...dismissed, [tiltKey]: true };
    setDismissed(next);
    try {
      window.localStorage.setItem(BREAK_DISMISS_KEY, JSON.stringify(next));
    } catch {
      // ignore storage errors
    }
  };

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold text-[#14171A] flex items-center gap-1.5">
          <Clock3 size={16} className="text-[#5C6470]" aria-hidden="true" />
          Time &amp; tilt
        </h2>
        <span className="text-[11px] font-mono text-[#6B7280]">
          {summary.tilt.lossesLast7Days} losses in the last 7 days
        </span>
      </div>

      {summary.patternNote && (
        <p className="text-xs text-[#374151] leading-relaxed bg-[#FAF9F7] border border-[#EFEFEA] rounded-lg px-3 py-2.5">
          {summary.patternNote}
        </p>
      )}

      {showNudge && (
        <div
          role="alert"
          className="bg-[#FFFBEB] border border-[#FDE68A] rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2 text-xs text-[#92400E]">
            <AlertTriangle size={15} className="shrink-0 mt-0.5" />
            <span className="leading-relaxed">
              <strong>{summary.tilt.consecutiveLosses} losses in a row.</strong> Take a break
              before the next game — playing on tilt is how losing streaks get longer.
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleBreak}
              className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
            >
              <Coffee size={13} />
              Take a break
            </button>
            <button
              type="button"
              onClick={handleDismiss}
              className="text-xs font-medium text-[#92400E] hover:underline cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {breakTaken && (
        <div className="bg-[#F0FDF4] border border-[#BBF7D0] rounded-lg px-3.5 py-2.5 text-xs text-[#14532D]">
          Break recorded — it counts in this week&apos;s check-in. Come back when you&apos;re
          fresh; the games will still be there.
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <h3 className="text-xs font-semibold text-[#14171A] flex items-center gap-1.5">
            <TrendingDown size={13} />
            Thrown wins ({summary.thrownWins.length})
          </h3>
          {summary.thrownWins.length === 0 ? (
            <p className="mt-1.5 text-xs text-[#6B7280] leading-relaxed">
              No game where you were winning and did not convert — good.
            </p>
          ) : (
            <ul className="mt-1.5 space-y-1.5 text-xs text-[#374151]">
              {summary.thrownWins.slice(0, 3).map((g) => (
                <li key={g.gameId} className="leading-relaxed">
                  vs {g.opponent} ({g.date}) — reached +
                  {(g.peakEvalCp / 100).toFixed(1)} and {g.result === 'loss' ? 'lost' : 'drew'}
                  {g.worstMove
                    ? `; the slip was move ${g.worstMove.moveNumber}. ${g.worstMove.playedMoveSan} instead of ${g.worstMove.bestMoveSan}.`
                    : '.'}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div>
          <h3 className="text-xs font-semibold text-[#14171A] flex items-center gap-1.5">
            <Clock3 size={13} />
            Time-trouble losses ({summary.timeTroubleLosses.length})
          </h3>
          {summary.timeTroubleLosses.length === 0 ? (
            <p className="mt-1.5 text-xs text-[#6B7280] leading-relaxed">
              No losses with very little time left on the clock.
            </p>
          ) : (
            <ul className="mt-1.5 space-y-1.5 text-xs text-[#374151]">
              {summary.timeTroubleLosses.slice(0, 3).map((g) => (
                <li key={g.gameId} className="leading-relaxed">
                  vs {g.opponent} ({g.date}) — lost with {g.scrambleMoves} scramble move
                  {g.scrambleMoves === 1 ? '' : 's'}
                  {g.timePressureMoves > 0 ? ` and ${g.timePressureMoves} moves under time pressure` : ''}
                  {g.worstMove
                    ? `; worst was move ${g.worstMove.moveNumber}. ${g.worstMove.playedMoveSan}.`
                    : '.'}
                </li>
              ))}
            </ul>
          )}
          <p className="mt-1.5 text-[11px] text-[#6B7280] leading-relaxed">
            The app cannot tell from the analysis data whether a game was lost on time — only
            that the clock was nearly gone. The fix is earlier in the game: bank time on the
            obvious moves.
          </p>
        </div>
      </div>
    </section>
  );
}
