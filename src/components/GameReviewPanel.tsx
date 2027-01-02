import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import {
  Area,
  AreaChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  AlertCircle,
  ArrowLeft,
  BarChart3,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  ExternalLink,
  Eye,
  Loader2,
  MessageSquare,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Search,
  Settings,
  Sparkles,
  Square,
  Star,
  Swords,
  Target,
  Undo2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import coachAvatarImg from '../assets/images/chess_coach_avatar_1798039379037.jpg';
import type {
  EvaluatedMove,
  ExplanationTheme,
  GameAnalysisResult,
  GameFullEvalRecord,
  GamePhase,
  MoveExplanation,
  PlayerColor,
  PositionEvalEntry,
  StoredGameHeader,
  StoredGameRecord,
  ThoughtNoteRecord,
} from '../types/chess.ts';
import {
  getGameFullEval,
  getGameRecord,
  getMeta,
  getThoughtsForGames,
  makeMoveKey,
  saveGameFullEval,
  saveThoughtNote,
  setMeta,
} from '../services/db.ts';
import { classifyGamePhase, extractPlyClocksFromPgn, parseTimeControlHeader } from '../services/analysisService.ts';
import { MATE_CLAMP_CP, StockfishEngineWorker } from '../services/engineWorker.ts';
import { THEME_LABELS } from '../services/coachExplanation.ts';
import {
  buildGameSummary,
  computeTurningPoints,
  deriveHabitsToFix,
} from '../services/coachLoop.ts';
import { isFullEvalComplete, mergeFullEvalRecords, missingFullEvalPlies } from '../utils/fullEval.ts';
import {
  confirmRushedCriticalMoves,
  findRushedCandidates,
  rushedMoveNote,
  type RushedCriticalMove,
} from '../services/timeManagementCoach.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';
import {
  BREAKDOWN_ORDER,
  classifyFlaggedMoveChessCom,
  classifyMoveChessCom,
  estimateGameRating,
  formatChessComScore,
  formatMoveNotation,
  MOVE_CLASS_META,
  type ChessComMoveClass,
} from '../utils/moveNotation.ts';
import {
  buildMoveCommentary,
  detectBrilliantOrGreat,
  isBookOpeningMove,
} from '../utils/moveCommentary.ts';
import { enrichCloudFlaggedMove } from '../utils/cloudMovePosition.ts';
import {
  getSoundEnabled,
  playMoveSoundForSan,
  setSoundEnabled,
} from '../utils/soundEffects.ts';
import { useBoardTheme } from '../utils/boardTheme.ts';
import { EvalBar, winProbabilityFromCp } from './EvalBar.tsx';
import { usePromotionPicker } from './PromotionPicker.tsx';
import { hasDifferentPromotion, type PromotionPiece } from '../utils/promotion.ts';
import { MoveBadge } from './MoveBadge.tsx';

interface GameReviewPanelProps {
  gameResults: GameAnalysisResult[];
  storedGames: Record<string, StoredGameHeader | StoredGameRecord>;
  requestedGameId?: string | null;
  onClearRequestedGameId?: () => void;
  fullEvalVersion?: number;
  explanations: Record<string, MoveExplanation>;
  explainingKey: string | null;
  isAnyExplanationLoading: boolean;
  explainErrors: Record<string, string>;
  onExplainMove: (move: EvaluatedMove) => void;
  onAskAboutPosition: (fen: string) => void;
  /**
   * Re-run the open game's stored analysis at a deeper depth (d14/d18),
   * replacing the stored analysis on the device and in Supabase. New games
   * are analysed at d12 automatically; this is the on-demand upgrade.
   */
  onReanalyzeGame?: (gameId: string, depth: number) => void;
  /** Upgrade currently running (game + target depth), if any. */
  reanalyzingGame?: { gameId: string; depth: number } | null;
}

const STARTING_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const DEFAULT_FULL_REVIEW_DEPTH = 14;
const REVIEW_DEPTH_OPTIONS = [
  { value: 10, label: 'd10 (Fast)' },
  { value: 12, label: 'd12 (Standard)' },
  { value: 14, label: 'd14 (Balanced)' },
  { value: 16, label: 'd16 (Deep)' },
  { value: 18, label: 'd18 (Strongest)' },
] as const;
const DEPTH_META_KEY = 'game_review_depth';
const RETRY_TOLERANCE_CP = 35;

/**
 * Watchdog for a single scoring position. The engine's own waits are
 * bounded (20s per-position timeout, 5s readyok wait), but a wedged
 * worker — or timers throttled while the tab is backgrounded — can still
 * leave a position unsettled far longer. 60s is well above any healthy
 * per-position cost, so hitting it means the worker is stuck, not slow.
 */
const SCORING_STALL_WATCHDOG_MS = 60_000;

/** Thrown when a single position makes no progress for the watchdog window. */
class ScoringStallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScoringStallError';
  }
}

/**
 * Rejects if `promise` does not settle within `timeoutMs`. The underlying
 * promise keeps running (its own engine timeouts still apply); callers
 * treat the rejection as a stall and recycle the worker. The timer is
 * cleared on settle so a healthy position never leaks a pending timeout.
 */
