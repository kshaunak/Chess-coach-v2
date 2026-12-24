import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import {
  CheckCircle2,
  ChevronRight,
  HelpCircle,
  Loader2,
  RotateCcw,
  Shuffle,
  Sparkles,
  Trophy,
  XCircle,
} from 'lucide-react';
import type {
  GameAnalysisResult,
  ParsedOpeningMove,
  PlayerColor,
  StoredGameHeader,
} from '../types/chess.ts';
import { findOpeningPlan } from '../data/openingPlans.ts';
import type { StockfishEngineWorker } from '../services/engineWorker.ts';
import { playChessSound, playMoveSoundForSan } from '../utils/soundEffects.ts';
import { usePromotionPicker } from './PromotionPicker.tsx';
import type { PromotionPiece } from '../utils/promotion.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';

interface OpeningRepertoireTrainerProps {
  games: GameAnalysisResult[];
  archivedGames?: StoredGameHeader[];
  getEngine: () => StockfishEngineWorker;
}

interface RepertoireLine {
  id: string;
  color: PlayerColor;
  opening: string;
  ecoCode?: string;
  moves: ParsedOpeningMove[]; // up to 16 plies (8 full moves)
  moveSignature: string;
  /** FEN (board + turn + castling + en passant) after ply 8 — the position key. */
  positionKey: string;
  /** Other move orders that reach the same position (transpositions). */
  altSignatures: string[];
  games: number;
  wins: number;
  draws: number;
  losses: number;
  winRate: number;
  avgEvalAfter10Cp: number | null;
  leakMove?: {
    ply: number;
    moveNumber: number;
    san: string;
    evalDropCp: number;
  };
}

interface LineMastery {
  attempts: number;
  perfectRuns: number;
  /** Consecutive perfect runs — mastery requires MASTERED_CONSECUTIVE_RUNS. */
  consecutivePerfectRuns: number;
  lastPracticed: number;
}

/** Perfect runs in a row needed to master a line (Slice C v2). */
export const MASTERED_CONSECUTIVE_RUNS = 2;

type MasteryMap = Record<string, LineMastery>;
type LineFilter = 'all' | 'leaks' | 'popular';

const MASTERY_STORAGE_KEY = 'chess_coach_repertoire_mastery_v1';
const STARTING_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const MAX_QUIZ_PLIES = 16; // first 8 full moves

