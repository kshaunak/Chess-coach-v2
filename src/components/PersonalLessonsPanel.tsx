/**
 * PersonalLessonsPanel.tsx — Tranche 2: lessons built from the user's own games
 * (Slice C rewire).
 *
 * Lesson GROUPS (which leaks qualify, their labels and counts) come from the
 * full archive (`archive.topLeaks`) — never from the games on this device.
 * Drill POSITIONS still need FENs, which the archive does not store, so they
 * are fetched on demand: when a lesson is opened, its example games are
 * fetched through the existing fetch-games proxy and the positions are
 * rebuilt from the fetched games' analyses (PGN replay only as a fallback
 * for a flagged move with no stored FEN — see personalLessons.ts).
 *
 * If a lesson has no fetchable example game, the lesson group is still
 * shown with its archive counts and an honest "open one of these games to
 * drill it" state instead of an invented position.
 *
 * Completion is recorded once per lesson fingerprint in the training log
 * (so the weekly check-in sees it) and in localStorage, so a changed
 * lesson (new examples) is not already marked done.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import {
  BookOpen,
  CheckCircle2,
  ChevronRight,
  HelpCircle,
  Loader2,
  RotateCcw,
  Trophy,
  XCircle,
} from 'lucide-react';
import {
  buildLessonExamplesFromFetched,
  buildLessonGroupsFromArchive,
  lessonFingerprint,
  type ArchiveLessonGroup,
  type PersonalLesson,
  type PersonalLessonExample,
} from '../services/personalLessons.ts';
import { fetchGames } from '../services/supabaseSync.ts';
import { formatArchiveUpdated, type ArchiveSummary } from '../services/archiveSummary.ts';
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

type ExamplesState = 'idle' | 'loading' | 'ready' | 'unavailable';

export function PersonalLessonsPanel({ archive }: { archive?: ArchiveSummary | null }) {
  const [boardTheme] = useBoardTheme();
  const groups = useMemo(() => buildLessonGroupsFromArchive(archive ?? null), [archive]);
  const archiveLine = formatArchiveUpdated(archive?.computedAt ?? null);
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

  // Drill positions, fetched on demand per lesson group.
  const [examplesByGroup, setExamplesByGroup] = useState<Record<string, PersonalLessonExample[]>>({});
  const [examplesState, setExamplesState] = useState<Record<string, ExamplesState>>({});
  const [examplesError, setExamplesError] = useState<Record<string, string>>({});
  const fetchingRef = useRef<Set<string>>(new Set());

  const fetchExamples = useCallback((group: ArchiveLessonGroup) => {
    if (fetchingRef.current.has(group.id)) return;
    fetchingRef.current.add(group.id);
    setExamplesState((prev) => ({ ...prev, [group.id]: 'loading' }));
    setExamplesError((prev) => {
      const next = { ...prev };
      delete next[group.id];
      return next;
    });
    void (async () => {
      try {
        if (group.exampleGameIds.length === 0) {
          setExamplesState((prev) => ({ ...prev, [group.id]: 'unavailable' }));
          return;
        }
        const res = await fetchGames(group.exampleGameIds.slice(0, 4));
        if (!res.ok) {
          setExamplesState((prev) => ({ ...prev, [group.id]: 'unavailable' }));
          setExamplesError((prev) => ({
            ...prev,
            [group.id]: res.error?.message ?? 'Could not fetch the example games.',
          }));
          return;
        }
        const pgnByGameId = new Map(res.data.games.map((g) => [g.gameId, g.pgn]));
        const examples = buildLessonExamplesFromFetched(group, res.data.analyses, pgnByGameId);
        if (examples.length === 0) {
          setExamplesState((prev) => ({ ...prev, [group.id]: 'unavailable' }));
          return;
        }
        setExamplesByGroup((prev) => ({ ...prev, [group.id]: examples }));
        setExamplesState((prev) => ({ ...prev, [group.id]: 'ready' }));
      } catch (err) {
        setExamplesState((prev) => ({ ...prev, [group.id]: 'unavailable' }));
        setExamplesError((prev) => ({
          ...prev,
          [group.id]: err instanceof Error ? err.message : 'Could not fetch the example games.',
        }));
      } finally {
        fetchingRef.current.delete(group.id);
      }
    })();
  }, []);

  const selectedGroup = groups?.[lessonIdx] ?? null;
  useEffect(() => {
    if (!selectedGroup) return;
    if ((examplesState[selectedGroup.id] ?? 'idle') === 'idle') {
      fetchExamples(selectedGroup);
    }
  }, [examplesState, fetchExamples, selectedGroup]);

  const lesson: PersonalLesson | undefined = useMemo(() => {
    if (!selectedGroup) return undefined;
    const examples = examplesByGroup[selectedGroup.id];
    if (!examples || examples.length === 0) return undefined;
    return {
      id: selectedGroup.id,
      key: selectedGroup.key,
      title: selectedGroup.title,
      count: selectedGroup.count,
      concept: selectedGroup.concept,
      rule: selectedGroup.rule,
      examples,
    };
  }, [examplesByGroup, selectedGroup]);

  const example = lesson?.examples[exampleIdx];
  const testItem = lesson?.examples[testIdx];
  const isDone = lesson ? Boolean(completed[lessonFingerprint(lesson)]) : false;
  const displayFen =
    phase === 'test' && feedback?.ok && feedback.fenAfter
      ? feedback.fenAfter
      : phase === 'test'
        ? (testItem?.fenBefore ?? '')
        : (example?.fenBefore ?? '');

  const selectLesson = useCallback(
    (idx: number) => {
      setLessonIdx(idx);
      setPhase('learn');
      setExampleIdx(0);
      setTestIdx(0);
      setShowHint(false);
      setFeedback(null);
      setTestPassed(0);
      const group = groups?.[idx];
      if (group) fetchExamples(group);
    },
    [fetchExamples, groups],
  );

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
    const nextLesson = (lessonIdx + 1) % (groups?.length ?? 1);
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

  if (groups === null) {
    return (
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-2">
        <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
          <BookOpen size={14} /> Lessons from your games
        </h3>
        <p className="text-xs text-[#6B7280] leading-relaxed">
          Full-archive lesson figures not loaded yet — your lessons are built from the leaks
          in your whole archive and will appear here once the archive summary loads.
        </p>
      </section>
    );
  }

  if (groups.length === 0) {
    return (
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-2">
        <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
          <BookOpen size={14} /> Lessons from your games
        </h3>
        <p className="text-xs text-[#6B7280] leading-relaxed">
          No leak has happened often enough in the full archive yet to build a lesson from
          it. Analyse more games — once the same leak shows up at least 3 times, a lesson
          appears here with positions from your own games.
        </p>
        {archiveLine && <p className="text-[11px] font-mono text-[#6B7280]">{archiveLine}</p>}
      </section>
    );
  }

  if (!selectedGroup) return null;
  const groupState: ExamplesState = examplesState[selectedGroup.id] ?? 'idle';
  const completedCount = groups.filter((g) => {
    const ex = examplesByGroup[g.id];
    if (!ex || ex.length === 0) return false;
    return Boolean(
      completed[
        lessonFingerprint({
          id: g.id,
          key: g.key,
          title: g.title,
          count: g.count,
          concept: g.concept,
          rule: g.rule,
          examples: ex,
        })
      ],
    );
  }).length;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {promotionPicker}
      <aside className="lg:col-span-4 bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-[#E5E5E0] bg-[#FAF9F7] flex items-center justify-between">
          <h3 className="text-xs font-semibold text-[#14171A] uppercase tracking-wide flex items-center gap-1.5">
            <BookOpen size={13} />
            Your lessons ({completedCount}/{groups.length})
          </h3>
          <span className="text-[11px] font-mono text-[#6B7280]">full archive</span>
        </div>
        <ul className="divide-y divide-[#EFEFEA]">
          {groups.map((item, idx) => {
            const isSelected = idx === lessonIdx;
            const ex = examplesByGroup[item.id];
            const isItemDone =
              ex && ex.length > 0
                ? Boolean(
                    completed[
                      lessonFingerprint({
                        id: item.id,
                        key: item.key,
                        title: item.title,
                        count: item.count,
                        concept: item.concept,
                        rule: item.rule,
                        examples: ex,
                      })
                    ],
                  )
                : false;
            const state: ExamplesState = examplesState[item.id] ?? 'idle';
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
                    {state === 'ready' && ex
                      ? `${ex.length} positions from your games`
                      : state === 'loading'
                        ? 'Loading positions…'
                        : state === 'unavailable'
                          ? 'Positions not loaded — open a game to drill it'
                          : `${item.games} ${item.games === 1 ? 'game' : 'games'} in the archive`}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
        {archiveLine && (
          <p className="px-4 py-2 text-[11px] font-mono text-[#6B7280] border-t border-[#EFEFEA]">
            {archiveLine}
          </p>
        )}
      </aside>

      <section className="lg:col-span-8 bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold text-[#14171A]">
              {selectedGroup.title}{' '}
              <span className="text-xs font-mono font-normal text-[#6B7280]">
                · {selectedGroup.count} times in the full archive
                {selectedGroup.ratePerGame !== null
                  ? ` (${selectedGroup.ratePerGame.toFixed(2)} per game)`
                  : ''}
              </span>
            </h3>
            <p className="mt-1 text-xs text-[#5C6470] leading-relaxed max-w-[60ch]">{selectedGroup.concept}</p>
          </div>
          {isDone && (
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-[#15803D]">
              <Trophy size={13} /> Completed
            </span>
          )}
        </div>

        {groupState === 'loading' && (
          <div className="flex items-center gap-2 text-xs text-[#5C6470] py-10 justify-center">
            <Loader2 size={14} className="animate-spin" />
            Loading drill positions from your games…
          </div>
        )}

        {groupState === 'unavailable' && (
          <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] p-4 text-xs space-y-2">
            <p className="font-semibold text-[#14171A]">
              No drillable position could be loaded for this lesson.
            </p>
            <p className="text-[#5C6470] leading-relaxed">
              The leak is real — {selectedGroup.count} times across {selectedGroup.games}{' '}
              {selectedGroup.games === 1 ? 'game' : 'games'} in the full archive — but none of
              its example games could be opened for drilling right now. Open one of these
              games in Review to drill it, and come back here afterwards.
              {examplesError[selectedGroup.id] ? ` (${examplesError[selectedGroup.id]})` : ''}
            </p>
            <button
              type="button"
              onClick={() => fetchExamples(selectedGroup)}
              className="h-8 px-3.5 inline-flex items-center gap-1 rounded-lg bg-[#14171A] text-white text-xs font-bold hover:bg-[#2A2F36] cursor-pointer"
            >
              Try loading positions again
            </button>
          </div>
        )}

        {groupState === 'ready' && lesson && (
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
                      You played <strong>{example.playedMoveSan}</strong> ({formatDropCp(example.evalDrop)}).
                      {example.bestMoveSan ? (
                        <>
                          {' '}Best was <strong>{example.bestMoveSan}</strong> — the green arrow.
                        </>
                      ) : null}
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
        )}
      </section>
    </div>
  );
}