function withStallWatchdog<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new ScoringStallError(`No progress for ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        window.clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** "0:42" style elapsed time for the scoring progress bar. */
function formatElapsedSeconds(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

interface ParsedPly {
  ply: number; // 1-indexed
  moveNumber: number;
  color: PlayerColor;
  san: string;
  uci: string;
  from: string;
  to: string;
  fenBefore: string;
  fenAfter: string;
}

interface VariationStep {
  san: string;
  from: string;
  to: string;
  fenAfter: string;
  moveNumber: number;
  color: PlayerColor;
}

interface RetryFeedback {
  status: 'solved' | 'close' | 'wrong';
  playedSan: string;
  dropCp: number;
  message: string;
}

function parseGamePlies(pgn: string): ParsedPly[] {
  if (!pgn || !pgn.trim()) return [];
  const loader = new Chess();
  try {
    loader.loadPgn(pgn, { strict: false });
  } catch {
    return [];
  }
  const history = loader.history({ verbose: true });
  const replay = new Chess();
  const plies: ParsedPly[] = [];
  for (let i = 0; i < history.length; i++) {
    const move = history[i];
    const fenBefore = replay.fen();
    const moveNumber = replay.moveNumber();
    const color: PlayerColor = replay.turn() === 'w' ? 'white' : 'black';
    const executed = replay.move({
      from: move.from,
      to: move.to,
      promotion: move.promotion,
    });
    if (!executed) break;
    plies.push({
      ply: i + 1,
      moveNumber,
      color,
      san: executed.san,
      uci: `${executed.from}${executed.to}${executed.promotion ?? ''}`,
      from: executed.from,
      to: executed.to,
      fenBefore,
      fenAfter: replay.fen(),
    });
  }
  return plies;
}

function clampCp(cp: number): number {
  return Math.max(-MATE_CLAMP_CP, Math.min(MATE_CLAMP_CP, Math.round(cp)));
}

function winProbabilityForEntry(entry: PositionEvalEntry, side: PlayerColor): number {
  if (entry.isCheckmate) {
    const whiteWon = entry.scoreWhiteCp > 0;
    return side === 'white' ? (whiteWon ? 100 : 0) : whiteWon ? 0 : 100;
  }
  if (entry.mateWhite !== null && entry.mateWhite !== 0) {
    const whiteWinning = entry.mateWhite > 0;
    return side === 'white' ? (whiteWinning ? 100 : 0) : whiteWinning ? 0 : 100;
  }
  if (entry.isDraw) return 50;
  const cp = side === 'white' ? entry.scoreWhiteCp : -entry.scoreWhiteCp;
  return winProbabilityFromCp(cp);
}

/**
 * Plain mean of the per-move CAPS scores — the published Chess.com method.
 * (Previously a 50/50 blend of a volatility-weighted mean and a harmonic
 * mean, which pulled the number away from Chess.com's on the TalleresCBA
 * game.) Per-move formula and win-probability curve unchanged.
 */
function computeSideAccuracy(
  plies: ParsedPly[],
  evalsByPly: Record<number, PositionEvalEntry>,
  side: PlayerColor,
): number | undefined {
  let sum = 0;
  let count = 0;

  for (const p of plies) {
    if (p.color !== side) continue;
    const before = evalsByPly[p.ply - 1];
    const after = evalsByPly[p.ply];
    if (!before || !after) continue;

    const winBefore = winProbabilityForEntry(before, side);
    const winAfter = winProbabilityForEntry(after, side);
    const lost = Math.max(0, winBefore - winAfter);
    const moveAcc = Math.max(
      0,
      Math.min(100, 103.1668 * Math.exp(-0.04354 * lost) - 3.1669),
    );

    sum += moveAcc;
    count += 1;
  }

  if (count === 0) return undefined;
  return Number((sum / count).toFixed(1));
}

interface PhaseSummaryItem {
  phase: GamePhase;
  label: string;
  accuracy: number | null;
  moves: number;
  verdict: 'Great' | 'Solid' | 'Rough' | '—';
}

function computePlayerPhaseSummary(
  plies: ParsedPly[],
  evalsByPly: Record<number, PositionEvalEntry>,
  side: PlayerColor,
): PhaseSummaryItem[] {
  const buckets: Record<GamePhase, number[]> = {
    opening: [],
    middlegame: [],
    endgame: [],
  };

  for (const p of plies) {
    if (p.color !== side) continue;
    const before = evalsByPly[p.ply - 1];
    const after = evalsByPly[p.ply];
    if (!before || !after) continue;
    const phase = classifyGamePhase(p.moveNumber, p.fenBefore);
    const lost = Math.max(
      0,
      winProbabilityForEntry(before, side) - winProbabilityForEntry(after, side),
    );
    const moveAcc = Math.max(
      0,
      Math.min(100, 103.1668 * Math.exp(-0.04354 * lost) - 3.1669),
    );
    buckets[phase].push(moveAcc);
  }

  const order: Array<{ phase: GamePhase; label: string }> = [
    { phase: 'opening', label: 'Opening' },
    { phase: 'middlegame', label: 'Midgame' },
    { phase: 'endgame', label: 'Endgame' },
  ];

  return order.map(({ phase, label }) => {
    const scores = buckets[phase];
    if (scores.length === 0) {
      return { phase, label, accuracy: null, moves: 0, verdict: '—' };
    }
    const avg = Number(
      (scores.reduce((sum, s) => sum + s, 0) / scores.length).toFixed(0),
    );
    const verdict: PhaseSummaryItem['verdict'] =
      avg >= 82 ? 'Great' : avg >= 66 ? 'Solid' : 'Rough';
    return { phase, label, accuracy: avg, moves: scores.length, verdict };
  });
}

function uciToSan(fen: string, uci: string | null): string | null {
  if (!uci || uci.length < 4) return null;
  try {
    const chess = new Chess(fen);
    const m = chess.move({
      from: uci.slice(0, 2),
      to: uci.slice(2, 4),
      promotion: uci.length > 4 ? uci[4] : undefined,
    });
    return m ? m.san : uci;
  } catch {
    return uci;
  }
}

/**
 * Computes percentage position for the circular MoveBadge overlay on the destination square.
 */
function getSquareBadgePosition(square: string, orientation: PlayerColor): {
  left: string;
  top: string;
} | null {
  if (!square || square.length < 2) return null;
  const fileIdx = square.charCodeAt(0) - 97;
  const rankIdx = Number(square[1]) - 1;
  if (fileIdx < 0 || fileIdx > 7 || rankIdx < 0 || rankIdx > 7 || Number.isNaN(rankIdx)) {
    return null;
  }
  const col = orientation === 'white' ? fileIdx : 7 - fileIdx;
  const row = orientation === 'white' ? 7 - rankIdx : rankIdx;
  const rawLeft = (col + 0.9) * 12.5;
  const rawTop = (row + 0.1) * 12.5;
  return {
    left: `${Math.min(95.5, Math.max(4.5, rawLeft))}%`,
    top: `${Math.min(95.5, Math.max(4.5, rawTop))}%`,
  };
}

function CoachAvatar({ failed, onError }: { failed: boolean; onError: () => void }) {
  if (failed) {
    return (
      <div
        aria-hidden="true"
        className="w-16 h-16 sm:w-[72px] sm:h-[72px] rounded-xl bg-[#34322E] border border-[#45423D] flex items-center justify-center shrink-0 text-[#E8E6E1] font-bold text-xl"
      >
        CC
      </div>
    );
  }
  return (
    <img
      src={coachAvatarImg}
      alt="Chess Coach"
      referrerPolicy="no-referrer"
      onError={onError}
      className="w-16 h-16 sm:w-[72px] sm:h-[72px] rounded-xl object-cover shrink-0 bg-[#262522] select-none"
    />
  );
}

export function GameReviewPanel({
  gameResults,
  storedGames,
  requestedGameId,
  onClearRequestedGameId,
  fullEvalVersion = 0,
  explanations,
  explainingKey,
  isAnyExplanationLoading,
  explainErrors,
  onExplainMove,
  onAskAboutPosition,
  onReanalyzeGame,
  reanalyzingGame = null,
}: GameReviewPanelProps) {
  const [search, setSearch] = useState('');
  const [selectedGameId, setSelectedGameId] = useState<string | null>(
    () => requestedGameId ?? gameResults[0]?.gameId ?? null,
  );
  const [lazyPgnMap, setLazyPgnMap] = useState<Record<string, string>>({});
  const [currentPly, setCurrentPly] = useState(0);
  const [showBeforeWithBest, setShowBeforeWithBest] = useState(false);
  const [showBestArrow, setShowBestArrow] = useState(false);
  const [flipped, setFlipped] = useState(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [keyMomentsOnly, setKeyMomentsOnly] = useState(false);
  const [mobileGamesOpen, setMobileGamesOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [avatarFailed, setAvatarFailed] = useState(false);
  const [soundEnabled, setSoundEnabledState] = useState<boolean>(() => getSoundEnabled());
  const [boardTheme] = useBoardTheme();
  const prevPlyRef = useRef<{ gameId: string | null; ply: number }>({
    gameId: null,
    ply: 0,
  });

  // Full-game cached eval state (auto-populated during import + upgradeable to d14–d18)
  const [reviewDepth, setReviewDepth] = useState<number>(DEFAULT_FULL_REVIEW_DEPTH);
  const [fullEvalRecord, setFullEvalRecord] = useState<GameFullEvalRecord | null>(null);
  const [isScoringGame, setIsScoringGame] = useState(false);
  // True once the stored full-eval record for the selected game has been
  // read (even when there is no record). Gates the auto-repair and the
  // background repair below: neither may run while the record is still
  // loading, or a stale null state would clobber the stored record.
  const [fullEvalLoaded, setFullEvalLoaded] = useState(false);
  const [scoringProgress, setScoringProgress] = useState<{ done: number; total: number } | null>(null);
  const [scoringError, setScoringError] = useState<string | null>(null);
  // Live scoring status: which position the engine is on right now, how
  // long the run has taken, and a non-fatal note when the watchdog had to
  // skip a stalled position (shown in amber, not as an error).
  const [scoringCurrent, setScoringCurrent] = useState<{ ply: number; label: string } | null>(null);
  const [scoringElapsedSec, setScoringElapsedSec] = useState(0);
  const [scoringNotice, setScoringNotice] = useState<string | null>(null);

  // Free-explore "What if?" variation state (non-destructive)
  const [variationBaseFen, setVariationBaseFen] = useState<string | null>(null);
  const [variationSteps, setVariationSteps] = useState<VariationStep[]>([]);
  const [variationEval, setVariationEval] = useState<PositionEvalEntry | null>(null);
  const [isVariationEvalLoading, setIsVariationEvalLoading] = useState(false);

  // Inline "Retry mistake" mode state
  const [isRetryingMistake, setIsRetryingMistake] = useState(false);
  const [retryFeedback, setRetryFeedback] = useState<RetryFeedback | null>(null);
  const [isGradingRetry, setIsGradingRetry] = useState(false);

  // Dedicated Stockfish worker for this panel (terminated on unmount)
  const engineRef = useRef<StockfishEngineWorker | null>(null);
  const scoringAbortRef = useRef<AbortController | null>(null);
  // Background repair of a missing/partial full-eval record (see the
  // repair effect below). `done` marks a session that finished, was
  // aborted, or gave up, so it is never retried in a loop for this game.
  const evalRepairRef = useRef<{ gameId: string; controller: AbortController; done: boolean } | null>(null);
  const variationAbortRef = useRef<AbortController | null>(null);
  const [adhocLoading, setAdhocLoading] = useState(false);
  const [adhocError, setAdhocError] = useState<string | null>(null);

  // Coach debrief: engine-confirmed rushed critical moves (MultiPV check)
  const [rushedConfirmed, setRushedConfirmed] = useState<RushedCriticalMove[] | null>(null);
  const [rushedChecking, setRushedChecking] = useState(false);

  const activeStripMoveRef = useRef<HTMLButtonElement | null>(null);
  const moveStripContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    void getMeta<number>(DEPTH_META_KEY).then((saved) => {
      if (saved && REVIEW_DEPTH_OPTIONS.some((opt) => opt.value === saved)) {
        setReviewDepth(saved);
      }
    });
    return () => {
      scoringAbortRef.current?.abort();
      variationAbortRef.current?.abort();
      evalRepairRef.current?.controller.abort();
      evalRepairRef.current = null;
      engineRef.current?.terminate();
      engineRef.current = null;
    };
  }, []);

  const handleDepthChange = useCallback((nextDepth: number) => {
    setReviewDepth(nextDepth);
    void setMeta(DEPTH_META_KEY, nextDepth);
  }, []);

  const filteredGames = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return gameResults;
    return gameResults.filter(
      (g) =>
        g.opponent.toLowerCase().includes(q) ||
        g.opening.toLowerCase().includes(q) ||
        g.date.toLowerCase().includes(q),
    );
  }, [gameResults, search]);

  useEffect(() => {
    if (requestedGameId && gameResults.some((g) => g.gameId === requestedGameId)) {
      setSelectedGameId(requestedGameId);
      onClearRequestedGameId?.();
    }
  }, [gameResults, onClearRequestedGameId, requestedGameId]);

  useEffect(() => {
    if (gameResults.length === 0) {
      setSelectedGameId(null);
      return;
    }
    if (!selectedGameId || !gameResults.some((g) => g.gameId === selectedGameId)) {
      setSelectedGameId(gameResults[0].gameId);
    }
  }, [gameResults, selectedGameId]);

  const selectedGame = useMemo(
    () => gameResults.find((g) => g.gameId === selectedGameId) ?? null,
    [gameResults, selectedGameId],
  );

  const inlinePgn =
    selectedGame && storedGames[selectedGame.gameId] && 'pgn' in storedGames[selectedGame.gameId]
      ? (storedGames[selectedGame.gameId] as StoredGameRecord).pgn
      : '';

  useEffect(() => {
    if (!selectedGame || inlinePgn || lazyPgnMap[selectedGame.gameId] !== undefined) return;
    let cancelled = false;
    void getGameRecord(selectedGame.gameId).then((rec) => {
      if (cancelled) return;
      setLazyPgnMap((prev) => ({
        ...prev,
        [selectedGame.gameId]: rec?.pgn ?? '',
      }));
    });
    return () => {
      cancelled = true;
    };
  }, [inlinePgn, lazyPgnMap, selectedGame]);

  const storedPgn = selectedGame ? inlinePgn || lazyPgnMap[selectedGame.gameId] || '' : '';
  const plies = useMemo(() => parseGamePlies(storedPgn), [storedPgn]);

  const flaggedByPly = useMemo(() => {
    const map = new Map<number, EvaluatedMove>();
    if (!selectedGame) return map;
    for (const m of selectedGame.flaggedMoves) {
      map.set(m.ply, m);
    }
    return map;
  }, [selectedGame]);

  const sortedFlaggedPlies = useMemo(
    () => Array.from(flaggedByPly.keys()).sort((a, b) => a - b),
    [flaggedByPly],
  );

  const clearVariation = useCallback(() => {
    variationAbortRef.current?.abort();
    setVariationBaseFen(null);
    setVariationSteps([]);
    setVariationEval(null);
    setIsVariationEvalLoading(false);
  }, []);

  // Reset UI and hydrate cached full-game eval record when switching games
  useEffect(() => {
    scoringAbortRef.current?.abort();
    scoringAbortRef.current = null;
    evalRepairRef.current?.controller.abort();
    evalRepairRef.current = null;
    setFullEvalLoaded(false);
    clearVariation();
    setIsScoringGame(false);
    setScoringProgress(null);
    setScoringError(null);
    setScoringCurrent(null);
    setScoringElapsedSec(0);
    setScoringNotice(null);
    setIsPlaying(false);
    setKeyMomentsOnly(false);
    setFlipped(false);
    setShowBeforeWithBest(false);
    setShowBestArrow(false);
    setIsRetryingMistake(false);
    setRetryFeedback(null);
    setAdhocError(null);
    setRushedConfirmed(null);
    setCurrentPly(plies.length > 0 ? 1 : 0);
    setFullEvalRecord(null);

    if (!selectedGameId) return;
    let cancelled = false;
    void getGameFullEval(selectedGameId).then((rec) => {
      if (cancelled) return;
      if (rec) setFullEvalRecord(rec);
      setFullEvalLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [clearVariation, selectedGameId, plies.length]);

  // Refresh current game's cached eval silently if App auto-saved or cleared it
  useEffect(() => {
    if (!selectedGameId || fullEvalVersion === 0) return;
    let cancelled = false;
    void getGameFullEval(selectedGameId).then((rec) => {
      if (cancelled) return;
      setFullEvalRecord(rec);
      setFullEvalLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [fullEvalVersion, selectedGameId]);

  // Reset transient per-ply flags when changing ply
  useEffect(() => {
    setShowBeforeWithBest(false);
    setShowBestArrow(false);
    setAdhocError(null);
    setIsRetryingMistake(false);
    setRetryFeedback(null);
    clearVariation();
  }, [clearVariation, currentPly]);

  // The persisted sound setting lives outside React state: read the current
  // value and write both, instead of calling setSoundEnabled inside the
  // state updater (a side effect in the updater, which StrictMode may run
  // twice and which breaks the updater's purity contract).
  const handleToggleSound = useCallback(() => {
    const next = !soundEnabled;
    setSoundEnabled(next);
    setSoundEnabledState(next);
  }, [soundEnabled]);

  // Auto-play stepping
  useEffect(() => {
    if (!isPlaying) return;
    if (currentPly >= plies.length) {
      setIsPlaying(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setCurrentPly((p) => Math.min(plies.length, p + 1));
    }, 1050);
    return () => window.clearTimeout(timer);
  }, [currentPly, isPlaying, plies.length]);

  // Keyboard navigation
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (plies.length === 0) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setIsPlaying(false);
        setCurrentPly((p) => Math.max(0, p - 1));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setIsPlaying(false);
        setCurrentPly((p) => Math.min(plies.length, p + 1));
      } else if (e.key === 'Home') {
        e.preventDefault();
        setIsPlaying(false);
        setCurrentPly(0);
      } else if (e.key === 'End') {
        e.preventDefault();
        setIsPlaying(false);
        setCurrentPly(plies.length);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [plies.length]);

  // Scroll horizontal move strip ONLY horizontally so page never jumps vertically
  useEffect(() => {
    const container = moveStripContainerRef.current;
    const btn = activeStripMoveRef.current;
    if (!container || !btn) return;
    const targetLeft = btn.offsetLeft - container.clientWidth / 2 + btn.clientWidth / 2;
    container.scrollTo({ left: Math.max(0, targetLeft), behavior: 'smooth' });
  }, [currentPly]);

  const evalsByPly = fullEvalRecord?.evalsByPly ?? {};
  const totalPositions = plies.length + 1;
  const scoredCount = useMemo(() => {
    let n = 0;
    for (let i = 0; i <= plies.length; i++) {
      if (evalsByPly[i]) n += 1;
    }
    return n;
  }, [evalsByPly, plies.length]);
  const scoredAtTargetDepthCount = useMemo(() => {
    let n = 0;
    for (let i = 0; i <= plies.length; i++) {
      const e = evalsByPly[i];
      if (e && (e.isCheckmate || e.isDraw || e.depth >= reviewDepth)) n += 1;
    }
    return n;
  }, [evalsByPly, plies.length, reviewDepth]);
  const isFullyScored = plies.length > 0 && scoredCount === totalPositions;
  const isFullyScoredAtTargetDepth =
    plies.length > 0 && scoredAtTargetDepthCount === totalPositions;
  const cachedMinDepth = useMemo(() => {
    let min = Infinity;
    for (let i = 0; i <= plies.length; i++) {
      const e = evalsByPly[i];
      if (!e || e.isCheckmate || e.isDraw) continue;
      if (e.depth < min) min = e.depth;
    }
    return Number.isFinite(min) ? min : fullEvalRecord?.depth ?? null;
  }, [evalsByPly, fullEvalRecord?.depth, plies.length]);

  const activePlyObj = currentPly > 0 ? plies[currentPly - 1] ?? null : null;
  const prevPlyObj = currentPly > 1 ? plies[currentPly - 2] ?? null : null;
  const activeFlaggedMove = activePlyObj ? flaggedByPly.get(activePlyObj.ply) ?? null : null;

  // Cloud-loaded flagged moves carry no best move (the server stores only
  // ply/san/evals/label) and the game's eval graph may not have scored this
  // ply either, so "Best:" rendered "—" and the Best/Show arrows had
  // nothing to draw — even though the best move is computable on-device
  // (the same enrich the inspector and the drills use). Enrich the active
  // flagged move when it is selected, cache it per move key so stepping
  // away and back does not re-run the engine, and show the enriched move
  // everywhere the raw one is used. While the engine works, "Best:" reads
  // "computing…" instead of "—"; it only falls back to "—" when the
  // position genuinely cannot be computed (PGN unavailable or the engine
  // fails). The App-level enrich in handleExplainMove only enriches a
  // local copy that never reaches this panel, so this panel must enrich
  // for itself.
  const [enrichedFlaggedByKey, setEnrichedFlaggedByKey] = useState<
    Record<string, EvaluatedMove>
  >({});
  const [flaggedBestLoading, setFlaggedBestLoading] = useState(false);
  const activeFlaggedKey = activeFlaggedMove
    ? makeMoveKey(activeFlaggedMove.gameId, activeFlaggedMove.ply)
    : null;
  const enrichedFlaggedMove = activeFlaggedKey
    ? enrichedFlaggedByKey[activeFlaggedKey] ?? null
    : null;
  // The move actually displayed: the enriched one for cloud moves, the
  // stored one when it already carries a position and a best move.
  const displayFlaggedMove = enrichedFlaggedMove ?? activeFlaggedMove;

  useEffect(() => {
    if (!activeFlaggedMove || activeFlaggedMove.bestMoveSan) return;
    if (!activeFlaggedKey || enrichedFlaggedByKey[activeFlaggedKey]) return;
    // Do not fight the panel's other engine users (full-game scoring, the
    // ad-hoc eval, the retry drill) for the shared worker: wait until the
    // engine is free, then enrich.
    if (isScoringGame || adhocLoading || isRetryingMistake || isGradingRetry) return;
    let cancelled = false;
    setFlaggedBestLoading(true);
    void (async () => {
      try {
        if (!engineRef.current) {
          engineRef.current = new StockfishEngineWorker();
        }
        const ready = await enrichCloudFlaggedMove(activeFlaggedMove, (fen, depth) =>
          engineRef.current!.evaluatePosition(fen, depth),
        );
        if (cancelled) return;
        setEnrichedFlaggedByKey((prev) => ({ ...prev, [activeFlaggedKey]: ready }));
      } catch {
        // Genuinely cannot be computed: leave the cache empty so "Best:"
        // falls back to "—" honestly instead of showing a wrong move.
      } finally {
        if (!cancelled) setFlaggedBestLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    activeFlaggedMove,
    activeFlaggedKey,
    adhocLoading,
    enrichedFlaggedByKey,
    isGradingRetry,
    isRetryingMistake,
    isScoringGame,
  ]);
  const activeFen = activePlyObj ? activePlyObj.fenAfter : STARTING_FEN;

  // Socratic tip — a coach asks what the student considered BEFORE giving
  // the answer. Tapping "Deeper AI tip" first opens a short "What did you
  // consider here?" prompt; the answer is kept as a thought note on the
  // move (the IndexedDB `thoughts` store App already loads per game) and
  // shown next to the tip once it arrives. The one-shot behaviour is
  // unchanged: a stored tip is never re-asked, and a move that already has
  // a note goes straight to the tip.
  const [socraticAsking, setSocraticAsking] = useState(false);
  const [socraticDraft, setSocraticDraft] = useState('');
  const [socraticSaving, setSocraticSaving] = useState(false);
  const [sessionThoughts, setSessionThoughts] = useState<Record<string, ThoughtNoteRecord>>({});
  const [gameThoughts, setGameThoughts] = useState<Record<string, ThoughtNoteRecord>>({});
  // The key the tip is stored under (flaggedKey, computed below from
  // displayFlaggedMove) shares gameId/ply with activeFlaggedMove — the
  // enrich preserves both — so this early key is the same key.
  const socraticKey = activeFlaggedMove
    ? makeMoveKey(activeFlaggedMove.gameId, activeFlaggedMove.ply)
    : null;
  const socraticNotes = useMemo(
    () => ({ ...gameThoughts, ...sessionThoughts }),
    [gameThoughts, sessionThoughts],
  );
  const socraticNote = socraticKey ? socraticNotes[socraticKey] ?? null : null;

  useEffect(() => {
    if (!selectedGameId) return;
    let cancelled = false;
    void getThoughtsForGames([selectedGameId]).then((map) => {
      if (!cancelled) setGameThoughts(map);
    });
    return () => {
      cancelled = true;
    };
  }, [selectedGameId]);

  // A new flagged move gets a fresh prompt — never a stale draft or an
  // open question left over from the previous move.
  useEffect(() => {
    setSocraticAsking(false);
    setSocraticDraft('');
  }, [socraticKey]);

  const showingBeforePosition = Boolean(
    activePlyObj &&
      (isRetryingMistake || (showBeforeWithBest && (activeFlaggedMove || evalsByPly[activePlyObj.ply - 1]?.bestMoveUci))),
  );
  const gameBoardPosition = showingBeforePosition && activePlyObj
    ? activePlyObj.fenBefore
    : activeFen;

  const isExploringVariation = variationSteps.length > 0 && Boolean(variationBaseFen);
  const boardPosition = isExploringVariation
    ? variationSteps[variationSteps.length - 1].fenAfter
    : gameBoardPosition;

  const activeEvalEntry = evalsByPly[currentPly] ?? null;
  const prevEvalEntry = currentPly > 0 ? evalsByPly[currentPly - 1] ?? null : null;

  const displayedEvalEntry = useMemo<PositionEvalEntry | null>(() => {
    if (isExploringVariation) return variationEval;
    if (isRetryingMistake && !retryFeedback) return null;
    if (showingBeforePosition && activePlyObj) {
      const cachedBefore = evalsByPly[activePlyObj.ply - 1];
      if (cachedBefore) return cachedBefore;
      if (activeFlaggedMove) {
        const isWhite = activeFlaggedMove.playerColor === 'white';
        return {
          ply: activeFlaggedMove.ply - 1,
          scoreWhiteCp: isWhite ? activeFlaggedMove.evalBeforeCp : -activeFlaggedMove.evalBeforeCp,
          // Mate distance, mover's perspective on the flagged move ->
          // White's perspective here. Null for analyses stored before
          // mateBefore was recorded (then the clamped ±1000 cp is all we
          // have; the auto-eval below replaces this synthetic entry with
          // a real engine eval that carries the true mate distance).
          mateWhite:
            activeFlaggedMove.mateBefore != null
              ? isWhite
                ? activeFlaggedMove.mateBefore
                : -activeFlaggedMove.mateBefore
              : null,
          // Cloud-loaded flagged moves carry no best-move squares: the
          // template below would produce the bogus UCI
          // "undefinedundefined". Prefer the stored UCI, else null.
          bestMoveUci:
            activeFlaggedMove.bestMoveUci ??
            (activeFlaggedMove.bestFrom && activeFlaggedMove.bestTo
              ? `${activeFlaggedMove.bestFrom}${activeFlaggedMove.bestTo}`
              : null),
          bestMoveSan: activeFlaggedMove.bestMoveSan ?? null,
          pvSan: activeFlaggedMove.pvSan ?? [],
          depth: 12,
        };
      }
    }
    if (evalsByPly[currentPly]) return evalsByPly[currentPly];
    if (activeFlaggedMove) {
      const isWhite = activeFlaggedMove.playerColor === 'white';
      return {
        ply: activeFlaggedMove.ply,
        scoreWhiteCp: isWhite ? activeFlaggedMove.evalAfterCp : -activeFlaggedMove.evalAfterCp,
        // Mate distance, mover's perspective on the flagged move ->
        // White's perspective here. See the showingBeforePosition branch
        // above for why this can still be null for older stored analyses.
        mateWhite:
          activeFlaggedMove.mateAfter != null
            ? isWhite
              ? activeFlaggedMove.mateAfter
              : -activeFlaggedMove.mateAfter
            : null,
        bestMoveUci: null,
        bestMoveSan: null,
        pvSan: [],
        depth: 12,
      };
    }
    return null;
  }, [
    activeFlaggedMove,
    activePlyObj,
    currentPly,
    evalsByPly,
    isExploringVariation,
    isRetryingMistake,
    retryFeedback,
    showingBeforePosition,
    variationEval,
  ]);

  const orientation: PlayerColor = useMemo(() => {
    const base = selectedGame?.playerColor ?? 'white';
    if (!flipped) return base;
    return base === 'white' ? 'black' : 'white';
  }, [flipped, selectedGame?.playerColor]);

  // Compute Chess.com move classifications (Book, Brilliant !!, Great !, Best, etc.)
  // from the REVIEW evals (evalsByPly) only. The stored flagged set
  // (depth-12 analysis) is deliberately NOT consulted here — it stays the
  // source for drills/coach features, but display labels must follow the
  // deeper review evals, or a move the review scores as a small drop still
  // shows as a mistake (TalleresCBA game: 46.b4 was flagged at depth 12
  // but drops only 134cp at depth 18, an inaccuracy).
  const plyClasses = useMemo(() => {
    const map = new Map<number, { classification: ChessComMoveClass; dropCp: number }>();
    for (let i = 0; i < plies.length; i++) {
      const p = plies[i];
      const prevSan = i > 0 ? plies[i - 1].san : undefined;
      const before = evalsByPly[p.ply - 1];
      const after = evalsByPly[p.ply];
      if (before && after) {
        const res = classifyMoveChessCom({
          playedUci: p.uci,
          moverColor: p.color,
          before,
          after,
        });
        if (
          isBookOpeningMove({
            ply: p.ply,
            san: p.san,
            prevSan,
            dropCp: res.dropCp,
            opening: selectedGame?.opening,
          })
        ) {
          map.set(p.ply, { classification: 'book', dropCp: res.dropCp });
        } else if (res.classification === 'best') {
          const prevOppDropCp = i > 0 ? map.get(plies[i - 1].ply)?.dropCp ?? 0 : 0;
          const upgraded = detectBrilliantOrGreat({
            ply: p.ply,
            to: p.to,
            san: p.san,
            color: p.color,
            fenBefore: p.fenBefore,
            fenAfter: p.fenAfter,
            beforeEval: before,
            afterEval: after,
            prevOpponentDropCp: prevOppDropCp,
          });
          map.set(p.ply, { classification: upgraded, dropCp: res.dropCp });
        } else {
          map.set(p.ply, res);
        }
      } else if (
        isBookOpeningMove({
          ply: p.ply,
          san: p.san,
          prevSan,
          dropCp: 0,
          opening: selectedGame?.opening,
        })
      ) {
        map.set(p.ply, { classification: 'book', dropCp: 0 });
      }
    }
    return map;
  }, [evalsByPly, plies, selectedGame?.opening]);

  // Play crisp offline chess sound when stepping forward/jumping inside the same game
  useEffect(() => {
    const prev = prevPlyRef.current;
    prevPlyRef.current = { gameId: selectedGameId, ply: currentPly };
    if (!soundEnabled) return;
    if (prev.gameId !== selectedGameId || prev.ply === currentPly || currentPly <= 0) return;
    const plyObj = plies[currentPly - 1];
    if (!plyObj) return;
    const cls = plyClasses.get(plyObj.ply)?.classification;
    playMoveSoundForSan(plyObj.san, cls);
  }, [currentPly, plies, plyClasses, selectedGameId, soundEnabled]);

  const keyMomentPlies = useMemo(() => {
    const out: number[] = [];
    for (const p of plies) {
      const cls = plyClasses.get(p.ply);
      if (!cls) continue;
      if (
        cls.classification === 'brilliant' ||
        cls.classification === 'great' ||
        cls.classification === 'blunder' ||
        cls.classification === 'miss' ||
        cls.classification === 'mistake' ||
        cls.dropCp >= 120
      ) {
        out.push(p.ply);
      }
    }
    return out;
  }, [plies, plyClasses]);

  const currentMoveClass = activePlyObj ? plyClasses.get(activePlyObj.ply) ?? null : null;

  // Instant Chess.com-style commentary for EVERY move
  const currentCommentary = useMemo(() => {
    if (!activePlyObj) {
      return {
        classification: null as ChessComMoveClass | null,
        headline: selectedGame ? `Game Review · vs ${selectedGame.opponent}` : 'Starting position',
        description: selectedGame
          ? `Tap Next or use the arrow keys to step through every move with instant commentary.`
          : 'Select an analyzed game to review move by move.',
        evalLabel: displayedEvalEntry ? formatChessComScore(displayedEvalEntry) : '—',
      };
    }

    const bestSan =
      displayFlaggedMove?.bestMoveSan ?? prevEvalEntry?.bestMoveSan ?? null;

    return buildMoveCommentary({
      san: activePlyObj.san,
      moveNumber: activePlyObj.moveNumber,
      ply: activePlyObj.ply,
      color: activePlyObj.color,
      from: activePlyObj.from,
      to: activePlyObj.to,
      prevSan: prevPlyObj?.san,
      prevTo: prevPlyObj?.to,
      fenBefore: activePlyObj.fenBefore,
      fenAfter: activePlyObj.fenAfter,
      opening: selectedGame?.opening,
      classification: currentMoveClass?.classification ?? null,
      dropCp: currentMoveClass?.dropCp ?? 0,
      beforeEval: prevEvalEntry,
      afterEval: activeEvalEntry ?? displayedEvalEntry,
      bestMoveSan: bestSan,
    });
  }, [
    activeEvalEntry,
    activePlyObj,
    currentMoveClass,
    displayedEvalEntry,
    displayFlaggedMove,
    prevEvalEntry,
    prevPlyObj,
    selectedGame,
  ]);

  // Evaluate single position helper
  const evaluateSingleFen = useCallback(
    async (
      fen: string,
      ply: number,
      depth: number,
      signal?: AbortSignal,
    ): Promise<PositionEvalEntry> => {
      const chess = new Chess(fen);
      if (chess.isCheckmate()) {
        const whiteLost = chess.turn() === 'w';
        return {
          ply,
          scoreWhiteCp: whiteLost ? -MATE_CLAMP_CP : MATE_CLAMP_CP,
          mateWhite: 0,
          isCheckmate: true,
          bestMoveUci: null,
          bestMoveSan: null,
          pvSan: [],
          depth,
        };
      }
      if (chess.isGameOver()) {
        return {
          ply,
          scoreWhiteCp: 0,
          mateWhite: null,
          isDraw: true,
          bestMoveUci: null,
          bestMoveSan: null,
          pvSan: [],
          depth,
        };
      }

      if (!engineRef.current) {
        engineRef.current = new StockfishEngineWorker();
      }
      const res = await engineRef.current.evaluatePosition(fen, depth, signal);
      const isWhiteTurn = chess.turn() === 'w';
      const scoreWhiteCp = clampCp(isWhiteTurn ? res.scoreCp : -res.scoreCp);
      const mateWhite =
        res.mate !== null ? (isWhiteTurn ? res.mate : -res.mate) : null;
      return {
        ply,
        scoreWhiteCp,
        mateWhite,
        bestMoveUci: res.bestMoveUci,
        bestMoveSan: uciToSan(fen, res.bestMoveUci),
        pvSan: res.pvSan.slice(0, 5),
        depth: res.depth,
      };
    },
    [],
  );

  // Auto-evaluate explored "What if?" variation positions live (debounced)
  useEffect(() => {
    if (!isExploringVariation || isScoringGame) return;
    const fen = variationSteps[variationSteps.length - 1]?.fenAfter;
    if (!fen) return;

    variationAbortRef.current?.abort();
    const controller = new AbortController();
    variationAbortRef.current = controller;
    setIsVariationEvalLoading(true);

    const timer = window.setTimeout(() => {
      void evaluateSingleFen(fen, currentPly + variationSteps.length, 12, controller.signal)
        .then((entry) => {
          if (!controller.signal.aborted) {
            setVariationEval(entry);
          }
        })
        .catch(() => {
          // Aborted or busy
        })
        .finally(() => {
          if (variationAbortRef.current === controller) {
            variationAbortRef.current = null;
            setIsVariationEvalLoading(false);
          }
        });
    }, 180);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [currentPly, evaluateSingleFen, isExploringVariation, isScoringGame, variationSteps]);

  // Board arrows (clean by default; revealed on Show / Best / Variation / Solved Retry)
  const boardArrows = useMemo(() => {
    // Cloud-loaded flagged moves carry no from/to squares (the server
    // stores only SAN + evals), so bestFrom/bestTo/playedFrom/playedTo
    // are undefined. react-chessboard's Arrows calls `.match` on each
    // square and throws during render on an undefined one — that crashed
    // the whole app when a flagged move was shown. Build the list first,
    // then filter to arrows whose squares are present.
    const arrows: Array<{ startSquare: string; endSquare: string; color: string }> = (() => {
    if (isRetryingMistake && retryFeedback?.status !== 'solved') {
      return [];
    }
    if (isExploringVariation) {
      if (variationEval?.bestMoveUci && variationEval.bestMoveUci.length >= 4) {
        return [
          {
            startSquare: variationEval.bestMoveUci.slice(0, 2),
            endSquare: variationEval.bestMoveUci.slice(2, 4),
            color: '#81B64C',
          },
        ];
      }
      return [];
    }
    if (showingBeforePosition && displayFlaggedMove) {
      const ccClass = classifyFlaggedMoveChessCom(displayFlaggedMove);
      return [
        {
          startSquare: displayFlaggedMove.bestFrom,
          endSquare: displayFlaggedMove.bestTo,
          color: '#81B64C',
        },
        {
          startSquare: displayFlaggedMove.playedFrom,
          endSquare: displayFlaggedMove.playedTo,
          color: MOVE_CLASS_META[ccClass].bgHex,
        },
      ];
    }
    if (showingBeforePosition && prevEvalEntry?.bestMoveUci && prevEvalEntry.bestMoveUci.length >= 4) {
      return [
        {
          startSquare: prevEvalEntry.bestMoveUci.slice(0, 2),
          endSquare: prevEvalEntry.bestMoveUci.slice(2, 4),
          color: '#81B64C',
        },
      ];
    }
    if (showBestArrow) {
      if (displayFlaggedMove) {
        return [
          {
            startSquare: displayFlaggedMove.bestFrom,
            endSquare: displayFlaggedMove.bestTo,
            color: '#81B64C',
          },
        ];
      }
      if (activeEvalEntry?.bestMoveUci && activeEvalEntry.bestMoveUci.length >= 4) {
        return [
          {
            startSquare: activeEvalEntry.bestMoveUci.slice(0, 2),
            endSquare: activeEvalEntry.bestMoveUci.slice(2, 4),
            color: '#81B64C',
          },
        ];
      }
    }
      return [];
    })();
    // Final guard: never hand react-chessboard an arrow with a missing
    // square — its Arrows component calls `.match` on each square and
    // throws during render.
    return arrows.filter(
      (a) =>
        typeof a.startSquare === 'string' &&
        a.startSquare.length >= 2 &&
        typeof a.endSquare === 'string' &&
        a.endSquare.length >= 2,
    );
  }, [
    activeEvalEntry,
    displayFlaggedMove,
    isExploringVariation,
    isRetryingMistake,
    prevEvalEntry,
    retryFeedback?.status,
    showBestArrow,
    showingBeforePosition,
    variationEval,
  ]);

  // Classic Chess.com olive-yellow last-move highlight
  const squareStyles = useMemo(() => {
    if (isExploringVariation) {
      const last = variationSteps[variationSteps.length - 1];
      return {
        [last.from]: { backgroundColor: 'rgba(129, 182, 76, 0.38)' },
        [last.to]: { backgroundColor: 'rgba(129, 182, 76, 0.48)' },
      };
    }
    if (isRetryingMistake || showingBeforePosition || !activePlyObj) return {};
    if (activeFlaggedMove) {
      const cc = classifyFlaggedMoveChessCom(activeFlaggedMove);
      const hex = MOVE_CLASS_META[cc].bgHex;
      return {
        [activePlyObj.from]: { backgroundColor: `${hex}40` },
        [activePlyObj.to]: { backgroundColor: `${hex}58` },
      };
    }
    return {
      [activePlyObj.from]: { backgroundColor: 'rgba(246, 246, 105, 0.45)' },
      [activePlyObj.to]: { backgroundColor: 'rgba(246, 246, 105, 0.52)' },
    };
  }, [
    activeFlaggedMove,
    activePlyObj,
    isExploringVariation,
    isRetryingMistake,
    showingBeforePosition,
    variationSteps,
  ]);

  // Floating destination-square badge matching Chess.com screenshot
  const overlayBadge = useMemo(() => {
    if (isExploringVariation || isRetryingMistake || showingBeforePosition || !activePlyObj) {
      return null;
    }
    if (!currentCommentary.classification) return null;
    const pos = getSquareBadgePosition(activePlyObj.to, orientation);
    if (!pos) return null;
    return {
      classification: currentCommentary.classification,
      left: pos.left,
      top: pos.top,
    };
  }, [
    activePlyObj,
    currentCommentary.classification,
    isExploringVariation,
    isRetryingMistake,
    orientation,
    showingBeforePosition,
  ]);

  // Handle drag-and-drop for Retry Mistake & Free-Explore "What if?" variations.
  // `promotion` is the piece the user picked (or 'q' for a non-promotion
  // move); the picker wrapper below opens the picker for promotions.
  const executeBoardMove = useCallback(
    (
      sourceSquare: string,
      targetSquare: string | null,
      promotion: PromotionPiece,
    ): boolean => {
      if (!targetSquare || isScoringGame || isGradingRetry) return false;

      if (isRetryingMistake && activeFlaggedMove) {
        // The flagged move itself carries no position for cloud-loaded
        // games (the server stores only ply/SAN/evals) — rebuild the retry
        // board from the game's PGN replay instead. `activePlyObj` is that
        // replay: using the flagged move's fenBefore here silently opened
        // the starting position, so every retry attempt was validated
        // against the wrong board and rejected. The best move likewise
        // comes from the flagged move, else the game's full eval for this
        // ply; when neither has one, the eval-tolerance grading below
        // still works and the exact-match check is simply skipped.
        const retryFen = activePlyObj?.fenBefore ?? activeFlaggedMove.fenBefore;
        const retryBestUci =
          activeFlaggedMove.bestMoveUci ??
          evalsByPly[(activePlyObj?.ply ?? 0) - 1]?.bestMoveUci ??
          null;
        const retryBestSan =
          activeFlaggedMove.bestMoveSan ??
          evalsByPly[(activePlyObj?.ply ?? 0) - 1]?.bestMoveSan ??
          null;
        if (!retryFen) return false;
        try {
          const check = new Chess(retryFen);
          const attempt = check.move({
            from: sourceSquare,
            to: targetSquare,
            promotion,
          });
          if (!attempt) return false;
          const attemptUci = `${attempt.from}${attempt.to}${attempt.promotion ?? ''}`;
          const bestUci = retryBestUci;

          if (bestUci !== null && attemptUci === bestUci) {
            setRetryFeedback({
              status: 'solved',
              playedSan: attempt.san,
              dropCp: 0,
              message: `Best move! ${attempt.san} matches Stockfish's top choice.`,
            });
            return true;
          }

          setIsGradingRetry(true);
          void (async () => {
            try {
              const afterFen = check.fen();
              const entry = await evaluateSingleFen(afterFen, activeFlaggedMove.ply, 12);
              const isWhite = activeFlaggedMove.playerColor === 'white';
              const afterMoverCp = clampCp(isWhite ? entry.scoreWhiteCp : -entry.scoreWhiteCp);
              const beforeMoverCp = clampCp(activeFlaggedMove.evalBeforeCp);
              const dropCp = Math.max(0, beforeMoverCp - afterMoverCp);

              // A different promotion piece is a different move: =Q where
              // the best move is =N must not be "solved" by the tolerance.
              // (When the best move is unknown — unscored cloud game — the
              // tolerance alone decides.)
              if (dropCp <= RETRY_TOLERANCE_CP && (bestUci === null || !hasDifferentPromotion(attemptUci, bestUci))) {
                setRetryFeedback({
                  status: 'solved',
                  playedSan: attempt.san,
                  dropCp,
                  message: `Nice find! ${attempt.san} keeps the position nearly equal to ${retryBestSan ?? 'the best move'}.`,
                });
              } else if (dropCp < 150) {
                setRetryFeedback({
                  status: 'close',
                  playedSan: attempt.san,
                  dropCp,
                  message: `${attempt.san} is playable (drops ${(dropCp / 100).toFixed(2)}), but there is a stronger move.`,
                });
              } else {
                setRetryFeedback({
                  status: 'wrong',
                  playedSan: attempt.san,
                  dropCp,
                  message: `${attempt.san} drops ${(dropCp / 100).toFixed(2)} pawns. Try again or tap Show.`,
                });
              }
            } catch {
              setRetryFeedback({
                status: 'wrong',
                playedSan: attempt.san,
                dropCp: 0,
                message: retryBestSan
                  ? `${attempt.san} is not Stockfish's top move (${retryBestSan}).`
                  : `${attempt.san} is not Stockfish's top move.`,
              });
            } finally {
              setIsGradingRetry(false);
            }
          })();
          return false;
        } catch {
          return false;
        }
      }

      // Free-explore "What if?" variation mode
      try {
        setIsPlaying(false);
        const startFen = isExploringVariation
          ? variationSteps[variationSteps.length - 1].fenAfter
          : gameBoardPosition;
        const chess = new Chess(startFen);
        const moveNumber = chess.moveNumber();
        const color: PlayerColor = chess.turn() === 'w' ? 'white' : 'black';
        const executed = chess.move({
          from: sourceSquare,
          to: targetSquare,
          promotion,
        });
        if (!executed) return false;
        if (!isExploringVariation) {
          setVariationBaseFen(gameBoardPosition);
        }
        setVariationEval(null);
        setVariationSteps((prev) => [
          ...prev,
          {
            san: executed.san,
            from: executed.from,
            to: executed.to,
            fenAfter: chess.fen(),
            moveNumber,
            color,
          },
        ]);
        return true;
      } catch {
        return false;
      }
    },
    [
      activeFlaggedMove,
      activePlyObj,
      evalsByPly,
      evaluateSingleFen,
      gameBoardPosition,
      isExploringVariation,
      isGradingRetry,
      isRetryingMistake,
      isScoringGame,
      variationSteps,
    ],
  );

  const { requestPromotion: requestBoardPromotion, promotionPicker: boardPromotionPicker } =
    usePromotionPicker(
      useCallback(
        (from: string, to: string, piece: PromotionPiece) => {
          void executeBoardMove(from, to, piece);
        },
        [executeBoardMove],
      ),
    );

  const handleBoardPieceDrop = useCallback(
    ({
      sourceSquare,
      targetSquare,
    }: {
      sourceSquare: string;
      targetSquare: string | null;
    }): boolean => {
      if (!targetSquare || isScoringGame || isGradingRetry) return false;
      // Promotion: open the picker instead of auto-queening; the move runs
      // only on the user's choice, and cancelling cancels the move.
      // Retry uses the PGN-replayed ply position (see executeBoardMove):
      // the flagged move's own fenBefore is missing for cloud games.
      const startFen = isRetryingMistake && activeFlaggedMove
        ? activePlyObj?.fenBefore ?? activeFlaggedMove.fenBefore
        : isExploringVariation
          ? variationSteps[variationSteps.length - 1]?.fenAfter ?? gameBoardPosition
          : gameBoardPosition;
      if (requestBoardPromotion(startFen, sourceSquare, targetSquare)) return false;
      return executeBoardMove(sourceSquare, targetSquare, 'q');
    },
    [
      activeFlaggedMove,
      activePlyObj,
      executeBoardMove,
      gameBoardPosition,
      isExploringVariation,
      isGradingRetry,
      isRetryingMistake,
      isScoringGame,
      requestBoardPromotion,
      variationSteps,
    ],
  );

  const {
    onSquareClick,
    onPieceDrop,
    squareStyles: activeSquareStyles,
  } = useClickToMove({
    fen: boardPosition,
    enabled: !isScoringGame && !isGradingRetry,
    turnColor: isRetryingMistake ? activeFlaggedMove?.playerColor : undefined,
    onMove: (from, to) => handleBoardPieceDrop({ sourceSquare: from, targetSquare: to }),
    customSquareStyles: squareStyles,
  });

  const handleStopScoring = useCallback(() => {
    scoringAbortRef.current?.abort();
    void engineRef.current?.stop();
  }, []);

  const handleScoreEveryMove = useCallback(async () => {
    if (!selectedGame || plies.length === 0 || isScoringGame) return;
    const gameId = selectedGame.gameId;
    const targetDepth = reviewDepth;
    const controller = new AbortController();
    scoringAbortRef.current = controller;
    // Scoring owns the engine now: stop any background eval repair.
    evalRepairRef.current?.controller.abort();
    if (evalRepairRef.current) evalRepairRef.current.done = true;

    setIsScoringGame(true);
    setScoringError(null);
    setScoringNotice(null);
    setScoringCurrent(null);
    setScoringElapsedSec(0);

    // Elapsed-time ticker for the progress bar (cleared in finally).
    const scoringStartMs = Date.now();
    const elapsedTimer = window.setInterval(() => {
      setScoringElapsedSec(Math.floor((Date.now() - scoringStartMs) / 1000));
    }, 500);

    // Human label for the position being evaluated ("24. Qf4").
    const labelForPly = (ply: number): string => {
      if (ply === 0) return 'start position';
      const move = plies[ply - 1];
      if (!move) return `ply ${ply}`;
      const moveNo = Math.ceil(ply / 2);
      return `${moveNo}${ply % 2 === 1 ? '.' : '...'} ${move.san}`;
    };

    // Read the stored record fresh: the state copy can be stale if a
    // background writer (analysis, repair) saved after this render.
    const storedRec = await getGameFullEval(gameId).catch(() => null);
    const workingMap: Record<number, PositionEvalEntry> = {
      ...(storedRec?.gameId === gameId
        ? storedRec.evalsByPly
        : fullEvalRecord?.gameId === gameId
          ? fullEvalRecord.evalsByPly
          : {}),
    };

    const positions: Array<{ ply: number; fen: string }> = [
      { ply: 0, fen: STARTING_FEN },
      ...plies.map((p) => ({ ply: p.ply, fen: p.fenAfter })),
    ];

    const isAlreadyDeepEnough = (entry: PositionEvalEntry | undefined) =>
      Boolean(entry && (entry.isCheckmate || entry.isDraw || entry.depth >= targetDepth));

    let done = positions.filter((pos) => isAlreadyDeepEnough(workingMap[pos.ply])).length;
    setScoringProgress({ done, total: positions.length });
    // Positions the watchdog had to skip (recycled worker, resumed on
    // the next unscored position). They stay unscored; "Finish scoring"
    // retries them.
    let stalledSkips = 0;

    try {
      if (!engineRef.current) {
        engineRef.current = new StockfishEngineWorker();
      }
      await engineRef.current.init();

      for (const pos of positions) {
        if (controller.signal.aborted) {
          throw new DOMException('Scoring cancelled', 'AbortError');
        }
        if (isAlreadyDeepEnough(workingMap[pos.ply])) continue;

        setScoringCurrent({ ply: pos.ply, label: labelForPly(pos.ply) });
        let entry: PositionEvalEntry;
        try {
          entry = await withStallWatchdog(
            evaluateSingleFen(pos.fen, pos.ply, targetDepth, controller.signal),
            SCORING_STALL_WATCHDOG_MS,
          );
        } catch (err) {
          if (err instanceof ScoringStallError) {
            // The engine wedged on this position — its own 20s timeout
            // never fired (e.g. throttled timers while the tab was
            // backgrounded). Recycle the worker and move on instead of
            // sitting silent on one position forever.
            engineRef.current?.terminate();
            engineRef.current = new StockfishEngineWorker();
            stalledSkips += 1;
            continue;
          }
          throw err;
        }
        workingMap[pos.ply] = entry;
        done += 1;

        const updatedRecord: GameFullEvalRecord = {
          gameId,
          depth: targetDepth,
          totalPlies: plies.length,
          evalsByPly: { ...workingMap },
          whiteAccuracy: computeSideAccuracy(plies, workingMap, 'white'),
          blackAccuracy: computeSideAccuracy(plies, workingMap, 'black'),
          updatedAt: Date.now(),
        };
        setFullEvalRecord(updatedRecord);
        setScoringProgress({ done, total: positions.length });
      }

      const finalRecord: GameFullEvalRecord = {
        gameId,
        depth: targetDepth,
        totalPlies: plies.length,
        evalsByPly: { ...workingMap },
        whiteAccuracy: computeSideAccuracy(plies, workingMap, 'white'),
        blackAccuracy: computeSideAccuracy(plies, workingMap, 'black'),
        updatedAt: Date.now(),
      };
      // Merge with the stored record (re-read first): never shrink it.
      const storedFinal = await getGameFullEval(gameId).catch(() => null);
      const mergedFinal = mergeFullEvalRecords(storedFinal, finalRecord);
      setFullEvalRecord(mergedFinal);
      await saveGameFullEval(mergedFinal);
      if (stalledSkips > 0) {
        setScoringNotice(
          `Skipped ${stalledSkips} stalled position${stalledSkips === 1 ? '' : 's'} — tap “Finish scoring” to retry.`,
        );
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        if (Object.keys(workingMap).length > 0) {
          const partial: GameFullEvalRecord = {
            gameId,
            depth: targetDepth,
            totalPlies: plies.length,
            evalsByPly: { ...workingMap },
            whiteAccuracy: computeSideAccuracy(plies, workingMap, 'white'),
            blackAccuracy: computeSideAccuracy(plies, workingMap, 'black'),
            updatedAt: Date.now(),
          };
          // Merge with the stored record (re-read first): a partial save
          // must fill holes, never overwrite a complete record.
          const storedPartial = await getGameFullEval(gameId).catch(() => null);
          const mergedPartial = mergeFullEvalRecords(storedPartial, partial);
          await saveGameFullEval(mergedPartial);
        }
      } else {
        setScoringError(
          err instanceof Error ? err.message : 'Failed to evaluate all positions.',
        );
      }
    } finally {
      window.clearInterval(elapsedTimer);
      if (scoringAbortRef.current === controller) {
        scoringAbortRef.current = null;
      }
      setScoringCurrent(null);
      setIsScoringGame(false);
    }
  }, [evaluateSingleFen, fullEvalRecord, isScoringGame, plies, reviewDepth, selectedGame]);

  const handleEvalCurrentPosition = useCallback(async (source?: 'auto' | 'manual') => {
    if (!selectedGame || adhocLoading || isScoringGame) return;
    // The background eval repair owns the engine while it runs: an
    // automatic (step-through) eval stands down, an explicit tap wins
    // and stops the repair.
    if (source === 'auto' && evalRepairRef.current && !evalRepairRef.current.done) return;
    if (source !== 'auto') {
      evalRepairRef.current?.controller.abort();
      if (evalRepairRef.current) evalRepairRef.current.done = true;
    }
    // A cached entry that is shallower than the target depth is stale and
    // must not be trusted: it can miss a forced mate entirely (the
    // Mosab_gamal position after 31...Qxd4+ scored 0.00 at depth 12 and
    // mate -4 at depth 14). Re-evaluate it at the target depth instead of
    // returning early just because an entry exists.
    const targetDepth = Math.max(12, reviewDepth);
    if (activeEvalEntry && (activeEvalEntry.depth ?? 0) >= targetDepth) return;
    setAdhocLoading(true);
    setAdhocError(null);
    try {
      const entry = await evaluateSingleFen(activeFen, currentPly, Math.max(12, reviewDepth));
      const nextMap: Record<number, PositionEvalEntry> = {
        ...(fullEvalRecord?.gameId === selectedGame.gameId
          ? fullEvalRecord.evalsByPly
          : {}),
        [currentPly]: entry,
      };
      const updatedRecord: GameFullEvalRecord = {
        gameId: selectedGame.gameId,
        depth: fullEvalRecord?.depth ?? reviewDepth,
        totalPlies: plies.length,
        evalsByPly: nextMap,
        whiteAccuracy: computeSideAccuracy(plies, nextMap, 'white'),
        blackAccuracy: computeSideAccuracy(plies, nextMap, 'black'),
        updatedAt: Date.now(),
      };
      // Merge with the stored record (re-read first): a writer that
      // started before the record finished loading must not overwrite a
      // complete record with a one-entry one.
      const stored = await getGameFullEval(selectedGame.gameId).catch(() => null);
      const merged = mergeFullEvalRecords(stored, updatedRecord);
      setFullEvalRecord(merged);
      await saveGameFullEval(merged);
    } catch (err) {
      setAdhocError(
        err instanceof Error ? err.message : 'Could not evaluate position.',
      );
    } finally {
      setAdhocLoading(false);
    }
  }, [activeEvalEntry, activeFen, adhocLoading, currentPly, evaluateSingleFen, fullEvalRecord, isScoringGame, plies, reviewDepth, selectedGame]);

  // Auto-repair a stale or missing eval for the position on screen.
  // Analyses stored at depth 12 can be wrong (the Mosab_gamal mate in 4
  // scored 0.00 at depth 12); the Review target depth is 14. When the
  // user steps to a ply whose cached entry is missing or shallower than
  // the target, evaluate it on-device at the target depth and save it —
  // the same single-position eval the Show/Best buttons already use.
  // This upgrades the record lazily, one position at a time, as the user
  // browses, so a stale game corrects itself without a manual
  // "Score all moves". Guarded out while a variation, a drill retry, or
  // a full-game score is running.
  // The attempted-key ref stops a retry loop if the engine keeps failing
  // for one ply: an attempt is recorded before it runs, so a failed eval
  // is not retried until the user leaves and comes back to that ply.
  const autoEvalAttemptedRef = useRef<string>('');
  useEffect(() => {
    if (
      !selectedGame ||
      isExploringVariation ||
      isRetryingMistake ||
      isScoringGame ||
      adhocLoading
    ) {
      return;
    }
    // Never before the stored record has loaded: evalsByPly is empty
    // while it loads, so an eval here would save a one-entry record
    // over the complete one. Never while the background repair owns the
    // engine, and never while the record is incomplete — the repair
    // fills the missing positions; this only tops up a complete record.
    if (!fullEvalLoaded) return;
    if (evalRepairRef.current && !evalRepairRef.current.done) return;
    if (!isFullEvalComplete(fullEvalRecord, plies.length)) return;
    const targetDepth = Math.max(12, reviewDepth);
    const entry = evalsByPly[currentPly];
    if (entry && (entry.depth ?? 0) >= targetDepth) return;
    const key = `${selectedGame.gameId}:${currentPly}`;
    if (autoEvalAttemptedRef.current === key) return;
    autoEvalAttemptedRef.current = key;
    void handleEvalCurrentPosition('auto');
  }, [
    adhocLoading,
    currentPly,
    evalsByPly,
    fullEvalLoaded,
    fullEvalRecord,
    handleEvalCurrentPosition,
    isExploringVariation,
    isRetryingMistake,
    isScoringGame,
    plies.length,
    reviewDepth,
    selectedGame,
  ]);

  const handleJumpNextMistake = useCallback(() => {
    if (sortedFlaggedPlies.length === 0) return;
    setIsPlaying(false);
    const next = sortedFlaggedPlies.find((ply) => ply > currentPly);
    setCurrentPly(next ?? sortedFlaggedPlies[0]);
  }, [currentPly, sortedFlaggedPlies]);

  const handleActionPrimaryRetryOrMistakes = useCallback(() => {
    if (activeFlaggedMove) {
      setShowBeforeWithBest(false);
      setShowBestArrow(false);
      setRetryFeedback(null);
      setIsRetryingMistake((v) => !v);
      return;
    }
    handleJumpNextMistake();
  }, [activeFlaggedMove, handleJumpNextMistake]);

  // Background repair of a missing or partial per-ply eval record.
  // The analysis (d12 auto, d14/d18 upgrade) saves a full record, but a
  // record can still arrive partial — the 2 Jan ArviiiiiRV game showed
  // "Scored 2/55" although its d14 analysis ran fine. When a game is
  // opened and its stored analysis exists but the eval record is missing
  // or partial, fill the missing positions here, at the ANALYSIS depth
  // for that game (selectedGame.depth, default d12) — never the review
  // depth, never d18 unless the analysis itself was d18. This is not
  // Review scoring: it shows no scoring UI and never touches the Score
  // all / Finish / Upgrade buttons, which stay manual. It aborts the
  // moment scoring starts, the user asks for a position, the game
  // changes, or the panel unmounts. A session that ends with positions
  // still missing (stall, abort) is not retried in a loop for this game;
  // reopening the game resumes it.
  useEffect(() => {
    if (!selectedGame || plies.length === 0 || !fullEvalLoaded || isScoringGame) return;
    const session = evalRepairRef.current;
    if (session && session.gameId === selectedGame.gameId) return;
    const missing = missingFullEvalPlies(fullEvalRecord, plies.length);
    if (missing.length === 0) return;
    const analysisDepth = selectedGame.depth ?? 12;
    const controller = new AbortController();
    evalRepairRef.current = { gameId: selectedGame.gameId, controller, done: false };
    const gameId = selectedGame.gameId;
    const fens = new Map<number, string>();
    fens.set(0, STARTING_FEN);
    for (const p of plies) fens.set(p.ply, p.fenAfter);
    void (async () => {
      let working: Record<number, PositionEvalEntry> = { ...(fullEvalRecord?.evalsByPly ?? {}) };
      try {
        for (const ply of missing) {
          if (controller.signal.aborted || scoringAbortRef.current) break;
          const existing = working[ply];
          if (existing && (existing.depth ?? 0) >= analysisDepth) continue;
          const fen = fens.get(ply);
          if (!fen) continue;
          let entry: PositionEvalEntry;
          try {
            entry = await withStallWatchdog(
              evaluateSingleFen(fen, ply, analysisDepth, controller.signal),
              SCORING_STALL_WATCHDOG_MS,
            );
          } catch (err) {
            if (err instanceof DOMException && err.name === 'AbortError') break;
            continue; // stall/engine error on one position: leave it for manual scoring
          }
          working[ply] = entry;
          const updated: GameFullEvalRecord = {
            gameId,
            depth: analysisDepth,
            totalPlies: plies.length,
            evalsByPly: { ...working },
            whiteAccuracy: computeSideAccuracy(plies, working, 'white'),
            blackAccuracy: computeSideAccuracy(plies, working, 'black'),
            updatedAt: Date.now(),
          };
          const stored = await getGameFullEval(gameId).catch(() => null);
          const merged = mergeFullEvalRecords(stored, updated);
          working = { ...merged.evalsByPly };
          await saveGameFullEval(merged);
          setFullEvalRecord(merged);
        }
      } finally {
        const s = evalRepairRef.current;
        if (s && s.controller === controller) s.done = true;
      }
    })();
  }, [selectedGame, fullEvalLoaded, fullEvalRecord, plies, isScoringGame, evaluateSingleFen]);

  const handleActionShow = useCallback(() => {
    setIsPlaying(false);
    setIsRetryingMistake(false);
    if (activeFlaggedMove || prevEvalEntry?.bestMoveUci) {
      setShowBeforeWithBest((v) => !v);
    } else if (!activeEvalEntry && !adhocLoading && !isScoringGame) {
      void handleEvalCurrentPosition();
    } else {
      setShowBestArrow((v) => !v);
    }
  }, [
    activeEvalEntry,
    activeFlaggedMove,
    adhocLoading,
    handleEvalCurrentPosition,
    isScoringGame,
    prevEvalEntry,
  ]);

  const handleActionBest = useCallback(() => {
    setIsPlaying(false);
    setIsRetryingMistake(false);
    if (activeFlaggedMove) {
      setShowBeforeWithBest(true);
      setShowBestArrow(true);
    } else if (!activeEvalEntry && !prevEvalEntry && !adhocLoading && !isScoringGame) {
      void handleEvalCurrentPosition();
      setShowBestArrow(true);
    } else {
      setShowBestArrow((v) => !v);
    }
  }, [
    activeEvalEntry,
    activeFlaggedMove,
    adhocLoading,
    handleEvalCurrentPosition,
    isScoringGame,
    prevEvalEntry,
  ]);

  const handleActionNext = useCallback(() => {
    setIsPlaying(false);
    if (keyMomentsOnly && keyMomentPlies.length > 0) {
      const nextMoment = keyMomentPlies.find((ply) => ply > currentPly);
      setCurrentPly(nextMoment ?? keyMomentPlies[0]);
      return;
    }
    if (currentPly < plies.length) {
      setCurrentPly((p) => Math.min(plies.length, p + 1));
    } else if (plies.length > 0) {
      setCurrentPly(1);
    }
  }, [currentPly, keyMomentPlies, keyMomentsOnly, plies.length]);

  const handleToggleKeyMoments = useCallback(() => {
    setIsPlaying(false);
    setKeyMomentsOnly((prev) => {
      const next = !prev;
      if (next && keyMomentPlies.length > 0 && !keyMomentPlies.includes(currentPly)) {
        const upcoming = keyMomentPlies.find((ply) => ply > currentPly);
        setCurrentPly(upcoming ?? keyMomentPlies[0]);
      }
      return next;
    });
  }, [currentPly, keyMomentPlies]);

  const moveBreakdown = useMemo(() => {
    const counts: Record<ChessComMoveClass, { white: number; black: number }> = {
      brilliant: { white: 0, black: 0 },
      great: { white: 0, black: 0 },
      best: { white: 0, black: 0 },
      excellent: { white: 0, black: 0 },
      good: { white: 0, black: 0 },
      book: { white: 0, black: 0 },
      inaccuracy: { white: 0, black: 0 },
      mistake: { white: 0, black: 0 },
      miss: { white: 0, black: 0 },
      blunder: { white: 0, black: 0 },
    };
    for (const p of plies) {
      const c = plyClasses.get(p.ply);
      if (!c) continue;
      counts[c.classification][p.color] += 1;
    }
    return counts;
  }, [plies, plyClasses]);

  const hasAnyBreakdown = useMemo(
    () => BREAKDOWN_ORDER.some((k) => moveBreakdown[k].white + moveBreakdown[k].black > 0),
    [moveBreakdown],
  );

  const chartData = useMemo(() => {
    const rows: Array<{
      ply: number;
      label: string;
      pawns: number;
      rawText: string;
    }> = [];
    for (let i = 0; i <= plies.length; i++) {
      const entry = evalsByPly[i];
      if (!entry) continue;
      const plyObj = i > 0 ? plies[i - 1] : null;
      const pawns = Number((clampCp(entry.scoreWhiteCp) / 100).toFixed(2));
      rows.push({
        ply: i,
        label: plyObj ? formatMoveNotation(plyObj.moveNumber, plyObj.color, plyObj.san) : 'Start',
        pawns,
        rawText: formatChessComScore(entry),
      });
    }
    return rows;
  }, [evalsByPly, plies]);

  const moveRows = useMemo(() => {
    const rows: Array<{ moveNumber: number; white?: ParsedPly; black?: ParsedPly }> = [];
    for (let i = 0; i < plies.length; i += 2) {
      rows.push({
        moveNumber: plies[i].moveNumber,
        white: plies[i],
        black: plies[i + 1],
      });
    }
    return rows;
  }, [plies]);

  const whiteAccuracy = useMemo(
    () => (plies.length > 0 && scoredCount >= 2 ? computeSideAccuracy(plies, evalsByPly, 'white') : undefined),
    [evalsByPly, plies, scoredCount],
  );
  const blackAccuracy = useMemo(
    () => (plies.length > 0 && scoredCount >= 2 ? computeSideAccuracy(plies, evalsByPly, 'black') : undefined),
    [evalsByPly, plies, scoredCount],
  );
  const playerPhaseSummary = useMemo(
    () =>
      selectedGame && plies.length > 0 && scoredCount >= 2
        ? computePlayerPhaseSummary(plies, evalsByPly, selectedGame.playerColor)
        : [],
    [evalsByPly, plies, scoredCount, selectedGame],
  );

  // Per-ply clock data (kept for rushed-move detection; the time chart is gone).
  interface MoveTimeDatum {
    ply: number;
    label: string;
    color: 'white' | 'black';
    timeSpentSec: number;
    clockRemainingSec: number;
    classification?: ChessComMoveClass;
  }

  const moveTimeData = useMemo<MoveTimeDatum[]>(() => {
    if (!storedPgn || plies.length === 0) return [];
    const clocks = extractPlyClocksFromPgn(storedPgn);
    if (clocks.size < 2) return [];
    // Time spent on a move is (clock before my move) + increment − (clock
    // after my move): the increment is credited when the move is made, so
    // ignoring it understates every move by the increment (and clamps
    // genuinely long thinks to 0 in increment games). The first move of
    // each colour baselines on the initial clock instead of being skipped.
    const { initialClockSec, incrementSec = 0 } = parseTimeControlHeader(storedPgn);
    const rows: MoveTimeDatum[] = [];
    for (let i = 0; i < plies.length; i++) {
      const p = plies[i];
      const curClk = clocks.get(p.ply);
      if (curClk === undefined) continue;
      const prevSameColorClk =
        p.ply > 2 ? clocks.get(p.ply - 2) : initialClockSec;
      if (prevSameColorClk === undefined) continue;
      const spent = Math.max(0, Math.round((prevSameColorClk + incrementSec - curClk) * 10) / 10);
      rows.push({
        ply: p.ply,
        label: formatMoveNotation(p.moveNumber, p.color, p.san),
        color: p.color,
        timeSpentSec: spent,
        clockRemainingSec: curClk,
        classification: plyClasses.get(p.ply)?.classification,
      });
    }
    return rows;
  }, [plies, plyClasses, storedPgn]);

  if (gameResults.length === 0) {
    return (
      <div className="bg-[#262522] text-[#E8E6E1] border border-[#3A3834] rounded-2xl py-16 px-6 text-center">
        <p className="text-sm font-semibold text-white">No analyzed games yet</p>
        <p className="mt-1 text-xs text-[#A8A49E]">
          Run &ldquo;Find blunders&rdquo; above to load your games for Chess.com-style Game Review.
        </p>
      </div>
    );
  }

  // Look the result up by the move actually passed to onExplainMove
  // (displayFlaggedMove — the enriched move). App stores the explanation
  // under that move's key, so the lookup must use the same move; deriving it
  // from activeFlaggedMove instead would silently miss if the two ever
  // disagreed. (They agree today — enrich preserves gameId/ply — so this is
  // identical-by-construction, not a behaviour change.)
  const flaggedKey = displayFlaggedMove
    ? makeMoveKey(displayFlaggedMove.gameId, displayFlaggedMove.ply)
    : null;
  const flaggedExplanation = flaggedKey ? explanations[flaggedKey] ?? null : null;
  const flaggedError = flaggedKey ? explainErrors[flaggedKey] ?? null : null;
  const isExplainingFlagged = Boolean(flaggedKey && explainingKey === flaggedKey);

  // Cloud-loaded flagged moves carry no best move (the server stores only
  // ply/san/evals/label), so "Best:" rendered blank. The panel now enriches
  // the active flagged move on-device (see displayFlaggedMove above), so
  // use that first; the eval graph the panel already has names the best
  // move from the position before the mistake — the same source the
  // commentary's "Playing X kept..." line falls back to — so use it when
  // the move itself has none.
  const flaggedBestMoveSan =
    displayFlaggedMove?.bestMoveSan ?? prevEvalEntry?.bestMoveSan ?? null;

  // Socratic tip handlers — the question comes before the existing
  // onExplainMove call, which is invoked unchanged.
  const socraticMove = displayFlaggedMove ?? activeFlaggedMove;
  const handleTipButton = () => {
    if (!socraticMove) return;
    // A move that already has a note (this session or a previous one)
    // goes straight to the tip — never re-ask the same question.
    if (socraticNote && !socraticNote.skipped) {
      onExplainMove(socraticMove);
      return;
    }
    setSocraticDraft(socraticNote?.note ?? '');
    setSocraticAsking(true);
  };
  const handleSubmitSocratic = () => {
    if (!socraticMove || !socraticKey) return;
    const note = socraticDraft.trim();
    setSocraticAsking(false);
    if (note) {
      const record: ThoughtNoteRecord = {
        key: socraticKey,
        gameId: socraticMove.gameId,
        ply: socraticMove.ply,
        note,
        skipped: false,
        updatedAt: Date.now(),
      };
      setSocraticSaving(true);
      void saveThoughtNote(record)
        .then(() => {
          setSessionThoughts((prev) => ({ ...prev, [socraticKey]: record }));
        })
        .catch(() => {
          // The tip still arrives: a storage failure must not block the
          // explanation, and the answer stays on screen for this session.
          setSessionThoughts((prev) => ({ ...prev, [socraticKey]: record }));
        })
        .finally(() => setSocraticSaving(false));
    }
    onExplainMove(socraticMove);
  };
  const handleSkipSocratic = () => {
    if (!socraticMove) return;
    setSocraticAsking(false);
    onExplainMove(socraticMove);
  };

  const playerIsWhite = selectedGame?.playerColor === 'white';
  const playerAccuracy = playerIsWhite ? whiteAccuracy : blackAccuracy;
  const opponentAccuracy = playerIsWhite ? blackAccuracy : whiteAccuracy;
  const playerGameRating =
    selectedGame && playerAccuracy !== undefined
      ? estimateGameRating({
          accuracy: playerAccuracy,
          baseRating: selectedGame.playerRating,
          opponentRating: selectedGame.opponentRating,
        })
      : undefined;
  const opponentGameRating =
    selectedGame && opponentAccuracy !== undefined
      ? estimateGameRating({
          accuracy: opponentAccuracy,
          baseRating: selectedGame.opponentRating,
          opponentRating: selectedGame.playerRating,
        })
      : undefined;

  // --- Coach debrief (Slice C): turning points + one-sentence summary +
  // top habits, all computed locally from the cached eval graph and the
  // game's flagged moves. No new Gemini call, no invented moves/evals. ---
  const themeByKey = useMemo(() => {
    const map: Record<string, ExplanationTheme | undefined> = {};
    for (const [key, exp] of Object.entries(explanations)) {
      map[key] = exp.theme;
    }
    return map;
  }, [explanations]);

  const debrief = useMemo(() => {
    if (!selectedGame || plies.length === 0) return null;
    const turningPoints = computeTurningPoints(
      plies,
      evalsByPly,
      selectedGame.playerColor,
    );
    const habits = deriveHabitsToFix(selectedGame.flaggedMoves, themeByKey);
    const summary = buildGameSummary({
      game: selectedGame,
      playerAccuracy,
      turningPoints,
      flaggedCount: selectedGame.flaggedMoves.length,
    });
    return { turningPoints, habits, summary };
  }, [evalsByPly, plies, playerAccuracy, selectedGame, themeByKey]);

  // Rushed-move candidates: player moves played in <5s (clock data only;
  // games without clocks simply yield no candidates — never estimated).
  const timeSpentByPly = useMemo(() => {
    const map = new Map<number, number>();
    for (const d of moveTimeData) map.set(d.ply, d.timeSpentSec);
    return map;
  }, [moveTimeData]);

  const rushedCandidates = useMemo(() => {
    if (!selectedGame) return [];
    return findRushedCandidates(
      plies,
      timeSpentByPly,
      evalsByPly,
      selectedGame.playerColor,
      new Set(sortedFlaggedPlies),
    );
  }, [evalsByPly, plies, selectedGame, sortedFlaggedPlies, timeSpentByPly]);

  const handleCheckRushed = useCallback(async () => {
    if (rushedChecking || rushedCandidates.length === 0) return;
    setRushedChecking(true);
    try {
      if (!engineRef.current) {
        engineRef.current = new StockfishEngineWorker();
      }
      const confirmed = await confirmRushedCriticalMoves(
        engineRef.current,
        rushedCandidates,
      );
      setRushedConfirmed(confirmed);
    } finally {
      setRushedChecking(false);
    }
  }, [rushedCandidates, rushedChecking]);

  const speechEvalLabel = isExploringVariation
    ? variationEval
      ? formatChessComScore(variationEval)
      : '...'
    : isRetryingMistake && !retryFeedback
      ? '?'
      : currentCommentary.evalLabel ?? (displayedEvalEntry ? formatChessComScore(displayedEvalEntry) : '—');

  const gamesListContent = (
    <>
      <div className="p-3 border-b border-[#3A3834] space-y-2">
        <div className="flex items-center justify-between">
          <div className="text-xs font-semibold text-white">
            Analyzed games ({gameResults.length})
          </div>
          <button
            type="button"
            onClick={() => setMobileGamesOpen(false)}
            aria-label="Close games list"
            className="lg:hidden h-8 w-8 inline-flex items-center justify-center rounded-md text-[#C7C4BE] hover:bg-[#3A3834] cursor-pointer"
          >
            <X size={16} />
          </button>
        </div>
        <div className="relative">
          <Search
            size={13}
            className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[#8F8C86]"
          />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter opponent or opening"
            className="w-full h-9 pl-8 pr-2.5 text-xs bg-[#262522] border border-[#3F3D39] rounded-lg text-white placeholder:text-[#7E7B75] focus:border-[#81B64C] focus:outline-none"
          />
        </div>
      </div>
      <div className="max-h-[680px] overflow-y-auto divide-y divide-[#383632]">
        {filteredGames.map((g) => {
          const blunders = g.flaggedMoves.filter((m) => m.classification === 'blunder').length;
          const mistakes = g.flaggedMoves.length - blunders;
          const isSelected = g.gameId === selectedGameId;
          return (
            <button
              key={g.gameId}
              type="button"
              onClick={() => {
                setSelectedGameId(g.gameId);
                setMobileGamesOpen(false);
              }}
              className={`w-full text-left px-3 py-2.5 transition-colors cursor-pointer ${
                isSelected ? 'bg-[#3D3B37]' : 'hover:bg-[#35332F]'
              }`}
            >
              <div className="flex items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-white truncate">vs {g.opponent}</span>
                <span
                  className={`text-[10px] font-bold uppercase shrink-0 ${
                    g.result === 'win'
                      ? 'text-[#81B64C]'
                      : g.result === 'loss'
                        ? 'text-[#EE6B6E]'
                        : 'text-[#A8A49E]'
                  }`}
                >
                  {g.result}
                </span>
              </div>
              <div className="mt-0.5 text-[11px] text-[#A8A49E] truncate">{g.opening}</div>
              <div className="mt-1 flex items-center justify-between gap-2 text-[10px] font-mono tabular-nums text-[#8F8C86]">
                <span>{g.date}</span>
                <span>
                  <span className="text-[#EE6B6E] font-semibold">{blunders}??</span>{' '}
                  <span className="text-[#E58F2A] font-semibold">{mistakes}?</span>
                </span>
              </div>
            </button>
          );
        })}
      </div>
    </>
  );

  return (
    <>
      {boardPromotionPicker}
      <div className="bg-[#262522] text-[#E8E6E1] rounded-2xl border border-[#3A3834] overflow-hidden">
        <div className="grid grid-cols-1 lg:grid-cols-12 items-start">
          {/* Desktop Games Sidebar */}
          <aside className="hidden lg:block lg:col-span-3 bg-[#302E2B] border-r border-[#3A3834] min-h-[760px]">
            {gamesListContent}
          </aside>

          {/* Mobile Games Drawer */}
          {mobileGamesOpen && (
            <div className="fixed inset-0 z-50 lg:hidden flex">
              <div
                className="fixed inset-0 bg-black/60"
                onClick={() => setMobileGamesOpen(false)}
              />
              <div className="relative z-10 w-[85vw] max-w-xs h-full bg-[#302E2B] border-r border-[#3A3834] flex flex-col shadow-2xl">
                {gamesListContent}
              </div>
            </div>
          )}

          {/* Center Chess.com Game Review Column */}
          <section className="lg:col-span-5 flex flex-col">
            {/* Compact Top Header matching screenshot */}
            <div className="px-3 sm:px-4 h-12 flex items-center justify-between gap-2 bg-[#262522]">
              <div className="flex items-center gap-1 min-w-0">
                <button
                  type="button"
                  onClick={() => setMobileGamesOpen(true)}
                  title="Choose game"
                  aria-label="Choose game"
                  className="lg:hidden h-10 w-10 inline-flex items-center justify-center rounded-lg text-[#C7C4BE] hover:bg-[#363430] cursor-pointer shrink-0"
                >
                  <ArrowLeft size={20} />
                </button>
                <button
                  type="button"
                  onClick={() => setFlipped((f) => !f)}
                  title="Flip board"
                  aria-label="Flip board"
                  className="hidden lg:inline-flex h-9 w-9 items-center justify-center rounded-lg text-[#C7C4BE] hover:bg-[#363430] cursor-pointer shrink-0"
                >
                  <RotateCw size={17} />
                </button>
              </div>

              <div className="text-center min-w-0">
                <h2 className="text-base sm:text-lg font-extrabold tracking-tight text-white leading-tight truncate">
                  Game Review
                </h2>
                {selectedGame && (
                  <p className="text-[11px] text-[#A8A49E] truncate leading-none mt-0.5">
                    {selectedGame.playerColor === 'white' ? 'White' : 'Black'} vs {selectedGame.opponent}
                    <span className="font-mono tabular-nums"> ({selectedGame.opponentRating})</span>
                  </p>
                )}
              </div>

              <div className="flex items-center gap-0.5 shrink-0">
                <button
                  type="button"
                  onClick={handleToggleSound}
                  title={soundEnabled ? 'Mute move sounds' : 'Enable move sounds'}
                  aria-label={soundEnabled ? 'Mute move sounds' : 'Enable move sounds'}
                  className="h-10 w-10 inline-flex items-center justify-center rounded-lg text-[#C7C4BE] hover:bg-[#363430] cursor-pointer"
                >
                  {soundEnabled ? <Volume2 size={18} /> : <VolumeX size={18} />}
                </button>
                <button
                  type="button"
                  onClick={() => setSettingsOpen((v) => !v)}
                  title="Review settings"
                  aria-label="Review settings"
                  className={`h-10 w-10 inline-flex items-center justify-center rounded-lg cursor-pointer transition-colors ${
                    settingsOpen
                      ? 'bg-[#3D3B37] text-white'
                      : 'text-[#C7C4BE] hover:bg-[#363430]'
                  }`}
                >
                  <Settings size={19} />
                </button>
              </div>
            </div>

            {/* Collapsible Settings Drawer (Depth, Score All, Flip, Chess.com Link, Auto-play) */}
            {settingsOpen && selectedGame && (
              <div className="mx-3 mb-2 p-3 rounded-xl bg-[#302E2B] border border-[#3F3D39] space-y-2.5 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label htmlFor="review-depth-select" className="text-[#C7C4BE] font-medium">
                    Stockfish depth
                  </label>
                  <select
                    id="review-depth-select"
                    value={reviewDepth}
                    onChange={(e) => handleDepthChange(Number(e.target.value))}
                    className="h-8 px-2 text-xs font-mono bg-[#262522] border border-[#45423D] rounded-lg text-white focus:border-[#81B64C] focus:outline-none cursor-pointer"
                  >
                    {REVIEW_DEPTH_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {!isScoringGame && !isFullyScoredAtTargetDepth && (
                    <button
                      type="button"
                      onClick={() => void handleScoreEveryMove()}
                      className={`h-8 px-3 inline-flex items-center gap-1.5 rounded-lg cursor-pointer whitespace-nowrap ${
                        scoredCount === 0
                          ? 'bg-[#81B64C] text-[#1A1917] font-bold hover:bg-[#91C65D]'
                          : 'bg-[#3D3B37] text-[#E8E6E1] font-medium hover:bg-[#4B4945]'
                      }`}
                    >
                      <BarChart3 size={13} />
                      {isFullyScored
                        ? `Upgrade d${reviewDepth}`
                        : scoredCount > 0
                          ? 'Finish scoring'
                          : 'Score all moves'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setFlipped((f) => !f)}
                    className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg bg-[#3D3B37] text-white font-medium hover:bg-[#4B4945] cursor-pointer whitespace-nowrap"
                  >
                    <RotateCw size={13} />
                    Flip board
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (plies.length === 0) return;
                      if (currentPly >= plies.length) setCurrentPly(0);
                      setIsPlaying((v) => !v);
                    }}
                    className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg bg-[#3D3B37] text-white font-medium hover:bg-[#4B4945] cursor-pointer whitespace-nowrap"
                  >
                    {isPlaying ? <Pause size={13} /> : <Play size={13} />}
                    {isPlaying ? 'Pause' : 'Auto-play'}
                  </button>
                  <a
                    href={selectedGame.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg bg-[#3D3B37] text-white font-medium hover:bg-[#4B4945] whitespace-nowrap"
                  >
                    <ExternalLink size={13} />
                    Chess.com
                  </a>
                </div>

                {/* Game analysis upgrade — re-run the stored analysis deeper.
                    Separate from the Stockfish depth above: that depth is
                    for the per-position Review scoring; this one replaces
                    the stored batch analysis (flags, counts) on the device
                    and in Supabase. */}
                {selectedGame && onReanalyzeGame && (
                  <div className="pt-2.5 mt-1 border-t border-[#3F3D39] space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[#C7C4BE] font-medium">Game analysis</span>
                      <span className="text-[#A8A49E] font-mono tabular-nums">
                        Analysed at d{selectedGame.depth ?? 12}
                      </span>
                    </div>
                    {reanalyzingGame?.gameId === selectedGame.gameId ? (
                      <p className="text-[11px] text-[#81B64C] inline-flex items-center gap-1.5">
                        <Loader2 size={12} className="animate-spin" />
                        Re-analysing at d{reanalyzingGame.depth}…
                      </p>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        {[14, 18]
                          .filter((d) => d > (selectedGame.depth ?? 12))
                          .map((d) => (
                            <button
                              key={d}
                              type="button"
                              disabled={isScoringGame || reanalyzingGame !== null}
                              onClick={() => onReanalyzeGame(selectedGame.gameId, d)}
                              title={`Re-run the stored analysis at depth ${d} (replaces the d${selectedGame.depth ?? 12} analysis on this device and in Supabase)`}
                              className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg bg-[#3D3B37] text-[#E8E6E1] font-medium hover:bg-[#4B4945] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                            >
                              Re-analyse at d{d}
                            </button>
                          ))}
                        {(selectedGame.depth ?? 12) >= 18 && (
                          <span className="text-[11px] text-[#A8A49E]">
                            Already at the deepest analysis depth.
                          </span>
                        )}
                      </div>
                    )}
                    <p className="text-[10px] leading-relaxed text-[#8F8C86]">
                      Replaces the stored analysis (flags, blunder/mistake counts) on this
                      device and in Supabase. New games are analysed at d12 automatically.
                    </p>
                  </div>
                )}
              </div>
            )}

            {/* Scoring Progress Bar when active */}
            {isScoringGame && (
              <div className="mx-3 mb-2 px-3 py-2 rounded-xl bg-[#302E2B] border border-[#3F3D39] flex items-center gap-2.5">
                <Loader2 size={14} className="animate-spin text-[#81B64C] shrink-0" />
                <div className="flex-1 min-w-0">
                  <div className="flex items-center justify-between text-[11px] text-[#E8E6E1] mb-1">
                    <span className="truncate">
                      Scoring {scoringCurrent ? scoringCurrent.label : '…'} ·{' '}
                      {scoringProgress?.done ?? 0}/{scoringProgress?.total ?? totalPositions}
                    </span>
                    <span className="font-mono tabular-nums text-[#A8A49E] shrink-0">
                      {formatElapsedSeconds(scoringElapsedSec)} · d{reviewDepth}
                    </span>
                  </div>
                  <div className="h-1.5 bg-[#403D39] rounded-full overflow-hidden">
                    <div
                      className="h-full bg-[#81B64C] transition-[width] duration-200"
                      style={{
                        width: `${
                          scoringProgress && scoringProgress.total > 0
                            ? Math.round((scoringProgress.done / scoringProgress.total) * 100)
                            : 0
                        }%`,
                      }}
                    />
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleStopScoring}
                  className="h-8 px-2.5 inline-flex items-center gap-1 rounded-lg bg-[#3D3B37] text-white text-[11px] font-semibold hover:bg-[#4B4945] cursor-pointer shrink-0"
                >
                  <Square size={10} />
                  Stop
                </button>
              </div>
            )}

            {scoringError && (
              <div role="alert" className="mx-3 mb-2 text-[11px] text-[#FCA5A5] flex items-center gap-1.5">
                <AlertCircle size={13} className="shrink-0" />
                <span>{scoringError}</span>
              </div>
            )}

            {scoringNotice && (
              <div className="mx-3 mb-2 text-[11px] text-[#FBBF24] flex items-center gap-1.5">
                <AlertCircle size={13} className="shrink-0" />
                <span>{scoringNotice}</span>
              </div>
            )}

            {/* Horizontal Evaluation Bar matching screenshot */}
            <div className="px-3 pb-2.5">
              <EvalBar
                orientation="horizontal"
                scoreWhiteCp={displayedEvalEntry?.scoreWhiteCp ?? null}
                mateWhite={displayedEvalEntry?.mateWhite ?? null}
                isCheckmate={displayedEvalEntry?.isCheckmate}
                isDraw={displayedEvalEntry?.isDraw}
                title={
                  displayedEvalEntry
                    ? `Stockfish eval (White): ${formatChessComScore(displayedEvalEntry)}`
                    : 'No eval cached yet — tap Settings → Score all moves'
                }
              />
            </div>

            {/* Coach Avatar + Speech Bubble Card matching screenshot */}
            <div className="px-3 pb-3 flex items-end gap-2.5 sm:gap-3">
              <CoachAvatar failed={avatarFailed} onError={() => setAvatarFailed(true)} />

              <div className="relative flex-1 min-w-0 bg-white text-[#262522] rounded-2xl px-3.5 py-2.5 shadow-md">
                {/* Speech bubble tail pointing left to the coach avatar */}
                <span
                  aria-hidden="true"
                  className="absolute -left-2 bottom-4 w-0 h-0 border-t-[7px] border-t-transparent border-b-[7px] border-b-transparent border-r-[9px] border-r-white"
                />

                {isExploringVariation ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-sm font-extrabold text-[#3D6A1A] truncate">
                        Exploring line
                      </span>
                      <span className="px-2 py-0.5 rounded-md bg-[#EDEDEA] font-mono text-xs font-bold text-[#262522] tabular-nums shrink-0">
                        {speechEvalLabel}
                      </span>
                    </div>
                    <p className="text-xs text-[#403D39] font-mono truncate">
                      {variationSteps.map((s) => formatMoveNotation(s.moveNumber, s.color, s.san)).join('  ')}
                    </p>
                    <div className="flex items-center justify-between gap-2 pt-0.5">
                      <span className="text-[11px] text-[#5C5954] truncate">
                        {isVariationEvalLoading ? (
                          <span className="inline-flex items-center gap-1">
                            <Loader2 size={11} className="animate-spin" /> Evaluating...
                          </span>
                        ) : variationEval?.bestMoveSan ? (
                          <>Best reply: <strong className="font-mono text-[#262522]">{variationEval.bestMoveSan}</strong></>
                        ) : (
                          'Keep dragging pieces to explore.'
                        )}
                      </span>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => setVariationSteps((prev) => prev.slice(0, -1))}
                          className="h-6 px-2 inline-flex items-center gap-1 rounded bg-[#EDEDEA] text-[11px] font-semibold text-[#262522] hover:bg-[#DFDDD8] cursor-pointer"
                        >
                          <Undo2 size={10} />
                          Undo
                        </button>
                        <button
                          type="button"
                          onClick={clearVariation}
                          className="h-6 px-2 inline-flex items-center gap-1 rounded bg-[#262522] text-[11px] font-semibold text-white hover:bg-[#3D3B37] cursor-pointer"
                        >
                          <RotateCcw size={10} />
                          Back
                        </button>
                      </div>
                    </div>
                  </div>
                ) : isRetryingMistake && activeFlaggedMove ? (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-sm font-extrabold text-[#262522]">
                        <Target size={15} className="text-[#81B64C]" />
                        Find a better move
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setIsRetryingMistake(false);
                          setRetryFeedback(null);
                          setShowBeforeWithBest(true);
                          setShowBestArrow(true);
                        }}
                        className="text-[11px] font-semibold text-[#4B5563] underline cursor-pointer shrink-0"
                      >
                        Show best
                      </button>
                    </div>
                    {isGradingRetry ? (
                      <p className="text-[13px] text-[#5C5954] flex items-center gap-1.5">
                        <Loader2 size={13} className="animate-spin" /> Checking your move...
                      </p>
                    ) : retryFeedback ? (
                      <p
                        className={`text-[13px] leading-snug font-medium flex items-start gap-1.5 ${
                          retryFeedback.status === 'solved'
                            ? 'text-[#3D6A1A]'
                            : retryFeedback.status === 'close'
                              ? 'text-[#854D0E]'
                              : 'text-[#991B1B]'
                        }`}
                      >
                        {retryFeedback.status === 'solved' ? (
                          <CheckCircle2 size={15} className="shrink-0 mt-0.5 text-[#538E2C]" />
                        ) : (
                          <AlertCircle size={15} className="shrink-0 mt-0.5 text-[#CA3431]" />
                        )}
                        <span>{retryFeedback.message}</span>
                      </p>
                    ) : (
                      <p className="text-[13px] text-[#403D39] leading-snug">
                        Instead of <strong className="font-mono">{activeFlaggedMove.playedMoveSan}</strong>, drag a stronger move on the board.
                      </p>
                    )}
                  </div>
                ) : (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        {currentCommentary.classification && (
                          <MoveBadge classification={currentCommentary.classification} size="md" />
                        )}
                        <h3 className="text-[14px] sm:text-[15px] font-extrabold text-[#262522] leading-tight truncate">
                          {currentCommentary.headline}
                        </h3>
                      </div>
                      <span className="px-2 py-0.5 rounded-md bg-[#EDEDEA] font-mono text-xs font-bold text-[#262522] tabular-nums shrink-0">
                        {speechEvalLabel}
                      </span>
                    </div>

                    <p className="text-[13px] leading-snug text-[#403D39]">
                      {currentCommentary.description}
                    </p>

                    {/* Show optional AI coach line or trigger button on flagged moves */}
                    {activeFlaggedMove && (
                      <div className="pt-1 flex flex-wrap items-center justify-between gap-2">
                        {displayFlaggedMove?.pvSan && displayFlaggedMove.pvSan.length > 0 && showBeforeWithBest ? (
                          <span className="text-[11px] font-mono text-[#3D6A1A] truncate">
                            Line: {displayFlaggedMove.pvSan.join(' ')}
                          </span>
                        ) : (
                          <span className="text-[11px] text-[#6B6761]">
                            Best: <strong className="font-mono text-[#262522]">{flaggedBestLoading && !flaggedBestMoveSan ? 'computing…' : flaggedBestMoveSan ?? '—'}</strong>
                          </span>
                        )}

                        {!flaggedExplanation ? (
                          <button
                            type="button"
                            onClick={handleTipButton}
                            disabled={isAnyExplanationLoading}
                            className="text-[11px] font-bold text-[#3D6A1A] hover:underline disabled:opacity-50 cursor-pointer whitespace-nowrap"
                          >
                            {isExplainingFlagged ? 'Explaining...' : 'Deeper AI tip →'}
                          </button>
                        ) : null}
                      </div>
                    )}

                    {/* Socratic step: the coach asks what you considered
                        BEFORE giving the tip. The tip itself is still
                        requested through the existing onExplainMove handler. */}
                    {activeFlaggedMove && socraticAsking && !flaggedExplanation && (
                      <div className="mt-2 pt-2 border-t border-[#E6E4DF] space-y-2">
                        <p className="text-[12px] font-semibold text-[#262522]">
                          Before the tip — what did you consider here?
                        </p>
                        <textarea
                          value={socraticDraft}
                          onChange={(e) => setSocraticDraft(e.target.value)}
                          rows={2}
                          placeholder="e.g. I thought the knight was pinned and wanted to push…"
                          aria-label="What did you consider here?"
                          className="w-full rounded-lg bg-white border border-[#D6D3CC] px-2.5 py-2 text-[12px] text-[#262522] placeholder:text-[#8F8C86] focus:outline-none focus:border-[#81B64C]"
                        />
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            onClick={handleSubmitSocratic}
                            disabled={isAnyExplanationLoading || socraticSaving}
                            className="h-8 px-3 text-[11px] font-bold bg-[#538E2C] text-white rounded-lg hover:bg-[#487E26] disabled:opacity-50 cursor-pointer"
                          >
                            {socraticSaving ? 'Saving…' : 'Get the coach’s tip'}
                          </button>
                          <button
                            type="button"
                            onClick={handleSkipSocratic}
                            disabled={isAnyExplanationLoading}
                            className="text-[11px] font-semibold text-[#4B5563] underline disabled:opacity-50 cursor-pointer"
                          >
                            Skip — just show the tip
                          </button>
                        </div>
                      </div>
                    )}

                    {flaggedExplanation && (
                      <div className="mt-1.5 pt-1.5 border-t border-[#E6E4DF] text-[12px] text-[#262522] space-y-1">
                        {socraticNote && !socraticNote.skipped && socraticNote.note && (
                          <p className="text-[11px] text-[#403D39] leading-snug">
                            <strong>Your read:</strong> {socraticNote.note}
                          </p>
                        )}
                        <div className="text-[10px] font-bold uppercase tracking-wide text-[#6B6761]">
                          {THEME_LABELS[flaggedExplanation.theme] ?? flaggedExplanation.theme}
                        </div>
                        <p className="leading-snug">{flaggedExplanation.explanation}</p>
                        <p className="text-[11px] text-[#403D39]">
                          <strong>Lesson:</strong> {flaggedExplanation.lesson}
                        </p>
                      </div>
                    )}

                    {flaggedError && (
                      <p role="alert" className="text-[11px] text-[#991B1B] pt-0.5">
                        {flaggedError}
                      </p>
                    )}

                    {adhocError && (
                      <p role="alert" className="text-[11px] text-[#991B1B] pt-0.5">
                        {adhocError}
                      </p>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Edge-to-edge classic green Chess.com Board with floating MoveBadge overlay */}
            <div className="relative w-full max-w-[560px] mx-auto aspect-square select-none">
              <Chessboard
                options={{
                  id: 'individual-game-review-board',
                  position: boardPosition,
                  boardOrientation: orientation,
                  allowDragging: !isScoringGame && !isGradingRetry,
                  onSquareClick,
                  onPieceDrop,
                  arrows: boardArrows,
                  squareStyles: activeSquareStyles,
                  darkSquareStyle: { backgroundColor: boardTheme.dark },
                  lightSquareStyle: { backgroundColor: boardTheme.light },
                  showNotation: true,
                  animationDurationInMs: 140,
                }}
              />

              {overlayBadge && (
                <div
                  className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-1/2 drop-shadow-[0_2px_4px_rgba(0,0,0,0.45)]"
                  style={{ left: overlayBadge.left, top: overlayBadge.top }}
                >
                  <MoveBadge classification={overlayBadge.classification} size="lg" />
                </div>
              )}
            </div>

            {/* Horizontal Scrollable Move Strip matching screenshot */}
            <div className="px-2 py-2 bg-[#262522] flex items-center gap-1 border-t border-[#34322E]">
              <button
                type="button"
                onClick={() => {
                  setIsPlaying(false);
                  setCurrentPly((p) => Math.max(0, p - 1));
                }}
                disabled={currentPly <= 0}
                aria-label="Previous move"
                className="h-10 w-10 inline-flex items-center justify-center rounded-lg text-[#C7C4BE] hover:bg-[#363430] disabled:opacity-30 cursor-pointer shrink-0"
              >
                <ChevronLeft size={22} />
              </button>

              <div
                ref={moveStripContainerRef}
                className="flex-1 min-w-0 flex items-center gap-1.5 overflow-x-auto no-scrollbar px-1"
              >
                {plies.length === 0 ? (
                  <span className="text-xs text-[#8F8C86] px-2">No PGN moves available</span>
                ) : (
                  plies.map((p) => {
                    const isSelected = currentPly === p.ply && !isExploringVariation;
                    const cls = plyClasses.get(p.ply)?.classification;
                    return (
                      <div key={p.ply} className="inline-flex items-center gap-1 shrink-0">
                        {p.color === 'white' && (
                          <span className="text-[12px] font-mono text-[#8F8C86] tabular-nums pl-1">
                            {p.moveNumber}.
                          </span>
                        )}
                        <button
                          ref={isSelected ? activeStripMoveRef : undefined}
                          type="button"
                          onClick={() => {
                            setIsPlaying(false);
                            setCurrentPly(p.ply);
                          }}
                          className={`px-2 py-1 rounded-md text-[13px] font-bold transition-colors cursor-pointer inline-flex items-center gap-1 whitespace-nowrap ${
                            isSelected
                              ? 'bg-[#4B4945] text-white'
                              : cls === 'brilliant'
                                ? 'text-[#2DD4BF] hover:bg-[#363430]'
                                : cls === 'great'
                                  ? 'text-[#74A8D1] hover:bg-[#363430]'
                                  : cls === 'blunder'
                                    ? 'text-[#EE6B6E] hover:bg-[#363430]'
                                    : cls === 'mistake' || cls === 'miss'
                                      ? 'text-[#F5A65B] hover:bg-[#363430]'
                                      : 'text-[#C7C4BE] hover:bg-[#363430]'
                          }`}
                        >
                          <span>{p.san}</span>
                        </button>
                      </div>
                    );
                  })
                )}
              </div>

              <button
                type="button"
                onClick={() => {
                  setIsPlaying(false);
                  setCurrentPly((p) => Math.min(plies.length, p + 1));
                }}
                disabled={currentPly >= plies.length}
                aria-label="Next move"
                className="h-10 w-10 inline-flex items-center justify-center rounded-lg text-[#C7C4BE] hover:bg-[#363430] disabled:opacity-30 cursor-pointer shrink-0"
              >
                <ChevronRight size={22} />
              </button>
            </div>

            {/* Bottom Action Bar matching screenshot (Retry/Key | Show | Best | Next) */}
            <div className="px-3 pb-3 pt-1 bg-[#262522] grid grid-cols-[1fr_1fr_1fr_1.7fr] gap-2 items-center">
              <button
                type="button"
                onClick={activeFlaggedMove ? handleActionPrimaryRetryOrMistakes : handleToggleKeyMoments}
                disabled={!activeFlaggedMove && keyMomentPlies.length === 0}
                className={`min-h-[52px] rounded-xl flex flex-col items-center justify-center gap-1 text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-35 ${
                  (activeFlaggedMove && isRetryingMistake) || (!activeFlaggedMove && keyMomentsOnly)
                    ? 'bg-[#3D3B37] text-[#81B64C]'
                    : 'text-[#C7C4BE] hover:bg-[#34322E]'
                }`}
              >
                {activeFlaggedMove ? <Target size={19} /> : <Sparkles size={19} />}
                <span className="whitespace-nowrap">
                  {activeFlaggedMove
                    ? 'Retry'
                    : keyMomentsOnly
                      ? `Keys (${keyMomentPlies.length})`
                      : `Key (${keyMomentPlies.length})`}
                </span>
              </button>

              <button
                type="button"
                onClick={handleActionShow}
                disabled={plies.length === 0}
                className={`min-h-[52px] rounded-xl flex flex-col items-center justify-center gap-1 text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-35 ${
                  showBeforeWithBest
                    ? 'bg-[#3D3B37] text-[#81B64C]'
                    : 'text-[#C7C4BE] hover:bg-[#34322E]'
                }`}
              >
                {adhocLoading ? <Loader2 size={19} className="animate-spin" /> : <Eye size={19} />}
                <span className="whitespace-nowrap">Show</span>
              </button>

              <button
                type="button"
                onClick={handleActionBest}
                disabled={plies.length === 0}
                className={`min-h-[52px] rounded-xl flex flex-col items-center justify-center gap-1 text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-35 ${
                  showBestArrow
                    ? 'bg-[#3D3B37] text-[#81B64C]'
                    : 'text-[#C7C4BE] hover:bg-[#34322E]'
                }`}
              >
                <Star size={19} />
                <span className="whitespace-nowrap">Best</span>
              </button>

              <button
                type="button"
                onClick={handleActionNext}
                disabled={plies.length === 0}
                className="min-h-[52px] rounded-xl bg-[#81B64C] hover:bg-[#91C65D] active:translate-y-[1px] text-white text-base font-extrabold tracking-tight shadow-[0_3px_0_#53792F] transition-[background-color,transform] cursor-pointer disabled:opacity-40 whitespace-nowrap"
              >
                {keyMomentsOnly && keyMomentPlies.length > 0
                  ? 'Next key'
                  : currentPly >= plies.length && plies.length > 0
                    ? 'Restart'
                    : 'Next'}
              </button>
            </div>
          </section>

          {/* Right Panel (Desktop sidebar / Below board on mobile): Accuracy, Game Rating, Phase Grades, Breakdown, Eval Graph, Move Sheet */}
          <aside className="lg:col-span-4 bg-[#302E2B] lg:border-l border-t lg:border-t-0 border-[#3A3834] p-4 space-y-4">
            {/* Game Report: Accuracy + Est. Game Rating + Opening/Midgame/Endgame */}
            {plies.length > 0 && (
              <div className="rounded-xl bg-[#262522] border border-[#3A3834] p-3.5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-white">Game report</span>
                  <div className="flex items-center gap-1.5">
                    {keyMomentPlies.length > 0 && (
                      <button
                        type="button"
                        onClick={handleToggleKeyMoments}
                        className={`px-2 py-0.5 rounded text-[10px] font-bold transition-colors cursor-pointer whitespace-nowrap ${
                          keyMomentsOnly
                            ? 'bg-[#81B64C] text-[#1A1917]'
                            : 'bg-[#363430] text-[#D6D3CD] hover:bg-[#45423D]'
                        }`}
                      >
                        {keyMomentsOnly ? 'Key moments on' : `Key moments (${keyMomentPlies.length})`}
                      </button>
                    )}
                    {cachedMinDepth !== null && (
                      <span className="font-mono text-[11px] text-[#8F8C86] tabular-nums">
                        d{cachedMinDepth}
                      </span>
                    )}
                  </div>
                </div>

                {playerAccuracy !== undefined && opponentAccuracy !== undefined ? (
                  <>
                    <div className="grid grid-cols-2 gap-2.5">
                      <div className="rounded-lg bg-[#302E2B] px-3 py-2 text-center">
                        <div className="text-[11px] text-[#A8A49E]">You · Accuracy</div>
                        <div className="font-mono text-xl font-extrabold text-white tabular-nums">
                          {playerAccuracy.toFixed(1)}
                        </div>
                        {playerGameRating !== undefined && (
                          <div className="mt-0.5 text-[11px] text-[#81B64C] font-bold font-mono tabular-nums">
                            Played like {playerGameRating}
                          </div>
                        )}
                      </div>
                      <div className="rounded-lg bg-[#302E2B] px-3 py-2 text-center">
                        <div className="text-[11px] text-[#A8A49E]">Opponent · Accuracy</div>
                        <div className="font-mono text-xl font-extrabold text-[#C7C4BE] tabular-nums">
                          {opponentAccuracy.toFixed(1)}
                        </div>
                        {opponentGameRating !== undefined && (
                          <div className="mt-0.5 text-[11px] text-[#A8A49E] font-semibold font-mono tabular-nums">
                            Played like {opponentGameRating}
                          </div>
                        )}
                      </div>
                    </div>

                    {playerPhaseSummary.length > 0 && (
                      <div className="grid grid-cols-3 gap-1.5">
                        {playerPhaseSummary.map((item) => (
                          <div
                            key={item.phase}
                            className="rounded-lg bg-[#302E2B] px-2 py-1.5 text-center"
                          >
                            <div className="text-[10px] text-[#A8A49E]">{item.label}</div>
                            <div
                              className={`text-xs font-bold mt-0.5 ${
                                item.verdict === 'Great'
                                  ? 'text-[#81B64C]'
                                  : item.verdict === 'Solid'
                                    ? 'text-[#E8E6E1]'
                                    : item.verdict === 'Rough'
                                      ? 'text-[#EE6B6E]'
                                      : 'text-[#8F8C86]'
                              }`}
                            >
                              {item.verdict}
                            </div>
                            <div className="text-[10px] font-mono text-[#8F8C86] tabular-nums">
                              {item.accuracy !== null ? `${item.accuracy}%` : '—'}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                ) : (
                  <p className="text-xs text-[#A8A49E]">
                    Scored {scoredCount}/{totalPositions} positions. Score every move for accuracy, Game Rating, and phase grades.
                  </p>
                )}

                {!isScoringGame && (
                  <div className="flex items-center gap-2">
                    <select
                      aria-label="Stockfish review depth"
                      value={reviewDepth}
                      onChange={(e) => handleDepthChange(Number(e.target.value))}
                      className="h-8 px-2 text-xs font-mono bg-[#302E2B] border border-[#45423D] rounded-lg text-white focus:border-[#81B64C] focus:outline-none cursor-pointer"
                    >
                      {REVIEW_DEPTH_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    {!isFullyScoredAtTargetDepth ? (
                      scoredCount === 0 ? (
                        <button
                          type="button"
                          onClick={() => void handleScoreEveryMove()}
                          className="flex-1 h-8 px-3 inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#81B64C] text-[#1A1917] text-xs font-bold hover:bg-[#91C65D] cursor-pointer whitespace-nowrap"
                        >
                          <BarChart3 size={13} />
                          Score all
                        </button>
                      ) : (
                        <div className="flex-1 flex items-center justify-between gap-2 min-w-0">
                          <span className="text-[11px] font-medium text-[#A8A49E] truncate tabular-nums">
                            {isFullyScored
                              ? `Scored d${cachedMinDepth ?? reviewDepth}`
                              : `${scoredCount}/${totalPositions} scored`}
                          </span>
                          <button
                            type="button"
                            onClick={() => void handleScoreEveryMove()}
                            className="h-7 px-2.5 inline-flex items-center gap-1 rounded-md bg-[#302E2B] border border-[#45423D] text-[#E8E6E1] text-[11px] font-medium hover:bg-[#3D3B37] cursor-pointer whitespace-nowrap"
                          >
                            {isFullyScored ? `Upgrade d${reviewDepth}` : 'Finish'}
                          </button>
                        </div>
                      )
                    ) : (
                      <span className="text-xs font-semibold text-[#81B64C] whitespace-nowrap">
                        Scored d{reviewDepth}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Coach debrief: turning points, habits, rushed critical moves */}
            {debrief && (
              <div className="rounded-xl bg-[#262522] border border-[#3A3834] p-3.5 space-y-3">
                <div className="flex items-center gap-1.5">
                  <Sparkles size={14} className="text-[#81B64C] shrink-0" />
                  <span className="text-xs font-bold text-white">Coach debrief</span>
                </div>

                <p className="text-xs leading-relaxed text-[#D6D3CD]">{debrief.summary}</p>

                {debrief.turningPoints.length > 0 ? (
                  <div className="space-y-1">
                    <div className="text-[11px] font-semibold text-[#A8A49E] uppercase tracking-wide">
                      Turning points
                    </div>
                    {debrief.turningPoints.map((tp) => (
                      <button
                        key={tp.ply}
                        type="button"
                        onClick={() => {
                          setIsPlaying(false);
                          setCurrentPly(tp.ply);
                        }}
                        className="w-full text-left px-2.5 py-1.5 rounded-lg bg-[#302E2B] hover:bg-[#3D3B37] transition-colors cursor-pointer"
                      >
                        <span className="text-xs font-mono text-white">
                          {tp.moveNumber}
                          {tp.color === 'white' ? '.' : '...'} {tp.san}
                        </span>
                        <span className="ml-2 text-[11px] text-[#A8A49E] tabular-nums">
                          {tp.evalBeforePawns > 0 ? '+' : ''}
                          {tp.evalBeforePawns.toFixed(1)} → {tp.evalAfterPawns > 0 ? '+' : ''}
                          {tp.evalAfterPawns.toFixed(1)}
                          {tp.wentAgainstPlayer ? ' · went against you' : ''}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="text-[11px] text-[#8F8C86]">
                    Score all moves to see this game&apos;s turning points.
                  </p>
                )}

                {debrief.habits.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-semibold text-[#A8A49E] uppercase tracking-wide">
                      Fix {debrief.habits.length === 1 ? 'this habit' : 'these habits'}
                    </div>
                    {debrief.habits.map((habit) => (
                      <div key={habit.theme} className="rounded-lg bg-[#302E2B] px-2.5 py-2 space-y-0.5">
                        <div className="text-xs font-semibold text-white">
                          {habit.label}
                          <span className="ml-1.5 font-normal text-[#A8A49E]">
                            e.g. {habit.exampleMoveNumber}. {habit.exampleSan}
                          </span>
                        </div>
                        <p className="text-[11px] leading-relaxed text-[#C7C4BE]">{habit.fix}</p>
                      </div>
                    ))}
                  </div>
                )}

                {rushedCandidates.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-[11px] font-semibold text-[#A8A49E] uppercase tracking-wide">
                        Rushed critical moves
                      </div>
                      {rushedConfirmed === null && (
                        <button
                          type="button"
                          onClick={() => void handleCheckRushed()}
                          disabled={rushedChecking}
                          className="px-2 py-0.5 rounded text-[10px] font-bold bg-[#363430] text-[#D6D3CD] hover:bg-[#45423D] disabled:opacity-50 cursor-pointer whitespace-nowrap"
                        >
                          {rushedChecking ? 'Checking…' : `Verify (${rushedCandidates.length})`}
                        </button>
                      )}
                    </div>
                    {rushedConfirmed === null ? (
                      <p className="text-[11px] leading-relaxed text-[#C7C4BE]">
                        {rushedCandidates.length} of your moves were played in under 5 seconds at
                        positions where the best move mattered. Verify with Stockfish to see
                        which ones were truly critical (top-2 moves ≥ 1.5 pawns apart).
                      </p>
                    ) : rushedConfirmed.length === 0 ? (
                      <p className="text-[11px] leading-relaxed text-[#C7C4BE]">
                        Engine checked: none of your rushed moves was at a position where the
                        top-2 moves differed by 1.5 pawns or more.
                      </p>
                    ) : (
                      rushedConfirmed.map((m) => (
                        <button
                          key={m.ply}
                          type="button"
                          onClick={() => {
                            setIsPlaying(false);
                            setCurrentPly(m.ply);
                          }}
                          className="w-full text-left px-2.5 py-1.5 rounded-lg bg-[#302E2B] hover:bg-[#3D3B37] transition-colors cursor-pointer"
                        >
                          <span className="text-xs font-mono text-white">
                            {m.moveNumber}. {m.san}
                          </span>
                          <span className="block text-[11px] leading-relaxed text-[#C7C4BE] mt-0.5">
                            {rushedMoveNote(m)}
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Move Classification Breakdown */}
            {hasAnyBreakdown && (
              <div className="rounded-xl bg-[#262522] border border-[#3A3834] overflow-hidden">
                <div className="grid grid-cols-[1fr_46px_46px] items-center px-3 py-2 border-b border-[#3A3834] text-[10px] font-bold uppercase tracking-wide text-[#8F8C86]">
                  <span>Move summary</span>
                  <span className="text-center">{playerIsWhite ? 'You' : 'Opp'}</span>
                  <span className="text-center">{playerIsWhite ? 'Opp' : 'You'}</span>
                </div>
                <div className="divide-y divide-[#33312D] text-[11px]">
                  {BREAKDOWN_ORDER.map((cls) => {
                    const row = moveBreakdown[cls];
                    if (row.white === 0 && row.black === 0) return null;
                    return (
                      <div
                        key={cls}
                        className="grid grid-cols-[1fr_46px_46px] items-center px-3 py-1.5"
                      >
                        <MoveBadge
                          classification={cls}
                          size="xs"
                          showLabel
                          labelClassName="text-xs font-medium text-[#E8E6E1]"
                        />
                        <span className="text-center font-mono font-bold text-white tabular-nums">
                          {row.white}
                        </span>
                        <span className="text-center font-mono font-bold text-[#C7C4BE] tabular-nums">
                          {row.black}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Interactive Evaluation Graph */}
            {chartData.length >= 2 && (
              <div className="rounded-xl bg-[#262522] border border-[#3A3834] p-3">
                <div className="flex items-center justify-between text-[11px] text-[#A8A49E] mb-1.5">
                  <span className="font-semibold text-white">Evaluation</span>
                  <span>Click to jump</span>
                </div>
                <div className="h-[88px] w-full">
                  <ResponsiveContainer width="100%" height="100%">
                    <AreaChart
                      data={chartData}
                      margin={{ top: 4, right: 4, left: 4, bottom: 0 }}
                      onClick={(state) => {
                        const rawIdx = state?.activeTooltipIndex;
                        const idx = typeof rawIdx === 'number' ? rawIdx : Number(rawIdx);
                        if (Number.isFinite(idx) && chartData[idx]) {
                          setIsPlaying(false);
                          setCurrentPly(chartData[idx].ply);
                        }
                      }}
                    >
                      <XAxis dataKey="ply" hide />
                      <YAxis domain={[-10, 10]} hide />
                      <ReferenceLine y={0} stroke="#57534E" strokeDasharray="3 3" />
                      <ReferenceLine x={currentPly} stroke="#81B64C" strokeWidth={2} />
                      <Tooltip
                        content={({ active, payload }) => {
                          if (!active || !payload?.length) return null;
                          const d = payload[0].payload as {
                            label: string;
                            rawText: string;
                          };
                          return (
                            <div className="bg-[#181715] border border-[#45423D] text-white text-[10px] font-mono px-2 py-1 rounded shadow">
                              <div>{d.label}</div>
                              <div className="font-bold text-[#81B64C]">{d.rawText}</div>
                            </div>
                          );
                        }}
                      />
                      <Area
                        type="monotone"
                        dataKey="pawns"
                        stroke="#FFFFFF"
                        strokeWidth={1.5}
                        fill="#FFFFFF"
                        fillOpacity={0.22}
                        baseValue={0}
                        isAnimationActive={false}
                        activeDot={{ r: 3.5, fill: '#81B64C' }}
                      />
                    </AreaChart>
                  </ResponsiveContainer>
                </div>
              </div>
            )}

            {/* Quick Playback & Coach Actions */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => {
                    setIsPlaying(false);
                    setCurrentPly(0);
                  }}
                  disabled={currentPly <= 0}
                  aria-label="Go to start"
                  className="h-8 w-8 inline-flex items-center justify-center rounded-lg bg-[#262522] border border-[#3F3D39] text-[#E8E6E1] hover:bg-[#3D3B37] disabled:opacity-35 cursor-pointer"
                >
                  <ChevronsLeft size={15} />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (plies.length === 0) return;
                    if (currentPly >= plies.length) setCurrentPly(0);
                    setIsPlaying((v) => !v);
                  }}
                  disabled={plies.length === 0}
                  aria-label={isPlaying ? 'Pause' : 'Auto-play'}
                  className="h-8 px-2.5 inline-flex items-center justify-center gap-1 rounded-lg bg-[#262522] border border-[#3F3D39] text-[#E8E6E1] text-xs font-medium hover:bg-[#3D3B37] disabled:opacity-35 cursor-pointer"
                >
                  {isPlaying ? <Pause size={13} /> : <Play size={13} />}
                  {isPlaying ? 'Pause' : 'Play'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setIsPlaying(false);
                    setCurrentPly(plies.length);
                  }}
                  disabled={currentPly >= plies.length}
                  aria-label="Go to end"
                  className="h-8 w-8 inline-flex items-center justify-center rounded-lg bg-[#262522] border border-[#3F3D39] text-[#E8E6E1] hover:bg-[#3D3B37] disabled:opacity-35 cursor-pointer"
                >
                  <ChevronsRight size={15} />
                </button>
              </div>

              {selectedGame && (
                <button
                  type="button"
                  onClick={() => onAskAboutPosition(boardPosition)}
                  className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg bg-[#262522] border border-[#3F3D39] text-xs font-medium text-white hover:bg-[#3D3B37] cursor-pointer whitespace-nowrap"
                >
                  <MessageSquare size={12} />
                  Ask coach
                </button>
              )}
            </div>

            {/* Full 2-Column PGN Move List */}
            <div className="rounded-xl bg-[#262522] border border-[#3A3834] overflow-hidden">
              <div className="px-3.5 py-2 border-b border-[#3A3834] flex items-center justify-between gap-2 text-xs">
                <span className="font-bold text-white">Move list</span>
                <span className="text-[11px] text-[#8F8C86] tabular-nums">
                  {sortedFlaggedPlies.length} flagged
                </span>
              </div>
              {plies.length === 0 ? (
                <div className="p-4 text-xs text-[#A8A49E]">
                  Full PGN isn&apos;t stored for this cached game yet. Run a fresh analysis to step through every move.
                </div>
              ) : (
                <div className="max-h-[260px] overflow-y-auto divide-y divide-[#33312D] text-xs font-mono">
                  {moveRows.map((row) => (
                    <div
                      key={row.moveNumber}
                      className="grid grid-cols-[34px_1fr_1fr] items-center px-2 py-0.5 gap-1"
                    >
                      <span className="text-[#8F8C86] text-[11px] pl-1 tabular-nums">
                        {row.moveNumber}.
                      </span>
                      {[row.white, row.black].map((plyObj, colIdx) => {
                        if (!plyObj) return <div key={`empty_${colIdx}`} />;
                        const isSelected = currentPly === plyObj.ply && !isExploringVariation;
                        const evalAfter = evalsByPly[plyObj.ply];
                        const clsInfo = plyClasses.get(plyObj.ply);
                        return (
                          <button
                            key={plyObj.ply}
                            type="button"
                            onClick={() => {
                              setIsPlaying(false);
                              setCurrentPly(plyObj.ply);
                            }}
                            className={`text-left px-1.5 py-1 rounded flex items-center justify-between gap-1 cursor-pointer transition-colors min-w-0 ${
                              isSelected
                                ? 'bg-[#4B4945] text-white font-bold'
                                : 'text-[#D6D3CD] hover:bg-[#35332F]'
                            }`}
                          >
                            <span className="inline-flex items-center gap-1 min-w-0">
                              {clsInfo && (
                                <MoveBadge classification={clsInfo.classification} size="xs" />
                              )}
                              <span className="truncate font-semibold">{plyObj.san}</span>
                            </span>
                            {evalAfter && (
                              <span
                                className={`text-[10px] tabular-nums shrink-0 ${
                                  isSelected ? 'text-white/90' : 'text-[#8F8C86]'
                                }`}
                              >
                                {formatChessComScore(evalAfter)}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </aside>
        </div>
      </div>

    </>
  );
}
