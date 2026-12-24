import { Chess, type PieceSymbol, type Square } from 'chess.js';

/**
 * Endgame technique-check.
 *
 * The drills in `src/data/endgameDrills.ts` are hand-verified and are NOT
 * touched here. This module adds a second grading layer on top of the
 * result: for each drill it defines the labelled technique as an ordered
 * list of steps (the key concept moves from the drill, in the right order),
 * checks each player move against the next pending step, and only counts a
 * drill as mastered when the technique was demonstrated — winning the
 * position by any other means is a win, not a mastery.
 *
 * A step matches a move when its exact UCI/SAN matches, or when its
 * position predicate (`test`) holds. Some steps are only required when
 * their trigger happened in the game (e.g. the Philidor rook can only
 * drop to the 1st rank for checks once White has pushed e6); a step whose
 * `requiredWhen` never became true is waived at the end instead of
 * blocking mastery. Waived steps are always last in a drill's list, so
 * they can never block a later step mid-game.
 *
 * Everything here is client-side and deterministic: no engine calls, no
 * network, no new dependencies. The panel already evaluates each position
 * with Stockfish for its win/draw gates; this module only reads the moves.
 */

export interface TechniquePlayerMove {
  san: string;
  from: string;
  to: string;
  piece: PieceSymbol;
  fenBefore: string;
  fenAfter: string;
}

export interface TechniqueStepContext {
  /** The player move being checked. */
  move: TechniquePlayerMove;
  /** 1-based player move number (1 = the player's first move in the drill). */
  moveNumber: number;
  /** All player moves so far, including `move`. */
  playerMoves: TechniquePlayerMove[];
  /** SAN of every ply so far (player + Stockfish replies), in order. */
  allMovesSan: string[];
  /** The drill's starting FEN. */
  drillFen: string;
  fenBefore: string;
  fenAfter: string;
}

export interface TechniqueHistoryContext {
  playerMoves: TechniquePlayerMove[];
  allMovesSan: string[];
  drillFen: string;
}

export type TechniqueStepTest = (ctx: TechniqueStepContext) => boolean;

export interface TechniqueStepDef {
  id: string;
  /** Short name shown in the checklist, e.g. "Outflank with Kd6". */
  label: string;
  /** What the player should do, shown while the step is pending. */
  hint: string;
  /** Exact move expected, e.g. 'e6d6'. Either this or `test` (or both). */
  uci?: string;
  /** Exact SAN expected, e.g. 'Kd6'. Compared as written by chess.js. */
  san?: string;
  /**
   * If set, the move must start from this square. Pins a positional
   * `test` to the right point in the sequence (e.g. the rule-of-square
   * chase only counts Kf6 when the king is actually coming from e5 —
   * otherwise the Ke5 that earned the previous step would also satisfy
   * the "king moves closer to the pawn" test and earn the next step).
   */
  from?: string;
  /** If set, the step only counts on this player move number (the key first move). */
  onlyOnMoveNumber?: number;
  /** Position/moves predicate. Matches when it returns true. */
  test?: TechniqueStepTest;
  /**
   * If set, the step only counts toward mastery when this becomes true at
   * some point in the game; otherwise it is waived at the end.
   */
  requiredWhen?: (ctx: TechniqueHistoryContext) => boolean;
}

export type TechniqueStepStatus = 'done' | 'pending' | 'waived';

export interface TechniqueStepState {
  def: TechniqueStepDef;
  status: TechniqueStepStatus;
  /** Player move number that demonstrated the step, when done. */
  moveNumber?: number;
}

export type TechniqueVerdict = 'technique' | 'later' | 'other';

export interface TechniqueMoveFeedback {
  moveNumber: number;
  san: string;
  verdict: TechniqueVerdict;
  note: string;
}

export interface TechniqueResult {
  /** True when this drill has a technique checklist at all. */
  hasTechnique: boolean;
  steps: TechniqueStepState[];
  /** Per player move, in order — what the move showed about the technique. */
  feedback: TechniqueMoveFeedback[];
  /** First step still to demonstrate, if any. */
  nextStep: TechniqueStepDef | null;
  demonstratedCount: number;
  /** Steps that count toward mastery (done + pending; waived steps excluded). */
  totalCount: number;
  /** Every counting step demonstrated. */
  allDemonstrated: boolean;
  /** Labels of the steps still missing, for the "not yet mastered" message. */
  missingLabels: string[];
}

