/**
 * HomeworkTrackerCard — feature 2: homework that gets checked.
 *
 * The repertoire advisor's nextSteps ("Play 5 rapid games starting
 * 1. e4 e5 2. Nf3 Nc6 3. Bc4 this week") become tracked assignments.
 * The opening and first moves come from the advisor's structured data
 * (firstMoves), never parsed out of free text, and the app checks the
 * archive for games actually played in that line, as that colour, in
 * the right time control, since the assignment was set. Matched games
 * link out to the game on Chess.com.
 *
 * A step that cannot be matched reliably is shown as an untracked
 * suggestion, never with a fake count.
 */

import { useMemo, useState } from 'react';
import { BookOpen, ExternalLink } from 'lucide-react';
import { computeHomework } from '../services/planFeatures.ts';
import { dateKey } from '../services/weeklyCheckIn.ts';
import type { GameAnalysisResult, StoredGameHeader } from '../types/chess.ts';

interface HomeworkTrackerCardProps {
  archivedGames: StoredGameHeader[];
  games: GameAnalysisResult[];
}

export function HomeworkTrackerCard({ archivedGames, games }: HomeworkTrackerCardProps) {
  const today = dateKey(new Date());
  // Assignments are derived (and their set dates first recorded) on
  // render; the underlying data only changes when new games arrive.
  const [expanded, setExpanded] = useState<string | null>(null);
  const assignments = useMemo(
    () => computeHomework(archivedGames, games, today),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [archivedGames, games],
  );

  const tracked = assignments.filter((a) => a.tracked);
  const doneCount = tracked.filter((a) => a.progress >= a.target).length;

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
          <BookOpen size={14} className="text-[#5C6470]" aria-hidden="true" />
          Homework — checked against your games
        </h3>
        <span className="text-[11px] font-medium text-[#5C6470] tabular-nums">
          {doneCount}/{tracked.length} assignments done
        </span>
      </div>
      <p className="text-xs text-[#5C6470] leading-relaxed">
        Your coach&apos;s next steps, tracked for real: the app counts games you actually played in
        the assigned opening since the assignment was set — not games you say you played.
      </p>

      <ul className="divide-y divide-[#EFEFEA] border-t border-[#EFEFEA]">
        {assignments.map((a) => {
          const complete = a.tracked && a.progress >= a.target;
          const shown = Math.min(a.progress, a.target);
          const pct = a.tracked ? Math.round((shown / a.target) * 100) : 0;
          const isOpen = expanded === a.id;
          return (
            <li key={a.id} className="py-3 space-y-2">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-[#14171A]">
                    {a.openingName} <span className="text-[#6B7280] font-normal">({a.colour})</span>
                  </p>
                  <p className="mt-0.5 text-[11px] text-[#6B7280] leading-relaxed">
                    {a.nextStepText}
                  </p>
                  <p className="mt-0.5 font-mono text-[11px] text-[#374151]">{a.firstMoves}</p>
                </div>
                <span
                  className={`shrink-0 text-[11px] font-semibold tabular-nums px-2 py-0.5 rounded-full border ${
                    complete
                      ? 'text-[#15803D] bg-[#F0FDF4] border-[#BBF7D0]'
                      : 'text-[#374151] bg-[#FAF9F7] border-[#E5E5E0]'
                  }`}
                >
                  {a.tracked ? `${shown}/${a.target} games` : 'Untracked suggestion'}
                </span>
              </div>

              {a.tracked ? (
                <>
                  <div className="h-2 bg-[#EFEFEA] rounded-full overflow-hidden">
                    <div
                      className="h-full bg-[#14171A] origin-left transition-[transform] duration-200"
                      style={{ transform: `scaleX(${pct / 100})` }}
                    />
                  </div>
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-[#6B7280]">
                    <span>
                      Counting {a.timeClass ?? 'games'} since{' '}
                      {new Date(`${a.setDate}T00:00:00`).toLocaleDateString(undefined, {
                        month: 'short',
                        day: 'numeric',
                      })}
                    </span>
                    {a.matchedGames.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setExpanded(isOpen ? null : a.id)}
                        className="font-semibold text-[#14171A] underline hover:opacity-80 cursor-pointer"
                      >
                        {isOpen ? 'Hide games' : `See the ${a.matchedGames.length} game${a.matchedGames.length === 1 ? '' : 's'}`}
                      </button>
                    )}
                  </div>
                  {isOpen && (
                    <ul className="space-y-1.5 border-t border-[#EFEFEA] pt-2">
                      {a.matchedGames.map((g) => (
                        <li key={g.gameId} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <span className="text-[#1F2937]">
                            vs {g.opponent} · {g.date} ·{' '}
                            <span className="capitalize">{g.result}</span>
                          </span>
                          <a
                            href={g.url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 font-medium text-[#14171A] hover:underline"
                          >
                            Review on Chess.com
                            <ExternalLink size={11} aria-hidden="true" />
                          </a>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              ) : (
                <p className="text-[11px] text-[#6B7280] leading-relaxed">
                  This step has no first moves the app can match to games, so it is shown as a
                  suggestion only — no progress count is shown rather than a made-up one.
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
