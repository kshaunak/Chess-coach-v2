import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import { Bot, GraduationCap, RotateCcw, Trophy } from 'lucide-react';
import type { PlayerColor } from '../types/chess.ts';
import {
  StockfishEngineWorker,
  type BotElo,
} from '../services/engineWorker.ts';
import { EvalBar } from './EvalBar.tsx';
import { playMoveSoundForSan } from '../utils/soundEffects.ts';
import { usePromotionPicker } from './PromotionPicker.tsx';
import type { PromotionPiece } from '../utils/promotion.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';

const STARTING_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
/** Depth for the live full-strength eval bar (same as the trainer's drill eval). */
const LIVE_EVAL_DEPTH = 12;

/**
 * The one bot game board in the app. The repertoire trainer used to
 * grow its own second board for "Play vs bot", and the analysis board
 * had none — both now render this component, so a bot game behaves
 * the same wherever it is started: a strength-limited bot engine on
 * its own worker (strength options never leak into evals), a
 * full-strength live eval bar on a second worker, colour choice,
 * game-over detection and Restart/End controls.
 *
 * A game starts from `initialFen` with `seedSans` already played
 * (tabiya moves, or the analysed line up to the position) — the
 * seeds are part of the game record and of `onGameEnded`'s SANs.
 * The turn is always read from the FEN, never from move parity, so
 * a game started mid-game (Black to move, say) still works.
 */

// ---------------------------------------------------------------------------
// Bot strength: the single source of truth. The trainer used to own
// this list and its localStorage key; both now live here and the
// trainer re-exports them, so the picker can never drift between the
// two boards.
// ---------------------------------------------------------------------------

/** Strengths offered by the bot-mode picker. Labels carry ≈ because
    the numbers are approximate (see engineWorker botStrengthConfig). */
export const BOT_ELO_CHOICES: Array<{ value: BotElo; label: string }> = [
  { value: 800, label: '≈800' },
  { value: 1000, label: '≈1000' },
  { value: 1200, label: '≈1200' },
  { value: 1400, label: '≈1400' },
  { value: 1600, label: '≈1600' },
  { value: 'full', label: 'Full strength' },
];

const DEFAULT_BOT_ELO: BotElo = 1200;
const BOT_ELO_STORAGE_KEY = 'chess_coach_bot_elo_v1';

export function loadBotElo(): BotElo {
  try {
    const raw = window.localStorage.getItem(BOT_ELO_STORAGE_KEY);
    if (raw === 'full') return 'full';
    const n = Number(raw);
    if (n === 800 || n === 1000 || n === 1200 || n === 1400 || n === 1600) return n;
    return DEFAULT_BOT_ELO;
  } catch {
    return DEFAULT_BOT_ELO;
  }
}

export function saveBotElo(elo: BotElo): void {
  try {
    window.localStorage.setItem(BOT_ELO_STORAGE_KEY, elo === 'full' ? 'full' : String(elo));
  } catch {
    // ignore storage errors
  }
}

export function botEloLabel(elo: BotElo): string {
  return elo === 'full' ? 'full strength' : `≈${elo}`;
}

// ---------------------------------------------------------------------------
// Small pure helpers. The trainer has its own copies of the move-number
// / score formatters (it also serves the Learn panel); these are the
// board's local copies so this file never imports the trainer.
// ---------------------------------------------------------------------------

/** Move number for a 1-based game ply — ply 1–2 are move 1, and so on. */
function moveNumberForPly(ply: number): number {
  return Math.floor((ply + 1) / 2);
}

/** "7...Be6" / "12. Nf3" — move number + SAN. */
function moveLabel(moveNumber: number, color: PlayerColor, san: string): string {
  return color === 'white' ? `${moveNumber}. ${san}` : `${moveNumber}...${san}`;
}

/** Engine score as pawns with sign ("+0.35" / "-1.24"); mate as "#3". */
function formatEngineScore(scoreCp: number, mate: number | null): string {
  if (mate !== null) return `#${mate}`;
  const pawns = scoreCp / 100;
  return `${pawns >= 0 ? '+' : ''}${pawns.toFixed(2)}`;
}

