import { Chess, type PieceSymbol, type Square } from 'chess.js';
import type { PlayerColor, PositionEvalEntry } from '../types/chess.ts';
import type { ChessComMoveClass } from './moveNotation.ts';
import { formatChessComScore } from './moveNotation.ts';

export interface MoveCommentaryResult {
  classification: ChessComMoveClass | null;
  headline: string;
  description: string;
  evalLabel: string | null;
}

const PIECE_NAMES: Record<PieceSymbol, string> = {
  p: 'pawn',
  n: 'knight',
  b: 'bishop',
  r: 'rook',
  q: 'queen',
  k: 'king',
};

const PIECE_VALUES: Record<PieceSymbol, number> = {
  p: 1,
  n: 3,
  b: 3,
  r: 5,
  q: 9,
  k: 100,
};

const OPENING_FIRST_MOVE_TIPS: Record<string, string> = {
  'e4': "Starting with the king's pawn claims central space and opens diagonals for your queen and bishop.",
  'd4': "Starting with the queen's pawn is just as strong as the king's pawn and builds a solid center.",
  'c4': 'The English Opening fights for the d5 square from the flank and keeps your center flexible.',
  'Nf3': 'The Réti Opening develops a knight toward the center while delaying your pawn commitments.',
  'g3': 'Prepares to fianchetto your light-squared bishop onto the long h1–a8 diagonal.',
  'b3': 'Prepares a flexible queenside fianchetto aiming straight at the center and kingside.',
  'f4': "Bird's Opening stakes an aggressive claim on e5 right away, though it slightly opens your king.",
};

const OPENING_REPLY_TIPS: Record<string, string> = {
  '1. e4 e5': 'Black mirrors the center immediately, fighting for d4 and opening lines for both bishops.',
  '1. e4 c5': 'The Sicilian Defense fights asymmetrically for d4 and aims for rich counterplay.',
  '1. e4 e6': 'The French Defense builds a rock-solid pawn chain and plans to strike the center with d5.',
  '1. e4 c6': 'The Caro-Kann Defense supports a quick d5 push while keeping the light-squared bishop free.',
  '1. e4 d5': 'The Scandinavian Defense immediately challenges the e4 pawn and opens the center.',
  '1. e4 d6': 'The Pirc setup stays flexible and prepares to pressure the center from the flanks.',
  '1. e4 Nf6': "Alekhine's Defense provokes your center pawns forward so Black can target them later.",
  '1. d4 d5': 'Black stakes an equal claim in the center and stops White from marching e4 freely.',
  '1. d4 Nf6': 'A flexible Indian defense that develops quickly while controlling the crucial e4 square.',
  '1. d4 e6': 'Prepares either d5 or a kingside setup while opening a diagonal for the dark-squared bishop.',
  '1. d4 f5': 'The Dutch Defense fights actively for e4 right from move one.',
  '1. c4 e5': 'Black takes central space immediately with a reversed Sicilian structure.',
  '1. c4 Nf6': 'Develops flexibly and keeps options open for d5 or a fianchetto setup.',
};

const CENTER_SQUARES = new Set(['d4', 'e4', 'd5', 'e5', 'c4', 'c5']);

const CLASS_HEADLINE_SUFFIX: Record<ChessComMoveClass, string> = {
  brilliant: 'is brilliant!!',
  great: 'is a great move!',
  book: 'is a book move',
  best: 'is the best move',
  excellent: 'is excellent',
  good: 'is a good move',
  inaccuracy: 'is an inaccuracy',
  mistake: 'is a mistake',
  miss: 'is a miss',
  blunder: 'is a blunder',
};

function cleanOpeningName(name?: string): string {
  if (!name) return '';
  return name.replace(/\s+/g, ' ').trim();
}

function isFileOpen(chess: Chess, fileChar: string): boolean {
  const board = chess.board();
  const fileIdx = fileChar.charCodeAt(0) - 97;
  if (fileIdx < 0 || fileIdx > 7) return false;
  for (let r = 0; r < 8; r++) {
    const piece = board[r][fileIdx];
    if (piece && piece.type === 'p') return false;
  }
  return true;
}

function countMaterial(chess: Chess): number {
  let total = 0;
  for (const row of chess.board()) {
    for (const p of row) {
      if (!p || p.type === 'k' || p.type === 'p') continue;
      total += PIECE_VALUES[p.type];
    }
  }
  return total;
}

