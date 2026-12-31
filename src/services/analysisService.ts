import { Chess } from 'chess.js';
import type {
  AnalysisSummary,
  ChessComRawGame,
  EvaluatedMove,
  GameAnalysisResult,
  GameFullEvalRecord,
  GamePhase,
  MoveClassification,
  OpeningMoveEval,
  ParsedGame,
  ParsedOpeningMove,
  ParsedPlayerMove,
  PlayerColor,
  PositionEvalEntry,
  RecentMoveTurn,
} from '../types/chess.ts';
import { extractGameId } from './chessComApi.ts';
import {
  cpToPawns,
  MATE_CLAMP_CP,
  PV_SAN_LIMIT,
  pvUciToSan,
  StockfishEngineWorker,
} from './engineWorker.ts';
import { isMissedWinCp } from '../utils/moveNotation.ts';

/**
 * Engine depth for routine game analysis. 14, not 12: the bundled
 * Stockfish 19 Lite WASM engine needs depth 14 to see a forced mate in 4
 * (verified on the Mosab_gamal position after 31...Qxd4+: depth 12 and 13
 * report cp 0, depth 14 reports mate -4). This also matches the Review
 * tab's full-review target depth (DEFAULT_FULL_REVIEW_DEPTH = 14), so a
 * freshly analysed game is no longer "not fully scored" on first view.
 */
export const ANALYSIS_DEPTH = 14;
export const MISTAKE_THRESHOLD_CP = 150;
export const BLUNDER_THRESHOLD_CP = 300;
export const ALREADY_LOST_THRESHOLD_CP = -800;

const DRAW_RESULTS = new Set([
  'agreed',
  'repetition',
  'stalemate',
  'insufficient',
  '50move',
  'timevsinsufficient',
]);

export function classifyEvalDrop(evalDrop: number): MoveClassification | null {
  if (evalDrop >= BLUNDER_THRESHOLD_CP) return 'blunder';
  if (evalDrop >= MISTAKE_THRESHOLD_CP) return 'mistake';
  return null;
}

/**
 * Flags moves where you already had a clear winning advantage (+2.00 or better)
 * — often from an opponent blunder — and dropped it below +1.00.
 * Delegates to the canonical predicate in moveNotation (isMissedWinCp);
 * evalBeforeCp/evalAfterCp here are mover-perspective (your perspective),
 * which is the convention that predicate expects.
 */
export function isMissedWin(move: { evalBeforeCp: number; evalAfterCp: number }): boolean {
  return isMissedWinCp(move.evalBeforeCp, move.evalAfterCp);
}

/**
 * Distinguishes concrete 1–2 move tactical errors (forcing captures/checks/mates or piece-sized drops)
 * from quieter positional drifts so 1100–1500 players can prioritize what decides most games.
 */
