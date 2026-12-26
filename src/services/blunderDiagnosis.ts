import { Chess } from 'chess.js';
import type { EvaluatedMove, GameAnalysisResult, GamePhase } from '../types/chess.ts';
import { determineGamePhase } from './coachExplanation.ts';
import {
  isMoveClockScramble,
  isMoveImpulse,
  isMoveUnderTimePressure,
} from './analysisService.ts';

/**
 * blunderDiagnosis.ts — root-cause blunder diagnosis, computed from the
 * loaded analysed games (`games`, the same source profileService.ts
 * aggregates). It builds NO second aggregation pipeline: phase uses
 * coachExplanation.determineGamePhase (the same rule profileService uses),
 * and the clock rules reuse analysisService.isMoveClockScramble /
 * isMoveImpulse / isMoveUnderTimePressure.
 *
 * Honesty rules, enforced here rather than in the UI:
 * - A cause is only labelled when the data supports it. Cloud-loaded
 *   flagged moves carry no clock fields at all, so those blunders are
 *   "unclassified — no clock data", never guessed as time trouble or
 *   calculation.
 * - "Thinking slip" means only "time was available on the clock, so the
 *   error was in the thinking, not the clock" — it does not claim to know
 *   which calculation went wrong.
 * - The piece a blunder moved is read with chess.js from the stored
 *   position when one exists; otherwise it is parsed from the SAN
 *   (O-O = king, leading K/Q/R/B/N = that piece, otherwise a pawn) and
 *   marked unverified.
 */

export type BlunderPiece = 'pawn' | 'knight' | 'bishop' | 'rook' | 'queen' | 'king';

export const BLUNDER_PIECE_LABELS: Record<BlunderPiece, string> = {
  pawn: 'Pawn',
  knight: 'Knight',
  bishop: 'Bishop',
  rook: 'Rook',
  queen: 'Queen',
  king: 'King',
};

export type BlunderCause = 'timeTrouble' | 'rushed' | 'thinkingSlip' | 'unclassified';

export const BLUNDER_CAUSE_LABELS: Record<BlunderCause, string> = {
  timeTrouble: 'Time trouble',
  rushed: 'Rushed',
  thinkingSlip: 'Thinking slip (time available)',
  unclassified: 'Unclassified — no clock data',
};

export const BLUNDER_CAUSE_NOTES: Record<BlunderCause, string> = {
  timeTrouble: 'Clock under 10% remaining (or flagged time pressure) at the blunder.',
  rushed: 'Played in under 5 seconds with at least 25% of the clock left.',
  thinkingSlip:
    'Clock data shows time was available — the error was in the thinking, not the clock.',
  unclassified:
    'Cloud analyses store no clock data, so no cause can be assigned to these blunders.',
};

export interface BlunderBreakdownRow<T> {
  key: T;
  label: string;
  blunders: number;
  share: number; // 0–1 of all blunders
}

export interface BlunderDiagnosis {
  gamesAnalysed: number;
  blunders: number;
  mistakes: number;
  /** Blunders played in the first 10 moves — the ones opening prep would fix. */
  openingBlunders: number;
  byPhase: Array<BlunderBreakdownRow<GamePhase>>;
  byPiece: Array<BlunderBreakdownRow<BlunderPiece> & { verified: boolean }>;
  byCause: Array<BlunderBreakdownRow<BlunderCause> & { note: string }>;
  clockCoverage: { withClock: number; withoutClock: number };
}

/** The piece a flagged move played, verified with chess.js when the stored position allows it. */
export function pieceOfMove(move: EvaluatedMove): { piece: BlunderPiece; verified: boolean } {
  if (move.fenBefore && move.playedFrom) {
    try {
      const chess = new Chess(move.fenBefore);
      const square = chess.get(move.playedFrom as never);
      if (square) {
        const map: Record<string, BlunderPiece> = {
          p: 'pawn',
          n: 'knight',
          b: 'bishop',
          r: 'rook',
          q: 'queen',
          k: 'king',
        };
        const piece = map[square.type];
        if (piece) return { piece, verified: true };
      }
    } catch {
      // Fall through to the SAN parse below.
    }
  }
  const san = (move.playedMoveSan ?? '').trim();
  if (san.startsWith('O-O')) return { piece: 'king', verified: false };
  const first = san.charAt(0);
  const map: Record<string, BlunderPiece> = {
    K: 'king',
    Q: 'queen',
    R: 'rook',
    B: 'bishop',
    N: 'knight',
  };
  return { piece: map[first] ?? 'pawn', verified: false };
}