function isPieceLikelyHanging(chessAfter: Chess, targetSquare: Square, moverColor: PlayerColor): {
  hanging: boolean;
  attackerName?: string;
} {
  const piece = chessAfter.get(targetSquare);
  if (!piece || piece.type === 'k') return { hanging: false };
  const oppColor = moverColor === 'white' ? 'b' : 'w';
  const ownColor = moverColor === 'white' ? 'w' : 'b';
  const attackers = chessAfter.attackers(targetSquare, oppColor);
  if (attackers.length === 0) return { hanging: false };

  const defenders = chessAfter.attackers(targetSquare, ownColor);
  let minAttackerVal = Infinity;
  let minAttackerPiece: PieceSymbol = 'p';
  for (const sq of attackers) {
    const a = chessAfter.get(sq);
    if (!a) continue;
    const v = PIECE_VALUES[a.type];
    if (v < minAttackerVal) {
      minAttackerVal = v;
      minAttackerPiece = a.type;
    }
  }

  // Obviously hanging if undefended or attacked by a strictly lower-value piece
  if (defenders.length === 0 || minAttackerVal < PIECE_VALUES[piece.type]) {
    return { hanging: true, attackerName: PIECE_NAMES[minAttackerPiece] };
  }
  return { hanging: false };
}

/**
 * Returns true for early standard opening moves that should be labeled as Book moves
 * when Stockfish agrees the position remains balanced.
 */
export function isBookOpeningMove(params: {
  ply: number;
  san: string;
  prevSan?: string;
  dropCp?: number;
  opening?: string;
}): boolean {
  const { ply, san, prevSan, dropCp = 0 } = params;
  if (dropCp > 45) return false;
  if (ply === 1 && san in OPENING_FIRST_MOVE_TIPS) return true;
  if (ply === 2 && prevSan && `1. ${prevSan} ${san}` in OPENING_REPLY_TIPS) return true;
  if (ply <= 6 && dropCp <= 25) {
    const commonBook = /^(e4|d4|c4|Nf3|Nc3|e5|d5|c5|e6|c6|Nf6|Nc6|Bb5|Bc4|Bf4|Bg5|Be2|Be7|Bb4|Bg4|Bf5|d6|g6|b6|g3|b3|O-O|Nbd7|Nbd2|Bxd5|exd5|dxc5|cxd5)$/;
    return commonBook.test(san);
  }
  return false;
}

