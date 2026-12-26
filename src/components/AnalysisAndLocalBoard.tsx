import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import {
  Bot,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Copy,
  Loader2,
  RotateCcw,
  RotateCw,
  Sparkles,
  Upload,
} from 'lucide-react';
import { StockfishEngineWorker } from '../services/engineWorker.ts';
import type { MultiPvLine, PlayerColor } from '../types/chess.ts';
import { formatEvalCp } from '../services/analysisService.ts';
import { useBoardTheme } from '../utils/boardTheme.ts';
import { playChessSound, playMoveSoundForSan } from '../utils/soundEffects.ts';
import { usePromotionPicker } from './PromotionPicker.tsx';
import type { PromotionPiece } from '../utils/promotion.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';
import { PlayVsBotBoard } from './PlayVsBotBoard.tsx';

const STARTING_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const ARROW_COLORS = ['#16A34A', '#2563EB', '#D97706'];

function evalWinBarPct(scoreCp: number): number {
  const clamped = Math.max(-900, Math.min(900, scoreCp));
  return Math.max(4, Math.min(96, 50 + (clamped / 900) * 46));
}

/**
 * A bot game a parent wants this board to open — e.g. a Review game
 * position or a drilled blunder. `nonce` changes on every request so
 * re-playing the same position still opens a fresh game.
 */
export interface AnalysisBoardBotGameRequest {
  fen: string;
  /** FEN the seed SANs replay from; default is the starting position. */
  seedFen?: string;
  /** Moves already played to reach `fen` — seeded into the game record. */
  seedSans?: string[];
  userColor: PlayerColor;
  title?: string;
  subtitle?: string;
  nonce: number;
}

export interface AnalysisAndLocalBoardProps {
  /** Open a bot game from this position (see above). Not passed by
      the Review tab yet — the Analyse-mode "Play this position vs
      bot" action covers analysed and pasted positions today. */
  initialBotGame?: AnalysisBoardBotGameRequest | null;
  /** Called once a request has been taken over, so the parent can clear its copy. */
  onInitialBotGameHandled?: () => void;
}

interface BotGameSession {
  key: number;
  fen: string;
  seedFen?: string;
  seedSans?: string[];
  userColor: PlayerColor;
  title: string;
  subtitle?: string;
}

