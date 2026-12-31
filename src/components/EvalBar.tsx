import { MATE_CLAMP_CP } from '../services/engineWorker.ts';

/**
 * The one evaluation bar in the app, extracted from Review's inline
 * bar (GameReviewPanel) so the trainer drill reuses it instead of
 * growing a second, divergent one.
 *
 * Review renders it horizontal above the board; the repertoire trainer
 * renders it vertical to the left of the drill board. Both are fed
 * White-perspective numbers (`scoreWhiteCp` / `mateWhite`, the same
 * convention as `PositionEvalEntry`), so the bar and the numeric eval
 * chip can never disagree about the position.
 *
 * The fill is a win probability (logistic curve over centipawns),
 * clamped to 6–94% so a small edge stays visible, and a mate scores
 * 100/0. While `loading` is true the bar sits at a neutral 50%
 * instead of showing a stale value for a position the engine has
 * not finished evaluating.
 */

/** Minimal eval entry the bar understands (White perspective). */
export interface EvalBarEntry {
  scoreWhiteCp: number;
  mateWhite: number | null;
  isCheckmate?: boolean;
  isDraw?: boolean;
}

function clampCp(cp: number): number {
  return Math.max(-MATE_CLAMP_CP, Math.min(MATE_CLAMP_CP, Math.round(cp)));
}

export function winProbabilityFromCp(cp: number): number {
  const clamped = clampCp(cp);
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clamped)) - 1);
}

export function getWhiteBarPercent(entry: EvalBarEntry | null): number {
  if (!entry) return 50;
  if (entry.isCheckmate || (entry.mateWhite !== null && entry.mateWhite !== 0)) {
    return entry.scoreWhiteCp > 0 ? 100 : 0;
  }
  if (entry.isDraw) return 50;
  return Math.max(6, Math.min(94, winProbabilityFromCp(entry.scoreWhiteCp)));
}

export function formatEvalBarLabel(entry: EvalBarEntry | null): string {
  // No eval cached: never render a fake draw. '—' is the honest label
  // (the panel's title already says "No eval cached yet" in this case).
  if (!entry) return '—';
  if (entry.isCheckmate) return '#';
  if (entry.isDraw) return '0.00';
  if (entry.mateWhite !== null && entry.mateWhite !== 0) {
    return entry.mateWhite > 0 ? `+M${entry.mateWhite}` : `−M${Math.abs(entry.mateWhite)}`;
  }
  const cp = entry.scoreWhiteCp;
  if (Math.abs(cp) < 5) return '0.00';
  const pawns = (Math.abs(cp) / 100).toFixed(2);
  return cp > 0 ? `+${pawns}` : `−${pawns}`;
}

export interface EvalBarProps {
  /** White's score in centipawns (White perspective). Null = unknown. */
  scoreWhiteCp: number | null;
  /** Mate in N from White's perspective (positive = White mates). */
  mateWhite?: number | null;
  isCheckmate?: boolean;
  isDraw?: boolean;
  /** While true the bar shows a neutral 50% instead of a stale value. */
  loading?: boolean;
  orientation?: 'horizontal' | 'vertical';
  /** Vertical only: White's share sits at the bottom (the board's
      White side) when true, at the top when the board is flipped. */
  whiteAtBottom?: boolean;
  title?: string;
  className?: string;
}

export function EvalBar({
  scoreWhiteCp,
  mateWhite = null,
  isCheckmate = false,
  isDraw = false,
  loading = false,
  orientation = 'horizontal',
  whiteAtBottom = true,
  title,
  className,
}: EvalBarProps) {
  const entry: EvalBarEntry | null =
    loading || scoreWhiteCp === null
      ? null
      : { scoreWhiteCp, mateWhite, isCheckmate, isDraw };
  const whitePct = getWhiteBarPercent(entry);
  const barLabel = formatEvalBarLabel(entry);
  const whiteLeading = (entry?.scoreWhiteCp ?? 0) >= 0;

  if (orientation === 'vertical') {
    return (
      <div
        title={title}
        className={`relative h-full w-full rounded-md overflow-hidden bg-[#403D39] select-none ${className ?? ''}`}
      >
        <div
          className="absolute left-0 right-0 bg-white transition-[height] duration-300 ease-out"
          style={
            whiteAtBottom
              ? { bottom: 0, height: `${whitePct}%` }
              : { top: 0, height: `${whitePct}%` }
          }
        />
        <span className="sr-only">{loading ? 'Evaluating…' : barLabel}</span>
      </div>
    );
  }

  return (
    <div
      title={title}
      className={`relative h-6 w-full rounded-md overflow-hidden bg-[#403D39] select-none ${className ?? ''}`}
    >
      <div
        className="h-full bg-white transition-[width] duration-300 ease-out"
        style={{ width: `${whitePct}%` }}
      />
      <span
        className={`absolute top-1/2 -translate-y-1/2 font-mono font-bold text-xs tabular-nums leading-none ${
          whiteLeading ? 'left-2.5 text-[#262522]' : 'right-2.5 text-white'
        }`}
      >
        {barLabel}
      </span>
    </div>
  );
}