/** Stockfish scores from the side to move's perspective — flip it when
    it is the opponent's turn so the readout is always from your
    perspective. */
function playerPerspectiveEval(
  fen: string,
  res: { scoreCp: number; mate: number | null },
  playerColor: PlayerColor,
): { scoreCp: number; mate: number | null } {
  const turn = new Chess(fen).turn() === 'w' ? 'white' : 'black';
  if (turn === playerColor) return { scoreCp: res.scoreCp, mate: res.mate };
  return {
    scoreCp: -res.scoreCp,
    mate: res.mate !== null ? -res.mate : null,
  };
}

/** Live eval (player perspective) as White-perspective numbers for the
    eval bar: flip the sign when you play Black, so the bar and the
    numeric chip — both fed by the same live eval — can never disagree
    about the position. */
function barEvalWhitePerspective(
  evalForBoard: { scoreCp: number; mate: number | null },
  playerColor: PlayerColor,
): { scoreWhiteCp: number; mateWhite: number | null } {
  const sign = playerColor === 'white' ? 1 : -1;
  return {
    scoreWhiteCp: sign * evalForBoard.scoreCp,
    mateWhite: evalForBoard.mate !== null ? sign * evalForBoard.mate : null,
  };
}

/** One move played in a bot game. */
export interface BotPlayedMove {
  san: string;
  color: PlayerColor;
  from: string;
  to: string;
  fenAfter: string;
}

/** Replay a SAN list from `fen` into bot-game moves (with from/to
    squares), so a tabiya or an analysed line can seed a bot game:
    the board, the turn and the move list all start from the seeded
    position. Stops at the first illegal SAN — every seeded move is
    legal in its position. */
function replaySansToBotMoves(fen: string, sans: string[]): BotPlayedMove[] {
  const chess = new Chess(fen);
  const out: BotPlayedMove[] = [];
  for (const san of sans) {
    try {
      const played = chess.move(san);
      if (!played) break;
      out.push({
        san: played.san,
        color: played.color === 'w' ? 'white' : 'black',
        from: played.from,
        to: played.to,
        fenAfter: chess.fen(),
      });
    } catch {
      break;
    }
  }
  return out;
}

/** "1. e4 e5 2. Nf3" for a bot game's moves, for the end-of-game banner. */
function formatBotMoves(moves: BotPlayedMove[]): string {
  const parts: string[] = [];
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    if (m.color === 'white') {
      parts.push(`${Math.floor(i / 2) + 1}. ${m.san}`);
    } else {
      parts.push(m.san);
    }
  }
  return parts.join(' ');
}

/** Terminal result for a bot-game position, from the user's perspective — null while the game goes on. */
function botGameOverReason(fen: string, userColor: PlayerColor): string | null {
  try {
    const chess = new Chess(fen);
    if (chess.isCheckmate()) {
      const winner: PlayerColor = chess.turn() === 'w' ? 'black' : 'white';
      return winner === userColor ? 'Checkmate — you win!' : 'Checkmate — the bot wins.';
    }
    if (chess.isStalemate()) return 'Stalemate — draw.';
    if (chess.isInsufficientMaterial()) return 'Draw — insufficient material.';
    if (chess.isThreefoldRepetition()) return 'Draw — threefold repetition.';
    if (chess.isDraw()) return 'Draw.';
    return null;
  } catch {
    return null;
  }
}

