import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Chess } from 'chess.js';
import { Chessboard } from 'react-chessboard';
import {
  Bot,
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
  StockfishEval,
  StoredGameHeader,
} from '../types/chess.ts';
import type { ArchiveSummary } from '../services/archiveSummary.ts';
import { fetchGames } from '../services/supabaseSync.ts';
import {
  RECOMMENDED_OPENINGS,
  type RecommendedOpening,
} from '../services/repertoireAdvisor.ts';
import { findOpeningPlan } from '../data/openingPlans.ts';
import {
  legalMoveUci,
  StockfishEngineWorker,
  type BotElo,
} from '../services/engineWorker.ts';
import { playChessSound, playMoveSoundForSan } from '../utils/soundEffects.ts';
import { usePromotionPicker } from './PromotionPicker.tsx';
import { EvalBar } from './EvalBar.tsx';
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
  /**
   * A line the repertoire advisor asked the trainer to open, in bot
   * mode (e.g. "Play vs bot" on the Italian Game card). The trainer
   * consumes it once (see onBotLineRequestHandled) and keeps the line
   * for the session, so the parent can clear its copy right away.
   */
  botLineRequest?: BotLineRequest | null;
  /** Called once a botLineRequest has been taken over by the trainer. */
  onBotLineRequestHandled?: () => void;
}

