import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Crosshair,
  ExternalLink,
  Eye,
  EyeOff,
  Loader2,
  MessageSquare,
  RotateCw,
  Swords,
} from 'lucide-react';
import { PUZZLE_TOLERANCE_CP } from '../config.ts';
import type {
  EvaluatedMove,
  MoveExplanation,
  PlayerColor,
  ThoughtNoteRecord,
} from '../types/chess.ts';
import {
  formatDropCp,
  formatEvalCp,
  formatMoveLabel,
} from '../services/analysisService.ts';
import {
  PV_SAN_LIMIT,
  pvUciToSan,
  StockfishEngineWorker,
} from '../services/engineWorker.ts';
import { enrichCloudFlaggedMove } from '../utils/cloudMovePosition.ts';
import {
  determineGamePhase,
  THEME_LABELS,
  THINKING_ERROR_LABELS,
} from '../services/coachExplanation.ts';
import { MoveBadge } from './MoveBadge.tsx';
import { classifyFlaggedMoveChessCom } from '../utils/moveNotation.ts';
import { usePromotionPicker } from './PromotionPicker.tsx';
import { hasDifferentPromotion, type PromotionPiece } from '../utils/promotion.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';

interface BoardInspectorProps {
  move: EvaluatedMove | null;
  currentIndex: number;
  totalMoves: number;
  explanation: MoveExplanation | null;
  thoughtNote: ThoughtNoteRecord | null;
  isExplainingThisMove: boolean;
  isAnyExplanationLoading: boolean;
  explainError: string | null;
  onSaveThought: (move: EvaluatedMove, note: string, skipped: boolean) => void;
  onExplain: (move: EvaluatedMove, thoughtText?: string) => void;
  onAskAboutPosition: (fen: string) => void;
  onPrev: () => void;
  onNext: () => void;
}

