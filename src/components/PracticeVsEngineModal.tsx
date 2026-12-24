import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import {
  Lightbulb,
  Loader2,
  RotateCcw,
  RotateCw,
  Undo2,
  X,
} from 'lucide-react';
import type { PlayerColor, PositionEvalEntry } from '../types/chess.ts';
import {
  firstLegalMoveUci,
  legalMoveUci,
  MATE_CLAMP_CP,
  StockfishEngineWorker,
} from '../services/engineWorker.ts';
import { formatChessComScore } from '../utils/moveNotation.ts';
import { usePromotionPicker } from './PromotionPicker.tsx';
import type { PromotionPiece } from '../utils/promotion.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';

interface PracticeVsEngineModalProps {
  initialFen: string;
  playerColor: PlayerColor;
  title?: string;
  onClose: () => void;
}

type EngineLevelId = '1000' | '1200' | '1400' | '1600' | 'max';

const ENGINE_LEVELS: Array<{
  id: EngineLevelId;
  label: string;
  depth: number;
  multiPv: number;
  maxLossCp: number;
}> = [
  { id: '1000', label: '~1000', depth: 4, multiPv: 4, maxLossCp: 260 },
  { id: '1200', label: '~1200', depth: 6, multiPv: 3, maxLossCp: 160 },
  { id: '1400', label: '~1400', depth: 8, multiPv: 3, maxLossCp: 90 },
  { id: '1600', label: '~1600', depth: 10, multiPv: 2, maxLossCp: 45 },
  { id: 'max', label: 'Max', depth: 12, multiPv: 1, maxLossCp: 0 },
];

function clampCp(cp: number): number {
  return Math.max(-MATE_CLAMP_CP, Math.min(MATE_CLAMP_CP, Math.round(cp)));
}

function getWhiteBarPct(entry: PositionEvalEntry | null): number {
  if (!entry) return 50;
  if (entry.isCheckmate || (entry.mateWhite !== null && entry.mateWhite !== 0)) {
    return entry.scoreWhiteCp > 0 ? 100 : 0;
  }
  if (entry.isDraw) return 50;
  const prob = 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clampCp(entry.scoreWhiteCp))) - 1);
  return Math.max(4, Math.min(96, prob));
}

