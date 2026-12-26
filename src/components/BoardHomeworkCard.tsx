/**
 * BoardHomeworkCard — feature 5: one position a day for the physical
 * magnetic board.
 *
 * The position is picked deterministically by date (day-of-year into
 * the pool), so it is stable all day. The pool prefers the user's own
 * flagged moves — a blunder first, then a mistake — each verified
 * legal with chess.js (the FEN loads, and the engine's best move is
 * actually legal from it). With no flagged moves in the analyses, it
 * falls back to a London lesson decision position. With neither, the
 * card says so instead of inventing a position.
 *
 * The board is a read-only diagram plus the FEN to set up off-screen.
 * The best move stays hidden until the user checks in as solved, so
 * the homework is a real exercise, not a spoiler.
 */

import { useEffect, useState } from 'react';
import { Chessboard } from 'react-chessboard';
import { CheckSquare, Copy, LayoutGrid, Square } from 'lucide-react';
import {
  loadBoardHomework,
  loadBoardHomeworkDone,
  pickBoardHomework,
  saveBoardHomework,
  saveBoardHomeworkDone,
  type BoardHomeworkPosition,
} from '../services/planFeatures.ts';
import { dateKey } from '../services/weeklyCheckIn.ts';
import type { GameAnalysisResult } from '../types/chess.ts';

interface BoardHomeworkCardProps {
  games: GameAnalysisResult[];
}

export function BoardHomeworkCard({ games }: BoardHomeworkCardProps) {
  const today = dateKey(new Date());
  const [position, setPosition] = useState<BoardHomeworkPosition | null>(() => loadBoardHomework(today));
  const [solved, setSolved] = useState<boolean>(() => loadBoardHomeworkDone(today));
  const [copied, setCopied] = useState(false);

  // Pick (and store) today's position on first visit of the day.
  useEffect(() => {
    if (position) return;
    const picked = pickBoardHomework(new Date(), games);
    if (picked) {
      saveBoardHomework(today, picked);
      setPosition(picked);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggleSolved = () => {
    const next = !solved;
    setSolved(next);
    saveBoardHomeworkDone(today, next);
  };

  const copyFen = () => {
    if (!position) return;
    void navigator.clipboard
      ?.writeText(position.fen)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 2000);
      })
      .catch(() => undefined);
  };

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
          <LayoutGrid size={14} className="text-[#5C6470]" aria-hidden="true" />
          Board homework — for your magnetic board
        </h3>
        <span className="text-[11px] text-[#6B7280]">
          {new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })}
        </span>
      </div>

      {!position ? (
        <p className="text-xs text-[#6B7280] leading-relaxed">
          No position to set up today — there are no analysed flagged moves in your games yet,
          and no London lesson position available. Analyse a few games in Review first.
        </p>
      ) : (
        <>
          <p className="text-xs text-[#1F2937] leading-relaxed">
            Set this up on your board and find the move. <span className="font-medium">{position.task}.</span>
          </p>
          <p className="text-[11px] text-[#6B7280]">{position.sourceLabel}</p>

          <div className="w-full max-w-[360px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
            <Chessboard
              options={{
                id: 'board-homework',
                position: position.fen,
                boardOrientation: position.sideToMove === 'black' ? 'black' : 'white',
                allowDragging: false,
                allowDrawingArrows: false,
                darkSquareStyle: { backgroundColor: '#B58863' },
                lightSquareStyle: { backgroundColor: '#F0D9B5' },
                showNotation: true,
                animationDurationInMs: 180,
              }}
            />
          </div>

          <div className="flex items-start gap-2">
            <code className="flex-1 min-w-0 break-all text-[11px] font-mono text-[#374151] bg-[#FAF9F7] border border-[#EFEFEA] rounded-lg px-2.5 py-2">
              {position.fen}
            </code>
            <button
              type="button"
              onClick={copyFen}
              className="shrink-0 inline-flex items-center gap-1 h-8 px-2.5 text-[11px] font-semibold text-[#14171A] border border-[#D1D5DB] rounded-lg hover:bg-[#F6F6F4] cursor-pointer"
            >
              <Copy size={12} aria-hidden="true" />
              {copied ? 'Copied' : 'Copy FEN'}
            </button>
          </div>

          <button
            type="button"
            onClick={toggleSolved}
            className="inline-flex items-center gap-2 text-xs font-medium text-[#374151] hover:text-[#14171A] cursor-pointer"
          >
            {solved ? (
              <CheckSquare size={16} className="text-[#16A34A]" />
            ) : (
              <Square size={16} className="text-[#9CA3AF]" />
            )}
            {solved ? 'Solved on my board — nice work' : 'I solved it on my board'}
          </button>

          {solved && (
            <div className="text-xs text-[#1F2937] bg-[#F0FDF4] border border-[#BBF7D0] rounded-lg px-3 py-2 space-y-1">
              <p>
                <span className="font-semibold">Best move: </span>
                <span className="font-mono font-semibold">{position.bestMoveSan ?? '—'}</span>
                {position.playedMoveSan && (
                  <span className="text-[#6B7280]">
                    {' '}· you played <span className="font-mono">{position.playedMoveSan}</span>
                  </span>
                )}
              </p>
              <p className="text-[11px] text-[#6B7280] leading-relaxed">
                Play the best move on your board, then the reply, and ask what changed — that is
                the lesson, not just the move.
              </p>
            </div>
          )}
          {!solved && (
            <p className="text-[11px] text-[#6B7280] leading-relaxed">
              The answer stays hidden until you check in — no peeking on the screen.
            </p>
          )}
        </>
      )}
    </section>
  );
}
