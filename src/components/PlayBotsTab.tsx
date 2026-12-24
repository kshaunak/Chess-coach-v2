import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import {
  CheckCircle2,
  Copy,
  Flag,
  Lightbulb,
  Loader2,
  RotateCcw,
  Swords,
  Undo2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { CHESS_BOTS, pickBotMove, type ChessBot } from '../data/bots.ts';
import type { PlayerColor } from '../types/chess.ts';
import { firstLegalMoveUci, legalMoveUci, StockfishEngineWorker } from '../services/engineWorker.ts';
import { usePromotionPicker } from './PromotionPicker.tsx';
import type { PromotionPiece } from '../utils/promotion.ts';
import {
  getSoundEnabled,
  playChessSound,
  playMoveSoundForSan,
  setSoundEnabled,
} from '../utils/soundEffects.ts';
import { useBoardTheme } from '../utils/boardTheme.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';
import { AnalysisAndLocalBoard } from './AnalysisAndLocalBoard.tsx';

type TimeControlId = 'untimed' | '3+0' | '5+0' | '10+0' | '15+10';
type ColorChoice = 'white' | 'black' | 'random';

interface BotRecord {
  wins: number;
  draws: number;
  losses: number;
}

type BotRecordMap = Record<string, BotRecord>;

const BOT_RECORDS_KEY = 'chess_coach_bot_records_v1';
export const BOT_RECORDS_CHANGE_EVENT = 'chess-coach-bot-records-change';
const TIME_CONTROLS: Array<{ id: TimeControlId; label: string; baseSec: number; incSec: number }> = [
  { id: 'untimed', label: 'Untimed', baseSec: 0, incSec: 0 },
  { id: '3+0', label: '3 min', baseSec: 180, incSec: 0 },
  { id: '5+0', label: '5 min', baseSec: 300, incSec: 0 },
  { id: '10+0', label: '10 min', baseSec: 600, incSec: 0 },
  { id: '15+10', label: '15 | 10', baseSec: 900, incSec: 10 },
];

const PIECE_VALUES: Record<string, number> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
};

