import { useCallback, useEffect, useMemo, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import {
  CheckCircle2,
  Eye,
  EyeOff,
  Flame,
  RotateCcw,
  Target,
  Timer,
  Trophy,
  XCircle,
} from 'lucide-react';
import type { EvaluatedMove } from '../types/chess.ts';
import { formatEvalCp } from '../services/analysisService.ts';
import { playChessSound, playMoveSoundForSan } from '../utils/soundEffects.ts';
import { usePromotionPicker } from './PromotionPicker.tsx';
import type { PromotionPiece } from '../utils/promotion.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';

interface DailyAndVisionPanelProps {
  allMoves: EvaluatedMove[];
}

const DAILY_STORAGE_KEY = 'chess_coach_daily_streak_v1';
const COORDS_BEST_KEY = 'chess_coach_coords_best_v1';
const COORDS_DURATION_SEC = 30;
const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
const RANKS = ['1', '2', '3', '4', '5', '6', '7', '8'];

interface DailyState {
  completedDates: string[];
}

function getTodayKey(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getYesterdayKey(): string {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function loadDailyState(): DailyState {
  try {
    const raw = window.localStorage.getItem(DAILY_STORAGE_KEY);
    if (!raw) return { completedDates: [] };
    const parsed = JSON.parse(raw) as DailyState;
    return {
      completedDates: Array.isArray(parsed?.completedDates) ? parsed.completedDates : [],
    };
  } catch {
    return { completedDates: [] };
  }
}

function saveDailyState(state: DailyState): void {
  try {
    window.localStorage.setItem(DAILY_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage errors
  }
}

function computeStreak(dates: string[]): number {
  const set = new Set(dates);
  const today = getTodayKey();
  const start = set.has(today) ? new Date() : new Date(Date.now() - 86400000);
  let streak = 0;
  for (let i = 0; i < 365; i++) {
    const d = new Date(start.getTime() - i * 86400000);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (set.has(key)) streak += 1;
    else break;
  }
  return streak;
}

function randomSquare(exclude?: string): string {
  let sq = 'e4';
  for (let i = 0; i < 6; i++) {
    sq = `${FILES[Math.floor(Math.random() * 8)]}${RANKS[Math.floor(Math.random() * 8)]}`;
    if (sq !== exclude) break;
  }
  return sq;
}

function hashString(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

function readBestCoords(): number {
  try {
    const val = Number(window.localStorage.getItem(COORDS_BEST_KEY) ?? 0);
    return Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
  } catch {
    return 0;
  }
}

function saveBestCoords(val: number): void {
  try {
    window.localStorage.setItem(COORDS_BEST_KEY, String(val));
  } catch {
    // ignore storage errors
  }
}

export function DailyAndVisionPanel({ allMoves }: DailyAndVisionPanelProps) {
  const todayKey = useMemo(() => getTodayKey(), []);
  const yesterdayKey = useMemo(() => getYesterdayKey(), []);

  // --- Daily Puzzle state ---
  const [dailyState, setDailyState] = useState<DailyState>(() => loadDailyState());
  const isCompletedToday = dailyState.completedDates.includes(todayKey);
  const dailyStreak = useMemo(() => computeStreak(dailyState.completedDates), [dailyState.completedDates]);
  const completedYesterday = dailyState.completedDates.includes(yesterdayKey);

  const dailyPuzzle = useMemo<EvaluatedMove | null>(() => {
    const candidates = allMoves.filter((m) => m.bestMoveUci && m.bestMoveUci.length >= 4 && m.fenBefore);
    if (candidates.length === 0) return null;
    const sorted = [...candidates].sort((a, b) => a.gameId.localeCompare(b.gameId) || a.ply - b.ply);
    const idx = hashString(todayKey) % sorted.length;
    return sorted[idx];
  }, [allMoves, todayKey]);

  const [dailyFeedback, setDailyFeedback] = useState<{
    status: 'correct' | 'wrong';
    message: string;
    detail?: string;
    arrows: Array<{ startSquare: string; endSquare: string; color: string }>;
  } | null>(null);
  const [dailyBoardFen, setDailyBoardFen] = useState<string | null>(null);

  useEffect(() => {
    setDailyBoardFen(dailyPuzzle?.fenBefore ?? null);
    setDailyFeedback(null);
  }, [dailyPuzzle]);

  const executeDailyDrop = useCallback(
    (sourceSquare: string, targetSquare: string, promotion: PromotionPiece): boolean => {
      if (!dailyPuzzle || dailyFeedback?.status === 'correct') return false;
      const chess = new Chess(dailyPuzzle.fenBefore);
      let moved;
      try {
        moved = chess.move({ from: sourceSquare, to: targetSquare, promotion });
      } catch {
        return false;
      }
      if (!moved) return false;

      const playedUci = `${moved.from}${moved.to}${moved.promotion ?? ''}`;
      const bestUci = dailyPuzzle.bestMoveUci;
      // Exact match only: the old from/to-only comparison ignored the
      // promotion piece, so =Q counted as correct where the puzzle needs =N.
      // (SAN also carries the promotion piece, so it stays a valid check.)
      const isMatch =
        playedUci === bestUci || moved.san === dailyPuzzle.bestMoveSan;

      if (isMatch) {
        playMoveSoundForSan(moved.san, 'brilliant');
        setDailyBoardFen(chess.fen());
        setDailyFeedback({
          status: 'correct',
          message: `Solved! ${dailyPuzzle.bestMoveSan} is the best move.`,
          detail:
            dailyPuzzle.pvSan && dailyPuzzle.pvSan.length > 0
              ? `Best line: ${dailyPuzzle.pvSan.slice(0, 5).join(' ')}`
              : undefined,
          arrows: [{ startSquare: moved.from, endSquare: moved.to, color: '#16A34A' }],
        });
        setDailyState((prev) => {
          if (prev.completedDates.includes(todayKey)) return prev;
          const next = { completedDates: [...prev.completedDates, todayKey] };
          saveDailyState(next);
          return next;
        });
        return true;
      }

      playChessSound('error');
      const bestFrom = bestUci.slice(0, 2);
      const bestTo = bestUci.slice(2, 4);
      setDailyFeedback({
        status: 'wrong',
        message: `${moved.san} isn't the best move here. Try again!`,
        detail: `Best move was ${dailyPuzzle.bestMoveSan} (${formatEvalCp(dailyPuzzle.evalBeforeCp)}).`,
        arrows: [
          { startSquare: moved.from, endSquare: moved.to, color: '#DC2626' },
          { startSquare: bestFrom, endSquare: bestTo, color: '#16A34A' },
        ],
      });
      return false;
    },
    [dailyFeedback?.status, dailyPuzzle, todayKey],
  );

  const { requestPromotion, promotionPicker } = usePromotionPicker(
    useCallback(
      (from: string, to: string, piece: PromotionPiece) => {
        void executeDailyDrop(from, to, piece);
      },
      [executeDailyDrop],
    ),
  );

  const handleDailyDrop = useCallback(
    (sourceSquare: string, targetSquare: string | null): boolean => {
      if (!dailyPuzzle || !targetSquare || dailyFeedback?.status === 'correct') return false;
      if (requestPromotion(dailyPuzzle.fenBefore, sourceSquare, targetSquare)) return false;
      return executeDailyDrop(sourceSquare, targetSquare, 'q');
    },
    [dailyFeedback?.status, dailyPuzzle, executeDailyDrop, requestPromotion],
  );

  const {
    onSquareClick: onDailySquareClick,
    onPieceDrop: onDailyPieceDrop,
    squareStyles: dailySquareStyles,
  } = useClickToMove({
    fen: dailyBoardFen ?? '',
    enabled: dailyFeedback?.status !== 'correct' && Boolean(dailyPuzzle),
    turnColor: dailyPuzzle?.playerColor,
    onMove: (from, to) => handleDailyDrop(from, to),
  });

  // --- Coordinates & Blindfold Vision Trainer state ---
  const [orientation, setOrientation] = useState<'white' | 'black'>('white');
  const [blindfoldMode, setBlindfoldMode] = useState(false);
  const [coordsPhase, setCoordsPhase] = useState<'idle' | 'playing' | 'done'>('idle');
  const [timeLeft, setTimeLeft] = useState(COORDS_DURATION_SEC);
  const [targetSquare, setTargetSquare] = useState(() => randomSquare());
  const [score, setScore] = useState(0);
  const [attempts, setAttempts] = useState(0);
  const [bestCoords, setBestCoords] = useState<number>(() => readBestCoords());
  const [flashSquare, setFlashSquare] = useState<{ sq: string; ok: boolean } | null>(null);

  useEffect(() => {
    if (coordsPhase !== 'playing') return;
    if (timeLeft <= 0) {
      setCoordsPhase('done');
      setBestCoords((prev) => {
        if (score > prev) {
          saveBestCoords(score);
          return score;
        }
        return prev;
      });
      playChessSound('success');
      return;
    }
    const timer = window.setTimeout(() => setTimeLeft((t) => t - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [coordsPhase, score, timeLeft]);

  const startCoordsSprint = () => {
    setCoordsPhase('playing');
    setTimeLeft(COORDS_DURATION_SEC);
    setScore(0);
    setAttempts(0);
    setTargetSquare(randomSquare());
    setFlashSquare(null);
  };

  const handleSquareClick = ({ square }: { square: string }) => {
    if (coordsPhase !== 'playing') return;
    const isCorrect = square === targetSquare;
    setAttempts((a) => a + 1);
    setFlashSquare({ sq: square, ok: isCorrect });
    window.setTimeout(() => setFlashSquare(null), 260);

    if (isCorrect) {
      playChessSound('success');
      setScore((s) => s + 1);
      setTargetSquare((prev) => randomSquare(prev));
    } else {
      playChessSound('error');
    }
  };

  const squareStyles = useMemo<Record<string, React.CSSProperties>>(() => {
    if (!flashSquare) return {};
    return {
      [flashSquare.sq]: {
        backgroundColor: flashSquare.ok ? 'rgba(22, 163, 74, 0.55)' : 'rgba(220, 38, 38, 0.55)',
      },
    };
  }, [flashSquare]);

  const accuracyPct = attempts > 0 ? Math.round((score / attempts) * 100) : 100;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {promotionPicker}
      {/* Left: Daily Challenge */}
      <section className="lg:col-span-6 bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
              <Flame size={15} className="text-[#EA580C]" />
              Daily challenge
            </h3>
            <p className="text-xs text-[#5C6470] mt-0.5 tabular-nums">
              {todayKey}
              {isCompletedToday
                ? ' · Completed today'
                : completedYesterday
                  ? ' · Solve today to extend your streak'
                  : ' · One mistake from your games each day'}
            </p>
          </div>
          <div className="text-right shrink-0">
            <div className="text-[10px] uppercase tracking-wide font-semibold text-[#6B7280]">
              Streak
            </div>
            <div className="font-mono text-lg font-extrabold text-[#14171A] tabular-nums leading-tight">
              {dailyStreak}d
            </div>
          </div>
        </div>

        {!dailyPuzzle || !dailyBoardFen ? (
          <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] py-12 px-5 text-center text-xs text-[#6B7280]">
            Import and analyze games in Review to unlock your personal daily puzzle.
          </div>
        ) : (
          <>
            <div className="w-full max-w-[380px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
              <Chessboard
                options={{
                  id: 'daily-challenge-board',
                  position: dailyBoardFen,
                  boardOrientation: dailyPuzzle.playerColor,
                  allowDragging: dailyFeedback?.status !== 'correct',
                  onSquareClick: onDailySquareClick,
                  onPieceDrop: onDailyPieceDrop,
                  squareStyles: dailySquareStyles,
                  arrows: dailyFeedback?.arrows ?? [],
                  darkSquareStyle: { backgroundColor: '#739552' },
                  lightSquareStyle: { backgroundColor: '#EBECD0' },
                  showNotation: true,
                  animationDurationInMs: 180,
                }}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-[#5C6470]">
                {dailyPuzzle.playerColor === 'white' ? 'White' : 'Black'} to move · vs{' '}
                {dailyPuzzle.opponent}
              </span>
              {dailyFeedback && (
                <button
                  type="button"
                  onClick={() => {
                    setDailyBoardFen(dailyPuzzle.fenBefore);
                    setDailyFeedback(null);
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-[#D1D5DB] bg-white text-[#14171A] font-medium hover:bg-[#F3F4F6] cursor-pointer"
                >
                  <RotateCcw size={12} />
                  Retry
                </button>
              )}
            </div>

            {dailyFeedback && (
              <div
                className={`rounded-lg px-3.5 py-2.5 border text-xs flex items-start gap-2 ${
                  dailyFeedback.status === 'correct'
                    ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#14532D]'
                    : 'bg-[#FEF2F2] border-[#FECACA] text-[#7F1D1D]'
                }`}
              >
                {dailyFeedback.status === 'correct' ? (
                  <CheckCircle2 size={14} className="shrink-0 mt-0.5" />
                ) : (
                  <XCircle size={14} className="shrink-0 mt-0.5" />
                )}
                <div>
                  <div className="font-semibold">{dailyFeedback.message}</div>
                  {dailyFeedback.detail && (
                    <div className="mt-0.5 font-mono text-[11px] opacity-90">
                      {dailyFeedback.detail}
                    </div>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </section>

      {/* Right: Coordinates & Blindfold Vision Trainer */}
      <section className="lg:col-span-6 bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
              <Target size={15} className="text-[#16A34A]" />
              Coordinates trainer
            </h3>
            <p className="text-xs text-[#5C6470] mt-0.5">
              30-second board vision sprint{blindfoldMode ? ' · Blindfold mode ON' : ''}
            </p>
          </div>
          <div className="flex items-center gap-1.5 text-xs">
            <button
              type="button"
              onClick={() => setOrientation((o) => (o === 'white' ? 'black' : 'white'))}
              className="h-7 px-2.5 rounded-md border border-[#D1D5DB] bg-white text-[#14171A] font-medium hover:bg-[#F3F4F6] cursor-pointer capitalize"
            >
              {orientation} view
            </button>
            <button
              type="button"
              onClick={() => setBlindfoldMode((b) => !b)}
              className={`h-7 px-2.5 inline-flex items-center gap-1 rounded-md border font-medium cursor-pointer ${
                blindfoldMode
                  ? 'bg-[#14171A] text-white border-[#14171A]'
                  : 'bg-white text-[#14171A] border-[#D1D5DB] hover:bg-[#F3F4F6]'
              }`}
              title="Hide rank & file labels for blindfold training"
            >
              {blindfoldMode ? <EyeOff size={12} /> : <Eye size={12} />}
              Blindfold
            </button>
          </div>
        </div>

        {/* Scoreboard / target prompt */}
        <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            {coordsPhase === 'playing' ? (
              <div>
                <div className="text-[10px] uppercase tracking-wide font-semibold text-[#6B7280]">
                  Find square
                </div>
                <div className="font-mono text-2xl font-extrabold text-[#14171A] leading-none mt-0.5">
                  {targetSquare}
                </div>
              </div>
            ) : coordsPhase === 'done' ? (
              <div className="flex items-center gap-2 text-xs text-[#14532D]">
                <Trophy size={16} className="text-[#15803D]" />
                <div>
                  <div className="font-semibold">
                    Sprint finished: {score} squares ({accuracyPct}%)
                  </div>
                  <div className="text-[11px] text-[#5C6470]">Best: {bestCoords}</div>
                </div>
              </div>
            ) : (
              <div className="text-xs text-[#5C6470]">
                Click each named square as fast as you can. Best: <strong className="font-mono text-[#14171A]">{bestCoords}</strong>
              </div>
            )}
          </div>

          <div className="flex items-center gap-3 tabular-nums">
            {coordsPhase === 'playing' ? (
              <>
                <div className="text-right">
                  <div className="text-[10px] uppercase font-semibold text-[#6B7280]">Score</div>
                  <div className="font-mono text-base font-bold text-[#14171A]">{score}</div>
                </div>
                <div className="text-right">
                  <div className="text-[10px] uppercase font-semibold text-[#6B7280] flex items-center gap-0.5 justify-end">
                    <Timer size={10} /> Left
                  </div>
                  <div className={`font-mono text-base font-bold ${timeLeft <= 5 ? 'text-[#DC2626]' : 'text-[#14171A]'}`}>
                    {timeLeft}s
                  </div>
                </div>
              </>
            ) : (
              <button
                type="button"
                onClick={startCoordsSprint}
                className="h-8 px-3.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer whitespace-nowrap"
              >
                {coordsPhase === 'done' ? 'Play again' : 'Start 30s'}
              </button>
            )}
          </div>
        </div>

        <div className="w-full max-w-[380px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
          <Chessboard
            options={{
              id: 'vision-coordinates-board',
              position: blindfoldMode ? '8/8/8/8/8/8/8/8 w - - 0 1' : 'start',
              boardOrientation: orientation,
              allowDragging: false,
              showNotation: !blindfoldMode,
              onSquareClick: handleSquareClick,
              squareStyles,
              darkSquareStyle: { backgroundColor: '#739552' },
              lightSquareStyle: { backgroundColor: '#EBECD0' },
            }}
          />
        </div>
      </section>
    </div>
  );
}
