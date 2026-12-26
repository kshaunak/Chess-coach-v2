/**
 * Learn an opening — a coach-style lesson flow.
 *
 * A human coach teaches an opening ideas-first: the tabiya and what
 * each piece is for, then the opponent's tries one at a time, then
 * guided positions where the student finds the move, then supervised
 * practice, then a review of the student's own games in the opening.
 * This panel is that flow for any of the four recommended openings,
 * driven by its lesson content (services/openingLearn.ts).
 *
 * How it fits in: OpeningsTab renders this panel instead of the
 * repertoire trainer while the student is learning. The trainer
 * stays untouched otherwise — the practice game is the trainer's own
 * opening-practice bot game (started via onPracticeGame), and the
 * post-game review comes back here as `practiceMoves`.
 *
 * Chess honesty: every encoded line is replayed with chess.js by the
 * verification script; every eval is a live on-device Stockfish
 * depth-12 search; a move is only called a deviation when the engine
 * prices it ≥100cp worse than its best move. Nothing is invented.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import {
  ArrowLeft,
  BookOpen,
  Bot,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  GraduationCap,
  Loader2,
  RefreshCw,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { EvalBar } from './EvalBar.tsx';
import { usePromotionPicker } from './PromotionPicker.tsx';
import { useClickToMove } from '../utils/useClickToMove.ts';
import { playChessSound, playMoveSoundForSan } from '../utils/soundEffects.ts';
import type { PromotionPiece } from '../utils/promotion.ts';
import type { StockfishEngineWorker } from '../services/engineWorker.ts';
import { legalMoveUci } from '../services/engineWorker.ts';
import { searchArchiveGames, fetchGames } from '../services/supabaseSync.ts';
import { findOpeningPlan } from '../data/openingPlans.ts';
import {
  buildLearnSteps,
  fenAfterSans,
  fensForSans,
  getLearnContent,
  isLondonByPosition,
  learnQuestionMastered,
  LEARN_MASTERED_RUNS,
  loadLearnMasteryFor,
  loadLearnStepIdFor,
  parseSanLine,
  recommendedOpeningFor,
  saveLearnMasteryFor,
  saveLearnStepIdFor,
  type IdeaCheck,
  type LearnContent,
  type LearnMasteryMap,
  type LearnQuestion,
  type LearnStep,
} from '../services/openingLearn.ts';
import {
  barEvalWhitePerspective,
  deriveRefutationNote,
  effectiveCp,
  formatContinuationSans,
  formatEngineScore,
  leakFromAnalysis,
  moveLabel,
  moveNumberForPly,
  playerPerspectiveEval,
  sanFromUci,
  sansFromPgn,
  validatedPvSans,
} from './OpeningRepertoireTrainer.tsx';

const LEARN_DEPTH = 12;
const OPENING_PHASE_PLIES = 24;
const DEVIATION_THRESHOLD_CP = 100;
const STARTING_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

/** One step-through move: SAN + squares, so arrows can follow it. */
interface LearnStepMove {
  san: string;
  from: string;
  to: string;
  fenAfter: string;
}

function replaySteps(fenBefore: string, sans: string[]): LearnStepMove[] {
  const chess = new Chess(fenBefore);
  const out: LearnStepMove[] = [];
  for (const san of sans) {
    try {
      const moved = chess.move(san);
      if (!moved) break;
      out.push({ san: moved.san, from: moved.from, to: moved.to, fenAfter: chess.fen() });
    } catch {
      break;
    }
  }
  return out;
}

/** What the engine says about a wrong answer: the punishing reply and what it costs. */
interface LearnRefutation {
  wrongSan: string;
  replySan: string | null;
  scoreCp: number;
  mate: number | null;
  pvSans: string[];
  note: string | null;
  correctScoreCp: number;
  correctMate: number | null;
  correctReplySan: string | null;
}

interface PracticeDeviation {
  ply: number;
  playedSan: string;
  bestSan: string;
  costCp: number;
}

interface PracticeReview {
  status: 'ready' | 'unavailable';
  note?: string;
  ideas: IdeaCheck[];
  deviations: PracticeDeviation[];
  evaluatedMoves: number;
  plies: number;
  /** The reviewed game, first 24 plies — step-through-able on the board. */
  gameSans: string[];
}

interface OwnLearnGame {
  gameId: string;
  opponent: string;
  opponentRating: number;
  result: 'win' | 'loss' | 'draw';
  date: string;
  sans: string[];
  ideas: IdeaCheck[];
  worstSlip:
    | { ply: number; moveNumber: number; san: string; evalDropCp: number }
    | undefined;
  fixSan?: string | null;
  fixScore?: string | null;
  fixComputing?: boolean;
}

interface OpeningLearnPanelProps {
  /** Registry id of the opening to teach ('london' | 'italian' | 'caro-kann' | 'qgd-slav'). */
  openingId: string;
  getEngine: () => StockfishEngineWorker;
  /** SANs of a finished Learn practice game (tabiya included), or null. */
  practiceMoves: string[] | null;
  /** Start this opening's practice game in the trainer (from the tabiya). */
  onPracticeGame: () => void;
  /** Clear the parent's copy once the review has been computed. */
  onPracticeMovesConsumed: () => void;
  onExit: () => void;
}