export function loadBotRecords(): BotRecordMap {
  try {
    const raw = window.localStorage.getItem(BOT_RECORDS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as BotRecordMap;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function mergeCloudBotRecords(remote: Record<string, unknown>): BotRecordMap {
  const cur = loadBotRecords();
  const next: BotRecordMap = { ...cur };
  for (const [botId, val] of Object.entries(remote)) {
    if (!val || typeof val !== 'object') continue;
    const r = val as Partial<BotRecord>;
    const existing = next[botId] ?? { wins: 0, draws: 0, losses: 0 };
    next[botId] = {
      wins: Math.max(existing.wins, typeof r.wins === 'number' ? r.wins : 0),
      draws: Math.max(existing.draws, typeof r.draws === 'number' ? r.draws : 0),
      losses: Math.max(existing.losses, typeof r.losses === 'number' ? r.losses : 0),
    };
  }
  try {
    window.localStorage.setItem(BOT_RECORDS_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
  window.dispatchEvent(new CustomEvent(BOT_RECORDS_CHANGE_EVENT, { detail: next }));
  return next;
}

function saveBotRecords(map: BotRecordMap): void {
  try {
    window.localStorage.setItem(BOT_RECORDS_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
  window.dispatchEvent(new CustomEvent(BOT_RECORDS_CHANGE_EVENT, { detail: map }));
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function computeMaterialDiff(fen: string): { whiteLead: number; blackLead: number } {
  const board = fen.split(' ')[0] ?? '';
  let white = 0;
  let black = 0;
  for (const ch of board) {
    const lower = ch.toLowerCase();
    const val = PIECE_VALUES[lower];
    if (!val) continue;
    if (ch === lower) black += val;
    else white += val;
  }
  return {
    whiteLead: Math.max(0, white - black),
    blackLead: Math.max(0, black - white),
  };
}

export function PlayBotsTab() {
  const [playMode, setPlayMode] = useState<'bots' | 'analysis' | 'local'>('bots');
  const [boardTheme] = useBoardTheme();
  const [selectedBotId, setSelectedBotId] = useState<string>(CHESS_BOTS[2].id); // Sam 1000 default
  const [colorChoice, setColorChoice] = useState<ColorChoice>('white');
  const [timeControlId, setTimeControlId] = useState<TimeControlId>('10+0');
  const [botRecords, setBotRecords] = useState<BotRecordMap>(() => loadBotRecords());
  const [soundEnabled, setSoundEnabledState] = useState<boolean>(() => getSoundEnabled());

  useEffect(() => {
    const onRecords = (e: Event) => {
      const detail = (e as CustomEvent<BotRecordMap>).detail;
      if (detail) setBotRecords(detail);
    };
    window.addEventListener(BOT_RECORDS_CHANGE_EVENT, onRecords);
    return () => window.removeEventListener(BOT_RECORDS_CHANGE_EVENT, onRecords);
  }, []);

  const activeBot: ChessBot = useMemo(
    () => CHESS_BOTS.find((b) => b.id === selectedBotId) ?? CHESS_BOTS[0],
    [selectedBotId],
  );
  const activeTc = useMemo(
    () => TIME_CONTROLS.find((tc) => tc.id === timeControlId) ?? TIME_CONTROLS[0],
    [timeControlId],
  );

  // Live game state
  const [gameActive, setGameActive] = useState(false);
  const [playerColor, setPlayerColor] = useState<PlayerColor>('white');
  const [fen, setFen] = useState(() => new Chess().fen());
  const [fenHistory, setFenHistory] = useState<string[]>([]);
  const [movesSan, setMovesSan] = useState<string[]>([]);
  const [lastMove, setLastMove] = useState<{ from: string; to: string } | null>(null);
  const [hintArrow, setHintArrow] = useState<{ from: string; to: string } | null>(null);
  const [gameResult, setGameResult] = useState<{
    outcome: 'win' | 'draw' | 'loss';
    reason: string;
  } | null>(null);
  const [botThinking, setBotThinking] = useState(false);
  const [hintLoading, setHintLoading] = useState(false);
  const [copiedPgn, setCopiedPgn] = useState(false);
  const [whiteClock, setWhiteClock] = useState<number>(activeTc.baseSec);
  const [blackClock, setBlackClock] = useState<number>(activeTc.baseSec);

  const engineRef = useRef<StockfishEngineWorker | null>(null);
  const botAbortRef = useRef<AbortController | null>(null);
  const recordedRef = useRef(false);

  // Clock snapshots parallel to fenHistory: clocks at the moment each
  // position was reached, so a takeback restores the clocks exactly instead
  // of leaving increment/time-spent from undone moves on the clock.
  const whiteClockRef = useRef(activeTc.baseSec);
  const blackClockRef = useRef(activeTc.baseSec);
  const clockHistoryRef = useRef<Array<{ white: number; black: number }>>([]);
  useEffect(() => {
    whiteClockRef.current = whiteClock;
  }, [whiteClock]);
  useEffect(() => {
    blackClockRef.current = blackClock;
  }, [blackClock]);
  const pushClockSnapshot = useCallback(() => {
    clockHistoryRef.current.push({
      white: whiteClockRef.current,
      black: blackClockRef.current,
    });
  }, []);

  const getEngine = useCallback(() => {
    if (!engineRef.current) {
      engineRef.current = new StockfishEngineWorker();
    }
    return engineRef.current;
  }, []);

  useEffect(() => {
    return () => {
      botAbortRef.current?.abort();
      engineRef.current?.terminate();
      engineRef.current = null;
    };
  }, []);

  const recordOutcome = useCallback(
    (botId: string, outcome: 'win' | 'draw' | 'loss') => {
      if (recordedRef.current) return;
      recordedRef.current = true;
      setBotRecords((prev) => {
        const cur = prev[botId] ?? { wins: 0, draws: 0, losses: 0 };
        const next: BotRecordMap = {
          ...prev,
          [botId]: {
            wins: cur.wins + (outcome === 'win' ? 1 : 0),
            draws: cur.draws + (outcome === 'draw' ? 1 : 0),
            losses: cur.losses + (outcome === 'loss' ? 1 : 0),
          },
        };
        saveBotRecords(next);
        return next;
      });
    },
    [],
  );

  const finishIfTerminal = useCallback(
    (chess: Chess, activePlayerColor: PlayerColor, botId: string): boolean => {
      if (!chess.isGameOver()) return false;
      if (chess.isCheckmate()) {
        const winner: PlayerColor = chess.turn() === 'w' ? 'black' : 'white';
        const outcome = winner === activePlayerColor ? 'win' : 'loss';
        setGameResult({
          outcome,
          reason: outcome === 'win' ? 'Checkmate — you win!' : 'Checkmate — bot wins.',
        });
        recordOutcome(botId, outcome);
        playChessSound(outcome === 'win' ? 'brilliant' : 'blunder');
        return true;
      }
      const reason = chess.isStalemate()
        ? 'Draw by stalemate'
        : chess.isThreefoldRepetition()
          ? 'Draw by repetition'
          : chess.isInsufficientMaterial()
            ? 'Draw by insufficient material'
            : 'Draw by 50-move rule';
      setGameResult({ outcome: 'draw', reason });
      recordOutcome(botId, 'draw');
      return true;
    },
    [recordOutcome],
  );

  const startGame = useCallback(
    (botOverride?: ChessBot) => {
      botAbortRef.current?.abort();
      botAbortRef.current = null;
      recordedRef.current = false;

      const resolvedColor: PlayerColor =
        colorChoice === 'random' ? (Math.random() < 0.5 ? 'white' : 'black') : colorChoice;
      const start = new Chess();
      setPlayerColor(resolvedColor);
      setFen(start.fen());
      setFenHistory([]);
      setMovesSan([]);
      setLastMove(null);
      setHintArrow(null);
      setGameResult(null);
      setBotThinking(false);
      setHintLoading(false);
      setCopiedPgn(false);
      setWhiteClock(activeTc.baseSec);
      setBlackClock(activeTc.baseSec);
      clockHistoryRef.current = [];
      setGameActive(true);
      if (botOverride) setSelectedBotId(botOverride.id);
    },
    [activeTc.baseSec, colorChoice],
  );

  const turnColor: PlayerColor = fen.split(' ')[1] === 'b' ? 'black' : 'white';
  const isPlayerTurn = gameActive && !gameResult && turnColor === playerColor;

  // Clock countdown — ticks the side to move only, never more. Flag-fall is
  // detected in a separate effect below: deciding the game inside a state
  // updater (as before) is a side effect in the updater and can fire twice.
  useEffect(() => {
    if (!gameActive || gameResult || activeTc.baseSec <= 0 || movesSan.length === 0) return;
    const timer = window.setInterval(() => {
      if (turnColor === 'white') {
        setWhiteClock((c) => Math.max(0, c - 1));
      } else {
        setBlackClock((c) => Math.max(0, c - 1));
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activeTc.baseSec, gameActive, gameResult, movesSan.length, turnColor]);

  // Flag-fall: the side to move hit zero. The loser is whoever's clock ran
  // out — never the other side — and the increment is already credited on
  // each move, so a clock at zero really is out of time.
  useEffect(() => {
    if (!gameActive || gameResult || activeTc.baseSec <= 0 || movesSan.length === 0) return;
    const whiteFlagged = whiteClock <= 0 && turnColor === 'white';
    const blackFlagged = blackClock <= 0 && turnColor === 'black';
    if (!whiteFlagged && !blackFlagged) return;
    const loserIsPlayer =
      (whiteFlagged && playerColor === 'white') || (blackFlagged && playerColor === 'black');
    const outcome = loserIsPlayer ? 'loss' : 'win';
    setGameResult({
      outcome,
      reason: loserIsPlayer ? 'You ran out of time.' : 'Bot ran out of time!',
    });
    recordOutcome(activeBot.id, outcome);
    playChessSound(outcome === 'win' ? 'success' : 'blunder');
  }, [activeBot.id, activeTc.baseSec, blackClock, gameActive, gameResult, movesSan.length, playerColor, recordOutcome, turnColor, whiteClock]);

  // Bot turn runner
  useEffect(() => {
    if (!gameActive || gameResult || turnColor === playerColor) return;
    const controller = new AbortController();
    botAbortRef.current = controller;
    setBotThinking(true);
    setHintArrow(null);

    const run = async () => {
      // Applies a validated UCI move to the board. Returns false when there
      // is no legal move to play (game already over).
      const applyUci = (uci: string): boolean => {
        const chess = new Chess(fen);
        let moved;
        try {
          moved = chess.move({
            from: uci.slice(0, 2),
            to: uci.slice(2, 4),
            promotion: uci.length > 4 ? uci[4] : undefined,
          });
        } catch {
          return false;
        }
        if (!moved) return false;

        // Snapshot the clocks before this move, then credit the mover's
        // increment — exactly once, to the side that just moved.
        pushClockSnapshot();
        if (activeTc.incSec > 0) {
          if (turnColor === 'white') setWhiteClock((c) => c + activeTc.incSec);
          else setBlackClock((c) => c + activeTc.incSec);
        }

        const nextFen = chess.fen();
        setFenHistory((h) => [...h, fen]);
        setMovesSan((m) => [...m, moved.san]);
        setLastMove({ from: moved.from, to: moved.to });
        setFen(nextFen);
        playMoveSoundForSan(moved.san);
        finishIfTerminal(chess, playerColor, activeBot.id);
        return true;
      };

      try {
        await new Promise((r) => window.setTimeout(r, activeBot.thinkDelayMs));
        if (controller.signal.aborted) return;

        let uci: string | null = null;
        try {
          const moveChoice = await pickBotMove(fen, activeBot, getEngine(), controller.signal);
          if (moveChoice) {
            uci = `${moveChoice.from}${moveChoice.to}${moveChoice.promotion ?? ''}`;
          }
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') return;
          // Engine failed (timeout/crash): fall through to a legal move
          // below instead of abandoning the bot's turn.
        }
        if (controller.signal.aborted) return;

        // Validate every engine move as legal before applying it. An
        // illegal engine move used to throw out of chess.move() here, and
        // with no state change the effect never re-ran — the game hung on
        // the bot's turn forever. Now an illegal/stale move is replaced by
        // any legal move, and the game always progresses.
        if (!legalMoveUci(fen, uci)) {
          uci = firstLegalMoveUci(fen);
        }
        if (!uci) {
          // No legal moves: close the game out instead of hanging.
          finishIfTerminal(new Chess(fen), playerColor, activeBot.id);
          return;
        }
        if (!applyUci(uci)) {
          finishIfTerminal(new Chess(fen), playerColor, activeBot.id);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        // Last resort: never leave the bot's turn hanging on an unexpected
        // error — play any legal move, or end the game if there is none.
        const fallbackUci = firstLegalMoveUci(fen);
        if (fallbackUci) {
          applyUci(fallbackUci);
        } else {
          finishIfTerminal(new Chess(fen), playerColor, activeBot.id);
        }
      } finally {
        if (botAbortRef.current === controller) {
          botAbortRef.current = null;
          setBotThinking(false);
        }
      }
    };

    void run();
    return () => {
      controller.abort();
    };
  }, [activeBot, activeTc.incSec, fen, finishIfTerminal, gameActive, gameResult, getEngine, playerColor, pushClockSnapshot, turnColor]);

  const executePlayerMove = useCallback(
    (from: string, to: string, promotion: PromotionPiece): boolean => {
      if (!isPlayerTurn || botThinking) return false;
      const chess = new Chess(fen);
      let moved;
      try {
        moved = chess.move({ from, to, promotion });
      } catch {
        return false;
      }
      if (!moved) return false;

      // Snapshot the clocks before this move, then credit the mover's
      // increment — exactly once, to the side that just moved.
      pushClockSnapshot();
      if (activeTc.incSec > 0) {
        if (turnColor === 'white') setWhiteClock((c) => c + activeTc.incSec);
        else setBlackClock((c) => c + activeTc.incSec);
      }

      setHintArrow(null);
      setFenHistory((h) => [...h, fen]);
      setMovesSan((m) => [...m, moved.san]);
      setLastMove({ from: moved.from, to: moved.to });
      setFen(chess.fen());
      playMoveSoundForSan(moved.san);
      finishIfTerminal(chess, playerColor, activeBot.id);
      return true;
    },
    [activeBot.id, activeTc.incSec, botThinking, fen, finishIfTerminal, isPlayerTurn, playerColor, pushClockSnapshot, turnColor],
  );

  const { requestPromotion, promotionPicker } = usePromotionPicker(
    useCallback(
      (from: string, to: string, piece: PromotionPiece) => {
        void executePlayerMove(from, to, piece);
      },
      [executePlayerMove],
    ),
  );

  const handlePlayerDrop = useCallback(
    (sourceSquare: string, targetSquare: string | null): boolean => {
      if (!isPlayerTurn || botThinking || !targetSquare) return false;
      // Promotion: ask which piece instead of auto-queening; cancelling the
      // picker cancels the move.
      if (requestPromotion(fen, sourceSquare, targetSquare)) return false;
      return executePlayerMove(sourceSquare, targetSquare, 'q');
    },
    [botThinking, executePlayerMove, fen, isPlayerTurn, requestPromotion],
  );

  const handleTakeback = () => {
    if (botThinking || gameResult || fenHistory.length === 0) return;
    const stepsBack = fenHistory.length >= 2 && isPlayerTurn ? 2 : 1;
    const targetIdx = Math.max(0, fenHistory.length - stepsBack);
    // Restore the clocks as they were at the position we return to, so the
    // increment and time spent on the undone moves do not stay on the clock.
    const snap = clockHistoryRef.current[targetIdx];
    setFen(fenHistory[targetIdx]);
    setFenHistory((h) => h.slice(0, targetIdx));
    clockHistoryRef.current = clockHistoryRef.current.slice(0, targetIdx);
    if (snap) {
      setWhiteClock(snap.white);
      setBlackClock(snap.black);
    }
    setMovesSan((m) => m.slice(0, targetIdx));
    setLastMove(null);
    setHintArrow(null);
  };

  const handleHint = async () => {
    if (!isPlayerTurn || hintLoading || botThinking) return;
    setHintLoading(true);
    try {
      const res = await getEngine().evaluatePosition(fen, 10);
      if (res.bestMoveUci && res.bestMoveUci.length >= 4) {
        setHintArrow({
          from: res.bestMoveUci.slice(0, 2),
          to: res.bestMoveUci.slice(2, 4),
        });
      }
    } catch {
      // ignore hint failure
    } finally {
      setHintLoading(false);
    }
  };

  const handleResign = () => {
    if (!gameActive || gameResult) return;
    botAbortRef.current?.abort();
    setBotThinking(false);
    setGameResult({ outcome: 'loss', reason: 'You resigned.' });
    recordOutcome(activeBot.id, 'loss');
    playChessSound('blunder');
  };

  const buildPgn = (): string => {
    const chess = new Chess();
    for (const san of movesSan) {
      try {
        chess.move(san);
      } catch {
        break;
      }
    }
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, '.');
    chess.header(
      'Event',
      'Chess Coach Bot Match',
      'Date',
      today,
      'White',
      playerColor === 'white' ? 'You' : `${activeBot.name} (${activeBot.rating})`,
      'Black',
      playerColor === 'black' ? 'You' : `${activeBot.name} (${activeBot.rating})`,
      'Result',
      gameResult
        ? gameResult.outcome === 'draw'
          ? '1/2-1/2'
          : (gameResult.outcome === 'win' && playerColor === 'white') ||
              (gameResult.outcome === 'loss' && playerColor === 'black')
            ? '1-0'
            : '0-1'
        : '*',
    );
    return chess.pgn();
  };

  const handleCopyPgn = async () => {
    try {
      await navigator.clipboard.writeText(buildPgn());
      setCopiedPgn(true);
      window.setTimeout(() => setCopiedPgn(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const material = useMemo(() => computeMaterialDiff(fen), [fen]);
  const moveRows = useMemo(() => {
    const rows: Array<{ moveNumber: number; white?: string; black?: string }> = [];
    for (let i = 0; i < movesSan.length; i += 2) {
      rows.push({
        moveNumber: Math.floor(i / 2) + 1,
        white: movesSan[i],
        black: movesSan[i + 1],
      });
    }
    return rows;
  }, [movesSan]);

  const baseSquareStyles = useMemo<Record<string, React.CSSProperties>>(() => {
    if (!lastMove) return {};
    return {
      [lastMove.from]: { backgroundColor: 'rgba(245, 210, 70, 0.42)' },
      [lastMove.to]: { backgroundColor: 'rgba(245, 210, 70, 0.52)' },
    };
  }, [lastMove]);

  const { onSquareClick, onPieceDrop, squareStyles } = useClickToMove({
    fen,
    enabled: isPlayerTurn && !botThinking && gameActive && !gameResult,
    turnColor: playerColor,
    onMove: (source, target) => handlePlayerDrop(source, target),
    customSquareStyles: baseSquareStyles,
  });

  const arrows = hintArrow
    ? [{ startSquare: hintArrow.from, endSquare: hintArrow.to, color: '#2563EB' }]
    : [];

  const beatenCount = CHESS_BOTS.filter((b) => (botRecords[b.id]?.wins ?? 0) > 0).length;
  const topClock = playerColor === 'white' ? blackClock : whiteClock;
  const bottomClock = playerColor === 'white' ? whiteClock : blackClock;
  const topLead = playerColor === 'white' ? material.blackLead : material.whiteLead;
  const bottomLead = playerColor === 'white' ? material.whiteLead : material.blackLead;

  return (
    <div className="space-y-5">
      {promotionPicker}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="Play mode"
          className="inline-flex p-0.5 bg-[#EFEFEA] rounded-lg"
        >
          {([
            ['bots', 'Play vs. Bots'],
            ['analysis', 'Analysis & PGN'],
            ['local', 'Pass & Play'],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={playMode === id}
              onClick={() => setPlayMode(id)}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                playMode === id
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-[#5C6470] hover:text-[#14171A]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <span className="text-xs text-[#6B7280]">
          {playMode === 'bots'
            ? 'Challenge Stockfish bots from 400 to 2400'
            : playMode === 'analysis'
              ? 'Free board with live top 3 Stockfish arrows & FEN/PGN import'
              : 'Local 2-player game with clocks & auto-flip'}
        </span>
      </div>

      {playMode !== 'bots' ? (
        <AnalysisAndLocalBoard mode={playMode} />
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {/* Left: Bot Ladder */}
      <aside className="lg:col-span-3 bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-[#E5E5E0] bg-[#FAF9F7] flex items-center justify-between">
          <h2 className="text-xs font-semibold text-[#14171A] uppercase tracking-wide">
            Bots ({beatenCount}/{CHESS_BOTS.length} beaten)
          </h2>
        </div>
        <ul className="divide-y divide-[#EFEFEA] max-h-[540px] overflow-y-auto">
          {CHESS_BOTS.map((bot) => {
            const isSelected = bot.id === activeBot.id;
            const rec = botRecords[bot.id];
            const beaten = (rec?.wins ?? 0) > 0;
            return (
              <li key={bot.id}>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedBotId(bot.id);
                    if (gameActive && !gameResult && movesSan.length === 0) {
                      startGame(bot);
                    }
                  }}
                  className={`w-full text-left px-3.5 py-2.5 flex items-center gap-3 transition-colors cursor-pointer ${
                    isSelected ? 'bg-[#F0FDF4]' : 'hover:bg-[#FAF9F7]'
                  }`}
                >
                  <div
                    className="h-9 w-9 rounded-lg flex items-center justify-center text-white text-xs font-extrabold shrink-0"
                    style={{ backgroundColor: bot.avatarBg }}
                  >
                    {bot.initials}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="text-xs font-semibold text-[#14171A] truncate flex items-center gap-1">
                        {bot.name}
                        {beaten && <CheckCircle2 size={12} className="text-[#16A34A] shrink-0" />}
                      </span>
                      <span className="font-mono text-[11px] font-bold text-[#4B5563] tabular-nums">
                        {bot.rating}
                      </span>
                    </div>
                    <div className="text-[11px] text-[#6B7280] flex items-center justify-between gap-1">
                      <span className="truncate">{bot.title}</span>
                      {rec && (
                        <span className="font-mono text-[10px] tabular-nums shrink-0">
                          {rec.wins}-{rec.draws}-{rec.losses}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      </aside>

      {/* Center: Board + Player Bars */}
      <section className="lg:col-span-5 bg-white border border-[#E5E5E0] rounded-xl p-4 space-y-3">
        {/* Opponent bar */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className="h-8 w-8 rounded-md flex items-center justify-center text-white text-[11px] font-extrabold shrink-0"
              style={{ backgroundColor: activeBot.avatarBg }}
            >
              {activeBot.initials}
            </div>
            <div className="min-w-0">
              <div className="text-xs font-semibold text-[#14171A] truncate flex items-center gap-1.5">
                {activeBot.name} <span className="font-mono text-[#6B7280]">({activeBot.rating})</span>
                {botThinking && <Loader2 size={12} className="animate-spin text-[#16A34A]" />}
              </div>
              {topLead > 0 && (
                <div className="text-[10px] font-mono text-[#5C6470] tabular-nums">
                  +{topLead}
                </div>
              )}
            </div>
          </div>
          {activeTc.baseSec > 0 && (
            <div
              className={`px-2.5 py-1 rounded-md font-mono text-sm font-bold tabular-nums ${
                gameActive && turnColor !== playerColor
                  ? 'bg-[#14171A] text-white'
                  : 'bg-[#F1F1ED] text-[#374151]'
              }`}
            >
              {formatClock(topClock)}
            </div>
          )}
        </div>

        {/* Board */}
        <div className="w-full max-w-[460px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
          <Chessboard
            options={{
              id: 'play-bots-board',
              position: fen,
              boardOrientation: playerColor,
              allowDragging: isPlayerTurn && !botThinking,
              onSquareClick,
              onPieceDrop,
              arrows,
              squareStyles,
              darkSquareStyle: { backgroundColor: boardTheme.dark },
              lightSquareStyle: { backgroundColor: boardTheme.light },
              showNotation: true,
              animationDurationInMs: 160,
            }}
          />
        </div>

        {/* Player bar */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="h-8 w-8 rounded-md bg-[#14171A] text-white flex items-center justify-center text-[11px] font-bold">
              YOU
            </div>
            <div>
              <div className="text-xs font-semibold text-[#14171A]">
                You ({playerColor === 'white' ? 'White' : 'Black'})
              </div>
              {bottomLead > 0 && (
                <div className="text-[10px] font-mono text-[#5C6470] tabular-nums">
                  +{bottomLead}
                </div>
              )}
            </div>
          </div>
          {activeTc.baseSec > 0 && (
            <div
              className={`px-2.5 py-1 rounded-md font-mono text-sm font-bold tabular-nums ${
                gameActive && turnColor === playerColor
                  ? 'bg-[#14171A] text-white'
                  : 'bg-[#F1F1ED] text-[#374151]'
              }`}
            >
              {formatClock(bottomClock)}
            </div>
          )}
        </div>
      </section>

      {/* Right: Match Setup / Live Controls / Move List */}
      <aside className="lg:col-span-4 space-y-4">
        <div className="bg-white border border-[#E5E5E0] rounded-xl p-4 space-y-4">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
                <Swords size={15} className="text-[#16A34A]" />
                {activeBot.name} · {activeBot.rating}
              </h3>
              <p className="mt-1 text-xs text-[#5C6470] leading-relaxed">{activeBot.bio}</p>
            </div>
            <button
              type="button"
              onClick={() => {
                const next = !soundEnabled;
                setSoundEnabled(next);
                setSoundEnabledState(next);
              }}
              title={soundEnabled ? 'Mute sounds' : 'Enable sounds'}
              aria-label={soundEnabled ? 'Mute sounds' : 'Enable sounds'}
              className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-[#E5E5E0] text-[#4B5563] hover:bg-[#F3F4F6] cursor-pointer shrink-0"
            >
              {soundEnabled ? <Volume2 size={15} /> : <VolumeX size={15} />}
            </button>
          </div>

          {!gameActive || gameResult ? (
            <div className="space-y-3">
              {gameResult && (
                <div
                  className={`rounded-lg px-3.5 py-2.5 border text-xs font-semibold ${
                    gameResult.outcome === 'win'
                      ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#14532D]'
                      : gameResult.outcome === 'loss'
                        ? 'bg-[#FEF2F2] border-[#FECACA] text-[#7F1D1D]'
                        : 'bg-[#F8F8F6] border-[#E5E5E0] text-[#374151]'
                  }`}
                >
                  {gameResult.reason}
                </div>
              )}

              <div className="space-y-1.5">
                <span className="text-[11px] font-semibold text-[#5C6470]">Play as</span>
                <div className="grid grid-cols-3 gap-1.5">
                  {(['white', 'random', 'black'] as const).map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setColorChoice(c)}
                      className={`h-8 rounded-md text-xs font-medium capitalize border cursor-pointer ${
                        colorChoice === c
                          ? 'bg-[#14171A] text-white border-[#14171A]'
                          : 'bg-[#FAF9F7] text-[#374151] border-[#E5E5E0] hover:bg-[#EFEFEA]'
                      }`}
                    >
                      {c}
                    </button>
                  ))}
                </div>
              </div>

              <div className="space-y-1.5">
                <span className="text-[11px] font-semibold text-[#5C6470]">Time control</span>
                <div className="flex flex-wrap gap-1.5">
                  {TIME_CONTROLS.map((tc) => (
                    <button
                      key={tc.id}
                      type="button"
                      onClick={() => setTimeControlId(tc.id)}
                      className={`h-8 px-2.5 rounded-md text-xs font-medium border cursor-pointer ${
                        timeControlId === tc.id
                          ? 'bg-[#14171A] text-white border-[#14171A]'
                          : 'bg-[#FAF9F7] text-[#374151] border-[#E5E5E0] hover:bg-[#EFEFEA]'
                      }`}
                    >
                      {tc.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => startGame()}
                  className="flex-1 h-10 rounded-lg bg-[#81B64C] text-[#14171A] text-sm font-bold hover:bg-[#91C65D] cursor-pointer"
                >
                  {gameResult ? 'Rematch' : `Play ${activeBot.name}`}
                </button>
                {movesSan.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleCopyPgn()}
                    className="h-10 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
                  >
                    <Copy size={13} />
                    {copiedPgn ? 'Copied' : 'PGN'}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleTakeback}
                disabled={botThinking || fenHistory.length === 0}
                className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] disabled:opacity-40 cursor-pointer"
              >
                <Undo2 size={13} />
                Takeback
              </button>
              <button
                type="button"
                onClick={() => void handleHint()}
                disabled={!isPlayerTurn || hintLoading}
                className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] disabled:opacity-40 cursor-pointer"
              >
                {hintLoading ? <Loader2 size={13} className="animate-spin" /> : <Lightbulb size={13} />}
                Hint
              </button>
              <button
                type="button"
                onClick={handleResign}
                className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#FECACA] bg-[#FEF2F2] text-xs font-medium text-[#991B1B] hover:bg-[#FEE2E2] cursor-pointer"
              >
                <Flag size={13} />
                Resign
              </button>
              <button
                type="button"
                onClick={() => startGame()}
                className="h-8 px-2.5 inline-flex items-center gap-1 rounded-lg border border-[#E5E5E0] bg-[#FAF9F7] text-xs font-medium text-[#4B5563] hover:bg-[#EFEFEA] cursor-pointer"
              >
                <RotateCcw size={12} />
                New
              </button>
            </div>
          )}
        </div>

        {/* Move List */}
        <div className="bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
          <div className="px-4 py-2.5 border-b border-[#E5E5E0] bg-[#FAF9F7] flex items-center justify-between">
            <span className="text-xs font-semibold text-[#14171A]">Moves</span>
            {movesSan.length > 0 && (
              <button
                type="button"
                onClick={() => void handleCopyPgn()}
                className="text-[11px] font-medium text-[#5C6470] hover:text-[#14171A] inline-flex items-center gap-1 cursor-pointer"
              >
                <Copy size={11} />
                {copiedPgn ? 'Copied' : 'Copy PGN'}
              </button>
            )}
          </div>
          {moveRows.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-[#6B7280]">
              {gameActive ? 'Make your first move on the board.' : 'Pick a bot and click Play to start.'}
            </p>
          ) : (
            <div className="max-h-[260px] overflow-y-auto divide-y divide-[#F3F3EE] font-mono text-xs tabular-nums">
              {moveRows.map((row) => (
                <div
                  key={row.moveNumber}
                  className="grid grid-cols-[40px_1fr_1fr] px-3.5 py-1.5"
                >
                  <span className="text-[#9CA3AF]">{row.moveNumber}.</span>
                  <span className="text-[#14171A] font-medium">{row.white ?? ''}</span>
                  <span className="text-[#374151]">{row.black ?? ''}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </aside>
        </div>
      )}
    </div>
  );
}