interface RepertoireLine {
  id: string;
  color: PlayerColor;
  opening: string;
  ecoCode?: string;
  moves: ParsedOpeningMove[]; // up to 24 plies (12 full moves)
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
/** Moves loaded per line: the first 12 full moves (24 plies). The leak
    search covers this whole window — 16 plies missed slips that happen
    in moves 9–12. Flagged moves (key_moments) cover the whole game, so
    slips in plies 17–24 are real analysis data, not engine guesses. */
const MAX_LINE_PLIES = 24;
/** Leak search window (plies). */
const LEAK_SEARCH_PLIES = 24;
/** A line with no leak drills only its first 8 full moves — a 24-ply
    recall run is not practical. Leak lines drill the whole line from
    move 1, so the slip is reached by playing the opening out (see
    sliceDrillMoves). */
const MAX_QUIZ_PLIES = 16;

/** Drill modes: 'quiz' replays the line as played (the original
    trainer); 'bot' plays the line out as a free game against a
    strength-limited engine. */
type DrillMode = 'quiz' | 'bot';

/** A line the repertoire advisor asked the trainer to open, in bot mode. */
export interface BotLineRequest {
  /** Opening name, e.g. "Italian Game". */
  name: string;
  colour: PlayerColor;
  /** Main-line SAN text, e.g. "1. e4 e5 2. Nf3 Nc6 3. Bc4". */
  mainLine: string;
  /** Changes on every request, so re-tapping the same card re-opens it. */
  nonce: number;
}

/** One move played in a bot game. */
interface BotPlayedMove {
  san: string;
  color: PlayerColor;
  from: string;
  to: string;
  fenAfter: string;
}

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

function loadBotElo(): BotElo {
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

function saveBotElo(elo: BotElo): void {
  try {
    window.localStorage.setItem(BOT_ELO_STORAGE_KEY, elo === 'full' ? 'full' : String(elo));
  } catch {
    // ignore storage errors
  }
}

export function botEloLabel(elo: BotElo): string {
  return elo === 'full' ? 'full strength' : `≈${elo}`;
}

/**
 * Bare SAN list from a main-line string like
 * "1. e4 e5 2. Nf3 Nc6 3. Bc4" — move-number tokens are dropped; any
 * token chess.js cannot play stops the line (replaySanLineToOpeningMoves).
 */
export function sansFromMainLine(mainLine: string): string[] {
  return mainLine
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !/^\d+\.+$/.test(t));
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

/**
 * Move number for a 1-based game ply — the single source of truth for
 * numbering everywhere in this file. Ply 1–2 are move 1, ply 3–4 move 2,
 * and so on: moveNumber = ceil(ply / 2). (The 0-based form
 * `Math.floor(i / 2) + 1` is only correct for a 0-based index; applied
 * to a 1-based ply it numbers every Black move one too high — ply 14,
 * Black's 7th move, came out as 8, so the panel, the drill and the
 * continuations disagreed about the same move.)
 */
export function moveNumberForPly(ply: number): number {
  return Math.floor((ply + 1) / 2);
}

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
  for (let i = 0; i < Math.min(sans.length, MAX_LINE_PLIES); i++) {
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

/** Replay a SAN list from the starting position into bot-game moves
    (with from/to squares), so an opening tabiya can seed a bot game:
    the board, the turn and the move list all start from the tabiya. */
function replaySansToBotMoves(sans: string[]): BotPlayedMove[] {
  const chess = new Chess();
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

/** SAN list for a stored PGN (first 24 plies max, via replaySanLineToOpeningMoves). */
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

/** Worst slip (≥100cp drop within the first 24 plies) from a fetched analysis. */
function leakFromAnalysis(
  analysis: GameAnalysisResult | undefined,
): RepertoireLine['leakMove'] {
  if (!analysis?.flaggedMoves) return undefined;
  let worst: RepertoireLine['leakMove'];
  for (const m of analysis.flaggedMoves) {
    const dropCp = m.evalDrop ?? 0;
    if (m.ply > LEAK_SEARCH_PLIES || dropCp < 100) continue;
    if (!worst || dropCp > worst.evalDropCp) {
      worst = {
        ply: m.ply,
        // Derived from the ply, never trusted from the stored move:
        // a stored moveNumber computed as floor(ply/2)+1 numbers
        // every Black move one too high.
        moveNumber: moveNumberForPly(m.ply),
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
    if (dropCp >= 100 && drop.ply <= LEAK_SEARCH_PLIES) {
      if (!worst || dropCp > worst.evalDropCp) {
        worst = {
          ply: drop.ply,
          // Derived from the ply — see leakFromAnalysis.
          moveNumber: moveNumberForPly(drop.ply),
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
    const moves = (g.openingMoves ?? []).slice(0, MAX_LINE_PLIES);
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
 * Pick the example game to drill from the fetched candidates. The
 * archive flags an opening as a leak from flagged moves across ALL its
 * games (any ply), while a row's leak is the worst ≥100cp slip in the
 * first 24 plies of ONE example game — so the most-flagged example
 * game can still be clean in its first 24 plies while the filter
 * lists the line under Leaks. Prefer a candidate that actually has a
 * leak, so the filter and the row agree whenever one of the fetched
 * example games has an early slip; fall back to the first loadable
 * game when none does.
 */
export function pickExampleGame<T extends { leakMove?: RepertoireLine['leakMove'] }>(
  candidates: T[],
): T | null {
  return candidates.find((c) => c.leakMove) ?? candidates[0] ?? null;
}

/**
 * Load one line's quiz moves. First tries the archive's example game ids
 * via the existing fetch-games proxy (PGN → first 24 plies), then the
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
        const candidates: Extract<LoadedLineMoves, { status: 'ready' }>[] = [];
        for (const id of line.exampleGameIds) {
          const game = gameById.get(id);
          if (!game?.pgn) continue;
          const moves = replaySanLineToOpeningMoves(
            sansFromPgn(game.pgn).slice(0, MAX_LINE_PLIES),
          );
          if (moves.length < 4) continue;
          candidates.push({
            status: 'ready',
            moves,
            leakMove: leakFromAnalysis(analysisById.get(id)),
          });
        }
        const picked = pickExampleGame(candidates);
        if (picked) return picked;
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

/**
 * The refutation: what actually punishes your old move. `scoreCp` /
 * `mate` are from YOUR perspective after your move + the opponent's
 * best reply (the engine's score at that point is the opponent's, so
 * it is negated). `pvSans` is the principal variation after your move
 * (opponent's reply first), up to 4 plies. `note` is a plain-language
 * line derived from that variation (material won, check, mate) — or
 * null when the line supports no specific claim. Absent when the
 * refutation could not be computed; the fix still stands without it.
 */
export interface LeakRefutation {
  replySan: string;
  replyUci: string;
  scoreCp: number;
  mate: number | null;
  pvSans: string[];
  note: string | null;
}

/**
 * The engine's correction for a leak: the best move at the leak
 * position, from the on-device Stockfish (depth 12, the same depth as
 * game analysis). `scoreCp` is the engine's evaluation of the leak
 * position from the side-to-move's perspective — i.e. how the position
 * stands for you after the best move. `replySan` is the opponent's
 * best reply after the correction, so the drill can continue from the
 * corrected position instead of ending at the fix. `fixPvSans` is the
 * principal variation after the fix (opponent's reply first), so the
 * fix can be stepped through on the board. `refutation` is what
 * punishes your old move, when it could be computed.
 */
type LeakCorrection =
  | { status: 'loading' }
  | {
      status: 'ready';
      bestSan: string;
      bestUci: string;
      scoreCp: number;
      mate: number | null;
      replySan?: string;
      replyUci?: string;
      fixPvSans: string[];
      refutation?: LeakRefutation;
    }
  | { status: 'unavailable'; note: string }
  | { status: 'none'; note: string };

/** Engine depth for leak corrections (same as game analysis). */
const CORRECTION_DEPTH = 12;
/** Hard ceiling for one line's correction (best move + opponent reply
    + refutation — three depth-12 searches). */
const CORRECTION_TIMEOUT_MS = 45_000;

/** "7...Be6" / "12. Nf3" — move number + SAN. */
export function moveLabel(moveNumber: number, color: PlayerColor, san: string): string {
  return color === 'white' ? `${moveNumber}. ${san}` : `${moveNumber}...${san}`;
}

/** Engine score as pawns with sign ("+0.35" / "-1.24"); mate as "#3". */
export function formatEngineScore(scoreCp: number, mate: number | null): string {
  if (mate !== null) return `#${mate}`;
  const pawns = scoreCp / 100;
  return `${pawns >= 0 ? '+' : ''}${pawns.toFixed(2)}`;
}

/** SAN for a legal UCI move in a position, or null. */
export function sanFromUci(fen: string, uci: string): string | null {
  const chess = new Chess(fen);
  try {
    const move = chess.move({
      from: uci.slice(0, 2),
      to: uci.slice(2, 4),
      promotion: uci.length > 4 ? (uci[4] as 'q' | 'r' | 'b' | 'n') : undefined,
    });
    return move ? move.san : null;
  } catch {
    return null;
  }
}

/** Eval for the player as words: "+0.35", "-1.24", or "mate in 3 for White". */
export function formatPlayerEval(
  scoreCp: number,
  mate: number | null,
  opponentName: string,
): string {
  if (mate !== null) {
    return mate < 0 ? `mate in ${-mate} for ${opponentName}` : `#${mate}`;
  }
  return formatEngineScore(scoreCp, null);
}

/** A line's average eval after 10 moves, player perspective ("+0.35"),
    or null when the line has no recorded eval — never an invented number. */
export function formatStandingEval(line: {
  avgEvalAfter10Cp: number | null;
  color: PlayerColor;
}): string | null {
  if (line.avgEvalAfter10Cp === null) return null;
  return formatPlayerEval(
    line.avgEvalAfter10Cp,
    null,
    line.color === 'white' ? 'Black' : 'White',
  );
}

/** Live standing eval for one line, computed on the device when a
    no-leak line is opened: the Stockfish eval (player perspective) at
    the end of the line's first 10 moves, or at the line's last ply
    when the line is shorter (`plies` records which). `'failed'` when
    the engine could not evaluate — never an invented number. */
export type LiveStandingEval =
  | { status: 'ready'; scoreCp: number; mate: number | null; plies: number }
  | { status: 'failed' };

/** Standing-eval display for a no-leak line: the recorded average
    after 10 moves when the archive has one, else the live on-device
    eval computed when the line was opened. Returns the display string
    ("+0.35" / "#3") and the move count it is after, or null when the
    standing eval is unknown. */
export function resolveStandingEval(
  line: { avgEvalAfter10Cp: number | null; color: PlayerColor },
  live: LiveStandingEval | undefined,
): { text: string; afterMoves: number } | null {
  if (line.avgEvalAfter10Cp !== null) {
    const text = formatStandingEval(line);
    return text ? { text, afterMoves: 10 } : null;
  }
  if (live?.status === 'ready') {
    return {
      text: formatPlayerEval(
        live.scoreCp,
        live.mate,
        line.color === 'white' ? 'Black' : 'White',
      ),
      afterMoves: moveNumberForPly(live.plies),
    };
  }
  return null;
}

/** Stockfish scores from the side to move's perspective — flip it when
    it is the opponent's turn so the readout is always from your
    perspective (same convention as the refutation score in
    computeLeakCorrection). */
export function playerPerspectiveEval(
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

/** Live eval (player perspective) as White-perspective numbers for
    the eval bar: flip the sign when you play Black, so the bar and
    the numeric chip — both fed by the same live eval — can never
    disagree about the position. */
export function barEvalWhitePerspective(
  evalForBoard: { scoreCp: number; mate: number | null },
  playerColor: PlayerColor,
): { scoreWhiteCp: number; mateWhite: number | null } {
  const sign = playerColor === 'white' ? 1 : -1;
  return {
    scoreWhiteCp: sign * evalForBoard.scoreCp,
    mateWhite: evalForBoard.mate !== null ? sign * evalForBoard.mate : null,
  };
}

/** One comparable number for an eval: mate dominates, in centipawns. */
function effectiveCp(scoreCp: number, mate: number | null): number {
  if (mate !== null) return mate > 0 ? 100_000 : -100_000;
  return scoreCp;
}

/** "7...Be6 8. f4! 9. Nf3" — SAN list with move numbers, starting at
    `startMoveNumber`/`startColor`. `bangIndex` marks the punishing
    move with "!" (the opponent's best reply in a refutation). */
export function formatContinuationSans(
  startMoveNumber: number,
  startColor: PlayerColor,
  sans: string[],
  bangIndex: number | null = null,
): string {
  const parts: string[] = [];
  let moveNumber = startMoveNumber;
  let color = startColor;
  sans.forEach((san, i) => {
    const label =
      color === 'white'
        ? `${moveNumber}. ${san}`
        : parts.length === 0
          ? `${moveNumber}...${san}`
          : san;
    parts.push(i === bangIndex ? `${label}!` : label);
    if (color === 'black') moveNumber += 1;
    color = color === 'white' ? 'black' : 'white';
  });
  return parts.join(' ');
}

export interface ContinuationStep {
  san: string;
  fenAfter: string;
}

/** Replay `sans` from `fenBefore`, stopping at the first illegal move.
    Every returned SAN is legal in its position — the step-through can
    never show an invented move. */
export function replayContinuation(fenBefore: string, sans: string[]): ContinuationStep[] {
  const chess = new Chess(fenBefore);
  const out: ContinuationStep[] = [];
  for (const san of sans) {
    try {
      const moved = chess.move(san);
      if (!moved) break;
      out.push({ san: moved.san, fenAfter: chess.fen() });
    } catch {
      break;
    }
  }
  return out;
}

/** PV SANs that are actually legal in `fen`, up to `limit` — the
    engine's PV is already converted from UCI, but replaying it guards
    against a stale or truncated line. */
export function validatedPvSans(fen: string, pvSans: string[], limit: number): string[] {
  return replayContinuation(fen, pvSans.slice(0, limit)).map((s) => s.san);
}

const PIECE_VALUES: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9 };

/**
 * Plain-language note for a refutation, derived only from what the
 * variation actually shows: material the opponent wins along the line,
 * whether the punishing reply comes with check, or a forced mate.
 * `sans` is your move followed by the opponent's principal variation
 * (reply first). Returns null when the line supports no specific claim
 * — the eval numbers then speak for themselves instead of an invented
 * tactical story.
 */
export function deriveRefutationNote(
  fenBefore: string,
  sans: string[],
  playerColor: PlayerColor,
  mate: number | null,
): string | null {
  const opponentColor = playerColor === 'white' ? 'black' : 'white';
  const opponentName = opponentColor === 'white' ? 'White' : 'Black';
  // mate is from the player's perspective: negative means the player is mated.
  if (mate !== null && mate < 0) {
    return `${opponentName} has mate in ${-mate} after your move.`;
  }
  const chess = new Chess(fenBefore);
  const playerPiece = playerColor === 'white' ? 'w' : 'b';
  const capturedByOpponent: string[] = [];
  const capturedByPlayer: string[] = [];
  let replyGivesCheck = false;
  for (let i = 0; i < sans.length; i++) {
    let moved;
    try {
      moved = chess.move(sans[i]);
    } catch {
      break;
    }
    if (!moved) break;
    if (moved.captured) {
      if (moved.color === playerPiece) capturedByPlayer.push(moved.captured);
      else capturedByOpponent.push(moved.captured);
    }
    // The punishing reply is the second move of the variation (your
    // move, then the opponent's reply); it gives check when the side
    // to move afterwards is in check.
    if (i === 1 && chess.inCheck()) replyGivesCheck = true;
  }
  const value = (pieces: string[]) =>
    pieces.reduce((sum, p) => sum + (PIECE_VALUES[p] ?? 0), 0);
  const oppGain = value(capturedByOpponent) - value(capturedByPlayer);
  const has = (pieces: string[], p: string) => pieces.includes(p);
  let material: string | null = null;
  if (oppGain >= 1) {
    if (
      has(capturedByOpponent, 'r') &&
      (has(capturedByPlayer, 'n') || has(capturedByPlayer, 'b')) &&
      oppGain === 2
    ) {
      material = 'wins the exchange';
    } else if (
      oppGain === 1 &&
      capturedByOpponent.length === 1 &&
      capturedByOpponent[0] === 'p' &&
      capturedByPlayer.length === 0
    ) {
      material = 'wins a pawn';
    } else if (
      oppGain === 2 &&
      capturedByOpponent.every((p) => p === 'p') &&
      capturedByPlayer.length === 0
    ) {
      material = 'wins two pawns';
    } else if (
      oppGain === 3 &&
      capturedByOpponent.length === 1 &&
      capturedByPlayer.length === 0
    ) {
      material = 'wins a minor piece';
    } else if (
      oppGain === 5 &&
      capturedByOpponent.length === 1 &&
      capturedByPlayer.length === 0
    ) {
      material = 'wins a rook';
    } else if (
      oppGain === 9 &&
      capturedByOpponent.length === 1 &&
      capturedByPlayer.length === 0
    ) {
      material = 'wins the queen';
    } else {
      material = `wins about ${oppGain} pawns of material`;
    }
  }
  const parts: string[] = [];
  if (material) parts.push(`${opponentName} ${material}.`);
  if (replyGivesCheck) parts.push('The reply comes with check.');
  if (parts.length === 0) return null;
  return parts.join(' ');
}

export interface DrillSlice {
  moves: ParsedOpeningMove[];
  startFen: string;
  /** Always false now: every drill starts from move 1 (see
      sliceDrillMoves). Kept so the slice shape stays stable. */
  startedMidLine: boolean;
  /** Ply the drill starts at — always 1. */
  startPly: number;
}

/**
 * Where a leak line's drill starts: always from move 1. The drill
 * used to jump in a few plies before a deep slip, but playing the
 * line out from the beginning is how the user learns it — starting
 * at move 9 for a leak at move 11 is not intuitive, and the lead-in
 * moves are part of the quiz, not recital to skip. The drill is the
 * whole line (fix at the leak ply, then the opponent's best reply
 * and the rest of the line where legal), so the slip is reached by
 * playing, not by skipping to it.
 */
export function sliceDrillMoves(
  moves: ParsedOpeningMove[],
  _leak: RepertoireLine['leakMove'] | undefined,
): DrillSlice {
  return { moves, startFen: STARTING_FEN, startedMidLine: false, startPly: 1 };
}

/** Build one ParsedOpeningMove by playing `san` from `fenBefore`. */
export function moveFromFen(
  fenBefore: string,
  san: string,
  ply: number,
  moveNumber: number,
  color: PlayerColor,
): ParsedOpeningMove | null {
  const chess = new Chess(fenBefore);
  try {
    const moved = chess.move(san);
    if (!moved) return null;
    return {
      moveNumber,
      color,
      ply,
      san: moved.san,
      fenBefore,
      fenAfter: chess.fen(),
    };
  } catch {
    return null;
  }
}

/**
 * The drill line for a line with an engine correction: your moves up to
 * the leak, then the correction instead of your old move, then the
 * opponent's best reply, then the rest of your game line — but only the
 * moves that are still legal in the corrected position (the game
 * continued from your old move, so later moves may not fit the new
 * position; the first illegal one ends the drill line). Without a
 * correction the drill is your line as played.
 */
export function buildDrillMoves(
  moves: ParsedOpeningMove[],
  leak: NonNullable<RepertoireLine['leakMove']>,
  correction: Extract<LeakCorrection, { status: 'ready' }>,
): ParsedOpeningMove[] {
  const leakIdx = leak.ply - 1;
  const leakMove = moves[leakIdx];
  if (!leakMove) return moves;
  const fix = moveFromFen(
    leakMove.fenBefore,
    correction.bestSan,
    leak.ply,
    leak.moveNumber,
    leakMove.color,
  );
  if (!fix) return moves;
  const out = [...moves.slice(0, leakIdx), fix];
  let fen = fix.fenAfter;
  let nextPly = leak.ply + 1;
  let replyPlayed = false;
  if (correction.replySan) {
    const replyColor = leakMove.color === 'white' ? 'black' : 'white';
    const reply = moveFromFen(
      fen,
      correction.replySan,
      nextPly,
      moveNumberForPly(nextPly),
      replyColor,
    );
    if (reply) {
      out.push(reply);
      fen = reply.fenAfter;
      nextPly += 1;
      replyPlayed = true;
    }
  }
  // Remaining game moves: with an engine reply they start after the
  // reply ply; without one, the game's own reply (the opponent's next
  // move) is the first continuation. A move is only kept when it is
  // the side to move's — SAN carries no colour, so replaying a Black
  // move on White's turn would silently play a different piece.
  // The first move that does not fit ends the drill line.
  const chess = new Chess(fen);
  const startIdx = leakIdx + (replyPlayed ? 2 : 1);
  for (let i = startIdx; i < moves.length; i++) {
    const m = moves[i];
    const sideToMove = chess.turn() === 'w' ? 'white' : 'black';
    if (m.color !== sideToMove) break;
    try {
      const played = chess.move(m.san);
      if (!played) break;
      out.push({
        moveNumber: m.moveNumber,
        color: m.color,
        ply: nextPly,
        san: played.san,
        fenBefore: fen,
        fenAfter: chess.fen(),
      });
      fen = chess.fen();
      nextPly += 1;
    } catch {
      break;
    }
  }
  return out;
}

/**
 * Ask the on-device Stockfish for the best move at the leak position
 * (and the opponent's best reply after it), plus the refutation: what
 * the opponent's best reply is after YOUR old move, and how bad the
 * position gets — so the trainer can show why the old move is bad,
 * not just that it is. Returns 'unavailable' when the engine cannot
 * evaluate, and 'none' when the engine agrees with your move — no
 * correction to teach. Never invents a move: every SAN is validated
 * as legal in its position. A refutation that fails (or that a fresh
 * eval does not actually show as worse than the fix) is dropped
 * silently — the correction still stands without it.
 */
export async function computeLeakCorrection(
  moves: ParsedOpeningMove[],
  leak: NonNullable<RepertoireLine['leakMove']>,
  evaluate: (fen: string) => Promise<StockfishEval>,
): Promise<LeakCorrection> {
  const leakMove = moves[leak.ply - 1];
  if (!leakMove) {
    return {
      status: 'unavailable',
      note: 'The leak position could not be found in this line.',
    };
  }
  let res: StockfishEval;
  try {
    res = await evaluate(leakMove.fenBefore);
  } catch {
    return {
      status: 'unavailable',
      note: 'The engine could not evaluate this position. Your line drills as played.',
    };
  }
  const bestUci = legalMoveUci(leakMove.fenBefore, res.bestMoveUci);
  const bestSan = bestUci ? sanFromUci(leakMove.fenBefore, bestUci) : null;
  if (!bestUci || !bestSan) {
    return {
      status: 'unavailable',
      note: 'The engine gave no usable move for this position. Your line drills as played.',
    };
  }
  // The engine agrees with your move: nothing to correct here.
  if (bestSan === leak.san) {
    return {
      status: 'none',
      note: `Stockfish agrees with ${moveLabel(moveNumberForPly(leak.ply), leakMove.color, leak.san)} here — no better move at depth ${CORRECTION_DEPTH}.`,
    };
  }
  const fix = moveFromFen(
    leakMove.fenBefore,
    bestSan,
    leak.ply,
    moveNumberForPly(leak.ply),
    leakMove.color,
  );
  if (!fix) {
    return {
      status: 'unavailable',
      note: 'The engine’s best move could not be played in this position. Your line drills as played.',
    };
  }
  // Opponent's best reply after the fix, so the drill can continue
  // from the corrected position. A failure here only drops the reply —
  // the correction itself still stands and the drill ends after it.
  let replySan: string | undefined;
  let replyUci: string | undefined;
  let fixPvSans: string[] = [];
  try {
    const replyRes = await evaluate(fix.fenAfter);
    const rUci = legalMoveUci(fix.fenAfter, replyRes.bestMoveUci);
    const rSan = rUci ? sanFromUci(fix.fenAfter, rUci) : null;
    if (rUci && rSan) {
      replyUci = rUci;
      replySan = rSan;
    }
    fixPvSans = validatedPvSans(fix.fenAfter, replyRes.pvSan ?? [], 4);
  } catch {
    // No reply: the drill ends after the correction.
  }
  // The refutation: play YOUR old move, then ask the engine what the
  // opponent does to you. The engine's score there is the opponent's
  // perspective, so it is negated to yours. Only kept when the fresh
  // eval actually shows the old move as worse than the fix.
  let refutation: LeakRefutation | undefined;
  const oldMove = moveFromFen(
    leakMove.fenBefore,
    leak.san,
    leak.ply,
    moveNumberForPly(leak.ply),
    leakMove.color,
  );
  if (oldMove) {
    try {
      const refRes = await evaluate(oldMove.fenAfter);
      const refUci = legalMoveUci(oldMove.fenAfter, refRes.bestMoveUci);
      const refSan = refUci ? sanFromUci(oldMove.fenAfter, refUci) : null;
      if (refUci && refSan) {
        const refScoreCp = -refRes.scoreCp;
        const refMate = refRes.mate !== null ? -refRes.mate : null;
        const pvSans = validatedPvSans(oldMove.fenAfter, refRes.pvSan ?? [], 4);
        if (effectiveCp(refScoreCp, refMate) < effectiveCp(res.scoreCp, res.mate)) {
          refutation = {
            replySan: refSan,
            replyUci: refUci,
            scoreCp: refScoreCp,
            mate: refMate,
            pvSans,
            note: deriveRefutationNote(
              leakMove.fenBefore,
              [leak.san, ...pvSans],
              leakMove.color,
              refMate,
            ),
          };
        }
      }
    } catch {
      // No refutation: the correction still stands.
    }
  }
  return {
    status: 'ready',
    bestSan,
    bestUci,
    scoreCp: res.scoreCp,
    mate: res.mate,
    replySan,
    replyUci,
    fixPvSans,
    refutation,
  };
}

export function OpeningRepertoireTrainer({
  games,
  archivedGames,
  getEngine,
  archive,
  archiveLoaded,
  botLineRequest,
  onBotLineRequestHandled,
}: OpeningRepertoireTrainerProps) {
  // Lines come from the full archive, not from loaded games — the trainer
  // is populated on first open even when Review has loaded nothing yet.
  const archiveWhiteLines = useMemo(() => buildArchiveLines(archive, 'white'), [archive]);
  const archiveBlackLines = useMemo(() => buildArchiveLines(archive, 'black'), [archive]);

  // The advisor request the trainer has taken over for this session
  // (the parent clears its copy once handed over — see the effect
  // below — so a later remount never re-opens the same request).
  const [activeBotRequest, setActiveBotRequest] = useState<BotLineRequest | null>(null);
  // A recommended line the archive already has is used as-is, never
  // duplicated; only a line with no games yet gets a synthetic entry.
  const advisorExistingLine = useMemo(() => {
    if (!activeBotRequest) return null;
    const lines =
      activeBotRequest.colour === 'white' ? archiveWhiteLines : archiveBlackLines;
    return lines.find((l) => l.opening === activeBotRequest.name) ?? null;
  }, [activeBotRequest, archiveWhiteLines, archiveBlackLines]);
  const advisorSyntheticLine = useMemo((): RepertoireLine | null => {
    if (!activeBotRequest || advisorExistingLine) return null;
    const moves = replaySanLineToOpeningMoves(sansFromMainLine(activeBotRequest.mainLine));
    if (moves.length < 2) return null;
    return {
      id: `advisor::${activeBotRequest.colour}::${activeBotRequest.name}`,
      color: activeBotRequest.colour,
      opening: activeBotRequest.name,
      moves,
      moveSignature: formatLineMoves(moves.slice(0, 10)),
      games: 0,
      scorePct: 0,
      avgEvalAfter10Cp: null,
      exampleGameIds: [],
    };
  }, [activeBotRequest, advisorExistingLine]);
  const whiteLines = useMemo(
    () =>
      advisorSyntheticLine && advisorSyntheticLine.color === 'white'
        ? [advisorSyntheticLine, ...archiveWhiteLines]
        : archiveWhiteLines,
    [archiveWhiteLines, advisorSyntheticLine],
  );
  const blackLines = useMemo(
    () =>
      advisorSyntheticLine && advisorSyntheticLine.color === 'black'
        ? [advisorSyntheticLine, ...archiveBlackLines]
        : archiveBlackLines,
    [archiveBlackLines, advisorSyntheticLine],
  );

  const [color, setColor] = useState<PlayerColor>(() =>
    blackLines.length > whiteLines.length ? 'black' : 'white',
  );
  const [filter, setFilter] = useState<LineFilter>('all');
  const [mastery, setMastery] = useState<MasteryMap>(() => loadMastery());
  // Per-line move lists, fetched on demand (see loadLineMoves).
  const [loadedMoves, setLoadedMoves] = useState<Record<string, LoadedLineMoves>>({});
  // Per-line engine corrections for leaks, cached by line id so
  // revisiting a line never re-runs the engine.
  const [corrections, setCorrections] = useState<Record<string, LeakCorrection>>({});
  // Generation token: a correction that finishes after the user moved
  // to another line must not write into the new line's slot.
  const correctionReqRef = useRef(0);

  // The trainer shares one single-threaded engine worker with the rest
  // of OpeningsTab, and evaluatePosition is not safe to call twice
  // concurrently on it (both calls listen to the same output lines, so
  // one search's bestmove can resolve the other). Every engine call in
  // this component — leak corrections and "Check best move" — goes
  // through this queue, one search at a time.
  const engineQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const queueEngineEval = useCallback(
    <T,>(fn: () => Promise<T>): Promise<T> => {
      const run = engineQueueRef.current.then(fn, fn);
      engineQueueRef.current = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    [],
  );

  // The bot's own engine instance, separate from the shared eval
  // engine above: bot moves run strength-limited (Skill Level /
  // UCI_Elo), and those options stay set on the instance between
  // calls — a full-strength eval issued to a limited instance would be
  // wrong, so the two never share a worker. Bot moves are serialised
  // through their own queue for the same single-threaded reason.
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
  useEffect(
    () => () => {
      botWorkerRef.current?.terminate();
      botWorkerRef.current = null;
    },
    [],
  );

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

  // The correction for the selected line (if it has a leak).
  const correction = selectedLine ? corrections[selectedLine.id] : undefined;

  // The drill line: your moves up to the leak, then the engine's fix
  // instead of your old move, then the opponent's best reply, then the
  // rest of your game line where it is still legal. Without a ready
  // correction the drill is your line as played (first 16 plies).
  // Every drill starts from move 1 — leak lines included — so the
  // slip is reached by playing the line out, not by jumping in
  // next to it.
  const drillSlice = useMemo((): DrillSlice => {
    if (!activeLine) {
      return { moves: [], startFen: STARTING_FEN, startedMidLine: false, startPly: 1 };
    }
    const leak = activeLine.leakMove;
    if (!leak || correction?.status !== 'ready') {
      return {
        moves: activeLine.moves.slice(0, MAX_QUIZ_PLIES),
        startFen: STARTING_FEN,
        startedMidLine: false,
        startPly: 1,
      };
    }
    return sliceDrillMoves(buildDrillMoves(activeLine.moves, leak, correction), leak);
  }, [activeLine, correction]);
  const drillMoves = drillSlice.moves;

  // The drill cannot start while a leak's fix is still being computed:
  // the board waits for the correction (or its honest "no fix" note)
  // so the run never teaches the old move by accident.
  // Fresh game vs bot: a free game from the starting position, with no
  // repertoire line. Null when the bot game belongs to a line (or
  // there is no bot game). The value is the colour you play.
  const [freshBotColor, setFreshBotColor] = useState<PlayerColor | null>(null);
  /** Colour chooser for a fresh game, opened from the top bar. */
  const [freshChooserOpen, setFreshChooserOpen] = useState(false);
  /** Opening chosen for a fresh bot game (null = free fresh game or
      line game). The colour played is always the opening's
      recommended side. */
  const [freshOpening, setFreshOpening] = useState<RecommendedOpening | null>(null);
  /** Synthetic line for a fresh bot game: no moves, no leak — the bot
      game starts from the starting position and any legal move is
      accepted. drillLine falls back to it, so the whole bot-game UI
      (board, eval bar, Restart/End, bot engine) works unchanged;
      quiz code never sees it, because a fresh game always runs in
      bot mode. An opening game is the same shape, except the line
      carries the tabiya moves and the game is seeded with them. */
  const freshLine: RepertoireLine | null = useMemo(() => {
    if (!freshBotColor) return null;
    if (freshOpening) {
      const moves = replaySanLineToOpeningMoves(sansFromMainLine(freshOpening.firstMoves));
      return {
        id: `fresh-opening::${freshOpening.id}`,
        color: freshBotColor,
        opening: freshOpening.name,
        moves,
        moveSignature: formatLineMoves(moves),
        games: 0,
        scorePct: 0,
        avgEvalAfter10Cp: null,
        exampleGameIds: [],
      };
    }
    return {
      id: `fresh::${freshBotColor}`,
      color: freshBotColor,
      opening: 'Fresh game',
      moves: [],
      moveSignature: '',
      games: 0,
      scorePct: 0,
      avgEvalAfter10Cp: null,
      exampleGameIds: [],
    };
  }, [freshBotColor, freshOpening]);

  const drillReady =
    movesStatus === 'ready' &&
    (!activeLine?.leakMove || correction?.status !== 'loading');
  const drillLine = useMemo(
    () =>
      freshLine ??
      (activeLine && drillReady
        ? { ...activeLine, moves: drillMoves }
        : null),
    [freshLine, activeLine, drillReady, drillMoves],
  );
  // A fresh game needs no line moves: the board is ready immediately,
  // even while the selected line's moves are still loading.
  const boardState: 'loading' | 'unavailable' | 'correcting' | 'ready' =
    freshBotColor
      ? 'ready'
      : movesStatus === 'loading'
        ? 'loading'
        : movesStatus === 'unavailable'
          ? 'unavailable'
          : activeLine?.leakMove && correction?.status === 'loading'
            ? 'correcting'
            : 'ready';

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

  // Once a line's moves are loaded and its leak is known, ask the
  // on-device Stockfish for the fix: the best move at the leak
  // position, plus the opponent's best reply after it. A line whose
  // correction is still loading does not start its drill — the drill
  // waits for the fix (or for the honest "no fix" note) first, so a
  // run never teaches the old move by accident.
  useEffect(() => {
    if (!selectedLine || !selectedLoaded || selectedLoaded.status !== 'ready') return;
    const leak = selectedLoaded.leakMove;
    if (!leak) return;
    const lineId = selectedLine.id;
    if (corrections[lineId]) return;
    const req = ++correctionReqRef.current;
    setCorrections((prev) =>
      prev[lineId] ? prev : { ...prev, [lineId]: { status: 'loading' } },
    );
    void (async () => {
      try {
        const result = await withTimeout(
          computeLeakCorrection(selectedLoaded.moves, leak, (fen) =>
            queueEngineEval(() => getEngine().evaluatePosition(fen, CORRECTION_DEPTH)),
          ),
          CORRECTION_TIMEOUT_MS,
        );
        if (correctionReqRef.current !== req) return;
        setCorrections((prev) => ({ ...prev, [lineId]: result }));
      } catch {
        if (correctionReqRef.current !== req) return;
        setCorrections((prev) => ({
          ...prev,
          [lineId]: {
            status: 'unavailable',
            note: 'The engine took too long to check this position. Your line drills as played.',
          },
        }));
      }
    })();
  }, [selectedLine, selectedLoaded, corrections, getEngine, queueEngineEval]);

  // Drill playback state
  const [plyIndex, setPlyIndex] = useState(0); // 0..drillLine.moves.length
  const [mistakesInRun, setMistakesInRun] = useState(0);
  const [streak, setStreak] = useState(0);
  const [showHint, setShowHint] = useState(false);
  const [runComplete, setRunComplete] = useState(false);
  /** The engine's fix was played during this run (leak lines only). */
  const [correctionPlayed, setCorrectionPlayed] = useState(false);
  /**
   * The "why" step-through: which continuation is on the board and how
   * far through it. 'old' = your move + the opponent's punishing reply;
   * 'fix' = the engine's fix + the opponent's best reply. Null = the
   * normal drill. Stepping through never changes the drill state.
   */
  const [whyView, setWhyView] = useState<{ kind: 'old' | 'fix'; step: number } | null>(null);
  const [feedback, setFeedback] = useState<{
    kind: 'correct' | 'wrong' | 'leak' | 'engine';
    title: string;
    detail?: string;
    arrow?: { startSquare: string; endSquare: string; color: string };
  } | null>(null);
  const [checkingEngine, setCheckingEngine] = useState(false);
  // Live Stockfish eval of the position on the board, from your
  // perspective — updated as the drill moves are played. The displayed
  // eval is always tied to its FEN, so a result for an older position
  // is never shown; `liveEvalLoading` covers the "evaluating…" state.
  const [liveEval, setLiveEval] = useState<{
    fen: string;
    scoreCp: number;
    mate: number | null;
  } | null>(null);
  const [liveEvalLoading, setLiveEvalLoading] = useState(false);
  const liveEvalReqRef = useRef(0);
  // Live standing eval per line id, computed on-device when a no-leak
  // line is opened (see the effect below). Cached for the session, so
  // reopening a line never re-runs the engine; rows never opened are
  // never evaluated. `liveStandingEvalLoading` is the line id whose
  // eval is in flight, or null.
  const [liveStandingEvals, setLiveStandingEvals] = useState<Record<string, LiveStandingEval>>(
    {},
  );
  const [liveStandingEvalLoading, setLiveStandingEvalLoading] = useState<string | null>(null);
  const liveStandingEvalReqRef = useRef(0);
  const recordedRunRef = useRef<string | null>(null);

  // "Play vs bot" game state: a free game from the line's opening
  // against the strength-limited bot, instead of the quiz's fixed
  // script. The user plays their colour and any legal move is
  // accepted — leaving the recorded line just shows an "off the line"
  // note, never a rejection. Bot games never count toward mastery.
  const [drillMode, setDrillMode] = useState<DrillMode>('quiz');
  const [botElo, setBotElo] = useState<BotElo>(() => loadBotElo());
  const [botMoves, setBotMoves] = useState<BotPlayedMove[]>([]);
  const [botThinking, setBotThinking] = useState(false);
  const [botOver, setBotOver] = useState<{ reason: string } | null>(null);
  const [botError, setBotError] = useState<string | null>(null);
  const [botOffLine, setBotOffLine] = useState<{ ply: number; expectedSan: string } | null>(null);
  /** Bumped by "Retry bot move" so the bot effect re-fires after a failure. */
  const [botMoveNonce, setBotMoveNonce] = useState(0);
  /** Generation token: a bot move that finishes after the game was
      reset, ended, or left must never be applied to the new game. */
  const botGameRef = useRef(0);

  // Reset board whenever drillLine changes
  const resetLine = useCallback((line: RepertoireLine | null) => {
    setPlyIndex(0);
    setMistakesInRun(0);
    setShowHint(false);
    setRunComplete(false);
    setCorrectionPlayed(false);
    setWhyView(null);
    setFeedback(null);
    setCheckingEngine(false);
    recordedRunRef.current = null;
    if (!line) return;
  }, []);

  /** Fresh bot game (startpos, bot to move first when you play Black). */
  const resetBotGame = useCallback(() => {
    botGameRef.current += 1;
    setBotMoves([]);
    setBotThinking(false);
    setBotOver(null);
    setBotError(null);
    setBotOffLine(null);
  }, []);

  const handleSetDrillMode = useCallback(
    (mode: DrillMode) => {
      if (mode === drillMode) return;
      // Invalidate any bot move in flight — it must never land on the
      // quiz board or on a fresh bot game.
      botGameRef.current += 1;
      setBotThinking(false);
      setDrillMode(mode);
      if (mode === 'quiz') {
        setFreshBotColor(null);
        setFreshOpening(null);
      }
      if (mode === 'bot') resetBotGame();
    },
    [drillMode, resetBotGame],
  );

  /** Start a fresh game vs the bot from the starting position, playing
      the given colour. No line, no leak, no quiz — just a free game.
      The bot moves first when you play Black (see the bot effect). */
  const startFreshBotGame = useCallback(
    (colour: PlayerColor) => {
      botGameRef.current += 1;
      setBotThinking(false);
      setFreshChooserOpen(false);
      setFreshOpening(null);
      setFreshBotColor(colour);
      setDrillMode('bot');
      resetBotGame();
    },
    [resetBotGame],
  );

  /** Start a bot game from an opening's tabiya: the firstMoves are
      pre-played on the board and in the move list, you play the
      recommended side, and the bot moves first from the tabiya —
      every tabiya ends with the opponent to move (Italian 5 plies
      and London 3 plies end Black to move; Caro-Kann and QGD/Slav
      4 plies end White to move), so the bot effect fires as soon
      as the seeded position is on the board. */
  const startOpeningBotGame = useCallback(
    (opening: RecommendedOpening) => {
      const tabiya = replaySansToBotMoves(sansFromMainLine(opening.firstMoves));
      if (tabiya.length === 0) return;
      botGameRef.current += 1;
      setBotThinking(false);
      setFreshChooserOpen(false);
      setFreshOpening(opening);
      setFreshBotColor(opening.colour);
      setDrillMode('bot');
      resetBotGame();
      setBotMoves(tabiya);
    },
    [resetBotGame],
  );

  /** Restart the current bot game: an opening game restarts from its
      tabiya (moves re-seeded), a free fresh game from the starting
      position, a line game from the line's start. */
  const restartBotGame = useCallback(() => {
    resetBotGame();
    if (freshOpening) {
      setBotMoves(replaySansToBotMoves(sansFromMainLine(freshOpening.firstMoves)));
    }
  }, [resetBotGame, freshOpening]);

  /** Pick a line from the list: a fresh game (if one is running) ends
      and the line takes over the board. */
  const handleSelectLine = useCallback((lineId: string) => {
    setFreshBotColor(null);
    setFreshOpening(null);
    setSelectedLineId(lineId);
  }, []);

  const handleSetBotElo = useCallback((elo: BotElo) => {
    setBotElo(elo);
    saveBotElo(elo);
  }, []);

  const endBotGame = useCallback(() => {
    if (botOver) return;
    botGameRef.current += 1;
    setBotThinking(false);
    setBotOver({ reason: 'Game ended — final position on the board.' });
  }, [botOver]);

  useEffect(() => {
    resetLine(drillLine);
  }, [drillLine, resetLine]);

  // A new line means a new bot game — the old game's moves belong to
  // the old opening. A fresh game has no line: a selected-line change
  // behind it (e.g. switching the colour tab) must not wipe the game
  // in progress. Picking a line clears freshBotColor first
  // (handleSelectLine), so the reset still runs when a line takes over.
  useEffect(() => {
    if (freshBotColor) return;
    resetBotGame();
  }, [selectedLineId, freshBotColor, resetBotGame]);

  // Take over an advisor request (first effect): remember it for the
  // session and tell the parent its copy is handled, so a later
  // remount never re-opens the same request.
  const botRequestNonceRef = useRef(-1);
  useEffect(() => {
    if (!botLineRequest) return;
    if (botRequestNonceRef.current === botLineRequest.nonce) return;
    botRequestNonceRef.current = botLineRequest.nonce;
    setActiveBotRequest(botLineRequest);
    onBotLineRequestHandled?.();
  }, [botLineRequest, onBotLineRequestHandled]);

  // Open the taken-over request (second effect): pick the line — the
  // archive's own line when it exists, else the synthetic one built
  // from the recommendation's main line — and start a bot game on it.
  // Handled once per nonce, so an archive refresh rebuilding the line
  // objects never re-selects or restarts the game.
  const botRequestHandledRef = useRef(-1);
  useEffect(() => {
    if (!activeBotRequest) return;
    if (botRequestHandledRef.current === activeBotRequest.nonce) return;
    const target = advisorExistingLine ?? advisorSyntheticLine;
    if (!target) return;
    botRequestHandledRef.current = activeBotRequest.nonce;
    if (advisorSyntheticLine && target.id === advisorSyntheticLine.id) {
      setLoadedMoves((prev) =>
        prev[advisorSyntheticLine.id]
          ? prev
          : {
              ...prev,
              [advisorSyntheticLine.id]: { status: 'ready', moves: advisorSyntheticLine.moves },
            },
      );
    }
    setFilter('all');
    setColor(target.color);
    setSelectedLineId(target.id);
    setFreshBotColor(null);
    setFreshOpening(null);
    setDrillMode('bot');
    resetBotGame();
  }, [activeBotRequest, advisorExistingLine, advisorSyntheticLine, resetBotGame]);

  // Retry a failed engine correction for the selected line.
  const retryCorrection = useCallback(() => {
    if (!selectedLine) return;
    setCorrections((prev) => {
      const next = { ...prev };
      delete next[selectedLine.id];
      return next;
    });
  }, [selectedLine]);

  // Also ensure selectedLineId updates cleanly when color/filter switches
  useEffect(() => {
    if (!visibleLines.some((l) => l.id === selectedLineId)) {
      setSelectedLineId(visibleLines[0]?.id ?? null);
    }
  }, [selectedLineId, visibleLines]);

  const currentMove = drillLine ? drillLine.moves[plyIndex] ?? null : null;
  const isPlayerTurn = Boolean(drillLine && currentMove && currentMove.color === drillLine.color);
  const currentFen = useMemo(() => {
    if (!drillLine) return STARTING_FEN;
    if (plyIndex <= 0) return drillSlice.startFen;
    return drillLine.moves[plyIndex - 1]?.fenAfter ?? STARTING_FEN;
  }, [drillLine, plyIndex, drillSlice]);

  // Bot game position: the last played move's FEN, or the startpos
  // before any move. The live eval effect keys off boardFen, so it
  // tracks bot games exactly like quiz drills.
  const botFen = useMemo(
    () => (botMoves.length === 0 ? STARTING_FEN : botMoves[botMoves.length - 1].fenAfter),
    [botMoves],
  );
  const botTurnColor: PlayerColor = botMoves.length % 2 === 0 ? 'white' : 'black';
  const isBotUserTurn =
    drillMode === 'bot' && !!drillLine && !botOver && botTurnColor === drillLine.color;
  const isBotThinkingTurn =
    drillMode === 'bot' && !!drillLine && !botOver && botTurnColor !== drillLine.color;

  // Step-through continuations for the "why" panel: your move + the
  // opponent's punishing reply (and PV), and the fix + the opponent's
  // best reply. Both replayed from the leak position, so every step is
  // a legal move on the board.
  const whyContinuations = useMemo((): {
    old: ContinuationStep[];
    fix: ContinuationStep[];
    leakFenBefore: string;
  } | null => {
    if (!activeLine?.leakMove || correction?.status !== 'ready') return null;
    const leak = activeLine.leakMove;
    const leakMove = activeLine.moves[leak.ply - 1];
    if (!leakMove) return null;
    const fenBefore = leakMove.fenBefore;
    const oldSans = correction.refutation
      ? [leak.san, ...correction.refutation.pvSans]
      : [leak.san];
    const fixSans = [correction.bestSan, ...correction.fixPvSans];
    return {
      old: replayContinuation(fenBefore, oldSans),
      fix: replayContinuation(fenBefore, fixSans),
      leakFenBefore: fenBefore,
    };
  }, [activeLine, correction]);

  const whySteps = whyView && whyContinuations ? whyContinuations[whyView.kind] : null;
  const whyFen =
    whyView && whyContinuations
      ? whyView.step === 0
        ? whyContinuations.leakFenBefore
        : (whySteps?.[whyView.step - 1]?.fenAfter ?? whyContinuations.leakFenBefore)
      : null;
  // The board shows the why step-through while it is active, otherwise
  // the drill position — or the bot game position in bot mode.
  const boardFen = drillMode === 'bot' ? botFen : (whyFen ?? currentFen);

  // Standing eval for a line with no leak — the recorded average
  // after 10 moves when the archive has one, else the live on-device
  // eval computed when the line was opened — shown in the header and
  // the list row so the user can see where they stand even without a
  // leak. `standingEvalLabel` is the header suffix: the figure when
  // known, "checking standing…" while the live eval runs,
  // "standing eval —" when the engine could not evaluate.
  const standingEval =
    activeLine && !activeLine.leakMove
      ? resolveStandingEval(activeLine, liveStandingEvals[activeLine.id])
      : null;
  const standingEvalLabel =
    !activeLine || activeLine.leakMove
      ? null
      : standingEval
        ? `${standingEval.text} after ${standingEval.afterMoves} moves`
        : liveStandingEvalLoading === activeLine.id
          ? 'checking standing…'
          : liveStandingEvals[activeLine.id]?.status === 'failed'
            ? 'standing eval —'
            : null;
  // The live eval for the position actually on the board — only when
  // it belongs to that FEN, so a result for an older position is never
  // displayed.
  const liveEvalForBoard =
    liveEval && liveEval.fen === boardFen ? liveEval : null;
  // The same live eval as White-perspective numbers for the eval bar
  // beside the board — the bar and the header chip share this one
  // source, so they always agree.
  const barEval =
    liveEvalForBoard && drillLine
      ? barEvalWhitePerspective(liveEvalForBoard, drillLine.color)
      : null;

  // Live eval of the board position, from your perspective. Debounced
  // so fast move sequences (opponent auto-play, why step-through
  // clicks) collapse into one search for the settled position, and
  // queued behind leak corrections and best-move checks — it never
  // blocks the drill, and the generation token drops results for
  // positions the user has already moved past.
  useEffect(() => {
    if (!drillLine) {
      setLiveEvalLoading(false);
      return;
    }
    const fen = boardFen;
    const req = ++liveEvalReqRef.current;
    setLiveEvalLoading(true);
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const res = await queueEngineEval(() =>
            getEngine().evaluatePosition(fen, CORRECTION_DEPTH),
          );
          if (liveEvalReqRef.current !== req) return;
          setLiveEval({
            fen,
            ...playerPerspectiveEval(fen, res, drillLine.color),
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
  }, [boardFen, drillLine, getEngine, queueEngineEval]);

  // Once a no-leak line's moves are loaded, compute its standing eval
  // live on the device: the Stockfish eval after the line's first 10
  // moves (20 plies), or at the line's last ply when the line is
  // shorter. The archive carries no recorded eval for cloud-loaded
  // lines — server analyses store no evals (analyses.evals is always
  // NULL and evalAfterMove10Cp is not a stored column), so without
  // this the row could never show a figure. Lazy per line and cached
  // for the session; leak lines skip this entirely, and lines with a
  // recorded eval use that instead. The generation token drops results
  // for a line the user has already moved away from.
  useEffect(() => {
    if (!selectedLine || !selectedLoaded || selectedLoaded.status !== 'ready') return;
    if (selectedLoaded.leakMove) return;
    if (selectedLine.avgEvalAfter10Cp !== null) return;
    const lineId = selectedLine.id;
    if (liveStandingEvals[lineId] || liveStandingEvalLoading === lineId) return;
    const moves = selectedLoaded.moves;
    if (moves.length === 0) return;
    const targetPly = Math.min(20, moves.length);
    const fen = moves[targetPly - 1]?.fenAfter;
    if (!fen) return;
    const req = ++liveStandingEvalReqRef.current;
    setLiveStandingEvalLoading(lineId);
    void (async () => {
      try {
        const res = await queueEngineEval(() =>
          getEngine().evaluatePosition(fen, CORRECTION_DEPTH),
        );
        if (liveStandingEvalReqRef.current !== req) return;
        setLiveStandingEvals((prev) => ({
          ...prev,
          [lineId]: {
            status: 'ready',
            plies: targetPly,
            ...playerPerspectiveEval(fen, res, selectedLine.color),
          },
        }));
      } catch {
        // Engine unavailable for this position: record the failure so
        // the line shows "—" instead of retrying forever — never a
        // guessed number.
        if (liveStandingEvalReqRef.current !== req) return;
        setLiveStandingEvals((prev) => ({ ...prev, [lineId]: { status: 'failed' } }));
      } finally {
        if (liveStandingEvalReqRef.current === req) setLiveStandingEvalLoading(null);
      }
    })();
  }, [selectedLine, selectedLoaded, liveStandingEvals, liveStandingEvalLoading, getEngine, queueEngineEval]);

  // Labels for the why panel: the leak, the opponent's punishing reply,
  // and the fix — all from the ready correction.
  const leakForWhy = activeLine?.leakMove ?? null;
  const refutationForWhy =
    correction?.status === 'ready' ? (correction.refutation ?? null) : null;
  const opponentColorForWhy: PlayerColor =
    activeLine?.color === 'white' ? 'black' : 'white';
  const opponentNameForWhy = opponentColorForWhy === 'white' ? 'White' : 'Black';
  const replyMoveNumberForWhy = leakForWhy
    ? moveNumberForPly(leakForWhy.ply + 1)
    : 1;

  // Auto-play opponent's move cleanly (quiz mode only — in bot mode
  // the bot replies through the bot effect below, not the script).
  useEffect(() => {
    if (drillMode !== 'quiz') return;
    if (!drillLine || runComplete || !currentMove || whyView) return;
    if (currentMove.color === drillLine.color) return;

    const timer = window.setTimeout(() => {
      playMoveSoundForSan(currentMove.san);
      const nextIdx = plyIndex + 1;
      setPlyIndex(nextIdx);
      if (nextIdx >= drillLine.moves.length) {
        setRunComplete(true);
      }
    }, 360);

    return () => window.clearTimeout(timer);
  }, [drillLine, currentMove, plyIndex, runComplete, whyView, drillMode]);

  // Bot's turn: ask the strength-limited bot worker for a move and
  // play it. The generation token drops the result when the game was
  // reset, ended, or left while the bot was thinking; a null move (no
  // PV at all) is an honest error with a retry, never an invented move.
  useEffect(() => {
    if (drillMode !== 'bot' || !drillLine || botOver || !isBotThinkingTurn || botThinking) {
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
        const over = botGameOverReason(chess.fen(), drillLine.color);
        if (over) setBotOver({ reason: over });
      } catch {
        if (botGameRef.current !== gameToken) return;
        setBotError('The bot could not move right now — tap Retry bot move to try again.');
      } finally {
        if (botGameRef.current === gameToken) setBotThinking(false);
      }
    })();
  }, [
    drillMode,
    drillLine,
    botOver,
    isBotThinkingTurn,
    botThinking,
    botFen,
    botTurnColor,
    botElo,
    botMoveNonce,
    getBotEngine,
    queueBotMove,
  ]);

  // Record mastery when run completes — mastery requires
  // MASTERED_CONSECUTIVE_RUNS perfect runs in a row, not one lucky run.
  // On a leak line a perfect run means the fix was played first try:
  // playing the old leaking move counts as a mistake, so it can never
  // be part of a perfect run. Mastery therefore requires getting the
  // corrected move right, not just replaying the old line.
  useEffect(() => {
    if (!drillLine || !runComplete) return;
    const token = `${drillLine.id}_${Date.now()}`;
    if (recordedRunRef.current === drillLine.id) return;
    recordedRunRef.current = drillLine.id;
    void token;

    setMastery((prev) => {
      const existing = prev[drillLine.id] ?? {
        attempts: 0,
        perfectRuns: 0,
        consecutivePerfectRuns: 0,
        lastPracticed: 0,
      };
      const perfect = mistakesInRun === 0;
      const next: MasteryMap = {
        ...prev,
        [drillLine.id]: {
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
  }, [drillLine, mistakesInRun, runComplete]);

  const executeDrop = useCallback(
    (sourceSquare: string, targetSquare: string, promotion: PromotionPiece): boolean => {
      if (!drillLine || !currentMove || !isPlayerTurn || runComplete) {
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

      // At the leak ply the expected move is the engine's fix, not the
      // move from your game — drilling your old move would only rehearse
      // the mistake. SAN carries the promotion piece, so a wrong
      // under-promotion can never match.
      const leak = drillLine.leakMove;
      const isLeakPly = leak !== undefined && currentMove.ply === leak.ply;
      const fix =
        isLeakPly && correction?.status === 'ready' ? correction : null;

      // Exact match to the drill move.
      if (played.san === currentMove.san) {
        playMoveSoundForSan(played.san, 'best');
        setShowHint(false);
        setStreak((s) => s + 1);
        if (fix && leak) {
          setCorrectionPlayed(true);
          setFeedback({
            kind: 'correct',
            title: `Correct — ${moveLabel(currentMove.moveNumber, currentMove.color, played.san)}`,
            detail: `That's the fix: instead of ${moveLabel(leak.moveNumber, currentMove.color, leak.san)} (−${(leak.evalDropCp / 100).toFixed(2)}), Stockfish keeps you at ${formatEngineScore(fix.scoreCp, fix.mate)} after ${played.san}.`,
            arrow: {
              startSquare: played.from,
              endSquare: played.to,
              color: '#16A34A',
            },
          });
        } else {
          setFeedback({
            kind: 'correct',
            title: `Correct — ${moveLabel(currentMove.moveNumber, currentMove.color, played.san)}`,
            arrow: {
              startSquare: played.from,
              endSquare: played.to,
              color: '#16A34A',
            },
          });
        }

        const nextIdx = plyIndex + 1;
        setPlyIndex(nextIdx);
        if (nextIdx >= drillLine.moves.length) {
          setRunComplete(true);
        }
        return true;
      }

      // Your old leaking move at the leak ply: do not advance. Show the
      // fix and the swing, count the run as needing the correction, and
      // make the user play the fix to move on.
      if (isLeakPly && fix && leak && played.san === leak.san) {
        playChessSound('error');
        setMistakesInRun((m) => m + 1);
        setStreak(0);
        const fixCoords = uciFromSan(currentFen, fix.bestSan);
        const refutation = fix.refutation;
        const opponentColor: PlayerColor =
          currentMove.color === 'white' ? 'black' : 'white';
        const opponentName = opponentColor === 'white' ? 'White' : 'Black';
        setFeedback({
          kind: 'leak',
          title: `That's your old move — ${moveLabel(leak.moveNumber, currentMove.color, leak.san)} cost ${(leak.evalDropCp / 100).toFixed(2)} pawns`,
          detail:
            refutation
              ? `After it ${opponentName} plays ${moveLabel(moveNumberForPly(leak.ply + 1), opponentColor, refutation.replySan)} and you're at ${formatPlayerEval(refutation.scoreCp, refutation.mate, opponentName)}${refutation.note ? ` — ${refutation.note}` : ''} Play ${moveLabel(currentMove.moveNumber, currentMove.color, fix.bestSan)} instead.`
              : `Play ${moveLabel(currentMove.moveNumber, currentMove.color, fix.bestSan)} instead — Stockfish keeps you at ${formatEngineScore(fix.scoreCp, fix.mate)} after it.`,
          arrow: fixCoords
            ? { startSquare: fixCoords.from, endSquare: fixCoords.to, color: '#16A34A' }
            : undefined,
        });
        return false;
      }

      // Different move from the drill line
      playChessSound('error');
      setMistakesInRun((m) => m + 1);
      setStreak(0);
      const expectedCoords = uciFromSan(currentFen, currentMove.san);
      setFeedback({
        kind: 'wrong',
        title: `Not the line — you played ${played.san}`,
        detail:
          isLeakPly && fix && leak
            ? `The fix here is ${moveLabel(currentMove.moveNumber, currentMove.color, fix.bestSan)} — your old ${moveLabel(leak.moveNumber, currentMove.color, leak.san)} loses ${(leak.evalDropCp / 100).toFixed(2)} pawns.`
            : `Expected ${moveLabel(currentMove.moveNumber, currentMove.color, currentMove.san)} from your ${drillLine.opening} games.`,
        arrow: expectedCoords
          ? { startSquare: expectedCoords.from, endSquare: expectedCoords.to, color: '#16A34A' }
          : undefined,
      });
      return false;
    },
    [drillLine, currentFen, currentMove, isPlayerTurn, plyIndex, runComplete, correction],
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

  /**
   * The user's move in a bot game: any legal move is accepted. Leaving
   * the recorded line only sets the "off the line" note (cleared again
   * when a later move rejoins it); at the leak ply the engine's fix
   * counts as on the line, not a deviation. The bot then replies.
   */
  const executeBotDrop = useCallback(
    (sourceSquare: string, targetSquare: string, promotion: PromotionPiece): boolean => {
      if (drillMode !== 'bot' || !drillLine || !isBotUserTurn || botThinking || botOver) {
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
      if (freshBotColor) {
        // A fresh game has no line to be off from.
        setBotOffLine(null);
      } else {
        const lineMove = activeLine?.moves[ply - 1];
        if (lineMove && lineMove.color === drillLine.color) {
          const isLeakPly = activeLine.leakMove?.ply === ply;
          const fixSan =
            isLeakPly && correction?.status === 'ready' ? correction.bestSan : null;
          const expectedSan = fixSan ?? lineMove.san;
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
          color: drillLine.color,
          from: played.from,
          to: played.to,
          fenAfter: board.fen(),
        },
      ]);
      const over = botGameOverReason(board.fen(), drillLine.color);
      if (over) setBotOver({ reason: over });
      return true;
    },
    [
      drillMode,
      drillLine,
      isBotUserTurn,
      botThinking,
      botOver,
      botFen,
      botMoves.length,
      activeLine,
      correction,
      freshBotColor,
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
      if (!drillLine || !isBotUserTurn || botThinking || botOver || !targetSquare) {
        return false;
      }
      if (requestBotPromotion(botFen, sourceSquare, targetSquare)) return false;
      return executeBotDrop(sourceSquare, targetSquare, 'q');
    },
    [drillLine, isBotUserTurn, botThinking, botOver, requestBotPromotion, botFen, executeBotDrop],
  );

  const handleCheckStockfish = async () => {
    if (!drillLine || !currentMove || checkingEngine) return;
    // Evaluate the position BEFORE the move you are about to play — at
    // the leak ply that is the position your old move went wrong in,
    // and the engine's answer is the same fix the drill teaches.
    const targetMove = currentMove;

    setCheckingEngine(true);
    try {
      const res = await queueEngineEval(() =>
        getEngine().evaluatePosition(targetMove.fenBefore, CORRECTION_DEPTH),
      );
      const bestUci = legalMoveUci(targetMove.fenBefore, res.bestMoveUci);
      const bestSan = bestUci ? sanFromUci(targetMove.fenBefore, bestUci) : null;
      if (bestSan && bestUci) {
        const from = bestUci.slice(0, 2);
        const to = bestUci.slice(2, 4);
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
          title: `Stockfish prefers ${moveLabel(targetMove.moveNumber, targetMove.color, bestSan)}`,
          detail:
            pvSan.length > 0
              ? `Best line: ${pvSan.join(' ')}`
              : 'Engine top choice at depth 12.',
          arrow: { startSquare: from, endSquare: to, color: '#16A34A' },
        });
      } else {
        setFeedback({
          kind: 'wrong',
          title: 'Engine check unavailable right now',
          detail: 'Please try again in a moment.',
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
    // Shuffling means quizzing a line: a fresh game (if one is
    // running) ends.
    setFreshBotColor(null);
    setFreshOpening(null);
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
    handleSelectLine(next.id);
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

  /** Bot mode: one arrow for the bot's last move, so its reply is visible. */
  const botArrows = useMemo(() => {
    const last = botMoves[botMoves.length - 1];
    if (!last || last.color === drillLine?.color) return [];
    return [{ startSquare: last.from, endSquare: last.to, color: '#0284C7' }];
  }, [botMoves, drillLine]);

  const activePlan = useMemo(
    () => (activeLine ? findOpeningPlan(activeLine.opening, activeLine.ecoCode) : null),
    [activeLine],
  );

  const { onSquareClick, onPieceDrop, squareStyles } = useClickToMove({
    fen: currentFen,
    enabled: isPlayerTurn && !runComplete && !checkingEngine && !whyView,
    turnColor: activeLine?.color,
    onMove: (from, to) => handleDrop(from, to),
  });

  const {
    onSquareClick: onBotSquareClick,
    onPieceDrop: onBotPieceDrop,
    squareStyles: botSquareStyles,
  } = useClickToMove({
    fen: botFen,
    enabled: drillMode === 'bot' && isBotUserTurn && !botThinking && !botOver,
    turnColor: drillLine?.color,
    onMove: (from, to) => handleBotDrop(from, to),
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
      {botPromotionPicker}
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
          <button
            type="button"
            onClick={() => setFreshChooserOpen((v) => !v)}
            aria-expanded={freshChooserOpen}
            className="h-8 px-2.5 inline-flex items-center gap-1.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
          >
            <Bot size={12} />
            Fresh game vs bot
          </button>
        </div>
      </section>

      {/* Fresh game vs bot: a free game from the starting position —
          no line, no leak — or a bot game from one of the four
          recommended openings, starting at the opening's tabiya.
          The strength picker in the drill view sets the bot's
          strength. */}
      {freshChooserOpen && (
        <section className="bg-white border border-[#E5E5E0] rounded-xl p-4 space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-[#14171A]">
            <Bot size={15} />
            Fresh game vs bot
          </div>
          <div>
            <p className="text-xs font-medium text-[#14171A]">Practice an opening</p>
            <p className="text-[11px] text-[#5C6470] mt-0.5">
              Start from the opening&apos;s tabiya — the first moves are already on the
              board, you play the recommended side, and the bot moves first.
            </p>
            <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-2">
              {RECOMMENDED_OPENINGS.map((opening) => (
                <button
                  key={opening.id}
                  type="button"
                  onClick={() => startOpeningBotGame(opening)}
                  className="text-left rounded-lg border border-[#D1D5DB] bg-white px-3 py-2.5 hover:bg-[#F3F4F6] cursor-pointer"
                >
                  <span className="block text-xs font-semibold text-[#14171A]">
                    {opening.name}
                  </span>
                  <span className="mt-0.5 block text-[11px] text-[#5C6470]">
                    You play {opening.colour === 'white' ? 'White' : 'Black'} ·{' '}
                    {opening.firstMoves}
                  </span>
                </button>
              ))}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 border-t border-[#EFEFEA] pt-3">
            <p className="text-xs text-[#5C6470]">
              Or a free game from the starting position — no line, no leak. Pick your colour:
            </p>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => startFreshBotGame('white')}
                className="h-8 px-3.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
              >
                Play White
              </button>
              <button
                type="button"
                onClick={() => startFreshBotGame('black')}
                className="h-8 px-3.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
              >
                Play Black
              </button>
              <button
                type="button"
                onClick={() => setFreshChooserOpen(false)}
                className="h-8 px-3 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] cursor-pointer"
              >
                Cancel
              </button>
            </div>
          </div>
        </section>
      )}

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
                {boardState === 'loading' ? (
                  <div className="py-14 px-6 text-center">
                    <Loader2 size={18} className="animate-spin mx-auto text-[#6B7280]" />
                    <p className="mt-3 text-sm font-medium text-[#14171A]">
                      Loading moves for {activeLine.opening}…
                    </p>
                    <p className="mt-1 text-xs text-[#6B7280]">
                      Fetching an example game from your full archive.
                    </p>
                  </div>
                ) : boardState === 'unavailable' ? (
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
                        setCorrections((prev) => {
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
                ) : boardState === 'correcting' ? (
                  <div className="py-14 px-6 text-center">
                    <Loader2 size={18} className="animate-spin mx-auto text-[#6B7280]" />
                    <p className="mt-3 text-sm font-medium text-[#14171A]">
                      Finding the fix for your slip at{' '}
                      {activeLine.leakMove
                        ? moveLabel(
                            activeLine.leakMove.moveNumber,
                            activeLine.color,
                            activeLine.leakMove.san,
                          )
                        : 'this line'}
                      …
                    </p>
                    <p className="mt-1 text-xs text-[#6B7280]">
                      Stockfish is checking the best move — and what punishes your old one —
                      for that exact position, on this device. The drill teaches the fix, not
                      your old move.
                    </p>
                  </div>
                ) : drillLine ? (
                  <>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-[#14171A]">
                      {freshOpening
                        ? `${freshOpening.name} — practice vs bot`
                        : freshBotColor
                          ? 'Fresh game vs bot'
                          : activeLine.opening}
                    </h3>
                    <p className="text-xs text-[#5C6470] mt-0.5 tabular-nums">
                      {freshOpening ? (
                        <>
                          Practising {freshOpening.name} · you play {freshOpening.colour} ·
                          from {freshOpening.firstMoves}
                        </>
                      ) : freshBotColor ? (
                        <>
                          A free game from the starting position · you play {freshBotColor} ·
                          no line, no leak
                        </>
                      ) : (
                        <>
                          {activeLine.ecoCode ? `${activeLine.ecoCode} · ` : ''}
                          {activeLine.games} {activeLine.games === 1 ? 'game' : 'games'} · {activeLine.scorePct}% score
                          {activeLine.leakMove
                            ? ` · Slip @ ${activeLine.leakMove.moveNumber}${activeLine.color === 'white' ? '.' : '...'} ${activeLine.leakMove.san}`
                            : standingEvalLabel
                              ? ` · ${standingEvalLabel}`
                              : ''}
                        </>
                      )}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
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
                      {drillMode === 'bot'
                        ? `${botMoves.length} ${botMoves.length === 1 ? 'ply' : 'plies'} played`
                        : `${Math.min(plyIndex, drillLine.moves.length)}/${drillLine.moves.length} plies`}
                    </span>
                  </div>
                </div>

                {/* Drill mode: quiz the line as played, or play it out
                    against a weakened bot that plays like a club
                    opponent instead of the engine's best moves. The
                    strength picker stays visible in the drill view and
                    applies to the bot's next move. */}
                <div className="flex flex-wrap items-center gap-2">
                  <div className="inline-flex p-0.5 bg-[#F1F1ED] rounded-lg" role="tablist" aria-label="Drill mode">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={drillMode === 'quiz'}
                      onClick={() => handleSetDrillMode('quiz')}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer transition-colors ${
                        drillMode === 'quiz'
                          ? 'bg-white text-[#14171A] shadow-xs'
                          : 'text-[#5C6470] hover:text-[#14171A]'
                      }`}
                    >
                      Quiz the line
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={drillMode === 'bot'}
                      onClick={() => handleSetDrillMode('bot')}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md cursor-pointer transition-colors inline-flex items-center gap-1.5 ${
                        drillMode === 'bot'
                          ? 'bg-white text-[#14171A] shadow-xs'
                          : 'text-[#5C6470] hover:text-[#14171A]'
                      }`}
                    >
                      <Bot size={12} />
                      Play vs bot
                    </button>
                  </div>
                  {drillMode === 'bot' && (
                    <label className="inline-flex items-center gap-1.5 text-xs text-[#5C6470]">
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
                  )}
                </div>
                {drillMode === 'bot' && (
                  <p className="text-[11px] text-[#6B7280]">
                    The bot replies as {botEloLabel(botElo)} — strengths are approximate
                    (Stockfish&apos;s own scale, not a human rating). Changing strength
                    applies to the bot&apos;s next move. The live eval bar still uses
                    full-strength Stockfish.
                  </p>
                )}

                {/* Opening practice: name, main line and key ideas for
                    the opening in play, so the aim is visible while
                    the game runs. */}
                {freshOpening && (
                  <div className="rounded-lg bg-[#F0F9FF] border border-[#BAE6FD] px-3.5 py-3 text-xs text-[#0C4A6E] space-y-1.5">
                    <div className="font-semibold text-[#082F49]">
                      {freshOpening.name} — what to aim for
                    </div>
                    <p className="leading-relaxed">{freshOpening.why}</p>
                    <p className="font-mono text-[11px] text-[#075985]">
                      Main line: {freshOpening.mainLine}
                    </p>
                    <p className="text-[11px] leading-relaxed">
                      Practice: {freshOpening.drill}
                    </p>
                  </div>
                )}

                {/* The fix for this line's slip, from the on-device engine —
                    shown before the drill starts, so you know what you are
                    being asked to change. */}
                {!freshBotColor && activeLine.leakMove && correction?.status === 'ready' && (
                  <div className="rounded-lg bg-[#F0FDF4] border border-[#BBF7D0] px-3.5 py-2.5 text-xs text-[#14532D] flex items-start gap-2">
                    <Sparkles size={14} className="shrink-0 mt-0.5" />
                    <div>
                      <span className="font-semibold">Fix this line: </span>
                      instead of{' '}
                      {moveLabel(
                        activeLine.leakMove.moveNumber,
                        activeLine.color,
                        activeLine.leakMove.san,
                      )}
                      , play{' '}
                      {moveLabel(
                        activeLine.leakMove.moveNumber,
                        activeLine.color,
                        correction.bestSan,
                      )}
                      . Your move cost {(activeLine.leakMove.evalDropCp / 100).toFixed(2)}{' '}
                      pawns — Stockfish keeps you at{' '}
                      {formatEngineScore(correction.scoreCp, correction.mate)} after the fix.
                      {refutationForWhy && (
                        <>
                          {' '}After your{' '}
                          {moveLabel(
                            activeLine.leakMove.moveNumber,
                            activeLine.color,
                            activeLine.leakMove.san,
                          )}
                          , {opponentNameForWhy} plays{' '}
                          {moveLabel(
                            replyMoveNumberForWhy,
                            opponentColorForWhy,
                            refutationForWhy.replySan,
                          )}
                          ! and the eval falls to{' '}
                          {formatPlayerEval(
                            refutationForWhy.scoreCp,
                            refutationForWhy.mate,
                            opponentNameForWhy,
                          )}
                          .
                        </>
                      )}
                    </div>
                  </div>
                )}

                {/* Why your move is bad: both continuations side by side,
                    steppable on the board. Your move + the opponent's
                    punishing reply (and what it wins), next to the fix +
                    the opponent's best reply. Nothing here is invented:
                    every move comes from the on-device engine. Quiz mode
                    only — in bot mode the board belongs to the game. */}
                {drillMode === 'quiz' && activeLine.leakMove && correction?.status === 'ready' && (
                  <div className="rounded-lg bg-[#FFFBEB] border border-[#FDE68A] px-3.5 py-3 text-xs text-[#92400E] space-y-2">
                    <div className="font-semibold text-[#78350F]">
                      Why is{' '}
                      {moveLabel(
                        activeLine.leakMove.moveNumber,
                        activeLine.color,
                        activeLine.leakMove.san,
                      )}{' '}
                      bad?
                    </div>
                    {refutationForWhy ? (
                      <>
                        <p className="leading-relaxed">
                          Your{' '}
                          {moveLabel(
                            activeLine.leakMove.moveNumber,
                            activeLine.color,
                            activeLine.leakMove.san,
                          )}{' '}
                          lets {opponentNameForWhy} play{' '}
                          {moveLabel(
                            replyMoveNumberForWhy,
                            opponentColorForWhy,
                            refutationForWhy.replySan,
                          )}
                          ! — the eval falls to{' '}
                          {formatPlayerEval(
                            refutationForWhy.scoreCp,
                            refutationForWhy.mate,
                            opponentNameForWhy,
                          )}
                          .{refutationForWhy.note ? ` ${refutationForWhy.note}` : ''}
                        </p>
                        <p className="leading-relaxed">
                          The fix{' '}
                          {moveLabel(
                            activeLine.leakMove.moveNumber,
                            activeLine.color,
                            correction.bestSan,
                          )}{' '}
                          keeps you at{' '}
                          {formatEngineScore(correction.scoreCp, correction.mate)} against{' '}
                          {opponentNameForWhy}&rsquo;s best{' '}
                          {correction.replySan
                            ? moveLabel(
                                replyMoveNumberForWhy,
                                opponentColorForWhy,
                                correction.replySan,
                              )
                            : 'reply'}
                          .
                        </p>
                        <p className="font-mono text-[11px] text-[#78350F] leading-relaxed">
                          Your line:{' '}
                          {formatContinuationSans(
                            activeLine.leakMove.moveNumber,
                            activeLine.color,
                            [activeLine.leakMove.san, ...refutationForWhy.pvSans],
                            1,
                          )}
                          <br />
                          Fixed line:{' '}
                          {formatContinuationSans(
                            activeLine.leakMove.moveNumber,
                            activeLine.color,
                            [correction.bestSan, ...correction.fixPvSans],
                          )}
                        </p>
                        <div className="flex flex-wrap gap-2 pt-0.5">
                          <button
                            type="button"
                            onClick={() => setWhyView({ kind: 'old', step: 0 })}
                            className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-[#14171A] font-medium hover:bg-[#F3F4F6] cursor-pointer"
                          >
                            Step through your move
                          </button>
                          <button
                            type="button"
                            onClick={() => setWhyView({ kind: 'fix', step: 0 })}
                            className="h-8 px-3 inline-flex items-center gap-1.5 rounded-lg border border-[#D1D5DB] bg-white text-[#14171A] font-medium hover:bg-[#F3F4F6] cursor-pointer"
                          >
                            Step through the fix
                          </button>
                        </div>
                      </>
                    ) : (
                      <p className="leading-relaxed">
                        Stockfish could not show what punishes{' '}
                        {moveLabel(
                          activeLine.leakMove.moveNumber,
                          activeLine.color,
                          activeLine.leakMove.san,
                        )}{' '}
                        — the fix above still stands, and the drill teaches it.
                      </p>
                    )}
                  </div>
                )}
                {!freshBotColor && activeLine.leakMove && correction?.status === 'unavailable' && (
                  <div className="rounded-lg bg-[#FFFBEB] border border-[#FDE68A] px-3.5 py-2.5 text-xs text-[#92400E] flex items-start justify-between gap-2">
                    <div>
                      <span className="font-semibold">
                        No engine fix for your slip at{' '}
                        {moveLabel(
                          activeLine.leakMove.moveNumber,
                          activeLine.color,
                          activeLine.leakMove.san,
                        )}
                        .
                      </span>{' '}
                      {correction.note}
                    </div>
                    <button
                      type="button"
                      onClick={retryCorrection}
                      className="shrink-0 h-7 px-2.5 rounded-lg border border-[#D1D5DB] bg-white text-[#14171A] font-medium hover:bg-[#F3F4F6] cursor-pointer"
                    >
                      Retry
                    </button>
                  </div>
                )}
                {!freshBotColor && activeLine.leakMove && correction?.status === 'none' && (
                  <div className="rounded-lg bg-[#F0F9FF] border border-[#BAE6FD] px-3.5 py-2.5 text-xs text-[#0C4A6E]">
                    Stockfish checked{' '}
                    {moveLabel(
                      activeLine.leakMove.moveNumber,
                      activeLine.color,
                      activeLine.leakMove.san,
                    )}{' '}
                    — no better move at depth {CORRECTION_DEPTH}, so this line drills as played.
                  </div>
                )}

                {/* Progress bar — quiz mode only; a bot game has no fixed length */}
                {drillMode === 'quiz' && (
                <div className="h-1.5 w-full bg-[#EFEFEA] rounded-full overflow-hidden">
                  <div
                    className="h-full bg-[#16A34A] transition-all duration-200"
                    style={{
                      width: `${Math.round((Math.min(plyIndex, drillLine.moves.length) / Math.max(1, drillLine.moves.length)) * 100)}%`,
                    }}
                  />
                </div>
                )}

                {/* Live eval bar beside the board — the same shared bar
                    Review uses, fed by the same live eval as the header
                    chip, so the two always agree. White's share sits at
                    the bottom when you play White, at the top when the
                    board is flipped for Black. */}
                <div className="w-full max-w-[440px] mx-auto flex items-stretch gap-2">
                  <div className="w-5 sm:w-6 shrink-0">
                    <EvalBar
                      orientation="vertical"
                      scoreWhiteCp={barEval?.scoreWhiteCp ?? null}
                      mateWhite={barEval?.mateWhite ?? null}
                      loading={liveEvalLoading && !liveEvalForBoard}
                      whiteAtBottom={drillLine.color === 'white'}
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
                        id: 'repertoire-trainer-board',
                        position: boardFen,
                        boardOrientation: drillLine.color,
                        allowDragging:
                          drillMode === 'bot'
                            ? isBotUserTurn && !botThinking && !botOver
                            : isPlayerTurn && !runComplete && !checkingEngine && !whyView,
                        onSquareClick: drillMode === 'bot' ? onBotSquareClick : onSquareClick,
                        onPieceDrop: drillMode === 'bot' ? onBotPieceDrop : onPieceDrop,
                        squareStyles: drillMode === 'bot' ? botSquareStyles : squareStyles,
                        arrows: drillMode === 'bot' ? botArrows : arrows,
                        darkSquareStyle: { backgroundColor: '#739552' },
                        lightSquareStyle: { backgroundColor: '#EBECD0' },
                        showNotation: true,
                        animationDurationInMs: 180,
                      }}
                    />
                  </div>
                </div>

                {/* Action row — bot controls in bot mode, step-through
                    controls while the why view is on the board. */}
                {drillMode === 'bot' ? (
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
                ) : whyView ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[#FFFBEB] border border-[#FDE68A] px-3 py-2">
                    <div className="text-xs font-medium text-[#78350F]">
                      {whyView.kind === 'old' ? 'Your move' : 'The fix'} — step{' '}
                      {whyView.step} of {whySteps?.length ?? 0}
                      {whyView.step > 0 && whySteps?.[whyView.step - 1]
                        ? `: ${whySteps[whyView.step - 1].san} played`
                        : ': starting position'}
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={whyView.step === 0}
                        onClick={() =>
                          setWhyView((v) => (v ? { ...v, step: Math.max(0, v.step - 1) } : v))
                        }
                        className="h-8 px-3 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] disabled:opacity-45 cursor-pointer"
                      >
                        ← Prev
                      </button>
                      <button
                        type="button"
                        disabled={whyView.step >= (whySteps?.length ?? 0)}
                        onClick={() =>
                          setWhyView((v) =>
                            v ? { ...v, step: Math.min(whySteps?.length ?? 0, v.step + 1) } : v,
                          )
                        }
                        className="h-8 px-3 rounded-lg border border-[#D1D5DB] bg-white text-xs font-medium text-[#14171A] hover:bg-[#F3F4F6] disabled:opacity-45 cursor-pointer"
                      >
                        Next →
                      </button>
                      <button
                        type="button"
                        onClick={() => setWhyView(null)}
                        className="h-8 px-3.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
                      >
                        Back to drill
                      </button>
                    </div>
                  </div>
                ) : (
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
                )}

                {/* Feedback banner — bot game status in bot mode. */}
                {drillMode === 'bot' ? (
                  botOver ? (
                    <div className="rounded-lg bg-[#F0FDF4] border border-[#BBF7D0] px-3.5 py-3 flex items-start gap-2.5 text-xs text-[#14532D]">
                      <Trophy size={16} className="shrink-0 mt-0.5 text-[#15803D]" />
                      <div>
                        <div className="font-semibold text-sm">{botOver.reason}</div>
                        <p className="mt-0.5 font-mono text-[11px] opacity-90">
                          {formatBotMoves(botMoves) || 'No moves played yet.'}
                        </p>
                        <p className="mt-1 text-[11px] opacity-90">
                          {freshOpening
                            ? `Restart the game to play the ${freshOpening.name} again, or pick a line from the list to play one of your openings.`
                            : freshBotColor
                              ? 'Restart the game to play again, or pick a line from the list to play one of your openings.'
                              : 'Restart the game to play the line again, or switch back to Quiz to drill it as played.'}
                        </p>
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
                    <p className="text-xs text-[#5C6470]">
                      Bot ({botEloLabel(botElo)}) is thinking…
                    </p>
                  ) : botOffLine ? (
                    <div className="rounded-lg bg-[#FFFBEB] border border-[#FDE68A] px-3.5 py-2.5 text-xs text-[#92400E]">
                      Off the line — your {activeLine.opening} line continues{' '}
                      {moveLabel(moveNumberForPly(botOffLine.ply), drillLine.color, botOffLine.expectedSan)}{' '}
                      here. Keep playing — the bot replies as {botEloLabel(botElo)}, not with
                      the book move.
                    </div>
                  ) : (
                    <p className="text-xs text-[#5C6470]">
                      {isBotUserTurn
                        ? `Your turn (${drillLine.color}) — play a move; the bot replies as ${botEloLabel(botElo)}.`
                        : 'Bot to move…'}
                    </p>
                  )
                ) : whyView ? (
                  <p className="text-xs text-[#5C6470]">
                    Stepping through {whyView.kind === 'old' ? 'your move' : 'the fix'} — use
                    Prev / Next to walk the line on the board, then Back to drill to resume
                    the quiz.
                  </p>
                ) : runComplete ? (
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
                        {formatLineMoves(drillLine.moves)}
                      </p>
                      {drillLine.leakMove && correction?.status === 'ready' && (
                        <p className="mt-1 text-[11px] opacity-90">
                          {correctionPlayed
                            ? `Fix played: ${moveLabel(drillLine.leakMove.moveNumber, drillLine.color, correction.bestSan)} instead of ${moveLabel(drillLine.leakMove.moveNumber, drillLine.color, drillLine.leakMove.san)}.`
                            : `Fix for this line: ${moveLabel(drillLine.leakMove.moveNumber, drillLine.color, correction.bestSan)} instead of ${moveLabel(drillLine.leakMove.moveNumber, drillLine.color, drillLine.leakMove.san)} — play it first try to count this run toward mastery.`}
                        </p>
                      )}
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
                      ? activeLine.leakMove &&
                        correction?.status === 'ready' &&
                        currentMove?.ply === activeLine.leakMove.ply
                        ? `Your turn (${activeLine.color}) — play the fix: ${moveLabel(currentMove.moveNumber, currentMove.color, currentMove.san)}, not your old ${moveLabel(activeLine.leakMove.moveNumber, activeLine.color, activeLine.leakMove.san)}.`
                        : `Your turn (${activeLine.color}) — play your next repertoire move on the board.`
                      : 'Playing opponent’s reply...'}
                  </p>
                )}

                {/* Opening plan card when matched */}
                {!freshBotColor && activePlan && (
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
                ) : null}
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
                const isSelected = !freshBotColor && line.id === activeLine?.id;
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
                      onClick={() => handleSelectLine(line.id)}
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
                      {(() => {
                        const lineCorrection = corrections[line.id];
                        if (leakMove) {
                          const slipLabel = moveLabel(
                            leakMove.moveNumber,
                            line.color,
                            leakMove.san,
                          );
                          const drop = (leakMove.evalDropCp / 100).toFixed(2);
                          if (lineCorrection?.status === 'ready') {
                            return (
                              <div className="mt-1 text-[11px] text-[#15803D] font-medium">
                                Fix: instead of {slipLabel}, play{' '}
                                {moveLabel(
                                  leakMove.moveNumber,
                                  line.color,
                                  lineCorrection.bestSan,
                                )}{' '}
                                · your move cost {drop} pawns
                              </div>
                            );
                          }
                          if (lineCorrection?.status === 'loading') {
                            return (
                              <div className="mt-1 text-[11px] text-[#92400E] font-medium">
                                Slip at {slipLabel} (−{drop}) · finding best move…
                              </div>
                            );
                          }
                          if (lineCorrection?.status === 'unavailable') {
                            return (
                              <div className="mt-1 text-[11px] text-[#92400E] font-medium">
                                Slip at {slipLabel} (−{drop}) · best move not available
                              </div>
                            );
                          }
                          if (lineCorrection?.status === 'none') {
                            return (
                              <div className="mt-1 text-[11px] text-[#5C6470] font-medium">
                                {slipLabel} checked — no better move found
                              </div>
                            );
                          }
                          return (
                            <div className="mt-1 text-[11px] text-[#C81E1E] font-medium">
                              Slip at {slipLabel} (−{drop})
                            </div>
                          );
                        }
                        if (loaded?.status === 'ready') {
                          const standing = resolveStandingEval(
                            line,
                            liveStandingEvals[line.id],
                          );
                          // A line the archive flags as a leak whose
                          // example game has no early slip: the flagged
                          // moves live later in its games (or in other
                          // games), so say that instead of "No leak".
                          if (leakOpeningLabels.has(line.opening)) {
                            return (
                              <div className="mt-1 text-[11px] text-[#5C6470]">
                                {`Flagged in this opening across your games — no early slip in this example game${standing ? ` · you're ${standing.text} after ${standing.afterMoves} moves` : ''}`}
                              </div>
                            );
                          }
                          return (
                            <div className="mt-1 text-[11px] text-[#5C6470]">
                              {standing
                                ? `No leak — you're ${standing.text} after ${standing.afterMoves} moves · drill your line as played`
                                : liveStandingEvalLoading === line.id
                                  ? 'No leak — checking your standing…'
                                  : 'No leak in the first 24 plies — drill your line as played'}
                            </div>
                          );
                        }
                        return null;
                      })()}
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

