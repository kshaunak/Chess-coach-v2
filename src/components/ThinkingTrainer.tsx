import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import { AlertCircle, Brain, CheckCircle2, Loader2, XCircle } from 'lucide-react';
import { PUZZLE_TOLERANCE_CP } from '../config.ts';
import type { EvaluatedMove } from '../types/chess.ts';
import { MATE_CLAMP_CP, type StockfishEngineWorker } from '../services/engineWorker.ts';
import { enrichCloudFlaggedMove } from '../utils/cloudMovePosition.ts';
import {
  computeThinkingTargets,
  gradeScan,
  type ScanGrade,
  type ThinkingTargets,
} from '../services/thinkingTrainer.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';
import { useBoardTheme } from '../utils/boardTheme.ts';
import { usePromotionPicker } from './PromotionPicker.tsx';
import { hasDifferentPromotion, type PromotionPiece } from '../utils/promotion.ts';

type ThinkingPhase = 'checks' | 'captures' | 'threats' | 'move' | 'done';
type ScanPhase = 'checks' | 'captures' | 'threats';

const SCAN_PHASES: ScanPhase[] = ['checks', 'captures', 'threats'];

const PHASE_TITLE: Record<ScanPhase, string> = {
  checks: 'Checks',
  captures: 'Captures',
  threats: 'Threats',
};

function clampToDisplayCp(cp: number): number {
  return Math.max(-MATE_CLAMP_CP, Math.min(MATE_CLAMP_CP, Math.round(cp)));
}

interface ThinkingTrainerProps {
  /** Flagged moves from the student's own games — the trainer teaches on his mistakes. */
  moves: EvaluatedMove[];
  /** The Train tab's shared Stockfish worker (one engine path, not a second one). */
  getEngine: () => StockfishEngineWorker;
}

