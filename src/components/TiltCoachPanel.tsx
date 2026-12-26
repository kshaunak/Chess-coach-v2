/**
 * TiltCoachPanel.tsx — Tranche 2: time and tilt coaching (Slice C rewire).
 *
 * Tilt PATTERNS (blunders after a loss vs after a win, late-night win rate
 * and blunders) come from the full archive via the `archive` prop — never
 * from the games on this device. When the archive has not loaded, the
 * pattern section says so honestly instead of showing device-only numbers.
 *
 * Live session tilt (2+ losses in a row right now) still comes from recent
 * local games and is labelled as live/session.
 *
 * Thrown wins and time-trouble losses are per-game lists the archive does
 * not store, so those two lists still come from analysed games on the
 * device and are labelled "From games on this device".
 *
 * Copy is careful about what the data cannot prove: the analysis records
 * carry no termination reason, so a loss is described as "with very little
 * time left", never "on time".
 */
import { useMemo, useState } from 'react';
import { Activity, AlertTriangle, Clock3, Coffee, Gauge, Moon, Timer, TrendingDown } from 'lucide-react';
import type { GameAnalysisResult } from '../types/chess.ts';
import {
  buildArchiveTiltPatternNote,
  detectLiveSessionTilt,
  findThrownWins,
  findTimeTroubleLosses,
  tiltPatternFromArchive,
} from '../services/tiltCoach.ts';
import { buildLiveSessionWatch } from '../services/liveSessionWatch.ts';
import { formatArchiveUpdated, type ArchiveSummary } from '../services/archiveSummary.ts';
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

export interface TiltCoachPanelProps {
  /** Recent local games: live session streak + the two per-game lists only. */
  games: GameAnalysisResult[];
  /** Full-archive summary (`profile.archive`); null until it loads. */
  archive?: ArchiveSummary | null;
}