function describeConcreteAction(params: {
  san: string;
  from: string;
  to: string;
  color: PlayerColor;
  moveNumber: number;
  ply: number;
  prevSan?: string;
  prevTo?: string;
  fenBefore: string;
  fenAfter: string;
  opening?: string;
}): {
  actionSentence: string;
  isCheckmate: boolean;
  isDraw: boolean;
  isHanging: boolean;
  pieceName: string;
  attackerName?: string;
} {
  const {
    san,
    from,
    to,
    color,
    moveNumber,
    ply,
    prevSan,
    prevTo,
    fenBefore,
    fenAfter,
    opening,
  } = params;

  const before = new Chess(fenBefore);
  const after = new Chess(fenAfter);
  const movedPiece = before.get(from as Square);
  const capturedPiece = before.get(to as Square);
  const pieceType: PieceSymbol = movedPiece?.type ?? 'p';
  const pieceName = PIECE_NAMES[pieceType];
  const isCapture = san.includes('x') || Boolean(capturedPiece);
  const isEnPassant = pieceType === 'p' && isCapture && !capturedPiece;
  const capturedName = isEnPassant
    ? 'pawn'
    : capturedPiece
      ? PIECE_NAMES[capturedPiece.type]
      : 'piece';
  const isRecapture = isCapture && Boolean(prevTo && prevTo === to);
  const isCheckmate = after.isCheckmate();
  const isDraw = after.isGameOver() && !isCheckmate;
  const isCheck = !isCheckmate && (after.isCheck() || san.includes('+'));
  const isPromotion = san.includes('=');
  const isCastleKingside = san.startsWith('O-O') && !san.startsWith('O-O-O');
  const isCastleQueenside = san.startsWith('O-O-O');
  const hangCheck = isPieceLikelyHanging(after, to as Square, color);
  const totalMaterial = countMaterial(before);
  const isEndgame = totalMaterial <= 26 || moveNumber >= 32;

  if (isCheckmate) {
    return {
      actionSentence: `Checkmate! ${san} ends the game immediately.`,
      isCheckmate: true,
      isDraw: false,
      isHanging: false,
      pieceName,
    };
  }
  if (isDraw) {
    const reason = after.isStalemate()
      ? 'stalemate'
      : after.isThreefoldRepetition()
        ? 'threefold repetition'
        : after.isInsufficientMaterial()
          ? 'insufficient material'
          : after.isDrawByFiftyMoves()
            ? 'fifty-move rule'
            : 'draw';
    return {
      actionSentence: `This move ends the game in a ${reason}.`,
      isCheckmate: false,
      isDraw: true,
      isHanging: false,
      pieceName,
    };
  }

  // Opening first-move exact coaching copy
  if (ply === 1 && OPENING_FIRST_MOVE_TIPS[san]) {
    return {
      actionSentence: OPENING_FIRST_MOVE_TIPS[san],
      isCheckmate: false,
      isDraw: false,
      isHanging: false,
      pieceName,
    };
  }
  if (ply === 2 && prevSan && OPENING_REPLY_TIPS[`1. ${prevSan} ${san}`]) {
    return {
      actionSentence: OPENING_REPLY_TIPS[`1. ${prevSan} ${san}`],
      isCheckmate: false,
      isDraw: false,
      isHanging: false,
      pieceName,
    };
  }

  if (isPromotion) {
    const promo = san.split('=')[1]?.[0];
    const promoName =
      promo === 'Q'
        ? 'queen'
        : promo === 'R'
          ? 'rook'
          : promo === 'B'
            ? 'bishop'
            : promo === 'N'
              ? 'knight'
              : 'piece';
    return {
      actionSentence: `Promotes the pawn into a ${promoName}${isCheck ? ' with check' : ''}.`,
      isCheckmate: false,
      isDraw: false,
      isHanging: hangCheck.hanging,
      pieceName,
      attackerName: hangCheck.attackerName,
    };
  }

  if (isCastleKingside) {
    return {
      actionSentence: 'Castles kingside to tuck the king away safely and activate the rook.',
      isCheckmate: false,
      isDraw: false,
      isHanging: false,
      pieceName,
    };
  }
  if (isCastleQueenside) {
    return {
      actionSentence: 'Castles queenside, protecting the king and bringing the rook straight to the d-file.',
      isCheckmate: false,
      isDraw: false,
      isHanging: false,
      pieceName,
    };
  }

  if (isRecapture) {
    return {
      actionSentence: `Recaptures the ${capturedName} on ${to}${isCheck ? ' with check' : ''} to keep the material balance.`,
      isCheckmate: false,
      isDraw: false,
      isHanging: hangCheck.hanging,
      pieceName,
      attackerName: hangCheck.attackerName,
    };
  }

  if (isCapture) {
    const gainNote = isCheck ? ' with check' : '';
    return {
      actionSentence: `Captures the ${capturedName} on ${to}${gainNote}.`,
      isCheckmate: false,
      isDraw: false,
      isHanging: hangCheck.hanging,
      pieceName,
      attackerName: hangCheck.attackerName,
    };
  }

  if (isCheck) {
    return {
      actionSentence: `Brings the ${pieceName} to ${to} with check, forcing an immediate answer.`,
      isCheckmate: false,
      isDraw: false,
      isHanging: hangCheck.hanging,
      pieceName,
      attackerName: hangCheck.attackerName,
    };
  }

  const fromRank = Number(from[1]);
  const isBackRank = (color === 'white' && fromRank === 1) || (color === 'black' && fromRank === 8);

  if (pieceType === 'p' && CENTER_SQUARES.has(to) && moveNumber <= 10) {
    const openClean = cleanOpeningName(opening);
    return {
      actionSentence: openClean
        ? `Claims space in the center following ${openClean} principles.`
        : `Pushes into the center to gain space and open lines for your pieces.`,
      isCheckmate: false,
      isDraw: false,
      isHanging: hangCheck.hanging,
      pieceName,
      attackerName: hangCheck.attackerName,
    };
  }

  if ((pieceType === 'n' || pieceType === 'b') && isBackRank && moveNumber <= 12) {
    return {
      actionSentence: `Develops the ${pieceName} to ${to}, fighting for key central squares.`,
      isCheckmate: false,
      isDraw: false,
      isHanging: hangCheck.hanging,
      pieceName,
      attackerName: hangCheck.attackerName,
    };
  }

  if (pieceType === 'r' && isFileOpen(before, to[0])) {
    return {
      actionSentence: `Slides the rook onto the open ${to[0]}-file to control key squares and pressure the position.`,
      isCheckmate: false,
      isDraw: false,
      isHanging: hangCheck.hanging,
      pieceName,
      attackerName: hangCheck.attackerName,
    };
  }

  if (pieceType === 'k' && isEndgame) {
    return {
      actionSentence: `Activates the king in the endgame toward ${to} to support pawns and stop counterplay.`,
      isCheckmate: false,
      isDraw: false,
      isHanging: hangCheck.hanging,
      pieceName,
      attackerName: hangCheck.attackerName,
    };
  }

  if (pieceType === 'p' && (to[1] === '7' || to[1] === '2' || to[1] === '6' || to[1] === '3') && isEndgame) {
    return {
      actionSentence: `Advances the pawn to ${to} to gain space and create pressure in the endgame.`,
      isCheckmate: false,
      isDraw: false,
      isHanging: hangCheck.hanging,
      pieceName,
      attackerName: hangCheck.attackerName,
    };
  }

  if (pieceType === 'p' && moveNumber <= 10) {
    return {
      actionSentence: `Prepares piece development and shapes your pawn structure on the ${
        to[0] <= 'c' ? 'queenside' : to[0] >= 'f' ? 'kingside' : 'center'
      }.`,
      isCheckmate: false,
      isDraw: false,
      isHanging: hangCheck.hanging,
      pieceName,
      attackerName: hangCheck.attackerName,
    };
  }

  return {
    actionSentence: `Repositions the ${pieceName} from ${from} to ${to} to improve piece coordination.`,
    isCheckmate: false,
    isDraw: false,
    isHanging: hangCheck.hanging,
    pieceName,
    attackerName: hangCheck.attackerName,
  };
}

