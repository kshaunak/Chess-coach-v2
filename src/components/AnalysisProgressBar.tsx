import { Square } from 'lucide-react';
import type { AnalysisProgress } from '../types/chess.ts';

interface AnalysisProgressBarProps {
  progress: AnalysisProgress;
  onStop: () => void;
}

export function AnalysisProgressBar({ progress, onStop }: AnalysisProgressBarProps) {
  const isActive =
    progress.phase === 'fetching' ||
    progress.phase === 'initializing_engine' ||
    progress.phase === 'analyzing';

  if (!isActive && progress.phase !== 'cancelled') {
    return null;
  }

  const percent = Math.max(0, Math.min(100, Math.round(progress.percent)));

  return (
    <section
      aria-live="polite"
      className="bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5"
    >
      <div className="flex items-start sm:items-center justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <span className="text-[13px] font-semibold text-[#14171A]">
              {progress.phase === 'fetching'
                ? 'Fetching games'
                : progress.phase === 'initializing_engine'
                  ? 'Starting Stockfish engine'
                  : progress.phase === 'cancelled'
                    ? 'Analysis stopped'
                    : `Analyzing game ${progress.currentGameIndex} of ${progress.totalGames}`}
            </span>
            {progress.phase === 'analyzing' && progress.currentGameOpponent && (
              <span className="text-xs text-[#5C6470] truncate">
                vs {progress.currentGameOpponent}
              </span>
            )}
            {progress.cachedCount > 0 && (
              <span className="text-xs text-[#6B7280] tabular-nums">
                · {progress.cachedCount} cached
              </span>
            )}
          </div>
          <p className="mt-1 text-xs text-[#6B7280] truncate tabular-nums">
            {progress.message}
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <span className="font-mono text-xs font-medium text-[#14171A] tabular-nums">
            {percent}%
          </span>
          {isActive && (
            <button
              type="button"
              onClick={onStop}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#14171A] bg-[#F6F6F4] hover:bg-[#EAEAE5] border border-[#E5E5E0] rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Square size={11} className="fill-current" aria-hidden="true" />
              Stop
            </button>
          )}
        </div>
      </div>

      <div
        role="progressbar"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        className="mt-3 h-2 w-full bg-[#EFEFEA] rounded-full overflow-hidden"
      >
        <div
          className={`h-full rounded-full transition-[transform] duration-200 ease-out origin-left ${
            progress.phase === 'cancelled' ? 'bg-[#9CA3AF]' : 'bg-[#14171A]'
          }`}
          style={{
            transform: `scaleX(${Math.max(progress.phase === 'fetching' ? 0.04 : 0, percent / 100)})`,
          }}
        />
      </div>
    </section>
  );
}