export function ThinkingTrainer({ moves, getEngine }: ThinkingTrainerProps) {
  const [boardTheme] = useBoardTheme();

  // Positions come from his own flagged moves, worst eval drop first.
  const candidates = useMemo(
    () => [...moves].sort((a, b) => b.evalDrop - a.evalDrop),
    [moves],
  );

  const [queueIdx, setQueueIdx] = useState(0);
  const [current, setCurrent] = useState<EvaluatedMove | null>(null);
  const [targets, setTargets] = useState<ThinkingTargets | null>(null);
  const [positionLoading, setPositionLoading] = useState(false);
  const [positionError, setPositionError] = useState<string | null>(null);
  const [phase, setPhase] = useState<ThinkingPhase>('checks');
  const [selected, setSelected] = useState<string[]>([]);
  const [grades, setGrades] = useState<Partial<Record<ScanPhase, ScanGrade>>>({});
  const [moveFeedback, setMoveFeedback] = useState<{
    status: 'best' | 'good' | 'wrong';
    message: string;
    playedSan: string;
    bestMoveSan: string | null;
  } | null>(null);
  const [moveFenAfter, setMoveFenAfter] = useState<string | null>(null);
  const [moveChecking, setMoveChecking] = useState(false);
  const [moveEngineError, setMoveEngineError] = useState<string | null>(null);
  const [bestMoveUci, setBestMoveUci] = useState<string | null>(null);

  const loadRunIdRef = useRef(0);
  const bestMoveRunIdRef = useRef(0);

  const loadPosition = useCallback(
    (idx: number) => {
      const runId = ++loadRunIdRef.current;
      const candidate = candidates[idx] ?? null;
      setQueueIdx(idx);
      setPhase('checks');
      setSelected([]);
      setGrades({});
      setMoveFeedback(null);
      setMoveFenAfter(null);
      setMoveEngineError(null);
      setBestMoveUci(null);
      setTargets(null);
      setPositionError(null);
      if (!candidate) {
        setCurrent(null);
        setPositionLoading(false);
        return;
      }
      const open = (move: EvaluatedMove) => {
        if (loadRunIdRef.current !== runId) return;
        try {
          setTargets(computeThinkingTargets(move.fenBefore));
        } catch {
          setPositionError('This position could not be loaded.');
          setPositionLoading(false);
          return;
        }
        setCurrent(move);
        setBestMoveUci(move.bestMoveUci || null);
        setPositionLoading(false);
      };
      if (candidate.fenBefore) {
        open(candidate);
        return;
      }
      // Cloud-loaded flagged moves carry no FEN: rebuild the position from
      // the game PGN (+ the best move from the on-device engine), exactly
      // like the blunder drills do.
      setCurrent(candidate);
      setPositionLoading(true);
      void (async () => {
        try {
          const ready = await enrichCloudFlaggedMove(candidate, (fen, depth) =>
            getEngine().evaluatePosition(fen, depth),
          );
          open(ready);
        } catch (err) {
          if (loadRunIdRef.current !== runId) return;
          setPositionError(
            err instanceof Error ? err.message : 'Could not load this position.',
          );
          setPositionLoading(false);
        }
      })();
    },
    [candidates, getEngine],
  );

  const didInitRef = useRef(false);
  useEffect(() => {
    if (didInitRef.current || candidates.length === 0) return;
    didInitRef.current = true;
    loadPosition(0);
  }, [candidates, loadPosition]);

  // Safety net: a move whose best move is unknown (unscored cloud game the
  // enrich could not cover) still needs one for exact grading in the move
  // phase — ask the engine once when that phase starts.
  useEffect(() => {
    if (phase !== 'move' || !current || bestMoveUci) return;
    const runId = ++bestMoveRunIdRef.current;
    void (async () => {
      try {
        const res = await getEngine().evaluatePosition(current.fenBefore, 12);
        if (bestMoveRunIdRef.current !== runId) return;
        if (res.bestMoveUci && res.bestMoveUci.length >= 4) {
          setBestMoveUci(res.bestMoveUci);
        }
      } catch {
        // Tolerance grading still works without an exact best move.
      }
    })();
  }, [bestMoveUci, current, getEngine, phase]);

  const expectedFor = useCallback(
    (scan: ScanPhase): string[] => {
      if (!targets) return [];
      return targets[scan].squares;
    },
    [targets],
  );

  const toggleSquare = useCallback((square: string) => {
    setSelected((prev) =>
      prev.includes(square) ? prev.filter((s) => s !== square) : [...prev, square],
    );
  }, []);

  const handleScanSquareClick = useCallback(
    ({ square }: { piece: unknown; square: string }) => {
      if (phase !== 'checks' && phase !== 'captures' && phase !== 'threats') return;
      if (grades[phase]) return; // already graded — move on instead of re-tapping
      toggleSquare(square);
    },
    [grades, phase, toggleSquare],
  );

  const submitScan = useCallback(() => {
    if (phase !== 'checks' && phase !== 'captures' && phase !== 'threats') return;
    setGrades((prev) => ({
      ...prev,
      [phase]: gradeScan(expectedFor(phase), selected),
    }));
  }, [expectedFor, phase, selected]);

  const advanceFromScan = useCallback(() => {
    if (phase === 'checks') {
      setPhase('captures');
    } else if (phase === 'captures') {
      // The opponent-threat scan is skipped honestly when the turn-flipped
      // position cannot be loaded, instead of inventing threats.
      setPhase(targets?.threatsUnavailable ? 'move' : 'threats');
    } else if (phase === 'threats') {
      setPhase('move');
    }
    setSelected([]);
  }, [phase, targets?.threatsUnavailable]);

  const executeThinkingMove = useCallback(
    (from: string, to: string, promotion: PromotionPiece): boolean => {
      if (!current || phase !== 'move' || moveFeedback || moveChecking) return false;
      const chess = new Chess(current.fenBefore);
      let played;
      try {
        played = chess.move({ from, to, promotion });
      } catch {
        return false;
      }
      if (!played) return false;
      const playedUci = `${played.from}${played.to}${played.promotion ?? ''}`;
      const fenAfter = chess.fen();
      setMoveFenAfter(fenAfter);

      if (bestMoveUci && playedUci === bestMoveUci) {
        setMoveFeedback({
          status: 'best',
          message: `Best move! ${played.san} is Stockfish's top choice.`,
          playedSan: played.san,
          bestMoveSan: current.bestMoveSan || null,
        });
        setPhase('done');
        return true;
      }

      setMoveChecking(true);
      setMoveEngineError(null);
      void (async () => {
        try {
          const engine = getEngine();
          const afterEval = await engine.evaluatePosition(fenAfter, 12);
          const myScoreCp = clampToDisplayCp(-afterEval.scoreCp);
          const diffCp = Math.max(0, clampToDisplayCp(current.evalBeforeCp) - myScoreCp);
          const allowsMate = afterEval.mate !== null && afterEval.mate > 0;
          if (
            diffCp <= PUZZLE_TOLERANCE_CP &&
            !allowsMate &&
            !(bestMoveUci && hasDifferentPromotion(playedUci, bestMoveUci))
          ) {
            setMoveFeedback({
              status: 'good',
              message: `${played.san} is a strong alternative (within ${(diffCp / 100).toFixed(2)} of best). Stockfish's top move was ${current.bestMoveSan ?? 'the engine best'}.`,
              playedSan: played.san,
              bestMoveSan: current.bestMoveSan || null,
            });
          } else {
            setMoveFeedback({
              status: 'wrong',
              message: allowsMate
                ? `${played.san} allows forced mate. Stockfish prefers ${current.bestMoveSan ?? 'the engine best'}.`
                : `${played.san} drops ${(diffCp / 100).toFixed(2)} pawns here. Best was ${current.bestMoveSan ?? 'the engine best'}.`,
              playedSan: played.san,
              bestMoveSan: current.bestMoveSan || null,
            });
          }
        } catch {
          setMoveEngineError('Stockfish could not grade that move — try again.');
          setMoveFenAfter(null);
        } finally {
          setMoveChecking(false);
          setPhase('done');
        }
      })();
      return true;
    },
    [bestMoveUci, current, getEngine, moveChecking, moveFeedback, phase],
  );

  const { requestPromotion, promotionPicker } = usePromotionPicker(
    useCallback(
      (from: string, to: string, piece: PromotionPiece) => {
        void executeThinkingMove(from, to, piece);
      },
      [executeThinkingMove],
    ),
  );

  const handleThinkingDrop = useCallback(
    (from: string, to: string): boolean => {
      if (!current || phase !== 'move' || moveFeedback || moveChecking) return false;
      if (requestPromotion(current.fenBefore, from, to)) return false;
      return executeThinkingMove(from, to, 'q');
    },
    [current, executeThinkingMove, moveChecking, moveFeedback, phase, requestPromotion],
  );

  const {
    onSquareClick: onMoveSquareClick,
    onPieceDrop: onMovePieceDrop,
    squareStyles: moveSquareStyles,
  } = useClickToMove({
    fen: current?.fenBefore ?? '',
    enabled: phase === 'move' && !moveFeedback && !moveChecking && Boolean(current),
    turnColor: current?.playerColor,
    onMove: (from, to) => handleThinkingDrop(from, to),
  });

  const nextPosition = useCallback(() => {
    if (candidates.length === 0) return;
    loadPosition((queueIdx + 1) % candidates.length);
  }, [candidates.length, loadPosition, queueIdx]);

  const scanGrade = phase === 'checks' || phase === 'captures' || phase === 'threats'
    ? grades[phase] ?? null
    : null;

  const scanSquareStyles = useMemo(() => {
    if (phase !== 'checks' && phase !== 'captures' && phase !== 'threats') return {};
    const styles: Record<string, React.CSSProperties> = {};
    const grade = grades[phase];
    for (const sq of selected) {
      if (!grade) {
        styles[sq] = { backgroundColor: 'rgba(255, 255, 0, 0.45)' };
      }
    }
    if (grade) {
      for (const sq of grade.found) {
        styles[sq] = { backgroundColor: 'rgba(22, 163, 74, 0.55)' };
      }
      for (const sq of grade.missed) {
        styles[sq] = { backgroundColor: 'rgba(220, 38, 38, 0.55)' };
      }
      for (const sq of grade.extra) {
        styles[sq] = { backgroundColor: 'rgba(217, 119, 6, 0.55)' };
      }
    }
    return styles;
  }, [grades, phase, selected]);

  const boardPosition = moveFeedback && moveFenAfter
    ? moveFenAfter
    : current?.fenBefore;
  const isScanPhase = phase === 'checks' || phase === 'captures' || phase === 'threats';
  const phaseIndex = phase === 'checks' ? 1 : phase === 'captures' ? 2 : phase === 'threats' ? 3 : 4;

  const scanPrompt = (scan: ScanPhase): string => {
    const n = expectedFor(scan).length;
    const plural = n === 1 ? '' : 's';
    if (scan === 'checks') return `Tap every square a checking move lands on — there ${n === 1 ? 'is' : 'are'} ${n} check${plural} in this position.`;
    if (scan === 'captures') return `Tap every square you can capture on — there ${n === 1 ? 'is' : 'are'} ${n} capture${plural} in this position.`;
    return `Your opponent moves next — tap every square their checks and captures land on. There ${n === 1 ? 'is' : 'are'} ${n} threat${plural}.`;
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {promotionPicker}
      {/* Board */}
      <div className="lg:col-span-6 bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5 space-y-3">
        {positionLoading || !current || !targets ? (
          <div className="py-20 text-center space-y-3">
            {positionError ? (
              <>
                <AlertCircle size={20} className="mx-auto text-[#C81E1E]" />
                <p className="text-sm font-medium text-[#14171A]">Position unavailable</p>
                <p className="text-xs text-[#6B7280] leading-relaxed">{positionError}</p>
                <button
                  type="button"
                  onClick={nextPosition}
                  className="h-9 px-4 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer"
                >
                  Next position
                </button>
              </>
            ) : candidates.length === 0 ? (
              <>
                <Brain size={20} className="mx-auto text-[#5C6470]" />
                <p className="text-sm font-medium text-[#14171A]">No positions yet</p>
                <p className="text-xs text-[#6B7280] leading-relaxed">
                  Analyse games in Review to add flagged moves — the thinking
                  routine trains on your own mistakes.
                </p>
              </>
            ) : (
              <>
                <Loader2 size={20} className="animate-spin mx-auto text-[#5C6470]" />
                <p className="text-sm font-medium text-[#14171A]">Loading position…</p>
                <p className="text-xs text-[#6B7280]">Rebuilding this move from your game.</p>
              </>
            )}
          </div>
        ) : (
          <div className="w-full max-w-[480px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
            <Chessboard
              options={{
                id: 'train-thinking-board',
                position: boardPosition!,
                boardOrientation: current.playerColor,
                allowDragging: phase === 'move' && !moveFeedback && !moveChecking,
                onSquareClick: isScanPhase ? handleScanSquareClick : onMoveSquareClick,
                onPieceDrop: isScanPhase
                  ? () => false
                  : onMovePieceDrop,
                squareStyles: isScanPhase ? scanSquareStyles : moveSquareStyles,
                darkSquareStyle: { backgroundColor: boardTheme.dark },
                lightSquareStyle: { backgroundColor: boardTheme.light },
                showNotation: true,
                animationDurationInMs: 180,
              }}
            />
          </div>
        )}
        {current && targets && (
          <p className="max-w-[480px] mx-auto text-[11px] text-[#6B7280] text-center">
            Position {queueIdx + 1} of {candidates.length} · Move {current.moveNumber} vs{' '}
            {current.opponent || 'opponent'} · in your game you played{' '}
            <span className="font-mono font-medium text-[#374151]">{current.playedMoveSan}</span>
            {' '}({(current.evalDrop / 100).toFixed(2)} lost)
          </p>
        )}
      </div>

      {/* Prompt & feedback */}
      <div className="lg:col-span-6 bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
        <div>
          <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
            <Brain size={15} />
            Thinking routine — checks, captures, threats
          </h3>
          <p className="mt-1 text-xs text-[#5C6470] leading-relaxed">
            A coach makes you scan the position before you touch a piece. Name
            the checks, the captures and what your opponent threatens — the
            answers are computed from the position, not guessed — then play
            your move.
          </p>
        </div>

        {current && targets && (
          <>
            {isScanPhase && (
              <>
                <div className="text-xs text-[#4B5563] leading-relaxed">
                  <span className="font-semibold text-[#14171A]">
                    Step {phaseIndex} of 4 — {PHASE_TITLE[phase as ScanPhase]}
                  </span>
                  <p className="mt-1">{scanPrompt(phase as ScanPhase)}</p>
                  <p className="mt-1 text-[#6B7280]">
                    Tap squares on the board to mark them ({selected.length} marked).
                  </p>
                </div>

                {scanGrade ? (
                  <div
                    className={`rounded-lg p-4 border text-xs space-y-1 ${
                      scanGrade.perfect
                        ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#14532D]'
                        : 'bg-[#FEF2F2] border-[#FECACA] text-[#7F1D1D]'
                    }`}
                  >
                    <div className="flex items-start gap-2">
                      {scanGrade.perfect ? (
                        <CheckCircle2 size={16} className="shrink-0 mt-0.5 text-[#16A34A]" />
                      ) : (
                        <XCircle size={16} className="shrink-0 mt-0.5 text-[#DC2626]" />
                      )}
                      <div className="space-y-1 leading-relaxed">
                        {scanGrade.perfect ? (
                          <p className="font-semibold">
                            All {expectedFor(phase as ScanPhase).length} found — nothing missed.
                          </p>
                        ) : (
                          <>
                            <p className="font-semibold">
                              You found {scanGrade.found.length} of{' '}
                              {expectedFor(phase as ScanPhase).length}.
                            </p>
                            {scanGrade.missed.length > 0 && (
                              <p>
                                Missed (red):{' '}
                                <span className="font-mono">{scanGrade.missed.join(', ')}</span>
                                {phase === 'threats'
                                  ? ' — your opponent can play there next move.'
                                  : ' — there is a check/capture landing there.'}
                              </p>
                            )}
                            {scanGrade.extra.length > 0 && (
                              <p>
                                Not a {PHASE_TITLE[phase as ScanPhase].toLowerCase().slice(0, -1)} here (amber):{' '}
                                <span className="font-mono">{scanGrade.extra.join(', ')}</span>
                              </p>
                            )}
                          </>
                        )}
                        <p className="text-[11px] opacity-90">
                          Answer: <span className="font-mono">{expectedFor(phase as ScanPhase).join(', ') || 'none'}</span>
                        </p>
                      </div>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={submitScan}
                    className="h-9 px-4 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer"
                  >
                    Check my answer
                  </button>
                )}

                {scanGrade && (
                  <button
                    type="button"
                    onClick={advanceFromScan}
                    className="h-9 px-4 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer"
                  >
                    {phase === 'captures' && targets.threatsUnavailable
                      ? 'Next: play your move →'
                      : phase === 'threats'
                        ? 'Next: play your move →'
                        : `Next: ${PHASE_TITLE[SCAN_PHASES[SCAN_PHASES.indexOf(phase as ScanPhase) + 1]]} →`}
                  </button>
                )}
              </>
            )}

            {phase === 'move' && !moveFeedback && (
              <div className="text-xs text-[#4B5563] leading-relaxed space-y-2">
                <p>
                  <span className="font-semibold text-[#14171A]">Step 4 of 4 — Play your move.</span>
                </p>
                <p>
                  You scanned the checks ({grades.checks?.found.length ?? 0}/
                  {expectedFor('checks').length}), captures (
                  {grades.captures?.found.length ?? 0}/{expectedFor('captures').length}) and
                  threats ({grades.threats?.found.length ?? 0}/
                  {expectedFor('threats').length}
                  {targets.threatsUnavailable ? ' — unavailable for this position' : ''}).
                  Now find the best move for{' '}
                  <span className="font-semibold text-[#14171A] capitalize">{current.playerColor}</span>.
                </p>
                {moveChecking && (
                  <p className="flex items-center gap-2 text-[#5C6470]">
                    <Loader2 size={14} className="animate-spin" />
                    Checking your move with Stockfish (depth 12)...
                  </p>
                )}
                {moveEngineError && (
                  <p role="alert" className="text-[#991B1B]">{moveEngineError}</p>
                )}
              </div>
            )}

            {phase === 'done' && moveFeedback && (
              <div
                className={`rounded-lg p-4 border text-xs space-y-1 ${
                  moveFeedback.status === 'best'
                    ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#14532D]'
                    : moveFeedback.status === 'good'
                      ? 'bg-[#F0F9FF] border-[#BAE6FD] text-[#0C4A6E]'
                      : 'bg-[#FEF2F2] border-[#FECACA] text-[#7F1D1D]'
                }`}
              >
                <div className="flex items-start gap-2">
                  {moveFeedback.status === 'wrong' ? (
                    <XCircle size={16} className="shrink-0 mt-0.5 text-[#DC2626]" />
                  ) : (
                    <CheckCircle2
                      size={16}
                      className={`shrink-0 mt-0.5 ${moveFeedback.status === 'best' ? 'text-[#16A34A]' : 'text-[#0284C7]'}`}
                    />
                  )}
                  <div className="leading-relaxed">
                    <p className="font-semibold text-sm">
                      {moveFeedback.status === 'best'
                        ? `Best move! (${moveFeedback.playedSan})`
                        : moveFeedback.status === 'good'
                          ? `Good alternative! (${moveFeedback.playedSan})`
                          : `Not the best move (${moveFeedback.playedSan})`}
                    </p>
                    <p>{moveFeedback.message}</p>
                    <p className="mt-1 text-[11px] opacity-90">
                      Scan recap — checks {grades.checks?.found.length ?? 0}/
                      {expectedFor('checks').length} · captures{' '}
                      {grades.captures?.found.length ?? 0}/{expectedFor('captures').length} ·
                      threats {grades.threats?.found.length ?? 0}/
                      {expectedFor('threats').length}
                      {targets.threatsUnavailable ? ' (unavailable)' : ''} · in your game you
                      played {current.playedMoveSan}
                    </p>
                  </div>
                </div>
              </div>
            )}

            <div className="flex flex-wrap gap-2 pt-1">
              {phase === 'done' && (
                <button
                  type="button"
                  onClick={nextPosition}
                  className="h-9 px-4 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer"
                >
                  Next position
                </button>
              )}
              {phase !== 'done' && (
                <button
                  type="button"
                  onClick={nextPosition}
                  className="h-9 px-3.5 text-xs font-medium bg-[#F8F8F6] border border-[#E5E5E0] text-[#14171A] rounded-lg hover:bg-[#EFEFEA] cursor-pointer"
                >
                  Skip this position
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