export function classifyMoveNature(move: {
  evalDrop: number;
  evalBeforeCp: number;
  evalAfterCp: number;
  playedMoveSan: string;
  bestMoveSan: string;
  pvSan?: string[];
}): 'tactical' | 'positional' {
  if (move.evalDrop >= 280) return 'tactical';
  if (move.evalBeforeCp >= 900 || move.evalAfterCp <= -900) return 'tactical';
  const isForcing = (san: string) => /[x+#=]/.test(san);
  if (isForcing(move.playedMoveSan) || isForcing(move.bestMoveSan)) return 'tactical';
  if (move.pvSan && move.pvSan.slice(0, 2).some(isForcing)) return 'tactical';
  return 'positional';
}

function formatGameDate(endTimeSeconds: number): string {
  if (!endTimeSeconds) return 'Unknown date';
  const d = new Date(endTimeSeconds * 1000);
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

function extractEcoCode(pgn: string): string {
  return pgn.match(/^\[ECO\s+"([^"]+)"\]/m)?.[1] ?? '';
}

export function parseTimeControlHeader(pgn: string, fallback?: string): {
  initialClockSec?: number;
  incrementSec?: number;
} {
  const raw = pgn.match(/^\[TimeControl\s+"([^"]+)"\]/m)?.[1] ?? fallback;
  if (!raw || raw === '-' || raw.includes('/')) {
    return {};
  }
  const [baseStr, incStr] = raw.split('+');
  const initialClockSec = Number(baseStr);
  const incrementSec = incStr ? Number(incStr) : 0;
  if (!Number.isFinite(initialClockSec) || initialClockSec <= 0) return {};
  return {
    initialClockSec,
    incrementSec: Number.isFinite(incrementSec) && incrementSec >= 0 ? incrementSec : 0,
  };
}

function parseClkTokenToSeconds(clk: string): number | undefined {
  const parts = clk.trim().split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return undefined;
  if (parts.length === 3) {
    return parts[0] * 3600 + parts[1] * 60 + parts[2];
  }
  if (parts.length === 2) {
    return parts[0] * 60 + parts[1];
  }
  if (parts.length === 1) {
    return parts[0];
  }
  return undefined;
}

/**
 * Extracts remaining clock seconds for each ply from PGN {[%clk H:MM:SS.d]} comments.
 * Returns a map of 1-based ply -> clockRemainingSec.
 *
 * Only the main line counts: moves and clock comments inside variations
 * (parenthesised RAVs, which may nest) are skipped, otherwise a variation's
 * moves would shift every later ply's clock reading by the variation length.
 */
export function extractPlyClocksFromPgn(pgn: string): Map<number, number> {
  const result = new Map<number, number>();
  // Strip header lines
  const movetext = pgn
    .replace(/^\[[^\]]*\]\s*$/gm, ' ')
    .replace(/\r?\n/g, ' ');

  const tokenRegex = /\{([^}]*)\}|(\d+\.+)|([^\s{}]+)/g;
  let ply = 0;
  let variationDepth = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(movetext)) !== null) {
    const comment = match[1];
    const moveNum = match[2];
    const word = match[3];

    if (comment !== undefined) {
      // A clock tag inside a variation belongs to the variation, not the main line.
      if (variationDepth === 0) {
        const clkMatch = comment.match(/\[%clk\s+([0-9:.]+)\]/);
        if (clkMatch?.[1] && ply > 0) {
          const seconds = parseClkTokenToSeconds(clkMatch[1]);
          if (seconds !== undefined) {
            result.set(ply, Math.round(seconds * 10) / 10);
          }
        }
      }
      continue;
    }

    if (moveNum !== undefined) continue;
    if (!word) continue;
    if (
      word === '1-0' ||
      word === '0-1' ||
      word === '1/2-1/2' ||
      word === '*' ||
      word.startsWith('$')
    ) {
      continue;
    }
    // Track (possibly nested) variation depth from the parens in this token.
    // A token can open and close in one go, e.g. "(1." or "e5)"; tokens inside
    // a variation never advance the main-line ply count.
    const opens = (word.match(/\(/g) ?? []).length;
    const closes = (word.match(/\)/g) ?? []).length;
    if (variationDepth > 0 || opens > 0) {
      variationDepth = Math.max(0, variationDepth + opens - closes);
      continue;
    }
    ply += 1;
  }

  return result;
}

/**
 * Canonical game-phase classifier — the ONE definition used by analysis,
 * GameReviewPanel and BoardInspector. (coachExplanation.ts carries an
 * identical copy, determineGamePhase, used by App.tsx/profileService; it
 * could not be unified here because that file is owned by another slice.
 * If it ever drifts, re-check the thresholds here: opening is move <= 10
 * with near-full material; endgame is <= 26 material, no queens with
 * <= 34, or move >= 32 with <= 38.)
 */
export function classifyGamePhase(moveNumber: number, fenBefore: string): GamePhase {
  let totalMaterial = 0;
  let hasWhiteQueen = false;
  let hasBlackQueen = false;
  try {
    const chess = new Chess(fenBefore);
    for (const row of chess.board()) {
      for (const piece of row) {
        if (!piece) continue;
        switch (piece.type) {
          case 'q':
            totalMaterial += 9;
            if (piece.color === 'w') hasWhiteQueen = true;
            else hasBlackQueen = true;
            break;
          case 'r':
            totalMaterial += 5;
            break;
          case 'b':
          case 'n':
            totalMaterial += 3;
            break;
          default:
            break;
        }
      }
    }
  } catch {
    if (moveNumber <= 10) return 'opening';
    if (moveNumber >= 30) return 'endgame';
    return 'middlegame';
  }
  if (moveNumber <= 10 && totalMaterial >= 52) return 'opening';
  if (
    totalMaterial <= 26 ||
    (!hasWhiteQueen && !hasBlackQueen && totalMaterial <= 34) ||
    (moveNumber >= 32 && totalMaterial <= 38)
  ) {
    return 'endgame';
  }
  return 'middlegame';
}

export function isMoveClockScramble(
  clockRemainingSec?: number,
  initialClockSec?: number,
): boolean {
  return (
    typeof clockRemainingSec === 'number' &&
    typeof initialClockSec === 'number' &&
    initialClockSec > 0 &&
    clockRemainingSec < initialClockSec * 0.1
  );
}

/**
 * Impulse move: played very quickly (<5s spent) while still having >=25% of initial clock left.
 * Distinguishes rushing out of habit from genuine time trouble.
 */
