import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import { AlertCircle, CheckCircle2, History, Loader2, MessageSquareText, RefreshCw, Timer, XCircle } from 'lucide-react';
import { PUZZLE_TOLERANCE_CP, SRS_INTERVAL_DAYS } from '../config.ts';
import type {
  EvaluatedMove,
  ExplanationTheme,
  LichessPuzzleData,
  LichessThemeStat,
  MoveExplanation,
  MoveTagRecord,
  PuzzleProgress,
} from '../types/chess.ts';
import { getGameFullEval, getGameRecord, makeMoveKey } from '../services/db.ts';
import { fetchGames } from '../services/supabaseSync.ts';
import { formatArchiveUpdated, type ArchiveSummary } from '../services/archiveSummary.ts';
import { cpToPawns, MATE_CLAMP_CP, StockfishEngineWorker } from '../services/engineWorker.ts';
import { enrichCloudFlaggedMove } from '../utils/cloudMovePosition.ts';
import { formatEvalCp } from '../services/analysisService.ts';
import { fetchLichessPuzzleByTheme } from '../services/lichessApi.ts';
import { requestMoveExplanation, THEME_LABELS } from '../services/coachExplanation.ts';
import {
  buildBlindSpotDrills,
  type BlindSpotDrill,
  type DebriefPly,
} from '../services/coachLoop.ts';
import {
  formatRetestDue,
  getDueRetests,
  recordRetestAttempt,
  scheduleBlunderRetest,
  schedulePuzzleRetest,
  sortRetestsByArchiveLeaks,
  type RetestItem,
} from '../services/retestLoop.ts';
import { EndgameDrillsPanel } from './EndgameDrillsPanel.tsx';
import { PersonalLessonsPanel } from './PersonalLessonsPanel.tsx';
import { ThinkingTrainer } from './ThinkingTrainer.tsx';
import { usePromotionPicker } from './PromotionPicker.tsx';
import { hasDifferentPromotion, type PromotionPiece } from '../utils/promotion.ts';
import { recordPuzzleRatingResult, usePuzzleRating } from '../utils/puzzleRating.ts';
import { useBoardTheme } from '../utils/boardTheme.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';

function clampToDisplayCp(cp: number): number {
  return Math.max(-MATE_CLAMP_CP, Math.min(MATE_CLAMP_CP, Math.round(cp)));
}

interface TrainTabProps {
  allMoves: EvaluatedMove[];
  explanations: Record<string, MoveExplanation>;
  tags: Record<string, MoveTagRecord>;
  puzzleProgress: Record<string, PuzzleProgress>;
  lichessStats: LichessThemeStat[];
  weakThemes: string[];
  /** Tranche 3 — a flagged move handed over from the post-game debrief. */
  requestedDrillMove?: EvaluatedMove | null;
  onConsumeRequestedDrill?: () => void;
  onUpdatePuzzleProgress: (progress: PuzzleProgress) => void;
  onRecordLichessAttempt: (theme: string, angle: string | null, correct: boolean) => void;
  /** Full-archive summary (`profile.archive`); null until it loads. */
  archive?: ArchiveSummary | null;
}

interface DrillStepTarget {
  fenBefore: string;
  bestMoveUci: string;
  bestMoveSan: string;
  bestFrom: string;
  bestTo: string;
  evalBeforeCp: number;
  pvSan?: string[];
  stepNumber: 1 | 2;
  promptNote?: string;
}

