import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import { BookOpen, GraduationCap, Loader2, RotateCcw, Swords, X } from 'lucide-react';
import { PUZZLE_TOLERANCE_CP } from '../config.ts';
import type { GameAnalysisResult, PlayerColor, StoredGameHeader } from '../types/chess.ts';
import {
  buildOpeningTree,
  computeOpeningStats,
  type OpeningStatRow,
} from '../services/openingsService.ts';
import { pickDominantTimeClass } from '../services/aimEstimator.ts';
import {
  dominantTimeClassFromArchive,
  type AdvisorContext,
} from '../services/repertoireAdvisor.ts';
import {
  countMasteredQuestions,
  getLearnContent,
  LEARN_CONTENTS,
  recommendedOpeningFor,
} from '../services/openingLearn.ts';
import type { ArchiveSummary } from '../services/archiveSummary.ts';
import { RepertoireAdvisorPanel } from './RepertoireAdvisorPanel.tsx';
import { checkLichessOpeningExplorer } from '../services/lichessApi.ts';
import { StockfishEngineWorker } from '../services/engineWorker.ts';
import { findOpeningPlan } from '../data/openingPlans.ts';
import { OpeningRepertoireTrainer, type BotLineRequest } from './OpeningRepertoireTrainer.tsx';
import { OpeningLearnPanel } from './OpeningLearnPanel.tsx';
import { OpponentScoutPanel } from './OpponentScoutPanel.tsx';
import { usePromotionPicker } from './PromotionPicker.tsx';
import { hasDifferentPromotion, type PromotionPiece } from '../utils/promotion.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';

interface OpeningsTabProps {
  games: GameAnalysisResult[];
  archivedGames?: StoredGameHeader[];
  /** Full-archive summary (`profile.archive`); null until it loads. */
  archive?: ArchiveSummary | null;
  /** True once an archive load has been attempted (success or not). */
  archiveLoaded?: boolean;
}

interface DrillFeedback {
  status: 'best' | 'good' | 'wrong';
  playedSan: string;
  playedFrom: string;
  playedTo: string;
  bestSan: string;
  bestFrom: string;
  bestTo: string;
  pvSan: string[];
  message: string;
}