export function isMoveImpulse(
  timeSpentSec?: number,
  clockRemainingSec?: number,
  initialClockSec?: number,
): boolean {
  if (typeof timeSpentSec !== 'number' || timeSpentSec < 0 || timeSpentSec >= 5) {
    return false;
  }
  if (
    typeof clockRemainingSec === 'number' &&
    typeof initialClockSec === 'number' &&
    initialClockSec > 0
  ) {
    return clockRemainingSec >= initialClockSec * 0.25;
  }
  return false;
}

/**
 * Time pressure means LOW TIME REMAINING (<10% of the initial clock left),
 * not a fast move: a 2-second move with 8 minutes on the clock is an
 * impulse move, not time pressure (see isMoveImpulse). The old version also
 * returned true for any move spent in under 3s, which conflated the two and
 * inflated timePressureMoves on every quickly-played game.
 *
 * The timeSpentSec parameter is kept for call-site compatibility and is
 * deliberately ignored here.
 */
export function isMoveUnderTimePressure(
  clockRemainingSec?: number,
  initialClockSec?: number,
  _timeSpentSec?: number,
): boolean {
  return isMoveClockScramble(clockRemainingSec, initialClockSec);
}

function extractOpeningName(pgn: string, ecoUrl?: string): string {
  const ecoHeader = pgn.match(/^\[ECOUrl\s+"([^"]+)"\]/m)?.[1] ?? ecoUrl;
  if (ecoHeader) {
    const slug = ecoHeader.split('/').pop();
    if (slug) {
      const cleaned = slug
        .replace(/-\d+.*$/, '')
        .replace(/-/g, ' ')
        .trim();
      if (cleaned.length > 0) {
        return cleaned;
      }
    }
  }
  const openingHeader = pgn.match(/^\[Opening\s+"([^"]+)"\]/m)?.[1];
  if (openingHeader) return openingHeader;
  const ecoCode = pgn.match(/^\[ECO\s+"([^"]+)"\]/m)?.[1];
  return ecoCode ? `ECO ${ecoCode}` : 'Standard Game';
}

function parseResultForPlayer(
  rawResult: string,
): { result: 'win' | 'loss' | 'draw'; label: string } {
  const normalized = rawResult.toLowerCase();
  if (normalized === 'win') return { result: 'win', label: 'Win' };
  if (DRAW_RESULTS.has(normalized)) return { result: 'draw', label: 'Draw' };
  return { result: 'loss', label: 'Loss' };
}

export function parseUciToMoveSquares(uci: string): {
  from: string;
  to: string;
  promotion?: string;
} | null {
  if (!uci || uci.length < 4) return null;
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  const promotion = uci.length > 4 ? uci[4] : undefined;
  return { from, to, promotion };
}

export function convertUciToSan(fen: string, uci: string): string {
  const parsed = parseUciToMoveSquares(uci);
  if (!parsed) return uci;
  try {
    const chess = new Chess(fen);
    const move = chess.move({
      from: parsed.from,
      to: parsed.to,
      promotion: parsed.promotion,
    });
    return move ? move.san : uci;
  } catch {
    return uci;
  }
}

