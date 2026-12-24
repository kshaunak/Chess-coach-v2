export interface OpeningPlanCard {
  id: string;
  label: string;
  corePlan: string;
  keySquares: string;
  pawnBreaks: string;
  trapToAvoid: string;
  ecoPrefixes?: string[];
  keywords: string[];
}

const OPENING_PLAN_CARDS: OpeningPlanCard[] = [
  {
    id: 'italian',
    label: 'Italian Game',
    corePlan: 'Develop smoothly, castle early, and fight for the center before launching a kingside attack.',
    keySquares: 'c4, f7, d5, e5',
    pawnBreaks: 'c3 + d4 (White) or d5 (Black)',
    trapToAvoid: 'Watch out for Ng5/Nxf7 forks or pinning moves before castling.',
    ecoPrefixes: ['C50', 'C51', 'C52', 'C53', 'C54'],
    keywords: ['italian', 'giuoco piano', 'two knights', 'evans gambit'],
  },
  {
    id: 'ruy_lopez',
    label: 'Ruy Lopez (Spanish)',
    corePlan: 'Put long-term pressure on the e5 pawn and build a strong pawn center with c3 and d4.',
    keySquares: 'e4, e5, d4, f5',
    pawnBreaks: 'd4 (White) or d5 / f5 (Black)',
    trapToAvoid: 'Do not win the e5 pawn prematurely without checking for Noah’s Ark traps or Qa5 forks.',
    ecoPrefixes: ['C6', 'C7', 'C8', 'C9'],
    keywords: ['ruy lopez', 'spanish'],
  },
  {
    id: 'scotch',
    label: 'Scotch Game',
    corePlan: 'Open the center immediately with d4 and capitalize on active piece development.',
    keySquares: 'd4, e5, f7, c4',
    pawnBreaks: 'e5 (White) or d5 / c6 (Black)',
    trapToAvoid: 'Don’t leave the d4 knight loose to checks like Bb4+ or Qh4.',
    ecoPrefixes: ['C44', 'C45'],
    keywords: ['scotch'],
  },
  {
    id: 'vienna',
    label: 'Vienna Game',
    corePlan: 'Guard e4 firmly with Nc3 and prepare a sharp f4 pawn break for kingside initiative.',
    keySquares: 'f4, e5, c4, d5',
    pawnBreaks: 'f4 (White) or d5 (Black)',
    trapToAvoid: 'Check tactical ...d5 counter-strikes before throwing the f-pawn forward.',
    ecoPrefixes: ['C25', 'C26', 'C27', 'C28', 'C29'],
    keywords: ['vienna'],
  },
  {
    id: 'london',
    label: 'London System',
    corePlan: 'Build a solid pyramid (d4–e3–c3) and plant the knight on e5 supported by Bf4.',
    keySquares: 'e5, f4, d4, c5',
    pawnBreaks: 'c4 / e4 (White) or c5 / e5 (Black)',
    trapToAvoid: 'Don’t autopilot ...Bd6 or Bg3 — watch for ...Qb6 hitting b2.',
    ecoPrefixes: ['D02'],
    keywords: ['london'],
  },
  {
    id: 'queens_gambit',
    label: "Queen's Gambit",
    corePlan: 'Contest the center with c4 and develop pieces actively while keeping central tension.',
    keySquares: 'd5, c5, e4, c4',
    pawnBreaks: 'e4 (White) or c5 / e5 (Black)',
    trapToAvoid: 'Never hold onto the gambited c4 pawn recklessly at the cost of development.',
    ecoPrefixes: ['D06', 'D07', 'D08', 'D09', 'D1', 'D2', 'D3', 'D4', 'D5', 'D6'],
    keywords: ["queen's gambit", 'queens gambit', 'slav', 'albin', 'chigorin', 'tarrasch'],
  },
  {
    id: 'sicilian',
    label: 'Sicilian Defense',
    corePlan: 'Create an unbalanced fight with the half-open c-file for Black and central attacking play for White.',
    keySquares: 'd5, c5, d4, c4',
    pawnBreaks: 'd4 / f4 (White) or d5 / b5 (Black)',
    trapToAvoid: 'Avoid delaying castling when lines open along the e- or f-file.',
    ecoPrefixes: ['B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9'],
    keywords: ['sicilian', 'najdorf', 'dragon', 'alapin', 'smith-morra', 'closed sicilian'],
  },
  {
    id: 'french',
    label: 'French Defense',
    corePlan: 'Challenge White’s pawn chain at its base (d4) while freeing Black’s light-squared bishop.',
    keySquares: 'd4, e5, c5, f6',
    pawnBreaks: 'f4 / f5 (White) or c5 / f6 (Black)',
    trapToAvoid: 'Watch for Greek Gift sacrifices (Bxh7+) after castling when e5 is fixed.',
    ecoPrefixes: ['C0', 'C1'],
    keywords: ['french'],
  },
  {
    id: 'caro_kann',
    label: 'Caro-Kann Defense',
    corePlan: 'Develop the light-squared bishop outside the pawn chain, then strike solidly at the center.',
    keySquares: 'd5, e4, c5, f5',
    pawnBreaks: 'c4 / h5 (White) or c5 / e5 (Black)',
    trapToAvoid: 'Check traps against an exposed bishop on f5 or g4 (e.g., h4–h5).',
    ecoPrefixes: ['B1'],
    keywords: ['caro-kann', 'caro kann'],
  },
  {
    id: 'scandinavian',
    label: 'Scandinavian Defense',
    corePlan: 'Immediately remove White’s e4 pawn, tuck the queen safely away, and build a solid structure.',
    keySquares: 'd5, a5, d6, c6',
    pawnBreaks: 'd5 / c4 (White) or c5 / e5 (Black)',
    trapToAvoid: 'Don’t waste tempos chasing pawns with the queen — castle and finish development.',
    ecoPrefixes: ['B01'],
    keywords: ['scandinavian', 'center counter'],
  },
  {
    id: 'kings_indian',
    label: "King's Indian Defense",
    corePlan: 'Let White claim space first, then counterattack the center and kingside after castling.',
    keySquares: 'g7, e5, c5, f5',
    pawnBreaks: 'c5 / b5 (White) or e5 / f5 / c5 (Black)',
    trapToAvoid: 'Always act quickly with ...e5 or ...c5 before White locks down the queenside.',
    ecoPrefixes: ['E6', 'E7', 'E8', 'E9'],
    keywords: ["king's indian", 'kings indian', 'grünfeld', 'grunfeld'],
  },
  {
    id: 'pirc_modern',
    label: 'Pirc / Modern Defense',
    corePlan: 'Fianchetto the dark-squared bishop and undermine White’s broad center with timely breaks.',
    keySquares: 'g7, d4, e4, c5',
    pawnBreaks: 'e5 / f5 (White) or c5 / e5 (Black)',
    trapToAvoid: 'Avoid passive shuffling — White’s center pawns will roll you over without counterplay.',
    ecoPrefixes: ['B06', 'B07', 'B08', 'B09'],
    keywords: ['pirc', 'modern defense'],
  },
  {
    id: 'petrov_philidor',
    label: 'Petrov / Philidor Defense',
    corePlan: 'Stay compact and resilient, trade active threats, and equalize before pressing.',
    keySquares: 'e4, e5, d4, f6',
    pawnBreaks: 'd4 (White) or d5 / f5 (Black)',
    trapToAvoid: 'In the Petrov, never blindly mirror ...Nxe4 Qxe2 — retreat or defend e4 tactics.',
    ecoPrefixes: ['C41', 'C42', 'C43'],
    keywords: ['petrov', 'petroff', 'philidor'],
  },
  {
    id: 'english',
    label: 'English Opening',
    corePlan: 'Control d5 from the flank with c4 and the fianchettoed g2 bishop before picking a central break.',
    keySquares: 'd5, c4, g2, b5',
    pawnBreaks: 'd4 / b4 (White) or d5 / e5 (Black)',
    trapToAvoid: 'Keep an eye on Black occupying d4 early when you leave e2 unpushed.',
    ecoPrefixes: ['A1', 'A2', 'A3'],
    keywords: ['english'],
  },
  {
    id: 'four_knights',
    label: 'Four Knights Game',
    corePlan: 'Develop knights symmetrically toward the center, castle cleanly, and break open the center.',
    keySquares: 'e4, e5, d4, d5',
    pawnBreaks: 'd4 (White) or d5 (Black)',
    trapToAvoid: 'In the Halloween or symmetrical lines, double-check knight forks on d5/e4.',
    ecoPrefixes: ['C46', 'C47', 'C48', 'C49'],
    keywords: ['four knights', 'three knights'],
  },
  {
    id: 'kings_gambit',
    label: "King's Gambit",
    corePlan: 'Open the f-file fast, sacrifice for initiative, and swarm the weak f7 square.',
    keySquares: 'f7, f4, e5, d4',
    pawnBreaks: 'd4 / e5 (White) or d5 / exf4 (Black)',
    trapToAvoid: 'Don’t overlook diagonal ...Qh4+ checks hitting your king and rook.',
    ecoPrefixes: ['C3'],
    keywords: ["king's gambit", 'kings gambit'],
  },
  {
    id: 'nimzo_bogo',
    label: 'Nimzo- / Bogo-Indian',
    corePlan: 'Pin or trade White’s queenside knight to control e4 and keep flexible pawn tension.',
    keySquares: 'e4, d5, c3, b4',
    pawnBreaks: 'e4 / f3 (White) or c5 / d5 (Black)',
    trapToAvoid: 'Don’t give up the bishop pair without earning a clear structural target.',
    ecoPrefixes: ['E1', 'E2', 'E3', 'E4', 'E5'],
    keywords: ['nimzo-indian', 'bogo-indian', "queen's indian", 'queens indian'],
  },
  {
    id: 'alekhine',
    label: 'Alekhine Defense',
    corePlan: 'Lure White’s pawns forward with the knight, then chip away at the overextended center.',
    keySquares: 'd5, e4, c6, f6',
    pawnBreaks: 'c4 / e5 (White) or d6 / c5 (Black)',
    trapToAvoid: 'Do not run out of safe squares for your knight when pawns advance.',
    ecoPrefixes: ['B02', 'B03', 'B04', 'B05'],
    keywords: ['alekhine'],
  },
  {
    id: 'ponziani_center',
    label: 'Ponziani / Center / Danish',
    corePlan: 'Challenge the center aggressively with pawn moves and rapid piece activity.',
    keySquares: 'd4, e4, e5, c3',
    pawnBreaks: 'd4 (White) or d5 (Black)',
    trapToAvoid: 'Slow queen recaptures give the defender easy development — prioritize minor pieces.',
    ecoPrefixes: ['C20', 'C21', 'C22', 'C23', 'C24', 'C44'],
    keywords: ['ponziani', 'center game', 'danish', "bishop's opening", 'bishops opening'],
  },
];

export function findOpeningPlan(opening: string, ecoCode = ''): OpeningPlanCard | null {
  const nameLower = opening.toLowerCase();
  const ecoUpper = ecoCode.trim().toUpperCase();

  for (const card of OPENING_PLAN_CARDS) {
    if (card.keywords.some((kw) => nameLower.includes(kw))) {
      return card;
    }
  }

  if (ecoUpper) {
    for (const card of OPENING_PLAN_CARDS) {
      if (card.ecoPrefixes?.some((prefix) => ecoUpper.startsWith(prefix))) {
        return card;
      }
    }
  }

  return null;
}
