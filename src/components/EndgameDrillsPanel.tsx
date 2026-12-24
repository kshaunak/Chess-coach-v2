import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import {
  AlertCircle,
  CheckCircle2,
  Circle,
  Lightbulb,
  Loader2,
  RotateCcw,
  Target,
  Undo2,
  XCircle,
} from 'lucide-react';
import {
  ENDGAME_CATEGORY_LABELS,
  ENDGAME_DRILLS,
  type EndgameCategory,
  type EndgameDrill,
} from '../data/endgameDrills.ts';
import type { StockfishEngineWorker } from '../services/engineWorker.ts';
import { formatEvalCp } from '../services/analysisService.ts';
import {
  evaluateTechnique,
  type TechniquePlayerMove,
} from '../services/endgameTechnique.ts';
import { CctChecklist, type CctState } from './CctChecklist.tsx';
import { usePromotionPicker } from './PromotionPicker.tsx';
import {
  PROMOTION_PIECE_NAMES,
  type PromotionPiece,
} from '../utils/promotion.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';

const MASTERED_STORAGE_KEY = 'chess_coach_endgame_mastered_v1';

function loadMastered(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(MASTERED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

function saveMastered(map: Record<string, boolean>): void {
  try {
    window.localStorage.setItem(MASTERED_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors.
  }
}

interface EndgameDrillsPanelProps {
  getEngine: () => StockfishEngineWorker;
  showCct: boolean;
}

export function EndgameDrillsPanel({ getEngine, showCct }: EndgameDrillsPanelProps) {
  const [categoryFilter, setCategoryFilter] = useState<'all' | EndgameCategory>('all');
  const [mastered, setMastered] = useState<Record<string, boolean>>(() => loadMastered());
  const [selectedId, setSelectedId] = useState<string>(ENDGAME_DRILLS[0].id);
  const [customDrill, setCustomDrill] = useState<EndgameDrill | null>(null);
  const [customFenInput, setCustomFenInput] = useState('');
  const [customGoal, setCustomGoal] = useState<'win' | 'mate' | 'draw'>('win');
  const [customFenError, setCustomFenError] = useState<string | null>(null);

  const visibleDrills = useMemo(
    () =>
      categoryFilter === 'all'
        ? ENDGAME_DRILLS
        : ENDGAME_DRILLS.filter((d) => d.category === categoryFilter),
    [categoryFilter],
  );

  const activeDrill: EndgameDrill = useMemo(() => {
    if (customDrill) return customDrill;
    return ENDGAME_DRILLS.find((d) => d.id === selectedId) ?? ENDGAME_DRILLS[0];
  }, [customDrill, selectedId]);

  const [fen, setFen] = useState(activeDrill.fen);
  const [fenHistory, setFenHistory] = useState<string[]>([]);
  const [movesSan, setMovesSan] = useState<string[]>([]);
  const [playerMoveCount, setPlayerMoveCount] = useState(0);
  const [status, setStatus] = useState<'playing' | 'won' | 'failed'>('playing');
  const [statusMsg, setStatusMsg] = useState('');
  const [evalCp, setEvalCp] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hintArrow, setHintArrow] = useState<{ from: string; to: string; san: string } | null>(
    null,
  );
  const [cct, setCct] = useState<CctState>({ checks: false, captures: false, threats: false });
  const [playerMoves, setPlayerMoves] = useState<TechniquePlayerMove[]>([]);
  // True only when the finished drill's technique was demonstrated (see
  // finishDrill). A win without the technique leaves this false.
  const [techniquePassed, setTechniquePassed] = useState(false);

  const runIdRef = useRef(0);

  const technique = useMemo(
    () => evaluateTechnique(activeDrill.id, playerMoves, movesSan, activeDrill.fen),
    [activeDrill, movesSan, playerMoves],
  );

  const markMastered = useCallback((drillId: string) => {
    setMastered((prev) => {
      if (prev[drillId]) return prev;
      const next = { ...prev, [drillId]: true };
      saveMastered(next);
      return next;
    });
  }, []);

  /**
   * Finishes a drill that reached its goal. The drill is only marked
   * mastered when the technique was demonstrated — winning the position
   * by any other means counts as a finish, not a mastery, and the
   * message names the steps still to show.
   */
  const finishDrill = useCallback(
    (
      drill: EndgameDrill,
      attemptPlayerMoves: TechniquePlayerMove[],
      attemptAllMovesSan: string[],
      outcomeMsg: string,
    ) => {
      const result = evaluateTechnique(
        drill.id,
        attemptPlayerMoves,
        attemptAllMovesSan,
        drill.fen,
      );
      if (result.allDemonstrated) {
        setTechniquePassed(true);
        setStatus('won');
        setStatusMsg(
          result.hasTechnique
            ? `${outcomeMsg} Technique demonstrated (${result.demonstratedCount}/${result.totalCount} key steps).`
            : outcomeMsg,
        );
        markMastered(drill.id);
      } else {
        setTechniquePassed(false);
        setStatus('won');
        setStatusMsg(
          `${outcomeMsg} But the technique wasn’t fully shown — still to demonstrate: ${result.missingLabels.join('; ')}. Replay the drill to master it.`,
        );
      }
    },
    [markMastered],
  );

  const resetDrill = useCallback((drill: EndgameDrill) => {
    runIdRef.current += 1;
    setFen(drill.fen);
    setFenHistory([]);
    setMovesSan([]);
    setPlayerMoveCount(0);
    setPlayerMoves([]);
    setTechniquePassed(false);
    setStatus('playing');
    setStatusMsg('');
    setEvalCp(null);
    setBusy(false);
    setError(null);
    setHintArrow(null);
    setCct({ checks: false, captures: false, threats: false });
  }, []);

  useEffect(() => {
    resetDrill(activeDrill);
  }, [activeDrill, resetDrill]);

  useEffect(() => {
    return () => {
      runIdRef.current += 1;
    };
  }, []);

  const handleRequestHint = useCallback(async () => {
    if (busy || status !== 'playing') return;
    const runId = ++runIdRef.current;
    setBusy(true);
    setError(null);
    try {
      const engine = getEngine();
      const res = await engine.evaluatePosition(fen, 10);
      if (runIdRef.current !== runId) return;
      if (res.bestMoveUci && res.bestMoveUci.length >= 4) {
        const chess = new Chess(fen);
        const m = chess.move({
          from: res.bestMoveUci.slice(0, 2),
          to: res.bestMoveUci.slice(2, 4),
          promotion: res.bestMoveUci.length > 4 ? res.bestMoveUci[4] : undefined,
        });
        if (m) {
          setHintArrow({ from: m.from, to: m.to, san: m.san });
        }
      }
      setEvalCp(res.scoreCp);
    } catch (err) {
      if (runIdRef.current !== runId) return;
      setError(err instanceof Error ? err.message : 'Could not calculate hint.');
    } finally {
      if (runIdRef.current === runId) setBusy(false);
    }
  }, [busy, fen, getEngine, status]);

  const handleUndo = useCallback(() => {
    if (busy || fenHistory.length === 0) return;
    // Revert back to the player's previous position (1 pair of moves when opponent replied, else 1 ply).
    const revertSteps = fenHistory.length >= 2 && status === 'playing' ? 2 : 1;
    const targetIdx = Math.max(0, fenHistory.length - revertSteps);
    const prevFen = fenHistory[targetIdx];
    setFen(prevFen);
    setFenHistory((h) => h.slice(0, targetIdx));
    setMovesSan((m) => m.slice(0, targetIdx));
    setPlayerMoveCount((c) => Math.max(0, c - 1));
    setPlayerMoves((m) => m.slice(0, Math.max(0, playerMoveCount - 1)));
    setTechniquePassed(false);
    setStatus('playing');
    setStatusMsg('');
    setHintArrow(null);
    setError(null);
  }, [busy, fenHistory, playerMoveCount, status]);

  const executeDrop = useCallback(
    (sourceSquare: string, targetSquare: string | null, promotion: PromotionPiece): boolean => {
      if (!targetSquare || busy || status !== 'playing') return false;
      const chess = new Chess(fen);
      const expectedTurn = activeDrill.side === 'white' ? 'w' : 'b';
      if (chess.turn() !== expectedTurn) return false;

      let played;
      try {
        played = chess.move({
          from: sourceSquare,
          to: targetSquare,
          promotion,
        });
      } catch {
        return false;
      }
      if (!played) return false;

      const fenAfterUser = chess.fen();
      const nextPlayerMoves = playerMoveCount + 1;
      const techniqueMove: TechniquePlayerMove = {
        san: played.san,
        from: played.from,
        to: played.to,
        piece: played.piece,
        fenBefore: fen,
        fenAfter: fenAfterUser,
      };
      const nextTechniqueMoves = [...playerMoves, techniqueMove];
      const nextAllMovesSan = [...movesSan, played.san];
      setFenHistory((h) => [...h, fen]);
      setMovesSan((m) => [...m, played.san]);
      setFen(fenAfterUser);
      setPlayerMoveCount(nextPlayerMoves);
      setPlayerMoves(nextTechniqueMoves);
      setHintArrow(null);
      setError(null);
      setCct({ checks: false, captures: false, threats: false });

      // Immediate terminal check after player move.
      if (chess.isCheckmate()) {
        finishDrill(
          activeDrill,
          nextTechniqueMoves,
          nextAllMovesSan,
          `Checkmate! You finished "${activeDrill.title}".`,
        );
        return true;
      }
      if (chess.isDraw() || chess.isStalemate()) {
        if (activeDrill.goal === 'draw') {
          finishDrill(
            activeDrill,
            nextTechniqueMoves,
            nextAllMovesSan,
            `Draw held! You finished "${activeDrill.title}".`,
          );
        } else {
          setStatus('failed');
          setStatusMsg('Draw/stalemate! Reset or Undo to try finding the win.');
        }
        return true;
      }

      const runId = ++runIdRef.current;
      setBusy(true);

      void (async () => {
        try {
          const engine = getEngine();
          const oppEval = await engine.evaluatePosition(fenAfterUser, 10);
          if (runIdRef.current !== runId) return;

          const myScoreCp = -oppEval.scoreCp;
          setEvalCp(myScoreCp);

          // Check draw/win drill failure/success thresholds from Stockfish's perspective.
          if (activeDrill.goal === 'draw') {
            if (myScoreCp <= -250) {
              setStatus('failed');
              setStatusMsg(
                `Position slipped to ${formatEvalCp(myScoreCp)}. Undo your last move or ask for a hint to hold the draw.`,
              );
              return;
            }
            const target = activeDrill.targetMoves ?? 8;
            if (nextPlayerMoves >= target) {
              finishDrill(
                activeDrill,
                nextTechniqueMoves,
                nextAllMovesSan,
                `Held the draw for ${nextPlayerMoves} moves (eval ${formatEvalCp(myScoreCp)})!`,
              );
              return;
            }
          } else if (activeDrill.goal === 'win') {
            if (played.promotion && myScoreCp >= 500) {
              finishDrill(
                activeDrill,
                nextTechniqueMoves,
                nextAllMovesSan,
                `Promoted to a ${PROMOTION_PIECE_NAMES[played.promotion as PromotionPiece]} (${formatEvalCp(myScoreCp)})!`,
              );
              return;
            }
            if (myScoreCp <= 80) {
              setStatus('failed');
              setStatusMsg(
                `Lost the winning advantage (eval dropped to ${formatEvalCp(myScoreCp)}). Undo and try again!`,
              );
              return;
            }
          }

          // Play Stockfish's reply.
          const replyUci = oppEval.bestMoveUci;
          if (!replyUci || replyUci.length < 4) {
            return;
          }
          const replyChess = new Chess(fenAfterUser);
          const replyMove = replyChess.move({
            from: replyUci.slice(0, 2),
            to: replyUci.slice(2, 4),
            promotion: replyUci.length > 4 ? replyUci[4] : undefined,
          });
          if (!replyMove) return;

          setFenHistory((h) => [...h, fenAfterUser]);
          setMovesSan((m) => [...m, replyMove.san]);
          setFen(replyChess.fen());

          if (replyChess.isCheckmate()) {
            setStatus('failed');
            setStatusMsg('Stockfish checkmated you. Reset or undo to retry.');
          } else if (replyChess.isDraw() || replyChess.isStalemate()) {
            if (activeDrill.goal === 'draw') {
              finishDrill(
                activeDrill,
                nextTechniqueMoves,
                [...nextAllMovesSan, replyMove.san],
                `Draw held! You finished "${activeDrill.title}".`,
              );
            } else {
              setStatus('failed');
              setStatusMsg('Draw/stalemate! Reset or undo to finish the win.');
            }
          }
        } catch (err) {
          if (runIdRef.current !== runId) return;
          setError(err instanceof Error ? err.message : 'Stockfish failed to respond.');
        } finally {
          if (runIdRef.current === runId) setBusy(false);
        }
      })();

      return true;
    },
    [activeDrill, busy, fen, finishDrill, getEngine, movesSan, playerMoveCount, playerMoves, status],
  );

  const { requestPromotion, promotionPicker } = usePromotionPicker(
    useCallback(
      (from: string, to: string, piece: PromotionPiece) => {
        void executeDrop(from, to, piece);
      },
      [executeDrop],
    ),
  );

  const handleDrop = useCallback(
    (sourceSquare: string, targetSquare: string | null): boolean => {
      if (!targetSquare || busy || status !== 'playing') return false;
      // Promotion: open the picker; the move runs only on the user's choice,
      // and cancelling the picker cancels the move.
      if (requestPromotion(fen, sourceSquare, targetSquare)) return false;
      return executeDrop(sourceSquare, targetSquare, 'q');
    },
    [busy, executeDrop, fen, requestPromotion, status],
  );

  const handleNextDrill = useCallback(() => {
    setCustomDrill(null);
    const idx = visibleDrills.findIndex((d) => d.id === activeDrill.id);
    const next = visibleDrills[(idx + 1) % visibleDrills.length] ?? ENDGAME_DRILLS[0];
    setSelectedId(next.id);
  }, [activeDrill.id, visibleDrills]);

  const handleLoadCustomFen = useCallback(
    (rawFen?: string) => {
      const candidate = (rawFen ?? customFenInput).trim();
      if (!candidate) {
        setCustomFenError('Paste a FEN string first.');
        return;
      }
      let side: 'white' | 'black' = 'white';
      try {
        const probe = new Chess(candidate);
        side = probe.turn() === 'w' ? 'white' : 'black';
      } catch {
        setCustomFenError('Invalid FEN — please check piece placement and side to move.');
        return;
      }
      setCustomFenError(null);
      const goalLabel =
        customGoal === 'mate'
          ? 'Deliver checkmate'
          : customGoal === 'draw'
            ? 'Hold the draw for 10 moves'
            : 'Convert the advantage';
      setCustomDrill({
        id: `custom_${Date.now()}`,
        title: 'Custom position',
        category: 'rook',
        goal: customGoal,
        side,
        difficulty: 'Core',
        fen: candidate,
        prompt: `${goalLabel} as ${side} against Stockfish.`,
        keyConcept: 'Custom practice position — use Hint or Undo anytime to test ideas.',
        targetMoves: customGoal === 'draw' ? 10 : undefined,
      });
    },
    [customFenInput, customGoal],
  );

  const masteredCount = ENDGAME_DRILLS.filter((d) => mastered[d.id]).length;

  const { onSquareClick, onPieceDrop, squareStyles } = useClickToMove({
    fen,
    enabled: !busy && status === 'playing',
    turnColor: activeDrill.side,
    onMove: (from, to) => handleDrop(from, to),
  });

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {promotionPicker}
      {/* Left: Drill board */}
      <div className="lg:col-span-6 bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5 space-y-3">
        <div className="w-full max-w-[480px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
          <Chessboard
            options={{
              id: 'train-endgame-board',
              position: fen,
              boardOrientation: activeDrill.side,
              allowDragging: !busy && status === 'playing',
              onSquareClick,
              onPieceDrop,
              squareStyles,
              arrows: hintArrow
                ? [{ startSquare: hintArrow.from, endSquare: hintArrow.to, color: '#2563EB' }]
                : [],
              darkSquareStyle: { backgroundColor: '#B58863' },
              lightSquareStyle: { backgroundColor: '#F0D9B5' },
              showNotation: true,
              animationDurationInMs: 180,
            }}
          />
        </div>

        <div className="max-w-[480px] mx-auto flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleUndo}
              disabled={busy || fenHistory.length === 0}
              className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium bg-[#F8F8F6] border border-[#E5E5E0] text-[#14171A] rounded-md hover:bg-[#EFEFEA] disabled:opacity-40 cursor-pointer"
            >
              <Undo2 size={13} />
              Undo
            </button>
            <button
              type="button"
              onClick={() => void handleRequestHint()}
              disabled={busy || status !== 'playing'}
              className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium bg-[#F8F8F6] border border-[#E5E5E0] text-[#14171A] rounded-md hover:bg-[#EFEFEA] disabled:opacity-40 cursor-pointer"
            >
              <Lightbulb size={13} />
              Hint
            </button>
            <button
              type="button"
              onClick={() => resetDrill(activeDrill)}
              className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium bg-[#F8F8F6] border border-[#E5E5E0] text-[#14171A] rounded-md hover:bg-[#EFEFEA] cursor-pointer"
            >
              <RotateCcw size={13} />
              Reset
            </button>
          </div>
          {evalCp !== null && (
            <span className="font-mono text-xs text-[#4B5563] tabular-nums">
              Eval: {formatEvalCp(evalCp)}
            </span>
          )}
        </div>
      </div>

      {/* Right: Drill controls + library */}
      <div className="lg:col-span-6 space-y-4">
        <div className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-semibold text-[#14171A]">{activeDrill.title}</h3>
                {mastered[activeDrill.id] && (
                  <span className="text-[11px] font-semibold text-[#15803D]">Mastered</span>
                )}
              </div>
              <p className="mt-1 text-xs text-[#4B5563]">{activeDrill.prompt}</p>
            </div>
            <span className="px-2 py-0.5 text-[11px] font-medium rounded-md bg-[#F1F1ED] text-[#374151] whitespace-nowrap shrink-0">
              {activeDrill.difficulty} · {activeDrill.goal === 'draw' ? 'Hold draw' : activeDrill.goal === 'mate' ? 'Mate' : 'Win'}
            </span>
          </div>

          <div className="rounded-lg bg-[#FAF9F7] border border-[#EFEFEA] px-3 py-2.5 text-xs text-[#374151] leading-relaxed">
            <span className="font-semibold text-[#14171A]">Key idea: </span>
            {activeDrill.keyConcept}
          </div>

          {technique.hasTechnique && (
            <div className="rounded-lg border border-[#E5E5E0] px-3 py-2.5 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#14171A]">
                  <Target size={13} />
                  Technique check
                </span>
                <span className="text-[11px] font-mono text-[#5C6470] tabular-nums">
                  {technique.demonstratedCount}/{technique.totalCount} steps
                </span>
              </div>
              <ul className="space-y-1.5">
                {technique.steps.map((step) => (
                  <li key={step.def.id} className="flex items-start gap-1.5 text-xs">
                    {step.status === 'done' ? (
                      <CheckCircle2 size={14} className="shrink-0 mt-0.5 text-[#16A34A]" />
                    ) : (
                      <Circle size={14} className="shrink-0 mt-0.5 text-[#9CA3AF]" />
                    )}
                    <span className="text-[#374151]">
                      <span className="font-medium text-[#14171A]">{step.def.label}</span>
                      {step.status === 'waived' && (
                        <span className="text-[#6B7280]"> — not needed this game</span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
              {technique.nextStep && status === 'playing' && (
                <p className="text-[11px] text-[#4B5563] leading-relaxed">
                  Next:{' '}
                  <span className="font-medium text-[#14171A]">{technique.nextStep.label}</span>
                  {' — '}
                  {technique.nextStep.hint}
                </p>
              )}
              {technique.feedback.length > 0 && (
                <div className="pt-1 border-t border-[#EFEFEA]">
                  {technique.feedback.slice(-3).map((fb) => (
                    <p
                      key={`${fb.moveNumber}-${fb.san}`}
                      className="text-[11px] leading-relaxed text-[#4B5563] mt-1"
                    >
                      <span className="font-mono font-medium text-[#14171A]">
                        {fb.moveNumber}. {fb.san}
                      </span>
                      {' — '}
                      {fb.verdict === 'technique' ? (
                        <span className="text-[#15803D] font-medium">{fb.note}</span>
                      ) : (
                        <span>{fb.note}</span>
                      )}
                    </p>
                  ))}
                </div>
              )}
              <p className="text-[11px] text-[#6B7280] leading-relaxed">
                Mastered only counts when the technique is shown — winning the position
                another way finishes the drill but doesn’t master it.
              </p>
            </div>
          )}

          {showCct && status === 'playing' && (
            <CctChecklist value={cct} onChange={setCct} />
          )}

          {hintArrow && status === 'playing' && (
            <div className="text-xs text-[#1D4ED8] bg-[#EFF6FF] border border-[#BFDBFE] rounded-md px-3 py-2 font-medium">
              Hint: consider <span className="font-mono font-semibold">{hintArrow.san}</span> (blue arrow).
            </div>
          )}

          {activeDrill.goal === 'draw' && status === 'playing' && (
            <div className="text-xs text-[#5C6470] tabular-nums">
              Moves held: {playerMoveCount} / {activeDrill.targetMoves ?? 8}
            </div>
          )}

          {busy && (
            <div className="flex items-center gap-2 text-xs text-[#5C6470]">
              <Loader2 size={14} className="animate-spin" />
              Stockfish is responding...
            </div>
          )}

          {error && (
            <div role="alert" className="bg-[#FEF2F2] border border-[#FECACA] rounded-lg p-3 text-xs text-[#991B1B] flex items-start gap-2">
              <AlertCircle size={14} className="shrink-0 mt-0.5 text-[#C81E1E]" />
              <span>{error}</span>
            </div>
          )}

          {status !== 'playing' && (
            <div
              className={`rounded-lg p-3.5 border text-xs flex items-start gap-2 font-medium ${
                status === 'won'
                  ? techniquePassed
                    ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#14532D]'
                    : 'bg-[#FFFBEB] border-[#FDE68A] text-[#92400E]'
                  : 'bg-[#FEF2F2] border-[#FECACA] text-[#7F1D1D]'
              }`}
            >
              {status === 'won' ? (
                techniquePassed ? (
                  <CheckCircle2 size={15} className="shrink-0 mt-0.5 text-[#16A34A]" />
                ) : (
                  <AlertCircle size={15} className="shrink-0 mt-0.5 text-[#D97706]" />
                )
              ) : (
                <XCircle size={15} className="shrink-0 mt-0.5 text-[#DC2626]" />
              )}
              <span>{statusMsg}</span>
            </div>
          )}

          {movesSan.length > 0 && (
            <div className="text-[11px] font-mono text-[#4B5563] bg-[#F8F8F6] rounded-md px-3 py-2 break-words">
              {movesSan.join(' ')}
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleNextDrill}
              className="h-9 px-4 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer"
            >
              Next drill
            </button>
          </div>
        </div>

        {/* Drill selector list */}
        <div className="bg-white border border-[#E5E5E0] rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[#14171A]">
              Drill library ({masteredCount}/{ENDGAME_DRILLS.length} mastered)
            </span>
            <div className="inline-flex items-center p-0.5 bg-[#F1F1ED] rounded-lg">
              {(['all', 'checkmates', 'pawn', 'rook'] as const).map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setCategoryFilter(cat)}
                  className={`px-2 py-1 text-[11px] font-medium rounded cursor-pointer whitespace-nowrap ${
                    categoryFilter === cat
                      ? 'bg-white text-[#14171A] shadow-xs'
                      : 'text-[#5C6470] hover:text-[#14171A]'
                  }`}
                >
                  {cat === 'all' ? 'All' : ENDGAME_CATEGORY_LABELS[cat]}
                </button>
              ))}
            </div>
          </div>

          <ul className="divide-y divide-[#EFEFEA] max-h-[260px] overflow-y-auto">
            {visibleDrills.map((drill) => {
              const isSelected = drill.id === activeDrill.id;
              const isDone = Boolean(mastered[drill.id]);
              return (
                <li key={drill.id}>
                  <button
                    type="button"
                    onClick={() => {
                      setCustomDrill(null);
                      setSelectedId(drill.id);
                    }}
                    className={`w-full text-left px-2.5 py-2 flex items-center justify-between gap-2 text-xs transition-colors cursor-pointer ${
                      isSelected ? 'bg-[#EEF2F6] font-semibold text-[#14171A]' : 'hover:bg-[#FAF9F7] text-[#374151]'
                    }`}
                  >
                    <span className="truncate flex items-center gap-1.5">
                      {isDone && (
                        <CheckCircle2 size={13} className="shrink-0 text-[#16A34A]" />
                      )}
                      {drill.title}
                    </span>
                    <span className="text-[11px] font-mono text-[#6B7280] shrink-0">
                      {drill.difficulty}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        {/* Custom FEN Endgame Loader */}
        <div className="bg-white border border-[#E5E5E0] rounded-xl p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[#14171A]">Practice custom FEN</span>
            {customDrill && (
              <button
                type="button"
                onClick={() => setCustomDrill(null)}
                className="text-[11px] font-medium text-[#5C6470] hover:text-[#14171A] cursor-pointer"
              >
                Back to library
              </button>
            )}
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={customFenInput}
              onChange={(e) => {
                setCustomFenInput(e.target.value);
                if (customFenError) setCustomFenError(null);
              }}
              placeholder="Paste FEN (e.g. 8/5k2/8/4K3/8/8/4P3/8 w - - 0 1)"
              className="flex-1 h-8 px-2.5 text-xs font-mono bg-[#FAF9F7] border border-[#D1D5DB] rounded-lg text-[#14171A] focus:outline-none focus:border-[#14171A]"
            />
            <select
              aria-label="Custom drill goal"
              value={customGoal}
              onChange={(e) => setCustomGoal(e.target.value as 'win' | 'mate' | 'draw')}
              className="h-8 px-2 text-xs bg-[#FAF9F7] border border-[#D1D5DB] rounded-lg text-[#14171A] cursor-pointer"
            >
              <option value="win">Goal: Win</option>
              <option value="mate">Goal: Mate</option>
              <option value="draw">Goal: Draw</option>
            </select>
            <button
              type="button"
              onClick={() => handleLoadCustomFen()}
              className="h-8 px-3 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer whitespace-nowrap"
            >
              Load FEN
            </button>
          </div>
          {customFenError && (
            <p role="alert" className="text-[11px] text-[#B91C1C]">
              {customFenError}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            <span className="text-[#6B7280]">Quick load:</span>
            <button
              type="button"
              onClick={() => {
                const fen = '8/5pk1/8/8/8/5Q2/6K1/8 w - - 0 1';
                setCustomFenInput(fen);
                setCustomGoal('win');
                handleLoadCustomFen(fen);
              }}
              className="px-2 py-0.5 rounded bg-[#F1F1ED] text-[#374151] hover:bg-[#E5E5E0] cursor-pointer"
            >
              Queen vs Pawn
            </button>
            <button
              type="button"
              onClick={() => {
                const fen = '1k6/1P1K4/8/8/8/8/8/4R3 w - - 0 1';
                setCustomFenInput(fen);
                setCustomGoal('win');
                handleLoadCustomFen(fen);
              }}
              className="px-2 py-0.5 rounded bg-[#F1F1ED] text-[#374151] hover:bg-[#E5E5E0] cursor-pointer"
            >
              Lucena Rook
            </button>
            <button
              type="button"
              onClick={() => {
                const fen = '8/8/8/4k3/8/4K3/4P3/8 w - - 0 1';
                setCustomFenInput(fen);
                setCustomGoal('win');
                handleLoadCustomFen(fen);
              }}
              className="px-2 py-0.5 rounded bg-[#F1F1ED] text-[#374151] hover:bg-[#E5E5E0] cursor-pointer"
            >
              K+P Opposition
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
