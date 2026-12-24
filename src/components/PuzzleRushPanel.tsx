import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import { CheckCircle2, Flame, RotateCcw, Timer, Trophy, XCircle, Zap } from 'lucide-react';
import type { EvaluatedMove } from '../types/chess.ts';
import { formatEvalCp } from '../services/analysisService.ts';
import { usePromotionPicker } from './PromotionPicker.tsx';
import type { PromotionPiece } from '../utils/promotion.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';

interface PuzzleRushPanelProps {
  allMoves: EvaluatedMove[];
}

type RushVariant = '3min' | 'survival';
type RushPhase = 'idle' | 'playing' | 'finished';

const RUSH_DURATION_SEC = 180;
const MAX_STRIKES = 3;
const STORAGE_KEY_3MIN = 'chess_coach_rush_best_3min';
const STORAGE_KEY_SURVIVAL = 'chess_coach_rush_best_survival';

function readBest(key: string): number {
  try {
    const val = Number(window.localStorage.getItem(key) ?? 0);
    return Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
  } catch {
    return 0;
  }
}

function saveBest(key: string, score: number): void {
  try {
    window.localStorage.setItem(key, String(score));
  } catch {
    // ignore storage errors
  }
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function shuffleMoves(list: EvaluatedMove[]): EvaluatedMove[] {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function PuzzleRushPanel({ allMoves }: PuzzleRushPanelProps) {
  const [variant, setVariant] = useState<RushVariant>('3min');
  const [phase, setPhase] = useState<RushPhase>('idle');
  const [queue, setQueue] = useState<EvaluatedMove[]>([]);
  const [index, setIndex] = useState(0);
  const [score, setScore] = useState(0);
  const [streak, setStreak] = useState(0);
  const [maxStreak, setMaxStreak] = useState(0);
  const [strikes, setStrikes] = useState(0);
  const [attempts, setAttempts] = useState(0);
  const [timeLeft, setTimeLeft] = useState(RUSH_DURATION_SEC);
  const [flash, setFlash] = useState<{ status: 'correct' | 'wrong'; label: string } | null>(null);
  const [best3Min, setBest3Min] = useState(() => readBest(STORAGE_KEY_3MIN));
  const [bestSurvival, setBestSurvival] = useState(() => readBest(STORAGE_KEY_SURVIVAL));

  const advanceTimerRef = useRef<number | null>(null);

  // Deduplicate and prefer clear tactical blunders/mistakes for crisp rush puzzles
  const pool = useMemo(() => {
    const tactical = allMoves.filter((m) => m.evalDrop >= 180 && m.bestMoveUci?.length >= 4);
    if (tactical.length >= 3) return tactical;
    return allMoves.filter((m) => m.bestMoveUci?.length >= 4);
  }, [allMoves]);

  const currentMove = queue[index] ?? null;

  const finishRun = useCallback(
    (finalScore: number, runVariant: RushVariant) => {
      if (advanceTimerRef.current !== null) {
        window.clearTimeout(advanceTimerRef.current);
        advanceTimerRef.current = null;
      }
      setPhase('finished');
      if (runVariant === '3min') {
        if (finalScore > best3Min) {
          setBest3Min(finalScore);
          saveBest(STORAGE_KEY_3MIN, finalScore);
        }
      } else if (finalScore > bestSurvival) {
        setBestSurvival(finalScore);
        saveBest(STORAGE_KEY_SURVIVAL, finalScore);
      }
    },
    [best3Min, bestSurvival],
  );

  // Countdown timer for 3-minute mode
  useEffect(() => {
    if (phase !== 'playing' || variant !== '3min') return;
    const timer = window.setInterval(() => {
      setTimeLeft((prev) => {
        if (prev <= 1) {
          window.clearInterval(timer);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [phase, variant]);

  useEffect(() => {
    if (phase === 'playing' && variant === '3min' && timeLeft === 0) {
      finishRun(score, '3min');
    }
  }, [finishRun, phase, score, timeLeft, variant]);

  useEffect(() => {
    return () => {
      if (advanceTimerRef.current !== null) {
        window.clearTimeout(advanceTimerRef.current);
      }
    };
  }, []);

  const startRun = useCallback(
    (nextVariant: RushVariant) => {
      if (pool.length === 0) return;
      if (advanceTimerRef.current !== null) {
        window.clearTimeout(advanceTimerRef.current);
        advanceTimerRef.current = null;
      }
      setVariant(nextVariant);
      setQueue(shuffleMoves(pool));
      setIndex(0);
      setScore(0);
      setStreak(0);
      setMaxStreak(0);
      setStrikes(0);
      setAttempts(0);
      setTimeLeft(RUSH_DURATION_SEC);
      setFlash(null);
      setPhase('playing');
    },
    [pool],
  );

  const advancePuzzle = useCallback(() => {
    setFlash(null);
    setIndex((prev) => {
      const next = prev + 1;
      if (next >= queue.length) {
        // Reshuffle smoothly so streaks can keep going
        setQueue(shuffleMoves(pool));
        return 0;
      }
      return next;
    });
  }, [pool, queue.length]);

  const executeRushMove = useCallback(
    (sourceSquare: string, targetSquare: string, promotion: PromotionPiece): boolean => {
      if (phase !== 'playing' || !currentMove || flash) return false;
      try {
        const chess = new Chess(currentMove.fenBefore);
        const move = chess.move({ from: sourceSquare, to: targetSquare, promotion });
        if (!move) return false;
        const playedUci = `${move.from}${move.to}${move.promotion ?? ''}`;
        const bestUci = currentMove.bestMoveUci;
        // Exact UCI match: a queen where the puzzle needs a knight (or vice
        // versa) is a different move, not a correct one.
        const isCorrect =
          playedUci === bestUci ||
          (bestUci.length === 4 && playedUci.slice(0, 4) === bestUci) ||
          move.san === currentMove.bestMoveSan;

        setAttempts((a) => a + 1);

        if (isCorrect) {
          const nextScore = score + 1;
          const nextStreak = streak + 1;
          setScore(nextScore);
          setStreak(nextStreak);
          setMaxStreak((ms) => Math.max(ms, nextStreak));
          setFlash({
            status: 'correct',
            label: `${move.san} — correct!`,
          });
          advanceTimerRef.current = window.setTimeout(advancePuzzle, 550);
          return true;
        }

        const nextStrikes = strikes + 1;
        setStrikes(nextStrikes);
        setStreak(0);
        setFlash({
          status: 'wrong',
          label: `${move.san} misses it — best was ${currentMove.bestMoveSan}.`,
        });

        if (nextStrikes >= MAX_STRIKES) {
          advanceTimerRef.current = window.setTimeout(() => {
            finishRun(score, variant);
          }, 950);
        } else {
          advanceTimerRef.current = window.setTimeout(advancePuzzle, 1150);
        }
        return false;
      } catch {
        return false;
      }
    },
    [advancePuzzle, currentMove, finishRun, flash, phase, score, streak, strikes, variant],
  );

  const { requestPromotion, promotionPicker } = usePromotionPicker(
    useCallback(
      (from: string, to: string, piece: PromotionPiece) => {
        void executeRushMove(from, to, piece);
      },
      [executeRushMove],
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
      if (phase !== 'playing' || !currentMove || !targetSquare || flash) return false;
      // Promotion: ask which piece instead of auto-queening, so puzzles
      // whose solution is an under-promotion can actually be solved.
      if (requestPromotion(currentMove.fenBefore, sourceSquare, targetSquare)) return false;
      return executeRushMove(sourceSquare, targetSquare, 'q');
    },
    [currentMove, executeRushMove, flash, phase, requestPromotion],
  );

  if (pool.length === 0) {
    return (
      <div className="bg-white border border-[#E5E5E0] rounded-xl py-16 px-6 text-center">
        <p className="text-sm font-semibold text-[#14171A]">No puzzles available yet</p>
        <p className="mt-1 text-xs text-[#6B7280]">
          Import games on the Review tab first — Puzzle Rush builds instant timed drills straight from your real mistakes.
        </p>
      </div>
    );
  }

  const arrows =
    flash?.status === 'wrong' && currentMove
      ? [
          {
            startSquare: currentMove.bestFrom,
            endSquare: currentMove.bestTo,
            color: '#16A34A',
          },
        ]
      : flash?.status === 'correct' && currentMove
        ? [
            {
              startSquare: currentMove.bestFrom,
              endSquare: currentMove.bestTo,
              color: '#81B64C',
            },
          ]
        : [];

  const { onSquareClick, onPieceDrop, squareStyles } = useClickToMove({
    fen:
      currentMove?.fenBefore ??
      'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    enabled: phase === 'playing' && !flash && Boolean(currentMove),
    turnColor: currentMove?.playerColor,
    onMove: (from, to) => handlePieceDrop({ sourceSquare: from, targetSquare: to }),
  });

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {promotionPicker}
      {/* Board Column */}
      <div className="lg:col-span-6 bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5 space-y-3">
        <div className="flex items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-3 font-mono tabular-nums">
            <span className="font-bold text-[#14171A] inline-flex items-center gap-1">
              <Zap size={13} className="text-[#81B64C]" />
              {score}
            </span>
            <span className="text-[#5C6470] inline-flex items-center gap-1">
              <Flame size={13} className={streak > 0 ? 'text-[#EA580C]' : 'text-[#9CA3AF]'} />
              {streak} streak
            </span>
          </div>

          <div className="flex items-center gap-3">
            {variant === '3min' && (
              <span
                className={`font-mono font-bold tabular-nums inline-flex items-center gap-1 ${
                  timeLeft <= 20 && phase === 'playing' ? 'text-[#DC2626]' : 'text-[#14171A]'
                }`}
              >
                <Timer size={13} />
                {formatClock(timeLeft)}
              </span>
            )}
            <div className="inline-flex items-center gap-1" aria-label={`${strikes} of ${MAX_STRIKES} strikes`}>
              {Array.from({ length: MAX_STRIKES }).map((_, i) => (
                <XCircle
                  key={i}
                  size={16}
                  className={i < strikes ? 'text-[#DC2626]' : 'text-[#D1D5DB]'}
                />
              ))}
            </div>
          </div>
        </div>

        <div className="w-full max-w-[480px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
          <Chessboard
            options={{
              id: 'puzzle-rush-board',
              position:
                currentMove?.fenBefore ??
                'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
              boardOrientation: currentMove?.playerColor ?? 'white',
              allowDragging: phase === 'playing' && !flash,
              onSquareClick,
              onPieceDrop,
              squareStyles,
              arrows,
              darkSquareStyle: { backgroundColor: '#739552' },
              lightSquareStyle: { backgroundColor: '#EBECD0' },
              showNotation: true,
              animationDurationInMs: 120,
            }}
          />
        </div>

        {flash && (
          <div
            className={`max-w-[480px] mx-auto rounded-lg px-3 py-2 text-xs font-medium flex items-center gap-2 ${
              flash.status === 'correct'
                ? 'bg-[#F0FDF4] border border-[#BBF7D0] text-[#14532D]'
                : 'bg-[#FEF2F2] border border-[#FECACA] text-[#7F1D1D]'
            }`}
          >
            {flash.status === 'correct' ? (
              <CheckCircle2 size={15} className="text-[#16A34A] shrink-0" />
            ) : (
              <XCircle size={15} className="text-[#DC2626] shrink-0" />
            )}
            <span>{flash.label}</span>
          </div>
        )}
      </div>

      {/* Controls & Status Column */}
      <div className="lg:col-span-6 space-y-4">
        <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-base font-bold text-[#14171A]">Puzzle Rush</h3>
              <p className="mt-1 text-xs text-[#5C6470]">
                Fast-fire drills built straight from your own missed moves ({pool.length} positions ready offline).
              </p>
            </div>
            <div className="text-right text-[11px] font-mono tabular-nums text-[#5C6470] shrink-0">
              <div className="inline-flex items-center gap-1 font-semibold text-[#14171A]">
                <Trophy size={12} className="text-[#D97706]" />
                Best {variant === '3min' ? best3Min : bestSurvival}
              </div>
              <div>{variant === '3min' ? '3 min' : 'Survival'}</div>
            </div>
          </div>

          {phase === 'idle' && (
            <div className="space-y-3 pt-1">
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => startRun('3min')}
                  className="h-11 rounded-lg bg-[#81B64C] hover:bg-[#72A541] text-white text-sm font-bold cursor-pointer inline-flex items-center justify-center gap-2"
                >
                  <Timer size={15} />
                  Start 3-Min Rush
                </button>
                <button
                  type="button"
                  onClick={() => startRun('survival')}
                  className="h-11 rounded-lg bg-[#14171A] hover:bg-[#2A2F36] text-white text-sm font-bold cursor-pointer inline-flex items-center justify-center gap-2"
                >
                  <Flame size={15} />
                  Start Survival
                </button>
              </div>
              <p className="text-[11px] text-[#6B7280]">
                3 strikes ends your run. Play Stockfish&apos;s best move instantly — no waiting between puzzles.
              </p>
            </div>
          )}

          {phase === 'playing' && currentMove && (
            <div className="space-y-3 pt-1 border-t border-[#EFEFEA]">
              <div className="flex items-center justify-between text-xs text-[#374151]">
                <span>
                  <strong className="text-[#14171A]">
                    {currentMove.playerColor === 'white' ? 'White' : 'Black'} to move
                  </strong>{' '}
                  · Move {currentMove.moveNumber} vs {currentMove.opponent}
                </span>
                <span className="font-mono text-[#6B7280] tabular-nums">
                  {formatEvalCp(currentMove.evalBeforeCp)}
                </span>
              </div>
              <p className="text-xs text-[#5C6470]">
                In your game you played{' '}
                <span className="font-mono font-semibold text-[#991B1B]">
                  {currentMove.playedMoveSan}
                </span>
                . Find the stronger move.
              </p>
              <button
                type="button"
                onClick={() => finishRun(score, variant)}
                className="h-8 px-3 rounded-md border border-[#D1D5DB] text-xs font-medium text-[#374151] hover:bg-[#F6F6F4] cursor-pointer"
              >
                End run
              </button>
            </div>
          )}

          {phase === 'finished' && (
            <div className="space-y-4 pt-2 border-t border-[#EFEFEA]">
              <div className="grid grid-cols-3 gap-2.5 text-center">
                <div className="rounded-lg bg-[#FAF9F7] border border-[#EFEFEA] py-3">
                  <div className="text-[11px] text-[#6B7280]">Solved</div>
                  <div className="font-mono text-2xl font-extrabold text-[#14171A] tabular-nums">
                    {score}
                  </div>
                </div>
                <div className="rounded-lg bg-[#FAF9F7] border border-[#EFEFEA] py-3">
                  <div className="text-[11px] text-[#6B7280]">Best streak</div>
                  <div className="font-mono text-2xl font-extrabold text-[#14171A] tabular-nums">
                    {maxStreak}
                  </div>
                </div>
                <div className="rounded-lg bg-[#FAF9F7] border border-[#EFEFEA] py-3">
                  <div className="text-[11px] text-[#6B7280]">Accuracy</div>
                  <div className="font-mono text-2xl font-extrabold text-[#14171A] tabular-nums">
                    {attempts > 0 ? Math.round((score / attempts) * 100) : 0}%
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => startRun(variant)}
                className="h-10 px-4 rounded-lg bg-[#81B64C] hover:bg-[#72A541] text-white text-sm font-bold cursor-pointer inline-flex items-center gap-2"
              >
                <RotateCcw size={14} />
                Play again ({variant === '3min' ? '3 min' : 'Survival'})
              </button>
            </div>
          )}
        </section>

        <section className="bg-white border border-[#E5E5E0] rounded-xl p-4 grid grid-cols-2 gap-3 text-xs">
          <div>
            <div className="text-[#6B7280]">3-Minute best</div>
            <div className="mt-0.5 font-mono text-lg font-bold text-[#14171A] tabular-nums">
              {best3Min}
            </div>
          </div>
          <div>
            <div className="text-[#6B7280]">Survival best</div>
            <div className="mt-0.5 font-mono text-lg font-bold text-[#14171A] tabular-nums">
              {bestSurvival}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