/**
 * Generates an instant, grounded, Chess.com-style headline & 1–2 sentence commentary
 * for any move in the game using real chess.js board facts and Stockfish evaluations.
 */
export function buildMoveCommentary(params: {
  san: string;
  moveNumber: number;
  ply: number;
  color: PlayerColor;
  from: string;
  to: string;
  prevSan?: string;
  prevTo?: string;
  fenBefore: string;
  fenAfter: string;
  opening?: string;
  classification: ChessComMoveClass | null;
  dropCp?: number;
  beforeEval?: PositionEvalEntry | null;
  afterEval?: PositionEvalEntry | null;
  bestMoveSan?: string | null;
}): MoveCommentaryResult {
  const {
    san,
    ply,
    color,
    moveNumber,
    from,
    to,
    prevSan,
    prevTo,
    fenBefore,
    fenAfter,
    opening,
    classification,
    dropCp = 0,
    beforeEval,
    afterEval,
    bestMoveSan,
  } = params;

  const evalLabel = afterEval ? formatChessComScore(afterEval) : null;
  // describeConcreteAction constructs Chess instances from raw FENs and
  // can throw on a malformed FEN; never let commentary crash the review.
  let facts: ReturnType<typeof describeConcreteAction>;
  try {
    facts = describeConcreteAction({
      san,
      from,
      to,
      color,
      moveNumber,
      ply,
      prevSan,
      prevTo,
      fenBefore,
      fenAfter,
      opening,
    });
  } catch {
    facts = {
      actionSentence: `Plays ${san}.`,
      isCheckmate: false,
      isDraw: false,
      isHanging: false,
      pieceName: 'piece',
    };
  }

  if (facts.isCheckmate) {
    return {
      classification: 'best',
      headline: `${san} delivers checkmate`,
      description: facts.actionSentence,
      evalLabel: '#',
    };
  }

  if (!classification) {
    return {
      classification: null,
      headline: `${color === 'white' ? `${moveNumber}.` : `${moveNumber}...`} ${san}`,
      description: `${facts.actionSentence} Score this game to see exact Stockfish feedback.`,
      evalLabel,
    };
  }

  const headline = `${san} ${CLASS_HEADLINE_SUFFIX[classification]}`;
  const bestAlternative =
    bestMoveSan && bestMoveSan !== san ? bestMoveSan : beforeEval?.bestMoveSan && beforeEval.bestMoveSan !== san ? beforeEval.bestMoveSan : null;
  const dropPawns = (dropCp / 100).toFixed(1);

  if (classification === 'book') {
    const openClean = cleanOpeningName(opening);
    const tail =
      ply > 2 && openClean && !facts.actionSentence.toLowerCase().includes(openClean.toLowerCase())
        ? ` Theory move in the ${openClean}.`
        : '';
    return {
      classification: 'book',
      headline,
      description: `${facts.actionSentence}${tail}`,
      evalLabel,
    };
  }

  if (classification === 'brilliant') {
    return {
      classification: 'brilliant',
      headline,
      description: `What a sacrifice! ${facts.actionSentence} Giving up material here creates winning tactical pressure.`,
      evalLabel,
    };
  }

  if (classification === 'great') {
    return {
      classification: 'great',
      headline,
      description: `Spot-on calculation! ${facts.actionSentence} Finds the critical move in a sharp position.`,
      evalLabel,
    };
  }

  if (classification === 'best') {
    return {
      classification: 'best',
      headline,
      description: facts.actionSentence,
      evalLabel,
    };
  }

  if (classification === 'excellent') {
    return {
      classification: 'excellent',
      headline,
      description: bestAlternative
        ? `${facts.actionSentence} Almost as strong as ${bestAlternative}.`
        : facts.actionSentence,
      evalLabel,
    };
  }

  if (classification === 'good') {
    return {
      classification: 'good',
      headline,
      description: bestAlternative
        ? `${facts.actionSentence} ${bestAlternative} was slightly more accurate.`
        : facts.actionSentence,
      evalLabel,
    };
  }

  if (classification === 'inaccuracy') {
    return {
      classification: 'inaccuracy',
      headline,
      description: bestAlternative
        ? `This gives away a small edge (−${dropPawns}). ${bestAlternative} was stronger.`
        : `This gives away a small edge (−${dropPawns}). ${facts.actionSentence}`,
      evalLabel,
    };
  }

  if (classification === 'mistake') {
    const hangHint = facts.isHanging
      ? ` The ${facts.pieceName} on ${to} can be targeted by a ${facts.attackerName ?? 'piece'}.`
      : '';
    return {
      classification: 'mistake',
      headline,
      description: bestAlternative
        ? `This drops the evaluation by ${dropPawns} pawns.${hangHint} ${bestAlternative} kept the position much safer.`
        : `This drops the evaluation by ${dropPawns} pawns.${hangHint}`,
      evalLabel,
    };
  }

  if (classification === 'miss') {
    return {
      classification: 'miss',
      headline,
      description: bestAlternative
        ? `A winning chance slipped away here (−${dropPawns}). Playing ${bestAlternative} kept the decisive advantage.`
        : `A winning chance slipped away here (−${dropPawns}).`,
      evalLabel,
    };
  }

  // Blunder
  const mateAgainst =
    afterEval?.mateWhite !== null &&
    afterEval?.mateWhite !== undefined &&
    ((color === 'white' && afterEval.mateWhite < 0) ||
      (color === 'black' && afterEval.mateWhite > 0));
  if (mateAgainst) {
    return {
      classification: 'blunder',
      headline,
      description: bestAlternative
        ? `This allows a forced checkmate! ${bestAlternative} was needed to stay in the game.`
        : 'This allows a forced checkmate!',
      evalLabel,
    };
  }

  const hangNote = facts.isHanging
    ? ` It leaves the ${facts.pieceName} vulnerable on ${to}.`
    : '';
  return {
    classification: 'blunder',
    headline,
    description: bestAlternative
      ? `A big swing of ${dropPawns} pawns.${hangNote} ${bestAlternative} was the much stronger move.`
      : `A big swing of ${dropPawns} pawns.${hangNote}`,
    evalLabel,
  };
}