export interface PlayVsBotBoardProps {
  /** FEN the game starts from (startpos, a tabiya, an analysed position, a drilled blunder). */
  initialFen: string;
  /** FEN the seed SANs replay from; default is the starting position. */
  seedFen?: string;
  /** Moves already played to reach `initialFen` — seeded into the game record. */
  seedSans?: string[];
  /** The colour the user plays; the bot plays the other side. */
  userColor: PlayerColor;
  /**
   * Expected line moves, in order (index = ply - 1), for the
   * "off the line" note. Omit for free games — there is no line to
   * be off from.
   */
  lineSans?: Array<{ san: string; color: PlayerColor }>;
  /** At this ply the engine's fix counts as on the line instead of the recorded move. */
  leakFix?: { ply: number; san: string } | null;
  /** Optional heading above the board (the trainer has its own header, so it omits this). */
  title?: string;
  subtitle?: string;
  /** Opening context card (name, why, main line, drill) shown while the game runs. */
  openingInfo?: { name: string; why: string; mainLine: string; drill: string };
  /** Board colours; default is the trainer's green/cream. */
  darkSquare?: string;
  lightSquare?: string;
  /** Hint shown under the game-over banner (defaults to a plain restart hint). */
  gameOverHint?: string;
  /** Called once when the game ends (checkmate/draw) or the user ends it. */
  onGameEnded?: (result: { gameSans: string[] }) => void;
  /** Extra action in the game-over banner (e.g. the Learn panel's opening review). */
  onReviewGame?: () => void;
  reviewGameLabel?: string;
  /** Leave the bot game (back to quiz / analysis). */
  onExit?: () => void;
  exitLabel?: string;
  /** "Next line" action (trainer only). */
  onNextLine?: () => void;
}

