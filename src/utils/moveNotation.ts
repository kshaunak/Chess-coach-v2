import type { PlayerColor, PositionEvalEntry } from '../types/chess.ts';
import { MATE_CLAMP_CP } from '../services/engineWorker.ts';

export type ChessComMoveClass =
  | 'brilliant'
  | 'great'
  | 'best'
  | 'excellent'
  | 'good'
  | 'inaccuracy'
  | 'mistake'
  | 'miss'
  | 'blunder'
  | 'book';

export interface MoveClassMeta {
  id: ChessComMoveClass;
  label: string;
  symbol: string;
  bgHex: string;
  textHex: string;
  rowBgClass: string;
  rowTextClass: string;
}

export const MOVE_CLASS_META: Record<ChessComMoveClass, MoveClassMeta> = {
  brilliant: {
    id: 'brilliant',
    label: 'Brilliant',
    symbol: '!!',
    bgHex: '#1BACA6',
    textHex: '#FFFFFF',
    rowBgClass: 'bg-[#E6F7F6] hover:bg-[#D1F0EE]',
    rowTextClass: 'text-[#0F766E]',
  },
  great: {
    id: 'great',
    label: 'Great',
    symbol: '!',
    bgHex: '#5C8BB0',
    textHex: '#FFFFFF',
    rowBgClass: 'bg-[#EDF3F8] hover:bg-[#DDE9F2]',
    rowTextClass: 'text-[#2B5B84]',
  },
  best: {
    id: 'best',
    label: 'Best',
    symbol: '★',
    bgHex: '#81B64C',
    textHex: '#FFFFFF',
    rowBgClass: 'bg-[#F3F8EE] hover:bg-[#E7F2DC]',
    rowTextClass: 'text-[#3D6A1A]',
  },
  excellent: {
    id: 'excellent',
    label: 'Excellent',
    symbol: '✓',
    bgHex: '#96BC4B',
    textHex: '#FFFFFF',
    rowBgClass: 'hover:bg-[#F3F4F6]',
    rowTextClass: 'text-[#4C7A22]',
  },
  good: {
    id: 'good',
    label: 'Good',
    symbol: '○',
    bgHex: '#7A8B99',
    textHex: '#FFFFFF',
    rowBgClass: 'hover:bg-[#F3F4F6]',
    rowTextClass: 'text-[#1F2937]',
  },
  book: {
    id: 'book',
    label: 'Book',
    symbol: 'B',
    bgHex: '#A88865',
    textHex: '#FFFFFF',
    rowBgClass: 'bg-[#FAF6F0] hover:bg-[#F1E9DD]',
    rowTextClass: 'text-[#6D5132]',
  },
  inaccuracy: {
    id: 'inaccuracy',
    label: 'Inaccuracy',
    symbol: '?!',
    bgHex: '#F7C631',
    textHex: '#14171A',
    rowBgClass: 'bg-[#FEFCE8] hover:bg-[#FEF9C3]',
    rowTextClass: 'text-[#854D0E]',
  },
  mistake: {
    id: 'mistake',
    label: 'Mistake',
    symbol: '?',
    bgHex: '#E58F2A',
    textHex: '#FFFFFF',
    rowBgClass: 'bg-[#FFF7ED] hover:bg-[#FFEDD5]',
    rowTextClass: 'text-[#9A3412]',
  },
  miss: {
    id: 'miss',
    label: 'Miss',
    symbol: '×',
    bgHex: '#EE6B6E',
    textHex: '#FFFFFF',
    rowBgClass: 'bg-[#FFF1F2] hover:bg-[#FFE4E6]',
    rowTextClass: 'text-[#9F1239]',
  },
  blunder: {
    id: 'blunder',
    label: 'Blunder',
    symbol: '??',
    bgHex: '#CA3431',
    textHex: '#FFFFFF',
    rowBgClass: 'bg-[#FEF2F2] hover:bg-[#FEE2E2]',
    rowTextClass: 'text-[#991B1B]',
  },
};

export const BREAKDOWN_ORDER: ChessComMoveClass[] = [
  'brilliant',
  'great',
  'best',
  'excellent',
  'good',
  'book',
  'inaccuracy',
  'mistake',
  'miss',
  'blunder',
];

/**
 * Canonical missed-win predicate — the ONE definition used by
 * analysisService.isMissedWin, classifyMoveChessCom and
 * classifyFlaggedMoveChessCom.
 *
 * Eval convention: BOTH arguments are mover-perspective centipawns
 * (positive = good for the player who just moved). Callers holding
 * White-perspective evals (e.g. PositionEvalEntry.scoreWhiteCp) must
 * negate them for Black before calling this.
 *
 * A missed win is: the mover had a clear win (>= +2.00), ended below
 * +1.00, actually dropped >= 1.50, and did not fall into a clearly lost
 * position (after > -2.00) — collapsing to lost is a blunder, not a miss.
 */
export const MISSED_WIN_BEFORE_CP = 200;
export const MISSED_WIN_AFTER_CP = 100;
export const MISSED_WIN_MIN_DROP_CP = 150;
export const MISSED_WIN_AFTER_FLOOR_CP = -200;

export function isMissedWinCp(beforeMoverCp: number, afterMoverCp: number): boolean {
  return (
    beforeMoverCp >= MISSED_WIN_BEFORE_CP &&
    afterMoverCp < MISSED_WIN_AFTER_CP &&
    afterMoverCp > MISSED_WIN_AFTER_FLOOR_CP &&
    beforeMoverCp - afterMoverCp >= MISSED_WIN_MIN_DROP_CP
  );
}