// ---------------------------------------------------------------------------
// Small chess helpers (all read-only, via chess.js on the given FEN).
// ---------------------------------------------------------------------------

function tryChess(fen: string): Chess | null {
  try {
    return new Chess(fen);
  } catch {
    return null;
  }
}

function squareFile(square: string): number {
  return square.charCodeAt(0) - 'a'.charCodeAt(0);
}

function squareRank(square: string): number {
  return Number(square[1]);
}

function chebyshev(a: string, b: string): number {
  return Math.max(Math.abs(squareFile(a) - squareFile(b)), Math.abs(squareRank(a) - squareRank(b)));
}

function kingSquares(fen: string): { white: Square | null; black: Square | null } {
  const chess = tryChess(fen);
  const result: { white: Square | null; black: Square | null } = { white: null, black: null };
  if (!chess) return result;
  for (const row of chess.board()) {
    for (const piece of row) {
      if (piece?.type === 'k') {
        if (piece.color === 'w') result.white = piece.square;
        else result.black = piece.square;
      }
    }
  }
  return result;
}

/** Chebyshev distance between the two kings in the given position. */
export function kingDistance(fen: string): number | null {
  const { white, black } = kingSquares(fen);
  if (!white || !black) return null;
  return chebyshev(white, black);
}

/** True when the kings face each other with exactly one square between. */
export function kingsInOpposition(fen: string): boolean {
  const { white, black } = kingSquares(fen);
  if (!white || !black) return false;
  return (
    (squareFile(white) === squareFile(black) && Math.abs(squareRank(white) - squareRank(black)) === 2) ||
    (squareRank(white) === squareRank(black) && Math.abs(squareFile(white) - squareFile(black)) === 2)
  );
}

function pieceOnSquare(fen: string, square: string): { type: PieceSymbol; color: 'w' | 'b' } | null {
  const chess = tryChess(fen);
  if (!chess) return null;
  try {
    return chess.get(square as Square) ?? null;
  } catch {
    return null;
  }
}

function findPieces(fen: string, type: PieceSymbol, color: 'w' | 'b'): Square[] {
  const chess = tryChess(fen);
  if (!chess) return [];
  const found: Square[] = [];
  for (const row of chess.board()) {
    for (const piece of row) {
      if (piece?.type === type && piece.color === color) found.push(piece.square);
    }
  }
  return found;
}

/** Is a rook of `color` standing on `rank` (1-8) in this position? */
function rookOnRank(fen: string, color: 'w' | 'b', rank: number): boolean {
  return findPieces(fen, 'r', color).some((sq) => squareRank(sq) === rank);
}

/**
 * Has the player's king reached the 5th rank or stepped directly in front
 * of their own pawn (same file, one rank ahead)? Either seizes the key
 * squares in a king-and-pawn ending.
 */
function kingLeadsPawn(fen: string, color: 'w' | 'b'): boolean {
  const { white, black } = kingSquares(fen);
  const king = color === 'w' ? white : black;
  if (!king) return false;
  if (squareRank(king) >= 5) return true;
  const pawns = findPieces(fen, 'p', color);
  return pawns.some(
    (pawn) => squareFile(pawn) === squareFile(king) && squareRank(king) === squareRank(pawn) + 1,
  );
}

/** Distance from `color`'s king to the nearest enemy pawn. */
function kingToNearestEnemyPawn(fen: string, color: 'w' | 'b'): number | null {
  const { white, black } = kingSquares(fen);
  const king = color === 'w' ? white : black;
  if (!king) return null;
  const enemy = color === 'w' ? 'b' : 'w';
  const pawns = findPieces(fen, 'p', enemy);
  if (pawns.length === 0) return null;
  return Math.min(...pawns.map((pawn) => chebyshev(king, pawn)));
}

/**
 * Have both of the player's rooks moved at least once (the ladder mate
 * only works when the rooks take turns)? Rooks are tracked from the
 * drill's starting position by following each rook's square.
 */
