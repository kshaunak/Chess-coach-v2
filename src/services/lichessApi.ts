import { Chess } from 'chess.js';
import { OUT_OF_BOOK_MIN_GAMES } from '../config.ts';
import type {
  ChessComRawGame,
  ExplanationTheme,
  LichessPuzzleData,
  PlayerColor,
} from '../types/chess.ts';

export class LichessApiError extends Error {
  readonly isCors: boolean;

  constructor(message: string, isCors = false) {
    super(message);
    this.name = 'LichessApiError';
    this.isCors = isCors;
  }
}

export function mapThemeToLichessAngle(theme: ExplanationTheme | string | null): string | null {
  switch (theme) {
    case 'hanging_piece':
      return 'hangingPiece';
    case 'missed_tactic':
      // No single Lichess angle corresponds to "a missed tactic" in
      // general, so deliberately return no angle (generic puzzle) instead
      // of picking a motif at random. Previously this rotated
      // fork -> pin -> skewer -> discoveredAttack via module-global mutable
      // state, so the angle served had nothing to do with the actual miss.
      return null;
    case 'back_rank':
      return 'backRankMate';
    case 'endgame_technique':
      return 'endgame';
    case 'opening_principle':
      return 'opening';
    case 'king_safety':
      return 'exposedKing';
    default:
      return null;
  }
}

interface LichessPuzzleApiResponse {
  game?: {
    pgn?: string;
  };
  puzzle?: {
    id?: string;
    rating?: number;
    themes?: string[];
    initialPly?: number;
    solution?: string[];
  };
}

function isMoveLegalAtFen(fen: string, uci: string): boolean {
  if (!uci || uci.length < 4) return false;
  try {
    const chess = new Chess(fen);
    const move = chess.move({
      from: uci.slice(0, 2),
      to: uci.slice(2, 4),
      promotion: uci.length > 4 ? uci[4] : undefined,
    });
    return Boolean(move);
  } catch {
    return false;
  }
}

/**
 * Replays the full solution from the start position and checks every move is
 * legal. A puzzle whose solution does not actually play from its start FEN
 * (bad PGN alignment, truncated solution) would otherwise reach the board
 * and soft-lock: the player's correct moves stop matching, the opponent
 * reply throws, and there is no way forward. Reject it here so the caller
 * can try another puzzle instead.
 */