export function parseGameForAnalysis(
  raw: ChessComRawGame,
  username: string,
): ParsedGame | null {
  if (!raw.pgn) return null;

  const target = username.trim().toLowerCase();
  const whiteName = raw.white?.username ?? '';
  const blackName = raw.black?.username ?? '';

  let playerColor: PlayerColor;
  if (whiteName.toLowerCase() === target) {
    playerColor = 'white';
  } else if (blackName.toLowerCase() === target) {
    playerColor = 'black';
  } else {
    // Fallback to PGN headers if casing/format differs.
    const whiteMatch = raw.pgn.match(/^\[White\s+"([^"]+)"\]/m)?.[1] ?? '';
    const blackMatch = raw.pgn.match(/^\[Black\s+"([^"]+)"\]/m)?.[1] ?? '';
    if (whiteMatch.toLowerCase() === target) {
      playerColor = 'white';
    } else if (blackMatch.toLowerCase() === target) {
      playerColor = 'black';
    } else {
      return null;
    }
  }

  const chess = new Chess();
  try {
    chess.loadPgn(raw.pgn);
  } catch {
    return null;
  }

  const history = chess.history({ verbose: true });
  if (history.length === 0) return null;

  // Replay from starting position (respecting FEN header if present).
  const fenHeader = chess.getHeaders()['FEN'];
  const replay = fenHeader ? new Chess(fenHeader) : new Chess();

  const playerMoves: ParsedPlayerMove[] = [];
  const openingMoves: ParsedOpeningMove[] = [];
  const executedSanHistory: Array<{ moveNumber: number; color: PlayerColor; san: string }> = [];
  const targetTurn = playerColor === 'white' ? 'w' : 'b';
  const plyClocks = extractPlyClocksFromPgn(raw.pgn);
  const { initialClockSec, incrementSec = 0 } = parseTimeControlHeader(raw.pgn, raw.time_control);
  // Baseline for "time spent on this move": the same player's clock after
  // their previous move (or the TimeControl initial clock for their first
  // move). If a clock reading is missing, the baseline is unknown — leave
  // timeSpentSec undefined instead of inventing a number from the initial
  // clock, which would attribute all the untracked time to one move.
  // Untimed/daily games have no initial clock, so no move gets a time.
  let prevMyClockSec: number | undefined = initialClockSec;
  let havePrevMyClock = typeof initialClockSec === 'number';

  for (let i = 0; i < history.length; i++) {
    const ply = i + 1;
    const moveData = history[i];
    const fenBefore = replay.fen();
    const turnColor: PlayerColor = replay.turn() === 'w' ? 'white' : 'black';
    const isMyMove = replay.turn() === targetTurn;
    const moveNumber = Math.floor(i / 2) + 1;

    const executed = replay.move({
      from: moveData.from,
      to: moveData.to,
      promotion: moveData.promotion,
    });
    if (!executed) break;

    const fenAfter = replay.fen();

    if (ply <= 24) {
      openingMoves.push({
        moveNumber,
        color: turnColor,
        ply,
        san: executed.san,
        fenBefore,
        fenAfter,
      });
    }

    if (isMyMove) {
      // Clock timing from PGN %clk tags. Increment counts: the clock after
      // my move is prev + increment - spent, so spent = prev + inc - remaining.
      const clockRemainingSec = plyClocks.get(ply);
      let timeSpentSec: number | undefined;
      if (
        typeof clockRemainingSec === 'number' &&
        havePrevMyClock &&
        typeof prevMyClockSec === 'number'
      ) {
        const spent = prevMyClockSec + incrementSec - clockRemainingSec;
        timeSpentSec = Math.max(0, Math.round(spent * 10) / 10);
      }
      if (typeof clockRemainingSec === 'number') {
        prevMyClockSec = clockRemainingSec;
        havePrevMyClock = true;
      } else {
        // No clock for this move: the next move has no valid baseline.
        havePrevMyClock = false;
      }

      // Collect up to the player's last 3 moves and the opponent's replies prior to this move.
      const recentMoves: RecentMoveTurn[] = [];
      let myMovesCount = 0;
      const sliceStart = Math.max(0, executedSanHistory.length - 6);
      const recentSlice = executedSanHistory.slice(sliceStart);
      for (let j = recentSlice.length - 1; j >= 0; j--) {
        if (recentSlice[j].color === playerColor) myMovesCount += 1;
        if (myMovesCount > 3) {
          recentSlice.splice(0, j + 1);
          break;
        }
      }
      for (const entry of recentSlice) {
        let turn = recentMoves[recentMoves.length - 1];
        if (!turn || turn.moveNumber !== entry.moveNumber) {
          turn = { moveNumber: entry.moveNumber };
          recentMoves.push(turn);
        }
        if (entry.color === 'white') {
          turn.white = entry.san;
        } else {
          turn.black = entry.san;
        }
      }

      const isTerminal = replay.isGameOver();
      let terminalEvalCp: number | undefined;
      if (isTerminal) {
        if (replay.isCheckmate()) {
          terminalEvalCp = MATE_CLAMP_CP;
        } else {
          terminalEvalCp = 0;
        }
      }

      playerMoves.push({
        ply,
        moveNumber,
        san: executed.san,
        uci: `${executed.from}${executed.to}${executed.promotion ?? ''}`,
        from: executed.from,
        to: executed.to,
        promotion: executed.promotion,
        fenBefore,
        fenAfter,
        isTerminal,
        terminalEvalCp,
        recentMoves,
        timeSpentSec,
        clockRemainingSec,
        initialClockSec,
      });
    }

    executedSanHistory.push({
      moveNumber,
      color: turnColor,
      san: executed.san,
    });
  }

  if (playerMoves.length === 0) return null;

  const mySide = playerColor === 'white' ? raw.white : raw.black;
  const oppSide = playerColor === 'white' ? raw.black : raw.white;
  const { result, label } = parseResultForPlayer(mySide.result);

  const lastFenAfter = replay.fen();

  return {
    gameId: extractGameId(raw),
    url: raw.url,
    date: formatGameDate(raw.end_time),
    endTime: raw.end_time,
    timeClass: raw.time_class ?? 'rapid',
    playerColor,
    playerUsername: mySide.username,
    playerRating: mySide.rating,
    opponent: oppSide.username,
    opponentRating: oppSide.rating,
    result,
    resultLabel: label,
    opening: extractOpeningName(raw.pgn, raw.eco),
    ecoCode: extractEcoCode(raw.pgn),
    pgn: raw.pgn,
    initialClockSec,
    incrementSec,
    playerMoves,
    openingMoves,
    lastPly: { ply: history.length, fenAfter: lastFenAfter },
  };
}