export function AnalysisAndLocalBoard({
  initialBotGame,
  onInitialBotGameHandled,
}: AnalysisAndLocalBoardProps = {}) {
  const [boardTheme] = useBoardTheme();
  const [positions, setPositions] = useState<string[]>([STARTING_FEN]);
  const [movesSan, setMovesSan] = useState<string[]>([]);
  const [plyIndex, setPlyIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);

  const [engineOn, setEngineOn] = useState(true);
  const [depth, setDepth] = useState(14);
  const [lines, setLines] = useState<MultiPvLine[]>([]);
  const [evaluating, setEvaluating] = useState(false);
  const [importText, setImportText] = useState('');
  const [importError, setImportError] = useState<string | null>(null);
  const [copiedLabel, setCopiedLabel] = useState<'fen' | 'pgn' | null>(null);

  // Board mode: 'analyse' is the free engine board as before;
  // 'bot' is the one shared PlayVsBotBoard. The analysis position
  // (positions/movesSan/plyIndex) is untouched by a bot game, so
  // coming back to analysis shows exactly the position you left.
  const [mode, setMode] = useState<'analyse' | 'bot'>('analyse');
  const [botGame, setBotGame] = useState<BotGameSession | null>(null);
  /** Colour chooser for "Play this position vs bot". */
  const [botChooserOpen, setBotChooserOpen] = useState(false);

  const startBotGame = useCallback(
    (game: Omit<BotGameSession, 'key'>) => {
      setBotGame({ ...game, key: Date.now() });
      setBotChooserOpen(false);
      setMode('bot');
    },
    [],
  );

  // Take over a parent-requested bot game (Review position, drilled
  // blunder). Handled once per nonce, so a parent re-render never
  // re-opens the same game.
  const botRequestNonceRef = useRef(-1);
  useEffect(() => {
    if (!initialBotGame) return;
    if (botRequestNonceRef.current === initialBotGame.nonce) return;
    botRequestNonceRef.current = initialBotGame.nonce;
    startBotGame({
      fen: initialBotGame.fen,
      seedFen: initialBotGame.seedFen,
      seedSans: initialBotGame.seedSans,
      userColor: initialBotGame.userColor,
      title: initialBotGame.title ?? 'Play this position vs bot',
      subtitle: initialBotGame.subtitle,
    });
    onInitialBotGameHandled?.();
  }, [initialBotGame, onInitialBotGameHandled, startBotGame]);

  /** Back to analysis: the bot game ends (its board unmounts) and
      the analysis position is exactly where it was left. */
  const exitBotGame = useCallback(() => {
    setMode('analyse');
    setBotGame(null);
  }, []);

  const engineRef = useRef<StockfishEngineWorker | null>(null);
  const evalAbortRef = useRef<AbortController | null>(null);

  const currentFen = positions[plyIndex] ?? STARTING_FEN;
  const turn = currentFen.split(' ')[1] === 'b' ? 'black' : 'white';

  /** Play the current analysis position vs the bot, as the given
      colour. The analysed line up to the current ply seeds the game,
      so the game record includes how the position was reached; if it
      is the bot's turn at this position, the bot moves first. */
  const startBotGameFromPosition = useCallback(
    (colour: PlayerColor) => {
      startBotGame({
        fen: currentFen,
        seedFen: positions[0] ?? STARTING_FEN,
        seedSans: movesSan.slice(0, plyIndex),
        userColor: colour,
        title: 'Play this position vs bot',
        subtitle: `${plyIndex} ${plyIndex === 1 ? 'ply' : 'plies'} in · you play ${colour}`,
      });
    },
    [currentFen, movesSan, plyIndex, positions, startBotGame],
  );

  useEffect(() => {
    return () => {
      evalAbortRef.current?.abort();
      engineRef.current?.terminate();
      engineRef.current = null;
    };
  }, []);

  useEffect(() => {
    // In bot mode the shared board runs its own live eval on its own
    // worker — the analysis engine stays idle until you come back.
    if (mode !== 'analyse') {
      evalAbortRef.current?.abort();
      setEvaluating(false);
      return;
    }
    if (!engineOn) {
      evalAbortRef.current?.abort();
      setLines([]);
      setEvaluating(false);
      return;
    }

    const chess = new Chess(currentFen);
    if (chess.isGameOver()) {
      setLines([]);
      setEvaluating(false);
      return;
    }

    evalAbortRef.current?.abort();
    const controller = new AbortController();
    evalAbortRef.current = controller;
    setEvaluating(true);

    const timer = window.setTimeout(() => {
      if (!engineRef.current) {
        engineRef.current = new StockfishEngineWorker();
      }
      engineRef.current
        .evaluateMultiPv(currentFen, depth, 3, controller.signal)
        .then((res) => {
          if (!controller.signal.aborted) {
            setLines(res);
          }
        })
        .catch(() => {
          // ignore aborts
        })
        .finally(() => {
          if (evalAbortRef.current === controller) {
            setEvaluating(false);
          }
        });
    }, 180);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [currentFen, depth, engineOn, mode]);

  const gameOverState = useMemo(() => {
    const chess = new Chess(currentFen);
    if (chess.isCheckmate()) {
      return `Checkmate — ${chess.turn() === 'w' ? 'Black' : 'White'} wins!`;
    }
    if (chess.isStalemate()) return 'Draw by stalemate';
    if (chess.isThreefoldRepetition()) return 'Draw by repetition';
    if (chess.isInsufficientMaterial()) return 'Draw by insufficient material';
    if (chess.isDraw()) return 'Draw by 50-move rule';
    return null;
  }, [currentFen]);

  const handleReset = useCallback(() => {
    evalAbortRef.current?.abort();
    setPositions([STARTING_FEN]);
    setMovesSan([]);
    setPlyIndex(0);
    setImportError(null);
    setLines([]);
    setFlipped(false);
  }, []);

  const executePieceDrop = useCallback(
    (sourceSquare: string, targetSquare: string, promotion: PromotionPiece): boolean => {
      const chess = new Chess(currentFen);
      let moved;
      try {
        moved = chess.move({ from: sourceSquare, to: targetSquare, promotion });
      } catch {
        return false;
      }
      if (!moved) return false;

      const nextFen = chess.fen();
      setPositions((prev) => [...prev.slice(0, plyIndex + 1), nextFen]);
      setMovesSan((prev) => [...prev.slice(0, plyIndex), moved.san]);
      setPlyIndex((i) => i + 1);
      playMoveSoundForSan(moved.san);

      if (chess.isCheckmate()) {
        playChessSound('brilliant');
      }
      return true;
    },
    [currentFen, plyIndex],
  );

  const { requestPromotion, promotionPicker } = usePromotionPicker(
    useCallback(
      (from: string, to: string, piece: PromotionPiece) => {
        void executePieceDrop(from, to, piece);
      },
      [executePieceDrop],
    ),
  );

  const handlePieceDrop = useCallback(
    (sourceSquare: string, targetSquare: string | null): boolean => {
      if (!targetSquare) return false;
      if (requestPromotion(currentFen, sourceSquare, targetSquare)) return false;
      return executePieceDrop(sourceSquare, targetSquare, 'q');
    },
    [currentFen, executePieceDrop, requestPromotion],
  );

  const handleLoadImport = () => {
    const raw = importText.trim();
    if (!raw) {
      setImportError('Paste a FEN or PGN first.');
      return;
    }

    try {
      const fenProbe = new Chess(raw);
      setPositions([fenProbe.fen()]);
      setMovesSan([]);
      setPlyIndex(0);
      setImportError(null);
      setFlipped(fenProbe.turn() === 'b');
      return;
    } catch {
      // fall through to PGN parsing
    }

    try {
      const loader = new Chess();
      loader.loadPgn(raw, { strict: false });
      const history = loader.history({ verbose: true });
      if (history.length === 0) {
        setImportError('Could not recognize a valid FEN or PGN.');
        return;
      }
      const replay = new Chess();
      const posList: string[] = [replay.fen()];
      const sanList: string[] = [];
      for (const m of history) {
        const applied = replay.move(m);
        if (!applied) break;
        posList.push(replay.fen());
        sanList.push(applied.san);
      }
      setPositions(posList);
      setMovesSan(sanList);
      setPlyIndex(posList.length - 1);
      setImportError(null);
    } catch {
      setImportError('Could not parse that FEN or PGN.');
    }
  };

  const buildPgn = (): string => {
    const chess = new Chess(positions[0] ?? STARTING_FEN);
    for (const san of movesSan) {
      try {
        chess.move(san);
      } catch {
        break;
      }
    }
    return chess.pgn();
  };

  const handleCopy = async (kind: 'fen' | 'pgn') => {
    try {
      await navigator.clipboard.writeText(kind === 'fen' ? currentFen : buildPgn());
      setCopiedLabel(kind);
      window.setTimeout(() => setCopiedLabel(null), 1600);
    } catch {
      // ignore clipboard errors
    }
  };

  const arrows = useMemo(() => {
    if (!engineOn) return [];
    return lines
      .slice(0, 3)
      .map((line, i) => {
        const uci = line.pvUci[0];
        if (!uci || uci.length < 4) return null;
        return {
          startSquare: uci.slice(0, 2),
          endSquare: uci.slice(2, 4),
          color: ARROW_COLORS[i] ?? '#16A34A',
        };
      })
      .filter((a): a is { startSquare: string; endSquare: string; color: string } => a !== null);
  }, [engineOn, lines]);

  const topScoreCp = useMemo(() => {
    if (lines.length === 0) return 0;
    return turn === 'white' ? lines[0].scoreCp : -lines[0].scoreCp;
  }, [lines, turn]);

  const moveRows = useMemo(() => {
    const rows: Array<{ moveNumber: number; white?: string; black?: string; wIdx: number; bIdx: number }> = [];
    for (let i = 0; i < movesSan.length; i += 2) {
      rows.push({
        moveNumber: Math.floor(i / 2) + 1,
        white: movesSan[i],
        black: movesSan[i + 1],
        wIdx: i + 1,
        bIdx: i + 2,
      });
    }
    return rows;
  }, [movesSan]);

  const whiteBarPct = evalWinBarPct(topScoreCp);

  const { onSquareClick, onPieceDrop, squareStyles } = useClickToMove({
    fen: currentFen,
    enabled: !gameOverState,
    onMove: (from, to) => handlePieceDrop(from, to),
  });

  // Bot mode is the one shared board: same strength picker, live
  // eval bar, game-over detection and controls as the trainer's bot
  // games. The analysis position is preserved underneath, so going
  // back to analysis shows exactly the position you left.
  if (mode === 'bot' && botGame) {
    return (
      <PlayVsBotBoard
        key={botGame.key}
        initialFen={botGame.fen}
        seedFen={botGame.seedFen}
        seedSans={botGame.seedSans}
        userColor={botGame.userColor}
        title={botGame.title}
        subtitle={botGame.subtitle}
        darkSquare={boardTheme.dark}
        lightSquare={boardTheme.light}
        gameOverHint="Restart the game to play this position again, or go back to analysis."
        onExit={exitBotGame}
        exitLabel="Back to analysis"
      />
    );
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
      {promotionPicker}
      <section className="lg:col-span-6 bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5 space-y-3">
        {engineOn && (
          <div className="flex items-center gap-2">
            <div className="flex-1 h-4 rounded-sm overflow-hidden bg-[#262522] border border-[#D6CFC2] relative">
              <div
                className="h-full bg-[#F3F4F6] transition-all duration-300"
                style={{ width: `${whiteBarPct}%` }}
              />
            </div>
            <span className="font-mono text-xs font-bold text-[#14171A] tabular-nums w-14 text-right">
              {lines.length > 0 ? formatEvalCp(topScoreCp) : evaluating ? '…' : '0.00'}
            </span>
          </div>
        )}


        <div className="w-full max-w-[480px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
          <Chessboard
            options={{
              id: 'live-analysis-board',
              position: currentFen,
              boardOrientation: flipped ? 'black' : 'white',
              allowDragging: !gameOverState,
              onSquareClick,
              onPieceDrop,
              squareStyles,
              arrows,
              darkSquareStyle: { backgroundColor: boardTheme.dark },
              lightSquareStyle: { backgroundColor: boardTheme.light },
              showNotation: true,
              animationDurationInMs: 160,
            }}
          />
        </div>


        <div className="max-w-[480px] mx-auto flex flex-wrap items-center justify-between gap-2">
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              onClick={() => setPlyIndex(0)}
              disabled={plyIndex <= 0}
              aria-label="Start"
              className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-[#E5E5E0] bg-[#FAF9F7] text-[#14171A] hover:bg-[#EFEFEA] disabled:opacity-40 cursor-pointer"
            >
              <ChevronsLeft size={14} />
            </button>
            <button
              type="button"
              onClick={() => setPlyIndex((p) => Math.max(0, p - 1))}
              disabled={plyIndex <= 0}
              aria-label="Previous"
              className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-[#E5E5E0] bg-[#FAF9F7] text-[#14171A] hover:bg-[#EFEFEA] disabled:opacity-40 cursor-pointer"
            >
              <ChevronLeft size={14} />
            </button>
            <button
              type="button"
              onClick={() => setPlyIndex((p) => Math.min(positions.length - 1, p + 1))}
              disabled={plyIndex >= positions.length - 1}
              aria-label="Next"
              className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-[#E5E5E0] bg-[#FAF9F7] text-[#14171A] hover:bg-[#EFEFEA] disabled:opacity-40 cursor-pointer"
            >
              <ChevronRight size={14} />
            </button>
            <button
              type="button"
              onClick={() => setPlyIndex(positions.length - 1)}
              disabled={plyIndex >= positions.length - 1}
              aria-label="End"
              className="h-8 w-8 inline-flex items-center justify-center rounded-md border border-[#E5E5E0] bg-[#FAF9F7] text-[#14171A] hover:bg-[#EFEFEA] disabled:opacity-40 cursor-pointer"
            >
              <ChevronsRight size={14} />
            </button>
          </div>
          <div className="inline-flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setFlipped((f) => !f)}
              className="h-8 px-2.5 inline-flex items-center gap-1 rounded-md border border-[#E5E5E0] bg-[#FAF9F7] text-xs font-medium text-[#14171A] hover:bg-[#EFEFEA] cursor-pointer"
            >
              <RotateCw size={12} />
              Flip
            </button>
            <button
              type="button"
              onClick={handleReset}
              className="h-8 px-2.5 inline-flex items-center gap-1 rounded-md border border-[#E5E5E0] bg-[#FAF9F7] text-xs font-medium text-[#14171A] hover:bg-[#EFEFEA] cursor-pointer"
            >
              <RotateCcw size={12} />
              Reset
            </button>
            <button
              type="button"
              onClick={() => setBotChooserOpen((v) => !v)}
              disabled={!!gameOverState}
              title={
                gameOverState
                  ? 'This position is already over — load or play to a live position to play it vs the bot.'
                  : 'Play this position against the bot'
              }
              aria-expanded={botChooserOpen}
              className="h-8 px-2.5 inline-flex items-center gap-1 rounded-md border border-[#E5E5E0] bg-[#14171A] text-xs font-medium text-white hover:bg-[#2A2F36] disabled:opacity-40 cursor-pointer"
            >
              <Bot size={12} />
              Play vs bot
            </button>
          </div>
        </div>
        {botChooserOpen && (
          <div className="max-w-[480px] mx-auto flex flex-wrap items-center gap-2 rounded-lg bg-[#F0F9FF] border border-[#BAE6FD] px-3 py-2.5">
            <p className="text-xs text-[#0C4A6E]">
              Play this position vs the bot — pick your side
              {turn === 'black' ? ' (Black to move — the bot moves first if you play White)' : ' (White to move — the bot moves first if you play Black)'}:
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => startBotGameFromPosition('white')}
                className="h-8 px-3.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
              >
                Play White
              </button>
              <button
                type="button"
                onClick={() => startBotGameFromPosition('black')}
                className="h-8 px-3.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
              >
                Play Black
              </button>
              <button
                type="button"
                onClick={() => setBotChooserOpen(false)}
                className="h-8 px-3 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </section>

      <aside className="lg:col-span-6 space-y-4">
          <>
            <div className="bg-white border border-[#E5E5E0] rounded-xl p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Sparkles size={15} className="text-[#16A34A]" />
                  <h3 className="text-sm font-semibold text-[#14171A]">Live Stockfish lines</h3>
                  {evaluating && <Loader2 size={13} className="animate-spin text-[#6B7280]" />}
                </div>
                <div className="flex items-center gap-2">
                  <select
                    aria-label="Engine depth"
                    value={depth}
                    onChange={(e) => setDepth(Number(e.target.value))}
                    className="h-7 px-2 text-xs font-mono bg-[#FAF9F7] border border-[#D1D5DB] rounded-md cursor-pointer"
                  >
                    <option value={10}>d10</option>
                    <option value={14}>d14</option>
                    <option value={16}>d16</option>
                    <option value={18}>d18</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => setEngineOn((v) => !v)}
                    className={`h-7 px-2.5 rounded-md text-xs font-medium border cursor-pointer ${
                      engineOn
                        ? 'bg-[#14171A] text-white border-[#14171A]'
                        : 'bg-white text-[#4B5563] border-[#D1D5DB]'
                    }`}
                  >
                    {engineOn ? 'ON' : 'OFF'}
                  </button>
                </div>
              </div>

              {!engineOn ? (
                <p className="text-xs text-[#6B7280]">Engine paused. Turn ON to see top 3 lines and arrows.</p>
              ) : gameOverState ? (
                <p className="text-xs font-semibold text-[#14171A]">{gameOverState}</p>
              ) : lines.length === 0 ? (
                <p className="text-xs text-[#6B7280]">Calculating top candidate moves…</p>
              ) : (
                <ul className="divide-y divide-[#EFEFEA]">
                  {lines.slice(0, 3).map((line, i) => {
                    const whiteScore = turn === 'white' ? line.scoreCp : -line.scoreCp;
                    return (
                      <li key={line.rank} className="py-2 flex items-start gap-2.5 text-xs">
                        <span
                          className="h-2.5 w-2.5 rounded-full mt-1 shrink-0"
                          style={{ backgroundColor: ARROW_COLORS[i] }}
                        />
                        <span className="font-mono font-bold text-[#14171A] tabular-nums w-12 shrink-0">
                          {formatEvalCp(whiteScore)}
                        </span>
                        <span className="font-mono text-[#374151] leading-relaxed">
                          {line.pvSan.join(' ')}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="bg-white border border-[#E5E5E0] rounded-xl p-4 space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-[#14171A] uppercase tracking-wide">
                  Load FEN or PGN
                </h3>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void handleCopy('fen')}
                    className="text-[11px] font-medium text-[#5C6470] hover:text-[#14171A] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Copy size={11} />
                    {copiedLabel === 'fen' ? 'Copied FEN' : 'Copy FEN'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopy('pgn')}
                    className="text-[11px] font-medium text-[#5C6470] hover:text-[#14171A] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Copy size={11} />
                    {copiedLabel === 'pgn' ? 'Copied PGN' : 'Copy PGN'}
                  </button>
                </div>
              </div>
              <textarea
                rows={3}
                value={importText}
                onChange={(e) => {
                  setImportText(e.target.value);
                  if (importError) setImportError(null);
                }}
                placeholder="Paste any FEN position or full PGN game text..."
                className="w-full p-2.5 text-xs font-mono bg-[#FAF9F7] border border-[#D1D5DB] rounded-lg text-[#14171A] focus:outline-none focus:border-[#14171A]"
              />
              {importError && (
                <p role="alert" className="text-[11px] text-[#B91C1C]">
                  {importError}
                </p>
              )}
              <button
                type="button"
                onClick={handleLoadImport}
                className="h-8 px-3.5 inline-flex items-center gap-1.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
              >
                <Upload size={12} />
                Load position
              </button>
            </div>
          </>

        <div className="bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
          <div className="px-4 py-2.5 border-b border-[#E5E5E0] bg-[#FAF9F7] flex items-center justify-between">
            <span className="text-xs font-semibold text-[#14171A]">Moves</span>
            <span className="font-mono text-[11px] text-[#6B7280] tabular-nums">
              {plyIndex}/{movesSan.length}
            </span>
          </div>
          {moveRows.length === 0 ? (
            <p className="px-4 py-8 text-center text-xs text-[#6B7280]">
              Drag pieces freely on the board or load a PGN above.
            </p>
          ) : (
            <div className="max-h-[240px] overflow-y-auto divide-y divide-[#F3F3EE] font-mono text-xs tabular-nums">
              {moveRows.map((row) => (
                <div key={row.moveNumber} className="grid grid-cols-[40px_1fr_1fr] px-3 py-1">
                  <span className="text-[#9CA3AF] self-center">{row.moveNumber}.</span>
                  <button
                    type="button"
                    onClick={() => setPlyIndex(row.wIdx)}
                    className={`text-left px-2 py-0.5 rounded cursor-pointer ${
                      plyIndex === row.wIdx
                        ? 'bg-[#14171A] text-white font-semibold'
                        : 'text-[#14171A] hover:bg-[#F3F4F6]'
                    }`}
                  >
                    {row.white ?? ''}
                  </button>
                  {row.black ? (
                    <button
                      type="button"
                      onClick={() => setPlyIndex(row.bIdx)}
                      className={`text-left px-2 py-0.5 rounded cursor-pointer ${
                        plyIndex === row.bIdx
                          ? 'bg-[#14171A] text-white font-semibold'
                          : 'text-[#374151] hover:bg-[#F3F4F6]'
                      }`}
                    >
                      {row.black}
                    </button>
                  ) : (
                    <span />
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
