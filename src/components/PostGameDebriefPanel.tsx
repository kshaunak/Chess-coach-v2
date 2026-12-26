import { useMemo, useState } from 'react';
import { Dumbbell, HelpCircle, TrendingDown, X, Zap } from 'lucide-react';
import { buildPostGameDebrief, formatEvalCp } from '../services/postGameDebrief.ts';
import { formatMoveLabel } from '../services/analysisService.ts';
import { makeMoveKey, saveThoughtNote } from '../services/db.ts';
import type { EvaluatedMove, GameAnalysisResult } from '../types/chess.ts';

interface PostGameDebriefPanelProps {
  /** The most recently analysed game — the one that just finished. */
  game: GameAnalysisResult;
  /** Drill the debrief's move in Train (switches to the Train tab). */
  onDrillMove: (move: EvaluatedMove) => void;
  /** Open Train without a specific drill (clean games). */
  onGoToTrain: () => void;
}

function resultLabel(result: 'win' | 'loss' | 'draw'): string {
  return result === 'win' ? 'Won' : result === 'loss' ? 'Lost' : 'Drew';
}

export function PostGameDebriefPanel({ game, onDrillMove, onGoToTrain }: PostGameDebriefPanelProps) {
  const [dismissed, setDismissed] = useState(false);
  const debrief = useMemo(() => buildPostGameDebrief(game), [game]);
  // Socratic debrief — a coach asks what the student considered BEFORE
  // giving the verdict. The verdict (turning point, best move, remember
  // reason) stays hidden until the student answers or skips, and their
  // read is kept as a thought note on the turning-point move (the same
  // IndexedDB store the app already loads for games), so it survives a
  // reload and shows next to the verdict.
  const [revealed, setRevealed] = useState(false);
  const [answer, setAnswer] = useState('');
  const [savedAnswer, setSavedAnswer] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  if (dismissed || !debrief) return null;

  const { turningPoint, moveToRemember, drillMove } = debrief;
  const needsQuestion = !debrief.cleanGame && turningPoint !== null && !revealed;

  const revealVerdict = () => {
    const note = answer.trim();
    if (turningPoint && note) {
      void saveThoughtNote({
        key: makeMoveKey(turningPoint.gameId, turningPoint.ply),
        gameId: turningPoint.gameId,
        ply: turningPoint.ply,
        note,
        skipped: false,
        updatedAt: Date.now(),
      })
        .then(() => setSavedAnswer(note))
        .catch(() => {
          // The verdict still reveals: a storage failure must not block
          // the debrief, and the answer stays on screen for this session.
          setSavedAnswer(note);
          setSaveError('Your read could not be saved on this device.');
        });
    }
    setRevealed(true);
  };

  return (
    <section
      aria-label="Post-game debrief"
      className="bg-[#14171A] text-white rounded-xl p-5 space-y-4"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold flex items-center gap-2">
            <Zap size={15} className="text-[#F5C518]" />
            Post-game debrief — your latest game
          </h2>
          <p className="mt-1 text-xs text-white/70">
            {resultLabel(debrief.result)} vs {debrief.opponent} ({debrief.opponentRating}) ·{' '}
            {debrief.opening} · {debrief.timeClass} · {debrief.date}
          </p>
          <p className="mt-1 text-xs text-white/90">{debrief.summaryLine}</p>
        </div>
        <button
          type="button"
          onClick={() => setDismissed(true)}
          aria-label="Dismiss debrief"
          className="p-1.5 rounded-lg text-white/60 hover:text-white hover:bg-white/10 cursor-pointer shrink-0"
        >
          <X size={15} />
        </button>
      </div>

      {needsQuestion && turningPoint ? (
        <div className="bg-white/10 rounded-lg p-4 space-y-3">
          <p className="text-xs font-semibold flex items-center gap-1.5">
            <HelpCircle size={13} className="text-[#F5C518]" />
            Before the coach&apos;s verdict — what did you consider here?
          </p>
          <p className="text-xs text-white/70 leading-relaxed">
            The game turned on{' '}
            <span className="text-white font-medium">
              {formatMoveLabel(turningPoint.moveNumber, turningPoint.playerColor, turningPoint.playedMoveSan)}
            </span>
            . Before you see what the coach says, write what you were
            thinking at that moment — what you saw, what you missed, what
            you were worried about.
          </p>
          <textarea
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            rows={3}
            placeholder="e.g. I thought my queen was safe and wanted to attack on the kingside…"
            aria-label="What did you consider at the turning point?"
            className="w-full rounded-lg bg-white/10 border border-white/20 px-3 py-2 text-xs text-white placeholder:text-white/40 focus:outline-none focus:border-[#F5C518]"
          />
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={revealVerdict}
              className="h-9 px-4 inline-flex items-center gap-1.5 rounded-lg bg-white text-[#14171A] text-xs font-semibold hover:bg-[#EDEDEA] cursor-pointer"
            >
              Reveal the coach&apos;s read
            </button>
            <span className="text-[11px] text-white/50">
              Your answer is kept as a note on this move.
            </span>
          </div>
        </div>
      ) : (
        <>
          {savedAnswer && (
            <div className="bg-white/10 rounded-lg px-4 py-3 space-y-1">
              <p className="text-[11px] font-semibold uppercase tracking-wide text-white/60">
                Your read, before the verdict
              </p>
              <p className="text-xs text-white/90 leading-relaxed">{savedAnswer}</p>
              {saveError && (
                <p role="alert" className="text-[11px] text-[#FCA5A5]">{saveError}</p>
              )}
            </div>
          )}
          {debrief.cleanGame ? (
        <div className="bg-white/10 rounded-lg p-4 space-y-2">
          <p className="text-xs font-semibold">Nothing to fix from this game.</p>
          <p className="text-xs text-white/70 leading-relaxed">
            No mistakes or blunders were found. The best use of the next few minutes is
            re-testing an older blunder instead of replaying a clean game.
          </p>
          <button
            type="button"
            onClick={onGoToTrain}
            className="mt-1 h-9 px-4 inline-flex items-center gap-1.5 rounded-lg bg-white text-[#14171A] text-xs font-semibold hover:bg-[#EDEDEA] cursor-pointer"
          >
            <Dumbbell size={13} />
            Drill an older blunder
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {/* Turning point */}
          <div className="bg-white/10 rounded-lg p-4 space-y-1.5">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-white/60 flex items-center gap-1.5">
              <TrendingDown size={12} />
              Turning point
            </div>
            {turningPoint && (
              <>
                <p className="text-sm font-semibold">
                  {formatMoveLabel(turningPoint.moveNumber, turningPoint.playerColor, turningPoint.playedMoveSan)}
                </p>
                <p className="text-xs text-white/70 font-mono tabular-nums">
                  {formatEvalCp(turningPoint.evalBeforeCp)} → {formatEvalCp(turningPoint.evalAfterCp)}
                </p>
                <p className="text-xs text-white/70 leading-relaxed">
                  {turningPoint.bestMoveSan ? (
                    <>
                      Best was{' '}
                      <span className="text-white font-medium">
                        {formatMoveLabel(turningPoint.moveNumber, turningPoint.playerColor, turningPoint.bestMoveSan)}
                      </span>
                      .
                    </>
                  ) : (
                    'The best move is not stored for this game — drill it in Train to find it.'
                  )}
                </p>
              </>
            )}
          </div>

          {/* One move to remember */}
          <div className="bg-white/10 rounded-lg p-4 space-y-1.5">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-white/60">
              One move to remember
            </div>
            {moveToRemember && (
              <>
                <p className="text-sm font-semibold">
                  {moveToRemember.bestMoveSan ? (
                    <>
                      {formatMoveLabel(moveToRemember.moveNumber, moveToRemember.playerColor, moveToRemember.playedMoveSan)}
                      {' → '}
                      {formatMoveLabel(moveToRemember.moveNumber, moveToRemember.playerColor, moveToRemember.bestMoveSan)}
                    </>
                  ) : (
                    formatMoveLabel(moveToRemember.moveNumber, moveToRemember.playerColor, moveToRemember.playedMoveSan)
                  )}
                </p>
                <p className="text-xs text-white/70 leading-relaxed">{debrief.rememberReason}</p>
              </>
            )}
          </div>

          {/* One drill */}
          <div className="bg-white/10 rounded-lg p-4 space-y-2">
            <div className="text-[11px] font-semibold uppercase tracking-wide text-white/60 flex items-center gap-1.5">
              <Dumbbell size={12} />
              One drill from it
            </div>
            {drillMove ? (
              <>
                <p className="text-xs text-white/70 leading-relaxed">
                  Find the best move in the position before{' '}
                  <span className="text-white font-medium">
                    {formatMoveLabel(drillMove.moveNumber, drillMove.playerColor, drillMove.playedMoveSan)}
                  </span>
                  .
                </p>
                <button
                  type="button"
                  onClick={() => onDrillMove(drillMove)}
                  className="h-9 px-4 inline-flex items-center gap-1.5 rounded-lg bg-white text-[#14171A] text-xs font-semibold hover:bg-[#EDEDEA] cursor-pointer"
                >
                  <Dumbbell size={13} />
                  Drill this position
                </button>
              </>
            ) : (
              <p className="text-xs text-white/70">No drill from this game.</p>
            )}
          </div>
        </div>
      )}
        </>
      )}
    </section>
  );
}