function loadMastery(): MasteryMap {
  try {
    const raw = window.localStorage.getItem(MASTERY_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as MasteryMap;
    if (!parsed || typeof parsed !== 'object') return {};
    // Migrate pre-v2 entries (no consecutive counter): a line with at least
    // one recorded perfect run counts as one consecutive run; the next clean
    // run masters it.
    for (const entry of Object.values(parsed)) {
      if (entry && typeof entry.consecutivePerfectRuns !== 'number') {
        entry.consecutivePerfectRuns = entry.perfectRuns > 0 ? 1 : 0;
      }
    }
    return parsed;
  } catch {
    return {};
  }
}

function saveMastery(map: MasteryMap): void {
  try {
    window.localStorage.setItem(MASTERY_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function formatLineMoves(moves: ParsedOpeningMove[]): string {
  const parts: string[] = [];
  for (const m of moves) {
    if (m.color === 'white') {
      parts.push(`${m.moveNumber}. ${m.san}`);
    } else if (parts.length === 0) {
      parts.push(`${m.moveNumber}... ${m.san}`);
    } else {
      parts.push(m.san);
    }
  }
  return parts.join(' ');
}

function replaySanLineToOpeningMoves(sans: string[]): ParsedOpeningMove[] {
  const chess = new Chess();
  const out: ParsedOpeningMove[] = [];
  for (let i = 0; i < Math.min(sans.length, MAX_QUIZ_PLIES); i++) {
    const fenBefore = chess.fen();
    try {
      const move = chess.move(sans[i]);
      if (!move) break;
      out.push({
        moveNumber: Math.floor(i / 2) + 1,
        color: move.color === 'w' ? 'white' : 'black',
        ply: i + 1,
        san: move.san,
        fenBefore,
        fenAfter: chess.fen(),
      });
    } catch {
      break;
    }
  }
  return out;
}

/**
 * Position key: FEN after ply 8 (or the final ply for shorter lines),
 * reduced to board + side to move + castling + en passant. Two lines that
 * reach the same position via different move orders (transpositions) share
 * this key and are merged into one drill.
 */
function positionKeyForMoves(moves: ParsedOpeningMove[]): string {
  if (moves.length === 0) return '';
  const idx = Math.min(8, moves.length) - 1;
  const fen = moves[idx]?.fenAfter ?? '';
  return fen.split(' ').slice(0, 4).join(' ');
}

function buildRepertoireLines(
  games: GameAnalysisResult[],
  color: PlayerColor,
  archivedGames?: StoredGameHeader[],
): RepertoireLine[] {
  const grouped = new Map<
    string,
    {
      opening: string;
      ecoCode?: string;
      moves: ParsedOpeningMove[];
      sampleSans?: string[];
      games: number;
      wins: number;
      draws: number;
      losses: number;
      eval10Sum: number;
      eval10Count: number;
      worstLeak?: RepertoireLine['leakMove'];
      signatures: Set<string>;
    }
  >();

  const analyzedIds = new Set<string>();
  for (const g of games) {
    analyzedIds.add(g.gameId);
    if (g.playerColor !== color) continue;
    const rawMoves = g.openingMoves ?? [];
    if (rawMoves.length < 4) continue;
    const moves = rawMoves.slice(0, MAX_QUIZ_PLIES);
    // Slice C v2: position-keyed, not line-name-keyed — transpositions merge.
    const key = positionKeyForMoves(moves);

    const existing = grouped.get(key) ?? {
      opening: g.opening || 'Unknown opening',
      ecoCode: g.ecoCode,
      moves,
      games: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      eval10Sum: 0,
      eval10Count: 0,
      worstLeak: undefined,
      signatures: new Set<string>(),
    };
    existing.signatures.add(formatLineMoves(moves.slice(0, 10)));

    existing.games += 1;
    if (g.result === 'win') existing.wins += 1;
    else if (g.result === 'draw') existing.draws += 1;
    else existing.losses += 1;

    if (typeof g.evalAfterMove10Cp === 'number') {
      existing.eval10Sum += g.evalAfterMove10Cp;
      existing.eval10Count += 1;
    }

    if (moves.length > existing.moves.length) {
      existing.moves = moves;
    }

    if (g.openingDrops && g.openingDrops.length > 0) {
      for (const drop of g.openingDrops) {
        const dropCp = drop.evalDropCp ?? 0;
        if (dropCp >= 100 && drop.ply <= MAX_QUIZ_PLIES) {
          if (!existing.worstLeak || dropCp > existing.worstLeak.evalDropCp) {
            existing.worstLeak = {
              ply: drop.ply,
              moveNumber: drop.moveNumber,
              san: drop.san,
              evalDropCp: dropCp,
            };
          }
        }
      }
    }

    if (!existing.ecoCode && g.ecoCode) existing.ecoCode = g.ecoCode;
    grouped.set(key, existing);
  }

  if (archivedGames && archivedGames.length > 0) {
    for (const raw of archivedGames) {
      if (analyzedIds.has(raw.gameId) || raw.playerColor !== color) continue;
      if (!raw.openingSanLine) continue;
      const sans = raw.openingSanLine.split(' ').filter(Boolean);
      if (sans.length < 4) continue;
      const replayed = replaySanLineToOpeningMoves(sans);
      if (replayed.length < 4) continue;
      const key = positionKeyForMoves(replayed);
      const existing = grouped.get(key) ?? {
        opening: raw.opening || 'Unknown opening',
        ecoCode: raw.ecoCode,
        moves: replayed,
        sampleSans: sans,
        games: 0,
        wins: 0,
        draws: 0,
        losses: 0,
        eval10Sum: 0,
        eval10Count: 0,
        worstLeak: undefined,
        signatures: new Set<string>(),
      };
      existing.signatures.add(formatLineMoves(replayed.slice(0, 10)));
      existing.games += 1;
      if (raw.result === 'win') existing.wins += 1;
      else if (raw.result === 'draw') existing.draws += 1;
      else existing.losses += 1;
      if (!existing.ecoCode && raw.ecoCode) existing.ecoCode = raw.ecoCode;
      if (replayed.length > existing.moves.length) {
        existing.moves = replayed;
      }
      grouped.set(key, existing);
    }
  }

  const sortedCandidates = Array.from(grouped.entries()).sort(([, a], [, b]) => {
    if (b.games !== a.games) return b.games - a.games;
    return (b.worstLeak?.evalDropCp ?? 0) - (a.worstLeak?.evalDropCp ?? 0);
  });

  const out: RepertoireLine[] = [];
  for (const [id, entry] of sortedCandidates.slice(0, 60)) {
    const resolvedMoves =
      entry.moves.length >= 4
        ? entry.moves
        : entry.sampleSans
          ? replaySanLineToOpeningMoves(entry.sampleSans)
          : [];
    if (resolvedMoves.length < 4) continue;
    const repSignature = formatLineMoves(resolvedMoves.slice(0, 10));
    out.push({
      id: `${color}__${id}`,
      color,
      opening: entry.opening,
      ecoCode: entry.ecoCode,
      moves: resolvedMoves,
      moveSignature: repSignature,
      positionKey: id,
      altSignatures: Array.from(entry.signatures)
        .filter((s) => s !== repSignature)
        .slice(0, 2),
      games: entry.games,
      wins: entry.wins,
      draws: entry.draws,
      losses: entry.losses,
      winRate: entry.games > 0 ? Math.round((entry.wins / entry.games) * 100) : 0,
      avgEvalAfter10Cp:
        entry.eval10Count > 0 ? Math.round(entry.eval10Sum / entry.eval10Count) : null,
      leakMove: entry.worstLeak,
    });
  }
  return out;
}

function uciFromSan(fen: string, san: string): { from: string; to: string } | null {
  const chess = new Chess(fen);
  try {
    const moved = chess.move(san);
    return moved ? { from: moved.from, to: moved.to } : null;
  } catch {
    return null;
  }
}

export function OpeningRepertoireTrainer({
  games,
  archivedGames,
  getEngine,
}: OpeningRepertoireTrainerProps) {
  const whiteLines = useMemo(
    () => buildRepertoireLines(games, 'white', archivedGames),
    [archivedGames, games],
  );
  const blackLines = useMemo(
    () => buildRepertoireLines(games, 'black', archivedGames),
    [archivedGames, games],
  );

  const [color, setColor] = useState<PlayerColor>(() =>
    blackLines.length > whiteLines.length ? 'black' : 'white',
  );
  const [filter, setFilter] = useState<LineFilter>('all');
  const [mastery, setMastery] = useState<MasteryMap>(() => loadMastery());

  const activeColorLines = color === 'white' ? whiteLines : blackLines;
  const visibleLines = useMemo(() => {
    if (filter === 'leaks') return activeColorLines.filter((l) => Boolean(l.leakMove));
    if (filter === 'popular') return activeColorLines.filter((l) => l.games >= 2);
    return activeColorLines;
  }, [activeColorLines, filter]);

  const [selectedLineId, setSelectedLineId] = useState<string | null>(
    () => visibleLines[0]?.id ?? null,
  );
  const activeLine = useMemo(
    () =>
      visibleLines.find((l) => l.id === selectedLineId) ??
      activeColorLines.find((l) => l.id === selectedLineId) ??
      visibleLines[0] ??
      null,
    [activeColorLines, selectedLineId, visibleLines],
  );

  // Drill playback state
  const [plyIndex, setPlyIndex] = useState(0); // 0..activeLine.moves.length
  const [mistakesInRun, setMistakesInRun] = useState(0);
  const [streak, setStreak] = useState(0);
  const [showHint, setShowHint] = useState(false);
  const [runComplete, setRunComplete] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: 'correct' | 'wrong' | 'leak' | 'engine';
    title: string;
    detail?: string;
    arrow?: { startSquare: string; endSquare: string; color: string };
  } | null>(null);
  const [checkingEngine, setCheckingEngine] = useState(false);
  const recordedRunRef = useRef<string | null>(null);

  // Reset board whenever activeLine changes
  const resetLine = useCallback((line: RepertoireLine | null) => {
    setPlyIndex(0);
    setMistakesInRun(0);
    setShowHint(false);
    setRunComplete(false);
    setFeedback(null);
    setCheckingEngine(false);
    recordedRunRef.current = null;
    if (!line) return;
  }, []);

  useEffect(() => {
    resetLine(activeLine);
  }, [activeLine, resetLine]);

  // Also ensure selectedLineId updates cleanly when color/filter switches
  useEffect(() => {
    if (!visibleLines.some((l) => l.id === selectedLineId)) {
      setSelectedLineId(visibleLines[0]?.id ?? null);
    }
  }, [selectedLineId, visibleLines]);

  const currentMove = activeLine ? activeLine.moves[plyIndex] ?? null : null;
  const isPlayerTurn = Boolean(activeLine && currentMove && currentMove.color === activeLine.color);
  const currentFen = useMemo(() => {
    if (!activeLine) return STARTING_FEN;
    if (plyIndex <= 0) return STARTING_FEN;
    return activeLine.moves[plyIndex - 1]?.fenAfter ?? STARTING_FEN;
  }, [activeLine, plyIndex]);

  // Auto-play opponent's move cleanly
  useEffect(() => {
    if (!activeLine || runComplete || !currentMove) return;
    if (currentMove.color === activeLine.color) return;

    const timer = window.setTimeout(() => {
      playMoveSoundForSan(currentMove.san);
      const nextIdx = plyIndex + 1;
      setPlyIndex(nextIdx);
      if (nextIdx >= activeLine.moves.length) {
        setRunComplete(true);
      }
    }, 360);

    return () => window.clearTimeout(timer);
  }, [activeLine, currentMove, plyIndex, runComplete]);

  // Record mastery when run completes — mastery requires
  // MASTERED_CONSECUTIVE_RUNS perfect runs in a row, not one lucky run.
  useEffect(() => {
    if (!activeLine || !runComplete) return;
    const token = `${activeLine.id}_${Date.now()}`;
    if (recordedRunRef.current === activeLine.id) return;
    recordedRunRef.current = activeLine.id;
    void token;

    setMastery((prev) => {
      const existing = prev[activeLine.id] ?? {
        attempts: 0,
        perfectRuns: 0,
        consecutivePerfectRuns: 0,
        lastPracticed: 0,
      };
      const perfect = mistakesInRun === 0;
      const next: MasteryMap = {
        ...prev,
        [activeLine.id]: {
          attempts: existing.attempts + 1,
          perfectRuns: existing.perfectRuns + (perfect ? 1 : 0),
          consecutivePerfectRuns: perfect
            ? (existing.consecutivePerfectRuns ?? 0) + 1
            : 0,
          lastPracticed: Date.now(),
        },
      };
      saveMastery(next);
      return next;
    });
    if (mistakesInRun === 0) {
      playChessSound('success');
    }
  }, [activeLine, mistakesInRun, runComplete]);

  const executeDrop = useCallback(
    (sourceSquare: string, targetSquare: string, promotion: PromotionPiece): boolean => {
      if (!activeLine || !currentMove || !isPlayerTurn || runComplete) {
        return false;
      }

      const board = new Chess(currentFen);
      let played;
      try {
        played = board.move({ from: sourceSquare, to: targetSquare, promotion });
      } catch {
        return false;
      }
      if (!played) return false;

      // Exact match to repertoire line move! SAN carries the promotion
      // piece, so a wrong under-promotion can never match the line.
      if (played.san === currentMove.san) {
        const isLeakTarget = activeLine.leakMove?.ply === currentMove.ply;
        playMoveSoundForSan(played.san, isLeakTarget ? 'mistake' : 'best');
        setShowHint(false);
        setStreak((s) => s + 1);
        setFeedback(
          isLeakTarget
            ? {
                kind: 'leak',
                title: `You played ${played.san} here in your game (−${(activeLine.leakMove!.evalDropCp / 100).toFixed(2)})`,
                detail: 'Use "Check best move" below to see Stockfish’s upgrade for this exact position.',
                arrow: {
                  startSquare: played.from,
                  endSquare: played.to,
                  color: '#F59E0B',
                },
              }
            : {
                kind: 'correct',
                title: `Correct — ${currentMove.moveNumber}${currentMove.color === 'white' ? '.' : '...'} ${played.san}`,
                arrow: {
                  startSquare: played.from,
                  endSquare: played.to,
                  color: '#16A34A',
                },
              },
        );

        const nextIdx = plyIndex + 1;
        setPlyIndex(nextIdx);
        if (nextIdx >= activeLine.moves.length) {
          setRunComplete(true);
        }
        return true;
      }

      // Different move from saved repertoire line
      playChessSound('error');
      setMistakesInRun((m) => m + 1);
      setStreak(0);
      const expectedCoords = uciFromSan(currentFen, currentMove.san);
      setFeedback({
        kind: 'wrong',
        title: `Not your line — you played ${played.san}`,
        detail: `Expected ${currentMove.moveNumber}${currentMove.color === 'white' ? '.' : '...'} ${currentMove.san} from your ${activeLine.opening} games.`,
        arrow: expectedCoords
          ? { startSquare: expectedCoords.from, endSquare: expectedCoords.to, color: '#16A34A' }
          : undefined,
      });
      return false;
    },
    [activeLine, currentFen, currentMove, isPlayerTurn, plyIndex, runComplete],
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
      if (!activeLine || !currentMove || !isPlayerTurn || runComplete || !targetSquare) {
        return false;
      }
      if (requestPromotion(currentFen, sourceSquare, targetSquare)) return false;
      return executeDrop(sourceSquare, targetSquare, 'q');
    },
    [activeLine, currentFen, currentMove, executeDrop, isPlayerTurn, requestPromotion, runComplete],
  );

  const handleCheckStockfish = async () => {
    if (!activeLine || checkingEngine) return;
    // Evaluate position BEFORE the current player move (or before the leak move just played)
    const leakIdx =
      feedback?.kind === 'leak' && plyIndex > 0 ? plyIndex - 1 : plyIndex;
    const targetMove = activeLine.moves[leakIdx];
    if (!targetMove) return;

    setCheckingEngine(true);
    try {
      const engine = getEngine();
      const res = await engine.evaluatePosition(targetMove.fenBefore, 12);
      const bestUci = res.bestMoveUci;
      if (bestUci && bestUci.length >= 4) {
        const from = bestUci.slice(0, 2);
        const to = bestUci.slice(2, 4);
        const chess = new Chess(targetMove.fenBefore);
        const bestMove = chess.move({
          from,
          to,
          promotion: bestUci[4] as 'q' | 'r' | 'b' | 'n' | undefined,
        });
        const bestSan = bestMove?.san ?? bestUci;
        const pvSan: string[] = [];
        const pvReplay = new Chess(targetMove.fenBefore);
        for (const uci of (res.pv ?? []).slice(0, 5)) {
          if (uci.length < 4) break;
          try {
            const m = pvReplay.move({
              from: uci.slice(0, 2),
              to: uci.slice(2, 4),
              promotion: uci[4] as 'q' | 'r' | 'b' | 'n' | undefined,
            });
            if (!m) break;
            pvSan.push(m.san);
          } catch {
            break;
          }
        }
        setFeedback({
          kind: 'engine',
          title: `Stockfish prefers ${targetMove.moveNumber}${targetMove.color === 'white' ? '.' : '...'} ${bestSan}`,
          detail:
            pvSan.length > 0
              ? `Best line: ${pvSan.join(' ')}`
              : 'Engine top choice at depth 12.',
          arrow: { startSquare: from, endSquare: to, color: '#16A34A' },
        });
      }
    } catch {
      setFeedback({
        kind: 'wrong',
        title: 'Engine check unavailable right now',
        detail: 'Please try again in a moment.',
      });
    } finally {
      setCheckingEngine(false);
    }
  };

  const handleShuffleNext = () => {
    if (visibleLines.length === 0) return;
    if (visibleLines.length === 1) {
      resetLine(visibleLines[0]);
      return;
    }
    const candidates = visibleLines.filter((l) => l.id !== activeLine?.id);
    const pick = candidates[Math.floor(Math.random() * candidates.length)];
    setSelectedLineId(pick.id);
    resetLine(pick);
  };

  const handleNextLine = () => {
    if (visibleLines.length === 0) return;
    const idx = visibleLines.findIndex((l) => l.id === activeLine?.id);
    const next = visibleLines[(idx + 1) % visibleLines.length];
    setSelectedLineId(next.id);
    resetLine(next);
  };

  const arrows = useMemo(() => {
    const out: Array<{ startSquare: string; endSquare: string; color: string }> = [];
    if (showHint && currentMove && isPlayerTurn) {
      const coords = uciFromSan(currentFen, currentMove.san);
      if (coords) {
        out.push({ startSquare: coords.from, endSquare: coords.to, color: '#0284C7' });
      }
    }
    if (feedback?.arrow) {
      out.push(feedback.arrow);
    }
    return out;
  }, [currentFen, currentMove, feedback?.arrow, isPlayerTurn, showHint]);

  const activePlan = useMemo(
    () => (activeLine ? findOpeningPlan(activeLine.opening, activeLine.ecoCode) : null),
    [activeLine],
  );

  const { onSquareClick, onPieceDrop, squareStyles } = useClickToMove({
    fen: currentFen,
    enabled: isPlayerTurn && !runComplete && !checkingEngine,
    turnColor: activeLine?.color,
    onMove: (from, to) => handleDrop(from, to),
  });

  const leakCount = activeColorLines.filter((l) => Boolean(l.leakMove)).length;
  const masteredCount = activeColorLines.filter(
    (l) => (mastery[l.id]?.consecutivePerfectRuns ?? 0) >= MASTERED_CONSECUTIVE_RUNS,
  ).length;

  if (whiteLines.length === 0 && blackLines.length === 0) {
    return (
      <section className="bg-white border border-[#E5E5E0] rounded-xl py-14 px-6 text-center">
        <p className="text-sm font-semibold text-[#14171A]">No opening lines to drill yet</p>
        <p className="mt-1 text-xs text-[#6B7280]">
          Import and analyze games in Review to build your personal opening repertoire quiz.
        </p>
      </section>
    );
  }

  return (
    <div className="space-y-5">
      {promotionPicker}
      {/* Top Controls Bar */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex p-0.5 bg-[#F1F1ED] rounded-lg" role="tablist" aria-label="Repertoire color">
            <button
              type="button"
              role="tab"
              aria-selected={color === 'white'}
              onClick={() => setColor('white')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer transition-colors tabular-nums ${
                color === 'white'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-[#5C6470] hover:text-[#14171A]'
              }`}
            >
              White ({whiteLines.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={color === 'black'}
              onClick={() => setColor('black')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer transition-colors tabular-nums ${
                color === 'black'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-[#5C6470] hover:text-[#14171A]'
              }`}
            >
              Black ({blackLines.length})
            </button>
          </div>

          <div className="inline-flex p-0.5 bg-[#F1F1ED] rounded-lg">
            {([
              ['all', `All (${activeColorLines.length})`],
              ['leaks', `Leaks (${leakCount})`],
              ['popular', 'Frequent'],
            ] as const).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setFilter(val)}
                className={`px-2.5 py-1 text-[11px] font-medium rounded-md cursor-pointer transition-colors tabular-nums ${
                  filter === val
                    ? 'bg-white text-[#14171A] shadow-xs'
                    : 'text-[#5C6470] hover:text-[#14171A]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-3 text-xs text-[#5C6470] tabular-nums">
          <span>
            Mastered: <strong className="text-[#14171A] font-mono">{masteredCount}/{activeColorLines.length}</strong>
          </span>
          <span>
            Streak: <strong className="text-[#15803D] font-mono">{streak}</strong>
          </span>
          <button
            type="button"
            onClick={handleShuffleNext}
            className="h-8 px-2.5 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-[#14171A] text-xs font-medium hover:bg-[#F3F4F6] cursor-pointer"
          >
            <Shuffle size={12} />
            Shuffle
          </button>
        </div>
      </section>

      {visibleLines.length === 0 ? (
        <section className="bg-white border border-[#E5E5E0] rounded-xl py-12 px-6 text-center">
          <p className="text-sm font-medium text-[#14171A]">No lines match this filter</p>
          <p className="mt-1 text-xs text-[#6B7280]">
            Switch back to &ldquo;All&rdquo; to practice your saved {color} opening lines.
          </p>
        </section>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left: Interactive Quiz Board */}
          <section className="lg:col-span-7 bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5 space-y-4">
            {activeLine && (
              <>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-[#14171A]">{activeLine.opening}</h3>
                    <p className="text-xs text-[#5C6470] mt-0.5 tabular-nums">
                      {activeLine.ecoCode ? `${activeLine.ecoCode} · ` : ''}
                      {activeLine.games} {activeLine.games === 1 ? 'game' : 'games'} · {activeLine.winRate}% win rate
                      {activeLine.leakMove
                        ? ` · Slip @ ${activeLine.leakMove.moveNumber}${activeLine.color === 'white' ? '.' : '...'} ${activeLine.leakMove.san}`
                        : ''}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono text-[11px] text-[#6B7280] tabular-nums">
                      {Math.min(plyIndex, activeLine.moves.length)}/{activeLine.moves.length} plies
                    </span>
                  </div>
                </div>

                {/* Progress bar */}
                <div className="h-1.5 w-full bg-[#EFEFEA] rounded-full overflow-hidden">
                  <div
                    className="h-full bg-[#16A34A] transition-all duration-200"
                    style={{
                      width: `${Math.round((Math.min(plyIndex, activeLine.moves.length) / Math.max(1, activeLine.moves.length)) * 100)}%`,
                    }}
                  />
                </div>

                <div className="w-full max-w-[440px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
                  <Chessboard
                    options={{
                      id: 'repertoire-trainer-board',
                      position: currentFen,
                      boardOrientation: activeLine.color,
                      allowDragging: isPlayerTurn && !runComplete && !checkingEngine,
                      onSquareClick,
                      onPieceDrop,
                      squareStyles,
                      arrows,
                      darkSquareStyle: { backgroundColor: '#739552' },
                      lightSquareStyle: { backgroundColor: '#EBECD0' },
                      showNotation: true,
                      animationDurationInMs: 180,
                    }}
                  />
                </div>

                {/* Action row */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => resetLine(activeLine)}
                      className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
                    >
                      <RotateCcw size={12} />
                      Restart
                    </button>
                    {!runComplete && isPlayerTurn && (
                      <button
                        type="button"
                        onClick={() => setShowHint(true)}
                        className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
                      >
                        <HelpCircle size={12} />
                        Hint
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleCheckStockfish()}
                      disabled={checkingEngine || runComplete}
                      className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] disabled:opacity-45 cursor-pointer"
                    >
                      {checkingEngine ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <Sparkles size={12} />
                      )}
                      Check best move
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={handleNextLine}
                    className="h-8 px-3.5 inline-flex items-center gap-1 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
                  >
                    Next line
                    <ChevronRight size={13} />
                  </button>
                </div>

                {/* Feedback banner */}
                {runComplete ? (
                  <div className="rounded-lg bg-[#F0FDF4] border border-[#BBF7D0] px-3.5 py-3 flex items-start gap-2.5 text-xs text-[#14532D]">
                    <Trophy size={16} className="shrink-0 mt-0.5 text-[#15803D]" />
                    <div>
                      <div className="font-semibold text-sm">
                        {mistakesInRun === 0
                          ? (mastery[activeLine.id]?.consecutivePerfectRuns ?? 0) >=
                            MASTERED_CONSECUTIVE_RUNS
                            ? `Mastered — ${MASTERED_CONSECUTIVE_RUNS} consecutive perfect runs!`
                            : `Perfect run ${(mastery[activeLine.id]?.consecutivePerfectRuns ?? 1)} of ${MASTERED_CONSECUTIVE_RUNS} — one more clean run to master this line.`
                          : `Line complete (${mistakesInRun} slip${mistakesInRun === 1 ? '' : 's'})`}
                      </div>
                      <p className="mt-0.5 font-mono text-[11px] opacity-90">
                        {formatLineMoves(activeLine.moves)}
                      </p>
                    </div>
                  </div>
                ) : feedback ? (
                  <div
                    className={`rounded-lg px-3.5 py-2.5 border text-xs flex items-start gap-2 ${
                      feedback.kind === 'correct'
                        ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#14532D]'
                        : feedback.kind === 'wrong'
                          ? 'bg-[#FEF2F2] border-[#FECACA] text-[#7F1D1D]'
                          : feedback.kind === 'leak'
                            ? 'bg-[#FFFBEB] border-[#FDE68A] text-[#92400E]'
                            : 'bg-[#F0F9FF] border-[#BAE6FD] text-[#0C4A6E]'
                    }`}
                  >
                    {feedback.kind === 'correct' ? (
                      <CheckCircle2 size={14} className="shrink-0 mt-0.5" />
                    ) : feedback.kind === 'wrong' ? (
                      <XCircle size={14} className="shrink-0 mt-0.5" />
                    ) : (
                      <Sparkles size={14} className="shrink-0 mt-0.5" />
                    )}
                    <div>
                      <div className="font-semibold">{feedback.title}</div>
                      {feedback.detail && <div className="mt-0.5 opacity-90">{feedback.detail}</div>}
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-[#5C6470]">
                    {isPlayerTurn
                      ? `Your turn (${activeLine.color}) — play your next repertoire move on the board.`
                      : 'Playing opponent’s reply...'}
                  </p>
                )}

                {/* Opening plan card when matched */}
                {activePlan && (
                  <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] p-3.5 text-xs space-y-1.5">
                    <div className="font-semibold text-[#14171A]">{activePlan.label} — Plan</div>
                    <p className="text-[#374151] leading-relaxed">{activePlan.corePlan}</p>
                    <div className="text-[11px] text-[#5C6470]">
                      <strong className="text-[#14171A]">Key squares:</strong>{' '}
                      <span className="font-mono">{activePlan.keySquares}</span> ·{' '}
                      <strong className="text-[#14171A]">Breaks:</strong> {activePlan.pawnBreaks}
                    </div>
                  </div>
                )}
              </>
            )}
          </section>

          {/* Right: Your Repertoire Lines List */}
          <aside className="lg:col-span-5 bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-[#E5E5E0] bg-[#FAF9F7] flex items-center justify-between">
              <h3 className="text-xs font-semibold text-[#14171A] uppercase tracking-wide">
                Your {color} lines ({visibleLines.length})
              </h3>
              <span className="text-[11px] text-[#6B7280]">Click to quiz</span>
            </div>
            <ul className="divide-y divide-[#EFEFEA] max-h-[600px] overflow-y-auto">
              {visibleLines.map((line) => {
                const isSelected = line.id === activeLine?.id;
                const lineMastery = mastery[line.id];
                const isMastered =
                  (lineMastery?.consecutivePerfectRuns ?? 0) >= MASTERED_CONSECUTIVE_RUNS;
                return (
                  <li key={line.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedLineId(line.id)}
                      className={`w-full text-left px-4 py-3 transition-colors cursor-pointer ${
                        isSelected ? 'bg-[#F0FDF4]' : 'hover:bg-[#FAF9F7]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[#14171A] truncate">
                          {line.opening}
                        </span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {isMastered && (
                            <CheckCircle2 size={13} className="text-[#15803D]" aria-label="Mastered" />
                          )}
                          <span className="font-mono text-[11px] text-[#5C6470] tabular-nums">
                            {line.games}g · {line.winRate}%
                          </span>
                        </div>
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-[#6B7280] truncate">
                        {line.moveSignature}
                      </div>
                      {line.altSignatures.length > 0 && (
                        <div className="mt-0.5 font-mono text-[11px] text-[#6B7280] truncate">
                          Also reached via: {line.altSignatures.join(' · ')}
                        </div>
                      )}
                      {line.leakMove && (
                        <div className="mt-1 text-[11px] text-[#C81E1E] font-medium">
                          Slip at {line.leakMove.moveNumber}
                          {line.color === 'white' ? '.' : '...'} {line.leakMove.san} (−
                          {(line.leakMove.evalDropCp / 100).toFixed(2)})
                        </div>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </aside>
        </div>
      )}
    </div>
  );
}
