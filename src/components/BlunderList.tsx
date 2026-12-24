import { Search } from 'lucide-react';
import type { EvaluatedMove, IssueFilter, SortOption } from '../types/chess.ts';
import {
  classifyMoveNature,
  formatDropCp,
  formatMoveLabel,
  isMissedWin,
} from '../services/analysisService.ts';
import { MoveBadge } from './MoveBadge.tsx';
import { classifyFlaggedMoveChessCom, MOVE_CLASS_META } from '../utils/moveNotation.ts';

interface BlunderListProps {
  moves: EvaluatedMove[];
  totalUnfilteredCount: number;
  blunderCount: number;
  mistakeCount: number;
  missedWinCount: number;
  tacticalCount: number;
  positionalCount: number;
  selectedMoveId: string | null;
  filter: IssueFilter;
  sortBy: SortOption;
  searchQuery: string;
  gamesAnalyzed: number;
  isAnalyzing: boolean;
  onSelectMove: (move: EvaluatedMove) => void;
  onFilterChange: (filter: IssueFilter) => void;
  onSortChange: (sort: SortOption) => void;
  onSearchChange: (query: string) => void;
}

export function BlunderList({
  moves,
  totalUnfilteredCount,
  blunderCount,
  mistakeCount,
  missedWinCount,
  tacticalCount,
  positionalCount,
  selectedMoveId,
  filter,
  sortBy,
  searchQuery,
  gamesAnalyzed,
  isAnalyzing,
  onSelectMove,
  onFilterChange,
  onSortChange,
  onSearchChange,
}: BlunderListProps) {
  return (
    <section
      aria-label="Blunders and mistakes"
      className="bg-white border border-[#E5E5E0] rounded-xl overflow-hidden flex flex-col"
    >
      {/* Toolbar */}
      <div className="p-4 border-b border-[#E5E5E0] flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-[15px] font-semibold text-[#14171A] tracking-tight">
            Flagged moves
          </h2>

          {/* Interactive segmented filter tabs */}
          <div
            role="tablist"
            aria-label="Filter by move type"
            className="inline-flex flex-wrap items-center gap-0.5 p-0.5 bg-[#F1F1ED] rounded-lg"
          >
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'all'}
              onClick={() => onFilterChange('all')}
              className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 tabular-nums cursor-pointer ${
                filter === 'all'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-[#5C6470] hover:text-[#14171A]'
              }`}
            >
              All ({totalUnfilteredCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'blunder'}
              onClick={() => onFilterChange('blunder')}
              className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 tabular-nums cursor-pointer ${
                filter === 'blunder'
                  ? 'bg-white text-[#C81E1E] shadow-xs'
                  : 'text-[#5C6470] hover:text-[#14171A]'
              }`}
            >
              Blunders ({blunderCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'mistake'}
              onClick={() => onFilterChange('mistake')}
              className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 tabular-nums cursor-pointer ${
                filter === 'mistake'
                  ? 'bg-white text-[#B45309] shadow-xs'
                  : 'text-[#5C6470] hover:text-[#14171A]'
              }`}
            >
              Mistakes ({mistakeCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'missed_win'}
              onClick={() => onFilterChange('missed_win')}
              className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 tabular-nums cursor-pointer ${
                filter === 'missed_win'
                  ? 'bg-white text-[#B45309] shadow-xs'
                  : 'text-[#5C6470] hover:text-[#14171A]'
              }`}
            >
              Missed wins ({missedWinCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'tactical'}
              onClick={() => onFilterChange('tactical')}
              className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 tabular-nums cursor-pointer ${
                filter === 'tactical'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-[#5C6470] hover:text-[#14171A]'
              }`}
            >
              Tactical ({tacticalCount})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'positional'}
              onClick={() => onFilterChange('positional')}
              className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 tabular-nums cursor-pointer ${
                filter === 'positional'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-[#5C6470] hover:text-[#14171A]'
              }`}
            >
              Positional ({positionalCount})
            </button>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row gap-2.5">
          <div className="relative flex-1 min-w-0">
            <Search
              size={14}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[#808792]"
              aria-hidden="true"
            />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              placeholder="Filter by opponent or move..."
              aria-label="Filter flagged moves by opponent or move"
              className="w-full h-9 pl-8 pr-3 text-xs bg-[#F8F8F6] border border-[#E5E5E0] rounded-lg text-[#14171A] placeholder:text-[#808792] focus:bg-white focus:border-[#14171A] focus:outline-none transition-colors"
            />
          </div>
          <label className="sr-only" htmlFor="sort-moves-select">
            Sort moves
          </label>
          <select
            id="sort-moves-select"
            value={sortBy}
            onChange={(e) => onSortChange(e.target.value as SortOption)}
            className="h-9 px-3 text-xs font-medium bg-[#F8F8F6] border border-[#E5E5E0] rounded-lg text-[#14171A] focus:bg-white focus:border-[#14171A] focus:outline-none transition-colors cursor-pointer shrink-0"
          >
            <option value="drop_desc">Sort: Largest drop</option>
            <option value="date_desc">Sort: Newest game</option>
            <option value="move_asc">Sort: Earliest move</option>
          </select>
        </div>
      </div>

      {/* List body */}
      {moves.length === 0 ? (
        <div className="px-6 py-14 text-center">
          {isAnalyzing ? (
            <>
              <p className="text-sm font-medium text-[#14171A]">
                Scanning your moves with Stockfish...
              </p>
              <p className="mt-1.5 text-xs text-[#6B7280] max-w-sm mx-auto">
                Mistakes and blunders will appear here as each position finishes at depth 12.
              </p>
            </>
          ) : gamesAnalyzed === 0 ? (
            <>
              <p className="text-sm font-medium text-[#14171A]">
                No games analyzed yet
              </p>
              <p className="mt-1.5 text-xs text-[#6B7280] max-w-sm mx-auto">
                Enter your Chess.com username above and click Analyze games to find your mistakes and blunders.
              </p>
            </>
          ) : totalUnfilteredCount === 0 ? (
            <>
              <p className="text-sm font-medium text-[#14171A]">
                No blunders or mistakes found
              </p>
              <p className="mt-1.5 text-xs text-[#6B7280] max-w-sm mx-auto">
                None of your evaluated moves dropped 150 centipawns or more across {gamesAnalyzed}{' '}
                {gamesAnalyzed === 1 ? 'game' : 'games'}.
              </p>
            </>
          ) : (
            <>
              <p className="text-sm font-medium text-[#14171A]">
                No moves match your filter
              </p>
              <p className="mt-1.5 text-xs text-[#6B7280]">
                Adjust the severity filter or search query to see flagged moves.
              </p>
            </>
          )}
        </div>
      ) : (
        <>
        <div className="overflow-x-auto hidden md:block">
          <table className="w-full text-left border-collapse min-w-[600px]">
            <thead>
              <tr className="border-b border-[#E5E5E0] bg-[#FAF9F7] text-[11px] font-medium text-[#5C6470]">
                <th className="py-2.5 pl-4 pr-3">Type</th>
                <th className="py-2.5 px-3">Date &amp; opponent</th>
                <th className="py-2.5 px-3">Move</th>
                <th className="py-2.5 px-3">Played</th>
                <th className="py-2.5 px-3">Best</th>
                <th className="py-2.5 pl-3 pr-4 text-right">Eval drop</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EFEFEA] text-[13px]">
              {moves.map((move) => {
                const isSelected = move.id === selectedMoveId;
                const isBlunder = move.classification === 'blunder';

                return (
                  <tr
                    key={move.id}
                    onClick={() => onSelectMove(move)}
                    tabIndex={0}
                    role="button"
                    aria-pressed={isSelected}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectMove(move);
                      }
                    }}
                    className={`cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#14171A] ${
                      isSelected
                        ? 'bg-[#EEF2F6]'
                        : 'hover:bg-[#FAF9F7]'
                    }`}
                  >
                    <td className="py-3 pl-4 pr-3 whitespace-nowrap">
                      {(() => {
                        const ccClass = classifyFlaggedMoveChessCom(move);
                        const ccMeta = MOVE_CLASS_META[ccClass];
                        return (
                          <>
                            <div className="flex items-center gap-2">
                              <MoveBadge classification={ccClass} size="xs" />
                              <span
                                className="text-xs font-semibold"
                                style={{ color: ccMeta.bgHex === '#F7C631' ? '#854D0E' : ccMeta.bgHex }}
                              >
                                {ccMeta.label}
                              </span>
                            </div>
                            <div className="text-[11px] text-[#6B7280] mt-0.5 flex items-center gap-1.5 pl-6">
                              <span className="capitalize">{classifyMoveNature(move)}</span>
                              {isMissedWin(move) && ccClass !== 'miss' && (
                                <span className="text-[#9F1239] font-medium">· Missed win</span>
                              )}
                            </div>
                          </>
                        );
                      })()}
                    </td>

                    <td className="py-3 px-3 min-w-[170px]">
                      <div className="font-medium text-[#14171A] truncate max-w-[200px]">
                        vs {move.opponent}
                      </div>
                      <div className="text-[11px] text-[#6B7280] flex items-center gap-1.5 mt-0.5 tabular-nums whitespace-nowrap">
                        <span>{move.gameDate}</span>
                        <span aria-hidden="true">·</span>
                        <span>{move.playerColor === 'white' ? 'White' : 'Black'}</span>
                        <span aria-hidden="true">·</span>
                        <span className="capitalize">{move.timeClass}</span>
                      </div>
                    </td>

                    <td className="py-3 px-3 font-mono text-xs text-[#4B5563] tabular-nums whitespace-nowrap">
                      {move.playerColor === 'white' ? `${move.moveNumber}.` : `${move.moveNumber}...`}
                    </td>

                    <td className="py-3 px-3 whitespace-nowrap">
                      <span
                        className={`font-mono text-xs font-semibold ${
                          isBlunder ? 'text-[#C81E1E]' : 'text-[#B45309]'
                        }`}
                      >
                        {formatMoveLabel(move.moveNumber, move.playerColor, move.playedMoveSan).replace(/^\d+\.+\s*/, '')}
                      </span>
                    </td>

                    <td className="py-3 px-3 whitespace-nowrap">
                      <span className="font-mono text-xs font-semibold text-[#15803D]">
                        {move.bestMoveSan}
                      </span>
                    </td>

                    <td className="py-3 pl-3 pr-4 text-right whitespace-nowrap">
                      <div className="font-mono text-xs font-semibold text-[#14171A] tabular-nums">
                        {formatDropCp(move.evalDrop)}
                      </div>
                      <div className="font-mono text-[11px] text-[#6B7280] tabular-nums">
                        {move.evalDrop} cp
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        {/* Mobile card list: the desktop table is min-w-[600px] inside a
            horizontal scroll, so on a phone the Played / Best / Eval-drop
            columns sat off-screen behind a scroll nobody discovers. These
            stacked cards show the same move — type, opponent + date, move
            number + played SAN, best SAN, eval drop — with no horizontal
            scroll. Same `moves` array, same selection handler, same filter
            / search / sort; the desktop table above is unchanged. */}
        <div className="md:hidden divide-y divide-[#EFEFEA]">
          {moves.map((move) => {
            const isSelected = move.id === selectedMoveId;
            const isBlunder = move.classification === 'blunder';
            const ccClass = classifyFlaggedMoveChessCom(move);
            const ccMeta = MOVE_CLASS_META[ccClass];
            return (
              <div
                key={move.id}
                onClick={() => onSelectMove(move)}
                tabIndex={0}
                role="button"
                aria-pressed={isSelected}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectMove(move);
                  }
                }}
                className={`px-4 py-3 cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#14171A] ${
                  isSelected ? 'bg-[#EEF2F6]' : 'active:bg-[#FAF9F7]'
                }`}
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <MoveBadge classification={ccClass} size="xs" />
                    <span
                      className="text-xs font-semibold"
                      style={{ color: ccMeta.bgHex === '#F7C631' ? '#854D0E' : ccMeta.bgHex }}
                    >
                      {ccMeta.label}
                    </span>
                    <span className="text-[11px] text-[#6B7280] capitalize">
                      {classifyMoveNature(move)}
                    </span>
                    {isMissedWin(move) && ccClass !== 'miss' && (
                      <span className="text-[11px] text-[#9F1239] font-medium">
                        · Missed win
                      </span>
                    )}
                  </div>
                  <div className="shrink-0 text-right">
                    <div className="font-mono text-xs font-semibold text-[#14171A] tabular-nums">
                      {formatDropCp(move.evalDrop)}
                    </div>
                    <div className="font-mono text-[11px] text-[#6B7280] tabular-nums">
                      {move.evalDrop} cp
                    </div>
                  </div>
                </div>

                <div className="mt-1.5 truncate text-[13px] font-medium text-[#14171A]">
                  vs {move.opponent}
                </div>
                <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-[#6B7280] tabular-nums">
                  <span>{move.gameDate || 'Date unknown'}</span>
                  <span aria-hidden="true">·</span>
                  <span>{move.playerColor === 'white' ? 'White' : 'Black'}</span>
                  <span aria-hidden="true">·</span>
                  <span className="capitalize">{move.timeClass}</span>
                </div>

                <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-xs">
                  <span>
                    Played{' '}
                    <span
                      className={`font-semibold ${
                        isBlunder ? 'text-[#C81E1E]' : 'text-[#B45309]'
                      }`}
                    >
                      {formatMoveLabel(move.moveNumber, move.playerColor, move.playedMoveSan)}
                    </span>
                  </span>
                  <span>
                    Best{' '}
                    <span className="font-semibold text-[#15803D]">
                      {move.bestMoveSan || '—'}
                    </span>
                  </span>
                </div>
              </div>
            );
          })}
        </div>
        </>
      )}
    </section>
  );
}