function bothRooksMoved(playerMoves: TechniquePlayerMove[], drillFen: string): boolean {
  const chess = tryChess(drillFen);
  if (!chess) return false;
  const color = chess.turn();
  const rookSquares = findPieces(drillFen, 'r', color);
  const moved = new Set<string>();
  const current = [...rookSquares];
  for (const move of playerMoves) {
    if (move.piece !== 'r') continue;
    const idx = current.indexOf(move.from as Square);
    if (idx === -1) continue;
    moved.add(current[idx]);
    current[idx] = move.to as Square;
  }
  return rookSquares.length >= 2 && moved.size >= 2;
}

function moveUci(move: TechniquePlayerMove): string {
  return `${move.from}${move.to}`;
}

/**
 * The SANs of the opponent's replies. The player always moves first in a
 * drill (the drill's side is the side to move), so opponent plies sit at
 * odd indices in the full SAN history. Used by `requiredWhen` so a
 * player's own checks/pushes can't trigger a step meant for the
 * opponent's play (e.g. the Lucena bridge is only needed if Black
 * actually checked you).
 */
function opponentSans(allMovesSan: string[]): string[] {
  return allMovesSan.filter((_, i) => i % 2 === 1);
}

function stepMatches(def: TechniqueStepDef, ctx: TechniqueStepContext): boolean {
  if (def.onlyOnMoveNumber !== undefined && ctx.moveNumber !== def.onlyOnMoveNumber) {
    return false;
  }
  if (def.from !== undefined && ctx.move.from !== def.from) {
    return false;
  }
  if (def.uci && moveUci(ctx.move) === def.uci) return true;
  if (def.san && ctx.move.san === def.san) return true;
  if (def.test && def.test(ctx)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// The technique checklist for each drill. The moves named here are the
// concept lines from the drill data (verified against chess.js — see notes).
// ---------------------------------------------------------------------------

const ROOK_GIVES_CHECK: TechniqueStepTest = (ctx) =>
  ctx.move.piece === 'r' && ctx.move.san.includes('+');

const QUEEN_GIVES_CHECK: TechniqueStepTest = (ctx) =>
  ctx.move.piece === 'q' && ctx.move.san.includes('+');

/** The king is up close (opposition is the ideal form of this). Must be the king's own move — a rook check must not earn it. */
const KING_UP_CLOSE: TechniqueStepTest = (ctx) => {
  if (ctx.move.piece !== 'k') return false;
  const d = kingDistance(ctx.fenAfter);
  return d !== null && d <= 2;
};

export const ENDGAME_TECHNIQUE_STEPS: Record<string, TechniqueStepDef[]> = {
  mate_ladder: [
    {
      id: 'ladder-check',
      label: 'Check with a rook',
      hint: 'Drive the king back with a rook check — one rook checks while the other cuts off the escape.',
      test: ROOK_GIVES_CHECK,
    },
    {
      id: 'ladder-alternate',
      label: 'Alternate the rooks',
      hint: 'Let the second rook join in — the rooks take turns checking so the king keeps getting pushed back.',
      test: (ctx) => bothRooksMoved(ctx.playerMoves, ctx.drillFen),
    },
  ],
  mate_kq_vs_k: [
    {
      id: 'kq-box',
      label: 'Box the king with the queen',
      hint: 'Check with the queen to shrink the box the king can move in.',
      test: QUEEN_GIVES_CHECK,
    },
    {
      id: 'kq-king-up',
      label: 'Bring your king up',
      hint: 'Walk your king closer so it covers the escape squares — the mate needs the king’s help.',
      test: (ctx) =>
        ctx.move.piece === 'k' &&
        ((kingDistance(ctx.fenAfter) ?? 99) < (kingDistance(ctx.fenBefore) ?? 99) ||
          KING_UP_CLOSE(ctx)),
    },
  ],
  mate_kr_vs_k: [
    {
      id: 'kr-shrink',
      label: 'Shrink the box with the rook',
      hint: 'Check with the rook to push the king toward the edge.',
      test: ROOK_GIVES_CHECK,
    },
    {
      id: 'kr-opposition',
      label: 'Take the opposition',
      hint: 'Get your king close and facing the enemy king with one square between — that is what lets the rook push him back.',
      test: KING_UP_CLOSE,
    },
  ],
  mate_back_rank: [
    {
      id: 'back-rank-mate',
      label: 'Back-rank mate: Rd8#',
      hint: 'The king is trapped behind its own pawns — Rd8 is mate.',
      uci: 'd1d8',
      san: 'Rd8#',
      onlyOnMoveNumber: 1,
    },
  ],
  mate_arabian: [
    {
      // Verified with chess.js: Ra8+ is NOT mate (Kg7 escapes), Rh7# is.
      // The knight on f6 covers g8 and defends the rook on h7; the rook
      // covers g7 and h8.
      id: 'arabian-mate',
      label: 'Arabian mate: Rh7#',
      hint: 'Rh7 is mate — the knight covers g8 and defends the rook, and the rook covers g7.',
      uci: 'a7h7',
      san: 'Rh7#',
      onlyOnMoveNumber: 1,
    },
  ],
  mate_queen_defended: [
    {
      id: 'queen-mate',
      label: 'Queen mate: Qd8#',
      hint: 'Qd8 is mate — the queen covers f8 and h8 while your king on g6 covers f7, g7 and h7.',
      uci: 'd1d8',
      san: 'Qd8#',
      onlyOnMoveNumber: 1,
    },
  ],
  pawn_opposition_win: [
    {
      id: 'opp-outflank',
      label: 'Outflank with Kd6',
      hint: 'Step around with Kd6 instead of pushing the pawn — the king has to lead.',
      uci: 'e6d6',
      san: 'Kd6',
      onlyOnMoveNumber: 1,
    },
    {
      id: 'opp-escort',
      label: 'Escort the pawn up',
      hint: 'Push e6 (or step to d7) with your king in support — the pawn only queens if the king clears the way.',
      test: (ctx) =>
        (ctx.move.piece === 'p' && ctx.move.to === 'e6') ||
        (ctx.move.piece === 'k' && ctx.move.to === 'd7'),
    },
    {
      id: 'opp-promote',
      label: 'Promote the pawn',
      hint: 'Queen the pawn — the win is the promotion, not just the push.',
      test: (ctx) => ctx.move.san.includes('='),
    },
  ],
  pawn_key_square_entry: [
    {
      // The pawn cannot move first here at all (its own king stands on
      // e3), so the technique is not "move the king first" — it is getting
      // the king in front before the pawn is pushed.
      id: 'key-front',
      label: 'King in front of the pawn',
      hint: 'Get your king in front of the pawn (or up to the 5th rank) to seize the key squares.',
      test: (ctx) => {
        const chess = tryChess(ctx.drillFen);
        if (!chess) return false;
        return kingLeadsPawn(ctx.fenAfter, chess.turn());
      },
    },
    {
      id: 'key-push',
      label: 'Push with the king in front',
      hint: 'Only push the pawn once your king is in front of it — never push first and let the enemy king step into opposition.',
      test: (ctx) => {
        if (ctx.move.piece !== 'p') return false;
        const chess = tryChess(ctx.drillFen);
        if (!chess) return false;
        return kingLeadsPawn(ctx.fenBefore, chess.turn());
      },
    },
    {
      id: 'key-promote',
      label: 'Promote the pawn',
      hint: 'Queen the pawn once the king has cleared the way.',
      test: (ctx) => ctx.move.san.includes('='),
    },
  ],
  pawn_opposition_draw: [
    {
      id: 'opp-draw-meet',
      label: 'Meet the king — take the opposition',
      hint: 'Step toward the white king and face him with one square between.',
      test: (ctx) =>
        ctx.move.piece === 'k' &&
        (kingsInOpposition(ctx.fenAfter) ||
          (kingDistance(ctx.fenAfter) ?? 99) < (kingDistance(ctx.fenBefore) ?? 99)),
    },
    {
      id: 'opp-draw-retreat',
      label: 'Retreat straight back',
      hint: 'When forced back, retreat straight down the e-file — never step sideways early.',
      test: (ctx) =>
        ctx.move.piece === 'k' &&
        ctx.move.from[0] === 'e' &&
        ctx.move.to[0] === 'e' &&
        // A retreat, not an approach: the kings must end up further apart.
        (kingDistance(ctx.fenAfter) ?? 0) > (kingDistance(ctx.fenBefore) ?? 0),
      // Only required once White actually forces the king back.
      requiredWhen: (ctx) =>
        opponentSans(ctx.allMovesSan).some((san) => /^(Kf[56]|Ke6|e6)/.test(san)),
    },
  ],
  pawn_rule_of_square: [
    {
      // Hand-verified concept line (draw, 0.00):
      // 1...Ke5 2.h6 Kf6 3.h7 Kg7 4.h8=Q+ Kxh8.
      id: 'square-enter',
      label: 'Enter the square: Ke5',
      hint: 'Sprint into the pawn’s square with Ke5 — from h5 the square is e5–h5–h8–e8.',
      uci: 'd4e5',
      san: 'Ke5',
      onlyOnMoveNumber: 1,
    },
    {
      id: 'square-chase-1',
      label: 'Keep chasing: Kf6',
      hint: 'Stay in the square and close in with Kf6 as the pawn runs.',
      uci: 'e5f6',
      from: 'e5',
      test: (ctx) => {
        if (ctx.move.piece !== 'k') return false;
        const before = kingToNearestEnemyPawn(ctx.fenBefore, 'b');
        const after = kingToNearestEnemyPawn(ctx.fenAfter, 'b');
        return before !== null && after !== null && after < before;
      },
    },
    {
      id: 'square-chase-2',
      label: 'Arrive in time: Kg7',
      hint: 'Kg7 gets there just as the pawn reaches h7.',
      uci: 'f6g7',
      from: 'f6',
      test: (ctx) => {
        if (ctx.move.piece !== 'k') return false;
        const before = kingToNearestEnemyPawn(ctx.fenBefore, 'b');
        const after = kingToNearestEnemyPawn(ctx.fenAfter, 'b');
        return before !== null && after !== null && after < before;
      },
    },
    {
      id: 'square-capture',
      label: 'Catch the new queen: Kxh8',
      hint: 'After h8=Q+, take it with Kxh8 — the draw is holding the pawn, not just chasing it.',
      uci: 'g7h8',
      san: 'Kxh8',
      from: 'g7',
      test: (ctx) => ctx.move.piece === 'k' && ctx.move.san.includes('x'),
      // Only required if White actually promoted.
      requiredWhen: (ctx) =>
        opponentSans(ctx.allMovesSan).some((san) => san.startsWith('h8=')),
    },
  ],
  rook_lucena: [
    {
      id: 'lucena-lift',
      label: 'Lift the rook: Rf4',
      hint: 'Rf4 first — the rook has to be on the 4th rank before the king walks out.',
      uci: 'f1f4',
      san: 'Rf4',
      onlyOnMoveNumber: 1,
    },
    {
      id: 'lucena-walk',
      label: 'Walk the king out',
      hint: 'Step the king out from behind the pawn (Kd7 after Ra8+) — the pawn can’t queen while your own king blocks it.',
      test: (ctx) => ctx.move.piece === 'k',
    },
    {
      id: 'lucena-bridge',
      label: 'Build the bridge',
      hint: 'Slide the rook across to shield the king — onto the 4th rank to block checks up the file, or between the checking rook and your king.',
      test: (ctx) => {
        if (ctx.move.piece !== 'r') return false;
        // Pre-positioned: rook settles on the 4th rank to shield the king
        // from checks up the file, after the king has walked out.
        const prePositioned =
          squareRank(ctx.move.to) === 4 &&
          ctx.playerMoves.slice(0, -1).some((m) => m.piece === 'k');
        if (prePositioned) return true;
        // Reactive: the king was in check, and this non-capturing rook
        // move gets him out of it — the rook interposed (the bridge).
        const before = tryChess(ctx.fenBefore);
        const after = tryChess(ctx.fenAfter);
        return (
          !ctx.move.san.includes('x') &&
          before?.inCheck() === true &&
          after?.inCheck() === false
        );
      },
      // Only required if Black actually checked you while the king walked out.
      requiredWhen: (ctx) =>
        opponentSans(ctx.allMovesSan).some((san) => san.includes('+')),
    },
  ],
  rook_philidor: [
    {
      id: 'philidor-sixth',
      label: 'Hold the 6th rank',
      hint: 'Keep your rook on the 6th rank so the white king can’t cross over.',
      test: (ctx) => rookOnRank(ctx.fenAfter, 'b', 6),
    },
    {
      id: 'philidor-drop',
      label: 'Drop back for checks',
      hint: 'Once White pushes e6, drop the rook to the 1st rank and check from behind.',
      test: (ctx) => {
        if (ctx.move.piece !== 'r' || squareRank(ctx.move.to) !== 1) return false;
        const pawn = pieceOnSquare(ctx.fenBefore, 'e6');
        return pawn?.type === 'p' && pawn.color === 'w';
      },
      // Only required once White actually pushes e6.
      requiredWhen: (ctx) =>
        opponentSans(ctx.allMovesSan).some((san) => san === 'e6' || san === 'e6+'),
    },
  ],
};

// ---------------------------------------------------------------------------
// Grading: replay the player's moves in order against the checklist.
// ---------------------------------------------------------------------------

export function evaluateTechnique(
  drillId: string,
  playerMoves: TechniquePlayerMove[],
  allMovesSan: string[],
  drillFen = '',
): TechniqueResult {
  const defs = ENDGAME_TECHNIQUE_STEPS[drillId] ?? [];
  const steps: TechniqueStepState[] = defs.map((def) => ({ def, status: 'pending' as const }));
  const feedback: TechniqueMoveFeedback[] = [];
  let current = 0;

  playerMoves.forEach((move, idx) => {
    const moveNumber = idx + 1;
    const ctx: TechniqueStepContext = {
      move,
      moveNumber,
      playerMoves: playerMoves.slice(0, idx + 1),
      allMovesSan,
      drillFen,
      fenBefore: move.fenBefore,
      fenAfter: move.fenAfter,
    };

    const credited: TechniqueStepDef[] = [];
    while (current < defs.length && stepMatches(defs[current], ctx)) {
      steps[current] = { def: defs[current], status: 'done', moveNumber };
      credited.push(defs[current]);
      current += 1;
    }

    if (credited.length > 0) {
      feedback.push({
        moveNumber,
        san: move.san,
        verdict: 'technique',
        note: `Key technique: ${credited.map((d) => d.label).join(' + ')}.`,
      });
      return;
    }

    if (current >= defs.length) {
      feedback.push({
        moveNumber,
        san: move.san,
        verdict: 'other',
        note: 'Technique steps already shown — finish the drill.',
      });
      return;
    }

    const laterIdx = defs.findIndex((def, i) => i > current && stepMatches(def, ctx));
    if (laterIdx !== -1) {
      feedback.push({
        moveNumber,
        san: move.san,
        verdict: 'later',
        note: `That’s the “${defs[laterIdx].label}” idea — first show ${defs[current].label}: ${defs[current].hint}`,
      });
      return;
    }

    feedback.push({
      moveNumber,
      san: move.san,
      verdict: 'other',
      note: `Keeps the game going, but the key technique here is ${defs[current].label}: ${defs[current].hint}`,
    });
  });

  // Waive steps whose trigger never happened in the game.
  const historyCtx: TechniqueHistoryContext = { playerMoves, allMovesSan, drillFen };
  for (const step of steps) {
    if (step.status === 'pending' && step.def.requiredWhen && !step.def.requiredWhen(historyCtx)) {
      step.status = 'waived';
    }
  }

  const counting = steps.filter((s) => s.status !== 'waived');
  const demonstratedCount = counting.filter((s) => s.status === 'done').length;
  const missingLabels = counting
    .filter((s) => s.status === 'pending')
    .map((s) => s.def.label);
  const nextStep = steps.find((s) => s.status === 'pending')?.def ?? null;

  return {
    hasTechnique: defs.length > 0,
    steps,
    feedback,
    nextStep,
    demonstratedCount,
    totalCount: counting.length,
    allDemonstrated: counting.every((s) => s.status === 'done'),
    missingLabels,
  };
}