export function PlayVsBotBoard({
  initialFen,
  seedFen,
  seedSans,
  userColor,
  lineSans,
  leakFix,
  title,
  subtitle,
  openingInfo,
  darkSquare = '#739552',
  lightSquare = '#EBECD0',
  gameOverHint,
  onGameEnded,
  onReviewGame,
  reviewGameLabel,
  onExit,
  exitLabel,
  onNextLine,
}: PlayVsBotBoardProps) {
  const [botElo, setBotElo] = useState<BotElo>(() => loadBotElo());
  const [botMoves, setBotMoves] = useState<BotPlayedMove[]>(() =>
    replaySansToBotMoves(seedFen ?? STARTING_FEN, seedSans ?? []),
  );
  const [botThinking, setBotThinking] = useState(false);
  const [botOver, setBotOver] = useState<{ reason: string } | null>(null);
  const [botError, setBotError] = useState<string | null>(null);
  const [botOffLine, setBotOffLine] = useState<{ ply: number; expectedSan: string } | null>(null);
  /** Bumped by "Retry bot move" so the bot effect re-fires after a failure. */
  const [botMoveNonce, setBotMoveNonce] = useState(0);
  /** Generation token: a bot move that finishes after the game was
      reset, ended, or left must never be applied to the new game. */
  const botGameRef = useRef(0);

  // Live Stockfish eval of the position on the board, from your
  // perspective — updated as moves are played. The displayed eval is
  // always tied to its FEN, so a result for an older position is
  // never shown.
  const [liveEval, setLiveEval] = useState<{
    fen: string;
    scoreCp: number;
    mate: number | null;
  } | null>(null);
  const [liveEvalLoading, setLiveEvalLoading] = useState(false);
  const liveEvalReqRef = useRef(0);

  // The bot's own engine instance, separate from the full-strength
  // eval engine below: bot moves run strength-limited (Skill Level /
  // UCI_Elo), and those options stay set on the instance between
  // calls — a full-strength eval issued to a limited instance would
  // be wrong, so the two never share a worker. Both workers are
  // serialised through their own queue for the same single-threaded
  // reason, and both terminate when the board unmounts.
  const botWorkerRef = useRef<StockfishEngineWorker | null>(null);
  const getBotEngine = useCallback(() => {
    if (!botWorkerRef.current) {
      botWorkerRef.current = new StockfishEngineWorker();
    }
    return botWorkerRef.current;
  }, []);
  const botQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const queueBotMove = useCallback(
    <T,>(fn: () => Promise<T>): Promise<T> => {
      const run = botQueueRef.current.then(fn, fn);
      botQueueRef.current = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    [],
  );

  const evalWorkerRef = useRef<StockfishEngineWorker | null>(null);
  const getEvalEngine = useCallback(() => {
    if (!evalWorkerRef.current) {
      evalWorkerRef.current = new StockfishEngineWorker();
    }
    return evalWorkerRef.current;
  }, []);
  const evalQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const queueEval = useCallback(
    <T,>(fn: () => Promise<T>): Promise<T> => {
      const run = evalQueueRef.current.then(fn, fn);
      evalQueueRef.current = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    [],
  );

  useEffect(
    () => () => {
      botWorkerRef.current?.terminate();
      botWorkerRef.current = null;
      evalWorkerRef.current?.terminate();
      evalWorkerRef.current = null;
    },
    [],
  );

  // The game position: the last played move's FEN, or the starting
  // FEN before any move. Seeded moves already carry their FENs, so a
  // game started from a tabiya or a mid-game position is on the
  // right square from the first render.
  const botFen = useMemo(
    () =>
      botMoves.length === 0
        ? initialFen
        : (botMoves[botMoves.length - 1]?.fenAfter ?? initialFen),
    [botMoves, initialFen],
  );
  // The side to move always comes from the FEN, never from move
  // parity: a game seeded from a mid-game position may start with
  // Black to move after an even number of plies.
  const botTurnColor: PlayerColor = useMemo(() => {
    try {
      return new Chess(botFen).turn() === 'w' ? 'white' : 'black';
    } catch {
      return 'white';
    }
  }, [botFen]);
  const isBotUserTurn = !botOver && botTurnColor === userColor;
  const isBotThinkingTurn = !botOver && botTurnColor !== userColor;

  const liveEvalForBoard = liveEval && liveEval.fen === botFen ? liveEval : null;
  const barEval = liveEvalForBoard
    ? barEvalWhitePerspective(liveEvalForBoard, userColor)
    : null;

  // Live eval of the board position, from your perspective. Debounced
  // so fast move sequences collapse into one search for the settled
  // position, and the generation token drops results for positions
  // the user has already moved past.
  useEffect(() => {
    const fen = botFen;
    const req = ++liveEvalReqRef.current;
    setLiveEvalLoading(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await queueEval(() =>
            getEvalEngine().evaluatePosition(fen, LIVE_EVAL_DEPTH),
          );
          if (liveEvalReqRef.current !== req) return;
          setLiveEval({
            fen,
            ...playerPerspectiveEval(fen, res, userColor),
          });
        } catch {
          // Engine unavailable for this position: keep the previous
          // eval — it only displays when its FEN matches the board,
          // so nothing stale is ever shown.
        } finally {
          if (liveEvalReqRef.current === req) setLiveEvalLoading(false);
        }
      })();
    }, 400);
    return () => window.clearTimeout(timer);
  }, [botFen, userColor, getEvalEngine, queueEval]);

  // Signature of the last game reported via onGameEnded (see below).
  const reportedRef = useRef<string | null>(null);

  /** Restart the current bot game: seeds are re-played (a tabiya
      game restarts from its tabiya, a fresh game from the starting
      position, a position game from its starting position). */
  const restartBotGame = useCallback(() => {
    botGameRef.current += 1;
    reportedRef.current = null;
    setBotMoves(replaySansToBotMoves(seedFen ?? STARTING_FEN, seedSans ?? []));
    setBotThinking(false);
    setBotOver(null);
    setBotError(null);
    setBotOffLine(null);
  }, [seedFen, seedSans]);

  const endBotGame = useCallback(() => {
    if (botOver) return;
    botGameRef.current += 1;
    setBotThinking(false);
    setBotOver({ reason: 'Game ended — final position on the board.' });
  }, [botOver]);

  const handleSetBotElo = useCallback((elo: BotElo) => {
    setBotElo(elo);
    saveBotElo(elo);
  }, []);

  // Report a finished game back to the parent once, for the Learn
  // panel's post-game opening review (or any other consumer). The SAN
  // signature guards the re-renders while the game-over banner stays
  // up; ending the game via "End game" reports it too, exactly as
  // the trainer used to.
  useEffect(() => {
    if (!botOver || !onGameEnded) return;
    const sig = botMoves.map((m) => m.san).join(' ');
    if (reportedRef.current === sig) return;
    reportedRef.current = sig;
    onGameEnded({ gameSans: botMoves.map((m) => m.san) });
  }, [botOver, botMoves, onGameEnded]);

  // Bot's turn: ask the strength-limited bot worker for a move and
  // play it. The generation token drops the result when the game was
  // reset, ended, or left while the bot was thinking; a null move (no
  // PV at all) is an honest error with a retry, never an invented move.
  useEffect(() => {
    if (!isBotThinkingTurn || botThinking) {
      return;
    }
    const gameToken = botGameRef.current;
    const fen = botFen;
    const botColor = botTurnColor;
    setBotThinking(true);
    setBotError(null);
    void (async () => {
      try {
        const uci = await queueBotMove(() => getBotEngine().getBotMove(fen, botElo));
        if (botGameRef.current !== gameToken) return;
        if (!uci) {
          setBotError('The bot could not pick a move — tap Retry bot move to try again.');
          return;
        }
        const chess = new Chess(fen);
        let played;
        try {
          played = chess.move({
            from: uci.slice(0, 2),
            to: uci.slice(2, 4),
            promotion: uci.length > 4 ? (uci[4] as PromotionPiece) : undefined,
          });
        } catch {
          played = null;
        }
        if (!played) {
          setBotError('The bot could not pick a move — tap Retry bot move to try again.');
          return;
        }
        playMoveSoundForSan(played.san);
        setBotMoves((prev) => [
          ...prev,
          {
            san: played.san,
            color: botColor,
            from: played.from,
            to: played.to,
            fenAfter: chess.fen(),
          },
        ]);
        const over = botGameOverReason(chess.fen(), userColor);
        if (over) setBotOver({ reason: over });
      } catch {
        if (botGameRef.current !== gameToken) return;
        setBotError('The bot could not move right now — tap Retry bot move to try again.');
      } finally {
        if (botGameRef.current === gameToken) setBotThinking(false);
      }
    })();
  }, [
    isBotThinkingTurn,
    botThinking,
    botFen,
    botTurnColor,
    botElo,
    botMoveNonce,
    userColor,
    getBotEngine,
    queueBotMove,
  ]);

  /**
   * The user's move in a bot game: any legal move is accepted. With a
   * line attached, leaving the recorded line only sets the "off the
   * line" note (cleared again when a later move rejoins it); at the
   * leak ply the engine's fix counts as on the line, not a deviation.
   * The bot then replies.
   */
  const executeBotDrop = useCallback(
    (sourceSquare: string, targetSquare: string, promotion: PromotionPiece): boolean => {
      if (!isBotUserTurn || botThinking || botOver) {
        return false;
      }
      const board = new Chess(botFen);
      let played;
      try {
        played = board.move({ from: sourceSquare, to: targetSquare, promotion });
      } catch {
        return false;
      }
      if (!played) return false;

      playMoveSoundForSan(played.san);
      const ply = botMoves.length + 1;
      if (!lineSans) {
        // A free game (or a tabiya / position game) has no line to be off from.
        setBotOffLine(null);
      } else {
        const lineMove = lineSans[ply - 1];
        if (lineMove && lineMove.color === userColor) {
          const isLeakPly = leakFix !== undefined && leakFix !== null && leakFix.ply === ply;
          const expectedSan = isLeakPly && leakFix ? leakFix.san : lineMove.san;
          setBotOffLine(played.san === expectedSan ? null : { ply, expectedSan });
        } else {
          // Past the recorded line: nothing left to be off from.
          setBotOffLine(null);
        }
      }
      setBotMoves((prev) => [
        ...prev,
        {
          san: played.san,
          color: userColor,
          from: played.from,
          to: played.to,
          fenAfter: board.fen(),
        },
      ]);
      const over = botGameOverReason(board.fen(), userColor);
      if (over) setBotOver({ reason: over });
      return true;
    },
    [
      isBotUserTurn,
      botThinking,
      botOver,
      botFen,
      botMoves.length,
      lineSans,
      leakFix,
      userColor,
    ],
  );

  const { requestPromotion: requestBotPromotion, promotionPicker: botPromotionPicker } =
    usePromotionPicker(
      useCallback(
        (from: string, to: string, piece: PromotionPiece) => {
          void executeBotDrop(from, to, piece);
        },
        [executeBotDrop],
      ),
    );

  const handleBotDrop = useCallback(
    (sourceSquare: string, targetSquare: string | null): boolean => {
      if (!isBotUserTurn || botThinking || botOver || !targetSquare) {
        return false;
      }
      if (requestBotPromotion(botFen, sourceSquare, targetSquare)) return false;
      return executeBotDrop(sourceSquare, targetSquare, 'q');
    },
    [isBotUserTurn, botThinking, botOver, requestBotPromotion, botFen, executeBotDrop],
  );

  /** Bot mode: one arrow for the bot's last move, so its reply is visible. */
  const botArrows = useMemo(() => {
    const last = botMoves[botMoves.length - 1];
    if (!last || last.color === userColor) return [];
    return [{ startSquare: last.from, endSquare: last.to, color: '#0284C7' }];
  }, [botMoves, userColor]);

  const {
    onSquareClick: onBotSquareClick,
    onPieceDrop: onBotPieceDrop,
    squareStyles: botSquareStyles,
  } = useClickToMove({
    fen: botFen,
    enabled: isBotUserTurn && !botThinking && !botOver,
    turnColor: userColor,
    onMove: (from, to) => handleBotDrop(from, to),
  });

  return (
    <div className="space-y-3">
      {botPromotionPicker}
      {(title || subtitle) && (
        <div>
          {title && <h3 className="text-sm font-semibold text-[#14171A]">{title}</h3>}
          {subtitle && (
            <p className="text-xs text-[#5C6470] mt-0.5 tabular-nums">{subtitle}</p>
          )}
        </div>
      )}

      {/* Opening practice: name, main line and key ideas for the
          opening in play, so the aim is visible while the game runs. */}
      {openingInfo && (
        <div className="rounded-lg bg-[#F0F9FF] border border-[#BAE6FD] px-3.5 py-3 text-xs text-[#0C4A6E] space-y-1.5">
          <div className="font-semibold text-[#082F49]">
            {openingInfo.name} — what to aim for
          </div>
          <p className="leading-relaxed">{openingInfo.why}</p>
          <p className="font-mono text-[11px] text-[#075985]">
            Main line: {openingInfo.mainLine}
          </p>
          <p className="text-[11px] leading-relaxed">Practice: {openingInfo.drill}</p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <label className="inline-flex items-center gap-1.5 text-xs text-[#5C6470]">
          <Bot size={13} />
          Bot strength
          <select
            value={botElo === 'full' ? 'full' : String(botElo)}
            onChange={(e) => {
              const v = e.target.value;
              handleSetBotElo(v === 'full' ? 'full' : (Number(v) as BotElo));
            }}
            className="h-8 rounded-lg border border-[#D1D5DB] bg-white px-2 text-xs font-medium text-[#14171A] cursor-pointer"
            aria-label="Bot strength"
          >
            {BOT_ELO_CHOICES.map((c) => (
              <option key={String(c.value)} value={String(c.value)}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <span
          className="font-mono text-[11px] text-[#6B7280] tabular-nums"
          title="Live Stockfish eval of the position on the board, from your perspective (depth 12)"
        >
          Eval{' '}
          {liveEvalForBoard
            ? formatEngineScore(liveEvalForBoard.scoreCp, liveEvalForBoard.mate)
            : liveEvalLoading
              ? 'evaluating…'
              : '—'}
        </span>
        <span className="font-mono text-[11px] text-[#6B7280] tabular-nums">
          {botMoves.length} {botMoves.length === 1 ? 'ply' : 'plies'} played
        </span>
      </div>
      <p className="text-[11px] text-[#6B7280]">
        The bot replies as {botEloLabel(botElo)} — strengths are approximate
        (Stockfish&apos;s own scale, not a human rating). Changing strength
        applies to the bot&apos;s next move. The live eval bar still uses
        full-strength Stockfish.
      </p>

      {/* Live eval bar beside the board — the same shared bar Review
          uses, fed by the same live eval as the header chip, so the
          two always agree. White's share sits at the bottom when you
          play White, at the top when the board is flipped for Black. */}
      <div className="w-full max-w-[440px] mx-auto flex items-stretch gap-2">
        <div className="w-5 sm:w-6 shrink-0">
          <EvalBar
            orientation="vertical"
            scoreWhiteCp={barEval?.scoreWhiteCp ?? null}
            mateWhite={barEval?.mateWhite ?? null}
            loading={liveEvalLoading && !liveEvalForBoard}
            whiteAtBottom={userColor === 'white'}
            title={
              liveEvalForBoard
                ? `Stockfish eval (depth 12): ${formatEngineScore(liveEvalForBoard.scoreCp, liveEvalForBoard.mate)} from your perspective`
                : liveEvalLoading
                  ? 'Stockfish eval — evaluating…'
                  : 'Stockfish eval — no eval yet'
            }
          />
        </div>
        <div className="flex-1 min-w-0 aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
          <Chessboard
            options={{
              id: 'play-vs-bot-board',
              position: botFen,
              boardOrientation: userColor,
              allowDragging: isBotUserTurn && !botThinking && !botOver,
              onSquareClick: onBotSquareClick,
              onPieceDrop: onBotPieceDrop,
              squareStyles: botSquareStyles,
              arrows: botArrows,
              darkSquareStyle: { backgroundColor: darkSquare },
              lightSquareStyle: { backgroundColor: lightSquare },
              showNotation: true,
              animationDurationInMs: 180,
            }}
          />
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={restartBotGame}
            className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
          >
            <RotateCcw size={12} />
            Restart game
          </button>
          <button
            type="button"
            onClick={endBotGame}
            disabled={!!botOver}
            className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] disabled:opacity-45 cursor-pointer"
          >
            End game
          </button>
          {onExit && (
            <button
              type="button"
              onClick={onExit}
              className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
            >
              {exitLabel ?? 'Exit game'}
            </button>
          )}
        </div>

        {onNextLine && (
          <button
            type="button"
            onClick={onNextLine}
            className="h-8 px-3.5 inline-flex items-center gap-1 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
          >
            Next line
            <span aria-hidden="true">›</span>
          </button>
        )}
      </div>

      {botOver ? (
        <div className="rounded-lg bg-[#F0FDF4] border border-[#BBF7D0] px-3.5 py-3 flex items-start gap-2.5 text-xs text-[#14532D]">
          <Trophy size={16} className="shrink-0 mt-0.5 text-[#15803D]" />
          <div>
            <div className="font-semibold text-sm">{botOver.reason}</div>
            <p className="mt-0.5 font-mono text-[11px] opacity-90">
              {formatBotMoves(botMoves) || 'No moves played yet.'}
            </p>
            <p className="mt-1 text-[11px] opacity-90">
              {gameOverHint ?? 'Restart the game to play again.'}
            </p>
            {onReviewGame && (
              <button
                type="button"
                onClick={onReviewGame}
                className="mt-2.5 h-8 px-3.5 inline-flex items-center gap-1.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
              >
                <GraduationCap size={13} />
                {reviewGameLabel ?? "See your coach's opening review"}
              </button>
            )}
          </div>
        </div>
      ) : botError ? (
        <div
          role="alert"
          className="rounded-lg bg-[#FEF2F2] border border-[#FECACA] px-3.5 py-2.5 text-xs text-[#7F1D1D] flex items-start justify-between gap-2"
        >
          <span>{botError}</span>
          <button
            type="button"
            onClick={() => {
              setBotError(null);
              setBotMoveNonce((n) => n + 1);
            }}
            className="shrink-0 h-7 px-2.5 rounded-lg border border-[#D1D5DB] bg-white text-[#14171A] font-medium hover:bg-[#F3F4F6] cursor-pointer"
          >
            Retry bot move
          </button>
        </div>
      ) : botThinking ? (
        <p className="text-xs text-[#5C6470]">Bot ({botEloLabel(botElo)}) is thinking…</p>
      ) : botOffLine ? (
        <div className="rounded-lg bg-[#FFFBEB] border border-[#FDE68A] px-3.5 py-2.5 text-xs text-[#92400E]">
          Off the line — your line continues{' '}
          {moveLabel(moveNumberForPly(botOffLine.ply), userColor, botOffLine.expectedSan)}{' '}
          here. Keep playing — the bot replies as {botEloLabel(botElo)}, not with the book
          move.
        </div>
      ) : (
        <p className="text-xs text-[#5C6470]">
          {isBotUserTurn
            ? `Your turn (${userColor}) — play a move; the bot replies as ${botEloLabel(botElo)}.`
            : 'Bot to move…'}
        </p>
      )}
    </div>
  );
}