export function OpeningsTab({ games, archivedGames, archive, archiveLoaded }: OpeningsTabProps) {
  const [openingsView, setOpeningsView] = useState<'trainer' | 'stats' | 'scout' | 'learn'>(
    'trainer',
  );
  const [colorFilter, setColorFilter] = useState<'all' | PlayerColor>('all');
  const [explorerNotes, setExplorerNotes] = useState<Record<string, string>>({});
  const [checkingKey, setCheckingKey] = useState<string | null>(null);
  const [expandedPlanKey, setExpandedPlanKey] = useState<string | null>(null);

  // Opening deviation drill state
  const [drillRow, setDrillRow] = useState<OpeningStatRow | null>(null);
  const [drillFen, setDrillFen] = useState<string | null>(null);
  const [drillBusy, setDrillBusy] = useState(false);
  const [drillFeedback, setDrillFeedback] = useState<DrillFeedback | null>(null);
  const [drillError, setDrillError] = useState<string | null>(null);

  // A line the advisor asked the trainer to open in bot mode ("Play vs
  // bot" on a recommendation card). Cleared once the trainer takes it
  // over, so switching views later never re-opens it.
  const [botLineRequest, setBotLineRequest] = useState<BotLineRequest | null>(null);

  // The opening open in the Learn sub-tab (null = the Learn list).
  const [selectedLearnId, setSelectedLearnId] = useState<string | null>(null);

  // SANs of a finished Learn practice game (tabiya included). The
  // trainer reports them when a `learnPractice` game ends; the Learn
  // panel consumes them (jumps to its practice step, reviews the
  // opening phase) and clears the copy, so a remount never
  // re-reviews the same game.
  const [learnPracticeResult, setLearnPracticeResult] = useState<{
    gameSans: string[];
    key: number;
  } | null>(null);

  /** Start a Learn practice game: the opening's tabiya in the
      trainer's bot mode, flagged so the finished game comes back for
      review. */
  const handleLearnPracticeGame = useCallback((openingId: string) => {
    const content = getLearnContent(openingId);
    if (!content) return;
    const advisor = recommendedOpeningFor(content);
    setBotLineRequest({
      name: content.name,
      colour: content.colour,
      mainLine: advisor?.firstMoves ?? content.tabiyaFirstMoves,
      nonce: Date.now(),
      learnPractice: true,
    });
    setOpeningsView('trainer');
  }, []);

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

  const stats = useMemo(
    () => computeOpeningStats(games, archivedGames),
    [archivedGames, games],
  );
  const visibleStats = useMemo(
    () => (colorFilter === 'all' ? stats : stats.filter((s) => s.color === colorFilter)),
    [colorFilter, stats],
  );

  // Slice C: the repertoire advice is derived from the full archive
  // (`archive.openings`) inside RepertoireAdvisorPanel — never from the
  // opening stats over loaded games. The stats table below still uses the
  // local stats; only the advice is archive-sourced. prefersSharp is NOT
  // passed: no evidence source for it exists.
  const advisorContext = useMemo<AdvisorContext>(() => {
    const dominantTimeClass =
      dominantTimeClassFromArchive(archive ?? null) ?? pickDominantTimeClass(games);
    return dominantTimeClass ? { dominantTimeClass } : {};
  }, [archive, games]);

  const handleCheckBook = async (row: OpeningStatRow) => {
    setCheckingKey(row.key);
    try {
      const sampleGame = games.find((g) => g.gameId === row.sampleGameId);
      const moves = sampleGame?.openingMoves ?? [];
      if (moves.length === 0) {
        setExplorerNotes((prev) => ({
          ...prev,
          [row.key]: row.fallbackOutOfBookMove
            ? `Fallback: move ${row.fallbackOutOfBookMove.moveNumber}. ${row.fallbackOutOfBookMove.san} (−${(row.fallbackOutOfBookMove.evalDropCp / 100).toFixed(2)})`
            : 'No opening move data available.',
        }));
        return;
      }

      let foundNote = 'Still in book through move 12.';
      for (const m of moves.slice(0, 12)) {
        const res = await checkLichessOpeningExplorer(m.fenAfter);
        if (res.status === 'unavailable') {
          foundNote = row.fallbackOutOfBookMove
            ? `Explorer unavailable · Fallback (≥100cp drop): ${row.fallbackOutOfBookMove.moveNumber}. ${row.fallbackOutOfBookMove.san}`
            : 'Explorer unavailable · No ≥100cp drop in first 12 moves.';
          break;
        }
        if (res.status === 'out_of_book') {
          foundNote = `Out of book after ${m.moveNumber}${m.color === 'white' ? '.' : '...'} ${m.san} (${res.totalGames ?? 0} explorer games)`;
          break;
        }
      }

      setExplorerNotes((prev) => ({ ...prev, [row.key]: foundNote }));
    } finally {
      setCheckingKey(null);
    }
  };

  const handleOpenDrill = useCallback((row: OpeningStatRow) => {
    if (!row.fallbackOutOfBookMove) return;
    setDrillRow(row);
    setDrillFen(row.fallbackOutOfBookMove.fenBefore);
    setDrillFeedback(null);
    setDrillError(null);
  }, []);

  const handleResetDrill = useCallback(() => {
    if (!drillRow?.fallbackOutOfBookMove) return;
    setDrillFen(drillRow.fallbackOutOfBookMove.fenBefore);
    setDrillFeedback(null);
    setDrillError(null);
  }, [drillRow]);

  const executeDrillDrop = useCallback(
    (sourceSquare: string, targetSquare: string, promotion: PromotionPiece): boolean => {
      const target = drillRow?.fallbackOutOfBookMove;
      if (!drillRow || !target || drillBusy || drillFeedback) return false;

      const chess = new Chess(target.fenBefore);
      let played;
      try {
        played = chess.move({ from: sourceSquare, to: targetSquare, promotion });
      } catch {
        return false;
      }
      if (!played) return false;

      const afterFen = chess.fen();
      const playedUci = `${played.from}${played.to}${played.promotion ?? ''}`;
      setDrillFen(afterFen);
      setDrillBusy(true);
      setDrillError(null);

      void (async () => {
        try {
          const engine = getEngine();
          const beforeEval = await engine.evaluatePosition(target.fenBefore, 12);
          const bestUci = beforeEval.bestMoveUci ?? '';
          const bestFrom = bestUci.slice(0, 2);
          const bestTo = bestUci.slice(2, 4);
          let bestSan = bestUci;
          try {
            const bestCheck = new Chess(target.fenBefore);
            const bm = bestCheck.move({
              from: bestFrom,
              to: bestTo,
              promotion: bestUci.length > 4 ? bestUci[4] : undefined,
            });
            if (bm) bestSan = bm.san;
          } catch {
            // Keep UCI fallback
          }

          if (playedUci === bestUci) {
            setDrillFeedback({
              status: 'best',
              playedSan: played.san,
              playedFrom: played.from,
              playedTo: played.to,
              bestSan,
              bestFrom,
              bestTo,
              pvSan: beforeEval.pvSan.slice(0, 5),
              message: `Best move! ${played.san} fixes your move-${target.moveNumber} slip (${target.san}).`,
            });
            return;
          }

          const afterEval = await engine.evaluatePosition(afterFen, 12);
          const myScoreCp = -afterEval.scoreCp;
          const diffCp = Math.max(0, Math.round(beforeEval.scoreCp - myScoreCp));
          // A different promotion piece is a different move: it must not
          // pass on the centipawn tolerance even if the evals are close.
          if (diffCp <= PUZZLE_TOLERANCE_CP && !hasDifferentPromotion(playedUci, bestUci)) {
            setDrillFeedback({
              status: 'good',
              playedSan: played.san,
              playedFrom: played.from,
              playedTo: played.to,
              bestSan,
              bestFrom,
              bestTo,
              pvSan: beforeEval.pvSan.slice(0, 5),
              message: `Solid fix! ${played.san} is within ${diffCp} cp of Stockfish's #1 move (${bestSan}).`,
            });
          } else {
            setDrillFeedback({
              status: 'wrong',
              playedSan: played.san,
              playedFrom: played.from,
              playedTo: played.to,
              bestSan,
              bestFrom,
              bestTo,
              pvSan: beforeEval.pvSan.slice(0, 5),
              message: `Not quite — ${played.san} drops ${(diffCp / 100).toFixed(2)} pawns vs ${bestSan}.`,
            });
          }
        } catch (err) {
          setDrillError(err instanceof Error ? err.message : 'Could not evaluate move with Stockfish.');
        } finally {
          setDrillBusy(false);
        }
      })();

      return true;
    },
    [drillBusy, drillFeedback, drillRow, getEngine],
  );

  const { requestPromotion, promotionPicker } = usePromotionPicker(
    useCallback(
      (from: string, to: string, piece: PromotionPiece) => {
        void executeDrillDrop(from, to, piece);
      },
      [executeDrillDrop],
    ),
  );

  const handleDrillDrop = useCallback(
    (sourceSquare: string, targetSquare: string | null): boolean => {
      const target = drillRow?.fallbackOutOfBookMove;
      if (!drillRow || !target || !targetSquare || drillBusy || drillFeedback) return false;
      if (requestPromotion(target.fenBefore, sourceSquare, targetSquare)) return false;
      return executeDrillDrop(sourceSquare, targetSquare, 'q');
    },
    [drillBusy, drillFeedback, drillRow, executeDrillDrop, requestPromotion],
  );

  const drillArrows = useMemo(() => {
    if (!drillFeedback) return [];
    const list: Array<{ startSquare: string; endSquare: string; color: string }> = [];
    if (drillFeedback.bestFrom && drillFeedback.bestTo) {
      list.push({
        startSquare: drillFeedback.bestFrom,
        endSquare: drillFeedback.bestTo,
        color: '#16A34A',
      });
    }
    if (drillFeedback.status !== 'best') {
      list.push({
        startSquare: drillFeedback.playedFrom,
        endSquare: drillFeedback.playedTo,
        color: drillFeedback.status === 'good' ? '#0284C7' : '#DC2626',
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
  }, [drillFeedback]);

  const expandedRow = useMemo(
    () => (expandedPlanKey ? visibleStats.find((r) => r.key === expandedPlanKey) ?? null : null),
    [expandedPlanKey, visibleStats],
  );
  const expandedPlan = useMemo(
    () => (expandedRow ? findOpeningPlan(expandedRow.opening, expandedRow.ecoCode) : null),
    [expandedRow],
  );
  const drillPlan = useMemo(
    () => (drillRow ? findOpeningPlan(drillRow.opening, drillRow.ecoCode) : null),
    [drillRow],
  );

  const {
    onSquareClick: onDrillSquareClick,
    onPieceDrop: onDrillPieceDrop,
    squareStyles: drillSquareStyles,
  } = useClickToMove({
    fen: drillFen ?? '',
    enabled: !drillBusy && !drillFeedback && Boolean(drillRow),
    turnColor: drillRow?.color,
    onMove: (from, to) => handleDrillDrop(from, to),
  });

  // The trainer reads its lines from the full archive, so it must render
  // even when no games are loaded on this device yet. Only block the tab
  // when there is genuinely nothing: no local games AND no archive lines.
  // While the archive itself is still loading, show loading — not the
  // "no data" empty state.
  const archiveOpeningCount = (archive?.openings ?? []).length;
  if (
    games.length === 0 &&
    (archivedGames?.length ?? 0) === 0 &&
    archiveOpeningCount === 0 &&
    openingsView !== 'scout'
  ) {
    if (!archiveLoaded) {
      return (
        <div className="space-y-4">
          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => setOpeningsView('scout')}
              className="h-8 px-3 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
            >
              Scout an opponent
            </button>
          </div>
          <div className="bg-white border border-[#E5E5E0] rounded-xl py-16 px-6 text-center">
            <Loader2 size={18} className="animate-spin mx-auto text-[#6B7280]" />
            <p className="mt-3 text-sm font-medium text-[#14171A]">
              Loading your full-archive openings…
            </p>
            <p className="mt-1 text-xs text-[#6B7280]">
              If this takes a while, refresh your coach profile in the Coach tab.
            </p>
          </div>
        </div>
      );
    }
    return (
      <div className="space-y-4">
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => setOpeningsView('scout')}
            className="h-8 px-3 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
          >
            Scout an opponent
          </button>
        </div>
        <div className="bg-white border border-[#E5E5E0] rounded-xl py-16 px-6 text-center">
          <p className="text-sm font-medium text-[#14171A]">No opening data yet</p>
          <p className="mt-1 text-xs text-[#6B7280]">
            Analyze games in Review to inspect your opening results, eval after move 10, and move tree.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {promotionPicker}
      {/* Openings view switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Openings view"
          className="inline-flex p-0.5 bg-[#EFEFEA] rounded-lg"
        >
          <button
            type="button"
            role="tab"
            aria-selected={openingsView === 'trainer'}
            onClick={() => setOpeningsView('trainer')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
              openingsView === 'trainer'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-[#5C6470] hover:text-[#14171A]'
            }`}
          >
            Repertoire trainer
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={openingsView === 'learn'}
            onClick={() => setOpeningsView('learn')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
              openingsView === 'learn'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-[#5C6470] hover:text-[#14171A]'
            }`}
          >
            Learn
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={openingsView === 'stats'}
            onClick={() => setOpeningsView('stats')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
              openingsView === 'stats'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-[#5C6470] hover:text-[#14171A]'
            }`}
          >
            Stats &amp; move tree
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={openingsView === 'scout'}
            onClick={() => setOpeningsView('scout')}
            className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
              openingsView === 'scout'
                ? 'bg-white text-[#14171A] shadow-xs'
                : 'text-[#5C6470] hover:text-[#14171A]'
            }`}
          >
            Scout opponent
          </button>
        </div>
        <span className="text-xs text-[#6B7280]">
          {openingsView === 'trainer'
            ? 'Quiz yourself on your real opening lines & fix early slips'
            : openingsView === 'learn'
              ? 'Learn your openings — ideas first, then the opponent’s tries, then practice'
              : openingsView === 'scout'
                ? 'Check any Chess.com player’s favorite and weakest openings'
                : 'Win rates, eval after move 10, explorer check & 6-ply tree'}
        </span>
      </div>

      {openingsView === 'learn' ? (
        selectedLearnId ? (
          <OpeningLearnPanel
            key={selectedLearnId}
            openingId={selectedLearnId}
            getEngine={getEngine}
            practiceMoves={learnPracticeResult?.gameSans ?? null}
            onPracticeGame={() => handleLearnPracticeGame(selectedLearnId)}
            onPracticeMovesConsumed={() => setLearnPracticeResult(null)}
            onExit={() => setSelectedLearnId(null)}
          />
        ) : (
          <section className="space-y-4">
            <div className="bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5 space-y-1.5">
              <h2 className="text-base font-semibold text-[#14171A] flex items-center gap-2">
                <GraduationCap size={16} />
                Learn your openings
              </h2>
              <p className="text-xs text-[#5C6470] leading-relaxed">
                A coach teaches one opening at a time: the ideas first, then
                the opponent&apos;s tries one by one, then a practice game
                against the bot with a coach review, then your own games in
                the opening. A position you miss comes back until you get it
                right — two clean first-try answers in a row masters it.
              </p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {LEARN_CONTENTS.map((content) => {
                const advisor = recommendedOpeningFor(content);
                const { mastered, total } = countMasteredQuestions(content);
                return (
                  <article
                    key={content.id}
                    className="bg-white border border-[#E5E5E0] rounded-xl p-4 space-y-2.5 flex flex-col"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <h3 className="text-sm font-semibold text-[#14171A]">
                        {content.name}
                      </h3>
                      <span className="px-2 py-0.5 rounded-full bg-[#F1F1ED] text-[11px] font-semibold text-[#5C6470]">
                        As {content.colour === 'white' ? 'White' : 'Black'}
                      </span>
                    </div>
                    <p className="font-mono text-[11px] text-[#5C6470]">
                      {advisor?.firstMoves ?? content.tabiyaFirstMoves}
                    </p>
                    {advisor && (
                      <p className="text-xs text-[#374151] leading-relaxed flex-1">
                        {advisor.why}
                      </p>
                    )}
                    <div className="space-y-1.5 pt-1">
                      <div className="flex items-center justify-between text-[11px] font-medium text-[#5C6470]">
                        <span>
                          {mastered} of {total} positions mastered
                        </span>
                        <span>
                          {total > 0 ? Math.round((mastered / total) * 100) : 0}%
                        </span>
                      </div>
                      <div className="h-1.5 rounded-full bg-[#EFEFEA] overflow-hidden">
                        <div
                          className="h-full rounded-full bg-[#15803D]"
                          style={{
                            width: `${total > 0 ? (mastered / total) * 100 : 0}%`,
                          }}
                        />
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedLearnId(content.id)}
                      className="h-8 px-3.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer self-start"
                    >
                      {mastered > 0 ? 'Continue learning' : 'Start learning'}
                    </button>
                  </article>
                );
              })}
            </div>
          </section>
        )
      ) : openingsView === 'trainer' ? (
        <OpeningRepertoireTrainer
          games={games}
          archivedGames={archivedGames}
          getEngine={getEngine}
          archive={archive}
          archiveLoaded={archiveLoaded}
          botLineRequest={botLineRequest}
          onBotLineRequestHandled={() => setBotLineRequest(null)}
          onBotGameEnded={(result) =>
            setLearnPracticeResult({ gameSans: result.gameSans, key: Date.now() })
          }
          onLearnPracticeReview={() => setOpeningsView('learn')}
        />
      ) : openingsView === 'scout' ? (
        <OpponentScoutPanel lastOpponent={games[0]?.opponent ?? null} />
      ) : (
        <>
          {/* Repertoire advisor — what to play, from the full archive. */}
          <RepertoireAdvisorPanel
            archive={archive}
            context={advisorContext}
            onPlayVsBot={(line) => {
              setBotLineRequest({
                name: line.name,
                colour: line.colour,
                mainLine: line.mainLine,
                nonce: Date.now(),
              });
              setOpeningsView('trainer');
            }}
          />

          {/* Interactive Deviation Drill panel */}
          {drillRow && drillRow.fallbackOutOfBookMove && drillFen && (
        <section className="bg-white border border-[#14171A]/20 rounded-xl overflow-hidden">
          <div className="px-4 sm:px-5 py-3 border-b border-[#E5E5E0] bg-[#FAF9F7] flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-[#14171A]">
                Drill deviation · {drillRow.opening}
              </h3>
              <p className="text-xs text-[#5C6470]">
                In your game you played{' '}
                <span className="font-mono font-semibold text-[#C81E1E]">
                  {drillRow.fallbackOutOfBookMove.moveNumber}
                  {drillRow.color === 'white' ? '.' : '...'} {drillRow.fallbackOutOfBookMove.san}
                </span>{' '}
                (−{(drillRow.fallbackOutOfBookMove.evalDropCp / 100).toFixed(2)} pawns). Find a better move for{' '}
                <span className="capitalize font-medium">{drillRow.color}</span>.
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={handleResetDrill}
                disabled={drillBusy}
                className="h-8 px-2.5 inline-flex items-center gap-1 text-xs font-medium bg-white border border-[#D1D5DB] rounded-md text-[#14171A] hover:bg-[#F3F4F6] disabled:opacity-45 cursor-pointer"
              >
                <RotateCcw size={12} />
                Retry
              </button>
              <button
                type="button"
                onClick={() => setDrillRow(null)}
                aria-label="Close drill"
                className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-[#D1D5DB] bg-white text-[#4B5563] hover:bg-[#F3F4F6] cursor-pointer"
              >
                <X size={14} />
              </button>
            </div>
          </div>

          <div className="p-4 sm:p-5 grid grid-cols-1 md:grid-cols-12 gap-5 items-start">
            <div className="md:col-span-5">
              <div className="w-full max-w-[360px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
                <Chessboard
                  options={{
                    id: 'opening-deviation-drill-board',
                    position: drillFen,
                    boardOrientation: drillRow.color,
                    allowDragging: !drillBusy && !drillFeedback,
                    onSquareClick: onDrillSquareClick,
                    onPieceDrop: onDrillPieceDrop,
                    squareStyles: drillSquareStyles,
                    arrows: drillArrows,
                    darkSquareStyle: { backgroundColor: '#B58863' },
                    lightSquareStyle: { backgroundColor: '#F0D9B5' },
                    showNotation: true,
                    animationDurationInMs: 180,
                  }}
                />
              </div>
            </div>

            <div className="md:col-span-7 space-y-3 text-xs">
              {drillBusy && (
                <div className="flex items-center gap-2 text-[#374151] bg-[#FAF9F7] border border-[#E5E5E0] rounded-lg px-3.5 py-2.5">
                  <Loader2 size={14} className="animate-spin" />
                  Evaluating your move with Stockfish (depth 12)...
                </div>
              )}

              {drillError && (
                <div role="alert" className="text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] rounded-lg px-3.5 py-2.5">
                  {drillError}
                </div>
              )}

              {drillFeedback && (
                <div
                  className={`rounded-lg p-3.5 border space-y-1.5 ${
                    drillFeedback.status === 'best'
                      ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#14532D]'
                      : drillFeedback.status === 'good'
                        ? 'bg-[#F0F9FF] border-[#BAE6FD] text-[#0C4A6E]'
                        : 'bg-[#FEF2F2] border-[#FECACA] text-[#7F1D1D]'
                  }`}
                >
                  <div className="font-semibold text-sm">{drillFeedback.message}</div>
                  {drillFeedback.pvSan.length > 0 && (
                    <div className="font-mono text-[11px] opacity-90">
                      Best line: {drillFeedback.pvSan.join(' ')}
                    </div>
                  )}
                </div>
              )}

              {!drillFeedback && !drillBusy && (
                <p className="text-[#5C6470]">
                  Drag a piece on the board to replay the opening position before your slip. Stockfish will compare your move to the engine’s top choice.
                </p>
              )}

              {drillPlan && (
                <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] p-3.5 space-y-2">
                  <div className="font-semibold text-[#14171A]">{drillPlan.label} — Core plan</div>
                  <p className="text-[#374151] leading-relaxed">{drillPlan.corePlan}</p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 text-[11px]">
                    <div>
                      <span className="font-semibold text-[#14171A]">Key squares: </span>
                      <span className="font-mono text-[#4B5563]">{drillPlan.keySquares}</span>
                    </div>
                    <div>
                      <span className="font-semibold text-[#14171A]">Pawn breaks: </span>
                      <span className="text-[#4B5563]">{drillPlan.pawnBreaks}</span>
                    </div>
                  </div>
                  <div className="text-[11px] text-[#92400E] bg-[#FFFBEB] border border-[#FDE68A] rounded px-2.5 py-1.5">
                    <span className="font-semibold">Watch out: </span>
                    {drillPlan.trapToAvoid}
                  </div>
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Selected Opening Plan Card */}
      {expandedRow && expandedPlan && (
        <section className="bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5 space-y-2.5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-[#14171A]">
                {expandedPlan.label} plan card
              </h3>
              <p className="text-xs text-[#6B7280] mt-0.5">
                Applies to {expandedRow.opening} ({expandedRow.color})
              </p>
            </div>
            <button
              type="button"
              onClick={() => setExpandedPlanKey(null)}
              aria-label="Close opening plan"
              className="h-7 w-7 inline-flex items-center justify-center rounded-md border border-[#E5E5E0] text-[#4B5563] hover:bg-[#F6F6F4] cursor-pointer"
            >
              <X size={13} />
            </button>
          </div>
          <p className="text-xs text-[#1F2937] leading-relaxed">{expandedPlan.corePlan}</p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1 text-xs">
            <div className="rounded-lg bg-[#FAF9F7] border border-[#EFEFEA] px-3 py-2">
              <div className="text-[11px] font-medium text-[#6B7280]">Key squares</div>
              <div className="mt-0.5 font-mono font-medium text-[#14171A]">{expandedPlan.keySquares}</div>
            </div>
            <div className="rounded-lg bg-[#FAF9F7] border border-[#EFEFEA] px-3 py-2">
              <div className="text-[11px] font-medium text-[#6B7280]">Pawn breaks</div>
              <div className="mt-0.5 font-medium text-[#14171A]">{expandedPlan.pawnBreaks}</div>
            </div>
            <div className="rounded-lg bg-[#FFFBEB] border border-[#FDE68A] px-3 py-2">
              <div className="text-[11px] font-medium text-[#92400E]">Typical trap to avoid</div>
              <div className="mt-0.5 text-[#78350F]">{expandedPlan.trapToAvoid}</div>
            </div>
          </div>
        </section>
      )}

      <section className="bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
        <div className="p-4 sm:p-5 border-b border-[#E5E5E0] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#14171A]">Openings performance</h2>
            <p className="mt-0.5 text-xs text-[#6B7280]">
              Tagged <span className="font-medium text-[#C81E1E]">Weak opening</span> after 3+ games when avg eval @10 is ≤ −1.00 or win rate is ≤ 35%. Smaller samples show <span className="font-medium text-[#B45309]">Low sample</span>.
            </p>
          </div>
          <div className="inline-flex items-center p-0.5 bg-[#F1F1ED] rounded-lg">
            {(['all', 'white', 'black'] as const).map((val) => (
              <button
                key={val}
                type="button"
                onClick={() => setColorFilter(val)}
                className={`px-3 py-1 text-xs font-medium rounded-md capitalize transition-colors cursor-pointer ${
                  colorFilter === val
                    ? 'bg-white text-[#14171A] shadow-xs'
                    : 'text-[#5C6470] hover:text-[#14171A]'
                }`}
              >
                {val}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse min-w-[780px] text-xs">
            <thead>
              <tr className="border-b border-[#E5E5E0] bg-[#FAF9F7] text-[11px] font-medium text-[#5C6470]">
                <th className="py-2.5 pl-4 pr-3">Opening</th>
                <th className="py-2.5 px-3">Color</th>
                <th className="py-2.5 px-3 text-right">Games</th>
                <th className="py-2.5 px-3 text-right">W / D / L</th>
                <th className="py-2.5 px-3 text-right">Avg eval @10</th>
                <th className="py-2.5 px-3">Out of book</th>
                <th className="py-2.5 pl-3 pr-4 text-right">Practice</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EFEFEA]">
              {visibleStats.map((row) => {
                const reasonLabels = row.flagReasons.map((r) =>
                  r === 'bad_eval' ? 'eval ≤ −1.00 @10' : '≤35% win rate',
                );
                const reasonText = reasonLabels.join(' · ');
                const plan = findOpeningPlan(row.opening, row.ecoCode);
                return (
                  <tr key={row.key} className="hover:bg-[#FAF9F7]">
                    <td className="py-3 pl-4 pr-3">
                      <div className="font-medium text-[#14171A] flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span>{row.opening}</span>
                        {row.flaggedWorst && (
                          <span
                            title={reasonText ? `Flagged because: ${reasonText}` : 'Flagged as a weak opening'}
                            className="text-[11px] font-semibold text-[#C81E1E]"
                          >
                            Weak opening{reasonText ? ` (${reasonText})` : ''}
                          </span>
                        )}
                        {!row.flaggedWorst && row.lowSampleWarning && (
                          <span
                            title={`Only ${row.games} ${row.games === 1 ? 'game' : 'games'} so far (${reasonText}). Play 3+ games before judging this opening.`}
                            className="text-[11px] font-medium text-[#B45309]"
                          >
                            Low sample ({row.games}g)
                          </span>
                        )}
                      </div>
                      {row.ecoCode && (
                        <div className="text-[11px] font-mono text-[#6B7280]">{row.ecoCode}</div>
                      )}
                    </td>
                    <td className="py-3 px-3 capitalize text-[#4B5563]">{row.color}</td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums text-[#14171A]">
                      {row.games}
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums text-[#4B5563]">
                      {row.wins} / {row.draws} / {row.losses} ({row.winRate}%)
                    </td>
                    <td className="py-3 px-3 text-right font-mono tabular-nums font-medium">
                      {row.avgEvalAfter10Pawns === null ? (
                        <span className="text-[#9CA3AF]">—</span>
                      ) : (
                        <span
                          className={
                            row.avgEvalAfter10Pawns <= -1
                              ? 'text-[#C81E1E]'
                              : row.avgEvalAfter10Pawns >= 1
                                ? 'text-[#15803D]'
                                : 'text-[#14171A]'
                          }
                        >
                          {row.avgEvalAfter10Pawns > 0
                            ? `+${row.avgEvalAfter10Pawns.toFixed(2)}`
                            : row.avgEvalAfter10Pawns.toFixed(2)}
                        </span>
                      )}
                    </td>
                    <td className="py-3 px-3">
                      {explorerNotes[row.key] ? (
                        <span className="text-[11px] text-[#4B5563]">{explorerNotes[row.key]}</span>
                      ) : (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => void handleCheckBook(row)}
                            disabled={checkingKey === row.key}
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-[#14171A] hover:underline disabled:opacity-50 cursor-pointer whitespace-nowrap"
                          >
                            {checkingKey === row.key && <Loader2 size={11} className="animate-spin" />}
                            Check explorer
                          </button>
                          {row.fallbackOutOfBookMove && (
                            <span className="text-[11px] text-[#6B7280] font-mono">
                              (≥100cp @ {row.fallbackOutOfBookMove.moveNumber}.
                              {row.fallbackOutOfBookMove.san})
                            </span>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="py-3 pl-3 pr-4 text-right">
                      <div className="inline-flex items-center justify-end gap-2">
                        {plan && (
                          <button
                            type="button"
                            onClick={() =>
                              setExpandedPlanKey((prev) => (prev === row.key ? null : row.key))
                            }
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded border border-[#E5E5E0] bg-white text-[#374151] hover:bg-[#F3F4F6] cursor-pointer whitespace-nowrap"
                          >
                            <BookOpen size={11} />
                            Plan
                          </button>
                        )}
                        {row.fallbackOutOfBookMove && (
                          <button
                            type="button"
                            onClick={() => handleOpenDrill(row)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold rounded bg-[#14171A] text-white hover:bg-[#2A2F36] cursor-pointer whitespace-nowrap"
                          >
                            <Swords size={11} />
                            Drill
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

        </>
      )}
    </div>
  );
}