const STARTING_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function formatClock(seconds?: number): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return '—';
  const total = Math.max(0, Math.round(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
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

function buildThreatFen(fenBefore: string): { fen: string | null; reason?: string } {
  try {
    const chess = new Chess(fenBefore);
    if (chess.inCheck()) {
      return {
        fen: null,
        reason: 'You are in check — their immediate threat is the check on your king.',
      };
    }
    const parts = chess.fen().split(' ');
    if (parts.length < 4) {
      return { fen: null, reason: 'Could not read position FEN.' };
    }
    parts[1] = parts[1] === 'w' ? 'b' : 'w';
    parts[3] = '-';
    const flippedFen = parts.join(' ');
    const flipped = new Chess(flippedFen);
    if (flipped.inCheck()) {
      return { fen: null, reason: 'Cannot simulate a free opponent move from this position.' };
    }
    return { fen: flipped.fen() };
  } catch {
    return { fen: null, reason: 'Could not simulate opponent threat for this position.' };
  }
}

export function BoardInspector({
  move,
  currentIndex,
  totalMoves,
  explanation,
  thoughtNote,
  isExplainingThisMove,
  isAnyExplanationLoading,
  explainError,
  onSaveThought,
  onExplain,
  onAskAboutPosition,
  onPrev,
  onNext,
}: BoardInspectorProps) {
  const [viewMode, setViewMode] = useState<'before' | 'after' | 'best_line' | 'punishment' | 'threat'>('before');
  const [lineStepIndex, setLineStepIndex] = useState(0);
  const [manualOrientation, setManualOrientation] = useState<PlayerColor | null>(null);
  const [draftThought, setDraftThought] = useState('');
  const [thoughtStepDone, setThoughtStepDone] = useState(false);

  // Lazy shared Stockfish worker for punishment playback, threat check & blind retry grading
  const engineRef = useRef<StockfishEngineWorker | null>(null);
  useEffect(() => {
    return () => {
      engineRef.current?.terminate();
      engineRef.current = null;
    };
  }, []);

  const getEngine = useCallback(() => {
    if (!engineRef.current) {
      engineRef.current = new StockfishEngineWorker();
    }
    return engineRef.current;
  }, []);

  const [punishmentCache, setPunishmentCache] = useState<
    Record<string, { steps: LineStep[]; evalAfterCp: number }>
  >({});
  const [punishmentLoading, setPunishmentLoading] = useState(false);
  const [punishmentError, setPunishmentError] = useState<string | null>(null);

  const [threatCache, setThreatCache] = useState<
    Record<string, { steps: LineStep[]; threatFen: string }>
  >({});
  const [threatLoading, setThreatLoading] = useState(false);
  const [threatError, setThreatError] = useState<string | null>(null);

  // Blind retry state
  const [blindMode, setBlindMode] = useState(false);
  const [blindRevealed, setBlindRevealed] = useState(false);
  const [blindChecking, setBlindChecking] = useState(false);
  const [blindTryFen, setBlindTryFen] = useState<string | null>(null);
  const [blindFeedback, setBlindFeedback] = useState<{
    status: 'best' | 'good' | 'wrong';
    san: string;
    from: string;
    to: string;
    diffCp: number;
    message: string;
  } | null>(null);

  useEffect(() => {
    setViewMode('before');
    setLineStepIndex(0);
    setManualOrientation(null);
    setDraftThought(thoughtNote?.note ?? '');
    setThoughtStepDone(Boolean(thoughtNote));
    setPunishmentError(null);
    setThreatError(null);
    setBlindRevealed(false);
    setBlindTryFen(null);
    setBlindFeedback(null);
  }, [move?.id, thoughtNote]);

  // Supabase-loaded flagged moves carry no FEN, so the board below would
  // silently show the starting position (the same hole as the Train drill).
  // Rebuild the position from the game's PGN, plus the best move from the
  // on-device engine (the server stores none), before the board renders
  // it. `displayMove` is the move actually shown: the stored one when it
  // carries a position, the rebuilt one for cloud moves, null while the
  // rebuild is still running (the board shows a loading state, never
  // startpos). Metadata (label, opponent, thought notes) keeps using the
  // raw `move` prop, which is complete even for cloud moves.
  const [enrichedMove, setEnrichedMove] = useState<EvaluatedMove | null>(null);
  const [movePositionLoading, setMovePositionLoading] = useState(false);
  const [movePositionError, setMovePositionError] = useState<string | null>(null);

  useEffect(() => {
    if (!move || move.fenBefore) {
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
        const ready = await enrichCloudFlaggedMove(move, (fen, depth) =>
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
  }, [move, getEngine]);

  const displayMove = move?.fenBefore ? move : enrichedMove;

  const hideSolution = Boolean(move && blindMode && !blindRevealed);
  const orientation: PlayerColor = manualOrientation ?? move?.playerColor ?? 'white';

  const bestLineSteps = useMemo(() => {
    if (!displayMove?.fenBefore) return [];
    const uciList = displayMove.pvUci?.length > 0 ? displayMove.pvUci : [displayMove.bestMoveUci];
    return buildLineSteps(displayMove.fenBefore, uciList, 6);
  }, [displayMove]);

  const activePunishment = move ? punishmentCache[move.id] ?? null : null;
  const activeThreat = move ? threatCache[move.id] ?? null : null;
  const activeSteps =
    viewMode === 'best_line'
      ? bestLineSteps
      : viewMode === 'punishment'
        ? activePunishment?.steps ?? []
        : viewMode === 'threat'
          ? activeThreat?.steps ?? []
          : [];

  const handleLoadPunishment = useCallback(async () => {
    if (!displayMove || punishmentLoading) return;
    setThreatError(null);
    if (punishmentCache[displayMove.id]) {
      setViewMode('punishment');
      setLineStepIndex(0);
      return;
    }
    setPunishmentLoading(true);
    setPunishmentError(null);
    try {
      const engine = getEngine();
      const evalRes = await engine.evaluatePosition(displayMove.fenAfter, 12);
      const steps = buildLineSteps(displayMove.fenAfter, evalRes.pv, 6);
      if (steps.length === 0) {
        setPunishmentError('No follow-up line available (game may be over after this move).');
        return;
      }
      setPunishmentCache((prev) => ({
        ...prev,
        [displayMove.id]: {
          steps,
          evalAfterCp: -evalRes.scoreCp,
        },
      }));
      setViewMode('punishment');
      setLineStepIndex(0);
    } catch (err) {
      setPunishmentError(
        err instanceof Error ? err.message : 'Could not compute opponent punishment line.',
      );
    } finally {
      setPunishmentLoading(false);
    }
  }, [getEngine, displayMove, punishmentCache, punishmentLoading]);

  const handleLoadThreat = useCallback(async () => {
    if (!displayMove || threatLoading) return;
    setPunishmentError(null);
    if (threatCache[displayMove.id]) {
      setViewMode('threat');
      setLineStepIndex(0);
      return;
    }
    const flipped = buildThreatFen(displayMove.fenBefore);
    if (!flipped.fen) {
      setThreatError(flipped.reason ?? 'Could not compute opponent threat.');
      return;
    }
    setThreatLoading(true);
    setThreatError(null);
    try {
      const engine = getEngine();
      const evalRes = await engine.evaluatePosition(flipped.fen, 12);
      const steps = buildLineSteps(flipped.fen, evalRes.pv, 4);
      if (steps.length === 0) {
        setThreatError('No clear immediate threat found.');
        return;
      }
      setThreatCache((prev) => ({
        ...prev,
        [displayMove.id]: { steps, threatFen: flipped.fen! },
      }));
      setViewMode('threat');
      setLineStepIndex(0);
    } catch (err) {
      setThreatError(
        err instanceof Error ? err.message : 'Could not compute opponent threat.',
      );
    } finally {
      setThreatLoading(false);
    }
  }, [getEngine, displayMove, threatCache, threatLoading]);

  const executeBlindDrop = useCallback(
    (sourceSquare: string, targetSquare: string, promotion: PromotionPiece): boolean => {
      if (!displayMove || !hideSolution || blindChecking) return false;
      const chess = new Chess(displayMove.fenBefore);
      let played;
      try {
        played = chess.move({ from: sourceSquare, to: targetSquare, promotion });
      } catch {
        return false;
      }
      if (!played) return false;

      const playedUci = `${played.from}${played.to}${played.promotion ?? ''}`;
      const fenAfter = chess.fen();
      setBlindTryFen(fenAfter);
      setBlindChecking(true);

      void (async () => {
        try {
          if (playedUci === displayMove.bestMoveUci) {
            setBlindFeedback({
              status: 'best',
              san: played.san,
              from: played.from,
              to: played.to,
              diffCp: 0,
              message: `Best move! You found Stockfish's #1 move (${played.san}).`,
            });
            setBlindRevealed(true);
            return;
          }
          const engine = getEngine();
          const afterEval = await engine.evaluatePosition(fenAfter, 12);
          const myScoreCp = -afterEval.scoreCp;
          const diffCp = Math.max(0, Math.round(displayMove.evalBeforeCp - myScoreCp));
          // A different promotion piece is a different move: it must not
          // pass on the centipawn tolerance even if the evals are close.
          if (diffCp <= PUZZLE_TOLERANCE_CP && !hasDifferentPromotion(playedUci, displayMove.bestMoveUci)) {
            setBlindFeedback({
              status: 'good',
              san: played.san,
              from: played.from,
              to: played.to,
              diffCp,
              message: `Good alternative! ${played.san} is within ${diffCp} cp of Stockfish's best move (${displayMove.bestMoveSan}).`,
            });
          } else {
            setBlindFeedback({
              status: 'wrong',
              san: played.san,
              from: played.from,
              to: played.to,
              diffCp,
              message: `Not quite — ${played.san} drops ${(diffCp / 100).toFixed(2)} pawns vs ${displayMove.bestMoveSan}.`,
            });
          }
          setBlindRevealed(true);
        } catch {
          setBlindRevealed(true);
        } finally {
          setBlindChecking(false);
        }
      })();

      return true;
    },
    [blindChecking, displayMove, getEngine, hideSolution],
  );

  const { requestPromotion, promotionPicker } = usePromotionPicker(
    useCallback(
      (from: string, to: string, piece: PromotionPiece) => {
        void executeBlindDrop(from, to, piece);
      },
      [executeBlindDrop],
    ),
  );

  const handleBlindDrop = useCallback(
    (sourceSquare: string, targetSquare: string | null): boolean => {
      if (!displayMove || !targetSquare || !hideSolution || blindChecking) return false;
      if (requestPromotion(displayMove.fenBefore, sourceSquare, targetSquare)) return false;
      return executeBlindDrop(sourceSquare, targetSquare, 'q');
    },
    [blindChecking, displayMove, executeBlindDrop, hideSolution, requestPromotion],
  );

  // null = no position ready yet (cloud move still rebuilding, or the
  // rebuild failed). It must NEVER fall back to the starting position:
  // the old `?? STARTING_FEN` here showed the startpos board for every
  // cloud-loaded flagged move. The board card renders a loading /
  // unavailable state instead; the only startpos board left is the
  // no-move-selected empty state in the render below.
  const position = useMemo(() => {
    if (!displayMove) return null;
    if (hideSolution) return blindTryFen ?? displayMove.fenBefore ?? null;
    if (viewMode === 'before') return displayMove.fenBefore ?? null;
    if (viewMode === 'after') return displayMove.fenAfter ?? null;
    if (activeSteps.length > 0) {
      if (lineStepIndex <= 0) return activeSteps[0].fenBefore;
      const clamped = Math.min(activeSteps.length - 1, lineStepIndex - 1);
      return activeSteps[clamped].fenAfter;
    }
    return (viewMode === 'punishment' ? displayMove.fenAfter : displayMove.fenBefore) ?? null;
  }, [activeSteps, blindTryFen, displayMove, hideSolution, lineStepIndex, viewMode]);

  const arrows = useMemo(() => {
    if (!displayMove || hideSolution) return [];
    if (viewMode === 'after') return [];
    if (viewMode === 'best_line' || viewMode === 'punishment' || viewMode === 'threat') {
      if (activeSteps.length === 0) return [];
      const idx = Math.min(activeSteps.length - 1, Math.max(0, lineStepIndex));
      if (lineStepIndex >= activeSteps.length) return [];
      const step = activeSteps[idx];
      const arrowColor =
        viewMode === 'punishment' || viewMode === 'threat'
          ? step.color === displayMove.playerColor
            ? '#16A34A'
            : '#DC2626'
          : step.color === displayMove.playerColor
            ? '#16A34A'
            : '#2563EB';
      return [{ startSquare: step.from, endSquare: step.to, color: arrowColor }];
    }
    const isBlunder = displayMove.classification === 'blunder';
    const playedColor = isBlunder ? '#DC2626' : '#D97706';
    // Supabase-loaded flagged moves carry no from/to squares (the server
    // stores only SAN + evals), so bestFrom/bestTo/playedFrom/playedTo
    // are undefined. react-chessboard's Arrows calls `.match` on each
    // square and throws during render on an undefined one — that crashed
    // the whole app on first load as soon as the Review tab auto-selected
    // the first flagged move. Only draw arrows whose squares are present;
    // a missing arrow is far better than a crashed app.
    const list: Array<{ startSquare: string; endSquare: string; color: string }> = [
      { startSquare: displayMove.bestFrom, endSquare: displayMove.bestTo, color: '#16A34A' },
      { startSquare: displayMove.playedFrom, endSquare: displayMove.playedTo, color: playedColor },
    ];
    if (blindFeedback && blindFeedback.status !== 'best') {
      list.push({
        startSquare: blindFeedback.from,
        endSquare: blindFeedback.to,
        color: blindFeedback.status === 'good' ? '#0284C7' : '#7C3AED',
      });
    }
    // Final guard: never hand react-chessboard an arrow with a missing
    // square — its Arrows component calls `.match` on each square and
    // throws during render.
    return list.filter(
      (a) =>
        typeof a.startSquare === 'string' &&
        a.startSquare.length >= 2 &&
        typeof a.endSquare === 'string' &&
        a.endSquare.length >= 2,
    );
  }, [activeSteps, blindFeedback, displayMove, hideSolution, lineStepIndex, viewMode]);

  const squareStyles = useMemo(() => {
    if (!displayMove || hideSolution) return {};
    const isBlunder = displayMove.classification === 'blunder';
    const playedTint = isBlunder ? 'rgba(220, 38, 38, 0.22)' : 'rgba(217, 119, 6, 0.22)';
    const bestTint = 'rgba(22, 163, 74, 0.22)';

    if (viewMode === 'best_line' || viewMode === 'punishment' || viewMode === 'threat') {
      if (activeSteps.length === 0) return {};
      const lastPlayedIdx = lineStepIndex - 1;
      if (lastPlayedIdx >= 0 && lastPlayedIdx < activeSteps.length) {
        const s = activeSteps[lastPlayedIdx];
        const tint =
          (viewMode === 'punishment' || viewMode === 'threat') && s.color !== displayMove.playerColor
            ? 'rgba(220, 38, 38, 0.22)'
            : 'rgba(22, 163, 74, 0.2)';
        return {
          [s.from]: { backgroundColor: tint },
          [s.to]: { backgroundColor: tint },
        };
      }
      return {};
    }

    if (viewMode === 'after') {
      return {
        [displayMove.playedFrom]: { backgroundColor: playedTint },
        [displayMove.playedTo]: { backgroundColor: playedTint },
      };
    }

    return {
      [displayMove.bestTo]: { backgroundColor: bestTint },
      [displayMove.playedFrom]: { backgroundColor: playedTint },
      [displayMove.playedTo]: { backgroundColor: playedTint },
    };
  }, [activeSteps, displayMove, hideSolution, lineStepIndex, viewMode]);

  const pvSanMoves = useMemo(() => {
    if (!displayMove) return [];
    if (Array.isArray(displayMove.pvSan) && displayMove.pvSan.length > 0) {
      return displayMove.pvSan.slice(0, PV_SAN_LIMIT);
    }
    return pvUciToSan(displayMove.fenBefore, displayMove.pvUci, PV_SAN_LIMIT);
  }, [displayMove]);

  const gamePhase = useMemo(() => {
    if (!displayMove) return null;
    return displayMove.gamePhase ?? determineGamePhase(displayMove.moveNumber, displayMove.fenBefore);
  }, [displayMove]);

  const handleFlip = () => {
    setManualOrientation((current) => {
      const active = current ?? move?.playerColor ?? 'white';
      return active === 'white' ? 'black' : 'white';
    });
  };

  const handleSaveThoughtAndStay = () => {
    const target = displayMove ?? move;
    if (!target) return;
    const cleaned = draftThought.trim();
    onSaveThought(target, cleaned, cleaned.length === 0);
    setThoughtStepDone(true);
  };

  const handleSkipThought = () => {
    const target = displayMove ?? move;
    if (!target) return;
    setDraftThought('');
    onSaveThought(target, '', true);
    setThoughtStepDone(true);
  };

  const handleTriggerExplain = () => {
    const target = displayMove ?? move;
    if (!target) return;
    const cleaned = draftThought.trim();
    if (!thoughtStepDone) {
      onSaveThought(target, cleaned, cleaned.length === 0);
      setThoughtStepDone(true);
    }
    onExplain(target, cleaned.length > 0 ? cleaned : undefined);
  };

  const { onSquareClick, onPieceDrop, squareStyles: clickSquareStyles } = useClickToMove({
    // '' is never a real position: the hook wraps every Chess(fen) in a
    // try/catch, and it is disabled (and the board unrendered) while the
    // position is null, so no move can be played from a placeholder.
    fen: position ?? '',
    enabled: hideSolution && !blindChecking && Boolean(displayMove),
    turnColor: displayMove?.playerColor,
    onMove: (from, to) => handleBlindDrop(from, to),
    customSquareStyles: squareStyles,
  });

  return (
    <aside
      aria-label="Position inspector"
      className="bg-white border border-[#E5E5E0] rounded-xl overflow-hidden lg:sticky lg:top-6"
    >
      {promotionPicker}
      {/* Header */}
      <div className="px-4 py-3 border-b border-[#E5E5E0] flex items-center justify-between gap-3">
        <div className="min-w-0">
          {move ? (
            <div className="flex items-center gap-2">
              <MoveBadge
                classification={classifyFlaggedMoveChessCom(move)}
                size="sm"
                showLabel
              />
              <span className="text-[#D1D5DB]" aria-hidden="true">
                ·
              </span>
              <span className="text-xs font-mono font-medium text-[#14171A] tabular-nums truncate">
                {formatMoveLabel(move.moveNumber, move.playerColor, move.playedMoveSan)}
              </span>
            </div>
          ) : (
            <span className="text-[13px] font-semibold text-[#14171A]">Position viewer</span>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onPrev}
            disabled={!move || currentIndex <= 0}
            aria-label="Previous flagged move"
            className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-[#E5E5E0] text-[#374151] hover:bg-[#F6F6F4] disabled:opacity-35 disabled:cursor-not-allowed transition-colors cursor-pointer"
          >
            <ArrowLeft size={14} />
          </button>
          <button
            type="button"
            onClick={onNext}
            disabled={!move || currentIndex >= totalMoves - 1}
            aria-label="Next flagged move"
            className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-[#E5E5E0] text-[#374151] hover:bg-[#F6F6F4] disabled:opacity-35 disabled:cursor-not-allowed transition-colors cursor-pointer"
          >
            <ArrowRight size={14} />
          </button>
          <button
            type="button"
            onClick={() => {
              setBlindMode((v) => {
                const next = !v;
                if (next) {
                  setBlindRevealed(false);
                  setBlindTryFen(null);
                  setBlindFeedback(null);
                  setViewMode('before');
                }
                return next;
              });
            }}
            title={blindMode ? 'Exit blind retry mode' : 'Hide solution and guess the best move'}
            aria-label={blindMode ? 'Disable blind retry' : 'Enable blind retry'}
            className={`h-8 px-2 inline-flex items-center gap-1 rounded-md border text-[11px] font-medium transition-colors cursor-pointer ml-1 ${
              blindMode
                ? 'bg-[#14171A] text-white border-[#14171A]'
                : 'border-[#E5E5E0] text-[#374151] hover:bg-[#F6F6F4]'
            }`}
          >
            {blindMode ? <EyeOff size={12} /> : <Eye size={12} />}
            <span className="hidden sm:inline">Blind</span>
          </button>
          <button
            type="button"
            onClick={handleFlip}
            aria-label="Flip board orientation"
            title="Flip board"
            className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-[#E5E5E0] text-[#374151] hover:bg-[#F6F6F4] transition-colors cursor-pointer"
          >
            <RotateCw size={14} />
          </button>
        </div>
      </div>

      {/* Board — a missing position never renders as the starting position.
          Loading: the cloud move's position is being rebuilt from its PGN.
          Unavailable: the rebuild failed (the game could not be loaded or
          the PGN could not be replayed). No move selected: the empty
          startpos board, as before — there is no game position to show. */}
      <div className="p-4 bg-[#FAF9F7]">
        {move && movePositionLoading ? (
          <div className="w-full max-w-[440px] mx-auto aspect-square rounded-md border border-[#D6CFC2] bg-white flex flex-col items-center justify-center gap-2 text-center px-6">
            <Loader2 size={20} className="animate-spin text-[#5C6470]" />
            <p className="text-sm font-medium text-[#14171A]">Loading position…</p>
            <p className="text-xs text-[#6B7280]">Rebuilding this move from your game.</p>
          </div>
        ) : move && position === null ? (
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
                id: 'chess-coach-board',
                position: position ?? STARTING_FEN,
                boardOrientation: orientation,
                allowDragging: hideSolution && !blindChecking,
                onSquareClick,
                onPieceDrop,
                allowDrawingArrows: true,
                clearArrowsOnPositionChange: true,
                arrows,
                squareStyles: clickSquareStyles,
                darkSquareStyle: { backgroundColor: '#B58863' },
                lightSquareStyle: { backgroundColor: '#F0D9B5' },
                showNotation: true,
                animationDurationInMs: 180,
              }}
            />
          </div>
        )}
      </div>

      {/* Details */}
      {move ? (
        <div className="p-4 border-t border-[#E5E5E0] space-y-4">
          {hideSolution ? (
            <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] p-3.5 space-y-2.5 text-xs">
              <div className="font-medium text-[#14171A]">
                Blind retry: find a better move for{' '}
                <span className="capitalize">{move.playerColor}</span>
              </div>
              <p className="text-[#5C6470]">
                Drag a piece on the board to test your idea. Stockfish will grade it before revealing the answer.
              </p>
              {blindChecking && (
                <div className="flex items-center gap-1.5 text-[#374151]">
                  <Loader2 size={13} className="animate-spin" />
                  Checking your move...
                </div>
              )}
              <button
                type="button"
                onClick={() => setBlindRevealed(true)}
                className="h-8 px-3 text-xs font-medium bg-white border border-[#D1D5DB] rounded-md text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
              >
                Reveal answer
              </button>
            </div>
          ) : (
            <>
              {blindFeedback && (
                <div
                  className={`rounded-lg px-3 py-2 text-xs border font-medium ${
                    blindFeedback.status === 'best'
                      ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#14532D]'
                      : blindFeedback.status === 'good'
                        ? 'bg-[#F0F9FF] border-[#BAE6FD] text-[#0C4A6E]'
                        : 'bg-[#FEF2F2] border-[#FECACA] text-[#7F1D1D]'
                  }`}
                >
                  {blindFeedback.message}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div
                  role="group"
                  aria-label="Position moment"
                  className="inline-flex flex-wrap items-center p-0.5 bg-[#F1F1ED] rounded-lg"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setViewMode('before');
                      setLineStepIndex(0);
                    }}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      viewMode === 'before'
                        ? 'bg-white text-[#14171A] shadow-xs'
                        : 'text-[#5C6470] hover:text-[#14171A]'
                    }`}
                  >
                    Before
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setViewMode('after');
                      setLineStepIndex(0);
                    }}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      viewMode === 'after'
                        ? 'bg-white text-[#14171A] shadow-xs'
                        : 'text-[#5C6470] hover:text-[#14171A]'
                    }`}
                  >
                    After
                  </button>
                  {bestLineSteps.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setViewMode('best_line');
                        setLineStepIndex(0);
                      }}
                      className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        viewMode === 'best_line'
                          ? 'bg-white text-[#15803D] shadow-xs'
                          : 'text-[#5C6470] hover:text-[#14171A]'
                      }`}
                    >
                      Best line
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleLoadPunishment()}
                    disabled={punishmentLoading}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer inline-flex items-center gap-1 disabled:opacity-50 ${
                      viewMode === 'punishment'
                        ? 'bg-white text-[#C81E1E] shadow-xs'
                        : 'text-[#5C6470] hover:text-[#14171A]'
                    }`}
                  >
                    {punishmentLoading ? (
                      <Loader2 size={11} className="animate-spin" />
                    ) : (
                      <Swords size={11} />
                    )}
                    Why it loses
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleLoadThreat()}
                    disabled={threatLoading}
                    title="Ask Stockfish what the opponent would play if you did nothing"
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer inline-flex items-center gap-1 disabled:opacity-50 ${
                      viewMode === 'threat'
                        ? 'bg-white text-[#C81E1E] shadow-xs'
                        : 'text-[#5C6470] hover:text-[#14171A]'
                    }`}
                  >
                    {threatLoading ? (
                      <Loader2 size={11} className="animate-spin" />
                    ) : (
                      <Crosshair size={11} />
                    )}
                    Their threat
                  </button>
                </div>

                {totalMoves > 0 && currentIndex >= 0 && (
                  <span className="text-xs font-mono text-[#6B7280] tabular-nums">
                    {currentIndex + 1} / {totalMoves}
                  </span>
                )}
              </div>

              {(punishmentError || threatError) && (
                <div role="alert" className="text-[11px] text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] rounded-md px-2.5 py-1.5">
                  {punishmentError ?? threatError}
                </div>
              )}

              {/* Interactive line stepper for Best line / Punishment / Threat playback */}
              {(viewMode === 'best_line' || viewMode === 'punishment' || viewMode === 'threat') && activeSteps.length > 0 && (
                <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] p-2.5 space-y-2">
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="font-semibold text-[#14171A]">
                      {viewMode === 'best_line'
                        ? 'Best line playback'
                        : viewMode === 'threat'
                          ? 'If you passed, opponent threatened'
                          : `Opponent punishment after ${move.playedMoveSan}`}
                    </span>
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
                          setLineStepIndex((i) => Math.min(activeSteps.length, i + 1))
                        }
                        disabled={lineStepIndex >= activeSteps.length}
                        aria-label="Step line forward"
                        className="h-6 w-6 inline-flex items-center justify-center rounded border border-[#D1D5DB] bg-white text-[#14171A] disabled:opacity-35 cursor-pointer"
                      >
                        <ChevronRight size={13} />
                      </button>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {activeSteps.map((step, idx) => {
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

              <div className="grid grid-cols-3 gap-3 py-3 border-y border-[#EFEFEA]">
                <div>
                  <div className="text-[11px] font-medium text-[#6B7280]">My move</div>
                  <div
                    className={`mt-1 font-mono text-sm font-semibold flex items-center gap-1.5 ${
                      move.classification === 'blunder' ? 'text-[#C81E1E]' : 'text-[#B45309]'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`inline-block h-2 w-2 rounded-sm ${
                        move.classification === 'blunder' ? 'bg-[#DC2626]' : 'bg-[#D97706]'
                      }`}
                    />
                    {move.playedMoveSan}
                  </div>
                </div>

                <div>
                  <div className="text-[11px] font-medium text-[#6B7280]">Engine best</div>
                  <div className="mt-1 font-mono text-sm font-semibold text-[#15803D] flex items-center gap-1.5">
                    <span aria-hidden="true" className="inline-block h-2 w-2 rounded-sm bg-[#16A34A]" />
                    {displayMove?.bestMoveSan ?? move.bestMoveSan ?? '—'}
                  </div>
                </div>

                <div className="text-right">
                  <div className="text-[11px] font-medium text-[#6B7280]">Eval drop</div>
                  <div className="mt-1 font-mono text-sm font-semibold text-[#14171A] tabular-nums">
                    {formatDropCp(move.evalDrop)}
                  </div>
                </div>
              </div>

              <div className="space-y-1.5 text-xs text-[#4B5563]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[#6B7280]">Eval (my perspective)</span>
                  <span className="font-mono font-medium text-[#14171A] tabular-nums">
                    {formatEvalCp(move.evalBeforeCp)} → {formatEvalCp(move.evalAfterCp)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[#6B7280]">Phase</span>
                  <span className="text-[#14171A] capitalize">{gamePhase}</span>
                </div>
                {(typeof move.clockRemainingSec === 'number' ||
                  typeof move.timeSpentSec === 'number') && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[#6B7280]">Clock</span>
                    <span
                      className={`font-mono tabular-nums ${
                        move.isTimePressure || move.isImpulseMove ? 'text-[#C81E1E] font-medium' : 'text-[#14171A]'
                      }`}
                    >
                      {typeof move.timeSpentSec === 'number' ? `${move.timeSpentSec.toFixed(1)}s spent` : '—'}
                      {' · '}
                      {formatClock(move.clockRemainingSec)} left
                      {move.isClockScramble
                        ? ' (scramble)'
                        : move.isImpulseMove
                          ? ' (impulse)'
                          : move.isTimePressure
                            ? ' (time pressure)'
                            : ''}
                    </span>
                  </div>
                )}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[#6B7280]">Opponent</span>
                  <span className="font-medium text-[#14171A] truncate max-w-[220px] tabular-nums">
                    {move.opponent} ({move.opponentRating})
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[#6B7280]">Opening</span>
                  <span className="text-[#14171A] truncate max-w-[220px]" title={move.opening}>
                    {move.opening}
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
            </>
          )}

          {/* Phase 2 Thought Capture + Phase 1 Explanation */}
          <div className={`pt-3 border-t border-[#EFEFEA] space-y-3 ${hideSolution ? 'hidden' : ''}`}>
            {explanation ? (
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[#14171A]">
                    Coach explanation
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded-md bg-[#F1F1ED] text-[#374151] border border-[#E5E5E0] whitespace-nowrap shrink-0">
                      {THEME_LABELS[explanation.theme] ?? explanation.theme}
                    </span>
                    {explanation.thinking_error && (
                      <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded-md bg-[#FEF3C7] text-[#92400E] border border-[#FDE68A] whitespace-nowrap shrink-0">
                        {THINKING_ERROR_LABELS[explanation.thinking_error] ??
                          explanation.thinking_error}
                      </span>
                    )}
                  </div>
                </div>

                {thoughtNote?.note && (
                  <p className="text-xs text-[#5C6470] italic">
                    Your thought: &ldquo;{thoughtNote.note}&rdquo;
                  </p>
                )}

                <p className="text-[13px] leading-relaxed text-[#1F2937]">
                  {explanation.explanation}
                </p>

                {explanation.reasoning_feedback && (
                  <div className="bg-[#FFFBEB] border border-[#FDE68A] rounded-lg px-3 py-2 text-xs leading-relaxed text-[#78350F]">
                    <span className="font-semibold">Reasoning feedback: </span>
                    {explanation.reasoning_feedback}
                  </div>
                )}

                <div className="bg-[#FAF9F7] border border-[#EFEFEA] rounded-lg px-3 py-2.5 text-xs leading-relaxed text-[#14171A]">
                  <span className="font-semibold">Lesson: </span>
                  {explanation.lesson}
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                {!thoughtStepDone ? (
                  <div className="space-y-2">
                    <label
                      htmlFor="thought-capture-input"
                      className="block text-xs font-medium text-[#374151]"
                    >
                      What were you thinking when you played this move?
                    </label>
                    <textarea
                      id="thought-capture-input"
                      rows={2}
                      value={draftThought}
                      onChange={(e) => setDraftThought(e.target.value)}
                      placeholder="e.g., I wanted to trade bishops and didn't see the fork..."
                      className="w-full px-3 py-2 text-xs bg-[#F8F8F6] border border-[#E5E5E0] rounded-lg text-[#14171A] placeholder:text-[#9CA3AF] focus:bg-white focus:border-[#14171A] focus:outline-none resize-none"
                    />
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleTriggerExplain}
                        disabled={isAnyExplanationLoading}
                        className="flex-1 h-9 inline-flex items-center justify-center gap-1.5 px-3 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] disabled:opacity-50 disabled:cursor-not-allowed transition-colors cursor-pointer"
                      >
                        {isExplainingThisMove ? (
                          <>
                            <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                            Explaining...
                          </>
                        ) : (
                          'Save & Explain this'
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={handleSaveThoughtAndStay}
                        className="h-9 px-3 text-xs font-medium text-[#374151] bg-[#F8F8F6] border border-[#E5E5E0] rounded-lg hover:bg-[#EFEFEA] transition-colors cursor-pointer whitespace-nowrap"
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={handleSkipThought}
                        className="h-9 px-3 text-xs font-medium text-[#5C6470] hover:text-[#14171A] transition-colors cursor-pointer whitespace-nowrap"
                      >
                        Skip
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2 text-xs text-[#5C6470]">
                      <span className="truncate">
                        {draftThought.trim()
                          ? `Saved thought: "${draftThought.trim()}"`
                          : 'Thought skipped'}
                      </span>
                      <button
                        type="button"
                        onClick={() => setThoughtStepDone(false)}
                        className="text-xs font-medium text-[#14171A] hover:underline shrink-0 cursor-pointer"
                      >
                        Edit
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={handleTriggerExplain}
                      disabled={isAnyExplanationLoading}
                      className="w-full h-9 inline-flex items-center justify-center gap-2 px-4 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] disabled:opacity-50 disabled:cursor-not-allowed transition-colors whitespace-nowrap cursor-pointer"
                    >
                      {isExplainingThisMove ? (
                        <>
                          <Loader2 size={13} className="animate-spin" aria-hidden="true" />
                          Explaining...
                        </>
                      ) : isAnyExplanationLoading ? (
                        'Queued — waiting for Gemini...'
                      ) : (
                        'Explain this'
                      )}
                    </button>
                  </div>
                )}
              </div>
            )}

            {explainError && (
              <div
                role="alert"
                className="bg-[#FEF2F2] border border-[#FECACA] rounded-lg px-3 py-2.5 flex items-start gap-2 text-xs text-[#991B1B]"
              >
                <AlertCircle size={14} className="shrink-0 mt-0.5 text-[#C81E1E]" aria-hidden="true" />
                <span className="leading-relaxed">{explainError}</span>
              </div>
            )}
          </div>

          {/* Actions footer */}
          <div className="pt-2 border-t border-[#EFEFEA] flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => {
                if (position) onAskAboutPosition(position);
              }}
              disabled={position === null}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-[#14171A] hover:underline disabled:opacity-35 disabled:no-underline cursor-pointer disabled:cursor-not-allowed"
            >
              <MessageSquare size={12} aria-hidden="true" />
              Ask about this position
            </button>
            <a
              href={move.gameUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-xs font-medium text-[#5C6470] hover:text-[#14171A] hover:underline whitespace-nowrap shrink-0"
            >
              Chess.com
              <ExternalLink size={12} aria-hidden="true" />
            </a>
          </div>
        </div>
      ) : (
        <div className="p-5 border-t border-[#E5E5E0] text-center">
          <p className="text-xs text-[#5C6470]">
            Select any blunder or mistake from the list to inspect the position, record what you were thinking, and request an explanation.
          </p>
        </div>
      )}
    </aside>
  );
}