export function TiltCoachPanel({ games, archive }: TiltCoachPanelProps) {
  const pattern = useMemo(() => tiltPatternFromArchive(archive ?? null), [archive]);
  const live = useMemo(() => detectLiveSessionTilt(games), [games]);
  const watch = useMemo(() => buildLiveSessionWatch(games), [games]);
  const thrownWins = useMemo(() => findThrownWins(games), [games]);
  const timeTroubleLosses = useMemo(() => findTimeTroubleLosses(games), [games]);
  const patternNote = useMemo(
    () => buildArchiveTiltPatternNote(pattern, live),
    [live, pattern],
  );
  const archiveLine = formatArchiveUpdated(archive?.computedAt ?? null);
  const [dismissed, setDismissed] = useState<Record<string, boolean>>(() => loadDismissed());
  const [breakTaken, setBreakTaken] = useState(false);

  const tiltKey = live.lastLossAt ? String(live.lastLossAt) : null;
  const showNudge = live.inTilt && tiltKey !== null && !dismissed[tiltKey] && !breakTaken;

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
          {archiveLine ?? 'Full-archive tilt figures not loaded yet'}
        </span>
      </div>

      {patternNote && (
        <p className="text-xs text-[#374151] leading-relaxed bg-[#FAF9F7] border border-[#EFEFEA] rounded-lg px-3 py-2.5">
          {patternNote}
        </p>
      )}

      {/* Live session watch — the session in progress, from recent games. */}
      <div className="rounded-lg border border-[#EFEFEA] bg-[#FAF9F7] p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-xs font-semibold text-[#14171A] flex items-center gap-1.5">
            <Activity size={13} />
            Live session watch
          </h3>
          {watch.session ? (
            <span className="text-[11px] font-mono text-[#6B7280] tabular-nums">
              {watch.session.games.length}{' '}
              {watch.session.games.length === 1 ? 'game' : 'games'} ·{' '}
              {new Date(watch.session.startedAtMs).toLocaleTimeString('en-IN', {
                hour: '2-digit',
                minute: '2-digit',
              })}
              {' – '}
              {new Date(watch.session.endedAtMs).toLocaleTimeString('en-IN', {
                hour: '2-digit',
                minute: '2-digit',
              })}
            </span>
          ) : (
            <span className="text-[11px] text-[#6B7280]">No games in the last 24 hours</span>
          )}
        </div>

        {!watch.session ? (
          <p className="text-xs text-[#6B7280] leading-relaxed">
            Nothing to watch yet — play a game and this spot will tell you whether
            you&apos;re rushing, running low on time, or should stop for the day.
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={
                  watch.verdict === 'stop'
                    ? 'inline-flex items-center rounded-full bg-[#FEE2E2] text-[#991B1B] px-2.5 py-0.5 text-xs font-semibold'
                    : watch.verdict === 'slow-down'
                      ? 'inline-flex items-center rounded-full bg-[#FEF3C7] text-[#92400E] px-2.5 py-0.5 text-xs font-semibold'
                      : 'inline-flex items-center rounded-full bg-[#DCFCE7] text-[#14532D] px-2.5 py-0.5 text-xs font-semibold'
                }
              >
                {watch.verdict === 'stop'
                  ? 'Stop for now'
                  : watch.verdict === 'slow-down'
                    ? 'Slow down'
                    : 'Keep playing'}
              </span>
              <span className="text-xs text-[#374151] tabular-nums">
                {watch.wins}W · {watch.losses}L · {watch.draws}D this session
              </span>
            </div>

            {watch.reasons.length > 0 && (
              <ul className="space-y-1 text-xs text-[#374151] leading-relaxed">
                {watch.reasons.map((reason) => (
                  <li key={reason} className="flex items-start gap-1.5">
                    <span aria-hidden="true">·</span>
                    <span>{reason}</span>
                  </li>
                ))}
              </ul>
            )}
            {watch.reasons.length === 0 && (
              <p className="text-xs text-[#374151] leading-relaxed">
                No rushing, time trouble or losing streak in this session so far.
              </p>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              <p className="text-xs text-[#374151] leading-relaxed tabular-nums">
                <span className="font-semibold text-[#14171A] flex items-center gap-1.5">
                  <Gauge size={13} /> Rushing
                </span>
                {watch.rushing.avgImpulsePerGame === null ? (
                  'No clock data in this session, so rushing can\u2019t be measured.'
                ) : (
                  <>
                    <strong>{watch.rushing.totalImpulseMoves}</strong> rushed moves
                    (&lt;5s, plenty of clock left) across{' '}
                    <strong>{watch.rushing.clockGames}</strong>{' '}
                    {watch.rushing.clockGames === 1 ? 'game' : 'games'} with clock data
                    {watch.rushing.worstGame
                      ? ` — most in one game: ${watch.rushing.worstGame.impulseMoves} vs ${watch.rushing.worstGame.opponent}`
                      : ''}
                    .
                  </>
                )}
              </p>
              <p className="text-xs text-[#374151] leading-relaxed tabular-nums">
                <span className="font-semibold text-[#14171A] flex items-center gap-1.5">
                  <Timer size={13} /> Time trouble
                </span>
                {watch.timeTrouble.gamesWithScramble === 0 &&
                watch.timeTrouble.totalTimePressureMoves === 0 ? (
                  'No game ended with very little time left.'
                ) : (
                  <>
                    <strong>{watch.timeTrouble.gamesWithScramble}</strong>{' '}
                    {watch.timeTrouble.gamesWithScramble === 1 ? 'game' : 'games'} ended
                    with very little time left
                    {watch.timeTrouble.totalTimePressureMoves > 0
                      ? `; ${watch.timeTrouble.totalTimePressureMoves} moves played under time pressure in total`
                      : ''}
                    .
                  </>
                )}
              </p>
            </div>

            <p className="text-xs text-[#374151] leading-relaxed tabular-nums">
              Blunders by game this session:{' '}
              {watch.blundersPerGame.map((n, i) => (
                <span key={watch.session?.games[i]?.gameId ?? i}>
                  {i > 0 ? ' · ' : ''}
                  game {i + 1}: <strong>{n}</strong>
                </span>
              ))}
              .
            </p>

            {watch.advice && (
              <p className="text-xs text-[#374151] leading-relaxed bg-white border border-[#EFEFEA] rounded-lg px-3 py-2">
                {watch.advice}
              </p>
            )}

            <p className="text-[11px] text-[#6B7280] leading-relaxed">
              {watch.hasMissingClockData &&
                'Some games in this session have no clock data, so the rushing figures cover only the games that do. '}
              Blunders by game are a description of today, not a pattern — the
              archive doesn&apos;t store a per-game-of-session pattern, so no claim
              like &ldquo;game 3 is worse&rdquo; can be made from your history.
            </p>
          </>
        )}
      </div>

      {showNudge && (
        <div
          role="alert"
          className="bg-[#FFFBEB] border border-[#FDE68A] rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex items-start gap-2 text-xs text-[#92400E]">
            <AlertTriangle size={15} className="shrink-0 mt-0.5" />
            <span className="leading-relaxed">
              <strong>Live session: {live.consecutiveLosses} losses in a row.</strong> Take a
              break before the next game — playing on tilt is how losing streaks get longer.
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

      {/* Archive tilt patterns — full archive, or an honest not-loaded state. */}
      {!pattern ? (
        <div className="rounded-lg border border-[#EFEFEA] bg-[#FAF9F7] px-3.5 py-3 text-xs text-[#6B7280] leading-relaxed">
          Full-archive tilt figures not loaded yet — blunders after a loss vs after a win, and
          late-night results, will appear here once the archive summary loads. The live-session
          streak above still works from your recent games.
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="rounded-lg border border-[#EFEFEA] bg-[#FAF9F7] p-3.5">
            <h3 className="text-xs font-semibold text-[#14171A] flex items-center gap-1.5">
              <TrendingDown size={13} />
              After a loss vs after a win
            </h3>
            <p className="mt-1.5 text-xs text-[#374151] leading-relaxed tabular-nums">
              {pattern.afterLossBlundersPerGame !== null ? (
                <>
                  <strong>{pattern.afterLossBlundersPerGame.toFixed(2)}</strong> blunders per
                  game after a loss
                </>
              ) : (
                'Blunders after a loss: not in the archive yet'
              )}
              {pattern.afterWinBlundersPerGame !== null && (
                <>
                  {' '}vs <strong>{pattern.afterWinBlundersPerGame.toFixed(2)}</strong> after a
                  win
                </>
              )}
              .
            </p>
          </div>
          <div className="rounded-lg border border-[#EFEFEA] bg-[#FAF9F7] p-3.5">
            <h3 className="text-xs font-semibold text-[#14171A] flex items-center gap-1.5">
              <Moon size={13} />
              Late night
            </h3>
            <p className="mt-1.5 text-xs text-[#374151] leading-relaxed tabular-nums">
              {pattern.lateNightWinRate !== null && pattern.lateNightGames !== null ? (
                <>
                  <strong>{pattern.lateNightWinRate}%</strong> win rate over{' '}
                  <strong>{pattern.lateNightGames}</strong>{' '}
                  {pattern.lateNightGames === 1 ? 'game' : 'games'}
                </>
              ) : (
                'Late-night results: not in the archive yet'
              )}
              {pattern.lateNightBlundersPerGame !== null && (
                <>
                  {' '}· <strong>{pattern.lateNightBlundersPerGame.toFixed(2)}</strong> blunders
                  per game
                </>
              )}
              .
            </p>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <h3 className="text-xs font-semibold text-[#14171A] flex items-center gap-1.5">
            <TrendingDown size={13} />
            Thrown wins ({thrownWins.length})
          </h3>
          <p className="text-[11px] text-[#6B7280]">From games on this device</p>
          {thrownWins.length === 0 ? (
            <p className="mt-1.5 text-xs text-[#6B7280] leading-relaxed">
              No game where you were winning and did not convert — good.
            </p>
          ) : (
            <ul className="mt-1.5 space-y-1.5 text-xs text-[#374151]">
              {thrownWins.slice(0, 3).map((g) => (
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
            Time-trouble losses ({timeTroubleLosses.length})
          </h3>
          <p className="text-[11px] text-[#6B7280]">From games on this device</p>
          {timeTroubleLosses.length === 0 ? (
            <p className="mt-1.5 text-xs text-[#6B7280] leading-relaxed">
              No losses with very little time left on the clock.
            </p>
          ) : (
            <ul className="mt-1.5 space-y-1.5 text-xs text-[#374151]">
              {timeTroubleLosses.slice(0, 3).map((g) => (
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