/**
 * Upgrades an engine-best move to Brilliant (!!) when it genuinely sacrifices a minor/major piece
 * while preserving >= -0.50, or Great (!) when it is the sharp best move punishing an opponent's error.
 */
export function detectBrilliantOrGreat(params: {
  ply: number;
  to: string;
  san: string;
  color: PlayerColor;
  fenBefore: string;
  fenAfter: string;
  beforeEval: PositionEvalEntry;
  afterEval: PositionEvalEntry;
  prevOpponentDropCp?: number;
}): 'brilliant' | 'great' | 'best' {
  const {
    ply,
    to,
    san,
    color,
    fenBefore,
    fenAfter,
    beforeEval,
    afterEval,
    prevOpponentDropCp = 0,
  } = params;
  if (ply <= 6) return 'best';

  const isWhite = color === 'white';
  const beforeMoverCp = isWhite ? beforeEval.scoreWhiteCp : -beforeEval.scoreWhiteCp;
  const afterMoverCp = isWhite ? afterEval.scoreWhiteCp : -afterEval.scoreWhiteCp;

  // Don't award Brilliant in completely lost or already +8.00 blowout positions
  if (afterMoverCp >= -50 && beforeMoverCp < 700 && !san.includes('=')) {
    try {
      const beforeChess = new Chess(fenBefore);
      const afterChess = new Chess(fenAfter);
      const captured = beforeChess.get(to as Square);
      const movedAfter = afterChess.get(to as Square);

      if (movedAfter && movedAfter.type !== 'p' && movedAfter.type !== 'k') {
        const oppCode = isWhite ? 'b' : 'w';
        const ownCode = isWhite ? 'w' : 'b';
        // attackers() is pin-blind: it lists pieces whose movement reaches
        // the square, including pinned pieces that cannot legally capture
        // and a king "attacking" a defended piece. Only count attackers
        // that can actually take the piece — simulate the capture on a
        // clone, which chess.js rejects when it would leave the king in
        // check. (Verified: a pawn pinned to its king by a rook still shows
        // up in attackers() but its capture is illegal.)
        const legalAttackers: Square[] = [];
        for (const sq of afterChess.attackers(to as Square, oppCode)) {
          try {
            const trial = new Chess(fenAfter);
            const moved = trial.move({ from: sq, to: to as Square });
            if (moved) legalAttackers.push(sq);
          } catch {
            // Illegal capture (pinned attacker, king into a defended square)
          }
        }
        if (legalAttackers.length > 0) {
          const defenders = afterChess.attackers(to as Square, ownCode);
          const capturedVal = captured ? PIECE_VALUES[captured.type] : 0;
          const movedVal = PIECE_VALUES[movedAfter.type];
          let lowestAttackerVal = Infinity;
          for (const sq of legalAttackers) {
            const p = afterChess.get(sq);
            if (p && PIECE_VALUES[p.type] < lowestAttackerVal) {
              lowestAttackerVal = PIECE_VALUES[p.type];
            }
          }
          // True material sacrifice: the piece is offered for >= 2 points
          // less than its own value, and the opponent can actually win it
          // — either it is undefended, or the cheapest legal attacker is
          // worth less than the piece (so even after a recapture the mover
          // is down material). A defended piece attacked only by a more
          // valuable piece is not a sacrifice: the capture loses material.
          // Note this is a single-exchange approximation, not a full
          // static exchange evaluation: deeper recapture sequences are
          // not modelled.
          const isSacrifice =
            (defenders.length === 0 && movedVal - capturedVal >= 2) ||
            (lowestAttackerVal < movedVal && movedVal - capturedVal >= 2);
          // Checks are eligible: a sound checking sacrifice is brilliant
          // too (the old code excluded every checking move).
          if (isSacrifice) {
            return 'brilliant';
          }
        }
      }
    } catch {
      // Ignore chess.js parse edge cases
    }
  }

  // Great (!): punished opponent's immediate mistake/blunder with the exact top move.
  // The >=130cp swing already marks the critical moment, so there is no
  // absolute-eval ("blowout") guard: in a position that is already winning,
  // the exact reply can still be the only move that keeps the win — in the
  // TalleresCBA game 47.Nf7+ (after 46...Rd6, +13.86) is that move, and the
  // old beforeMoverCp < 700 guard excluded it, leaving Great 0. A true
  // "only move" check needs multi-PV and is a follow-up.
  if (prevOpponentDropCp >= 130 && afterMoverCp >= -60) {
    return 'great';
  }

  return 'best';
}