export interface AnalyzeGameCallbacks {
  onMoveProgress?: (moveIndex: number, totalMoves: number, san: string) => void;
  onMoveFlagged?: (move: EvaluatedMove) => void;
  onFullEvalReady?: (fullEval: GameFullEvalRecord) => void;
}

/**
 * Analyzes only the player's moves at the configured depth (default 12).
 * Evaluates eval before and after from the player's perspective in centipawns,
 * clamping mate scores to ±1000.
 * Positions where evalBefore < -800 are still graphed (every ply gets an
 * evalsByPly entry so the eval graph has no holes) but are not flagged as
 * mistakes/blunders — piling on when already lost teaches nothing.
 * Also captures every visited ply into a GameFullEvalRecord at zero extra engine cost.
 *
 * evalAfterMove10Cp is the eval (player perspective, cp) after 10 FULL moves
 * (ply 20): for Black that is the eval after their 10th move; for White it is
 * the eval before their 11th move. If the game ends before ply 20 it falls
 * back to the eval after the player's own 10th move. This is the same number
 * openingsService averages into avgEvalAfter10Pawns ("avg eval after move 10").
 */
export async function analyzeParsedGame(
  game: ParsedGame,
  engine: StockfishEngineWorker,
  signal?: AbortSignal,
  callbacks?: AnalyzeGameCallbacks,
): Promise<GameAnalysisResult> {
  await engine.newGame();

  const flaggedMoves: EvaluatedMove[] = [];
  const openingDrops: OpeningMoveEval[] = [];
  const evalsByPly: Record<number, PositionEvalEntry> = {};
  const playerIsWhite = game.playerColor === 'white';
  const totalPlies = game.playerMoves.reduce((max, m) => Math.max(max, m.ply), 0);
  let analyzedMoves = 0;
  let skippedMoves = 0;
  let timePressureMoves = 0;
  let impulseMoves = 0;
  let scrambleMoves = 0;
  let peakEvalCp: number | undefined;
  let evalAfterMove10Cp: number | undefined;
  let evalAfterOwnMove10Cp: number | undefined;
  const totalMoves = game.playerMoves.length;

  for (let i = 0; i < totalMoves; i++) {
    if (signal?.aborted) {
      throw new DOMException('Analysis aborted', 'AbortError');
    }

    const move = game.playerMoves[i];
    callbacks?.onMoveProgress?.(i + 1, totalMoves, move.san);

    const underPressure = isMoveUnderTimePressure(
      move.clockRemainingSec,
      move.initialClockSec,
      move.timeSpentSec,
    );
    const isScramble = isMoveClockScramble(move.clockRemainingSec, move.initialClockSec);
    const isImpulse = isMoveImpulse(
      move.timeSpentSec,
      move.clockRemainingSec,
      move.initialClockSec,
    );

    // 1. Evaluate position BEFORE my move (side to move = me -> already my perspective).
    const beforeEval = await engine.evaluatePosition(move.fenBefore, ANALYSIS_DEPTH, signal);
    const evalBeforeCp = beforeEval.scoreCp;
    const beforeBestUci = beforeEval.bestMoveUci;

    evalsByPly[move.ply - 1] = {
      ply: move.ply - 1,
      scoreWhiteCp: Math.max(-MATE_CLAMP_CP, Math.min(MATE_CLAMP_CP, Math.round(playerIsWhite ? beforeEval.scoreCp : -beforeEval.scoreCp))),
      mateWhite: beforeEval.mate !== null ? (playerIsWhite ? beforeEval.mate : -beforeEval.mate) : null,
      bestMoveUci: beforeBestUci,
      bestMoveSan: beforeBestUci ? convertUciToSan(move.fenBefore, beforeBestUci) : null,
      pvSan: beforeEval.pvSan?.slice(0, 5) ?? [],
      depth: beforeEval.depth ?? ANALYSIS_DEPTH,
    };

    if (peakEvalCp === undefined || evalBeforeCp > peakEvalCp) {
      peakEvalCp = evalBeforeCp;
    }

    // Already lost by more than 800cp: still record the position in the eval
    // graph below (a hole here broke the graph), but do not flag it — the
    // classification/flagging section after the eval-after computation is
    // skipped for these moves.
    const alreadyLost = evalBeforeCp < ALREADY_LOST_THRESHOLD_CP;

    // If my move matches Stockfish's best move (and there is a valid best move), drop is 0.
    const bestMoveUci = beforeBestUci;
    const isBestMove = !bestMoveUci || move.uci === bestMoveUci;

    let evalAfterCp: number;
    if (move.isTerminal && typeof move.terminalEvalCp === 'number') {
      evalAfterCp = move.terminalEvalCp;
      const isMate = evalAfterCp >= MATE_CLAMP_CP;
      evalsByPly[move.ply] = {
        ply: move.ply,
        scoreWhiteCp: isMate ? (playerIsWhite ? MATE_CLAMP_CP : -MATE_CLAMP_CP) : 0,
        mateWhite: isMate ? 0 : null,
        isCheckmate: isMate,
        isDraw: !isMate,
        bestMoveUci: null,
        bestMoveSan: null,
        pvSan: [],
        depth: ANALYSIS_DEPTH,
      };
    } else if (isBestMove) {
      evalAfterCp = evalBeforeCp;
      // The engine's mate count is from the side-to-move's perspective. When
      // the mover is the mating side, the best move brings mate one of the
      // mating side's moves closer: a mate-in-2 becomes mate-in-1 after the
      // move, it must be stored as +M1, not copied verbatim as +M2 (and a
      // mate-in-1 here would have been terminal, handled above). When the
      // mover is being mated, the mate distance is unchanged: the opponent
      // still mates in N of their own moves after the best delaying move.
      // Without this adjustment the eval graph showed the pre-move mate
      // distance for every best move in a mating line.
      const beforeEntry = evalsByPly[move.ply - 1];
      let mateAfter = beforeEntry.mateWhite;
      if (mateAfter !== null && mateAfter !== 0) {
        const matingSideIsPlayer =
          (playerIsWhite && mateAfter > 0) || (!playerIsWhite && mateAfter < 0);
        if (matingSideIsPlayer) {
          mateAfter = mateAfter > 0 ? mateAfter - 1 : mateAfter + 1;
        }
      }
      const deliveredMate = mateAfter === 0;
      evalsByPly[move.ply] = {
        ply: move.ply,
        scoreWhiteCp: deliveredMate
          ? (playerIsWhite ? MATE_CLAMP_CP : -MATE_CLAMP_CP)
          : beforeEntry.scoreWhiteCp,
        mateWhite: mateAfter,
        isCheckmate: deliveredMate || undefined,
        bestMoveUci: null,
        bestMoveSan: null,
        pvSan: beforeEval.pvSan?.slice(1, 5) ?? [],
        depth: ANALYSIS_DEPTH,
      };
    } else {
      const afterEval = await engine.evaluatePosition(move.fenAfter, ANALYSIS_DEPTH, signal);
      evalAfterCp = -afterEval.scoreCp;
      evalsByPly[move.ply] = {
        ply: move.ply,
        scoreWhiteCp: Math.max(-MATE_CLAMP_CP, Math.min(MATE_CLAMP_CP, Math.round(playerIsWhite ? -afterEval.scoreCp : afterEval.scoreCp))),
        mateWhite: afterEval.mate !== null ? (playerIsWhite ? -afterEval.mate : afterEval.mate) : null,
        bestMoveUci: afterEval.bestMoveUci,
        bestMoveSan: afterEval.bestMoveUci ? convertUciToSan(move.fenAfter, afterEval.bestMoveUci) : null,
        pvSan: afterEval.pvSan?.slice(0, 5) ?? [],
        depth: afterEval.depth ?? ANALYSIS_DEPTH,
      };
    }

    const evalDrop = Math.round(evalBeforeCp - evalAfterCp);

    // Canonical "after move 10": after 10 full moves (ply 20). For Black the
    // 10th move ends ply 20; for White, the position before the 11th move is
    // ply 20. Fall back to the player's own 10th move if the game ends first.
    if (move.moveNumber === 10) {
      evalAfterOwnMove10Cp = evalAfterCp;
    }
    if (playerIsWhite && move.moveNumber === 11) {
      evalAfterMove10Cp = evalBeforeCp;
    }

    if (alreadyLost) {
      skippedMoves += 1;
      continue;
    }

    analyzedMoves += 1;
    if (underPressure) {
      timePressureMoves += 1;
    }
    if (isImpulse) {
      impulseMoves += 1;
    }
    if (isScramble) {
      scrambleMoves += 1;
    }

    if (move.moveNumber <= 12) {
      openingDrops.push({
        ply: move.ply,
        moveNumber: move.moveNumber,
        color: game.playerColor,
        san: move.san,
        fenBefore: move.fenBefore,
        evalDropCp: evalDrop,
        evalAfterCp,
      });
    }

    if (isBestMove || !bestMoveUci) {
      continue;
    }

    const classification = classifyEvalDrop(evalDrop);
    if (!classification) continue;

    const bestSquares = parseUciToMoveSquares(bestMoveUci);
    if (!bestSquares) continue;

    const bestMoveSan = convertUciToSan(move.fenBefore, bestMoveUci);
    const gamePhase = classifyGamePhase(move.moveNumber, move.fenBefore);

    // Mate distances in the mover's perspective (matching evalBeforeCp /
    // evalAfterCp), taken from the per-ply eval entries built above. Null
    // when the engine saw no forced mate. The stored cp is clamped to
    // ±1000 for mates, so without these the mate distance is lost and a
    // flagged move that walks into (or out of) a mate can only ever show
    // as ±10.0 in the Review tab's flagged-move fallback.
    const beforeEntryForMate = evalsByPly[move.ply - 1];
    const afterEntryForMate = evalsByPly[move.ply];
    const mateBefore =
      beforeEntryForMate?.mateWhite != null
        ? playerIsWhite
          ? beforeEntryForMate.mateWhite
          : -beforeEntryForMate.mateWhite
        : null;
    const mateAfter =
      afterEntryForMate?.mateWhite != null
        ? playerIsWhite
          ? afterEntryForMate.mateWhite
          : -afterEntryForMate.mateWhite
        : null;

    const flagged: EvaluatedMove = {
      id: `${game.gameId}_ply_${move.ply}`,
      gameId: game.gameId,
      gameUrl: game.url,
      gameDate: game.date,
      endTime: game.endTime,
      timeClass: game.timeClass,
      opponent: game.opponent,
      opponentRating: game.opponentRating,
      playerRating: game.playerRating,
      playerColor: game.playerColor,
      result: game.result,
      opening: game.opening,
      moveNumber: move.moveNumber,
      ply: move.ply,
      fenBefore: move.fenBefore,
      fenAfter: move.fenAfter,
      playedMoveSan: move.san,
      playedMoveUci: move.uci,
      playedFrom: move.from,
      playedTo: move.to,
      bestMoveSan,
      bestMoveUci,
      bestFrom: bestSquares.from,
      bestTo: bestSquares.to,
      pvUci: beforeEval.pv,
      pvSan:
        beforeEval.pvSan?.length > 0
          ? beforeEval.pvSan.slice(0, PV_SAN_LIMIT)
          : pvUciToSan(move.fenBefore, beforeEval.pv, PV_SAN_LIMIT),
      evalBeforeCp,
      evalAfterCp,
      mateBefore,
      mateAfter,
      evalBeforePawns: cpToPawns(evalBeforeCp),
      evalAfterPawns: cpToPawns(evalAfterCp),
      gamePhase,
      timeSpentSec: move.timeSpentSec,
      clockRemainingSec: move.clockRemainingSec,
      initialClockSec: move.initialClockSec,
      isTimePressure: underPressure,
      isImpulseMove: isImpulse,
      isClockScramble: isScramble,
      recentMoves: move.recentMoves,
      evalDrop,
      classification,
    };

    flaggedMoves.push(flagged);
    callbacks?.onMoveFlagged?.(flagged);
  }

  // "After move 10" fallback: if the game ended before ply 20 (no 11th move
  // for White / no 10th move reached), use the eval after the player's own
  // 10th move. For Black the fallback already is the ply-20 eval.
  if (evalAfterMove10Cp === undefined) {
    evalAfterMove10Cp = evalAfterOwnMove10Cp;
  }

  const totalPliesFinal = Math.max(totalPlies, game.lastPly?.ply ?? 0);

  // Fill starting position (when playing Black) so the eval graph & move 1 classification are complete at import
  if (!evalsByPly[0] && !signal?.aborted) {
    try {
      const startFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
      const startEval = await engine.evaluatePosition(startFen, ANALYSIS_DEPTH, signal);
      evalsByPly[0] = {
        ply: 0,
        scoreWhiteCp: Math.max(-MATE_CLAMP_CP, Math.min(MATE_CLAMP_CP, Math.round(startEval.scoreCp))),
        mateWhite: startEval.mate,
        bestMoveUci: startEval.bestMoveUci,
        bestMoveSan: startEval.bestMoveUci ? convertUciToSan(startFen, startEval.bestMoveUci) : null,
        pvSan: startEval.pvSan?.slice(0, 5) ?? [],
        depth: startEval.depth ?? ANALYSIS_DEPTH,
      };
    } catch {
      // Non-fatal if aborted or timed out
    }
  }

  // Fill final game ply if the opponent played the last move
  if (game.lastPly && !evalsByPly[game.lastPly.ply] && !signal?.aborted) {
    try {
      const endChess = new Chess(game.lastPly.fenAfter);
      if (endChess.isCheckmate()) {
        const whiteLost = endChess.turn() === 'w';
        evalsByPly[game.lastPly.ply] = {
          ply: game.lastPly.ply,
          scoreWhiteCp: whiteLost ? -MATE_CLAMP_CP : MATE_CLAMP_CP,
          mateWhite: 0,
          isCheckmate: true,
          bestMoveUci: null,
          bestMoveSan: null,
          pvSan: [],
          depth: ANALYSIS_DEPTH,
        };
      } else if (endChess.isGameOver()) {
        evalsByPly[game.lastPly.ply] = {
          ply: game.lastPly.ply,
          scoreWhiteCp: 0,
          mateWhite: null,
          isDraw: true,
          bestMoveUci: null,
          bestMoveSan: null,
          pvSan: [],
          depth: ANALYSIS_DEPTH,
        };
      } else {
        const endEval = await engine.evaluatePosition(game.lastPly.fenAfter, ANALYSIS_DEPTH, signal);
        const whiteTurn = endChess.turn() === 'w';
        evalsByPly[game.lastPly.ply] = {
          ply: game.lastPly.ply,
          scoreWhiteCp: Math.max(
            -MATE_CLAMP_CP,
            Math.min(MATE_CLAMP_CP, Math.round(whiteTurn ? endEval.scoreCp : -endEval.scoreCp)),
          ),
          mateWhite: endEval.mate !== null ? (whiteTurn ? endEval.mate : -endEval.mate) : null,
          bestMoveUci: endEval.bestMoveUci,
          bestMoveSan: endEval.bestMoveUci ? convertUciToSan(game.lastPly.fenAfter, endEval.bestMoveUci) : null,
          pvSan: endEval.pvSan?.slice(0, 5) ?? [],
          depth: endEval.depth ?? ANALYSIS_DEPTH,
        };
      }
    } catch {
      // Non-fatal if aborted or timed out
    }
  }

  if (Object.keys(evalsByPly).length > 0) {
    callbacks?.onFullEvalReady?.({
      gameId: game.gameId,
      depth: ANALYSIS_DEPTH,
      totalPlies: totalPliesFinal,
      evalsByPly,
      updatedAt: Date.now(),
    });
  }

  return {
    gameId: game.gameId,
    username: game.playerUsername.toLowerCase(),
    url: game.url,
    date: game.date,
    endTime: game.endTime,
    timeClass: game.timeClass,
    playerColor: game.playerColor,
    playerRating: game.playerRating,
    opponent: game.opponent,
    opponentRating: game.opponentRating,
    result: game.result,
    opening: game.opening,
    ecoCode: game.ecoCode,
    depth: ANALYSIS_DEPTH,
    totalPlayerMoves: totalMoves,
    analyzedMoves,
    skippedMoves,
    timePressureMoves,
    impulseMoves,
    scrambleMoves,
    peakEvalCp,
    hadWinningAdvantage: typeof peakEvalCp === 'number' && peakEvalCp >= 300,
    evalAfterMove10Cp,
    openingDrops,
    openingMoves: game.openingMoves,
    flaggedMoves,
    analyzedAt: Date.now(),
    fromCache: false,
  };
}