/** Whether this blunder carries any clock data at all (cloud moves carry none). */
export function hasClockData(move: EvaluatedMove): boolean {
  return (
    typeof move.clockRemainingSec === 'number' || typeof move.timeSpentSec === 'number'
  );
}

/** The one cause the data supports for this blunder — never a guess. */
export function causeOfBlunder(move: EvaluatedMove): BlunderCause {
  if (!hasClockData(move)) return 'unclassified';
  const scramble =
    move.isClockScramble ??
    isMoveClockScramble(move.clockRemainingSec, move.initialClockSec);
  const underPressure =
    move.isTimePressure ??
    isMoveUnderTimePressure(move.clockRemainingSec, move.initialClockSec);
  if (scramble || underPressure) return 'timeTrouble';
  const impulse =
    move.isImpulseMove ??
    isMoveImpulse(move.timeSpentSec, move.clockRemainingSec, move.initialClockSec);
  if (impulse) return 'rushed';
  return 'thinkingSlip';
}

export function computeBlunderDiagnosis(games: GameAnalysisResult[]): BlunderDiagnosis {
  const phaseCounts: Record<GamePhase, number> = {
    opening: 0,
    middlegame: 0,
    endgame: 0,
  };
  const pieceCounts = new Map<BlunderPiece, { count: number; verified: boolean }>();
  const causeCounts: Record<BlunderCause, number> = {
    timeTrouble: 0,
    rushed: 0,
    thinkingSlip: 0,
    unclassified: 0,
  };
  let blunders = 0;
  let mistakes = 0;
  let openingBlunders = 0;
  let withClock = 0;
  let withoutClock = 0;

  for (const game of games) {
    for (const move of game.flaggedMoves) {
      if (move.classification === 'blunder') {
        blunders += 1;
        if (move.moveNumber <= 10) openingBlunders += 1;
        const phase =
          move.gamePhase ?? determineGamePhase(move.moveNumber, move.fenBefore ?? '');
        phaseCounts[phase] += 1;
        const { piece, verified } = pieceOfMove(move);
        const prev = pieceCounts.get(piece) ?? { count: 0, verified: false };
        pieceCounts.set(piece, {
          count: prev.count + 1,
          verified: prev.verified || verified,
        });
        causeCounts[causeOfBlunder(move)] += 1;
        if (hasClockData(move)) withClock += 1;
        else withoutClock += 1;
      } else {
        mistakes += 1;
      }
    }
  }

  const share = (n: number) => (blunders > 0 ? n / blunders : 0);
  const phaseOrder: GamePhase[] = ['opening', 'middlegame', 'endgame'];
  const phaseLabels: Record<GamePhase, string> = {
    opening: 'Opening',
    middlegame: 'Middlegame',
    endgame: 'Endgame',
  };

  return {
    gamesAnalysed: games.length,
    blunders,
    mistakes,
    openingBlunders,
    byPhase: phaseOrder.map((phase) => ({
      key: phase,
      label: phaseLabels[phase],
      blunders: phaseCounts[phase],
      share: share(phaseCounts[phase]),
    })),
    byPiece: (Object.keys(BLUNDER_PIECE_LABELS) as BlunderPiece[])
      .map((piece) => {
        const entry = pieceCounts.get(piece);
        return {
          key: piece,
          label: BLUNDER_PIECE_LABELS[piece],
          blunders: entry?.count ?? 0,
          share: share(entry?.count ?? 0),
          verified: entry?.verified ?? false,
        };
      })
      .filter((row) => row.blunders > 0)
      .sort((a, b) => b.blunders - a.blunders),
    byCause: (Object.keys(BLUNDER_CAUSE_LABELS) as BlunderCause[]).map((cause) => ({
      key: cause,
      label: BLUNDER_CAUSE_LABELS[cause],
      blunders: causeCounts[cause],
      share: share(causeCounts[cause]),
      note: BLUNDER_CAUSE_NOTES[cause],
    })),
    clockCoverage: { withClock, withoutClock },
  };
}
