import { Chess } from 'chess.js';
import type { StockfishEngineWorker } from '../services/engineWorker.ts';
import { firstLegalMoveUci, legalMoveUci } from '../services/engineWorker.ts';

export interface ChessBot {
  id: string;
  name: string;
  rating: number;
  title: string;
  bio: string;
  avatarBg: string;
  initials: string;
  /** Stockfish search depth used for candidate moves */
  depth: number;
  /** Number of candidate lines fetched via MultiPV */
  multiPv: number;
  /** Probability [0..1] of playing a completely random legal move */
  randomChance: number;
  /** Max centipawn loss allowed when picking among MultiPV candidates */
  maxDropCp: number;
  /** Delay before moving so it feels natural (ms) */
  thinkDelayMs: number;
}

export const CHESS_BOTS: ChessBot[] = [
  {
    id: 'milo_400',
    name: 'Milo',
    rating: 400,
    title: 'Beginner',
    bio: 'Still learning piece safety. Leaves tactical chances on almost every turn.',
    avatarBg: '#16A34A',
    initials: 'MI',
    depth: 1,
    multiPv: 5,
    randomChance: 0.42,
    maxDropCp: 700,
    thinkDelayMs: 420,
  },
  {
    id: 'tessa_700',
    name: 'Tessa',
    rating: 700,
    title: 'Casual',
    bio: 'Likes grabbing pawns early and plays fast, sometimes missing simple forks.',
    avatarBg: '#0284C7',
    initials: 'TE',
    depth: 2,
    multiPv: 4,
    randomChance: 0.18,
    maxDropCp: 420,
    thinkDelayMs: 450,
  },
  {
    id: 'sam_1000',
    name: 'Sam',
    rating: 1000,
    title: 'Club Novice',
    bio: 'Develops pieces and castles, great warm-up right around the 1100 mark.',
    avatarBg: '#D97706',
    initials: 'SA',
    depth: 4,
    multiPv: 4,
    randomChance: 0.05,
    maxDropCp: 240,
    thinkDelayMs: 480,
  },
  {
    id: 'priya_1200',
    name: 'Priya',
    rating: 1200,
    title: 'Improver',
    bio: 'Checks threats carefully and punishes hanging pieces in open positions.',
    avatarBg: '#7C3AED',
    initials: 'PR',
    depth: 6,
    multiPv: 3,
    randomChance: 0,
    maxDropCp: 130,
    thinkDelayMs: 500,
  },
  {
    id: 'david_1500',
    name: 'David',
    rating: 1500,
    title: 'Tactician',
    bio: 'Active pieces, sharp attacks, and solid conversion when up material.',
    avatarBg: '#DC2626',
    initials: 'DA',
    depth: 8,
    multiPv: 3,
    randomChance: 0,
    maxDropCp: 65,
    thinkDelayMs: 450,
  },
  {
    id: 'elena_1800',
    name: 'Elena',
    rating: 1800,
    title: 'Expert',
    bio: 'Positional player who rarely drops tactics and squeezes small advantages.',
    avatarBg: '#0F766E',
    initials: 'EL',
    depth: 10,
    multiPv: 2,
    randomChance: 0,
    maxDropCp: 35,
    thinkDelayMs: 380,
  },
  {
    id: 'viktor_2100',
    name: 'Viktor',
    rating: 2100,
    title: 'Master',
    bio: 'Precise calculation and endgame technique with very few inaccuracies.',
    avatarBg: '#374151',
    initials: 'VI',
    depth: 12,
    multiPv: 2,
    randomChance: 0,
    maxDropCp: 15,
    thinkDelayMs: 320,
  },
  {
    id: 'aria_2400',
    name: 'Aria',
    rating: 2400,
    title: 'Engine Max',
    bio: 'Plays Stockfish’s strongest move directly at depth 14.',
    avatarBg: '#14171A',
    initials: 'AR',
    depth: 14,
    multiPv: 1,
    randomChance: 0,
    maxDropCp: 0,
    thinkDelayMs: 260,
  },
];

export interface BotMoveChoice {
  from: string;
  to: string;
  promotion?: 'q' | 'r' | 'b' | 'n';
}

/**
 * Turns an engine UCI string into a BotMoveChoice, but only when the move is
 * actually legal in the position. An illegal engine move falls back to an
 * arbitrary legal move instead of being handed to chess.move(), which would
 * throw and deadlock the bot game on the engine's turn.
 */
function choiceForUci(fen: string, uci: string | null | undefined): BotMoveChoice | null {
  const legalUci = legalMoveUci(fen, uci);
  if (!legalUci) return null;
  return {
    from: legalUci.slice(0, 2),
    to: legalUci.slice(2, 4),
    promotion: (legalUci[4] as BotMoveChoice['promotion']) || undefined,
  };
}

/** A guaranteed-legal fallback move for the position, or null when the game is over. */
function legalFallback(fen: string): BotMoveChoice | null {
  const uci = firstLegalMoveUci(fen);
  if (!uci) return null;
  return {
    from: uci.slice(0, 2),
    to: uci.slice(2, 4),
    promotion: (uci[4] as BotMoveChoice['promotion']) || undefined,
  };
}

export async function pickBotMove(
  fen: string,
  bot: ChessBot,
  engine: StockfishEngineWorker,
  signal?: AbortSignal,
): Promise<BotMoveChoice | null> {
  const chess = new Chess(fen);
  const legal = chess.moves({ verbose: true });
  if (legal.length === 0) return null;

  if (bot.randomChance > 0 && Math.random() < bot.randomChance) {
    const pick = legal[Math.floor(Math.random() * legal.length)];
    return {
      from: pick.from,
      to: pick.to,
      promotion: pick.promotion as BotMoveChoice['promotion'],
    };
  }

  if (bot.multiPv <= 1 || bot.maxDropCp <= 0) {
    const best = await engine.evaluatePosition(fen, bot.depth, signal);
    const uci = best.bestMoveUci;
    return choiceForUci(fen, uci) ?? legalFallback(fen);
  }

  const lines = await engine.evaluateMultiPv(fen, bot.depth, Math.min(bot.multiPv, legal.length), signal);
  if (lines.length === 0) {
    return legalFallback(fen);
  }

  const topScore = lines[0].scoreCp;
  const eligible = lines.filter((line) => {
    const uci = line.pvUci[0];
    if (!uci || uci.length < 4) return false;
    return topScore - line.scoreCp <= bot.maxDropCp;
  });
  const pool = eligible.length > 0 ? eligible : [lines[0]];
  // Slightly favor stronger lines while still giving variety
  const picked =
    pool.length === 1
      ? pool[0]
      : pool[Math.floor(Math.pow(Math.random(), 1.35) * pool.length)];
  const uci = picked.pvUci[0];
  return choiceForUci(fen, uci) ?? legalFallback(fen);
}