export function TrainTab({
  allMoves,
  explanations,
  tags,
  puzzleProgress,
  lichessStats,
  weakThemes,
  requestedDrillMove,
  onConsumeRequestedDrill,
  onUpdatePuzzleProgress,
  onRecordLichessAttempt,
  archive,
}: TrainTabProps) {
  const [mode, setMode] = useState<'own' | 'personal' | 'lichess' | 'endgames' | 'blindspots' | 'thinking'>('own');
  const puzzleRating = usePuzzleRating();
  const [boardTheme] = useBoardTheme();
  const [multiMoveEnabled, setMultiMoveEnabled] = useState(true);
  // Slice C: re-test loop — failed blunders/puzzles due again (+1/+3/+7d).
  const [retests, setRetests] = useState<RetestItem[]>([]);
  const refreshRetests = useCallback(() => {
    void getDueRetests()
      .then(setRetests)
      .catch(() => undefined);
  }, []);
  useEffect(() => {
    refreshRetests();
  }, [refreshRetests]);

  // Slice C: time-pressure training — a per-move clock on own-blunder drills.
  const [timePressure, setTimePressure] = useState(false);
  const [timeLimitSec, setTimeLimitSec] = useState(15);
  const [timeLeft, setTimeLeft] = useState<number | null>(null);
  const [ownTimedOut, setOwnTimedOut] = useState(false);

  // Slice C: blind-spot quiz — 80–150cp inaccuracies from scored games.
  const [blindSpots, setBlindSpots] = useState<BlindSpotDrill[]>([]);
  const [blindSpotIdx, setBlindSpotIdx] = useState(0);
  const [blindSpotLoading, setBlindSpotLoading] = useState(false);
  const [blindSpotError, setBlindSpotError] = useState<string | null>(null);
  const [blindSpotSource, setBlindSpotSource] = useState('');
  const [blindSpotFen, setBlindSpotFen] = useState(
    'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  );
  const [blindSpotFeedback, setBlindSpotFeedback] = useState<{
    status: 'pass' | 'fail';
    message: string;
  } | null>(null);
  const [blindSpotChecking, setBlindSpotChecking] = useState(false);

  // Reuse ONE single-threaded Stockfish worker across all checks in Train (terminated on unmount).
  const engineRef = useRef<StockfishEngineWorker | null>(null);
  const checkRunIdRef = useRef(0);
  useEffect(() => {
    return () => {
      checkRunIdRef.current += 1;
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

  // --- Own blunders SRS queue ---
  // Capture a stable session timestamp so duePuzzles does not thrash on every render.
  const [sessionNow] = useState(() => Date.now());
  // Slice C: weak-theme adaptive queue — drills are ordered by the player's
  // weakest themes first (weakThemes[0] = weakest), then by SRS box, then by
  // eval drop. Moves with no theme, or a theme that is not weak, come last.
  const duePuzzles = useMemo(() => {
    const themeRank = (move: EvaluatedMove): number => {
      const theme =
        tags[makeMoveKey(move.gameId, move.ply)]?.theme ??
        explanations[makeMoveKey(move.gameId, move.ply)]?.theme;
      if (!theme) return Number.POSITIVE_INFINITY;
      const idx = weakThemes.indexOf(theme);
      return idx === -1 ? Number.POSITIVE_INFINITY : idx;
    };
    return allMoves
      .filter((move) => {
        const prog = puzzleProgress[makeMoveKey(move.gameId, move.ply)];
        if (!prog) return true;
        return prog.nextReviewAt <= sessionNow;
      })
      .sort((a, b) => {
        const ra = themeRank(a);
        const rb = themeRank(b);
        if (ra !== rb) return ra - rb;
        const pa = puzzleProgress[makeMoveKey(a.gameId, a.ply)];
        const pb = puzzleProgress[makeMoveKey(b.gameId, b.ply)];
        if (!pa && pb) return -1;
        if (pa && !pb) return 1;
        return (pa?.box ?? 1) - (pb?.box ?? 1) || b.evalDrop - a.evalDrop;
      });
  }, [allMoves, explanations, puzzleProgress, sessionNow, tags, weakThemes]);

  // Slice C: re-tests are ordered by the archive's leak labels (worst
  // leak first) once the archive loads; without it, due-date order.
  const sortedRetests = useMemo(
    () => sortRetestsByArchiveLeaks(retests, archive ?? null),
    [archive, retests],
  );

  // Slice C: weakest-opening drill — from the archive's top leak (most
  // flagged moves per game in the full archive), not from the flagged
  // moves on this device. "Drill it" fetches an example game on demand
  // and opens its worst flagged move as the drill.
  const weakestArchiveLeak = useMemo(
    () => (archive?.topLeaks ?? [])[0] ?? null,
    [archive],
  );
  const archiveLine = formatArchiveUpdated(archive?.computedAt ?? null);
  const [weakestDrilling, setWeakestDrilling] = useState(false);
  const [weakestDrillError, setWeakestDrillError] = useState<string | null>(null);
  const [retestJumpError, setRetestJumpError] = useState<string | null>(null);

  // Keep the currently shown move pinned in state so updating puzzleProgress (which removes
  // it from duePuzzles immediately) does NOT skip away before the user reads the feedback.
  const [activeOwnMove, setActiveOwnMove] = useState<EvaluatedMove | null>(
    () => duePuzzles[0] ?? null,
  );
  const [sessionGradedKeys, setSessionGradedKeys] = useState<Record<string, boolean>>({});
  const currentOwnMove = activeOwnMove;

  const [stepTarget, setStepTarget] = useState<DrillStepTarget | null>(null);
  const [drillLineSan, setDrillLineSan] = useState<string[]>([]);
  // null = no position ready yet. A missing fenBefore must NEVER fall back
  // to the starting position: react-chessboard renders startpos for an
  // undefined/empty position, which is exactly the cloud-drill bug (a
  // Supabase-loaded flagged move carries no FEN). The board is only
  // rendered once ownFen holds a real FEN; until then the loading /
  // unavailable state in the board card is shown instead.
  const [ownFen, setOwnFen] = useState<string | null>(currentOwnMove?.fenBefore ?? null);
  // While a cloud move's position is being rebuilt from its PGN (+ the
  // best move from the on-device engine), the drill shows a loading state.
  const [ownPositionLoading, setOwnPositionLoading] = useState(false);
  const [ownPositionError, setOwnPositionError] = useState<string | null>(null);
  const [ownBoardView, setOwnBoardView] = useState<'before' | 'after'>('before');
  const [ownChecking, setOwnChecking] = useState(false);
  const [ownCheckingMsg, setOwnCheckingMsg] = useState('Checking your move with Stockfish (depth 12)...');
  const [ownFeedback, setOwnFeedback] = useState<{
    status: 'best' | 'good' | 'wrong';
    headline: string;
    message: string;
    attemptKey: string;
    stepNumber: 1 | 2;
    fenBeforeStep: string;
    playedSan: string;
    playedUci: string;
    playedFrom: string;
    playedTo: string;
    playedFenAfter: string;
    bestMoveSan: string;
    bestMoveUci: string;
    bestFrom: string;
    bestTo: string;
    diffCp: number;
    evalBeforeCp: number;
    evalAfterCp: number;
    allowsMateIn: number | null;
    punishmentPvSan?: string[];
    box: number;
    nextDays: number;
    lesson?: string;
    pvSan?: string[];
    sequenceSan?: string[];
  } | null>(null);
  const [ownEngineError, setOwnEngineError] = useState<string | null>(null);
  const [tryExplainCache, setTryExplainCache] = useState<Record<string, MoveExplanation>>({});
  const [tryExplainLoading, setTryExplainLoading] = useState(false);
  const [tryExplainError, setTryExplainError] = useState<string | null>(null);

  const resetCurrentOwnPuzzle = useCallback((move: EvaluatedMove | null) => {
    checkRunIdRef.current += 1;
    setOwnChecking(false);
    setOwnBoardView('before');
    setOwnFeedback(null);
    setOwnEngineError(null);
    setTryExplainError(null);
    setOwnTimedOut(false);
    setTimeLeft(null);
    setDrillLineSan([]);
    setOwnPositionError(null);
    // Defensive guard: a move without a position must NEVER become the
    // starting position. A cloud-loaded flagged move carries no fenBefore,
    // and the old code set ownFen to it (undefined), which react-chessboard
    // renders as startpos — the drill showed the wrong board. Leave the
    // board empty (ownFen null) until a real FEN is ready; the board card
    // renders a loading / unavailable state instead.
    if (move && move.fenBefore) {
      setOwnFen(move.fenBefore);
      setStepTarget({
        fenBefore: move.fenBefore,
        bestMoveUci: move.bestMoveUci,
        bestMoveSan: move.bestMoveSan,
        bestFrom: move.bestFrom,
        bestTo: move.bestTo,
        evalBeforeCp: move.evalBeforeCp,
        pvSan: move.pvSan,
        stepNumber: 1,
      });
    } else {
      setOwnFen(null);
      setStepTarget(null);
    }
  }, []);

  // Open a drill move, rebuilding its position first when it has none.
  // Cloud-loaded flagged moves carry no fenBefore (the server stores only
  // ply/SAN/evals), so opening one as a drill must rebuild it: replay the
  // game's PGN to the move's ply, then ask the on-device engine for the
  // best move so the drill can be graded "best" exactly. Until the rebuild
  // finishes the board shows a loading state, never startpos. A stale
  // rebuild (the user moved on to another puzzle) is discarded by run id.
  const prepareRunIdRef = useRef(0);
  const selectOwnMove = useCallback(
    (raw: EvaluatedMove | null) => {
      const runId = ++prepareRunIdRef.current;
      if (!raw) {
        setActiveOwnMove(null);
        setOwnPositionLoading(false);
        setOwnPositionError(null);
        return;
      }
      if (raw.fenBefore) {
        // Locally analysed (or already rebuilt) move: open immediately.
        setActiveOwnMove(raw);
        setOwnPositionLoading(false);
        setOwnPositionError(null);
        return;
      }
      setActiveOwnMove(raw);
      setOwnFen(null);
      setStepTarget(null);
      setOwnPositionLoading(true);
      setOwnPositionError(null);
      void (async () => {
        try {
          const ready = await enrichCloudFlaggedMove(raw, (fen, depth) =>
            getEngine().evaluatePosition(fen, depth),
          );
          if (prepareRunIdRef.current !== runId) return;
          setActiveOwnMove(ready);
          resetCurrentOwnPuzzle(ready);
        } catch (err) {
          if (prepareRunIdRef.current !== runId) return;
          setOwnPositionError(
            err instanceof Error ? err.message : 'Could not load this position.',
          );
        } finally {
          if (prepareRunIdRef.current === runId) setOwnPositionLoading(false);
        }
      })();
    },
    [getEngine, resetCurrentOwnPuzzle],
  );

  // The initial queue head may itself be a cloud move — prepare it on mount.
  const didPrepareInitialRef = useRef(false);
  useEffect(() => {
    if (didPrepareInitialRef.current) return;
    didPrepareInitialRef.current = true;
    if (activeOwnMove && !activeOwnMove.fenBefore) selectOwnMove(activeOwnMove);
  }, [activeOwnMove, selectOwnMove]);

  useEffect(() => {
    resetCurrentOwnPuzzle(currentOwnMove);
  }, [currentOwnMove?.id, resetCurrentOwnPuzzle]);

  // "Drill it" fetches an example game on demand and opens its worst
  // flagged move as the drill.
  const drillWeakestLeak = useCallback(() => {
    const leak = weakestArchiveLeak;
    if (!leak || (leak.exampleGameIds ?? []).length === 0 || weakestDrilling) return;
    setWeakestDrilling(true);
    setWeakestDrillError(null);
    void (async () => {
      try {
        const res = await fetchGames((leak.exampleGameIds ?? []).slice(0, 4));
        if (!res.ok) {
          setWeakestDrillError(`Could not fetch an example game (${res.error.message}).`);
          return;
        }
        let worst: EvaluatedMove | null = null;
        for (const analysis of res.data.analyses) {
          for (const m of analysis.flaggedMoves) {
            if (!worst || m.evalDrop > worst.evalDrop) worst = m;
          }
        }
        if (!worst) {
          setWeakestDrillError(
            'No flagged move could be loaded from the example games — open one of them in Review to drill it.',
          );
          return;
        }
        setMode('own');
        selectOwnMove(worst);
      } catch (err) {
        setWeakestDrillError(
          err instanceof Error ? err.message : 'Could not fetch an example game.',
        );
      } finally {
        setWeakestDrilling(false);
      }
    })();
  }, [weakestArchiveLeak, weakestDrilling, selectOwnMove]);

  useEffect(() => {
    if (!activeOwnMove && duePuzzles.length > 0) {
      selectOwnMove(duePuzzles[0]);
    }
  }, [activeOwnMove, duePuzzles, selectOwnMove]);

  // Tranche 3 — a drill handed over from the post-game debrief opens the
  // own-blunder drill on exactly that move. Guarded by a ref so the same
  // request is only consumed once even if the parent re-renders.
  const consumedDrillKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!requestedDrillMove) return;
    const key = `${requestedDrillMove.gameId}:${requestedDrillMove.ply}`;
    if (consumedDrillKeyRef.current === key) return;
    consumedDrillKeyRef.current = key;
    setMode('own');
    selectOwnMove(requestedDrillMove);
    onConsumeRequestedDrill?.();
  }, [requestedDrillMove, onConsumeRequestedDrill, selectOwnMove]);

  // --- Lichess puzzles ---
  const defaultTheme = weakThemes[0] ?? 'hanging_piece';
  const [selectedTheme, setSelectedTheme] = useState<string>(defaultTheme);
  const [lichessPuzzle, setLichessPuzzle] = useState<LichessPuzzleData | null>(null);
  const [lichessFen, setLichessFen] = useState<string>(
    'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  );
  const [lichessStep, setLichessStep] = useState(0);
  const [lichessStatus, setLichessStatus] = useState<'idle' | 'playing' | 'solved' | 'failed'>('idle');
  const [lichessMessage, setLichessMessage] = useState<string>('');
  const [lichessLoading, setLichessLoading] = useState(false);
  const [lichessError, setLichessError] = useState<string | null>(null);
  // Guards for the opponent-reply timeout: a stale timeout from a previous
  // puzzle (or a puzzle the user has already left) must never apply its
  // reply to the current board, and a puzzle is graded at most once per
  // load — a retry after failing is practice, not a second graded attempt.
  const lichessReplyTimerRef = useRef<number | null>(null);
  const lichessRunIdRef = useRef(0);
  const lichessGradedIdRef = useRef<string | null>(null);

  useEffect(() => {
    return () => {
      if (lichessReplyTimerRef.current !== null) {
        window.clearTimeout(lichessReplyTimerRef.current);
      }
    };
  }, []);

  const finalizeOwnPuzzle = useCallback(
    (
      move: EvaluatedMove,
      target: DrillStepTarget,
      played: { from: string; to: string; promotion?: string; san: string },
      fenAfter: string,
      status: 'best' | 'good' | 'wrong',
      diffCp: number,
      myScoreCp: number,
      sequenceSan: string[],
      allowsMateIn: number | null,
      punishmentPvSan?: string[],
    ) => {
      const isCorrect = status === 'best' || status === 'good';
      const key = makeMoveKey(move.gameId, move.ply);
      const playedUci = `${played.from}${played.to}${played.promotion ?? ''}`;
      const attemptKey = `${move.id}_s${target.stepNumber}_${playedUci}`;
      const existing = puzzleProgress[key];
      const alreadyGradedThisSession = Boolean(sessionGradedKeys[key]);

      let nextBox = existing?.box ?? 1;
      let intervalDays = SRS_INTERVAL_DAYS[Math.max(0, nextBox - 1)];

      if (!alreadyGradedThisSession) {
        nextBox = isCorrect ? Math.min(5, (existing?.box ?? 1) + 1) : 1;
        intervalDays = SRS_INTERVAL_DAYS[nextBox - 1];
        const nextProgress: PuzzleProgress = {
          key,
          gameId: move.gameId,
          ply: move.ply,
          box: nextBox,
          nextReviewAt: Date.now() + intervalDays * 24 * 60 * 60 * 1000,
          attempts: (existing?.attempts ?? 0) + 1,
          correctCount: (existing?.correctCount ?? 0) + (isCorrect ? 1 : 0),
          wrongCount: (existing?.wrongCount ?? 0) + (isCorrect ? 0 : 1),
          lastAttemptAt: Date.now(),
        };
        setSessionGradedKeys((prev) => ({ ...prev, [key]: true }));
        onUpdatePuzzleProgress(nextProgress);
        recordPuzzleRatingResult(puzzleRating.rating + (isCorrect ? 35 : -35), isCorrect);
        // Slice C re-test loop: a failed blunder re-appears at +1/+3/+7 days;
        // a correct answer on a due re-test counts toward its two passes.
        if (isCorrect) {
          void recordRetestAttempt(`blunder:${key}`, true).then(() => refreshRetests());
        } else {
          void scheduleBlunderRetest(move).then(() => refreshRetests());
        }
      }

      const stepLabel = target.stepNumber === 2 ? 'Follow-up ' : '';
      const headline =
        status === 'best'
          ? target.stepNumber === 2
            ? `Drill solved! Best follow-up (${played.san})`
            : `Best move! (${played.san})`
          : status === 'good'
            ? target.stepNumber === 2
              ? `Drill solved! Strong follow-up (${played.san})`
              : `Good alternative! (${played.san})`
            : `${stepLabel}not the best move (${played.san})`;

      const srsNote = alreadyGradedThisSession
        ? ' (Practice retry — SRS box unchanged.)'
        : isCorrect
          ? ` Moved to box ${nextBox} (review in ${intervalDays} day${intervalDays === 1 ? '' : 's'}).`
          : ` Sent back to box 1 (review tomorrow).`;

      const clampedBefore = clampToDisplayCp(target.evalBeforeCp);
      const clampedAfter = clampToDisplayCp(myScoreCp);
      const displayDropCp = Math.max(0, clampedBefore - clampedAfter);
      const wrongSummary =
        allowsMateIn !== null && allowsMateIn > 0
          ? `${played.san} allows forced checkmate in ${allowsMateIn} move${allowsMateIn === 1 ? '' : 's'}. Stockfish prefers ${target.bestMoveSan}.`
          : `${played.san} loses about ${(displayDropCp / 100).toFixed(2)} pawns vs Stockfish's best move ${target.bestMoveSan}.`;

      const message =
        status === 'best'
          ? `You found Stockfish's #1 move.${srsNote}`
          : status === 'good'
            ? `Within ${diffCp} cp of Stockfish's top move (${target.bestMoveSan}).${srsNote}`
            : `${wrongSummary}${srsNote}`;

      setOwnBoardView('before');
      setTryExplainError(null);
      setOwnFeedback({
        status,
        headline,
        message,
        attemptKey,
        stepNumber: target.stepNumber,
        fenBeforeStep: target.fenBefore,
        playedSan: played.san,
        playedUci,
        playedFrom: played.from,
        playedTo: played.to,
        playedFenAfter: fenAfter,
        bestMoveSan: target.bestMoveSan,
        bestMoveUci: target.bestMoveUci,
        bestFrom: target.bestFrom,
        bestTo: target.bestTo,
        diffCp: displayDropCp,
        evalBeforeCp: clampedBefore,
        evalAfterCp: clampedAfter,
        allowsMateIn,
        punishmentPvSan,
        box: nextBox,
        nextDays: intervalDays,
        lesson: explanations[key]?.lesson,
        pvSan: target.pvSan,
        sequenceSan,
      });
    },
    [explanations, onUpdatePuzzleProgress, puzzleProgress, refreshRetests, sessionGradedKeys],
  );

  // Slice C: time-pressure training — when the per-move clock runs out the
  // drill is graded as a wrong answer (your original game move), so rushing
  // costs SRS progress just like a wrong move does.
  const handleTimeUp = useCallback(() => {
    if (!currentOwnMove || !stepTarget || ownFeedback) return;
    setOwnTimedOut(true);
    finalizeOwnPuzzle(
      currentOwnMove,
      stepTarget,
      {
        from: currentOwnMove.playedFrom,
        to: currentOwnMove.playedTo,
        san: currentOwnMove.playedMoveSan,
      },
      currentOwnMove.fenAfter,
      'wrong',
      currentOwnMove.evalDrop,
      currentOwnMove.evalAfterCp,
      [currentOwnMove.playedMoveSan],
      null,
    );
  }, [currentOwnMove, finalizeOwnPuzzle, ownFeedback, stepTarget]);

  const timeUpFiredRef = useRef(false);
  useEffect(() => {
    timeUpFiredRef.current = false;
  }, [stepTarget]);
  useEffect(() => {
    if (!timePressure || !stepTarget || ownFeedback || ownChecking || !currentOwnMove) {
      setTimeLeft(null);
      return;
    }
    timeUpFiredRef.current = false;
    setTimeLeft(timeLimitSec);
    const timer = window.setInterval(() => {
      setTimeLeft((prev) => {
        if (prev === null) return null;
        if (prev <= 1) {
          window.clearInterval(timer);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [currentOwnMove, ownChecking, ownFeedback, stepTarget, timeLimitSec, timePressure]);
  useEffect(() => {
    if (timeLeft === 0 && !timeUpFiredRef.current) {
      timeUpFiredRef.current = true;
      handleTimeUp();
    }
  }, [handleTimeUp, timeLeft]);

  const checkOwnMove = useCallback(
    async (
      played: { from: string; to: string; promotion?: string; san: string },
      fenAfter: string,
    ): Promise<void> => {
      if (!currentOwnMove || !stepTarget || ownFeedback || ownChecking) return;

      const runId = ++checkRunIdRef.current;
      const playedUci = `${played.from}${played.to}${played.promotion ?? ''}`;
      setOwnFen(fenAfter);
      setOwnChecking(true);
      setOwnCheckingMsg('Checking your move with Stockfish (depth 12)...');
      setOwnEngineError(null);

      try {
        const isExactBest = playedUci === stepTarget.bestMoveUci;
        let status: 'best' | 'good' | 'wrong' = isExactBest ? 'best' : 'wrong';
        let diffCp = 0;
        let myScoreCp = clampToDisplayCp(stepTarget.evalBeforeCp);
        let allowsMateIn: number | null = null;
        let punishmentPvSan: string[] | undefined;

        if (!isExactBest) {
          const engine = getEngine();
          const afterEval = await engine.evaluatePosition(fenAfter, 12);
          if (checkRunIdRef.current !== runId) return;
          myScoreCp = clampToDisplayCp(-afterEval.scoreCp);
          const beforeClamped = clampToDisplayCp(stepTarget.evalBeforeCp);
          diffCp = Math.max(0, Math.round(beforeClamped - myScoreCp));
          if (afterEval.mate !== null && afterEval.mate > 0) {
            allowsMateIn = afterEval.mate;
          }
          punishmentPvSan = afterEval.pvSan?.length > 0 ? afterEval.pvSan : undefined;
          // A different promotion piece is a different move, even when the
          // evals are close: e7e8=Q vs the required e7e8=N must not be
          // graded "good" by the centipawn tolerance window.
          if (
            diffCp <= PUZZLE_TOLERANCE_CP &&
            allowsMateIn === null &&
            !hasDifferentPromotion(playedUci, stepTarget.bestMoveUci)
          ) {
            status = 'good';
          }
        }

        const nextSeq = [...drillLineSan, played.san];
        const isCorrect = status === 'best' || status === 'good';

        // On Move 1, if multi-move mode is enabled and the user found a good/best move,
        // have Stockfish play the opponent's strongest reply and ask for the follow-up move.
        if (isCorrect && multiMoveEnabled && stepTarget.stepNumber === 1) {
          const afterCheck = new Chess(fenAfter);
          if (!afterCheck.isGameOver()) {
            setOwnCheckingMsg('Finding opponent’s strongest reply...');
            const engine = getEngine();
            const replyEval = await engine.evaluatePosition(fenAfter, 12);
            if (checkRunIdRef.current !== runId) return;

            const replyUci = replyEval.bestMoveUci;
            if (replyUci && replyUci.length >= 4) {
              const replyChess = new Chess(fenAfter);
              let replyMove;
              try {
                replyMove = replyChess.move({
                  from: replyUci.slice(0, 2),
                  to: replyUci.slice(2, 4),
                  promotion: replyUci.length > 4 ? replyUci[4] : undefined,
                });
              } catch {
                replyMove = null;
              }

              if (replyMove && !replyChess.isGameOver()) {
                const fenAfterReply = replyChess.fen();
                setOwnFen(fenAfterReply);
                setOwnCheckingMsg(`Opponent replied ${replyMove.san} — preparing follow-up...`);
                const followUpEval = await engine.evaluatePosition(fenAfterReply, 12);
                if (checkRunIdRef.current !== runId) return;

                const followUci = followUpEval.bestMoveUci;
                if (followUci && followUci.length >= 4) {
                  const followChess = new Chess(fenAfterReply);
                  let followMove;
                  try {
                    followMove = followChess.move({
                      from: followUci.slice(0, 2),
                      to: followUci.slice(2, 4),
                      promotion: followUci.length > 4 ? followUci[4] : undefined,
                    });
                  } catch {
                    followMove = null;
                  }

                  if (followMove) {
                    const notePrefix =
                      status === 'best'
                        ? `Move 1 exact best (${played.san})!`
                        : `Move 1 strong (${played.san}, within ${diffCp} cp)!`;
                    setDrillLineSan([...nextSeq, replyMove.san]);
                    setStepTarget({
                      fenBefore: fenAfterReply,
                      bestMoveUci: followUci,
                      bestMoveSan: followMove.san,
                      bestFrom: followMove.from,
                      bestTo: followMove.to,
                      evalBeforeCp: followUpEval.scoreCp,
                      pvSan: followUpEval.pvSan,
                      stepNumber: 2,
                      promptNote: `${notePrefix} Opponent replied ${replyMove.san} — find your follow-up move.`,
                    });
                    return;
                  }
                }
              }
            }
          }
        }

        // Otherwise finalize the puzzle right here.
        finalizeOwnPuzzle(
          currentOwnMove,
          stepTarget,
          played,
          fenAfter,
          status,
          diffCp,
          myScoreCp,
          nextSeq,
          allowsMateIn,
          punishmentPvSan,
        );
      } catch (err) {
        if (checkRunIdRef.current !== runId) return;
        setOwnEngineError(
          err instanceof Error ? err.message : 'Engine check failed while grading your move.',
        );
        setOwnFen(stepTarget.fenBefore);
      } finally {
        if (checkRunIdRef.current === runId) {
          setOwnChecking(false);
        }
      }
    },
    [
      currentOwnMove,
      drillLineSan,
      finalizeOwnPuzzle,
      getEngine,
      multiMoveEnabled,
      ownChecking,
      ownFeedback,
      stepTarget,
    ],
  );

  // Own-blunder board: the promotion picker asks which piece to promote to
  // instead of silently auto-queening — under-promotion is a real answer here.
  const executeOwnMove = useCallback(
    (from: string, to: string, promotion: PromotionPiece): boolean => {
      if (!currentOwnMove || !stepTarget || ownFeedback || ownChecking) return false;
      const chess = new Chess(stepTarget.fenBefore);
      let played;
      try {
        played = chess.move({ from, to, promotion });
      } catch {
        return false;
      }
      if (!played) return false;
      void checkOwnMove(played, chess.fen());
      return true;
    },
    [checkOwnMove, currentOwnMove, ownChecking, ownFeedback, stepTarget],
  );

  const { requestPromotion: requestOwnPromotion, promotionPicker: ownPromotionPicker } =
    usePromotionPicker(
      useCallback(
        (from: string, to: string, piece: PromotionPiece) => {
          void executeOwnMove(from, to, piece);
        },
        [executeOwnMove],
      ),
    );

  const handleOwnPieceDrop = useCallback(
    (sourceSquare: string, targetSquare: string | null): boolean => {
      if (!currentOwnMove || !stepTarget || !targetSquare || ownFeedback || ownChecking) return false;
      // Promotion: open the picker; the move runs only on the user's choice,
      // and cancelling the picker cancels the move.
      if (requestOwnPromotion(stepTarget.fenBefore, sourceSquare, targetSquare)) return false;
      return executeOwnMove(sourceSquare, targetSquare, 'q');
    },
    [currentOwnMove, executeOwnMove, ownChecking, ownFeedback, requestOwnPromotion, stepTarget],
  );

  const handleExplainOwnTry = useCallback(async () => {
    if (!currentOwnMove || !ownFeedback || tryExplainLoading) return;
    if (tryExplainCache[ownFeedback.attemptKey]) return;

    setTryExplainLoading(true);
    setTryExplainError(null);
    try {
      const syntheticMove: EvaluatedMove = {
        ...currentOwnMove,
        fenBefore: ownFeedback.fenBeforeStep,
        fenAfter: ownFeedback.playedFenAfter,
        playedMoveSan: ownFeedback.playedSan,
        playedMoveUci: ownFeedback.playedUci,
        playedFrom: ownFeedback.playedFrom,
        playedTo: ownFeedback.playedTo,
        bestMoveSan: ownFeedback.bestMoveSan,
        bestMoveUci: ownFeedback.bestMoveUci,
        bestFrom: ownFeedback.bestFrom,
        bestTo: ownFeedback.bestTo,
        pvSan: ownFeedback.pvSan ?? currentOwnMove.pvSan,
        recentMoves: ownFeedback.stepNumber === 2 ? [] : currentOwnMove.recentMoves,
        evalBeforeCp: ownFeedback.evalBeforeCp,
        evalAfterCp: ownFeedback.evalAfterCp,
        evalBeforePawns: cpToPawns(ownFeedback.evalBeforeCp),
        evalAfterPawns: cpToPawns(ownFeedback.evalAfterCp),
        evalDrop: ownFeedback.diffCp,
      };
      const explanation = await requestMoveExplanation(syntheticMove);
      setTryExplainCache((prev) => ({
        ...prev,
        [ownFeedback.attemptKey]: explanation,
      }));
    } catch (err) {
      setTryExplainError(
        err instanceof Error ? err.message : 'Could not get explanation from Gemini.',
      );
    } finally {
      setTryExplainLoading(false);
    }
  }, [currentOwnMove, ownFeedback, tryExplainCache, tryExplainLoading]);

  const handleNextOwnPuzzle = useCallback(() => {
    if (duePuzzles.length === 0) {
      selectOwnMove(null);
      return;
    }
    if (!currentOwnMove) {
      selectOwnMove(duePuzzles[0]);
      return;
    }
    const idx = duePuzzles.findIndex((m) => m.id === currentOwnMove.id);
    if (idx === -1) {
      // Current move was already graded and removed from duePuzzles; load the next due move.
      selectOwnMove(duePuzzles[0]);
    } else if (duePuzzles.length === 1) {
      // Only one due puzzle remains and it wasn't graded yet.
      resetCurrentOwnPuzzle(currentOwnMove);
    } else {
      selectOwnMove(duePuzzles[(idx + 1) % duePuzzles.length]);
    }
  }, [currentOwnMove, duePuzzles, resetCurrentOwnPuzzle, selectOwnMove]);

  const loadLichessPuzzle = useCallback(async (themeOverride?: string | null) => {
    // A pending opponent reply from the previous puzzle must not land on the new one.
    if (lichessReplyTimerRef.current !== null) {
      window.clearTimeout(lichessReplyTimerRef.current);
      lichessReplyTimerRef.current = null;
    }
    lichessRunIdRef.current += 1;
    lichessGradedIdRef.current = null;
    setLichessLoading(true);
    setLichessError(null);
    setLichessMessage('');
    try {
      const themeToUse =
        themeOverride !== undefined
          ? themeOverride
          : selectedTheme === 'random'
            ? null
            : selectedTheme;
      // Slice C: difficulty adapts to puzzle Elo — Lichess has no rating
      // parameter, so try up to 3 puzzles and keep the one closest to your
      // current puzzle Elo (stopping early when it is within 150).
      let best: LichessPuzzleData | null = null;
      let bestGap = Number.POSITIVE_INFINITY;
      for (let attempt = 0; attempt < 3; attempt++) {
        const candidate = await fetchLichessPuzzleByTheme(themeToUse);
        const gap = Math.abs(
          (candidate.rating || puzzleRating.rating) - puzzleRating.rating,
        );
        if (gap < bestGap) {
          best = candidate;
          bestGap = gap;
        }
        if (gap <= 150) break;
      }
      const puzzle = best;
      if (!puzzle) throw new Error('Could not fetch a puzzle from Lichess.');
      setLichessPuzzle(puzzle);
      setLichessFen(puzzle.startFen);
      setLichessStep(0);
      setLichessStatus('playing');
      setLichessMessage(
        `Your turn (${puzzle.playerColor === 'white' ? 'White' : 'Black'} to move). Rating ${puzzle.rating} (your puzzle Elo ${puzzleRating.rating}).`,
      );
    } catch (err) {
      setLichessError(
        err instanceof Error ? err.message : 'Could not fetch a puzzle from Lichess.',
      );
      setLichessStatus('idle');
    } finally {
      setLichessLoading(false);
    }
  }, [puzzleRating.rating, selectedTheme]);

  const executeLichessMove = useCallback(
    (from: string, to: string, promotion: PromotionPiece): boolean => {
      if (!lichessPuzzle || lichessStatus !== 'playing') return false;
      const expectedUci = lichessPuzzle.solution[lichessStep];
      if (!expectedUci) return false;

      const chess = new Chess(lichessFen);
      let moved;
      try {
        // The promotion piece is the user's choice from the picker, never
        // the expected piece: playing =Q where the solution needs =N is a
        // wrong move, not a free pass.
        moved = chess.move({ from, to, promotion });
      } catch {
        return false;
      }
      if (!moved) return false;

      const playedUci = `${moved.from}${moved.to}${moved.promotion ?? ''}`;
      const puzzleId = lichessPuzzle.id;
      // Grade at most once per loaded puzzle: a retry after failing is
      // practice, so a second failure (or a later solve) must not move the
      // rating, the theme stats, or the re-test schedule a second time.
      const gradeOnce = (correct: boolean) => {
        if (lichessGradedIdRef.current === puzzleId) return;
        lichessGradedIdRef.current = puzzleId;
        onRecordLichessAttempt(selectedTheme, lichessPuzzle.angleUsed, correct);
        recordPuzzleRatingResult(lichessPuzzle.rating || puzzleRating.rating, correct);
      };

      if (playedUci !== expectedUci) {
        setLichessStatus('failed');
        setLichessMessage(
          `Wrong move (${moved.san}). Expected ${expectedUci.slice(0, 2)}→${expectedUci.slice(2, 4)}. Retry this puzzle or load another one.`,
        );
        gradeOnce(false);
        // Slice C re-test loop: failed puzzle re-appears at +1/+3/+7 days.
        void schedulePuzzleRetest(
          lichessPuzzle.id,
          selectedTheme === 'random' ? null : selectedTheme,
          lichessPuzzle.rating || null,
        ).then(() => refreshRetests());
        return false;
      }

      const nextStep = lichessStep + 1;
      setLichessFen(chess.fen());

      // Check if puzzle finished
      if (nextStep >= lichessPuzzle.solution.length) {
        setLichessStatus('solved');
        setLichessMessage('Puzzle solved!');
        gradeOnce(true);
        void recordRetestAttempt(`lichess:${lichessPuzzle.id}`, true).then(() =>
          refreshRetests(),
        );
        return true;
      }

      // Auto-play opponent's reply
      const oppReplyUci = lichessPuzzle.solution[nextStep];
      const runId = lichessRunIdRef.current;
      setLichessStep(nextStep + 1);
      lichessReplyTimerRef.current = window.setTimeout(() => {
        lichessReplyTimerRef.current = null;
        // The user may have loaded another puzzle (or left) in the meantime:
        // a stale reply must never land on the new board.
        if (runId !== lichessRunIdRef.current) return;
        try {
          const replyChess = new Chess(chess.fen());
          const reply = replyChess.move({
            from: oppReplyUci.slice(0, 2),
            to: oppReplyUci.slice(2, 4),
            promotion: oppReplyUci.length > 4 ? oppReplyUci[4] : undefined,
          });
          if (!reply) throw new Error('Opponent reply is not a legal move.');
          setLichessFen(replyChess.fen());
          setLichessMessage(`Opponent replied. Find the next move!`);
        } catch {
          // The puzzle data is broken, not the player's move: never mark a
          // puzzle solved (or failed) because its own reply cannot be played.
          // Leave it failed with a way forward instead of soft-locking.
          setLichessStatus('failed');
          setLichessMessage(
            'Puzzle data error — the opponent’s reply could not be played. Retry this puzzle or load another one.',
          );
        }
      }, 300);

      return true;
    },
    [lichessFen, lichessPuzzle, lichessStatus, lichessStep, onRecordLichessAttempt, puzzleRating.rating, refreshRetests, selectedTheme],
  );

  const { requestPromotion: requestLichessPromotion, promotionPicker: lichessPromotionPicker } =
    usePromotionPicker(
      useCallback(
        (from: string, to: string, piece: PromotionPiece) => {
          void executeLichessMove(from, to, piece);
        },
        [executeLichessMove],
      ),
    );

  const handleLichessDrop = useCallback(
    (sourceSquare: string, targetSquare: string | null): boolean => {
      if (!lichessPuzzle || !targetSquare || lichessStatus !== 'playing') return false;
      if (requestLichessPromotion(lichessFen, sourceSquare, targetSquare)) return false;
      return executeLichessMove(sourceSquare, targetSquare, 'q');
    },
    [executeLichessMove, lichessFen, lichessPuzzle, lichessStatus, requestLichessPromotion],
  );

  // Retry a failed Lichess puzzle from its starting position. The first
  // attempt was already graded, so the retry is practice only: it cannot
  // flip a failed puzzle to solved in the stats or the rating.
  const retryLichessPuzzle = useCallback(() => {
    if (!lichessPuzzle) return;
    if (lichessReplyTimerRef.current !== null) {
      window.clearTimeout(lichessReplyTimerRef.current);
      lichessReplyTimerRef.current = null;
    }
    setLichessFen(lichessPuzzle.startFen);
    setLichessStep(0);
    setLichessStatus('playing');
    setLichessMessage(
      `Retry — your turn (${lichessPuzzle.playerColor === 'white' ? 'White' : 'Black'} to move). Rating ${lichessPuzzle.rating}.`,
    );
  }, [lichessPuzzle]);

  // --- Slice C: blind-spot quiz (80–150cp inaccuracies) ---
  // Inaccuracies are never stored as flagged moves, so this loads the cached
  // full-game eval of your most recent scored games on demand and derives
  // the drills from the eval graph — no invented positions.
  const currentBlindSpot = blindSpots[blindSpotIdx] ?? null;

  const loadBlindSpots = useCallback(async () => {
    setBlindSpotLoading(true);
    setBlindSpotError(null);
    setBlindSpotFeedback(null);
    try {
      const recentGameIds = Array.from(
        new Map(allMoves.map((m) => [m.gameId, m])).values(),
      )
        .sort((a, b) => b.endTime - a.endTime)
        .slice(0, 3)
        .map((m) => m.gameId);
      const drills: BlindSpotDrill[] = [];
      let source = '';
      for (const gameId of recentGameIds) {
        if (drills.length >= 5) break;
        const [rec, fullEval] = await Promise.all([
          getGameRecord(gameId),
          getGameFullEval(gameId),
        ]);
        if (!rec?.pgn || !fullEval) continue;
        const loader = new Chess();
        try {
          loader.loadPgn(rec.pgn, { strict: false });
        } catch {
          continue;
        }
        const history = loader.history({ verbose: true });
        const replay = new Chess();
        const plies: DebriefPly[] = [];
        for (let i = 0; i < history.length; i++) {
          const mv = history[i];
          const fenBefore = replay.fen();
          const moveNumber = replay.moveNumber();
          const color: 'white' | 'black' = replay.turn() === 'w' ? 'white' : 'black';
          const executed = replay.move({
            from: mv.from,
            to: mv.to,
            promotion: mv.promotion,
          });
          if (!executed) break;
          plies.push({
            ply: i + 1,
            moveNumber,
            color,
            san: executed.san,
            fenBefore,
            fenAfter: replay.fen(),
          });
        }
        const found = buildBlindSpotDrills(
          gameId,
          plies,
          fullEval.evalsByPly,
          rec.playerColor,
          5 - drills.length,
        );
        if (found.length > 0 && !source) {
          source = `vs ${rec.opponent} · ${rec.date}`;
        }
        drills.push(...found);
      }
      if (drills.length === 0) {
        setBlindSpots([]);
        setBlindSpotError(
          'No 80–150cp inaccuracies found in your recent scored games. Score a game in Review first (Score all moves), then try again.',
        );
      } else {
        setBlindSpots(drills);
        setBlindSpotIdx(0);
        setBlindSpotFen(drills[0].fenBefore);
        setBlindSpotSource(source);
      }
    } catch (err) {
      setBlindSpotError(
        err instanceof Error ? err.message : 'Could not load blind spots.',
      );
    } finally {
      setBlindSpotLoading(false);
    }
  }, [allMoves]);

  const executeBlindSpotMove = useCallback(
    (from: string, to: string, promotion: PromotionPiece): boolean => {
      if (!currentBlindSpot || blindSpotFeedback || blindSpotChecking) {
        return false;
      }
      const chess = new Chess(currentBlindSpot.fenBefore);
      let played;
      try {
        played = chess.move({ from, to, promotion });
      } catch {
        return false;
      }
      if (!played) return false;

      const playedUci = `${played.from}${played.to}${played.promotion ?? ''}`;
      if (playedUci === currentBlindSpot.bestMoveUci) {
        setBlindSpotFen(chess.fen());
        setBlindSpotFeedback({
          status: 'pass',
          message: `Correct — ${played.san} is Stockfish's best move. In your game you played ${currentBlindSpot.playedSan} here (−${(currentBlindSpot.dropCp / 100).toFixed(2)}).`,
        });
        return true;
      }

      setBlindSpotChecking(true);
      void (async () => {
        try {
          const engine = getEngine();
          const afterEval = await engine.evaluatePosition(chess.fen(), 12);
          const myScoreCp = clampToDisplayCp(-afterEval.scoreCp);
          const diffCp = Math.max(
            0,
            clampToDisplayCp(currentBlindSpot.evalBeforeCp) - myScoreCp,
          );
          setBlindSpotFen(chess.fen());
          // A different promotion piece is a different move: it must not
          // pass on the centipawn tolerance even if the evals are close.
          if (
            diffCp <= PUZZLE_TOLERANCE_CP &&
            afterEval.mate === null &&
            !hasDifferentPromotion(playedUci, currentBlindSpot.bestMoveUci)
          ) {
            setBlindSpotFeedback({
              status: 'pass',
              message: `${played.san} is a strong alternative (within ${(diffCp / 100).toFixed(2)} of best). Stockfish's top move was ${currentBlindSpot.bestMoveSan}.`,
            });
          } else {
            setBlindSpotFeedback({
              status: 'fail',
              message: `${played.san} drops ${(diffCp / 100).toFixed(2)} pawns here. Best was ${currentBlindSpot.bestMoveSan} — in your game you played ${currentBlindSpot.playedSan}.`,
            });
          }
        } catch {
          setBlindSpotFeedback({
            status: 'fail',
            message: `Not the best move. Stockfish prefers ${currentBlindSpot.bestMoveSan}.`,
          });
        } finally {
          setBlindSpotChecking(false);
        }
      })();
      return true;
    },
    [blindSpotChecking, blindSpotFeedback, currentBlindSpot, getEngine],
  );

  const { requestPromotion: requestBlindSpotPromotion, promotionPicker: blindSpotPromotionPicker } =
    usePromotionPicker(
      useCallback(
        (from: string, to: string, piece: PromotionPiece) => {
          void executeBlindSpotMove(from, to, piece);
        },
        [executeBlindSpotMove],
      ),
    );

  const handleBlindSpotDrop = useCallback(
    (sourceSquare: string, targetSquare: string | null): boolean => {
      if (!currentBlindSpot || !targetSquare || blindSpotFeedback || blindSpotChecking) {
        return false;
      }
      if (requestBlindSpotPromotion(currentBlindSpot.fenBefore, sourceSquare, targetSquare)) {
        return false;
      }
      return executeBlindSpotMove(sourceSquare, targetSquare, 'q');
    },
    [blindSpotChecking, blindSpotFeedback, currentBlindSpot, executeBlindSpotMove, requestBlindSpotPromotion],
  );

  const handleNextBlindSpot = useCallback(() => {
    if (blindSpots.length === 0) return;
    const nextIdx = (blindSpotIdx + 1) % blindSpots.length;
    setBlindSpotIdx(nextIdx);
    setBlindSpotFen(blindSpots[nextIdx].fenBefore);
    setBlindSpotFeedback(null);
  }, [blindSpotIdx, blindSpots]);

  // Slice C: jump to a due re-test — a blunder re-opens its drill, a
  // Lichess puzzle loads a fresh puzzle of the same theme. A blunder
  // whose game is not on this device is fetched on demand through the
  // fetch-games proxy instead of failing silently.
  const handleJumpToRetest = useCallback(
    (item: RetestItem) => {
      if (item.kind === 'blunder' && item.gameId !== undefined && item.ply !== undefined) {
        const move = allMoves.find(
          (m) => m.gameId === item.gameId && m.ply === item.ply,
        );
        if (move) {
          setRetestJumpError(null);
          setMode('own');
          selectOwnMove(move);
          return;
        }
        setRetestJumpError(null);
        void (async () => {
          try {
            const res = await fetchGames([item.gameId as string]);
            if (!res.ok) {
              setRetestJumpError(`Could not open that re-test game (${res.error.message}).`);
              return;
            }
            const fetched =
              res.data.analyses
                .flatMap((a) => a.flaggedMoves)
                .find((m) => m.ply === item.ply) ?? null;
            if (!fetched) {
              setRetestJumpError(
                'That re-test game is not on this device and no flagged move could be loaded for it.',
              );
              return;
            }
            setMode('own');
            selectOwnMove(fetched);
          } catch (err) {
            setRetestJumpError(
              err instanceof Error ? err.message : 'Could not open that re-test game.',
            );
          }
        })();
        return;
      }
      if (item.kind === 'lichess') {
        setMode('lichess');
        if (item.theme) setSelectedTheme(item.theme);
        void loadLichessPuzzle(item.theme ?? null);
      }
    },
    [allMoves, loadLichessPuzzle, selectOwnMove],
  );

  const ownBoardPosition = ownFeedback
    ? ownBoardView === 'before'
      ? ownFeedback.fenBeforeStep
      : ownFeedback.playedFenAfter
    : ownFen;

  const {
    onSquareClick: onOwnSquareClick,
    onPieceDrop: onOwnPieceDrop,
    squareStyles: ownSquareStyles,
  } = useClickToMove({
    // '' is never a real position: the hook wraps every Chess(fen) in a
    // try/catch, and it is disabled (and the board unrendered) while
    // ownFen is null, so no move can be played from a placeholder.
    fen: ownBoardPosition ?? '',
    enabled: !ownFeedback && !ownChecking && Boolean(currentOwnMove) && ownFen !== null,
    turnColor: currentOwnMove?.playerColor,
    onMove: (from, to) => handleOwnPieceDrop(from, to),
  });

  const {
    onSquareClick: onLichessSquareClick,
    onPieceDrop: onLichessPieceDrop,
    squareStyles: lichessSquareStyles,
  } = useClickToMove({
    fen: lichessFen,
    enabled: lichessStatus === 'playing',
    turnColor: lichessPuzzle?.playerColor,
    onMove: (from, to) => handleLichessDrop(from, to),
  });

  const {
    onSquareClick: onBlindSpotSquareClick,
    onPieceDrop: onBlindSpotPieceDrop,
    squareStyles: blindSpotSquareStyles,
  } = useClickToMove({
    fen: blindSpotFen,
    enabled: !blindSpotFeedback && !blindSpotChecking && Boolean(currentBlindSpot),
    turnColor: currentBlindSpot?.color,
    onMove: (from, to) => handleBlindSpotDrop(from, to),
  });

  const ownThemeLabel = currentOwnMove
    ? THEME_LABELS[
        tags[makeMoveKey(currentOwnMove.gameId, currentOwnMove.ply)]?.theme ??
          explanations[makeMoveKey(currentOwnMove.gameId, currentOwnMove.ply)]?.theme
      ]
    : null;

  return (
    <div className="space-y-6">
      {ownPromotionPicker}
      {lichessPromotionPicker}
      {blindSpotPromotionPicker}
      {/* Slice C: re-tests due — failed blunders/puzzles return at +1/+3/+7 days until passed twice. Ordered worst archive leak first once the archive loads. */}
      {sortedRetests.length > 0 && (
        <div className="bg-[#FFFBEB] border border-[#FDE68A] rounded-xl p-4 space-y-2.5">
          <div className="flex items-center gap-2 text-xs font-semibold text-[#92400E]">
            <History size={14} />
            Re-tests due ({sortedRetests.length}) — failed items come back until you pass them twice
          </div>
          <div className="flex flex-wrap gap-2">
            {sortedRetests.map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => handleJumpToRetest(item)}
                className="px-3 py-1.5 text-xs font-medium bg-white border border-[#FDE68A] text-[#92400E] rounded-lg hover:bg-[#FFFBEB] cursor-pointer"
              >
                {item.label} · {formatRetestDue(item.dueAt)}
                {item.passes > 0 ? ` · ${item.passes}/2 passes` : ''}
              </button>
            ))}
          </div>
          {retestJumpError && (
            <p role="alert" className="text-xs text-[#991B1B]">
              {retestJumpError}
            </p>
          )}
        </div>
      )}

      {/* Mode switcher */}
      <div className="bg-white border border-[#E5E5E0] rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Training mode"
          className="inline-flex items-center p-0.5 bg-[#F1F1ED] rounded-lg"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'own'}
            onClick={() => setMode('own')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer tabular-nums ${
              mode === 'own'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-[#5C6470] hover:text-[#14171A]'
            }`}
          >
            My blunders ({duePuzzles.length} due)
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'personal'}
            onClick={() => setMode('personal')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              mode === 'personal'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-[#5C6470] hover:text-[#14171A]'
            }`}
          >
            My lessons
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'lichess'}
            onClick={() => setMode('lichess')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              mode === 'lichess'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-[#5C6470] hover:text-[#14171A]'
            }`}
          >
            Lichess puzzles
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'endgames'}
            onClick={() => setMode('endgames')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              mode === 'endgames'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-[#5C6470] hover:text-[#14171A]'
            }`}
          >
            Endgames
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'blindspots'}
            onClick={() => setMode('blindspots')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              mode === 'blindspots'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-[#5C6470] hover:text-[#14171A]'
            }`}
          >
            Blind spots
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'thinking'}
            onClick={() => setMode('thinking')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
              mode === 'thinking'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-[#5C6470] hover:text-[#14171A]'
            }`}
          >
            Thinking routine
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="text-xs font-mono tabular-nums text-[#374151] pr-2 border-r border-[#E5E5E0]">
            Puzzle Elo <strong className="text-[#14171A]">{puzzleRating.rating}</strong>
            {puzzleRating.lastDelta !== null && (
              <span
                className={`ml-1 font-semibold ${
                  puzzleRating.lastDelta >= 0 ? 'text-[#15803D]' : 'text-[#C81E1E]'
                }`}
              >
                {puzzleRating.lastDelta >= 0 ? `+${puzzleRating.lastDelta}` : puzzleRating.lastDelta}
              </span>
            )}
            <span className="ml-1.5 text-[11px] text-[#6B7280]">(peak {puzzleRating.peak})</span>
          </div>
          {mode === 'own' && (
            <>
              <button
                type="button"
                onClick={() => setMultiMoveEnabled((v) => !v)}
                className={`px-2.5 py-1 text-[11px] font-medium rounded-md border transition-colors cursor-pointer whitespace-nowrap ${
                  multiMoveEnabled
                    ? 'bg-[#14171A] text-white border-[#14171A]'
                    : 'bg-[#F8F8F6] text-[#4B5563] border-[#E5E5E0] hover:bg-[#EFEFEA]'
                }`}
                title="After finding move 1, Stockfish plays the opponent's best reply and asks for your follow-up"
              >
                {multiMoveEnabled ? '2-move drill: ON' : '2-move drill: OFF'}
              </button>
              <button
                type="button"
                onClick={() => setTimePressure((v) => !v)}
                className={`px-2.5 py-1 text-[11px] font-medium rounded-md border transition-colors cursor-pointer whitespace-nowrap inline-flex items-center gap-1 ${
                  timePressure
                    ? 'bg-[#14171A] text-white border-[#14171A]'
                    : 'bg-[#F8F8F6] text-[#4B5563] border-[#E5E5E0] hover:bg-[#EFEFEA]'
                }`}
                title="Adds a per-move clock to blunder drills — running out counts as a wrong answer"
              >
                <Timer size={11} />
                {timePressure ? `Time pressure: ON (${timeLimitSec}s)` : 'Time pressure: OFF'}
              </button>
              {timePressure && (
                <select
                  value={timeLimitSec}
                  onChange={(e) => setTimeLimitSec(Number(e.target.value))}
                  aria-label="Seconds per move in time-pressure mode"
                  className="h-[26px] px-2 text-[11px] font-medium bg-[#F8F8F6] border border-[#E5E5E0] rounded-md text-[#14171A] cursor-pointer"
                >
                  <option value={10}>10s / move</option>
                  <option value={15}>15s / move</option>
                  <option value={30}>30s / move</option>
                </select>
              )}
            </>
          )}
        </div>
      </div>

      {mode === 'personal' ? (
        <PersonalLessonsPanel archive={archive} />
      ) : mode === 'endgames' ? (
        <EndgameDrillsPanel getEngine={getEngine} />
      ) : mode === 'thinking' ? (
        <ThinkingTrainer moves={allMoves} getEngine={getEngine} />
      ) : mode === 'own' ? (
        <>
          {/* Slice C: weakest-opening drill — from the full archive's top leak, not from loaded games. */}
          {weakestArchiveLeak && (
            <div className="bg-white border border-[#E5E5E0] rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs text-[#374151] leading-relaxed">
                <span className="font-semibold text-[#14171A]">
                  Weakest opening: {weakestArchiveLeak.label}
                </span>{' '}
                — {(weakestArchiveLeak.ratePerGame ?? 0).toFixed(2)} flagged moves per game
                across {weakestArchiveLeak.games ?? 0} games in the full archive.
                {archiveLine && (
                  <span className="block text-[11px] font-mono text-[#6B7280]">{archiveLine}</span>
                )}
                {weakestDrillError && (
                  <span role="alert" className="block text-[#991B1B]">
                    {weakestDrillError}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={drillWeakestLeak}
                disabled={weakestDrilling || (weakestArchiveLeak.exampleGameIds ?? []).length === 0}
                className="h-8 px-3.5 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                {weakestDrilling ? 'Loading game…' : 'Drill it'}
              </button>
            </div>
          )}
          {weakThemes.length > 0 && (
            <p className="text-[11px] text-[#6B7280]">
              Queue ordered weakest-theme first:{' '}
              {weakThemes
                .slice(0, 3)
                .map((t) => THEME_LABELS[t as ExplanationTheme] ?? t)
                .join(' → ')}
            </p>
          )}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Board */}
          <div className="lg:col-span-6 bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5 space-y-3">
            {currentOwnMove ? (
              ownPositionLoading ? (
                <div className="py-20 text-center space-y-3">
                  <Loader2 size={20} className="animate-spin mx-auto text-[#5C6470]" />
                  <p className="text-sm font-medium text-[#14171A]">Loading position…</p>
                  <p className="text-xs text-[#6B7280]">
                    Rebuilding this move from your game.
                  </p>
                </div>
              ) : ownPositionError || (!ownFen && !ownFeedback) ? (
                <div role="alert" className="py-16 px-4 text-center space-y-3">
                  <AlertCircle size={20} className="mx-auto text-[#C81E1E]" />
                  <p className="text-sm font-medium text-[#14171A]">Position unavailable</p>
                  <p className="text-xs text-[#6B7280] leading-relaxed">
                    {ownPositionError ??
                      'This move has no stored position and it could not be rebuilt from the game record.'}
                  </p>
                  <div className="flex justify-center gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => selectOwnMove(currentOwnMove)}
                      className="h-9 px-3.5 text-xs font-medium bg-[#F8F8F6] border border-[#E5E5E0] text-[#14171A] rounded-lg hover:bg-[#EFEFEA] cursor-pointer"
                    >
                      Try again
                    </button>
                    <button
                      type="button"
                      onClick={handleNextOwnPuzzle}
                      className="h-9 px-4 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer"
                    >
                      Skip
                    </button>
                  </div>
                </div>
              ) : (
              <>
                <div className="w-full max-w-[480px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
                  <Chessboard
                    options={{
                      id: 'train-own-board',
                      // The board card only renders the Chessboard once a
                      // real FEN is ready (ownFen set, or feedback FENs
                      // after a graded move), so this is never null here.
                      position: ownBoardPosition!,
                      boardOrientation: currentOwnMove.playerColor,
                      allowDragging: !ownFeedback && !ownChecking,
                      onSquareClick: onOwnSquareClick,
                      onPieceDrop: onOwnPieceDrop,
                      squareStyles: ownSquareStyles,
                      arrows: (
                        ownFeedback && ownBoardView === 'before'
                          ? ownFeedback.status === 'best'
                            ? [
                                {
                                  startSquare: ownFeedback.bestFrom,
                                  endSquare: ownFeedback.bestTo,
                                  color: '#16A34A',
                                },
                              ]
                            : [
                                {
                                  startSquare: ownFeedback.bestFrom,
                                  endSquare: ownFeedback.bestTo,
                                  color: '#16A34A',
                                },
                                {
                                  startSquare: ownFeedback.playedFrom,
                                  endSquare: ownFeedback.playedTo,
                                  color: ownFeedback.status === 'good' ? '#0284C7' : '#DC2626',
                                },
                              ]
                          : []
                      ).filter(
                        (a) =>
                          typeof a.startSquare === 'string' &&
                          a.startSquare.length >= 2 &&
                          typeof a.endSquare === 'string' &&
                          a.endSquare.length >= 2,
                      ),
                      darkSquareStyle: { backgroundColor: boardTheme.dark },
                      lightSquareStyle: { backgroundColor: boardTheme.light },
                      showNotation: true,
                      animationDurationInMs: 180,
                    }}
                  />
                </div>

                {ownFeedback && (
                  <div className="max-w-[480px] mx-auto flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#5C6470]">
                    <div className="inline-flex items-center p-0.5 bg-[#F1F1ED] rounded-md">
                      <button
                        type="button"
                        onClick={() => setOwnBoardView('before')}
                        className={`px-2.5 py-1 rounded font-medium cursor-pointer ${
                          ownBoardView === 'before'
                            ? 'bg-white text-[#14171A] shadow-xs'
                            : 'text-[#5C6470] hover:text-[#14171A]'
                        }`}
                      >
                        Before (with arrows)
                      </button>
                      <button
                        type="button"
                        onClick={() => setOwnBoardView('after')}
                        className={`px-2.5 py-1 rounded font-medium cursor-pointer ${
                          ownBoardView === 'after'
                            ? 'bg-white text-[#14171A] shadow-xs'
                            : 'text-[#5C6470] hover:text-[#14171A]'
                        }`}
                      >
                        After {ownFeedback.playedSan}
                      </button>
                    </div>
                    <div className="flex items-center gap-3">
                      <span className="inline-flex items-center gap-1">
                        <span className="w-2 h-2 rounded-full bg-[#16A34A]" />
                        Best ({ownFeedback.bestMoveSan})
                      </span>
                      {ownFeedback.status !== 'best' && (
                        <span className="inline-flex items-center gap-1">
                          <span
                            className={`w-2 h-2 rounded-full ${
                              ownFeedback.status === 'good' ? 'bg-[#0284C7]' : 'bg-[#DC2626]'
                            }`}
                          />
                          Your try ({ownFeedback.playedSan})
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </>
              )
            ) : (
              <div className="py-20 text-center space-y-2">
                <p className="text-sm font-medium text-[#14171A]">Due today queue is clear</p>
                <p className="text-xs text-[#6B7280]">
                  Analyze games in Review to add blunders, or practice Lichess puzzles.
                </p>
              </div>
            )}
          </div>

          {/* Prompt & SRS panel */}
          <div className="lg:col-span-6 bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
            <div className="flex items-baseline justify-between gap-2">
              <h3 className="text-sm font-semibold text-[#14171A]">Due today</h3>
              <span className="font-mono text-xs text-[#6B7280] tabular-nums">
                {duePuzzles.length} remaining
              </span>
            </div>

            {currentOwnMove ? (
              <>
                <div className="text-xs text-[#4B5563] space-y-1">
                  <div>
                    Find the best move for{' '}
                    <span className="font-semibold text-[#14171A] capitalize">
                      {currentOwnMove.playerColor}
                    </span>{' '}
                    (Move {currentOwnMove.moveNumber}, vs {currentOwnMove.opponent})
                  </div>
                  <div className="text-[#6B7280] tabular-nums">
                    Box {ownFeedback?.box ?? puzzleProgress[makeMoveKey(currentOwnMove.gameId, currentOwnMove.ply)]?.box ?? 1} of 5
                    {ownThemeLabel ? ` · ${ownThemeLabel}` : ''}
                    {` · Accepted within ${PUZZLE_TOLERANCE_CP} cp of best`}
                  </div>
                </div>

                {stepTarget?.promptNote && !ownFeedback && (
                  <div className="rounded-lg bg-[#F0F9FF] border border-[#BAE6FD] px-3 py-2.5 text-xs text-[#0C4A6E] font-medium">
                    {stepTarget.promptNote}
                  </div>
                )}

                {timePressure && timeLeft !== null && !ownFeedback && (
                  <div
                    className={`inline-flex items-center gap-1.5 text-xs font-semibold tabular-nums ${
                      timeLeft <= 5 ? 'text-[#C81E1E]' : 'text-[#374151]'
                    }`}
                  >
                    <Timer size={13} />
                    {timeLeft}s left for this move
                  </div>
                )}

                {ownTimedOut && ownFeedback && (
                  <div className="rounded-lg bg-[#FEF2F2] border border-[#FECACA] px-3 py-2 text-xs text-[#991B1B] font-medium">
                    Out of time — the clock ran out before you found the move. Graded as a wrong answer.
                  </div>
                )}

                {ownChecking && (
                  <div className="flex items-center gap-2 text-xs text-[#5C6470]">
                    <Loader2 size={14} className="animate-spin" />
                    {ownCheckingMsg}
                  </div>
                )}

                {ownEngineError && (
                  <div role="alert" className="bg-[#FEF2F2] border border-[#FECACA] rounded-lg p-3 text-xs text-[#991B1B] flex items-start gap-2">
                    <AlertCircle size={14} className="shrink-0 mt-0.5 text-[#C81E1E]" />
                    <span>{ownEngineError}</span>
                  </div>
                )}

                {ownFeedback && (
                  <div
                    className={`rounded-lg p-4 border text-xs space-y-3 ${
                      ownFeedback.status === 'best'
                        ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#14532D]'
                        : ownFeedback.status === 'good'
                          ? 'bg-[#F0F9FF] border-[#BAE6FD] text-[#0C4A6E]'
                          : 'bg-[#FEF2F2] border-[#FECACA] text-[#7F1D1D]'
                    }`}
                  >
                    <div className="flex items-start gap-2">
                      {ownFeedback.status === 'wrong' ? (
                        <XCircle size={16} className="shrink-0 mt-0.5 text-[#DC2626]" />
                      ) : (
                        <CheckCircle2
                          size={16}
                          className={`shrink-0 mt-0.5 ${
                            ownFeedback.status === 'best' ? 'text-[#16A34A]' : 'text-[#0284C7]'
                          }`}
                        />
                      )}
                      <div className="space-y-0.5">
                        <div className="font-semibold text-sm">{ownFeedback.headline}</div>
                        <div>{ownFeedback.message}</div>
                      </div>
                    </div>

                    <div className="grid grid-cols-3 gap-2 pt-2 border-t border-current/15 font-mono tabular-nums text-[11px]">
                      <div>
                        <div className="opacity-75 font-sans">Your try</div>
                        <div className="font-semibold">
                          {ownFeedback.playedSan} ({formatEvalCp(ownFeedback.evalAfterCp)})
                        </div>
                      </div>
                      <div>
                        <div className="opacity-75 font-sans">Stockfish best</div>
                        <div className="font-semibold">
                          {ownFeedback.bestMoveSan} ({formatEvalCp(ownFeedback.evalBeforeCp)})
                        </div>
                      </div>
                      <div>
                        <div className="opacity-75 font-sans">In your game</div>
                        <div className="font-semibold">{currentOwnMove.playedMoveSan}</div>
                      </div>
                    </div>

                    {ownFeedback.sequenceSan && ownFeedback.sequenceSan.length > 1 && (
                      <div className="text-[11px] opacity-90">
                        <span className="font-semibold">Sequence played: </span>
                        <span className="font-mono">{ownFeedback.sequenceSan.join(' → ')}</span>
                      </div>
                    )}

                    {ownFeedback.pvSan && ownFeedback.pvSan.length > 0 && (
                      <div className="text-[11px] opacity-90">
                        <span className="font-semibold">Best line: </span>
                        <span className="font-mono">{ownFeedback.pvSan.join(' ')}</span>
                      </div>
                    )}

                    {ownFeedback.status === 'wrong' &&
                      ownFeedback.punishmentPvSan &&
                      ownFeedback.punishmentPvSan.length > 0 && (
                        <div className="text-[11px] opacity-90">
                          <span className="font-semibold">Why {ownFeedback.playedSan} loses (opponent reply): </span>
                          <span className="font-mono">{ownFeedback.punishmentPvSan.join(' ')}</span>
                        </div>
                      )}

                    {ownFeedback.status === 'wrong' && (
                      <div className="pt-2 border-t border-current/15 space-y-2">
                        {tryExplainCache[ownFeedback.attemptKey] ? (
                          <div className="bg-white/85 border border-[#E5E5E0] rounded-lg p-3 space-y-1.5 text-[#1F2937]">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[11px] font-semibold text-[#14171A]">
                                Coach explanation
                              </span>
                              <span className="px-2 py-0.5 text-[10px] font-medium rounded bg-[#F1F1ED] text-[#374151] border border-[#E5E5E0]">
                                {THEME_LABELS[tryExplainCache[ownFeedback.attemptKey].theme] ??
                                  tryExplainCache[ownFeedback.attemptKey].theme}
                              </span>
                            </div>
                            <p className="text-xs leading-relaxed">
                              {tryExplainCache[ownFeedback.attemptKey].explanation}
                            </p>
                            <p className="text-[11px] text-[#14171A]">
                              <span className="font-semibold">Lesson: </span>
                              {tryExplainCache[ownFeedback.attemptKey].lesson}
                            </p>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void handleExplainOwnTry()}
                            disabled={tryExplainLoading}
                            className="h-8 inline-flex items-center gap-1.5 px-3 text-xs font-semibold bg-white text-[#14171A] border border-[#D1D5DB] rounded-md hover:bg-[#F9FAFB] disabled:opacity-50 cursor-pointer"
                          >
                            {tryExplainLoading ? (
                              <>
                                <Loader2 size={12} className="animate-spin" />
                                Asking coach...
                              </>
                            ) : (
                              <>
                                <MessageSquareText size={12} />
                                Explain why {ownFeedback.playedSan} isn&apos;t best
                              </>
                            )}
                          </button>
                        )}
                        {tryExplainError && (
                          <p role="alert" className="text-[11px] text-[#991B1B]">
                            {tryExplainError}
                          </p>
                        )}
                      </div>
                    )}

                    {ownFeedback.lesson && !tryExplainCache[ownFeedback.attemptKey] && (
                      <div className="pt-2 border-t border-current/15 text-[#14171A]">
                        <span className="font-semibold">Original game lesson: </span>
                        {ownFeedback.lesson}
                      </div>
                    )}
                  </div>
                )}

                <div className="flex flex-wrap gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => resetCurrentOwnPuzzle(currentOwnMove)}
                    className="h-9 px-3.5 text-xs font-medium bg-[#F8F8F6] border border-[#E5E5E0] text-[#14171A] rounded-lg hover:bg-[#EFEFEA] cursor-pointer"
                  >
                    {ownFeedback ? 'Try again' : 'Reset position'}
                  </button>
                  <button
                    type="button"
                    onClick={handleNextOwnPuzzle}
                    className="h-9 px-4 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer"
                  >
                    {ownFeedback ? 'Next puzzle' : 'Skip'}
                  </button>
                </div>
              </>
            ) : (
              <p className="text-xs text-[#6B7280]">
                All scheduled blunder reviews are complete for today.
              </p>
            )}
          </div>
        </div>
        </>
      ) : mode === 'blindspots' ? (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Board */}
          <div className="lg:col-span-6 bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5 space-y-3">
            <div className="w-full max-w-[480px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
              <Chessboard
                options={{
                  id: 'train-blindspot-board',
                  position: blindSpotFen,
                  boardOrientation: currentBlindSpot?.color ?? 'white',
                  allowDragging: !blindSpotFeedback && !blindSpotChecking,
                  onSquareClick: onBlindSpotSquareClick,
                  onPieceDrop: onBlindSpotPieceDrop,
                  squareStyles: blindSpotSquareStyles,
                  darkSquareStyle: { backgroundColor: boardTheme.dark },
                  lightSquareStyle: { backgroundColor: boardTheme.light },
                  showNotation: true,
                  animationDurationInMs: 180,
                }}
              />
            </div>
            {blindSpotChecking && (
              <div className="max-w-[480px] mx-auto flex items-center gap-2 text-xs text-[#5C6470]">
                <Loader2 size={14} className="animate-spin" />
                Checking your move with Stockfish (depth 12)...
              </div>
            )}
          </div>

          {/* Prompt & feedback */}
          <div className="lg:col-span-6 bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
            <div>
              <h3 className="text-sm font-semibold text-[#14171A]">Blind-spot quiz</h3>
              <p className="mt-1 text-xs text-[#5C6470] leading-relaxed">
                Moves that lost 80–150 centipawns — too small to be flagged as mistakes, big
                enough to cost games. Taken from your recent scored games; find the best move.
              </p>
            </div>

            {blindSpotError && (
              <div
                role="alert"
                className="bg-[#FEF2F2] border border-[#FECACA] rounded-lg p-3 flex items-start gap-2 text-xs text-[#991B1B]"
              >
                <AlertCircle size={14} className="shrink-0 mt-0.5 text-[#C81E1E]" />
                <span>{blindSpotError}</span>
              </div>
            )}

            {currentBlindSpot ? (
              <>
                <div className="text-xs text-[#4B5563] space-y-1">
                  <div>
                    Find the best move for{' '}
                    <span className="font-semibold text-[#14171A] capitalize">
                      {currentBlindSpot.color}
                    </span>{' '}
                    (Move {currentBlindSpot.moveNumber}, {blindSpotSource})
                  </div>
                  <div className="text-[#6B7280] tabular-nums">
                    Quiz {blindSpotIdx + 1} of {blindSpots.length} · In your game you played{' '}
                    {currentBlindSpot.playedSan} (−
                    {(currentBlindSpot.dropCp / 100).toFixed(2)})
                  </div>
                </div>

                {blindSpotFeedback && (
                  <div
                    className={`rounded-lg p-4 border text-xs space-y-1 ${
                      blindSpotFeedback.status === 'pass'
                        ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#14532D]'
                        : 'bg-[#FEF2F2] border-[#FECACA] text-[#7F1D1D]'
                    }`}
                  >
                    <div className="flex items-start gap-2">
                      {blindSpotFeedback.status === 'pass' ? (
                        <CheckCircle2 size={16} className="shrink-0 mt-0.5 text-[#16A34A]" />
                      ) : (
                        <XCircle size={16} className="shrink-0 mt-0.5 text-[#DC2626]" />
                      )}
                      <span className="leading-relaxed">{blindSpotFeedback.message}</span>
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap gap-2 pt-2">
                  <button
                    type="button"
                    onClick={handleNextBlindSpot}
                    className="h-9 px-4 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer"
                  >
                    {blindSpotFeedback ? 'Next blind spot' : 'Skip'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void loadBlindSpots()}
                    disabled={blindSpotLoading}
                    className="h-9 px-3.5 text-xs font-medium bg-[#F8F8F6] border border-[#E5E5E0] text-[#14171A] rounded-lg hover:bg-[#EFEFEA] disabled:opacity-50 cursor-pointer"
                  >
                    Reload from latest games
                  </button>
                </div>
              </>
            ) : (
              <button
                type="button"
                onClick={() => void loadBlindSpots()}
                disabled={blindSpotLoading}
                className="h-9 inline-flex items-center gap-1.5 px-4 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] disabled:opacity-50 cursor-pointer"
              >
                {blindSpotLoading ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <RefreshCw size={13} />
                )}
                Find my blind spots
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <div className="lg:col-span-6 bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5">
            <div className="w-full max-w-[480px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
              <Chessboard
                options={{
                  id: 'train-lichess-board',
                  position: lichessFen,
                  boardOrientation: lichessPuzzle?.playerColor ?? 'white',
                  allowDragging: lichessStatus === 'playing',
                  onSquareClick: onLichessSquareClick,
                  onPieceDrop: onLichessPieceDrop,
                  squareStyles: lichessSquareStyles,
                  darkSquareStyle: { backgroundColor: boardTheme.dark },
                  lightSquareStyle: { backgroundColor: boardTheme.light },
                  showNotation: true,
                  animationDurationInMs: 180,
                }}
              />
            </div>
          </div>

          <div className="lg:col-span-6 bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
            <h3 className="text-sm font-semibold text-[#14171A]">
              Lichess puzzles by weak theme
            </h3>

            <div className="flex flex-col sm:flex-row gap-2.5">
              <select
                value={selectedTheme}
                onChange={(e) => setSelectedTheme(e.target.value)}
                aria-label="Puzzle theme"
                className="flex-1 h-9 px-3 text-xs font-medium bg-[#F8F8F6] border border-[#E5E5E0] rounded-lg text-[#14171A] cursor-pointer"
              >
                {Object.entries(THEME_LABELS).map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                    {weakThemes.includes(key) ? ' (weak theme)' : ''}
                  </option>
                ))}
                <option value="random">Random puzzle</option>
              </select>

              <button
                type="button"
                onClick={() => void loadLichessPuzzle()}
                disabled={lichessLoading}
                className="h-9 inline-flex items-center justify-center gap-1.5 px-4 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                {lichessLoading ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <RefreshCw size={13} />
                )}
                {lichessPuzzle ? 'Next puzzle' : 'Load puzzle'}
              </button>
            </div>

            {lichessError && (
              <div
                role="alert"
                className="bg-[#FEF2F2] border border-[#FECACA] rounded-lg p-3 flex items-start gap-2 text-xs text-[#991B1B]"
              >
                <AlertCircle size={14} className="shrink-0 mt-0.5 text-[#C81E1E]" />
                <span>{lichessError}</span>
              </div>
            )}

            {lichessMessage && (
              <div
                className={`rounded-lg p-3 border text-xs ${
                  lichessStatus === 'solved'
                    ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#14532D]'
                    : lichessStatus === 'failed'
                      ? 'bg-[#FEF2F2] border-[#FECACA] text-[#7F1D1D]'
                      : 'bg-[#FAF9F7] border-[#EFEFEA] text-[#374151]'
                }`}
              >
                {lichessMessage}
                {lichessPuzzle?.angleUsed && (
                  <div className="mt-1 text-[11px] opacity-80">
                    Lichess angle: {lichessPuzzle.angleUsed}
                  </div>
                )}
                {lichessStatus === 'failed' && lichessPuzzle && (
                  <button
                    type="button"
                    onClick={retryLichessPuzzle}
                    className="mt-2.5 h-8 px-3 text-xs font-semibold bg-white border border-[#D1D5DB] text-[#14171A] rounded-lg hover:bg-[#F9FAFB] cursor-pointer"
                  >
                    Retry this puzzle
                  </button>
                )}
              </div>
            )}

            {/* Theme success rate table */}
            <div className="pt-3 border-t border-[#EFEFEA]">
              <h4 className="text-xs font-semibold text-[#374151] mb-2">
                Success rate by theme
              </h4>
              {lichessStats.length === 0 ? (
                <p className="text-xs text-[#6B7280]">No Lichess puzzle attempts recorded yet.</p>
              ) : (
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-[#6B7280] border-b border-[#EFEFEA]">
                      <th className="py-1.5 text-left font-medium">Theme</th>
                      <th className="py-1.5 text-right font-medium">Solved</th>
                      <th className="py-1.5 text-right font-medium">Rate</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F3F4F6] tabular-nums">
                    {lichessStats.map((s) => (
                      <tr key={s.theme}>
                        <td className="py-1.5 text-[#14171A]">
                          {THEME_LABELS[s.theme as ExplanationTheme] ?? s.theme}
                        </td>
                        <td className="py-1.5 text-right font-mono text-[#4B5563]">
                          {s.correct} / {s.attempts}
                        </td>
                        <td className="py-1.5 text-right font-mono font-medium text-[#14171A]">
                          {s.attempts > 0 ? Math.round((s.correct / s.attempts) * 100) : 0}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