export function computeAnalysisSummary(results: GameAnalysisResult[]): AnalysisSummary {
  const gamesAnalyzed = results.length;
  let cachedGames = 0;
  let totalBlunders = 0;
  let totalMistakes = 0;
  let dropSum = 0;
  let worstBlunderDropCp = 0;

  for (const game of results) {
    if (game.fromCache) cachedGames += 1;
    for (const move of game.flaggedMoves) {
      if (move.classification === 'blunder') {
        totalBlunders += 1;
      } else {
        totalMistakes += 1;
      }
      dropSum += move.evalDrop;
      if (move.evalDrop > worstBlunderDropCp) {
        worstBlunderDropCp = move.evalDrop;
      }
    }
  }

  const totalFlagged = totalBlunders + totalMistakes;
  return {
    gamesAnalyzed,
    cachedGames,
    totalBlunders,
    totalMistakes,
    blundersPerGame: gamesAnalyzed > 0 ? totalBlunders / gamesAnalyzed : 0,
    mistakesPerGame: gamesAnalyzed > 0 ? totalMistakes / gamesAnalyzed : 0,
    averageDropCp: totalFlagged > 0 ? Math.round(dropSum / totalFlagged) : 0,
    worstBlunderDropCp,
  };
}

export function formatEvalCp(cp: number): string {
  if (Math.abs(cp) >= MATE_CLAMP_CP) {
    return cp > 0 ? '+M' : '−M';
  }
  const pawns = (cp / 100).toFixed(2);
  if (cp > 0) return `+${pawns}`;
  if (cp < 0) return pawns.replace('-', '−');
  return '0.00';
}

export function formatDropCp(dropCp: number): string {
  const pawns = (dropCp / 100).toFixed(2);
  return `−${pawns}`;
}

export function formatMoveLabel(moveNumber: number, color: PlayerColor, san: string): string {
  return color === 'white' ? `${moveNumber}. ${san}` : `${moveNumber}... ${san}`;
}
