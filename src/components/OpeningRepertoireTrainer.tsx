import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import {
  CheckCircle2,
  ChevronRight,
  HelpCircle,
  Loader2,
  RotateCcw,
  Shuffle,
  Sparkles,
  Trophy,
  XCircle,
} from 'lucide-react';
import type {
  GameAnalysisResult,
  ParsedOpeningMove,
  PlayerColor,
  StoredGameHeader,
} from '../types/chess.ts';
import type { ArchiveSummary } from '../services/archiveSummary.ts';
import { fetchGames } from '../services/supabaseSync.ts';
import { findOpeningPlan } from '../data/openingPlans.ts';
import type { StockfishEngineWorker } from '../services/engineWorker.ts';
import { playChessSound, playMoveSoundForSan } from '../utils/soundEffects.ts';
import { usePromotionPicker } from './PromotionPicker.tsx';
import type { PromotionPiece } from '../utils/promotion.ts';
import { useClickToMove } from '../utils/useClickToMove.ts';

interface OpeningRepertoireTrainerProps {
  games: GameAnalysisResult[];
  archivedGames?: StoredGameHeader[];
  getEngine: () => StockfishEngineWorker;
  /**
   * Full-archive summary (`profile.archive`). The line list comes from
   * here — never from loaded games — so the trainer is populated on first
   * open even before Review loads any analyses into state.
   */
  archive?: ArchiveSummary | null;
  /** True once an archive load has been attempted (success or not). */
  archiveLoaded?: boolean;
}

interface RepertoireLine {
  id: string;
  color: PlayerColor;
  opening: string;
  ecoCode?: string;
  moves: ParsedOpeningMove[]; // up to 16 plies (8 full moves)
  moveSignature: string;
  games: number;
  /**
   * Score % = (wins + 0.5 * draws) / games * 100, from the archive.
   * Displayed as "score", not "win rate" — draws count as half.
   */
  scorePct: number;
  avgEvalAfter10Cp: number | null;
  leakMove?: {
    ply: number;
    moveNumber: number;
    san: string;
    evalDropCp: number;
  };
  /** Representative game ids from the archive (most recent first). */
  exampleGameIds: string[];
}

/** Per-line move loading state. Moves are fetched on demand, never invented. */
type LoadedLineMoves =
  | { status: 'loading'; moves: ParsedOpeningMove[]; leakMove?: RepertoireLine['leakMove'] }
  | { status: 'ready'; moves: ParsedOpeningMove[]; leakMove?: RepertoireLine['leakMove'] }
  | {
      status: 'unavailable';
      moves: ParsedOpeningMove[];
      leakMove?: RepertoireLine['leakMove'];
      note: string;
    };

interface LineMastery {
  attempts: number;
  perfectRuns: number;
  /** Consecutive perfect runs — mastery requires MASTERED_CONSECUTIVE_RUNS. */
  consecutivePerfectRuns: number;
  lastPracticed: number;
}

/** Perfect runs in a row needed to master a line (Slice C v2). */
export const MASTERED_CONSECUTIVE_RUNS = 2;

type MasteryMap = Record<string, LineMastery>;
type LineFilter = 'all' | 'leaks' | 'popular';

const MASTERY_STORAGE_KEY = 'chess_coach_repertoire_mastery_v1';
const STARTING_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const MAX_QUIZ_PLIES = 16; // first 8 full moves

