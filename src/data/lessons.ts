export interface LessonStep {
  id: string;
  title: string;
  fen: string;
  side: 'white' | 'black';
  prompt: string;
  hint: string;
  solutionSan: string;
  explanation: string;
}

export interface InteractiveLesson {
  id: string;
  title: string;
  level: '1100' | '1200' | '1300' | '1400' | '1500';
  category: string;
  summary: string;
  steps: LessonStep[];
}

export const INTERACTIVE_LESSONS: InteractiveLesson[] = [
  {
    id: 'knight_forks',
    title: 'Knight forks',
    level: '1100',
    category: 'Tactics',
    summary:
      'Jump your knight to a square attacking two valuable targets—especially king and queen or king and rook.',
    steps: [
      {
        id: 'nf_1',
        title: 'Royal fork',
        fen: '3q1k2/8/8/2N5/8/8/8/4K3 w - - 0 1',
        side: 'white',
        prompt: 'White to move. Find the knight check that forks the king and queen.',
        hint: 'Jump your knight to e6 to attack both f8 and d8.',
        solutionSan: 'Ne6+',
        explanation: 'Ne6+ forks the king on f8 and the queen on d8, winning the queen next move.',
      },
      {
        id: 'nf_2',
        title: 'Forking king and rook',
        fen: 'r3k3/8/8/3N4/8/8/8/4K3 w - - 0 1',
        side: 'white',
        prompt: 'White to move. Fork the Black king and rook with your knight.',
        hint: 'Aim for c7, attacking both e8 and a8.',
        solutionSan: 'Nc7+',
        explanation: 'Nc7+ delivers check while attacking the rook on a8.',
      },
    ],
  },
  {
    id: 'absolute_pins',
    title: 'Pins & pressure',
    level: '1100',
    category: 'Tactics',
    summary:
      'Pin an enemy piece against its king so it cannot legally move out of the way.',
    steps: [
      {
        id: 'ap_1',
        title: 'Pin the knight to the king',
        fen: '4k3/8/8/4n3/8/8/8/R5K1 w - - 0 1',
        side: 'white',
        prompt: 'White to move. Pin the Black knight on e5 directly to the king on e8.',
        hint: 'Swing your rook onto the open e-file.',
        solutionSan: 'Re1',
        explanation: 'Re1 pins the knight on e5 to the king on e8 so it cannot escape.',
      },
      {
        id: 'ap_2',
        title: 'Pin the rook on the diagonal',
        fen: '6k1/5r2/B7/8/8/8/8/6K1 w - - 0 1',
        side: 'white',
        prompt: 'White to move. Use the long diagonal to pin the rook on f7 to the king on g8.',
        hint: 'Slide your bishop to c4, aiming straight at f7 and g8.',
        solutionSan: 'Bc4',
        explanation: 'Bc4 pins the Black rook on f7 to the king on g8, winning the exchange or full rook.',
      },
    ],
  },
  {
    id: 'skewers',
    title: 'Skewers',
    level: '1200',
    category: 'Tactics',
    summary:
      'Attack a high-value piece (like the king) so when it moves, you capture what sits behind it.',
    steps: [
      {
        id: 'sk_1',
        title: 'Rook skewer along the 8th rank',
        fen: '4k2r/8/8/8/8/8/8/R5K1 w - - 0 1',
        side: 'white',
        prompt: 'White to move. Check the king and win the rook on h8.',
        hint: 'Swing your rook to the 8th rank with check.',
        solutionSan: 'Ra8+',
        explanation: 'Ra8+ forces the Black king off the 8th rank, leaving the rook on h8 undefended.',
      },
      {
        id: 'sk_2',
        title: 'Bishop skewer on the long diagonal',
        fen: '7q/8/5k2/8/8/8/8/2B3K1 w - - 0 1',
        side: 'white',
        prompt: 'White to move. Check the king and win the queen behind it.',
        hint: 'Move your bishop to b2 to line up f6 and h8.',
        solutionSan: 'Bb2+',
        explanation: 'Bb2+ skewers the Black king on f6 to the queen on h8.',
      },
    ],
  },
  {
    id: 'back_rank_mate',
    title: 'Back-rank mates',
    level: '1100',
    category: 'Checkmates',
    summary:
      'Spot kings trapped behind their own pawns on the 8th rank and deliver instant checkmate.',
    steps: [
      {
        id: 'br_1',
        title: 'Classic corridor mate',
        fen: '6k1/5ppp/8/8/8/8/8/R5K1 w - - 0 1',
        side: 'white',
        prompt: 'White to move. Deliver checkmate in one move.',
        hint: 'Use the open a-file to reach the back rank.',
        solutionSan: 'Ra8#',
        explanation: 'Ra8# traps the Black king behind its own f7, g7, and h7 pawns.',
      },
      {
        id: 'br_2',
        title: 'Capture the lone defender',
        fen: '4r1k1/5ppp/8/8/8/8/8/4R1K1 w - - 0 1',
        side: 'white',
        prompt: 'White to move. Deliver checkmate in one.',
        hint: 'Take the rook on e8 directly.',
        solutionSan: 'Rxe8#',
        explanation: 'Rxe8# removes the lone back-rank defender and delivers checkmate.',
      },
    ],
  },
  {
    id: 'discovered_attacks',
    title: 'Discovered attacks',
    level: '1300',
    category: 'Tactics',
    summary:
      'Move one piece out of the way to unleash an immediate check or threat from the piece behind it.',
    steps: [
      {
        id: 'da_1',
        title: 'Discovered check wins the queen',
        fen: '4k3/8/8/4N3/3q4/8/8/4R2K w - - 0 1',
        side: 'white',
        prompt: 'White to move. Move the knight to give discovered check and attack the queen.',
        hint: 'Jump your knight to c6, unleashing the rook on e1.',
        solutionSan: 'Nc6+',
        explanation: 'Nc6+ uncovers check from Re1 while attacking the queen on d4 at the same time.',
      },
      {
        id: 'da_2',
        title: 'Double check & rook fork',
        fen: 'r3k3/8/4N3/8/8/8/8/4R1K1 w - - 0 1',
        side: 'white',
        prompt: 'White to move. Unleash check and attack the rook on a8.',
        hint: 'Jump the knight to c7 for a devastating double check.',
        solutionSan: 'Nc7+',
        explanation: 'Nc7+ is a double check from both knight and rook, forcing the king to move and dropping a8.',
      },
    ],
  },
  {
    id: 'removing_defender',
    title: 'Removing the defender',
    level: '1300',
    category: 'Tactics',
    summary:
      'Eliminate the key piece guarding a mating square or hanging piece before delivering the blow.',
    steps: [
      {
        id: 'rd_1',
        title: 'Overpower the back rank',
        fen: '3r2k1/5ppp/8/8/8/8/3R4/3R2K1 w - - 0 1',
        side: 'white',
        prompt: 'White to move. Remove the defender and deliver checkmate.',
        hint: 'Capture on d8 with your rook.',
        solutionSan: 'Rxd8#',
        explanation: 'Rxd8# eliminates Black’s only back-rank guard for immediate mate.',
      },
      {
        id: 'rd_2',
        title: 'Break the defense on c8',
        fen: '2r3k1/5ppp/8/8/8/8/2R5/2R3K1 w - - 0 1',
        side: 'white',
        prompt: 'White to move. Clear the rook on c8 to end the game.',
        hint: 'Take the rook on c8 with your leading rook.',
        solutionSan: 'Rxc8#',
        explanation: 'Rxc8# captures the lone defender and delivers instant checkmate.',
      },
    ],
  },
  {
    id: 'king_safety',
    title: 'Attacking f7 & h7',
    level: '1200',
    category: 'Middlegame',
    summary:
      'Focus pieces on the weakest squares near the enemy king before it can organize a defense.',
    steps: [
      {
        id: 'ks_1',
        title: 'Punish the f7 weakness',
        fen: 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 0 1',
        side: 'white',
        prompt: 'White to move. Check the uncastled king on f7 to end the game.',
        hint: 'Your queen and bishop both aim at f7.',
        solutionSan: 'Qxf7#',
        explanation: 'Qxf7# is checkmate because the bishop on c4 protects the queen.',
      },
      {
        id: 'ks_2',
        title: 'Queen and bishop mate on h7',
        fen: '5rk1/5ppp/8/8/8/3B4/7Q/6K1 w - - 0 1',
        side: 'white',
        prompt: 'White to move. Deliver checkmate with your queen and bishop battery on h7.',
        hint: 'Capture on h7 with the queen—your bishop on d3 protects it!',
        solutionSan: 'Qxh7#',
        explanation: 'Qxh7# is checkmate because the bishop on d3 supports the queen and the king has no escape.',
      },
    ],
  },
  {
    id: 'endgame_opposition',
    title: 'Pawn endgame opposition',
    level: '1400',
    category: 'Endgame',
    summary:
      'Keep your king ahead of your passed pawn and take the key squares to force promotion.',
    steps: [
      {
        id: 'eo_1',
        title: 'King before pawn',
        fen: '4k3/8/8/8/4K3/4P3/8/8 w - - 0 1',
        side: 'white',
        prompt: 'White to move. Advance your king ahead of the pawn to fight for key squares.',
        hint: 'Step forward to e5 with your king.',
        solutionSan: 'Ke5',
        explanation: 'Ke5 keeps the king leading the pawn and moves toward the winning 6th-rank key squares.',
      },
      {
        id: 'eo_2',
        title: 'Outflank on the 6th rank',
        fen: '4k3/8/4K3/4P3/8/8/8/8 w - - 0 1',
        side: 'white',
        prompt: 'White to move. Step aside to open the path for your pawn while keeping control.',
        hint: 'Move your king to d6.',
        solutionSan: 'Kd6',
        explanation: 'Kd6 clears e6 for the pawn while staying directly in front of the promotion path.',
      },
    ],
  },
];