export function PracticeVsEngineModal({
  initialFen,
  playerColor,
  title = 'Practice vs Engine',
  onClose,
}: PracticeVsEngineModalProps) {
  const [fenHistory, setFenHistory] = useState<string[]>([initialFen]);
  const [moveHistorySan, setMoveHistorySan] = useState<string[]>([]);
  const [levelId, setLevelId] = useState<EngineLevelId>('1200');
  const [flipped, setFlipped] = useState(false);
  const [isThinking, setIsThinking] = useState(false);
  const [evalEntry, setEvalEntry] = useState<PositionEvalEntry | null>(null);
  const [hintArrow, setHintArrow] = useState<{ from: string; to: string; san: string } | null>(null);
  const [isHintLoading, setIsHintLoading] = useState(false);
  const [lastMove, setLastMove] = useState<{ from: string; to: string } | null>(null);

  const engineRef = useRef<StockfishEngineWorker | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      engineRef.current?.terminate();
      engineRef.current = null;
    };
  }, []);

  const currentFen = fenHistory[fenHistory.length - 1] ?? initialFen;
  const chess = useMemo(() => {
    try {
      return new Chess(currentFen);
    } catch {
      return new Chess();
    }
  }, [currentFen]);

  const turnColor: PlayerColor = chess.turn() === 'w' ? 'white' : 'black';
  const isPlayerTurn = turnColor === playerColor;
  const gameOverStatus = useMemo(() => {
    if (!chess.isGameOver()) return null;
    if (chess.isCheckmate()) {
      const winner: PlayerColor = turnColor === 'white' ? 'black' : 'white';
      return winner === playerColor
        ? 'Checkmate — you win!'
        : 'Checkmate — engine wins.';
    }
    if (chess.isStalemate()) return 'Stalemate — draw.';
    if (chess.isInsufficientMaterial()) return 'Insufficient material — draw.';
    if (chess.isThreefoldRepetition()) return 'Threefold repetition — draw.';
    return 'Game over — draw.';
  }, [chess, playerColor, turnColor]);

  const orientation: PlayerColor = flipped
    ? playerColor === 'white'
      ? 'black'
      : 'white'
    : playerColor;

  const selectedLevel =
    ENGINE_LEVELS.find((l) => l.id === levelId) ?? ENGINE_LEVELS[1];

  // Trigger engine move automatically whenever it's the engine's turn
  useEffect(() => {
    if (isPlayerTurn || gameOverStatus) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setIsThinking(true);
    setHintArrow(null);

    const run = async () => {
      try {
        if (!engineRef.current) {
          engineRef.current = new StockfishEngineWorker();
        }
        let chosenUci: string | null = null;
        let evalWhiteCp = 0;
        let mateWhite: number | null = null;

        if (selectedLevel.multiPv > 1) {
          const lines = await engineRef.current.evaluateMultiPv(
            currentFen,
            selectedLevel.depth,
            selectedLevel.multiPv,
            controller.signal,
          );
          if (lines.length > 0) {
            const top = lines[0];
            evalWhiteCp = clampCp(turnColor === 'white' ? top.scoreCp : -top.scoreCp);
            mateWhite =
              top.mate !== null ? (turnColor === 'white' ? top.mate : -top.mate) : null;
            const candidates = lines.filter(
              (l) => l.pvUci.length > 0 && top.scoreCp - l.scoreCp <= selectedLevel.maxLossCp,
            );
            const pool = candidates.length > 0 ? candidates : [top];
            // Slightly prefer higher-ranked candidate moves while staying human-like
            const idx =
              pool.length === 1
                ? 0
                : Math.random() < 0.55
                  ? 0
                  : Math.floor(Math.random() * pool.length);
            chosenUci = pool[idx].pvUci[0] ?? null;
          }
        } else {
          const res = await engineRef.current.evaluatePosition(
            currentFen,
            selectedLevel.depth,
            controller.signal,
          );
          evalWhiteCp = clampCp(turnColor === 'white' ? res.scoreCp : -res.scoreCp);
          mateWhite =
            res.mate !== null ? (turnColor === 'white' ? res.mate : -res.mate) : null;
          chosenUci = res.bestMoveUci;
        }

        if (controller.signal.aborted) return;

        // Validate the engine's move before applying it: an illegal engine
        // move throws out of chess.move(), and with no state change this
        // effect never re-runs — the game would hang on the engine's turn.
        // Fall back to any legal move so play always continues.
        if (!legalMoveUci(currentFen, chosenUci)) {
          chosenUci = firstLegalMoveUci(currentFen);
        }
        if (!chosenUci) return;

        const next = new Chess(currentFen);
        let moved;
        try {
          moved = next.move({
            from: chosenUci.slice(0, 2),
            to: chosenUci.slice(2, 4),
            promotion: chosenUci.length > 4 ? chosenUci[4] : undefined,
          });
        } catch {
          moved = null;
        }
        if (!moved) return;

        setEvalEntry({
          ply: fenHistory.length,
          scoreWhiteCp: next.isCheckmate()
            ? next.turn() === 'w'
              ? -MATE_CLAMP_CP
              : MATE_CLAMP_CP
            : next.isGameOver()
              ? 0
              : evalWhiteCp,
          mateWhite: next.isCheckmate() ? 0 : mateWhite,
          isCheckmate: next.isCheckmate(),
          isDraw: next.isGameOver() && !next.isCheckmate(),
          bestMoveUci: null,
          bestMoveSan: null,
          pvSan: [],
          depth: selectedLevel.depth,
        });
        setLastMove({ from: moved.from, to: moved.to });
        setFenHistory((prev) => [...prev, next.fen()]);
        setMoveHistorySan((prev) => [...prev, moved.san]);
      } catch (err) {
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          // Non-fatal; allow user to undo or retry
        }
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        setIsThinking(false);
      }
    };

    const timer = window.setTimeout(() => {
      void run();
    }, 180);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [currentFen, fenHistory.length, gameOverStatus, isPlayerTurn, selectedLevel, turnColor]);

  const executePieceDrop = useCallback(
    (sourceSquare: string, targetSquare: string, promotion: PromotionPiece): boolean => {
      if (!isPlayerTurn || isThinking || gameOverStatus) return false;
      try {
        const next = new Chess(currentFen);
        const moved = next.move({ from: sourceSquare, to: targetSquare, promotion });
        if (!moved) return false;
        setHintArrow(null);
        setLastMove({ from: moved.from, to: moved.to });
        setFenHistory((prev) => [...prev, next.fen()]);
        setMoveHistorySan((prev) => [...prev, moved.san]);
        return true;
      } catch {
        return false;
      }
    },
    [currentFen, gameOverStatus, isPlayerTurn, isThinking],
  );

  const { requestPromotion, promotionPicker } = usePromotionPicker(
    useCallback(
      (from: string, to: string, piece: PromotionPiece) => {
        void executePieceDrop(from, to, piece);
      },
      [executePieceDrop],
    ),
  );

  const handlePieceDrop = useCallback(
    ({
      sourceSquare,
      targetSquare,
    }: {
      sourceSquare: string;
      targetSquare: string | null;
    }): boolean => {
      if (!targetSquare || !isPlayerTurn || isThinking || gameOverStatus) return false;
      if (requestPromotion(currentFen, sourceSquare, targetSquare)) return false;
      return executePieceDrop(sourceSquare, targetSquare, 'q');
    },
    [currentFen, executePieceDrop, gameOverStatus, isPlayerTurn, isThinking, requestPromotion],
  );

  const handleUndo = useCallback(() => {
    abortRef.current?.abort();
    setIsThinking(false);
    setHintArrow(null);
    setFenHistory((prev) => {
      if (prev.length <= 1) return prev;
      // If it's the player's turn and at least 2 plies were played, undo both engine reply and player move
      const drop = isPlayerTurn && prev.length >= 3 ? 2 : 1;
      return prev.slice(0, prev.length - drop);
    });
    setMoveHistorySan((prev) => {
      if (prev.length === 0) return prev;
      const drop = isPlayerTurn && prev.length >= 2 ? 2 : 1;
      return prev.slice(0, Math.max(0, prev.length - drop));
    });
    setLastMove(null);
  }, [isPlayerTurn]);

  const handleRestart = useCallback(() => {
    abortRef.current?.abort();
    setIsThinking(false);
    setHintArrow(null);
    setEvalEntry(null);
    setLastMove(null);
    setFenHistory([initialFen]);
    setMoveHistorySan([]);
  }, [initialFen]);

  const handleHint = useCallback(async () => {
    if (!isPlayerTurn || isThinking || isHintLoading || gameOverStatus) return;
    setIsHintLoading(true);
    try {
      if (!engineRef.current) {
        engineRef.current = new StockfishEngineWorker();
      }
      const res = await engineRef.current.evaluatePosition(currentFen, 12);
      if (res.bestMoveUci && res.bestMoveUci.length >= 4) {
        const from = res.bestMoveUci.slice(0, 2);
        const to = res.bestMoveUci.slice(2, 4);
        const c = new Chess(currentFen);
        const m = c.move({
          from,
          to,
          promotion: res.bestMoveUci.length > 4 ? res.bestMoveUci[4] : undefined,
        });
        setHintArrow({ from, to, san: m ? m.san : res.bestMoveUci });
        setEvalEntry({
          ply: fenHistory.length - 1,
          scoreWhiteCp: clampCp(turnColor === 'white' ? res.scoreCp : -res.scoreCp),
          mateWhite: res.mate !== null ? (turnColor === 'white' ? res.mate : -res.mate) : null,
          bestMoveUci: res.bestMoveUci,
          bestMoveSan: m ? m.san : res.bestMoveUci,
          pvSan: res.pvSan.slice(0, 4),
          depth: res.depth,
        });
      }
    } finally {
      setIsHintLoading(false);
    }
  }, [currentFen, fenHistory.length, gameOverStatus, isHintLoading, isPlayerTurn, isThinking, turnColor]);

  const whitePct = getWhiteBarPct(evalEntry);
  const whiteLeading = (evalEntry?.scoreWhiteCp ?? 0) >= 0;
  const barLabel = evalEntry
    ? evalEntry.isCheckmate
      ? '#'
      : evalEntry.isDraw
        ? '0.0'
        : evalEntry.mateWhite !== null && evalEntry.mateWhite !== 0
          ? `M${Math.abs(evalEntry.mateWhite)}`
          : Math.abs(evalEntry.scoreWhiteCp) < 5
            ? '0.0'
            : (Math.abs(evalEntry.scoreWhiteCp) / 100).toFixed(1)
    : '—';

  const squareStyles = useMemo(() => {
    if (!lastMove) return {};
    return {
      [lastMove.from]: { backgroundColor: 'rgba(245, 198, 60, 0.30)' },
      [lastMove.to]: { backgroundColor: 'rgba(245, 198, 60, 0.38)' },
    };
  }, [lastMove]);

  const arrows = hintArrow
    ? [{ startSquare: hintArrow.from, endSquare: hintArrow.to, color: '#81B64C' }]
    : [];

  const { onSquareClick, onPieceDrop, squareStyles: activeSquareStyles } = useClickToMove({
    fen: currentFen,
    enabled: isPlayerTurn && !isThinking && !gameOverStatus,
    turnColor: playerColor,
    onMove: (from, to) => handlePieceDrop({ sourceSquare: from, targetSquare: to }),
    customSquareStyles: squareStyles,
  });

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Practice vs Engine"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-3 sm:p-6 overflow-y-auto"
    >
      {promotionPicker}
      <div className="w-full max-w-[680px] bg-white border border-[#E5E5E0] rounded-2xl shadow-2xl overflow-hidden my-auto">
        <div className="px-4 py-3 border-b border-[#E5E5E0] flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-[#14171A] truncate">{title}</h3>
            <p className="text-[11px] text-[#6B7280]">
              Playing as {playerColor === 'white' ? 'White' : 'Black'} · Runs offline via local Stockfish
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <select
              aria-label="Engine strength"
              value={levelId}
              onChange={(e) => setLevelId(e.target.value as EngineLevelId)}
              className="h-8 px-2 text-xs font-mono bg-[#F8F8F6] border border-[#D1D5DB] rounded-md text-[#14171A] cursor-pointer"
            >
              {ENGINE_LEVELS.map((l) => (
                <option key={l.id} value={l.id}>
                  Engine {l.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close practice modal"
              className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-[#E5E5E0] text-[#4B5563] hover:bg-[#F3F4F6] cursor-pointer"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="p-4 bg-[#FAF9F7] space-y-3">
          {gameOverStatus && (
            <div className="max-w-[468px] mx-auto rounded-lg bg-[#14171A] text-white px-3.5 py-2 text-xs font-semibold flex items-center justify-between gap-2">
              <span>{gameOverStatus}</span>
              <button
                type="button"
                onClick={handleRestart}
                className="underline text-white/90 hover:text-white cursor-pointer"
              >
                Play again
              </button>
            </div>
          )}

          <div className="max-w-[468px] mx-auto flex items-stretch gap-2">
            {/* Eval Bar */}
            <div
              title={
                evalEntry
                  ? `Eval (White): ${formatChessComScore(evalEntry)}`
                  : 'Eval updates after engine moves or Hint'
              }
              className="relative w-7 shrink-0 rounded-md overflow-hidden border border-[#C9C2B4] bg-[#2C2F33] flex flex-col select-none"
            >
              {orientation === 'white' ? (
                <>
                  <div className="flex-1 bg-[#2C2F33]" />
                  <div
                    className="w-full bg-white transition-[height] duration-300"
                    style={{ height: `${whitePct}%` }}
                  />
                </>
              ) : (
                <>
                  <div
                    className="w-full bg-white transition-[height] duration-300"
                    style={{ height: `${whitePct}%` }}
                  />
                  <div className="flex-1 bg-[#2C2F33]" />
                </>
              )}
              <span
                className={`absolute left-0 right-0 text-center font-mono font-bold text-[10px] tabular-nums ${
                  whiteLeading
                    ? orientation === 'white'
                      ? 'bottom-1.5 text-[#14171A]'
                      : 'top-1.5 text-[#14171A]'
                    : orientation === 'white'
                      ? 'top-1.5 text-white'
                      : 'bottom-1.5 text-white'
                }`}
              >
                {barLabel}
              </span>
            </div>

            <div className="flex-1 min-w-0 aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
              <Chessboard
                options={{
                  id: 'practice-vs-engine-board',
                  position: currentFen,
                  boardOrientation: orientation,
                  allowDragging: isPlayerTurn && !isThinking && !gameOverStatus,
                  onSquareClick,
                  onPieceDrop,
                  arrows,
                  squareStyles: activeSquareStyles,
                  darkSquareStyle: { backgroundColor: '#B58863' },
                  lightSquareStyle: { backgroundColor: '#F0D9B5' },
                  showNotation: true,
                  animationDurationInMs: 140,
                }}
              />
            </div>
          </div>

          <div className="max-w-[468px] mx-auto flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleUndo}
                disabled={fenHistory.length <= 1}
                className="h-8 px-2.5 inline-flex items-center gap-1 rounded-md border border-[#D1D5DB] bg-white font-medium text-[#14171A] hover:bg-[#F3F4F6] disabled:opacity-40 cursor-pointer"
              >
                <Undo2 size={13} />
                Undo
              </button>
              <button
                type="button"
                onClick={() => void handleHint()}
                disabled={!isPlayerTurn || isThinking || isHintLoading || Boolean(gameOverStatus)}
                className="h-8 px-2.5 inline-flex items-center gap-1 rounded-md border border-[#D1D5DB] bg-white font-medium text-[#14171A] hover:bg-[#F3F4F6] disabled:opacity-40 cursor-pointer"
              >
                {isHintLoading ? <Loader2 size={13} className="animate-spin" /> : <Lightbulb size={13} />}
                Hint
              </button>
              <button
                type="button"
                onClick={() => setFlipped((f) => !f)}
                aria-label="Flip board"
                className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-[#D1D5DB] bg-white text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
              >
                <RotateCw size={13} />
              </button>
              <button
                type="button"
                onClick={handleRestart}
                aria-label="Restart from starting position"
                className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-[#D1D5DB] bg-white text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
              >
                <RotateCcw size={13} />
              </button>
            </div>

            <div className="text-[11px] font-medium text-[#4B5563]">
              {isThinking ? (
                <span className="inline-flex items-center gap-1.5">
                  <Loader2 size={12} className="animate-spin" />
                  Engine thinking...
                </span>
              ) : gameOverStatus ? (
                'Finished'
              ) : isPlayerTurn ? (
                hintArrow ? (
                  <span className="text-[#3D6A1A] font-semibold">
                    Hint: {hintArrow.san}
                  </span>
                ) : (
                  'Your move'
                )
              ) : (
                'Engine move'
              )}
            </div>
          </div>

          {moveHistorySan.length > 0 && (
            <div className="max-w-[468px] mx-auto bg-white border border-[#E5E5E0] rounded-lg px-3 py-2 text-[11px] font-mono text-[#374151] max-h-20 overflow-y-auto">
              {moveHistorySan.join('  ')}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
