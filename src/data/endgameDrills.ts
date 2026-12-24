export type EndgameCategory = 'checkmates' | 'pawn' | 'rook';
export type EndgameGoal = 'mate' | 'win' | 'draw';

export interface EndgameDrill {
  id: string;
  title: string;
  category: EndgameCategory;
  goal: EndgameGoal;
  side: 'white' | 'black';
  difficulty: 'Core' | 'Essential' | '1500+';
  fen: string;
  prompt: string;
  keyConcept: string;
  /** Number of player moves required to count a 'draw' drill as held */
  targetMoves?: number;
}

export const ENDGAME_CATEGORY_LABELS: Record<EndgameCategory, string> = {
  checkmates: 'Checkmates',
  pawn: 'Pawn endings',
  rook: 'Rook endings',
};

/**
 * Curated 1100 -> 1500+ endgame & mating drills.
 * Every position is playable interactively against Stockfish in Train -> Endgames.
 */
export const ENDGAME_DRILLS: EndgameDrill[] = [
  {
    id: 'mate_ladder',
    title: 'Ladder mate (2 Rooks)',
    category: 'checkmates',
    goal: 'mate',
    side: 'white',
    difficulty: 'Core',
    fen: '4k3/8/8/8/8/8/1R6/R3K3 w - - 0 1',
    prompt: 'Deliver checkmate by rolling the two rooks up the board.',
    keyConcept: 'Keep the rooks on separate files or ranks so one cuts off the king while the other checks. Watch out for stalemate and keep your rooks safe from the enemy king.',
  },
  {
    id: 'mate_kq_vs_k',
    title: 'Queen & King mate',
    category: 'checkmates',
    goal: 'mate',
    side: 'white',
    difficulty: 'Core',
    fen: '8/8/8/4k3/8/8/8/3QK3 w - - 0 1',
    prompt: 'Force the black king to the edge and checkmate.',
    keyConcept: 'Box the king in a knight’s distance away with the queen, bring your own king close, then deliver mate on the edge. Always leave the enemy king at least one escape square until mate.',
  },
  {
    id: 'mate_kr_vs_k',
    title: 'Rook & King mate',
    category: 'checkmates',
    goal: 'mate',
    side: 'white',
    difficulty: 'Core',
    fen: '8/8/8/3k4/8/8/4K3/R7 w - - 0 1',
    prompt: 'Checkmate the black king using your rook and king.',
    keyConcept: 'Use the rook to shrink the box and wait for opposition (kings facing each other with one square between) before pushing the enemy king back with a check.',
  },
  {
    id: 'mate_back_rank',
    title: 'Back-rank mate pattern',
    category: 'checkmates',
    goal: 'mate',
    side: 'white',
    difficulty: 'Core',
    fen: '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1',
    prompt: 'Checkmate in 1 move on the weak back rank.',
    keyConcept: 'When the king is trapped behind its own three pawns with no escape square ("luft"), a rook or queen reaching the back rank is instant checkmate.',
  },
  {
    id: 'mate_arabian',
    title: 'Arabian mate (Rook + Knight)',
    category: 'checkmates',
    goal: 'mate',
    side: 'white',
    difficulty: 'Essential',
    fen: '7k/R7/5N2/8/8/8/8/6K1 w - - 0 1',
    prompt: 'Find the checkmate in 1 with the rook and knight.',
    keyConcept: 'The knight covers both escape squares AND defends the rook at the same time — a classic mating pattern to spot in the middlegame and endgame.',
  },
  {
    id: 'mate_queen_defended',
    title: 'Queen mate, king covers the escapes',
    category: 'checkmates',
    goal: 'mate',
    side: 'white',
    difficulty: 'Core',
    fen: '6k1/8/6K1/8/8/8/8/3Q4 w - - 0 1',
    prompt: 'Deliver checkmate in 1 move — your king already covers the escape squares.',
    keyConcept: 'Qd8# works not because the queen is defended — Kg6 does not attack d8 — but because the queen covers f8 and h8 along the back rank while your king on g6 covers f7, g7 and h7. The king is the escape-square cover, not the queen’s bodyguard.',
  },
  {
    id: 'pawn_opposition_win',
    title: 'Key squares & opposition (Win)',
    category: 'pawn',
    goal: 'win',
    side: 'white',
    difficulty: 'Essential',
    fen: '4k3/8/4K3/4P3/8/8/8/8 w - - 0 1',
    prompt: 'Convert this winning King + Pawn endgame by promoting the pawn.',
    keyConcept: 'With your king on the 6th rank directly in front of the pawn, outflank Black (Kd6) and escort the pawn to promotion.',
  },
  {
    id: 'pawn_key_square_entry',
    title: 'King leads the pawn (Win)',
    category: 'pawn',
    goal: 'win',
    side: 'white',
    difficulty: 'Essential',
    fen: '8/4k3/8/8/8/4K3/4P3/8 w - - 0 1',
    prompt: 'Keep your king in front of the pawn and seize the key squares to win.',
    keyConcept: 'Put your king in front of your pawn to seize the key squares two ranks ahead of it. Never blindly push the pawn first if it lets the enemy king step into opposition.',
  },
  {
    id: 'pawn_opposition_draw',
    title: 'Hold the opposition (Draw)',
    category: 'pawn',
    goal: 'draw',
    side: 'black',
    difficulty: 'Essential',
    fen: '4k3/8/8/4P3/4K3/8/8/8 b - - 0 1',
    prompt: 'Hold the draw against White’s passed e-pawn for 8 moves.',
    keyConcept: 'Step directly in front of the white king (taking opposition) whenever possible, and retreat straight back along the e-file when forced — never step sideways prematurely.',
    targetMoves: 8,
  },
  {
    id: 'pawn_rule_of_square',
    title: 'Stop the passed pawn (Rule of the Square)',
    category: 'pawn',
    goal: 'draw',
    side: 'black',
    difficulty: 'Essential',
    fen: '8/8/8/7P/3k4/8/8/7K b - - 0 1',
    prompt: 'Sprint into the pawn’s square to catch White’s passed h-pawn before it queens.',
    keyConcept: 'From h5 the pawn needs 3 moves to queen, so its square is e5–h5–h8–e8. Stepping into it with 1... Ke5 (then Kf6 and Kg7) catches the pawn just in time!',
    targetMoves: 6,
  },
  {
    id: 'rook_lucena',
    title: 'Lucena position (Build a bridge)',
    category: 'rook',
    goal: 'win',
    side: 'white',
    difficulty: '1500+',
    fen: '4K3/4P1k1/8/8/8/8/r7/5R2 w - - 0 1',
    prompt: 'Promote the e-pawn by shielding your king from rook checks.',
    keyConcept: 'Lift your rook to the 4th rank (Rf4) so after your king walks out along the e/d-file, the rook can slide across to block Black’s checks ("building a bridge").',
  },
  {
    id: 'rook_philidor',
    title: 'Philidor defense (Draw)',
    category: 'rook',
    goal: 'draw',
    side: 'black',
    difficulty: '1500+',
    fen: '4k3/8/r7/4PK2/8/8/8/4R3 b - - 0 1',
    prompt: 'Hold the draw against White’s rook + e-pawn for 8 moves.',
    keyConcept: 'Keep your rook on the 6th rank to stop the white king from crossing over. Once White pushes e6, drop your rook to the 1st rank and check from behind.',
    targetMoves: 8,
  },
];
