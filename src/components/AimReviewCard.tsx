/**
 * AimReviewCard — feature 4: monthly review of the rating aim vs
 * actual progress.
 *
 * Compares the current rating (full archive when available, else the
 * latest snapshot) with the earliest snapshot rating for the same
 * time class. Three verdicts, all grounded in that delta:
 *
 *   - Rating up 20+ points → suggest moving the aim up.
 *   - Flat (±10) for 30+ days → plateaued: change the method, not
 *     the effort — work the focus leak or the neglected training area.
 *   - Otherwise → on track, keep the method.
 *
 * With fewer than 14 days of snapshot history there is no honest
 * review to give, so the card says so instead of judging a week of
 * noise.
 */

import { ArrowRight, Target, TrendingUp } from 'lucide-react';
import type { AimReview } from '../services/planFeatures.ts';

interface AimReviewCardProps {
  review: AimReview;
}

export function AimReviewCard({ review }: AimReviewCardProps) {
  const verdictLabel =
    review.verdict === 'raise-aim'
      ? 'Raise the aim'
      : review.verdict === 'plateau'
        ? 'Plateaued — change the method'
        : review.verdict === 'on-track'
          ? 'On track'
          : null;

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
          <Target size={14} className="text-[#5C6470]" aria-hidden="true" />
          Aim review
        </h3>
        {review.state === 'ready' && review.baselineDate && (
          <span className="text-[11px] text-[#6B7280] tabular-nums">
            Since {new Date(`${review.baselineDate}T00:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}
          </span>
        )}
      </div>

      {review.state === 'not-enough-history' ? (
        <p className="text-xs text-[#6B7280] leading-relaxed">{review.suggestion}</p>
      ) : (
        <>
          <p className="text-sm text-[#1F2937] flex flex-wrap items-center gap-1.5">
            <span className="font-mono font-semibold text-[#14171A] tabular-nums">
              {review.baselineRating}
            </span>
            <ArrowRight size={14} className="text-[#6B7280]" aria-hidden="true" />
            <span className="font-mono font-semibold text-[#14171A] tabular-nums">
              {review.currentRating}
            </span>
            <span
              className={`font-mono tabular-nums ${
                (review.delta ?? 0) >= 0 ? 'text-[#15803D]' : 'text-[#C81E1E]'
              }`}
            >
              ({(review.delta ?? 0) >= 0 ? '+' : ''}
              {review.delta})
            </span>
            <span className="text-xs text-[#6B7280]">
              {review.timeClass} · {review.spanDays} days
            </span>
          </p>

          {review.aimRating !== null && (
            <p className="text-xs text-[#374151]">
              Current aim: <span className="font-mono font-semibold tabular-nums">{review.aimRating}</span>
              {review.currentRating !== null && (
                <span className="text-[#6B7280]">
                  {' '}· {Math.max(0, review.aimRating - review.currentRating)} points to go
                </span>
              )}
            </p>
          )}
          {review.trendPerMonth !== null && (
            <p className="text-xs text-[#6B7280] flex items-center gap-1">
              <TrendingUp size={12} aria-hidden="true" />
              Full-archive trend: {review.trendPerMonth >= 0 ? '+' : ''}
              {review.trendPerMonth} points/month
            </p>
          )}

          {verdictLabel && (
            <p className="text-xs font-semibold text-[#14171A]">{verdictLabel}</p>
          )}
          <p className="text-xs text-[#374151] leading-relaxed">{review.suggestion}</p>
        </>
      )}
      <p className="text-[11px] text-[#6B7280] leading-relaxed">
        This is a planning judgement from your own rating history, not a guarantee. The aim
        itself is set by the full-archive profile (see Rating aim above); this review only
        says whether the progress behind it still supports it.
      </p>
    </section>
  );
}
