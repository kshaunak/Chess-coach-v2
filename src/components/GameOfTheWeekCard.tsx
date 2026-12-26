import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import { AlertCircle, ChevronLeft, ChevronRight, ExternalLink, Loader2, MessageSquare } from 'lucide-react';
import type { EvaluatedMove, GameAnalysisResult, PlayerColor } from '../types/chess.ts';
import { pickGameOfTheWeek } from '../services/gameOfTheWeek.ts';
import { enrichCloudFlaggedMove } from '../utils/cloudMovePosition.ts';
import { StockfishEngineWorker, pvUciToSan } from '../services/engineWorker.ts';
import { formatDropCp, formatEvalCp, formatMoveLabel } from '../services/analysisService.ts';
import { classifyFlaggedMoveChessCom } from '../utils/moveNotation.ts';
import { MoveBadge } from './MoveBadge.tsx';

interface GameOfTheWeekCardProps {
  games: GameAnalysisResult[];
  /** Ask the coach about a position (CoachTab wires this to its chat). */
  onAskPosition?: (fen: string, question: string) => void;
}

interface LineStep {
  san: string;
  from: string;
  to: string;
  fenBefore: string;
  fenAfter: string;
  moveNumber: number;
  color: PlayerColor;
}

/** Step through a UCI line from a starting FEN (same shape as BoardInspector's, local copy). */
function buildLineSteps(startFen: string, pvUci: string[], limit = 6): LineStep[] {
  const steps: LineStep[] = [];
  if (!pvUci || pvUci.length === 0) return steps;
  try {
    const chess = new Chess(startFen);
    const count = Math.min(limit, pvUci.length);
    for (let i = 0; i < count; i++) {
      const uci = pvUci[i];
      if (!uci || uci.length < 4) break;
      const fenBefore = chess.fen();
      const moveNumber = chess.moveNumber();
      const color: PlayerColor = chess.turn() === 'w' ? 'white' : 'black';
      const executed = chess.move({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        promotion: uci.length > 4 ? uci[4] : undefined,
      });
      if (!executed) break;
      steps.push({
        san: executed.san,
        from: executed.from,
        to: executed.to,
        fenBefore,
        fenAfter: chess.fen(),
        moveNumber,
        color,
      });
    }
  } catch {
    return steps;
  }
  return steps;
}

