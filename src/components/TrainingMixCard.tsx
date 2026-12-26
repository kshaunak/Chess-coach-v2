/**
 * TrainingMixCard — feature 3: training-mix balance.
 *
 * Counts what the app can actually observe over the last 7 days:
 * tactics & drills (puzzle attempts + blunder drills in the training
 * log, cross-checked with puzzle attempts), openings (lessons and
 * study tasks in the log), and play (games in the archive). Endgames
 * are shown as "not tracked yet" — nothing in the app records
 * endgame drill sessions separately, so there is no number to show
 * and none is invented.
 *
 * The least-trained tracked area is named as the neglected area; the
 * daily session card works it first. When there is no activity at
 * all in the window, the card says so instead of naming a neglect
 * it cannot support.
 */

import { Scale } from 'lucide-react';
import type { TrainingMix } from '../services/planFeatures.ts';

interface TrainingMixCardProps {
  mix: TrainingMix;
}

export function TrainingMixCard({ mix }: TrainingMixCardProps) {
  const neglected = mix.buckets.find((b) => b.area === mix.neglected);
  const maxCount = Math.max(0, ...mix.buckets.map((b) => b.count ?? 0));

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
          <Scale size={14} className="text-[#5C6470]" aria-hidden="true" />
          Training mix
        </h3>
        <span className="text-[11px] text-[#6B7280] tabular-nums">{mix.windowLabel}</span>
      </div>

      {!mix.hasAnyData ? (
        <p className="text-xs text-[#6B7280] leading-relaxed">
          No training recorded in the last 7 days — no games played, no puzzles, no lessons.
          Do one session and this card will show where your time is actually going.
        </p>
      ) : (
        <>
          <ul className="space-y-2.5">
            {mix.buckets.map((b) => {
              const isNeglected = b.area === mix.neglected;
              return (
                <li key={b.area} className="space-y-1">
                  <div className="flex items-baseline justify-between gap-2 text-xs">
                    <span className="font-medium text-[#14171A]">
                      {b.label}
                      {isNeglected && (
                        <span className="ml-2 px-1.5 py-0.5 text-[10px] font-semibold rounded bg-[#FFFBEB] text-[#92400E] border border-[#FDE68A]">
                          Neglected — work this first
                        </span>
                      )}
                    </span>
                    <span className="font-mono tabular-nums text-[#374151]">
                      {b.count === null ? 'Not tracked yet' : `${b.count} ${b.count === 1 ? 'session' : 'sessions'}`}
                    </span>
                  </div>
                  {b.count !== null && (
                    <div className="h-2 bg-[#EFEFEA] rounded-full overflow-hidden">
                      <div
                        className={`h-full origin-left transition-[transform] duration-200 ${
                          isNeglected ? 'bg-[#B45309]' : 'bg-[#14171A]'
                        }`}
                        style={{ transform: `scaleX(${maxCount > 0 ? b.count / maxCount : 0})` }}
                      />
                    </div>
                  )}
                  <p className="text-[11px] text-[#6B7280] leading-relaxed">{b.detail}</p>
                </li>
              );
            })}
          </ul>
          {neglected && (
            <p className="text-xs text-[#1F2937] bg-[#FAF9F7] border border-[#EFEFEA] rounded-lg px-3 py-2">
              <span className="font-semibold">Coach&apos;s take: </span>
              {neglected.label} is your least-trained area this week. Today&apos;s session starts
              there — one short block beats skipping it again.
            </p>
          )}
        </>
      )}
    </section>
  );
}