function isSolutionPlayable(startFen: string, solution: string[]): boolean {
  try {
    const chess = new Chess(startFen);
    for (const uci of solution) {
      const moved = chess.move({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        promotion: uci.length > 4 ? uci[4] : undefined,
      });
      if (!moved) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Rebuilds the puzzle starting position from game.pgn and puzzle.initialPly.
 * Checks that solution[0] is legal for the side to move, adjusting by ±1 ply if needed.
 * Returns the ply that actually matched (matchedPly) alongside the FEN, so
 * callers never use the unadjusted initialPly against the adjusted position.
 */
function buildStartPositionFromPgn(
  pgn: string,
  initialPly: number,
  firstSolutionMove: string,
): { startFen: string; playerColor: PlayerColor; matchedPly: number } | null {
  const loader = new Chess();
  try {
    loader.loadPgn(pgn);
  } catch {
    return null;
  }

  const history = loader.history({ verbose: true });
  const tryPly = (targetPly: number): { startFen: string; playerColor: PlayerColor; matchedPly: number } | null => {
    if (targetPly < 0 || targetPly > history.length) return null;
    const replay = new Chess();
    for (let i = 0; i < targetPly; i++) {
      const m = history[i];
      replay.move({ from: m.from, to: m.to, promotion: m.promotion });
    }
    const fen = replay.fen();
    if (!isMoveLegalAtFen(fen, firstSolutionMove)) return null;
    return {
      startFen: fen,
      playerColor: replay.turn() === 'w' ? 'white' : 'black',
      matchedPly: targetPly,
    };
  };

  // Try exact initialPly, then +1, then -1.
  return (
    tryPly(initialPly) ??
    tryPly(initialPly + 1) ??
    tryPly(initialPly - 1)
  );
}

/**
 * Fetches a puzzle from Lichess public API (no auth required) by weak theme.
 */
export async function fetchLichessPuzzleByTheme(
  theme: ExplanationTheme | string | null,
  signal?: AbortSignal,
): Promise<LichessPuzzleData> {
  const angle = mapThemeToLichessAngle(theme);
  const url = angle
    ? `https://lichess.org/api/puzzle/next?angle=${encodeURIComponent(angle)}`
    : 'https://lichess.org/api/puzzle/next';

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      mode: 'cors',
      headers: { Accept: 'application/json' },
      signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new LichessApiError('Puzzle fetch cancelled.');
    }
    throw new LichessApiError(
      'Could not reach Lichess API from this browser (possible CORS restriction, tracker blocker, or offline network).',
      true,
    );
  }

  if (!response.ok) {
    throw new LichessApiError(
      `Lichess returned HTTP ${response.status} while loading a puzzle.`,
    );
  }

  const data = (await response.json().catch(() => null)) as LichessPuzzleApiResponse | null;
  const pgn = data?.game?.pgn;
  const puzzle = data?.puzzle;
  if (!pgn || !puzzle || !Array.isArray(puzzle.solution) || puzzle.solution.length === 0) {
    throw new LichessApiError('Lichess returned an incomplete puzzle payload.');
  }

  const initialPly = typeof puzzle.initialPly === 'number' ? puzzle.initialPly : 0;
  const built = buildStartPositionFromPgn(pgn, initialPly, puzzle.solution[0]);
  if (!built) {
    throw new LichessApiError(
      'Could not align the Lichess puzzle PGN with its first solution move.',
    );
  }
  if (!isSolutionPlayable(built.startFen, puzzle.solution)) {
    throw new LichessApiError(
      'The Lichess puzzle solution does not play from its starting position.',
    );
  }

  return {
    id: puzzle.id ?? `lichess_${Date.now()}`,
    rating: puzzle.rating ?? 1200,
    themes: Array.isArray(puzzle.themes) ? puzzle.themes : [],
    // The ply that actually matched the start position (initialPly +/- 1),
    // never the unadjusted API value.
    initialPly: built.matchedPly,
    solution: puzzle.solution,
    pgn,
    startFen: built.startFen,
    playerColor: built.playerColor,
    angleUsed: angle,
    mappedFromTheme: theme,
  };
}

export interface ExplorerCheckResult {
  status: 'in_book' | 'out_of_book' | 'unavailable';
  totalGames?: number;
  message?: string;
}

/**
 * Checks whether a FEN is in opening book using the Lichess Opening Explorer.
 * Fewer than 100 games = out of book. Falls back cleanly with 'unavailable' on CORS/token/network failure.
 */
export async function checkLichessOpeningExplorer(
  fen: string,
  signal?: AbortSignal,
): Promise<ExplorerCheckResult> {
  const url = `https://explorer.lichess.ovh/lichess?variant=standard&speeds=rapid,blitz,classical&ratings=1000,1200,1400,1600&fen=${encodeURIComponent(fen)}`;
  try {
    const response = await fetch(url, {
      method: 'GET',
      mode: 'cors',
      headers: { Accept: 'application/json' },
      signal,
    });
    if (response.status === 401 || response.status === 403 || !response.ok) {
      return {
        status: 'unavailable',
        message: `Lichess Opening Explorer returned HTTP ${response.status}. Using eval-drop fallback.`,
      };
    }
    const data = (await response.json()) as {
      white?: number;
      draws?: number;
      black?: number;
    };
    const totalGames = (data.white ?? 0) + (data.draws ?? 0) + (data.black ?? 0);
    return {
      status: totalGames < OUT_OF_BOOK_MIN_GAMES ? 'out_of_book' : 'in_book',
      totalGames,
    };
  } catch {
    return {
      status: 'unavailable',
      message: 'Could not reach explorer.lichess.ovh (CORS or network). Using eval-drop fallback.',
    };
  }
}

interface LichessNdjsonGame {
  id?: string;
  rated?: boolean;
  variant?: string;
  speed?: string;
  lastMoveAt?: number;
  createdAt?: number;
  winner?: 'white' | 'black';
  status?: string;
  pgn?: string;
  opening?: { eco?: string; name?: string };
  clock?: { initial?: number; increment?: number };
  players?: {
    white?: { user?: { name?: string; id?: string }; rating?: number };
    black?: { user?: { name?: string; id?: string }; rating?: number };
  };
}

/**
 * Fetches recent standard Lichess games for a username via public NDJSON API
 * and normalizes them into ChessComRawGame so all parsers/analyzers work identically.
 */
export async function fetchRecentLichessGames(
  username: string,
  max = 30,
  signal?: AbortSignal,
): Promise<ChessComRawGame[]> {
  const trimmed = username.trim();
  if (!trimmed) return [];
  const url = `https://lichess.org/api/games/user/${encodeURIComponent(trimmed)}?max=${Math.max(1, Math.min(100, max))}&pgnInJson=true&clocks=true&opening=true&perfType=bullet,blitz,rapid,classical`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      mode: 'cors',
      headers: { Accept: 'application/x-ndjson' },
      signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new LichessApiError('Lichess game import cancelled.');
    }
    throw new LichessApiError('Could not reach Lichess API for games.', true);
  }

  if (response.status === 404) {
    throw new LichessApiError(`Lichess user "${trimmed}" was not found.`);
  }
  if (!response.ok) {
    throw new LichessApiError(`Lichess returned HTTP ${response.status} while loading games.`);
  }

  const text = await response.text();
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const out: ChessComRawGame[] = [];

  for (const line of lines) {
    try {
      const g = JSON.parse(line) as LichessNdjsonGame;
      if (!g.id || !g.pgn || (g.variant && g.variant !== 'standard')) continue;
      // Games that never really happened, or ended by cheating, have no
      // meaningful result: exclude them instead of counting them as draws.
      if (
        g.status === 'aborted' ||
        g.status === 'noStart' ||
        g.status === 'cheat' ||
        g.status === 'created' ||
        g.status === 'started' ||
        g.status === 'unknownFinish'
      ) {
        continue;
      }
      const whiteName = g.players?.white?.user?.name ?? g.players?.white?.user?.id ?? 'White';
      const blackName = g.players?.black?.user?.name ?? g.players?.black?.user?.id ?? 'Black';
      // Map Lichess status + winner explicitly instead of inferring the
      // result from `winner` alone. Result strings match the Chess.com
      // vocabulary parsed by parseResultForPlayer in analysisService
      // ('win' / draw results / anything else = loss).
      const loserResult =
        g.status === 'mate'
          ? 'checkmated'
          : g.status === 'resign'
            ? 'resigned'
            : g.status === 'timeout' || g.status === 'outoftime'
              ? 'timeout'
              : 'resigned';
      let whiteResult: string;
      let blackResult: string;
      if (g.winner === 'white') {
        whiteResult = 'win';
        blackResult = loserResult;
      } else if (g.winner === 'black') {
        whiteResult = loserResult;
        blackResult = 'win';
      } else if (g.status === 'stalemate') {
        whiteResult = 'stalemate';
        blackResult = 'stalemate';
      } else if (g.status === 'outoftime') {
        // Flagged with insufficient mating material: a draw, not a loss.
        whiteResult = 'timevsinsufficient';
        blackResult = 'timevsinsufficient';
      } else if (g.status === 'draw') {
        // The NDJSON payload does not say why the game was drawn (agreed,
        // repetition, insufficient material, 50-move), so 'agreed' is the
        // closest available draw label.
        whiteResult = 'agreed';
        blackResult = 'agreed';
      } else {
        // No winner and no recognised draw status: result is unknown.
        continue;
      }
      const timeControl =
        typeof g.clock?.initial === 'number'
          ? `${g.clock.initial}+${g.clock.increment ?? 0}`
          : undefined;
      // 0 means "unknown end time" (rendered as 'Unknown date'); never
      // fall back to Date.now(), which would mislabel an old import as
      // played today.
      const endSec = Math.floor((g.lastMoveAt ?? g.createdAt ?? 0) / 1000);
      const speed = g.speed === 'classical' ? 'rapid' : g.speed || 'rapid';

      let enrichedPgn = g.pgn;
      if (g.opening?.name && !/\[ECOUrl\s/i.test(enrichedPgn)) {
        const slug = encodeURIComponent(g.opening.name.replace(/\s+/g, '-'));
        enrichedPgn = `[ECOUrl "https://www.chess.com/openings/${slug}"]\n${enrichedPgn}`;
      }

      out.push({
        url: `https://lichess.org/${g.id}`,
        pgn: enrichedPgn,
        time_control: timeControl,
        end_time: endSec,
        rated: g.rated,
        uuid: `lichess_${g.id}`,
        time_class: speed,
        rules: 'chess',
        eco: g.opening?.eco,
        white: {
          username: whiteName,
          rating: g.players?.white?.rating ?? 0,
          result: whiteResult,
        },
        black: {
          username: blackName,
          rating: g.players?.black?.rating ?? 0,
          result: blackResult,
        },
      });
    } catch {
      // Skip malformed line
    }
  }

  return out;
}