export function OpeningLearnPanel({
  openingId,
  getEngine,
  practiceMoves,
  onPracticeGame,
  onPracticeMovesConsumed,
  onExit,
}: OpeningLearnPanelProps) {
  // The Learn tab only ever passes a registry id; fall back to the
  // London if an unknown id arrives, so every hook below still runs.
  const content: LearnContent = useMemo(
    () => getLearnContent(openingId) ?? getLearnContent('london')!,
    [openingId],
  );
  const studentColour = content.colour;
  const opponentColour = studentColour === 'white' ? 'black' : 'white';
  const studentLabel = studentColour === 'white' ? 'White' : 'Black';
  const opponentLabel = opponentColour === 'white' ? 'White' : 'Black';
  const steps = useMemo(() => buildLearnSteps(content), [content]);
  const opening = useMemo(() => recommendedOpeningFor(content), [content]);
  const plan = useMemo(() => findOpeningPlan(content.planName), [content]);
  const tabiyaSans = useMemo(
    () =>
      opening
        ? parseSanLine(opening.firstMoves)
        : parseSanLine(content.tabiyaFirstMoves),
    [content, opening],
  );
  const tabiyaFen = useMemo(() => fenAfterSans(tabiyaSans) ?? STARTING_FEN, [tabiyaSans]);

  const [stepId, setStepIdState] = useState<string>(() => loadLearnStepIdFor(content.masteryKey, 'ideas'));
  const [mastery, setMastery] = useState<LearnMasteryMap>(() => loadLearnMasteryFor(content.masteryKey));
  /** Question ids answered wrong in this pass and not yet re-answered correctly. */
  const [wrongQueue, setWrongQueue] = useState<string[]>([]);

  const setStepId = useCallback((id: string) => {
    setStepIdState(id);
    saveLearnStepIdFor(content.masteryKey, id);
  }, [content]);

  // The revisit step exists only while something waits for a correct answer.
  const visibleSteps = useMemo((): LearnStep[] => {
    if (wrongQueue.length === 0) return steps;
    const practiceIdx = steps.findIndex((s) => s.kind === 'practice');
    const revisit: LearnStep = {
      id: 'revisit',
      kind: 'try',
      title: `Revisit — ${wrongQueue.length} position${wrongQueue.length === 1 ? '' : 's'} to fix`,
      subtitle: 'Your misses come back until you get them right',
    };
    const next = [...steps];
    next.splice(practiceIdx < 0 ? steps.length : practiceIdx, 0, revisit);
    return next;
  }, [steps, wrongQueue]);

  const stepIndex = Math.max(
    0,
    visibleSteps.findIndex((s) => s.id === stepId),
  );
  const step = visibleSteps[stepIndex] ?? visibleSteps[0];
  // If the saved step vanished (revisit cleared), fall back to the first step.
  useEffect(() => {
    if (!visibleSteps.some((s) => s.id === stepId)) setStepId('ideas');
  }, [visibleSteps, stepId, setStepId]);

  // The question on the board right now: the step's try, or the head
  // of the revisit queue.
  const currentTry = useMemo(() => {
    if (step.kind === 'try' && step.try) return step.try;
    if (step.id === 'revisit' && wrongQueue.length > 0) {
      const qid = wrongQueue[0];
      for (const s of steps) {
        if (s.try?.question.id === qid) return s.try;
      }
    }
    return null;
  }, [step, steps, wrongQueue]);
  const question: LearnQuestion | null = currentTry?.question ?? null;

  // Question state — resets whenever the question changes.
  const [phase, setPhase] = useState<'answering' | 'correct' | 'wrong' | 'revealed'>('answering');
  const [attemptsInPass, setAttemptsInPass] = useState(0);
  const [refutation, setRefutation] = useState<LearnRefutation | null>(null);
  const [checkingRefutation, setCheckingRefutation] = useState(false);
  const [refView, setRefView] = useState<{ kind: 'wrong' | 'right'; step: number } | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'correct' | 'wrong' | 'leak' | 'engine';
    title: string;
    detail?: string;
    arrow?: { startSquare: string; endSquare: string; color: string };
  } | null>(null);

  useEffect(() => {
    setPhase('answering');
    setAttemptsInPass(0);
    setRefutation(null);
    setCheckingRefutation(false);
    setRefView(null);
    setFeedback(null);
  }, [question?.id]);

  // Practice review (computed from a finished bot game) and own-games
  // review — declared here because the board display below reads them.
  const [practiceReview, setPracticeReview] = useState<PracticeReview | null>(null);
  const [practiceReviewProgress, setPracticeReviewProgress] = useState<string | null>(null);
  const [ownGames, setOwnGames] = useState<{
    status: 'idle' | 'loading' | 'ready' | 'error';
    games: OwnLearnGame[];
    error?: string;
  }>({ status: 'idle', games: [] });
  const [viewedGame, setViewedGame] = useState<OwnLearnGame | null>(null);

  // The SAN sequence on the board for this step, and the ply the
  // student plays at (null = read-only step-through).
  const displaySans = useMemo((): string[] => {
    if (step.kind === 'ideas') return step.setupSans ?? [];
    if (question) {
      if (phase === 'correct' || phase === 'revealed') {
        return [...question.positionSans, ...question.continuationSans];
      }
      return question.positionSans;
    }
    if (step.kind === 'practice' && practiceReview?.gameSans) return practiceReview.gameSans;
    if (step.kind === 'review' && viewedGame) return viewedGame.sans;
    return tabiyaSans;
  }, [step, question, phase, practiceReview, viewedGame, tabiyaSans]);
  const decisionPly = useMemo((): number | null => {
    if (!question) return null;
    if (phase === 'correct' || phase === 'revealed') return null;
    return question.positionSans.length;
  }, [question, phase]);

  const displayFens = useMemo(() => fensForSans(displaySans), [displaySans]);
  // Step-through position within the display line. Defaults to the
  // decision position on question steps, the end on ideas steps.
  const [boardPly, setBoardPly] = useState(0);
  useEffect(() => {
    if (step.kind === 'ideas') setBoardPly(displaySans.length);
    else if (question) setBoardPly(question.positionSans.length);
    else setBoardPly(displaySans.length);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step.id, question?.id, phase]);

  const decisionFen = useMemo(
    () => (question ? (fenAfterSans(question.positionSans) ?? STARTING_FEN) : STARTING_FEN),
    [question],
  );

  // Refutation step-through: the wrong line and the right line, each
  // replayed from the decision position so every step is legal.
  const refSteps = useMemo(() => {
    if (!refutation || !question) return null;
    const wrongSans = [
      refutation.wrongSan,
      ...(refutation.replySan ? [refutation.replySan] : []),
      ...refutation.pvSans,
    ];
    const rightSans = [
      question.answerSan,
      ...(refutation.correctReplySan ? [refutation.correctReplySan] : []),
    ];
    return {
      wrong: replaySteps(decisionFen, wrongSans),
      right: replaySteps(decisionFen, rightSans),
    };
  }, [refutation, question, decisionFen]);

  const refFen = useMemo(() => {
    if (!refView || !refSteps) return null;
    const stepsForKind = refSteps[refView.kind];
    if (refView.step === 0) return decisionFen;
    return stepsForKind[refView.step - 1]?.fenAfter ?? decisionFen;
  }, [refView, refSteps, decisionFen]);

  const boardFen = useMemo(() => {
    if (refFen) return refFen;
    if (!displayFens) return STARTING_FEN;
    return displayFens[Math.min(boardPly, displayFens.length - 1)] ?? STARTING_FEN;
  }, [refFen, displayFens, boardPly]);

  // --- Engine (own serial queue; the trainer is unmounted while Learn is open) ---
  const engineQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const queueEngineEval = useCallback(
    <T,>(fn: () => Promise<T>): Promise<T> => {
      const run = engineQueueRef.current.then(fn, fn);
      engineQueueRef.current = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    [],
  );

  // Live eval of the board position, from the student's perspective.
  // Debounced like the trainer.
  const [liveEval, setLiveEval] = useState<{ fen: string; scoreCp: number; mate: number | null } | null>(null);
  const [liveEvalLoading, setLiveEvalLoading] = useState(false);
  const liveEvalReqRef = useRef(0);
  useEffect(() => {
    const fen = boardFen;
    const req = ++liveEvalReqRef.current;
    setLiveEvalLoading(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await queueEngineEval(() =>
            getEngine().evaluatePosition(fen, LEARN_DEPTH),
          );
          if (liveEvalReqRef.current !== req) return;
          setLiveEval({ fen, ...playerPerspectiveEval(fen, res, studentColour) });
        } catch {
          // Keep the previous eval — it only displays when its FEN matches.
        } finally {
          if (liveEvalReqRef.current === req) setLiveEvalLoading(false);
        }
      })();
    }, 400);
    return () => window.clearTimeout(timer);
  }, [boardFen, getEngine, queueEngineEval, studentColour]);

  const liveEvalForBoard = liveEval && liveEval.fen === boardFen ? liveEval : null;

  // The bar shows White's share at the bottom: flip the student's
  // eval into White-perspective numbers, so the bar and the numeric
  // chip can never disagree about the position.
  const barEvalForBoard = liveEvalForBoard
    ? barEvalWhitePerspective(liveEvalForBoard, studentColour)
    : null;

  // --- Mastery: a question is mastered after LEARN_MASTERED_RUNS
  // consecutive correct first-try answers (same pattern as the
  // trainer's line mastery). A wrong answer resets the streak.
  const recordQuestionAttempt = useCallback(
    (qid: string, perfect: boolean) => {
      setMastery((prev) => {
        const existing = prev[qid] ?? {
          attempts: 0,
          perfectRuns: 0,
          consecutivePerfectRuns: 0,
          lastPracticed: 0,
        };
        const next: LearnMasteryMap = {
          ...prev,
          [qid]: {
            attempts: existing.attempts + 1,
            perfectRuns: existing.perfectRuns + (perfect ? 1 : 0),
            consecutivePerfectRuns: perfect
              ? (existing.consecutivePerfectRuns ?? 0) + 1
              : 0,
            lastPracticed: Date.now(),
          },
        };
        saveLearnMasteryFor(content.masteryKey, next);
        return next;
      });
    },
    [],
  );

  // --- Wrong-answer refutation: what actually punishes the move,
  // and what the right move keeps — the trainer's "Why is X bad?"
  // pattern, computed live at depth 12. Never invents a move: every
  // SAN is validated as legal in its position.
  const computeQuestionRefutation = useCallback(
    async (fenBefore: string, wrongSan: string, correctSan: string): Promise<LearnRefutation | null> => {
      try {
        const wrongChess = new Chess(fenBefore);
        if (!wrongChess.move(wrongSan)) return null;
        const wrongFen = wrongChess.fen();
        const wrongRes = await queueEngineEval(() =>
          getEngine().evaluatePosition(wrongFen, LEARN_DEPTH),
        );
        const replyUci = legalMoveUci(wrongFen, wrongRes.bestMoveUci);
        const replySan = replyUci ? sanFromUci(wrongFen, replyUci) : null;
        const pvSans = validatedPvSans(wrongFen, wrongRes.pvSan ?? [], 4);
        // Scores are side-to-move perspective: after the wrong move it
        // is the opponent's turn, so negate to the student's.
        const wrongScoreCp = -wrongRes.scoreCp;
        const wrongMate = wrongRes.mate !== null ? -wrongRes.mate : null;

        const correctChess = new Chess(fenBefore);
        if (!correctChess.move(correctSan)) return null;
        const correctFen = correctChess.fen();
        const correctRes = await queueEngineEval(() =>
          getEngine().evaluatePosition(correctFen, LEARN_DEPTH),
        );
        const correctReplyUci = legalMoveUci(correctFen, correctRes.bestMoveUci);
        const correctReplySan = correctReplyUci
          ? sanFromUci(correctFen, correctReplyUci)
          : null;
        return {
          wrongSan,
          replySan,
          scoreCp: wrongScoreCp,
          mate: wrongMate,
          pvSans,
          note: deriveRefutationNote(fenBefore, [wrongSan, ...pvSans], studentColour, wrongMate),
          correctScoreCp: -correctRes.scoreCp,
          correctMate: correctRes.mate !== null ? -correctRes.mate : null,
          correctReplySan,
        };
      } catch {
        return null;
      }
    },
    [getEngine, queueEngineEval, studentColour],
  );

  const markQuestionNeedsWork = useCallback((qid: string) => {
    setWrongQueue((prev) => (prev.includes(qid) ? prev : [...prev, qid]));
  }, []);

  const clearQuestionNeedsWork = useCallback((qid: string) => {
    setWrongQueue((prev) => prev.filter((id) => id !== qid));
  }, []);

  // --- Grade a move played on the board at a decision point ---
  const executeLearnDrop = useCallback(
    (sourceSquare: string, targetSquare: string, promotion: PromotionPiece): boolean => {
      if (!question || phase !== 'answering') return false;
      const board = new Chess(boardFen);
      let played;
      try {
        played = board.move({ from: sourceSquare, to: targetSquare, promotion });
      } catch {
        return false;
      }
      if (!played) return false;
      // Only the decision position accepts moves — a drop elsewhere
      // on the step-through is not a graded answer.
      if (boardFen !== decisionFen) return false;

      const accepted = question.acceptedSans?.find((a) => a.san === played.san);
      if (played.san === question.answerSan || accepted) {
        playMoveSoundForSan(played.san, 'best');
        const perfect = attemptsInPass === 0;
        recordQuestionAttempt(question.id, perfect);
        clearQuestionNeedsWork(question.id);
        setPhase('correct');
        setRefutation(null);
        setRefView(null);
        setBoardPly(question.positionSans.length + 1);
        setFeedback({
          kind: 'correct',
          title: `Correct — ${moveLabel(moveNumberForPly(question.positionSans.length + 1), studentColour, played.san)}`,
          detail:
            (accepted ? `${accepted.note} ` : '') +
            question.whyItWorks +
            ' Step through the continuation below to see how it plays out.',
          arrow: {
            startSquare: played.from,
            endSquare: played.to,
            color: '#16A34A',
          },
        });
        return true;
      }

      // Wrong move: do not advance. Show the refutation — what the
      // opponent plays to punish it — and make the student play the
      // right move
      // to move on. The question comes back until it is answered right.
      playChessSound('error');
      setAttemptsInPass((n) => n + 1);
      recordQuestionAttempt(question.id, false);
      markQuestionNeedsWork(question.id);
      setPhase('wrong');
      setCheckingRefutation(true);
      setFeedback({
        kind: 'wrong',
        title: `Not quite — you played ${played.san}`,
        detail: 'Stockfish is checking what that costs…',
      });
      void (async () => {
        const ref = await computeQuestionRefutation(decisionFen, played.san, question.answerSan);
        setCheckingRefutation(false);
        if (!ref) {
          setFeedback({
            kind: 'wrong',
            title: `Not quite — you played ${played.san}`,
            detail: `The answer here is ${moveLabel(moveNumberForPly(question.positionSans.length + 1), studentColour, question.answerSan)} — ${question.whyItWorks}`,
            arrow: undefined,
          });
          return;
        }
        setRefutation(ref);
        setFeedback({
          kind: 'leak',
          title: `That's not the idea — ${played.san} lets ${opponentLabel} punish you`,
          detail: ref.replySan
            ? `After it ${opponentLabel} plays ${moveLabel(moveNumberForPly(question.positionSans.length + 2), opponentColour, ref.replySan)} and you're at ${formatEngineScore(ref.scoreCp, ref.mate)}${ref.note ? ` — ${ref.note}` : ''} Play ${moveLabel(moveNumberForPly(question.positionSans.length + 1), studentColour, question.answerSan)} instead.`
            : `Play ${moveLabel(moveNumberForPly(question.positionSans.length + 1), studentColour, question.answerSan)} instead — Stockfish keeps you at ${formatEngineScore(ref.correctScoreCp, ref.correctMate)} after it.`,
        });
      })();
      return false;
    },
    [
      question,
      phase,
      boardFen,
      decisionFen,
      attemptsInPass,
      recordQuestionAttempt,
      clearQuestionNeedsWork,
      markQuestionNeedsWork,
      computeQuestionRefutation,
      studentColour,
    ],
  );

  const { requestPromotion, promotionPicker } = usePromotionPicker(
    useCallback(
      (from: string, to: string, piece: PromotionPiece) => {
        void executeLearnDrop(from, to, piece);
      },
      [executeLearnDrop],
    ),
  );

  const canPlayOnBoard =
    decisionPly !== null && boardPly === decisionPly && phase === 'answering' && !checkingRefutation;

  const handleLearnMove = useCallback(
    (sourceSquare: string, targetSquare: string | null): boolean => {
      if (!targetSquare || !canPlayOnBoard) return false;
      if (requestPromotion(boardFen, sourceSquare, targetSquare)) return false;
      return executeLearnDrop(sourceSquare, targetSquare, 'q');
    },
    [canPlayOnBoard, requestPromotion, boardFen, executeLearnDrop],
  );

  const { onSquareClick, onPieceDrop, squareStyles } = useClickToMove({
    fen: boardFen,
    enabled: canPlayOnBoard,
    turnColor: studentColour,
    onMove: (from, to) => handleLearnMove(from, to),
  });

  // "Show me the answer" — reveals the move, steps through the
  // continuation, and keeps the question on the revisit list: seeing
  // it is not the same as finding it.
  const handleShowAnswer = useCallback(() => {
    if (!question) return;
    recordQuestionAttempt(question.id, false);
    markQuestionNeedsWork(question.id);
    setPhase('revealed');
    setRefutation(null);
    setRefView(null);
    setBoardPly(question.positionSans.length + 1);
    setFeedback({
      kind: 'engine',
      title: `The answer is ${moveLabel(moveNumberForPly(question.positionSans.length + 1), studentColour, question.answerSan)}`,
      detail: `${question.whyItWorks} It will come back in the revisit step — finding it yourself is what makes it stick.`,
    });
  }, [question, recordQuestionAttempt, markQuestionNeedsWork, studentColour]);

  const learnArrows = useMemo(() => {
    const out: Array<{ startSquare: string; endSquare: string; color: string }> = [];
    if (refView && refSteps) {
      const stepsForKind = refSteps[refView.kind];
      const stepMove = stepsForKind[refView.step - 1];
      if (stepMove) {
        out.push({
          startSquare: stepMove.from,
          endSquare: stepMove.to,
          color: refView.kind === 'wrong' ? '#DC2626' : '#16A34A',
        });
      }
    } else if (feedback?.arrow) {
      out.push(feedback.arrow);
    }
    return out;
  }, [refView, refSteps, feedback?.arrow]);

  // --- Supervised practice: review the opening phase of a finished
  // bot game. Every student move in the first 24 plies is priced by
  // the engine (depth 12); a move ≥100cp worse than the engine's best
  // is a deviation with its cost. The idea checklist is mechanical
  // (did the opening's ideas happen?) and labelled as such.
  const computePracticeReview = useCallback(
    async (gameSans: string[]) => {
      const openingSans = gameSans.slice(0, OPENING_PHASE_PLIES);
      // The student's plies: even plies as White, odd plies as Black.
      const studentSans = openingSans.filter(
        (_, i) => (i % 2 === 0) === (studentColour === 'white'),
      );
      const ideas = content.checkIdeas(studentSans);
      if (openingSans.length < 4) {
        setPracticeReview({
          status: 'unavailable',
          note: 'The game ended after only a few moves — there is no opening to review yet. Play a longer game and come back.',
          ideas,
          deviations: [],
          evaluatedMoves: 0,
          plies: openingSans.length,
          gameSans: openingSans,
        });
        setPracticeReviewProgress(null);
        return;
      }
      const deviations: PracticeDeviation[] = [];
      let evaluated = 0;
      try {
        const chess = new Chess();
        for (let ply = 0; ply < openingSans.length; ply++) {
          const isStudentPly = (ply % 2 === 0) === (studentColour === 'white');
          if (!isStudentPly) {
            chess.move(openingSans[ply]);
            continue;
          }
          const fenBefore = chess.fen();
          const played = openingSans[ply];
          setPracticeReviewProgress(
            `Reviewing your opening… checking move ${Math.floor(ply / 2) + 1} of ${studentSans.length}`,
          );
          const res = await queueEngineEval(() =>
            getEngine().evaluatePosition(fenBefore, LEARN_DEPTH),
          );
          evaluated += 1;
          const bestUci = legalMoveUci(fenBefore, res.bestMoveUci);
          const bestSan = bestUci ? sanFromUci(fenBefore, bestUci) : null;
          if (bestSan && bestSan !== played) {
            const after = new Chess(fenBefore);
            after.move(played);
            const afterRes = await queueEngineEval(() =>
              getEngine().evaluatePosition(after.fen(), LEARN_DEPTH),
            );
            evaluated += 1;
            const dropCp =
              effectiveCp(res.scoreCp, res.mate) -
              effectiveCp(-afterRes.scoreCp, afterRes.mate !== null ? -afterRes.mate : null);
            if (dropCp >= DEVIATION_THRESHOLD_CP) {
              deviations.push({ ply: ply + 1, playedSan: played, bestSan, costCp: dropCp });
            }
          }
          chess.move(played);
        }
        deviations.sort((a, b) => b.costCp - a.costCp);
        setPracticeReview({
          status: 'ready',
          ideas,
          deviations,
          evaluatedMoves: evaluated,
          plies: openingSans.length,
          gameSans: openingSans,
        });
      } catch {
        setPracticeReview({
          status: 'unavailable',
          note: 'The engine could not finish the review. Your game is still on the board — step through it above.',
          ideas,
          deviations,
          evaluatedMoves: evaluated,
          plies: openingSans.length,
          gameSans: openingSans,
        });
      } finally {
        setPracticeReviewProgress(null);
      }
    },
    [content, getEngine, queueEngineEval, studentColour],
  );

  // A finished practice game arrives as a prop: jump to the practice
  // step and review it, then clear the parent's copy.
  const practiceSignatureRef = useRef<string | null>(null);
  useEffect(() => {
    if (!practiceMoves || practiceMoves.length === 0) return;
    const sig = practiceMoves.join(' ');
    if (practiceSignatureRef.current === sig) return;
    practiceSignatureRef.current = sig;
    setStepId('practice');
    setPracticeReviewProgress('Reviewing your opening…');
    void computePracticeReview(practiceMoves);
    onPracticeMovesConsumed();
  }, [practiceMoves, computePracticeReview, onPracticeMovesConsumed, setStepId]);

  // --- Review of the student's own games in this opening ---
  const loadOwnGames = useCallback(async () => {
    setOwnGames({ status: 'loading', games: [] });
    setViewedGame(null);
    try {
      // One search per term (the Slav also matches "Queen's Gambit
      // Declined"); ids merge below, newest-first by date after fetch.
      const nameIds: string[] = [];
      for (const term of content.ownGamesSearchTerms) {
        const res = await searchArchiveGames({ opening: term, sort: 'newest' }, 8);
        if (!res.ok) {
          setOwnGames({
            status: 'error',
            games: [],
            error: 'Your archive could not be searched right now. Check your connection and try again.',
          });
          return;
        }
        for (const id of res.data.games.map((g) => g.gameId).filter(Boolean)) {
          if (!nameIds.includes(id)) nameIds.push(id);
        }
        if (nameIds.length >= 8) break;
      }
      // London-only: games that reach the London by transposition carry
      // a different opening name — 1. d4 d5 2. Nf3 is the "Zukertort
      // Variation" on Chess.com — so the name search misses them. Search
      // that family too; the position matcher below decides which of
      // these are actually Londons, so nothing extra can sneak in.
      const transposedIds = new Set<string>();
      if (content.id === 'london') {
        const res = await searchArchiveGames({ opening: 'Zukertort', sort: 'newest' }, 8);
        if (!res.ok) {
          setOwnGames({
            status: 'error',
            games: [],
            error: 'Your archive could not be searched right now. Check your connection and try again.',
          });
          return;
        }
        for (const id of res.data.games.map((g) => g.gameId).filter(Boolean)) {
          if (!nameIds.includes(id)) transposedIds.add(id);
        }
      }
      const ids = [...nameIds, ...transposedIds];
      if (ids.length === 0) {
        setOwnGames({ status: 'ready', games: [] });
        return;
      }
      const fetched = await fetchGames(ids);
      if (!fetched.ok) {
        setOwnGames({
          status: 'error',
          games: [],
          error: `Your ${content.name} games were found, but their PGNs could not be loaded. Try again.`,
        });
        return;
      }
      const analysisById = new Map(fetched.data.analyses.map((a) => [a.gameId, a]));
      const games: OwnLearnGame[] = [];
      // Newest first across merged search terms (dates are ISO).
      const fetchedGames = [...fetched.data.games].sort((a, b) =>
        (b.date ?? '').localeCompare(a.date ?? ''),
      );
      for (const g of fetchedGames) {
        // The archive search matches the opening name, not the colour:
        // a game where you played the other colour is not your game
        // in this opening — only games as the student's colour count.
        if (g.playerColor !== content.colour || !g.pgn) continue;
        const sans = sansFromPgn(g.pgn).slice(0, OPENING_PHASE_PLIES);
        if (sans.length < 4) continue;
        // Name-search hits count as-is. Transposed candidates only count
        // when the position matcher says so (d4 + Bf4 by White's 3rd
        // move, no c4 first) — a Zukertort that never played Bf4, or a
        // Queen's Gambit that played Bf4 later, is not a London.
        if (!nameIds.includes(g.gameId) && !isLondonByPosition(sans)) continue;
        const studentSans = sans.filter(
          (_, i) => (i % 2 === 0) === (studentColour === 'white'),
        );
        games.push({
          gameId: g.gameId,
          opponent: g.opponent,
          opponentRating: g.opponentRating,
          result: g.result,
          date: g.date,
          sans,
          ideas: content.checkIdeas(studentSans),
          worstSlip: leakFromAnalysis(analysisById.get(g.gameId)),
        });
        if (games.length >= 5) break;
      }
      setOwnGames({ status: 'ready', games });
    } catch {
      setOwnGames({
        status: 'error',
        games: [],
        error: 'Your archive could not be searched right now. Check your connection and try again.',
      });
    }
  }, [content]);

  useEffect(() => {
    if (stepId === 'review' && ownGames.status === 'idle') void loadOwnGames();
  }, [stepId, ownGames.status, loadOwnGames]);

  // One engine eval for the fix at a game's worst early slip — run
  // only when the student asks for it, never speculatively.
  const handleShowGameFix = useCallback(
    async (game: OwnLearnGame) => {
      if (!game.worstSlip || game.fixComputing || game.fixSan !== undefined) return;
      setOwnGames((prev) => ({
        ...prev,
        games: prev.games.map((g) =>
          g.gameId === game.gameId ? { ...g, fixComputing: true } : g,
        ),
      }));
      setViewedGame((prev) =>
        prev && prev.gameId === game.gameId ? { ...prev, fixComputing: true } : prev,
      );
      try {
        const fens = fensForSans(game.sans);
        const fenBefore = fens?.[game.worstSlip.ply - 1] ?? null;
        if (!fenBefore) throw new Error('no fen');
        const res = await queueEngineEval(() =>
          getEngine().evaluatePosition(fenBefore, LEARN_DEPTH),
        );
        const bestUci = legalMoveUci(fenBefore, res.bestMoveUci);
        const bestSan = bestUci ? sanFromUci(fenBefore, bestUci) : null;
        // The score the fix keeps you at is the eval AFTER the fix,
        // not the eval of the position before it — one more search.
        let score: string | null = null;
        if (bestSan) {
          const after = new Chess(fenBefore);
          after.move(bestSan);
          const afterRes = await queueEngineEval(() =>
            getEngine().evaluatePosition(after.fen(), LEARN_DEPTH),
          );
          score = formatEngineScore(
            -afterRes.scoreCp,
            afterRes.mate !== null ? -afterRes.mate : null,
          );
        }
        setOwnGames((prev) => ({
          ...prev,
          games: prev.games.map((g) =>
            g.gameId === game.gameId
              ? { ...g, fixComputing: false, fixSan: bestSan, fixScore: score }
              : g,
          ),
        }));
        setViewedGame((prev) =>
          prev && prev.gameId === game.gameId
            ? { ...prev, fixComputing: false, fixSan: bestSan, fixScore: score }
            : prev,
        );
      } catch {
        setOwnGames((prev) => ({
          ...prev,
          games: prev.games.map((g) =>
            g.gameId === game.gameId ? { ...g, fixComputing: false, fixSan: null } : g,
          ),
        }));
        setViewedGame((prev) =>
          prev && prev.gameId === game.gameId ? { ...prev, fixComputing: false, fixSan: null } : prev,
        );
      }
    },
    [getEngine, queueEngineEval],
  );

  // --- Step navigation ---
  const goToStep = useCallback(
    (id: string) => {
      setRefView(null);
      setFeedback(null);
      setStepId(id);
    },
    [setStepId],
  );
  const nextStep = useCallback(() => {
    const idx = visibleSteps.findIndex((s) => s.id === stepId);
    const next = visibleSteps[Math.min(idx + 1, visibleSteps.length - 1)];
    if (next) goToStep(next.id);
  }, [visibleSteps, stepId, goToStep]);
  const prevStep = useCallback(() => {
    const idx = visibleSteps.findIndex((s) => s.id === stepId);
    const prev = visibleSteps[Math.max(idx - 1, 0)];
    if (prev) goToStep(prev.id);
  }, [visibleSteps, stepId, goToStep]);

  const questionAnswered = phase === 'correct' || phase === 'revealed';
  const nextBlocked =
    (step.kind === 'try' || step.id === 'revisit') && question && !questionAnswered;
  const masteredCount = steps
    .filter((s) => s.try)
    .map((s) => s.try!.question.id)
    .filter((qid) => learnQuestionMastered(mastery, qid)).length;
  const totalQuestions = steps.filter((s) => s.try).length;
  const needsWorkCount = steps
    .filter((s) => s.try)
    .map((s) => s.try!.question.id)
    .filter((qid) => (mastery[qid]?.attempts ?? 0) > 0 && !learnQuestionMastered(mastery, qid))
    .length;

  // --- Render ---
  const formatSansLine = (sans: string[]): string => {
    const out: string[] = [];
    for (let i = 0; i < sans.length; i += 2) {
      const n = i / 2 + 1;
      out.push(`${n}. ${sans[i]}${sans[i + 1] ? ` ${sans[i + 1]}` : ''}`);
    }
    return out.join(' ');
  };

  const stepStatus = (s: LearnStep): 'done' | 'needs-work' | 'todo' => {
    if (s.kind === 'ideas') return stepIndex > 0 ? 'done' : 'todo';
    if (s.kind === 'try' && s.try) {
      const qid = s.try.question.id;
      if (learnQuestionMastered(mastery, qid)) return 'done';
      if ((mastery[qid]?.attempts ?? 0) > 0) return 'needs-work';
      if (phase === 'correct' || phase === 'revealed') {
        if (question?.id === qid) return 'done';
      }
      return 'todo';
    }
    if (s.id === 'revisit') return wrongQueue.length === 0 ? 'done' : 'needs-work';
    if (s.kind === 'practice') return practiceReview?.status === 'ready' ? 'done' : 'todo';
    if (s.kind === 'review') return ownGames.status === 'ready' ? 'done' : 'todo';
    return 'todo';
  };

  const firstNeedsWorkStep = steps.find(
    (s) =>
      s.try &&
      (mastery[s.try.question.id]?.attempts ?? 0) > 0 &&
      !learnQuestionMastered(mastery, s.try.question.id),
  );

  const boardLabel = useMemo(() => {
    if (refView && refSteps) {
      const stepsForKind = refSteps[refView.kind];
      if (refView.step === 0) return 'Starting from the decision position';
      const m = stepsForKind[refView.step - 1];
      return m
        ? `${refView.kind === 'wrong' ? 'Your move' : 'The fix'} — step ${refView.step} of ${stepsForKind.length}: ${m.san} played`
        : '';
    }
    if (boardPly === 0) return 'Starting position';
    const san = displaySans[boardPly - 1];
    if (!san) return '';
    const color: 'white' | 'black' = boardPly % 2 === 1 ? 'white' : 'black';
    return `After ${moveLabel(moveNumberForPly(boardPly), color, san)}`;
  }, [refView, refSteps, boardPly, displaySans]);

  const maxBoardPly = refView && refSteps ? refSteps[refView.kind].length : displaySans.length;

  const handleTryAgain = useCallback(() => {
    setRefView(null);
    setRefutation(null);
    setFeedback(null);
    setPhase('answering');
    if (question) setBoardPly(question.positionSans.length);
  }, [question]);

  return (
    <div className="space-y-5">
      {promotionPicker}
      {/* Header + step list */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-2">
              <GraduationCap size={16} />
              Learn the {content.name}
            </h3>
            <p className="text-xs text-[#5C6470] mt-0.5">
              Ideas first, then the opponent&apos;s tries, then practice — one idea at a
              time. {masteredCount} of {totalQuestions} positions mastered
              {needsWorkCount > 0 ? ` · ${needsWorkCount} to revisit` : ''}.
            </p>
          </div>
          <button
            type="button"
            onClick={onExit}
            className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
          >
            <ArrowLeft size={13} />
            Back to Learn
          </button>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {visibleSteps.map((s, i) => {
            const status = stepStatus(s);
            const active = s.id === step.id;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => goToStep(s.id)}
                aria-current={active}
                className={`h-8 px-2.5 inline-flex items-center gap-1.5 rounded-lg border text-xs font-medium cursor-pointer ${
                  active
                    ? 'border-[#14171A] bg-[#14171A] text-white'
                    : status === 'done'
                      ? 'border-[#BBF7D0] bg-[#F0FDF4] text-[#14532D] hover:bg-[#DCFCE7]'
                      : status === 'needs-work'
                        ? 'border-[#FDE68A] bg-[#FFFBEB] text-[#92400E] hover:bg-[#FEF3C7]'
                        : 'border-[#D1D5DB] bg-white text-[#14171A] hover:bg-[#F3F4F6]'
                }`}
              >
                <span className="tabular-nums">{i + 1}</span>
                {status === 'done' ? (
                  <CheckCircle2 size={12} />
                ) : status === 'needs-work' ? (
                  <RefreshCw size={12} />
                ) : null}
                {s.title}
              </button>
            );
          })}
        </div>
        {step.id === 'ideas' && firstNeedsWorkStep && (
          <div className="rounded-lg bg-[#FFFBEB] border border-[#FDE68A] px-3.5 py-2.5 text-xs text-[#92400E] flex flex-wrap items-center justify-between gap-2">
            <span>
              You have {needsWorkCount} position{needsWorkCount === 1 ? '' : 's'} to revisit
              from last time — they come back until you get them right.
            </span>
            <button
              type="button"
              onClick={() => goToStep(firstNeedsWorkStep.id)}
              className="h-7 px-2.5 rounded-lg bg-[#14171A] text-white font-semibold hover:bg-[#2A2F36] cursor-pointer"
            >
              Jump to the first one
            </button>
          </div>
        )}
      </section>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left: board */}
        <section className="lg:col-span-7 bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-[#14171A]">{step.title}</h3>
              <p className="text-xs text-[#5C6470] mt-0.5">{step.subtitle}</p>
            </div>
            <span className="text-xs font-medium text-[#14171A] tabular-nums">
              Step {stepIndex + 1} of {visibleSteps.length}
              {' · '}
              {liveEvalForBoard
                ? `Eval ${formatEngineScore(liveEvalForBoard.scoreCp, liveEvalForBoard.mate)}`
                : liveEvalLoading
                  ? 'evaluating…'
                  : '—'}
            </span>
          </div>

          <div className="w-full max-w-[440px] mx-auto flex items-stretch gap-2">
            <div className="w-5 sm:w-6 shrink-0">
              <EvalBar
                orientation="vertical"
                scoreWhiteCp={barEvalForBoard ? barEvalForBoard.scoreWhiteCp : null}
                mateWhite={barEvalForBoard ? barEvalForBoard.mateWhite : null}
                loading={liveEvalLoading && !liveEvalForBoard}
                whiteAtBottom
                title={
                  liveEvalForBoard
                    ? `Stockfish eval (depth 12): ${formatEngineScore(liveEvalForBoard.scoreCp, liveEvalForBoard.mate)} from ${studentLabel}'s perspective`
                    : liveEvalLoading
                      ? 'Stockfish eval — evaluating…'
                      : 'Stockfish eval — no eval yet'
                }
              />
            </div>
            <div className="flex-1 min-w-0 aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
              <Chessboard
                options={{
                  id: 'opening-learn-board',
                  position: boardFen,
                  boardOrientation: studentColour,
                  allowDragging: canPlayOnBoard,
                  onSquareClick,
                  onPieceDrop,
                  squareStyles,
                  arrows: learnArrows,
                  darkSquareStyle: { backgroundColor: '#739552' },
                  lightSquareStyle: { backgroundColor: '#EBECD0' },
                  showNotation: true,
                  animationDurationInMs: 180,
                }}
              />
            </div>
          </div>

          {/* Board step-through */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-medium text-[#14171A]">{boardLabel}</div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={boardPly === 0 && !refView}
                onClick={() => {
                  if (refView) {
                    setRefView((v) => (v ? { ...v, step: Math.max(0, v.step - 1) } : v));
                  } else {
                    setBoardPly((p) => Math.max(0, p - 1));
                  }
                }}
                className="h-8 px-3 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] disabled:opacity-45 cursor-pointer"
              >
                ← Prev
              </button>
              <button
                type="button"
                disabled={refView ? refView.step >= maxBoardPly : boardPly >= displaySans.length}
                onClick={() => {
                  if (refView) {
                    setRefView((v) =>
                      v ? { ...v, step: Math.min(maxBoardPly, v.step + 1) } : v,
                    );
                  } else {
                    setBoardPly((p) => Math.min(displaySans.length, p + 1));
                  }
                }}
                className="h-8 px-3 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] disabled:opacity-45 cursor-pointer"
              >
                Next →
              </button>
              {refView && (
                <button
                  type="button"
                  onClick={() => {
                    setRefView(null);
                    if (question) setBoardPly(question.positionSans.length);
                  }}
                  className="h-8 px-3.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
                >
                  Back to the position
                </button>
              )}
            </div>
          </div>

          {/* Question feedback */}
          {feedback && (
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
              <div className="min-w-0">
                <div className="font-semibold">{feedback.title}</div>
                {feedback.detail && <div className="mt-0.5 opacity-90">{feedback.detail}</div>}
                {phase === 'wrong' && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={handleTryAgain}
                      disabled={checkingRefutation}
                      className="h-7 px-2.5 rounded-lg bg-[#14171A] text-white font-semibold hover:bg-[#2A2F36] disabled:opacity-45 cursor-pointer"
                    >
                      {checkingRefutation ? 'Checking…' : 'Try again'}
                    </button>
                    <button
                      type="button"
                      onClick={handleShowAnswer}
                      className="h-7 px-2.5 rounded-lg border border-[#D1D5DB] bg-white text-[#14171A] font-medium hover:bg-[#F3F4F6] cursor-pointer"
                    >
                      Show me the answer
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Why your move is bad — the trainer's why-panel pattern:
              your move + the punishing reply, next to the fix. Both
              step-through-able on the board. Nothing invented: every
              move comes from the on-device engine. */}
          {phase === 'wrong' && refutation && question && (
            <div className="rounded-lg bg-[#FFFBEB] border border-[#FDE68A] px-3.5 py-3 text-xs text-[#92400E] space-y-2">
              <div className="font-semibold text-[#78350F]">
                Why is{' '}
                {moveLabel(
                  moveNumberForPly(question.positionSans.length + 1),
                  studentColour,
                  refutation.wrongSan,
                )}{' '}
                bad?
              </div>
              <p className="leading-relaxed">
                Your{' '}
                {moveLabel(
                  moveNumberForPly(question.positionSans.length + 1),
                  studentColour,
                  refutation.wrongSan,
                )}{' '}
                lets {opponentLabel} play{' '}
                {refutation.replySan
                  ? moveLabel(
                      moveNumberForPly(question.positionSans.length + 2),
                      opponentColour,
                      refutation.replySan,
                    )
                  : 'their best reply'}
                ! — the eval falls to {formatEngineScore(refutation.scoreCp, refutation.mate)}.
                {refutation.note ? ` ${refutation.note}` : ''}
              </p>
              <p className="leading-relaxed">
                The fix{' '}
                {moveLabel(
                  moveNumberForPly(question.positionSans.length + 1),
                  studentColour,
                  question.answerSan,
                )}{' '}
                keeps you at {formatEngineScore(refutation.correctScoreCp, refutation.correctMate)}{' '}
                against {opponentLabel}&apos;s best{' '}
                {refutation.correctReplySan
                  ? moveLabel(
                      moveNumberForPly(question.positionSans.length + 2),
                      opponentColour,
                      refutation.correctReplySan,
                    )
                  : 'reply'}
                .
              </p>
              <p className="font-mono text-[11px] text-[#78350F] leading-relaxed">
                Your line:{' '}
                {formatContinuationSans(
                  moveNumberForPly(question.positionSans.length + 1),
                  studentColour,
                  [refutation.wrongSan, ...(refutation.replySan ? [refutation.replySan] : []), ...refutation.pvSans],
                )}
              </p>
              <p className="font-mono text-[11px] text-[#78350F] leading-relaxed">
                The fix:{' '}
                {formatContinuationSans(
                  moveNumberForPly(question.positionSans.length + 1),
                  studentColour,
                  [question.answerSan, ...(refutation.correctReplySan ? [refutation.correctReplySan] : [])],
                )}
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setRefView({ kind: 'wrong', step: 0 })}
                  className="h-7 px-2.5 rounded-lg border border-[#D1D5DB] bg-white text-[#78350F] font-medium hover:bg-[#FEF3C7] cursor-pointer"
                >
                  Step through your move
                </button>
                <button
                  type="button"
                  onClick={() => setRefView({ kind: 'right', step: 0 })}
                  className="h-7 px-2.5 rounded-lg border border-[#D1D5DB] bg-white text-[#78350F] font-medium hover:bg-[#FEF3C7] cursor-pointer"
                >
                  Step through the fix
                </button>
              </div>
            </div>
          )}
        </section>

        {/* Right: the lesson */}
        <section className="lg:col-span-5 bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5 space-y-4">
          {step.kind === 'ideas' && (
            <>
              {opening && (
                <div className="rounded-lg bg-[#F0F9FF] border border-[#BAE6FD] px-3.5 py-3 text-xs text-[#0C4A6E] space-y-1.5">
                  <div className="font-semibold text-[#082F49]">Why this opening</div>
                  <p className="leading-relaxed">{opening.why}</p>
                  <p className="font-mono text-[11px] text-[#075985]">
                    Main line: {opening.mainLine}
                  </p>
                  <p className="text-[11px] leading-relaxed">Practice: {opening.drill}</p>
                </div>
              )}
              {plan && (
                <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] p-3.5 text-xs space-y-1.5">
                  <div className="font-semibold text-[#14171A]">{plan.label} — Plan</div>
                  <p className="text-[#374151] leading-relaxed">{plan.corePlan}</p>
                  <div className="text-[11px] text-[#5C6470]">
                    <strong className="text-[#14171A]">Key squares:</strong>{' '}
                    <span className="font-mono">{plan.keySquares}</span> ·{' '}
                    <strong className="text-[#14171A]">Breaks:</strong> {plan.pawnBreaks}
                  </div>
                  <p className="text-[11px] text-[#5C6470]">
                    <strong className="text-[#14171A]">Watch out:</strong> {plan.trapToAvoid}
                  </p>
                </div>
              )}
              <div>
                <p className="text-xs font-semibold text-[#14171A]">The setup — one idea at a time</p>
                <ol className="mt-2 space-y-1.5">
                  {(step.keyPoints ?? []).map((point, i) => (
                    <li key={i} className="flex gap-2 text-xs text-[#374151] leading-relaxed">
                      <span className="shrink-0 w-4 h-4 rounded-full bg-[#14171A] text-white text-[10px] font-semibold inline-flex items-center justify-center mt-0.5">
                        {i + 1}
                      </span>
                      {point}
                    </li>
                  ))}
                </ol>
              </div>
              <p className="font-mono text-[11px] text-[#5C6470] leading-relaxed">
                The setup: {step.setupSans ? formatSansLine(step.setupSans) : ''}
              </p>
              <p className="text-xs text-[#5C6470] leading-relaxed">
                Step through the setup on the board — every piece lands on the square
                above. When you can say why each move is played, move on.
              </p>
            </>
          )}

          {(step.kind === 'try' || step.id === 'revisit') && currentTry && question && (
            <>
              {step.id === 'revisit' && (
                <p className="rounded-lg bg-[#FFFBEB] border border-[#FDE68A] px-3 py-2 text-xs text-[#92400E]">
                  Revisit — {wrongQueue.length} position{wrongQueue.length === 1 ? '' : 's'}{' '}
                  left to fix. Get this one right and it leaves the list.
                </p>
              )}
              <p className="text-xs text-[#374151] leading-relaxed">{currentTry.lesson}</p>
              <div className="rounded-lg bg-[#FFFBEB] border border-[#FDE68A] px-3.5 py-3 text-xs text-[#92400E] space-y-1.5">
                <div className="font-semibold text-[#78350F]">What {opponentLabel} is threatening</div>
                <p className="leading-relaxed">{question.threat}</p>
              </div>
              <div className="rounded-lg bg-[#F0F9FF] border border-[#BAE6FD] px-3.5 py-3 text-xs text-[#0C4A6E]">
                <div className="font-semibold text-[#082F49]">Your move — find it on the board</div>
                <p className="mt-1 leading-relaxed">{question.prompt}</p>
              </div>
              {phase === 'answering' && boardPly !== question.positionSans.length && (
                <p className="text-xs text-[#5C6470]">
                  Step forward to the decision position to play your move.
                </p>
              )}
              {phase === 'answering' && (
                <button
                  type="button"
                  onClick={handleShowAnswer}
                  className="h-8 px-3 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
                >
                  Show me the answer
                </button>
              )}
              {(phase === 'correct' || phase === 'revealed') && (
                <div className="rounded-lg bg-[#F0FDF4] border border-[#BBF7D0] px-3.5 py-3 text-xs text-[#14532D] space-y-1.5">
                  <div className="font-semibold">Why it works</div>
                  <p className="leading-relaxed">{question.whyItWorks}</p>
                  <p className="font-mono text-[11px] leading-relaxed">
                    Continuation: {formatSansLine(question.continuationSans)}
                  </p>
                  <p className="text-[11px] opacity-90">
                    {learnQuestionMastered(mastery, question.id)
                      ? 'Mastered — two clean first-try answers in a row.'
                      : `Clean first-try answers: ${mastery[question.id]?.consecutivePerfectRuns ?? 0} of ${LEARN_MASTERED_RUNS} to master this position.`}
                  </p>
                </div>
              )}
            </>
          )}

          {step.kind === 'practice' && (
            <>
              <p className="text-xs text-[#374151] leading-relaxed">
                Start a game from the {content.name} tabiya (
                <span className="font-mono">{opening?.firstMoves ?? content.tabiyaFirstMoves}</span>)
                against the bot, playing {studentLabel}. Play the setup you just learned — the
                same squares, the same ideas. When the game ends, come back here and
                your coach will go through your first 12 moves: which ideas you
                followed, and what any deviation cost.
              </p>
              {!practiceReview && !practiceReviewProgress && (
                <button
                  type="button"
                  onClick={onPracticeGame}
                  className="h-9 px-4 inline-flex items-center gap-2 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
                >
                  <Bot size={14} />
                  Play a practice game vs the bot
                </button>
              )}
              {practiceReviewProgress && (
                <p className="text-xs text-[#5C6470] flex items-center gap-2">
                  <Loader2 size={13} className="animate-spin" />
                  {practiceReviewProgress}
                </p>
              )}
              {practiceReview?.status === 'ready' && (
                <div className="space-y-3">
                  <div>
                    <p className="text-xs font-semibold text-[#14171A]">
                      Your opening phase — {practiceReview.plies} plies reviewed
                    </p>
                    <ul className="mt-2 space-y-1">
                      {practiceReview.ideas.map((idea) => (
                        <li key={idea.id} className="flex gap-2 text-xs text-[#374151]">
                          {idea.done ? (
                            <CheckCircle2 size={14} className="shrink-0 mt-0.5 text-[#15803D]" />
                          ) : (
                            <XCircle size={14} className="shrink-0 mt-0.5 text-[#DC2626]" />
                          )}
                          {idea.label}
                        </li>
                      ))}
                    </ul>
                  </div>
                  {practiceReview.deviations.length === 0 ? (
                    <p className="rounded-lg bg-[#F0FDF4] border border-[#BBF7D0] px-3.5 py-2.5 text-xs text-[#14532D]">
                      Clean — no opening move lost a pawn or more by the engine. Your
                      opening phase followed the ideas.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      <p className="text-xs font-semibold text-[#14171A]">
                        What the deviations cost
                      </p>
                      {practiceReview.deviations.slice(0, 3).map((d) => (
                        <p
                          key={d.ply}
                          className="rounded-lg bg-[#FFFBEB] border border-[#FDE68A] px-3 py-2 text-xs text-[#92400E] leading-relaxed"
                        >
                          {moveLabel(moveNumberForPly(d.ply), studentColour, d.playedSan)} cost{' '}
                          {(d.costCp / 100).toFixed(2)} pawns — Stockfish prefers{' '}
                          {moveLabel(moveNumberForPly(d.ply), studentColour, d.bestSan)}.
                        </p>
                      ))}
                      {practiceReview.deviations.length > 3 && (
                        <p className="text-[11px] text-[#5C6470]">
                          …and {practiceReview.deviations.length - 3} more deviation
                          {practiceReview.deviations.length - 3 === 1 ? '' : 's'} in the
                          opening phase.
                        </p>
                      )}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={onPracticeGame}
                    className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
                  >
                    <Bot size={12} />
                    Play another practice game
                  </button>
                </div>
              )}
              {practiceReview?.status === 'unavailable' && (
                <div className="rounded-lg bg-[#FEF2F2] border border-[#FECACA] px-3.5 py-2.5 text-xs text-[#7F1D1D] space-y-2">
                  <p>{practiceReview.note}</p>
                  <button
                    type="button"
                    onClick={onPracticeGame}
                    className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
                  >
                    <Bot size={12} />
                    Play a practice game
                  </button>
                </div>
              )}
            </>
          )}

          {step.kind === 'review' && (
            <>
              {ownGames.status === 'loading' && (
                <p className="text-xs text-[#5C6470] flex items-center gap-2">
                  <Loader2 size={13} className="animate-spin" />
                  Searching your archive for {content.name} games…
                </p>
              )}
              {ownGames.status === 'error' && (
                <div className="rounded-lg bg-[#FEF2F2] border border-[#FECACA] px-3.5 py-2.5 text-xs text-[#7F1D1D] space-y-2">
                  <p>{ownGames.error}</p>
                  <button
                    type="button"
                    onClick={() => void loadOwnGames()}
                    className="h-8 px-3 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
                  >
                    Try again
                  </button>
                </div>
              )}
              {ownGames.status === 'ready' && ownGames.games.length === 0 && (
                <div className="space-y-2">
                  <p className="text-xs text-[#374151] leading-relaxed">
                    You have not played the {content.name} as {studentLabel} in your archive yet — so
                    there is nothing to review. That is the starting point, not a
                    problem: the model lines above are your reference until your own
                    games exist.
                  </p>
                  <p className="text-xs text-[#5C6470] leading-relaxed">
                    {opening?.nextStep ?? `Play 5 rapid games in the ${content.name} this week.`}
                  </p>
                </div>
              )}
              {ownGames.status === 'ready' && ownGames.games.length > 0 && (
                <div className="space-y-3">
                  <p className="text-xs text-[#5C6470] leading-relaxed">
                    Your most recent {content.name} games as {studentLabel} — what you followed, and
                    where you slipped in the first 24 plies. Tap one to step through
                    its opening on the board.
                  </p>
                  {ownGames.games.map((g) => {
                    const selected = viewedGame?.gameId === g.gameId;
                    const followed = g.ideas.filter((i) => i.done).length;
                    return (
                      <div
                        key={g.gameId}
                        className={`rounded-lg border px-3.5 py-3 text-xs space-y-2 ${
                          selected
                            ? 'border-[#14171A] bg-[#FAF9F7]'
                            : 'border-[#E5E5E0] bg-white'
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-[#14171A]">
                            vs {g.opponent} ({g.opponentRating})
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                              g.result === 'win'
                                ? 'bg-[#DCFCE7] text-[#14532D]'
                                : g.result === 'loss'
                                  ? 'bg-[#FEE2E2] text-[#7F1D1D]'
                                  : 'bg-[#F1F1ED] text-[#5C6470]'
                            }`}
                          >
                            {g.result === 'win' ? 'Win' : g.result === 'loss' ? 'Loss' : 'Draw'} ·{' '}
                            {g.date}
                          </span>
                        </div>
                        <p className="text-[#5C6470]">
                          Ideas followed: {followed} of {g.ideas.length}
                          {' — '}
                          {g.ideas
                            .filter((i) => !i.done)
                            .map((i) => i.label)
                            .join('; ') || 'all of them'}
                          {g.ideas.some((i) => !i.done) ? ' missed' : ''}
                        </p>
                        {g.worstSlip ? (
                          <div className="space-y-1.5">
                            <p className="text-[#92400E] leading-relaxed">
                              Biggest early slip:{' '}
                              {moveLabel(g.worstSlip.moveNumber, studentColour, g.worstSlip.san)}{' '}
                              cost {(g.worstSlip.evalDropCp / 100).toFixed(2)} pawns.
                            </p>
                            {g.fixSan === undefined && !g.fixComputing && (
                              <button
                                type="button"
                                onClick={() => void handleShowGameFix(g)}
                                className="h-7 px-2.5 rounded-lg border border-[#D1D5DB] bg-white text-[#14171A] font-medium hover:bg-[#F3F4F6] cursor-pointer"
                              >
                                Show the fix
                              </button>
                            )}
                            {g.fixComputing && (
                              <p className="text-[#5C6470] flex items-center gap-1.5">
                                <Loader2 size={12} className="animate-spin" />
                                Checking the fix…
                              </p>
                            )}
                            {g.fixSan && (
                              <p className="text-[#14532D] leading-relaxed">
                                Play{' '}
                                {moveLabel(g.worstSlip.moveNumber, studentColour, g.fixSan)}{' '}
                                instead
                                {g.fixScore ? ` — Stockfish keeps you at ${g.fixScore}` : ''}.
                              </p>
                            )}
                            {g.fixSan === null && (
                              <p className="text-[#5C6470]">
                                The engine could not find a fix for this one.
                              </p>
                            )}
                          </div>
                        ) : (
                          <p className="text-[#14532D]">
                            No early slip in the first 24 plies — the opening held up.
                          </p>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setViewedGame(g);
                            setBoardPly(0);
                          }}
                          className="h-7 px-2.5 rounded-lg border border-[#D1D5DB] bg-white text-[#14171A] font-medium hover:bg-[#F3F4F6] cursor-pointer"
                        >
                          {selected ? 'On the board — step through below' : 'View on board'}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}

          {/* Step navigation */}
          <div className="flex items-center justify-between gap-2 border-t border-[#EFEFEA] pt-3">
            <button
              type="button"
              onClick={prevStep}
              disabled={stepIndex === 0}
              className="h-8 px-3 inline-flex items-center gap-1 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] disabled:opacity-45 cursor-pointer"
            >
              <ChevronLeft size={13} />
              Previous
            </button>
            {nextBlocked ? (
              <p className="text-[11px] text-[#5C6470] text-center">
                Find the move on the board first — or ask to see the answer.
              </p>
            ) : (
              <span />
            )}
            <button
              type="button"
              onClick={nextStep}
              disabled={nextBlocked || stepIndex >= visibleSteps.length - 1}
              className="h-8 px-3.5 inline-flex items-center gap-1 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] disabled:opacity-45 cursor-pointer"
            >
              {stepIndex >= visibleSteps.length - 1 ? 'Finish' : 'Next'}
              <ChevronRight size={13} />
            </button>
          </div>
          {step.id === 'ideas' && (
            <p className="text-[11px] text-[#5C6470] leading-relaxed flex items-start gap-1.5">
              <BookOpen size={12} className="shrink-0 mt-0.5" />
              A coach teaches one idea at a time. The steps run in order — setup,
              then each of {opponentLabel}&apos;s tries, then practice, then your own games —
              and a position you miss comes back until you get it right.
            </p>
          )}
        </section>
      </div>
    </div>
  );
}