function loadMastery(): MasteryMap {
  try {
    const raw = window.localStorage.getItem(MASTERY_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as MasteryMap;
    if (!parsed || typeof parsed !== 'object') return {};
    // Migrate pre-v2 entries (no consecutive counter): a line with at least
    // one recorded perfect run counts as one consecutive run; the next clean
    // run masters it.
    for (const entry of Object.values(parsed)) {
      if (entry && typeof entry.consecutivePerfectRuns !== 'number') {
        entry.consecutivePerfectRuns = entry.perfectRuns > 0 ? 1 : 0;
      }
    }
    return parsed;
  } catch {
    return {};
  }
}

function saveMastery(map: MasteryMap): void {
  try {
    window.localStorage.setItem(MASTERY_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

function formatLineMoves(moves: ParsedOpeningMove[]): string {
  const parts: string[] = [];
  for (const m of moves) {
    if (m.color === 'white') {
      parts.push(`${m.moveNumber}. ${m.san}`);
    } else if (parts.length === 0) {
      parts.push(`${m.moveNumber}... ${m.san}`);
    } else {
      parts.push(m.san);
    }
  }
  return parts.join(' ');
}

function replaySanLineToOpeningMoves(sans: string[]): ParsedOpeningMove[] {
  const chess = new Chess();
  const out: ParsedOpeningMove[] = [];
  for (let i = 0; i < Math.min(sans.length, MAX_QUIZ_PLIES); i++) {
    const fenBefore = chess.fen();
    try {
      const move = chess.move(sans[i]);
      if (!move) break;
      out.push({
        moveNumber: Math.floor(i / 2) + 1,
        color: move.color === 'w' ? 'white' : 'black',
        ply: i + 1,
        san: move.san,
        fenBefore,
        fenAfter: chess.fen(),
      });
    } catch {
      break;
    }
  }
  return out;
}

/**
 * Line list from the full archive (`archive.openings`, every line with
 * >= 3 games, counts and score %). This is the trainer's only line
 * source — loaded games never decide which lines exist, so the trainer
 * is populated on first open even when Review has loaded nothing yet.
 * Moves are NOT in the archive; they load on demand per line (see
 * loadLineMoves). Old stored profiles without `exampleGameIds` still
 * render: their lines fall back to loaded games for moves.
 */
function buildArchiveLines(
  archive: ArchiveSummary | null | undefined,
  color: PlayerColor,
): RepertoireLine[] {
  const openings = (archive?.openings ?? []).filter(
    (o) => o.opening && (o.color === color || !o.color),
  );
  return openings
    .map((o) => ({
      id: `archive::${color}::${o.opening}`,
      color,
      opening: o.opening as string,
      ecoCode: o.ecoCode ?? undefined,
      moves: [] as ParsedOpeningMove[],
      moveSignature: '',
      games: o.games ?? 0,
      scorePct: o.scorePct ?? 0,
      avgEvalAfter10Cp:
        typeof o.avgEvalAfter10Pawns === 'number'
          ? Math.round(o.avgEvalAfter10Pawns * 100)
          : null,
      leakMove: undefined,
      exampleGameIds: o.exampleGameIds ?? [],
    }))
    .sort((a, b) => b.games - a.games);
}

/** SAN list for a stored PGN (first 16 plies max, via replaySanLineToOpeningMoves). */
function sansFromPgn(pgn: string): string[] {
  if (!pgn) return [];
  const chess = new Chess();
  try {
    chess.loadPgn(pgn, { strict: false });
  } catch {
    return [];
  }
  try {
    return chess.history();
  } catch {
    return [];
  }
}

/** Worst early slip (≥100cp drop within the first 16 plies) from a fetched analysis. */
function leakFromAnalysis(
  analysis: GameAnalysisResult | undefined,
): RepertoireLine['leakMove'] {
  if (!analysis?.flaggedMoves) return undefined;
  let worst: RepertoireLine['leakMove'];
  for (const m of analysis.flaggedMoves) {
    const dropCp = m.evalDrop ?? 0;
    if (m.ply > MAX_QUIZ_PLIES || dropCp < 100) continue;
    if (!worst || dropCp > worst.evalDropCp) {
      worst = {
        ply: m.ply,
        moveNumber: m.moveNumber,
        san: m.playedMoveSan,
        evalDropCp: dropCp,
      };
    }
  }
  return worst;
}

/** Worst early slip from a locally analysed game's opening drops. */
function worstLeakFromDrops(
  drops: GameAnalysisResult['openingDrops'],
): RepertoireLine['leakMove'] {
  if (!drops || drops.length === 0) return undefined;
  let worst: RepertoireLine['leakMove'];
  for (const drop of drops) {
    const dropCp = drop.evalDropCp ?? 0;
    if (dropCp >= 100 && drop.ply <= MAX_QUIZ_PLIES) {
      if (!worst || dropCp > worst.evalDropCp) {
        worst = {
          ply: drop.ply,
          moveNumber: drop.moveNumber,
          san: drop.san,
          evalDropCp: dropCp,
        };
      }
    }
  }
  return worst;
}

/**
 * Local fallback for lines whose stored archive has no example game ids
 * (profiles written before the recompute that added them): reuse the
 * games already loaded on this device for the same opening + colour.
 */
function findLocalLineMoves(
  opening: string,
  color: PlayerColor,
  games: GameAnalysisResult[],
  archivedGames?: StoredGameHeader[],
): { moves: ParsedOpeningMove[]; leakMove?: RepertoireLine['leakMove'] } | null {
  let best: { moves: ParsedOpeningMove[]; leakMove?: RepertoireLine['leakMove'] } | null = null;
  for (const g of games) {
    if (g.playerColor !== color || (g.opening || 'Standard Game') !== opening) continue;
    const moves = (g.openingMoves ?? []).slice(0, MAX_QUIZ_PLIES);
    if (moves.length < 4) continue;
    if (!best || moves.length > best.moves.length) {
      best = { moves, leakMove: worstLeakFromDrops(g.openingDrops) };
    }
  }
  if (best) return best;
  for (const raw of archivedGames ?? []) {
    if (raw.playerColor !== color || (raw.opening || 'Standard Game') !== opening) continue;
    if (!raw.openingSanLine) continue;
    const moves = replaySanLineToOpeningMoves(
      raw.openingSanLine.split(' ').filter(Boolean),
    );
    if (moves.length >= 4) return { moves };
  }
  return null;
}

/** Hard ceiling for one line's example-game fetch. fetchGames itself
    times out after 30s (callProxy), but the token fetch that precedes
    it has no timeout of its own — this race is the backstop so a line
    can never spin forever. */
const LINE_MOVES_TIMEOUT_MS = 35_000;

/** Resolve with `promise`'s value, or reject after `ms` — a backstop for
    a fetch whose own timeout never fires (e.g. a stalled token fetch). */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Timed out')), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

/**
 * Load one line's quiz moves. First tries the archive's example game ids
 * via the existing fetch-games proxy (PGN → first 16 plies), then the
 * local fallback above. Never invents moves: when nothing yields a
 * usable move list the line reports `unavailable` with an honest note.
 * The fetch is hard-capped by LINE_MOVES_TIMEOUT_MS: a timeout falls
 * through to the local fallback and then to `unavailable`, so a line
 * always ends ready or unavailable — never stuck loading.
 */
async function loadLineMoves(
  line: RepertoireLine,
  games: GameAnalysisResult[],
  archivedGames?: StoredGameHeader[],
): Promise<LoadedLineMoves> {
  if (line.exampleGameIds.length > 0) {
    try {
      const res = await withTimeout(
        fetchGames(line.exampleGameIds.slice(0, 3)),
        LINE_MOVES_TIMEOUT_MS,
      );
      if (res.ok) {
        const gameById = new Map(res.data.games.map((g) => [g.gameId, g]));
        const analysisById = new Map(res.data.analyses.map((a) => [a.gameId, a]));
        for (const id of line.exampleGameIds) {
          const game = gameById.get(id);
          if (!game?.pgn) continue;
          const moves = replaySanLineToOpeningMoves(
            sansFromPgn(game.pgn).slice(0, MAX_QUIZ_PLIES),
          );
          if (moves.length < 4) continue;
          return {
            status: 'ready',
            moves,
            leakMove: leakFromAnalysis(analysisById.get(id)),
          };
        }
      }
    } catch {
      // Fall through to the local fallback below.
    }
  }
  const local = findLocalLineMoves(line.opening, line.color, games, archivedGames);
  if (local) return { status: 'ready', moves: local.moves, leakMove: local.leakMove };
  return {
    status: 'unavailable',
    moves: [],
    note:
      line.exampleGameIds.length > 0
        ? 'No example game for this line could be loaded. Refresh your coach profile to rebuild the archive, then try again.'
        : 'This line has no example game stored yet. Refresh your coach profile to rebuild the archive, then try again.',
  };
}

function uciFromSan(fen: string, san: string): { from: string; to: string } | null {
  const chess = new Chess(fen);
  try {
    const moved = chess.move(san);
    return moved ? { from: moved.from, to: moved.to } : null;
  } catch {
    return null;
  }
}

export function OpeningRepertoireTrainer({
  games,
  archivedGames,
  getEngine,
  archive,
  archiveLoaded,
}: OpeningRepertoireTrainerProps) {
  // Lines come from the full archive, not from loaded games — the trainer
  // is populated on first open even when Review has loaded nothing yet.
  const whiteLines = useMemo(() => buildArchiveLines(archive, 'white'), [archive]);
  const blackLines = useMemo(() => buildArchiveLines(archive, 'black'), [archive]);

  const [color, setColor] = useState<PlayerColor>(() =>
    blackLines.length > whiteLines.length ? 'black' : 'white',
  );
  const [filter, setFilter] = useState<LineFilter>('all');
  const [mastery, setMastery] = useState<MasteryMap>(() => loadMastery());
  // Per-line move lists, fetched on demand (see loadLineMoves).
  const [loadedMoves, setLoadedMoves] = useState<Record<string, LoadedLineMoves>>({});

  // Openings the archive flags as a top leak (by opening name). Leak
  // details still come from the fetched example game; this only marks
  // which lines the 'leaks' filter shows before their moves load.
  const leakOpeningLabels = useMemo(
    () =>
      new Set(
        (archive?.topLeaks ?? [])
          .map((l) => l.label ?? '')
          .filter((label) => label.length > 0),
      ),
    [archive],
  );

  const activeColorLines = color === 'white' ? whiteLines : blackLines;
  const visibleLines = useMemo(() => {
    if (filter === 'leaks')
      return activeColorLines.filter((l) => leakOpeningLabels.has(l.opening));
    if (filter === 'popular') return activeColorLines.filter((l) => l.games >= 2);
    return activeColorLines;
  }, [activeColorLines, filter, leakOpeningLabels]);

  const [selectedLineId, setSelectedLineId] = useState<string | null>(
    () => visibleLines[0]?.id ?? null,
  );
  // Selected line's metadata (stable identity — independent of move loading).
  const selectedLine = useMemo(
    () =>
      visibleLines.find((l) => l.id === selectedLineId) ??
      activeColorLines.find((l) => l.id === selectedLineId) ??
      visibleLines[0] ??
      null,
    [activeColorLines, selectedLineId, visibleLines],
  );
  // Moves for the selected line only; null while its fetch is in flight.
  const selectedLoaded = selectedLine ? loadedMoves[selectedLine.id] : undefined;
  const movesStatus: LoadedLineMoves['status'] | null = selectedLine
    ? (selectedLoaded?.status ?? 'loading')
    : null;
  const unavailableNote =
    selectedLoaded?.status === 'unavailable' ? selectedLoaded.note : null;
  // The quiz line: metadata + loaded moves. Rebuilt only when this line's
  // own loaded entry changes, so another line finishing its fetch never
  // resets the run in progress.
  const activeLine = useMemo((): RepertoireLine | null => {
    if (!selectedLine) return null;
    const moves =
      selectedLoaded?.status === 'ready' ? selectedLoaded.moves : ([] as ParsedOpeningMove[]);
    return {
      ...selectedLine,
      moves,
      moveSignature:
        moves.length >= 4 ? formatLineMoves(moves.slice(0, 10)) : '',
      leakMove: selectedLoaded?.leakMove,
    };
  }, [selectedLine, selectedLoaded]);

  // Lines whose example-game fetch is currently in flight, by line id.
  // A fetch is never abandoned: the sign-in cloud sync re-creates the
  // games/archivedGames/archive identities while a fetch is running,
  // which re-runs the load effect below — the old code cancelled the
  // in-flight fetch's result on cleanup and the 'loading' entry then
  // blocked any retry, so the line spun forever. The in-flight set
  // dedupes instead: a re-run while a fetch is running is a no-op, and
  // the settled result is always written (it is keyed by line id, so it
  // stays valid even when the line object was rebuilt by a refresh).
  const inFlightLineIdsRef = useRef<Set<string>>(new Set());

  // Fetch the selected line's moves on demand (fetch-games proxy, then
  // local fallback). Runs once per line; a re-run caused by a
  // games/archivedGames/archive identity change never restarts or
  // abandons the fetch, and a settled fetch always lands — so a line
  // ends 'ready' or 'unavailable', never stuck on 'loading'.
  useEffect(() => {
    if (!selectedLine) return;
    const lineId = selectedLine.id;
    const entry = loadedMoves[lineId];
    if (entry && entry.status !== 'loading') return;
    if (inFlightLineIdsRef.current.has(lineId)) return;
    if (!entry) {
      setLoadedMoves((prev) =>
        prev[lineId]
          ? prev
          : { ...prev, [lineId]: { status: 'loading', moves: [] } },
      );
    }
    inFlightLineIdsRef.current.add(lineId);
    void (async () => {
      try {
        const result = await loadLineMoves(selectedLine, games, archivedGames);
        setLoadedMoves((prev) => ({ ...prev, [lineId]: result }));
      } catch {
        // loadLineMoves is not expected to throw (it reports
        // 'unavailable' instead), but a line must never be left in
        // 'loading' by an unexpected failure either.
        setLoadedMoves((prev) => ({
          ...prev,
          [lineId]: {
            status: 'unavailable',
            moves: [],
            note: 'No example game for this line could be loaded. Refresh your coach profile to rebuild the archive, then try again.',
          },
        }));
      } finally {
        inFlightLineIdsRef.current.delete(lineId);
      }
    })();
  }, [selectedLine, loadedMoves, games, archivedGames]);

  // Drill playback state
  const [plyIndex, setPlyIndex] = useState(0); // 0..activeLine.moves.length
  const [mistakesInRun, setMistakesInRun] = useState(0);
  const [streak, setStreak] = useState(0);
  const [showHint, setShowHint] = useState(false);
  const [runComplete, setRunComplete] = useState(false);
  const [feedback, setFeedback] = useState<{
    kind: 'correct' | 'wrong' | 'leak' | 'engine';
    title: string;
    detail?: string;
    arrow?: { startSquare: string; endSquare: string; color: string };
  } | null>(null);
  const [checkingEngine, setCheckingEngine] = useState(false);
  const recordedRunRef = useRef<string | null>(null);

  // Reset board whenever activeLine changes
  const resetLine = useCallback((line: RepertoireLine | null) => {
    setPlyIndex(0);
    setMistakesInRun(0);
    setShowHint(false);
    setRunComplete(false);
    setFeedback(null);
    setCheckingEngine(false);
    recordedRunRef.current = null;
    if (!line) return;
  }, []);

  useEffect(() => {
    resetLine(activeLine);
  }, [activeLine, resetLine]);

  // Also ensure selectedLineId updates cleanly when color/filter switches
  useEffect(() => {
    if (!visibleLines.some((l) => l.id === selectedLineId)) {
      setSelectedLineId(visibleLines[0]?.id ?? null);
    }
  }, [selectedLineId, visibleLines]);

  const currentMove = activeLine ? activeLine.moves[plyIndex] ?? null : null;
  const isPlayerTurn = Boolean(activeLine && currentMove && currentMove.color === activeLine.color);
  const currentFen = useMemo(() => {
    if (!activeLine) return STARTING_FEN;
    if (plyIndex <= 0) return STARTING_FEN;
    return activeLine.moves[plyIndex - 1]?.fenAfter ?? STARTING_FEN;
  }, [activeLine, plyIndex]);

  // Auto-play opponent's move cleanly
  useEffect(() => {
    if (!activeLine || runComplete || !currentMove) return;
    if (currentMove.color === activeLine.color) return;

    const timer = window.setTimeout(() => {
      playMoveSoundForSan(currentMove.san);
      const nextIdx = plyIndex + 1;
      setPlyIndex(nextIdx);
      if (nextIdx >= activeLine.moves.length) {
        setRunComplete(true);
      }
    }, 360);

    return () => window.clearTimeout(timer);
  }, [activeLine, currentMove, plyIndex, runComplete]);

  // Record mastery when run completes — mastery requires
  // MASTERED_CONSECUTIVE_RUNS perfect runs in a row, not one lucky run.
  useEffect(() => {
    if (!activeLine || !runComplete) return;
    const token = `${activeLine.id}_${Date.now()}`;
    if (recordedRunRef.current === activeLine.id) return;
    recordedRunRef.current = activeLine.id;
    void token;

    setMastery((prev) => {
      const existing = prev[activeLine.id] ?? {
        attempts: 0,
        perfectRuns: 0,
        consecutivePerfectRuns: 0,
        lastPracticed: 0,
      };
      const perfect = mistakesInRun === 0;
      const next: MasteryMap = {
        ...prev,
        [activeLine.id]: {
          attempts: existing.attempts + 1,
          perfectRuns: existing.perfectRuns + (perfect ? 1 : 0),
          consecutivePerfectRuns: perfect
            ? (existing.consecutivePerfectRuns ?? 0) + 1
            : 0,
          lastPracticed: Date.now(),
        },
      };
      saveMastery(next);
      return next;
    });
    if (mistakesInRun === 0) {
      playChessSound('success');
    }
  }, [activeLine, mistakesInRun, runComplete]);

  const executeDrop = useCallback(
    (sourceSquare: string, targetSquare: string, promotion: PromotionPiece): boolean => {
      if (!activeLine || !currentMove || !isPlayerTurn || runComplete) {
        return false;
      }

      const board = new Chess(currentFen);
      let played;
      try {
        played = board.move({ from: sourceSquare, to: targetSquare, promotion });
      } catch {
        return false;
      }
      if (!played) return false;

      // Exact match to repertoire line move! SAN carries the promotion
      // piece, so a wrong under-promotion can never match the line.
      if (played.san === currentMove.san) {
        const isLeakTarget = activeLine.leakMove?.ply === currentMove.ply;
        playMoveSoundForSan(played.san, isLeakTarget ? 'mistake' : 'best');
        setShowHint(false);
        setStreak((s) => s + 1);
        setFeedback(
          isLeakTarget
            ? {
                kind: 'leak',
                title: `You played ${played.san} here in your game (−${(activeLine.leakMove!.evalDropCp / 100).toFixed(2)})`,
                detail: 'Use "Check best move" below to see Stockfish’s upgrade for this exact position.',
                arrow: {
                  startSquare: played.from,
                  endSquare: played.to,
                  color: '#F59E0B',
                },
              }
            : {
                kind: 'correct',
                title: `Correct — ${currentMove.moveNumber}${currentMove.color === 'white' ? '.' : '...'} ${played.san}`,
                arrow: {
                  startSquare: played.from,
                  endSquare: played.to,
                  color: '#16A34A',
                },
              },
        );

        const nextIdx = plyIndex + 1;
        setPlyIndex(nextIdx);
        if (nextIdx >= activeLine.moves.length) {
          setRunComplete(true);
        }
        return true;
      }

      // Different move from saved repertoire line
      playChessSound('error');
      setMistakesInRun((m) => m + 1);
      setStreak(0);
      const expectedCoords = uciFromSan(currentFen, currentMove.san);
      setFeedback({
        kind: 'wrong',
        title: `Not your line — you played ${played.san}`,
        detail: `Expected ${currentMove.moveNumber}${currentMove.color === 'white' ? '.' : '...'} ${currentMove.san} from your ${activeLine.opening} games.`,
        arrow: expectedCoords
          ? { startSquare: expectedCoords.from, endSquare: expectedCoords.to, color: '#16A34A' }
          : undefined,
      });
      return false;
    },
    [activeLine, currentFen, currentMove, isPlayerTurn, plyIndex, runComplete],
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
      if (!activeLine || !currentMove || !isPlayerTurn || runComplete || !targetSquare) {
        return false;
      }
      if (requestPromotion(currentFen, sourceSquare, targetSquare)) return false;
      return executeDrop(sourceSquare, targetSquare, 'q');
    },
    [activeLine, currentFen, currentMove, executeDrop, isPlayerTurn, requestPromotion, runComplete],
  );

  const handleCheckStockfish = async () => {
    if (!activeLine || checkingEngine) return;
    // Evaluate position BEFORE the current player move (or before the leak move just played)
    const leakIdx =
      feedback?.kind === 'leak' && plyIndex > 0 ? plyIndex - 1 : plyIndex;
    const targetMove = activeLine.moves[leakIdx];
    if (!targetMove) return;

    setCheckingEngine(true);
    try {
      const engine = getEngine();
      const res = await engine.evaluatePosition(targetMove.fenBefore, 12);
      const bestUci = res.bestMoveUci;
      if (bestUci && bestUci.length >= 4) {
        const from = bestUci.slice(0, 2);
        const to = bestUci.slice(2, 4);
        const chess = new Chess(targetMove.fenBefore);
        const bestMove = chess.move({
          from,
          to,
          promotion: bestUci[4] as 'q' | 'r' | 'b' | 'n' | undefined,
        });
        const bestSan = bestMove?.san ?? bestUci;
        const pvSan: string[] = [];
        const pvReplay = new Chess(targetMove.fenBefore);
        for (const uci of (res.pv ?? []).slice(0, 5)) {
          if (uci.length < 4) break;
          try {
            const m = pvReplay.move({
              from: uci.slice(0, 2),
              to: uci.slice(2, 4),
              promotion: uci[4] as 'q' | 'r' | 'b' | 'n' | undefined,
            });
            if (!m) break;
            pvSan.push(m.san);
          } catch {
            break;
          }
        }
        setFeedback({
          kind: 'engine',
          title: `Stockfish prefers ${targetMove.moveNumber}${targetMove.color === 'white' ? '.' : '...'} ${bestSan}`,
          detail:
            pvSan.length > 0
              ? `Best line: ${pvSan.join(' ')}`
              : 'Engine top choice at depth 12.',
          arrow: { startSquare: from, endSquare: to, color: '#16A34A' },
        });
      }
    } catch {
      setFeedback({
        kind: 'wrong',
        title: 'Engine check unavailable right now',
        detail: 'Please try again in a moment.',
      });
    } finally {
      setCheckingEngine(false);
    }
  };

  const handleShuffleNext = () => {
    if (visibleLines.length === 0) return;
    if (visibleLines.length === 1) {
      resetLine(visibleLines[0]);
      return;
    }
    const candidates = visibleLines.filter((l) => l.id !== activeLine?.id);
    const pick = candidates[Math.floor(Math.random() * candidates.length)];
    setSelectedLineId(pick.id);
    resetLine(pick);
  };

  const handleNextLine = () => {
    if (visibleLines.length === 0) return;
    const idx = visibleLines.findIndex((l) => l.id === activeLine?.id);
    const next = visibleLines[(idx + 1) % visibleLines.length];
    setSelectedLineId(next.id);
    resetLine(next);
  };

  const arrows = useMemo(() => {
    const out: Array<{ startSquare: string; endSquare: string; color: string }> = [];
    if (showHint && currentMove && isPlayerTurn) {
      const coords = uciFromSan(currentFen, currentMove.san);
      if (coords) {
        out.push({ startSquare: coords.from, endSquare: coords.to, color: '#0284C7' });
      }
    }
    if (feedback?.arrow) {
      out.push(feedback.arrow);
    }
    return out;
  }, [currentFen, currentMove, feedback?.arrow, isPlayerTurn, showHint]);

  const activePlan = useMemo(
    () => (activeLine ? findOpeningPlan(activeLine.opening, activeLine.ecoCode) : null),
    [activeLine],
  );

  const { onSquareClick, onPieceDrop, squareStyles } = useClickToMove({
    fen: currentFen,
    enabled: isPlayerTurn && !runComplete && !checkingEngine,
    turnColor: activeLine?.color,
    onMove: (from, to) => handleDrop(from, to),
  });

  const leakCount = activeColorLines.filter((l) =>
    leakOpeningLabels.has(l.opening),
  ).length;
  const masteredCount = activeColorLines.filter(
    (l) => (mastery[l.id]?.consecutivePerfectRuns ?? 0) >= MASTERED_CONSECUTIVE_RUNS,
  ).length;

  // The empty state is only for a genuinely empty archive. While the
  // archive is still loading (or failed to load) the trainer shows
  // loading / refresh-your-profile instead — never "no lines yet".
  if (whiteLines.length === 0 && blackLines.length === 0) {
    if (archive === null || archive === undefined) {
      if (!archiveLoaded) {
        return (
          <section className="bg-white border border-[#E5E5E0] rounded-xl py-14 px-6 text-center">
            <Loader2 size={18} className="animate-spin mx-auto text-[#6B7280]" />
            <p className="mt-3 text-sm font-semibold text-[#14171A]">
              Loading your full-archive repertoire…
            </p>
            <p className="mt-1 text-xs text-[#6B7280]">
              Your opening lines come from all your analysed games, not just the ones loaded on
              this device.
            </p>
          </section>
        );
      }
      return (
        <section className="bg-white border border-[#E5E5E0] rounded-xl py-14 px-6 text-center">
          <p className="text-sm font-semibold text-[#14171A]">
            Full-archive repertoire not loaded yet
          </p>
          <p className="mt-1 text-xs text-[#6B7280]">
            Refresh your coach profile in the Coach tab, then come back here.
          </p>
        </section>
      );
    }
    return (
      <section className="bg-white border border-[#E5E5E0] rounded-xl py-14 px-6 text-center">
        <p className="text-sm font-semibold text-[#14171A]">No opening lines to drill yet</p>
        <p className="mt-1 text-xs text-[#6B7280]">
          Import and analyze games in Review to build your personal opening repertoire quiz.
        </p>
      </section>
    );
  }

  return (
    <div className="space-y-5">
      {promotionPicker}
      {/* Top Controls Bar */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex p-0.5 bg-[#F1F1ED] rounded-lg" role="tablist" aria-label="Repertoire color">
            <button
              type="button"
              role="tab"
              aria-selected={color === 'white'}
              onClick={() => setColor('white')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer transition-colors tabular-nums ${
                color === 'white'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-[#5C6470] hover:text-[#14171A]'
              }`}
            >
              White ({whiteLines.length})
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={color === 'black'}
              onClick={() => setColor('black')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer transition-colors tabular-nums ${
                color === 'black'
                  ? 'bg-white text-[#14171A] shadow-xs'
                  : 'text-[#5C6470] hover:text-[#14171A]'
              }`}
            >
              Black ({blackLines.length})
            </button>
          </div>

          <div className="inline-flex p-0.5 bg-[#F1F1ED] rounded-lg">
            {([
              ['all', `All (${activeColorLines.length})`],
              ['leaks', `Leaks (${leakCount})`],
              ['popular', 'Frequent'],
            ] as const).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setFilter(val)}
                className={`px-2.5 py-1 text-[11px] font-medium rounded-md cursor-pointer transition-colors tabular-nums ${
                  filter === val
                    ? 'bg-white text-[#14171A] shadow-xs'
                    : 'text-[#5C6470] hover:text-[#14171A]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-3 text-xs text-[#5C6470] tabular-nums">
          <span>
            Mastered: <strong className="text-[#14171A] font-mono">{masteredCount}/{activeColorLines.length}</strong>
          </span>
          <span>
            Streak: <strong className="text-[#15803D] font-mono">{streak}</strong>
          </span>
          <button
            type="button"
            onClick={handleShuffleNext}
            className="h-8 px-2.5 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-[#14171A] text-xs font-medium hover:bg-[#F3F4F6] cursor-pointer"
          >
            <Shuffle size={12} />
            Shuffle
          </button>
        </div>
      </section>

      {visibleLines.length === 0 ? (
        <section className="bg-white border border-[#E5E5E0] rounded-xl py-12 px-6 text-center">
          <p className="text-sm font-medium text-[#14171A]">No lines match this filter</p>
          <p className="mt-1 text-xs text-[#6B7280]">
            Switch back to &ldquo;All&rdquo; to practice your saved {color} opening lines.
          </p>
        </section>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Left: Interactive Quiz Board */}
          <section className="lg:col-span-7 bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5 space-y-4">
            {activeLine && (
              <>
                {movesStatus === 'loading' ? (
                  <div className="py-14 px-6 text-center">
                    <Loader2 size={18} className="animate-spin mx-auto text-[#6B7280]" />
                    <p className="mt-3 text-sm font-medium text-[#14171A]">
                      Loading moves for {activeLine.opening}…
                    </p>
                    <p className="mt-1 text-xs text-[#6B7280]">
                      Fetching an example game from your full archive.
                    </p>
                  </div>
                ) : movesStatus === 'unavailable' ? (
                  <div className="py-14 px-6 text-center">
                    <p className="text-sm font-semibold text-[#14171A]">
                      Moves not available for this line
                    </p>
                    <p className="mt-1 text-xs text-[#6B7280]">
                      {unavailableNote ?? 'No example game could be loaded for this line.'}
                    </p>
                    <button
                      type="button"
                      onClick={() => {
                        if (!selectedLine) return;
                        const lineId = selectedLine.id;
                        setLoadedMoves((prev) => {
                          const next = { ...prev };
                          delete next[lineId];
                          return next;
                        });
                      }}
                      className="mt-4 h-8 px-3.5 inline-flex items-center gap-1.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
                    >
                      Try again
                    </button>
                    <p className="mt-3 text-xs text-[#6B7280]">
                      Your other lines are still listed on the right — pick another one to quiz.
                    </p>
                  </div>
                ) : (
                  <>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-[#14171A]">{activeLine.opening}</h3>
                    <p className="text-xs text-[#5C6470] mt-0.5 tabular-nums">
                      {activeLine.ecoCode ? `${activeLine.ecoCode} · ` : ''}
                      {activeLine.games} {activeLine.games === 1 ? 'game' : 'games'} · {activeLine.scorePct}% score
                      {activeLine.leakMove
                        ? ` · Slip @ ${activeLine.leakMove.moveNumber}${activeLine.color === 'white' ? '.' : '...'} ${activeLine.leakMove.san}`
                        : ''}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono text-[11px] text-[#6B7280] tabular-nums">
                      {Math.min(plyIndex, activeLine.moves.length)}/{activeLine.moves.length} plies
                    </span>
                  </div>
                </div>

                {/* Progress bar */}
                <div className="h-1.5 w-full bg-[#EFEFEA] rounded-full overflow-hidden">
                  <div
                    className="h-full bg-[#16A34A] transition-all duration-200"
                    style={{
                      width: `${Math.round((Math.min(plyIndex, activeLine.moves.length) / Math.max(1, activeLine.moves.length)) * 100)}%`,
                    }}
                  />
                </div>

                <div className="w-full max-w-[440px] mx-auto aspect-square rounded-md overflow-hidden border border-[#D6CFC2]">
                  <Chessboard
                    options={{
                      id: 'repertoire-trainer-board',
                      position: currentFen,
                      boardOrientation: activeLine.color,
                      allowDragging: isPlayerTurn && !runComplete && !checkingEngine,
                      onSquareClick,
                      onPieceDrop,
                      squareStyles,
                      arrows,
                      darkSquareStyle: { backgroundColor: '#739552' },
                      lightSquareStyle: { backgroundColor: '#EBECD0' },
                      showNotation: true,
                      animationDurationInMs: 180,
                    }}
                  />
                </div>

                {/* Action row */}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => resetLine(activeLine)}
                      className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
                    >
                      <RotateCcw size={12} />
                      Restart
                    </button>
                    {!runComplete && isPlayerTurn && (
                      <button
                        type="button"
                        onClick={() => setShowHint(true)}
                        className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
                      >
                        <HelpCircle size={12} />
                        Hint
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleCheckStockfish()}
                      disabled={checkingEngine || runComplete}
                      className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] disabled:opacity-45 cursor-pointer"
                    >
                      {checkingEngine ? (
                        <Loader2 size={12} className="animate-spin" />
                      ) : (
                        <Sparkles size={12} />
                      )}
                      Check best move
                    </button>
                  </div>

                  <button
                    type="button"
                    onClick={handleNextLine}
                    className="h-8 px-3.5 inline-flex items-center gap-1 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
                  >
                    Next line
                    <ChevronRight size={13} />
                  </button>
                </div>

                {/* Feedback banner */}
                {runComplete ? (
                  <div className="rounded-lg bg-[#F0FDF4] border border-[#BBF7D0] px-3.5 py-3 flex items-start gap-2.5 text-xs text-[#14532D]">
                    <Trophy size={16} className="shrink-0 mt-0.5 text-[#15803D]" />
                    <div>
                      <div className="font-semibold text-sm">
                        {mistakesInRun === 0
                          ? (mastery[activeLine.id]?.consecutivePerfectRuns ?? 0) >=
                            MASTERED_CONSECUTIVE_RUNS
                            ? `Mastered — ${MASTERED_CONSECUTIVE_RUNS} consecutive perfect runs!`
                            : `Perfect run ${(mastery[activeLine.id]?.consecutivePerfectRuns ?? 1)} of ${MASTERED_CONSECUTIVE_RUNS} — one more clean run to master this line.`
                          : `Line complete (${mistakesInRun} slip${mistakesInRun === 1 ? '' : 's'})`}
                      </div>
                      <p className="mt-0.5 font-mono text-[11px] opacity-90">
                        {formatLineMoves(activeLine.moves)}
                      </p>
                    </div>
                  </div>
                ) : feedback ? (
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
                    <div>
                      <div className="font-semibold">{feedback.title}</div>
                      {feedback.detail && <div className="mt-0.5 opacity-90">{feedback.detail}</div>}
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-[#5C6470]">
                    {isPlayerTurn
                      ? `Your turn (${activeLine.color}) — play your next repertoire move on the board.`
                      : 'Playing opponent’s reply...'}
                  </p>
                )}

                {/* Opening plan card when matched */}
                {activePlan && (
                  <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] p-3.5 text-xs space-y-1.5">
                    <div className="font-semibold text-[#14171A]">{activePlan.label} — Plan</div>
                    <p className="text-[#374151] leading-relaxed">{activePlan.corePlan}</p>
                    <div className="text-[11px] text-[#5C6470]">
                      <strong className="text-[#14171A]">Key squares:</strong>{' '}
                      <span className="font-mono">{activePlan.keySquares}</span> ·{' '}
                      <strong className="text-[#14171A]">Breaks:</strong> {activePlan.pawnBreaks}
                    </div>
                  </div>
                )}
                  </>
                )}
              </>
            )}
          </section>

          {/* Right: Your Repertoire Lines List */}
          <aside className="lg:col-span-5 bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-[#E5E5E0] bg-[#FAF9F7] flex items-center justify-between">
              <h3 className="text-xs font-semibold text-[#14171A] uppercase tracking-wide">
                Your {color} lines ({visibleLines.length})
              </h3>
              <span className="text-[11px] text-[#6B7280]">Click to quiz</span>
            </div>
            <ul className="divide-y divide-[#EFEFEA] max-h-[600px] overflow-y-auto">
              {visibleLines.map((line) => {
                const isSelected = line.id === activeLine?.id;
                const lineMastery = mastery[line.id];
                const isMastered =
                  (lineMastery?.consecutivePerfectRuns ?? 0) >= MASTERED_CONSECUTIVE_RUNS;
                // Loaded moves for this row (signature + slip); unloaded
                // rows show a tap-to-load hint instead of an empty line.
                const loaded = loadedMoves[line.id];
                const signature =
                  loaded?.status === 'ready'
                    ? formatLineMoves(loaded.moves.slice(0, 10))
                    : '';
                const leakMove = loaded?.leakMove;
                return (
                  <li key={line.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedLineId(line.id)}
                      className={`w-full text-left px-4 py-3 transition-colors cursor-pointer ${
                        isSelected ? 'bg-[#F0FDF4]' : 'hover:bg-[#FAF9F7]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[#14171A] truncate">
                          {line.opening}
                        </span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {isMastered && (
                            <CheckCircle2 size={13} className="text-[#15803D]" aria-label="Mastered" />
                          )}
                          <span className="font-mono text-[11px] text-[#5C6470] tabular-nums">
                            {line.games}g · {line.scorePct}%
                          </span>
                        </div>
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-[#6B7280] truncate">
                        {signature ||
                          (loaded?.status === 'loading'
                            ? 'Loading moves…'
                            : 'Tap to load this line’s moves')}
                      </div>
                      {leakMove && (
                        <div className="mt-1 text-[11px] text-[#C81E1E] font-medium">
                          Slip at {leakMove.moveNumber}
                          {line.color === 'white' ? '.' : '...'} {leakMove.san} (−
                          {(leakMove.evalDropCp / 100).toFixed(2)})
                        </div>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          </aside>
        </div>
      )}
    </div>
  );
}

