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
import { INTERACTIVE_LESSONS } from '../data/lessons.ts';
import { useBoardTheme } from '../utils/boardTheme.ts';
import { playChessSound, playMoveSoundForSan } from '../utils/soundEffects.ts';
import { usePromotionPicker } from './PromotionPicker.tsx';
import type { PromotionPiece } from '../utils/promotion.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';

const LESSONS_STORAGE_KEY = 'chess_coach_lessons_done_v1';
export const LESSONS_CHANGE_EVENT = 'chess-coach-lessons-change';

export function loadCompletedLessons(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem(LESSONS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, boolean>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function mergeCloudCompletedLessons(remote: Record<string, unknown>): Record<string, boolean> {
  const cur = loadCompletedLessons();
  const next: Record<string, boolean> = { ...cur };
  for (const [k, v] of Object.entries(remote)) {
    if (v === true) next[k] = true;
  }
  try {
    window.localStorage.setItem(LESSONS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  window.dispatchEvent(new CustomEvent(LESSONS_CHANGE_EVENT, { detail: next }));
  return next;
}

function saveCompleted(map: Record<string, boolean>): void {
  try {
    window.localStorage.setItem(LESSONS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
  window.dispatchEvent(new CustomEvent(LESSONS_CHANGE_EVENT, { detail: map }));
}

function findMoveSquares(fen: string, san: string): { from: string; to: string } | null {
  try {
    const chess = new Chess(fen);
    const m = chess.move(san);
    return m ? { from: m.from, to: m.to } : null;
  } catch {
    return null;
  }
}

export function InteractiveLessonsPanel() {
  const [boardTheme] = useBoardTheme();
  const [completed, setCompleted] = useState<Record<string, boolean>>(() => loadCompletedLessons());

  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<Record<string, boolean>>).detail;
      if (detail) setCompleted(detail);
    };
    window.addEventListener(LESSONS_CHANGE_EVENT, handler);
    return () => window.removeEventListener(LESSONS_CHANGE_EVENT, handler);
  }, []);
  const [lessonIdx, setLessonIdx] = useState(0);
  const [stepIdx, setStepIdx] = useState(0);
  const [showHint, setShowHint] = useState(false);
  const [feedback, setFeedback] = useState<{
    ok: boolean;
    title: string;
    detail?: string;
    fenAfter?: string;
    arrow?: { startSquare: string; endSquare: string; color: string };
  } | null>(null);

  const lesson = INTERACTIVE_LESSONS[lessonIdx] ?? INTERACTIVE_LESSONS[0];
  const step = lesson.steps[stepIdx] ?? lesson.steps[0];
  const displayFen = feedback?.ok && feedback.fenAfter ? feedback.fenAfter : step.fen;

  const selectLesson = useCallback((idx: number) => {
    setLessonIdx(idx);
    setStepIdx(0);
    setShowHint(false);
    setFeedback(null);
  }, []);

  const markLessonDone = useCallback((lessonId: string) => {
    setCompleted((prev) => {
      if (prev[lessonId]) return prev;
      const next = { ...prev, [lessonId]: true };
      saveCompleted(next);
      return next;
    });
  }, []);

  const executeDrop = useCallback(
    (sourceSquare: string, targetSquare: string, promotion: PromotionPiece): boolean => {
      if (feedback?.ok) return false;
      const chess = new Chess(step.fen);
      let moved;
      try {
        moved = chess.move({ from: sourceSquare, to: targetSquare, promotion });
      } catch {
        return false;
      }
      if (!moved) return false;

      // SAN carries the promotion piece, so a wrong under-promotion can
      // never match the lesson's solution SAN.
      if (moved.san === step.solutionSan) {
        playMoveSoundForSan(moved.san, 'brilliant');
        setShowHint(false);
        setFeedback({
          ok: true,
          title: `Correct — ${moved.san}`,
          detail: step.explanation,
          fenAfter: chess.fen(),
          arrow: { startSquare: moved.from, endSquare: moved.to, color: '#16A34A' },
        });
        if (stepIdx >= lesson.steps.length - 1) {
          markLessonDone(lesson.id);
        }
        return true;
      }

      playChessSound('error');
      setFeedback({
        ok: false,
        title: `${moved.san} isn't the lesson move — try again!`,
        detail: step.hint,
        arrow: { startSquare: moved.from, endSquare: moved.to, color: '#DC2626' },
      });
      return false;
    },
    [feedback?.ok, lesson.id, lesson.steps.length, markLessonDone, step, stepIdx],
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
      if (!targetSquare || feedback?.ok) return false;
      if (requestPromotion(step.fen, sourceSquare, targetSquare)) return false;
      return executeDrop(sourceSquare, targetSquare, 'q');
    },
    [executeDrop, feedback?.ok, requestPromotion, step],
  );

  const handleNext = () => {
    setFeedback(null);
    setShowHint(false);
    if (stepIdx + 1 < lesson.steps.length) {
      setStepIdx((s) => s + 1);
      return;
    }
    const nextLesson = (lessonIdx + 1) % INTERACTIVE_LESSONS.length;
    setLessonIdx(nextLesson);
    setStepIdx(0);
  };

  const arrows = useMemo(() => {
    const out: Array<{ startSquare: string; endSquare: string; color: string }> = [];
    if (showHint && !feedback?.ok) {
      const coords = findMoveSquares(step.fen, step.solutionSan);
      if (coords) {
        out.push({ startSquare: coords.from, endSquare: coords.to, color: '#2563EB' });
      }
    }
    if (feedback?.arrow) out.push(feedback.arrow);
    return out;
  }, [feedback, showHint, step.fen, step.solutionSan]);

  const completedCount = INTERACTIVE_LESSONS.filter((l) => completed[l.id]).length;

  const { onSquareClick, onPieceDrop, squareStyles } = useClickToMove({
    fen: displayFen,
    enabled: !feedback?.ok,
    turnColor: step.side,
    onMove: (from, to) => handleDrop(from, to),
  });

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {promotionPicker}
      {/* Left: Lesson List */}
      <aside className="lg:col-span-4 bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-[#E5E5E0] bg-[#FAF9F7] flex items-center justify-between">
          <h3 className="text-xs font-semibold text-[#14171A] uppercase tracking-wide flex items-center gap-1.5">
            <BookOpen size={13} />
            Lessons ({completedCount}/{INTERACTIVE_LESSONS.length})
          </h3>
          <span className="text-[11px] font-mono text-[#6B7280] tabular-nums">1100→1500</span>
        </div>
        <ul className="divide-y divide-[#EFEFEA]">
          {INTERACTIVE_LESSONS.map((item, idx) => {
            const isSelected = idx === lessonIdx;
            const isDone = Boolean(completed[item.id]);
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
                      {isDone && <CheckCircle2 size={13} className="text-[#16A34A] shrink-0" />}
                      {item.title}
                    </span>
                    <span className="text-[10px] font-mono text-[#6B7280] shrink-0">
                      {item.level}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[11px] text-[#6B7280]">
                    {item.category} · {item.steps.length} checks
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      </aside>

      {/* Right: Active Lesson Board & Guidance */}
      <section className="lg:col-span-8 bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-[#14171A]">
              {lesson.title}{' '}
              <span className="text-xs font-mono font-normal text-[#6B7280]">
                · Step {stepIdx + 1}/{lesson.steps.length}
              </span>
            </h3>
            <p className="mt-1 text-xs text-[#5C6470] leading-relaxed max-w-[60ch]">
              {lesson.summary}
            </p>
          </div>
          {completed[lesson.id] && (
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
                  id: `lesson-board-${lesson.id}-${step.id}`,
                  position: displayFen,
                  boardOrientation: step.side,
                  allowDragging: !feedback?.ok,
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
            <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] p-3.5 text-xs space-y-1">
              <div className="font-semibold text-[#14171A]">{step.title}</div>
              <p className="text-[#374151] leading-relaxed">{step.prompt}</p>
            </div>

            {showHint && !feedback?.ok && (
              <div className="rounded-lg bg-[#F0F9FF] border border-[#BAE6FD] px-3.5 py-2.5 text-xs text-[#0C4A6E]">
                <strong>Hint:</strong> {step.hint}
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
                  onClick={handleNext}
                  className="h-8 px-3.5 inline-flex items-center gap-1 rounded-lg bg-[#81B64C] text-[#14171A] text-xs font-bold hover:bg-[#91C65D] cursor-pointer"
                >
                  {stepIdx + 1 < lesson.steps.length ? 'Next step' : 'Next lesson'}
                  <ChevronRight size={13} />
                </button>
              )}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
