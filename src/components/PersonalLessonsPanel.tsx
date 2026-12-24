/**
 * PersonalLessonsPanel.tsx — Tranche 2: lessons built from the user's own games.
 *
 * Each lesson is one of the user's own frequent leaks (see
 * personalLessons.ts): a concept, 3–4 positions from the user's own games,
 * then a test on those same positions. The user must play the best move —
 * the same checklist-against-actual-moves pattern as the endgame
 * technique-check, applied to thinking errors instead of endgames.
 *
 * Completion is recorded once per lesson fingerprint in the training log
 * (so the weekly check-in sees it) and in localStorage, so a changed
 * lesson (new examples) is not already marked done.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import {
  BookOpen,
  CheckCircle2,
  ChevronRight,
  HelpCircle,
  RotateCcw,
  Trophy,
  XCircle,
} from 'lucide-react';
import type { EvaluatedMove } from '../types/chess.ts';
import {
  buildPersonalLessons,
  lessonFingerprint,
  type PersonalLesson,
} from '../services/personalLessons.ts';
import { recordTrainingActivity } from '../services/weeklyCheckIn.ts';
import { useBoardTheme } from '../utils/boardTheme.ts';
import { playChessSound, playMoveSoundForSan } from '../utils/soundEffects.ts';
import { usePromotionPicker } from './PromotionPicker.tsx';
import type { PromotionPiece } from '../utils/promotion.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';

const COMPLETED_STORAGE_KEY = 'chess_coach_personal_lessons_done_v1';

function loadCompleted(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(COMPLETED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, boolean>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveCompleted(map: Record<string, boolean>): void {
  try {
    window.localStorage.setItem(COMPLETED_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function sideToMove(fen: string): 'white' | 'black' {
  try {
    return new Chess(fen).turn() === 'w' ? 'white' : 'black';
  } catch {
    return 'white';
  }
}

function formatDropCp(drop: number): string {
  return `-${(drop / 100).toFixed(1)}`;
}

export function PersonalLessonsPanel({ moves }: { moves: EvaluatedMove[] }) {
  const [boardTheme] = useBoardTheme();
  const lessons = useMemo(() => buildPersonalLessons(moves), [moves]);
  const [completed, setCompleted] = useState<Record<string, boolean>>(() => loadCompleted());
  const [lessonIdx, setLessonIdx] = useState(0);
  const [phase, setPhase] = useState<'learn' | 'test'>('learn');
  const [exampleIdx, setExampleIdx] = useState(0);
  const [testIdx, setTestIdx] = useState(0);
  const [showHint, setShowHint] = useState(false);
  const [feedback, setFeedback] = useState<{
    ok: boolean;
    title: string;
    detail?: string;
    fenAfter?: string;
    arrow?: { startSquare: string; endSquare: string; color: string };
  } | null>(null);
  const [testPassed, setTestPassed] = useState(0);

  const lesson: PersonalLesson | undefined = lessons[lessonIdx];
  const example = lesson?.examples[exampleIdx];
  const testItem = lesson?.examples[testIdx];
  const isDone = lesson ? Boolean(completed[lessonFingerprint(lesson)]) : false;
  const displayFen =
    phase === 'test' && feedback?.ok && feedback.fenAfter
      ? feedback.fenAfter
      : phase === 'test'
        ? (testItem?.fenBefore ?? '')
        : (example?.fenBefore ?? '');

  const selectLesson = useCallback((idx: number) => {
    setLessonIdx(idx);
    setPhase('learn');
    setExampleIdx(0);
    setTestIdx(0);
    setShowHint(false);
    setFeedback(null);
    setTestPassed(0);
  }, []);

  const markDone = useCallback((fingerprint: string) => {
    setCompleted((prev) => {
      if (prev[fingerprint]) return prev;
      const next = { ...prev, [fingerprint]: true };
      saveCompleted(next);
      return next;
    });
  }, []);

  const startTest = useCallback(() => {
    setPhase('test');
    setTestIdx(0);
    setShowHint(false);
    setFeedback(null);
    setTestPassed(0);
  }, []);

  const executeTestDrop = useCallback(
    (sourceSquare: string, targetSquare: string, promotion: PromotionPiece): boolean => {
      if (!lesson || !testItem || feedback?.ok) return false;
      const chess = new Chess(testItem.fenBefore);
      let moved;
      try {
        moved = chess.move({ from: sourceSquare, to: targetSquare, promotion });
      } catch {
        return false;
      }
      if (!moved) return false;

      if (moved.san === testItem.bestMoveSan) {
        playMoveSoundForSan(moved.san, 'brilliant');
        setShowHint(false);
        const passed = testPassed + 1;
        setTestPassed(passed);
        setFeedback({
          ok: true,
          title: `Correct — ${moved.san}`,
          detail:
            testIdx + 1 >= lesson.examples.length
              ? `Lesson complete. ${lesson.rule}`
              : undefined,
          fenAfter: chess.fen(),
          arrow: { startSquare: moved.from, endSquare: moved.to, color: '#16A34A' },
        });
        if (testIdx + 1 >= lesson.examples.length) {
          const fingerprint = lessonFingerprint(lesson);
          if (!completed[fingerprint]) void recordTrainingActivity('lessons');
          markDone(fingerprint);
        }
        return true;
      }

      playChessSound('error');
      setFeedback({
        ok: false,
        title: `${moved.san} isn't the best move — try again!`,
        detail: lesson.rule,
        arrow: { startSquare: moved.from, endSquare: moved.to, color: '#DC2626' },
      });
      return false;
    },
    [completed, feedback?.ok, lesson, markDone, testIdx, testItem, testPassed],
  );

  const { requestPromotion, promotionPicker } = usePromotionPicker(
    useCallback(
      (from: string, to: string, piece: PromotionPiece) => {
        void executeTestDrop(from, to, piece);
      },
      [executeTestDrop],
    ),
  );

  const handleDrop = useCallback(
    (sourceSquare: string, targetSquare: string | null): boolean => {
      if (phase !== 'test' || !targetSquare || feedback?.ok || !testItem) return false;
      if (requestPromotion(testItem.fenBefore, sourceSquare, targetSquare)) return false;
      return executeTestDrop(sourceSquare, targetSquare, 'q');
    },
    [executeTestDrop, feedback?.ok, phase, requestPromotion, testItem],
  );

  const handleNextTest = () => {
    setFeedback(null);
    setShowHint(false);
    if (testIdx + 1 < (lesson?.examples.length ?? 0)) {
      setTestIdx((t) => t + 1);
      return;
    }
    const nextLesson = (lessonIdx + 1) % lessons.length;
    selectLesson(nextLesson);
  };

  const arrows = useMemo(() => {
    const out: Array<{ startSquare: string; endSquare: string; color: string }> = [];
    if (phase === 'learn' && example) {
      try {
        const chess = new Chess(example.fenBefore);
        const m = chess.move(example.bestMoveSan);
        if (m) out.push({ startSquare: m.from, endSquare: m.to, color: '#16A34A' });
      } catch {
        // leave the board without an arrow
      }
    }
    if (showHint && phase === 'test' && testItem && !feedback?.ok) {
      try {
        const chess = new Chess(testItem.fenBefore);
        const m = chess.move(testItem.bestMoveSan);
        if (m) out.push({ startSquare: m.from, endSquare: m.to, color: '#2563EB' });
      } catch {
        // leave the board without an arrow
      }
    }
    if (feedback?.arrow) out.push(feedback.arrow);
    return out;
  }, [example, feedback, phase, showHint, testItem]);

  const { onSquareClick, onPieceDrop, squareStyles } = useClickToMove({
    fen: displayFen,
    enabled: phase === 'test' && !feedback?.ok,
    turnColor: sideToMove(displayFen),
    onMove: (from, to) => handleDrop(from, to),
  });

  if (lessons.length === 0) {
    return (
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-2">
        <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
          <BookOpen size={14} /> Lessons from your games
        </h3>
        <p className="text-xs text-[#6B7280] leading-relaxed">
          No leak has happened often enough yet to build a lesson from it. Analyse more games —
          once the same thinking error shows up at least 3 times, a lesson appears here with
          positions from your own games.
        </p>
      </section>
    );
  }

  if (!lesson) return null;
  const completedCount = lessons.filter((l) => completed[lessonFingerprint(l)]).length;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {promotionPicker}
      <aside className="lg:col-span-4 bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-[#E5E5E0] bg-[#FAF9F7] flex items-center justify-between">
          <h3 className="text-xs font-semibold text-[#14171A] uppercase tracking-wide flex items-center gap-1.5">
            <BookOpen size={13} />
            Your lessons ({completedCount}/{lessons.length})
          </h3>
          <span className="text-[11px] font-mono text-[#6B7280]">from your games</span>
        </div>
        <ul className="divide-y divide-[#EFEFEA]">
          {lessons.map((item, idx) => {
            const isSelected = idx === lessonIdx;
            const isItemDone = Boolean(completed[lessonFingerprint(item)]);
            return (
              <li key={item.id}>
                <button
                  type="button"
                  onClick={() => selectLesson(idx)}
                  className={`w-full text-left px-4 py-3 transition-colors cursor-pointer ${
                    isSelected ? 'bg-[#F0FDF4]' : 'hover:bg-[#FAF9F7]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-[#14171A] flex items-center gap-1.5 truncate">
                      {isItemDone && <CheckCircle2 size={13} className="text-[#16A34A] shrink-0" />}
                      {item.title}
                    </span>
                    <span className="text-[10px] font-mono text-[#6B7280] shrink-0">
                      {item.count}×
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-[#6B7280]">
                    {item.examples.length} positions from your games
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      </aside>

      <section className="lg:col-span-8 bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-[#14171A]">
              {lesson.title}{' '}
              <span className="text-xs font-mono font-normal text-[#6B7280]">
                · {lesson.count} times in your games
              </span>
            </h3>
            <p className="mt-1 text-xs text-[#5C6470] leading-relaxed max-w-[60ch]">{lesson.concept}</p>
          </div>
          {isDone && (
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#15803D]">
              <Trophy size={13} /> Completed
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-12 gap-5 items-start">
          <div className="md:col-span-6">
            <div className="w-full max-w-[380px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
              <Chessboard
                options={{
                  id: `personal-lesson-${lesson.id}-${phase}-${phase === 'test' ? testIdx : exampleIdx}`,
                  position: displayFen,
                  boardOrientation: sideToMove(displayFen),
                  allowDragging: phase === 'test' && !feedback?.ok,
                  onSquareClick,
                  onPieceDrop,
                  squareStyles,
                  arrows,
                  darkSquareStyle: { backgroundColor: boardTheme.dark },
                  lightSquareStyle: { backgroundColor: boardTheme.light },
                  showNotation: true,
                  animationDurationInMs: 180,
                }}
              />
            </div>
          </div>

          <div className="md:col-span-6 space-y-3">
            {phase === 'learn' && example && (
              <>
                <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] p-3.5 text-xs space-y-1">
                  <div className="font-semibold text-[#14171A]">
                    Example {exampleIdx + 1}/{lesson.examples.length} · move {example.moveNumber} vs{' '}
                    {example.opponent} ({example.gameDate})
                  </div>
                  <p className="text-[#374151] leading-relaxed">
                    You played <strong>{example.playedMoveSan}</strong> ({formatDropCp(example.evalDrop)}).{' '}
                    Best was <strong>{example.bestMoveSan}</strong> — the green arrow.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() =>
                      setExampleIdx((i) => Math.min(i + 1, lesson.examples.length - 1))
                    }
                    disabled={exampleIdx + 1 >= lesson.examples.length}
                    className="h-8 px-3.5 inline-flex items-center gap-1 rounded-lg bg-[#14171A] text-white text-xs font-bold hover:bg-[#2A2F36] disabled:opacity-40 cursor-pointer"
                  >
                    Next example
                    <ChevronRight size={13} />
                  </button>
                  <button
                    type="button"
                    onClick={startTest}
                    className="h-8 px-3.5 inline-flex items-center gap-1 rounded-lg bg-[#81B64C] text-[#14171A] text-xs font-bold hover:bg-[#91C65D] cursor-pointer"
                  >
                    Test me on this
                  </button>
                </div>
              </>
            )}

            {phase === 'test' && testItem && (
              <>
                <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] p-3.5 text-xs space-y-1">
                  <div className="font-semibold text-[#14171A]">
                    Test {testIdx + 1}/{lesson.examples.length} · move {testItem.moveNumber} vs{' '}
                    {testItem.opponent} ({testItem.gameDate})
                  </div>
                  <p className="text-[#374151] leading-relaxed">
                    Find the best move in this position from your own game. Passed: {testPassed}/
                    {lesson.examples.length}.
                  </p>
                </div>

                {showHint && !feedback?.ok && (
                  <div className="rounded-lg bg-[#F0F9FF] border border-[#BAE6FD] px-3.5 py-2.5 text-xs text-[#0C4A6E]">
                    <strong>Hint:</strong> {lesson.rule} The best move is shown in blue.
                  </div>
                )}

                {feedback && (
                  <div
                    className={`rounded-lg px-3.5 py-3 border text-xs flex items-start gap-2 ${
                      feedback.ok
                        ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#14532D]'
                        : 'bg-[#FEF2F2] border-[#FECACA] text-[#7F1D1D]'
                    }`}
                  >
                    {feedback.ok ? (
                      <CheckCircle2 size={14} className="shrink-0 mt-0.5" />
                    ) : (
                      <XCircle size={14} className="shrink-0 mt-0.5" />
                    )}
                    <div>
                      <div className="font-semibold">{feedback.title}</div>
                      {feedback.detail && <div className="mt-1 opacity-90 leading-relaxed">{feedback.detail}</div>}
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {!feedback?.ok && (
                    <button
                      type="button"
                      onClick={() => setShowHint(true)}
                      className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
                    >
                      <HelpCircle size={13} />
                      Hint
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setFeedback(null);
                      setShowHint(false);
                    }}
                    className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
                  >
                    <RotateCcw size={12} />
                    Retry
                  </button>
                  {feedback?.ok && (
                    <button
                      type="button"
                      onClick={handleNextTest}
                      className="h-8 px-3.5 inline-flex items-center gap-1 rounded-lg bg-[#81B64C] text-[#14171A] text-xs font-bold hover:bg-[#91C65D] cursor-pointer"
                    >
                      {testIdx + 1 < lesson.examples.length ? 'Next position' : 'Next lesson'}
                      <ChevronRight size={13} />
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