/**
 * Normalises an accuracy value to the 0-100 percent scale. Accepts both
 * 0-1 fractions (0.7 -> 70) and 0-100 percentages (70 -> 70), and clamps
 * out-of-range input. A value of exactly 1 is read as a 100% fraction;
 * a true 1% accuracy is not reachable in practice (per-move accuracy
 * floors keep game accuracy well above 1%).
 */
export function normaliseAccuracyToPercent(accuracy: number): number {
  if (typeof accuracy !== 'number' || !Number.isFinite(accuracy)) return 0;
  const pct = accuracy >= 0 && accuracy <= 1 ? accuracy * 100 : accuracy;
  return Math.max(0, Math.min(100, pct));
}

function clampCp(cp: number): number {
  return Math.max(-MATE_CLAMP_CP, Math.min(MATE_CLAMP_CP, Math.round(cp)));
}

/**
 * Classifies a move using Chess.com-style categories grounded strictly in Stockfish evals.
 * "Miss" is used when a player had a winning advantage (>= +2.00) and dropped it below +1.00.
 */
export function classifyMoveChessCom(params: {
  playedUci: string;
  moverColor: PlayerColor;
  before: PositionEvalEntry;
  after: PositionEvalEntry;
}): { classification: ChessComMoveClass; dropCp: number } {
  const { playedUci, moverColor, before, after } = params;
  const isWhite = moverColor === 'white';
  const beforeMoverCp = clampCp(isWhite ? before.scoreWhiteCp : -before.scoreWhiteCp);
  const afterMoverCp = clampCp(isWhite ? after.scoreWhiteCp : -after.scoreWhiteCp);
  const isEngineBest = Boolean(before.bestMoveUci && before.bestMoveUci === playedUci);
  const dropCp = isEngineBest ? 0 : Math.max(0, beforeMoverCp - afterMoverCp);

  if (isEngineBest) {
    return { classification: 'best', dropCp: 0 };
  }
  if (dropCp >= 300) {
    // A >=3.00 drop that throws away a clear win (without collapsing to
    // clearly lost) is a Miss; anything else that big is a Blunder.
    if (isMissedWinCp(beforeMoverCp, afterMoverCp)) {
      return { classification: 'miss', dropCp };
    }
    return { classification: 'blunder', dropCp };
  }
  if (isMissedWinCp(beforeMoverCp, afterMoverCp)) {
    return { classification: 'miss', dropCp };
  }
  if (dropCp >= 150) return { classification: 'mistake', dropCp };
  if (dropCp >= 80) return { classification: 'inaccuracy', dropCp };
  if (dropCp <= 20) return { classification: 'excellent', dropCp };
  return { classification: 'good', dropCp };
}

/**
 * Classifies a flagged move (depth-12 analysis result) directly into Chess.com notation.
 */
export function classifyFlaggedMoveChessCom(move: {
  classification: 'blunder' | 'mistake';
  evalBeforeCp: number;
  evalAfterCp: number;
}): ChessComMoveClass {
  // evalBeforeCp/evalAfterCp are mover-perspective (see analysisService),
  // so they feed the canonical predicate directly.
  if (isMissedWinCp(move.evalBeforeCp, move.evalAfterCp)) {
    return 'miss';
  }
  return move.classification === 'blunder' ? 'blunder' : 'mistake';
}

export function formatChessComScore(entry: PositionEvalEntry): string {
  if (entry.isCheckmate) return '#';
  if (entry.isDraw) return '0.0';
  if (entry.mateWhite !== null && entry.mateWhite !== 0) {
    return entry.mateWhite > 0 ? `+M${entry.mateWhite}` : `−M${Math.abs(entry.mateWhite)}`;
  }
  const cp = entry.scoreWhiteCp;
  if (Math.abs(cp) < 5) return '0.0';
  const pawns = (Math.abs(cp) / 100).toFixed(1);
  return cp > 0 ? `+${pawns}` : `−${pawns}`;
}

export function formatMoveNotation(
  moveNumber: number,
  color: PlayerColor,
  san: string,
): string {
  return color === 'white' ? `${moveNumber}. ${san}` : `${moveNumber}... ${san}`;
}

/**
 * Estimates a Chess.com-style "Game Rating" from CAPS accuracy and rating baseline.
 * Accuracy is normalised to 0-100 first (a 0-1 fraction such as 0.7 becomes 70;
 * without this a fraction produced a delta near -956 and the rating pinned at 200).
 * Calibrated so ~72% accuracy matches ~1100-1200 play at an 1100 baseline
 * (expected accuracy 70% there), ~85% plays +300-450 above baseline,
 * and <55% plays well below baseline. Expected accuracy rises 2 points per
 * 100 rating above 1100 and is clamped to 48-92%.
 */
export function estimateGameRating(params: {
  accuracy: number;
  baseRating?: number;
  opponentRating?: number;
}): number {
  const { accuracy, baseRating = 1100, opponentRating } = params;
  const accuracyPct = normaliseAccuracyToPercent(accuracy);
  const baseline =
    typeof opponentRating === 'number' && opponentRating > 0
      ? Math.round((baseRating + opponentRating) / 2)
      : baseRating;
  const expectedAcc = Math.max(48, Math.min(92, 70 + (baseline - 1100) * 0.02));
  const delta = (accuracyPct - expectedAcc) * 25;
  const raw = Math.round((baseline + delta) / 10) * 10;
  return Math.max(200, Math.min(2850, raw));
}