function formatGameDate(endTimeSec: number): string {
  if (!endTimeSec || !Number.isFinite(endTimeSec)) return 'date unknown';
  return new Date(endTimeSec * 1000).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

export function GameOfTheWeekCard({ games, onAskPosition }: GameOfTheWeekCardProps) {
  const pick = useMemo(() => pickGameOfTheWeek(games), [games]);
  const [selectedMoveId, setSelectedMoveId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'before' | 'after' | 'best_line'>('before');
  const [lineStepIndex, setLineStepIndex] = useState(0);

  const selectedMove: EvaluatedMove | null = useMemo(() => {
    if (!pick) return null;
    if (selectedMoveId) {
      return pick.keyMoves.find((m) => m.id === selectedMoveId) ?? pick.keyMoves[0] ?? null;
    }
    return pick.keyMoves[0] ?? null;
  }, [pick, selectedMoveId]);

  // Cloud-loaded flagged moves carry no position: rebuild it from the
  // game's PGN plus the engine's best move, exactly like BoardInspector.
  // The board below never falls back to the starting position.
  const engineRef = useRef<StockfishEngineWorker | null>(null);
  useEffect(() => {
    return () => {
      engineRef.current?.terminate();
      engineRef.current = null;
    };
  }, []);
  const getEngine = useCallback(() => {
    if (!engineRef.current) engineRef.current = new StockfishEngineWorker();
    return engineRef.current;
  }, []);

  const [enrichedMove, setEnrichedMove] = useState<EvaluatedMove | null>(null);
  const [movePositionLoading, setMovePositionLoading] = useState(false);
  const [movePositionError, setMovePositionError] = useState<string | null>(null);

  useEffect(() => {
    setViewMode('before');
    setLineStepIndex(0);
    if (!selectedMove || selectedMove.fenBefore) {
      setEnrichedMove(null);
      setMovePositionLoading(false);
      setMovePositionError(null);
      return;
    }
    let cancelled = false;
    setMovePositionLoading(true);
    setMovePositionError(null);
    void (async () => {
      try {
        const ready = await enrichCloudFlaggedMove(selectedMove, (fen, depth) =>
          getEngine().evaluatePosition(fen, depth),
        );
        if (cancelled) return;
        setEnrichedMove(ready);
      } catch (err) {
        if (cancelled) return;
        setMovePositionError(
          err instanceof Error ? err.message : 'Could not load this position.',
        );
      } finally {
        if (!cancelled) setMovePositionLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedMove, getEngine]);

  const displayMove = selectedMove?.fenBefore ? selectedMove : enrichedMove;

  const bestLineSteps = useMemo(() => {
    if (!displayMove?.fenBefore) return [];
    const uciList =
      displayMove.pvUci?.length > 0 ? displayMove.pvUci : [displayMove.bestMoveUci];
    return buildLineSteps(displayMove.fenBefore, uciList, 6);
  }, [displayMove]);

  const pvSanMoves = useMemo(() => {
    if (!displayMove) return [];
    if (Array.isArray(displayMove.pvSan) && displayMove.pvSan.length > 0) {
      return displayMove.pvSan.slice(0, 4);
    }
    return pvUciToSan(displayMove.fenBefore, displayMove.pvUci, 4);
  }, [displayMove]);

  const position = useMemo(() => {
    if (!displayMove) return null;
    if (viewMode === 'before') return displayMove.fenBefore ?? null;
    if (viewMode === 'after') return displayMove.fenAfter ?? null;
    if (bestLineSteps.length === 0) return displayMove.fenBefore ?? null;
    if (lineStepIndex <= 0) return bestLineSteps[0].fenBefore;
    const clamped = Math.min(bestLineSteps.length - 1, lineStepIndex - 1);
    return bestLineSteps[clamped].fenAfter;
  }, [bestLineSteps, displayMove, lineStepIndex, viewMode]);

  const arrows = useMemo(() => {
    if (!displayMove) return [];
    if (viewMode === 'best_line') {
      if (bestLineSteps.length === 0) return [];
      const idx = Math.min(bestLineSteps.length - 1, Math.max(0, lineStepIndex));
      if (lineStepIndex >= bestLineSteps.length) return [];
      const step = bestLineSteps[idx];
      return [
        {
          startSquare: step.from,
          endSquare: step.to,
          color: step.color === displayMove.playerColor ? '#16A34A' : '#2563EB',
        },
      ];
    }
    if (viewMode === 'after') return [];
    const isBlunder = displayMove.classification === 'blunder';
    const list = [
      { startSquare: displayMove.bestFrom, endSquare: displayMove.bestTo, color: '#16A34A' },
      {
        startSquare: displayMove.playedFrom,
        endSquare: displayMove.playedTo,
        color: isBlunder ? '#DC2626' : '#D97706',
      },
    ];
    return list.filter(
      (a) =>
        typeof a.startSquare === 'string' &&
        a.startSquare.length >= 2 &&
        typeof a.endSquare === 'string' &&
        a.endSquare.length >= 2,
    );
  }, [bestLineSteps, displayMove, lineStepIndex, viewMode]);

  const squareStyles = useMemo(() => {
    if (!displayMove || viewMode !== 'before') return {};
    const styles: Record<string, { backgroundColor: string }> = {};
    if (displayMove.bestTo) styles[displayMove.bestTo] = { backgroundColor: 'rgba(22, 163, 74, 0.22)' };
    if (displayMove.playedFrom) {
      styles[displayMove.playedFrom] = {
        backgroundColor:
          displayMove.classification === 'blunder'
            ? 'rgba(220, 38, 38, 0.22)'
            : 'rgba(217, 119, 6, 0.22)',
      };
    }
    if (displayMove.playedTo) {
      styles[displayMove.playedTo] = {
        backgroundColor:
          displayMove.classification === 'blunder'
            ? 'rgba(220, 38, 38, 0.22)'
            : 'rgba(217, 119, 6, 0.22)',
      };
    }
    return styles;
  }, [displayMove, viewMode]);

  if (!pick) {
    return (
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5">
        <h3 className="text-sm font-semibold text-[#14171A]">Game of the week</h3>
        <p className="mt-1 text-xs text-[#6B7280] leading-relaxed">
          {games.length === 0
            ? 'No analysed games on this device yet — the coach will pick your most instructive loss once games are analysed.'
            : 'No loss with flagged moves in the last 30 days — nothing to dissect this week.'}
        </p>
      </section>
    );
  }

  const game = pick.game;
  const orientation: PlayerColor = game.playerColor;

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-[#14171A]">Game of the week</h3>
        <p className="mt-0.5 text-xs text-[#6B7280] leading-relaxed">{pick.windowLabel}.</p>
        <p className="mt-1.5 text-[13px] leading-relaxed text-[#1F2937]">{pick.verdict}</p>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#5C6470] border-y border-[#EFEFEA] py-2.5">
        <span className="tabular-nums">
          vs <span className="font-medium text-[#14171A]">{game.opponent}</span> ({game.opponentRating})
          {' · '}
          {formatGameDate(game.endTime)}
          {' · '}
          {game.timeClass} · {game.opening || 'unknown opening'}
        </span>
        {game.url && (
          <a
            href={game.url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 font-medium text-[#5C6470] hover:text-[#14171A] hover:underline whitespace-nowrap"
          >
            Chess.com
            <ExternalLink size={12} aria-hidden="true" />
          </a>
        )}
      </div>

      {/* Key flagged moves — "Show the fix" opens the board below on that move's best line. */}
      <div className="space-y-2">
        {pick.keyMoves.map((move) => {
          const isSelected = selectedMove?.id === move.id;
          return (
            <div
              key={move.id}
              className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2.5 ${
                isSelected ? 'border-[#14171A]/40 bg-[#FAF9F7]' : 'border-[#EFEFEA]'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <MoveBadge
                  classification={classifyFlaggedMoveChessCom(move)}
                  size="sm"
                  showLabel
                />
                <span className="text-xs font-mono font-medium text-[#14171A] tabular-nums truncate">
                  {formatMoveLabel(move.moveNumber, move.playerColor, move.playedMoveSan)}
                </span>
                <span className="text-xs text-[#6B7280] tabular-nums">
                  drop {formatDropCp(move.evalDrop)}
                  {move.bestMoveSan ? ` · best ${move.bestMoveSan}` : ''}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSelectedMoveId(move.id);
                  setViewMode('best_line');
                  setLineStepIndex(0);
                }}
                className="h-8 px-3 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer shrink-0"
              >
                Show the fix
              </button>
            </div>
          );
        })}
      </div>

      {/* Board for the selected move */}
      {selectedMove && (
        <div className="border border-[#E5E5E0] rounded-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-[#E5E5E0] flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <MoveBadge
                classification={classifyFlaggedMoveChessCom(selectedMove)}
                size="sm"
                showLabel
              />
              <span className="text-xs font-mono font-medium text-[#14171A] tabular-nums truncate">
                {formatMoveLabel(
                  selectedMove.moveNumber,
                  selectedMove.playerColor,
                  selectedMove.playedMoveSan,
                )}
              </span>
            </div>
            <div
              role="group"
              aria-label="Position moment"
              className="inline-flex flex-wrap items-center p-0.5 bg-[#F1F1ED] rounded-lg"
            >
              {(
                [
                  ['before', 'Before'],
                  ['after', 'After'],
                  ['best_line', 'Best line'],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => {
                    setViewMode(mode);
                    setLineStepIndex(0);
                  }}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                    viewMode === mode
                      ? 'bg-white text-[#14171A] shadow-xs'
                      : 'text-[#5C6470] hover:text-[#14171A]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="p-4 bg-[#FAF9F7]">
            {movePositionLoading ? (
              <div className="w-full max-w-[440px] mx-auto aspect-square rounded-md border border-[#D6CFC2] bg-white flex flex-col items-center justify-center gap-2 text-center px-6">
                <Loader2 size={20} className="animate-spin text-[#5C6470]" />
                <p className="text-sm font-medium text-[#14171A]">Loading position…</p>
                <p className="text-xs text-[#6B7280]">Rebuilding this move from your game.</p>
              </div>
            ) : position === null ? (
              <div
                role="alert"
                className="w-full max-w-[440px] mx-auto aspect-square rounded-md border border-[#D6CFC2] bg-white flex flex-col items-center justify-center gap-2 text-center px-6"
              >
                <AlertCircle size={20} className="text-[#C81E1E]" />
                <p className="text-sm font-medium text-[#14171A]">Position unavailable</p>
                <p className="text-xs text-[#6B7280] leading-relaxed">
                  {movePositionError ??
                    'This move has no stored position and it could not be rebuilt from the game record.'}
                </p>
              </div>
            ) : (
              <div className="w-full max-w-[440px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
                <Chessboard
                  options={{
                    id: 'game-of-the-week-board',
                    position,
                    boardOrientation: orientation,
                    allowDragging: false,
                    allowDrawingArrows: true,
                    clearArrowsOnPositionChange: true,
                    arrows,
                    squareStyles,
                    darkSquareStyle: { backgroundColor: '#B58863' },
                    lightSquareStyle: { backgroundColor: '#F0D9B5' },
                    showNotation: true,
                    animationDurationInMs: 180,
                  }}
                />
              </div>
            )}
          </div>

          {displayMove && (
            <div className="p-4 border-t border-[#E5E5E0] space-y-3">
              {viewMode === 'best_line' && bestLineSteps.length > 0 && (
                <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] p-2.5 space-y-2">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-semibold text-[#14171A]">Best line playback</span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => setLineStepIndex((i) => Math.max(0, i - 1))}
                        disabled={lineStepIndex <= 0}
                        aria-label="Step line back"
                        className="h-6 w-6 inline-flex items-center justify-center rounded border border-[#D1D5DB] bg-white text-[#14171A] disabled:opacity-35 cursor-pointer"
                      >
                        <ChevronLeft size={13} />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setLineStepIndex((i) => Math.min(bestLineSteps.length, i + 1))
                        }
                        disabled={lineStepIndex >= bestLineSteps.length}
                        aria-label="Step line forward"
                        className="h-6 w-6 inline-flex items-center justify-center rounded border border-[#D1D5DB] bg-white text-[#14171A] disabled:opacity-35 cursor-pointer"
                      >
                        <ChevronRight size={13} />
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {bestLineSteps.map((step, idx) => {
                      const isActive = lineStepIndex === idx + 1;
                      const isNext = lineStepIndex === idx;
                      const prefix =
                        step.color === 'white'
                          ? `${step.moveNumber}. `
                          : idx === 0
                            ? `${step.moveNumber}... `
                            : '';
                      return (
                        <button
                          key={`${step.moveNumber}_${step.color}_${step.san}_${idx}`}
                          type="button"
                          onClick={() => setLineStepIndex(idx + 1)}
                          className={`px-2 py-0.5 rounded text-[11px] font-mono cursor-pointer transition-colors ${
                            isActive
                              ? 'bg-[#14171A] text-white font-semibold'
                              : isNext
                                ? 'bg-white border border-[#14171A]/40 text-[#14171A] font-medium'
                                : 'bg-white border border-[#E5E5E0] text-[#4B5563] hover:bg-[#EFEFEA]'
                          }`}
                        >
                          {prefix}
                          {step.san}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-3 gap-3 text-xs">
                <div>
                  <div className="text-[11px] font-medium text-[#6B7280]">My move</div>
                  <div
                    className={`mt-1 font-mono text-sm font-semibold ${
                      displayMove.classification === 'blunder'
                        ? 'text-[#C81E1E]'
                        : 'text-[#B45309]'
                    }`}
                  >
                    {displayMove.playedMoveSan}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] font-medium text-[#6B7280]">Engine best</div>
                  <div className="mt-1 font-mono text-sm font-semibold text-[#15803D]">
                    {displayMove.bestMoveSan ?? '—'}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[11px] font-medium text-[#6B7280]">Eval drop</div>
                  <div className="mt-1 font-mono text-sm font-semibold text-[#14171A] tabular-nums">
                    {formatDropCp(displayMove.evalDrop)}
                  </div>
                </div>
              </div>

              <div className="space-y-1.5 text-xs text-[#4B5563]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[#6B7280]">Eval (my perspective)</span>
                  <span className="font-mono font-medium text-[#14171A] tabular-nums">
                    {formatEvalCp(displayMove.evalBeforeCp)} → {formatEvalCp(displayMove.evalAfterCp)}
                  </span>
                </div>
                {pvSanMoves.length > 0 && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[#6B7280]">Best line (PV)</span>
                    <button
                      type="button"
                      onClick={() => {
                        setViewMode('best_line');
                        setLineStepIndex(0);
                      }}
                      className="font-mono text-[#14171A] hover:underline truncate max-w-[220px] cursor-pointer"
                      title={`Click to step through: ${pvSanMoves.join(' ')}`}
                    >
                      {pvSanMoves.join(' ')}
                    </button>
                  </div>
                )}
              </div>

              {onAskPosition && position && (
                <div className="pt-2 border-t border-[#EFEFEA]">
                  <button
                    type="button"
                    onClick={() =>
                      onAskPosition(
                        position,
                        `Why was ${displayMove.playedMoveSan} a ${displayMove.classification} here, and what should I have played instead?`,
                      )
                    }
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-[#14171A] hover:underline cursor-pointer"
                  >
                    <MessageSquare size={12} aria-hidden="true" />
                    Ask the coach about this position
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
