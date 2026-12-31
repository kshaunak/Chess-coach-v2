export type PlayerColor = 'white' | 'black';

export type MoveClassification = 'mistake' | 'blunder';

export type AppTab =
  | 'review'
  | 'profile'
  | 'train'
  | 'plan'
  | 'openings'
  | 'coach'
  | 'settings';

export type GamePhase = 'opening' | 'middlegame' | 'endgame';

export type ExplanationTheme =
  | 'hanging_piece'
  | 'missed_tactic'
  | 'back_rank'
  | 'king_safety'
  | 'bad_trade'
  | 'opening_principle'
  | 'endgame_technique'
  | 'positional'
  | 'oversight';

export type ThinkingError =
  | 'ignored_opponent_threat'
  | 'assumed_piece_safe'
  | 'calculated_too_shallow'
  | 'rushed'
  | 'misread_pattern'
  | 'strategic_misjudgment'
  | 'unknown';

export interface MoveExplanation {
  explanation: string;
  lesson: string;
  theme: ExplanationTheme;
  thinking_error?: ThinkingError;
  reasoning_feedback?: string;
  model: string;
  createdAt: number;
}

export interface MoveTagRecord {
  key: string; // `${gameId}_${ply}`
  gameId: string;
  ply: number;
  theme: ExplanationTheme;
  source: 'explain' | 'batch';
  updatedAt: number;
}

export interface ThoughtNoteRecord {
  key: string; // `${gameId}_${ply}`
  gameId: string;
  ply: number;
  note: string;
  skipped: boolean;
  updatedAt: number;
}

export interface RecentMoveTurn {
  moveNumber: number;
  white?: string;
  black?: string;
}

export interface ChessComRawGame {
  url: string;
  pgn?: string;
  time_control?: string;
  end_time: number;
  rated?: boolean;
  uuid?: string;
  time_class?: string;
  rules?: string;
  eco?: string;
  white: {
    rating: number;
    result: string;
    username: string;
  };
  black: {
    rating: number;
    result: string;
    username: string;
  };
}

export interface ParsedOpeningMove {
  moveNumber: number;
  color: PlayerColor;
  ply: number;
  san: string;
  fenBefore: string;
  fenAfter: string;
}

export interface ParsedPlayerMove {
  ply: number;
  moveNumber: number;
  san: string;
  uci: string;
  from: string;
  to: string;
  promotion?: string;
  fenBefore: string;
  fenAfter: string;
  isTerminal: boolean;
  terminalEvalCp?: number;
  recentMoves?: RecentMoveTurn[];
  timeSpentSec?: number;
  clockRemainingSec?: number;
  initialClockSec?: number;
}

export interface ParsedGame {
  gameId: string;
  url: string;
  date: string;
  endTime: number;
  timeClass: string;
  playerColor: PlayerColor;
  playerUsername: string;
  playerRating: number;
  opponent: string;
  opponentRating: number;
  result: 'win' | 'loss' | 'draw';
  resultLabel: string;
  opening: string;
  ecoCode: string;
  pgn: string;
  initialClockSec?: number;
  incrementSec?: number;
  playerMoves: ParsedPlayerMove[];
  /** First 12 full moves (up to 24 plies) for opening repertoire & out-of-book checks */
  openingMoves: ParsedOpeningMove[];
  /** Final position of the game (captures opponent's last move for complete Game Review on import) */
  lastPly?: { ply: number; fenAfter: string };
}

export interface StockfishEval {
  scoreCp: number;
  scorePawns: number;
  mate: number | null;
  bestMoveUci: string | null;
  pv: string[];
  pvSan: string[];
  depth: number;
}

export interface MultiPvLine {
  rank: number;
  scoreCp: number;
  scorePawns: number;
  mate: number | null;
  pvUci: string[];
  pvSan: string[];
}

export interface EvaluatedMove {
  id: string;
  gameId: string;
  gameUrl: string;
  gameDate: string;
  endTime: number;
  timeClass: string;
  opponent: string;
  opponentRating: number;
  playerRating: number;
  playerColor: PlayerColor;
  result: 'win' | 'loss' | 'draw';
  opening: string;
  moveNumber: number;
  ply: number;
  fenBefore: string;
  fenAfter: string;
  playedMoveSan: string;
  playedMoveUci: string;
  playedFrom: string;
  playedTo: string;
  bestMoveSan: string;
  bestMoveUci: string;
  bestFrom: string;
  bestTo: string;
  pvUci: string[];
  pvSan?: string[];
  evalBeforeCp: number;
  evalAfterCp: number;
  /**
   * Mate distance in the mover's perspective (matching evalBeforeCp /
   * evalAfterCp): positive = the mover mates in N, negative = the mover is
   * mated in N, 0 = the position is checkmate, null = no forced mate.
   * The stored cp is clamped to ±1000 for mates, so without these the
   * mate distance is lost. Optional: analyses stored before this field
   * existed (including every cloud row) simply lack it.
   */
  mateBefore?: number | null;
  mateAfter?: number | null;
  evalBeforePawns?: number;
  evalAfterPawns?: number;
  gamePhase?: GamePhase;
  timeSpentSec?: number;
  clockRemainingSec?: number;
  initialClockSec?: number;
  isTimePressure?: boolean;
  /** True when move was played in <5s while still having >=25% of initial clock left */
  isImpulseMove?: boolean;
  /** True when move was played with <10% of initial clock remaining */
  isClockScramble?: boolean;
  recentMoves?: RecentMoveTurn[];
  evalDrop: number;
  classification: MoveClassification;
  thinkingError?: ThinkingError;
}

export interface OpeningMoveEval {
  ply: number;
  moveNumber: number;
  color: PlayerColor;
  san: string;
  fenBefore: string;
  evalDropCp?: number;
  evalAfterCp?: number;
}

export interface GameAnalysisResult {
  gameId: string;
  username: string;
  url: string;
  date: string;
  endTime: number;
  timeClass: string;
  playerColor: PlayerColor;
  playerRating: number;
  opponent: string;
  opponentRating: number;
  result: 'win' | 'loss' | 'draw';
  opening: string;
  ecoCode?: string;
  depth: number;
  totalPlayerMoves: number;
  analyzedMoves: number;
  skippedMoves: number;
  /** Number of my moves played under time pressure (<10% clock left or <3s spent) */
  timePressureMoves?: number;
  /** Number of my moves played in <5s while still having >=25% clock remaining */
  impulseMoves?: number;
  /** Number of my moves played with <10% clock remaining */
  scrambleMoves?: number;
  /** Highest evaluation from my perspective across my analyzed moves (centipawns) */
  peakEvalCp?: number;
  /** True when I reached at least +3.00 pawns in this game */
  hadWinningAdvantage?: boolean;
  /** Eval from my perspective after my 10th move (in centipawns), if game reached move 10 */
  evalAfterMove10Cp?: number;
  /** First 12 moves eval drops for out-of-book fallback */
  openingDrops?: OpeningMoveEval[];
  /** Stored first 24 plies for opening tree & explorer check */
  openingMoves?: ParsedOpeningMove[];
  flaggedMoves: EvaluatedMove[];
  analyzedAt: number;
  fromCache?: boolean;
}

export interface StoredGameRecord {
  gameId: string;
  username: string;
  url: string;
  date: string;
  endTime: number;
  timeClass: string;
  playerColor: PlayerColor;
  playerRating: number;
  opponent: string;
  opponentRating: number;
  result: 'win' | 'loss' | 'draw';
  opening: string;
  ecoCode: string;
  pgn: string;
  initialClockSec?: number;
  incrementSec?: number;
  storedAt: number;
}

export type StoredGameHeader = Omit<StoredGameRecord, 'pgn'> & {
  openingSanLine?: string;
};

export interface PositionEvalEntry {
  ply: number; // 0 = starting position, 1..N = after ply i
  scoreWhiteCp: number; // always White's perspective, clamped for mate
  mateWhite: number | null; // positive = White mates in N, negative = Black mates in N
  isCheckmate?: boolean;
  isDraw?: boolean;
  bestMoveUci: string | null;
  bestMoveSan: string | null;
  pvSan: string[];
  depth: number;
}

export interface GameFullEvalRecord {
  gameId: string;
  depth: number;
  totalPlies: number; // plies.length (positions are 0..totalPlies)
  evalsByPly: Record<number, PositionEvalEntry>;
  whiteAccuracy?: number;
  blackAccuracy?: number;
  updatedAt: number;
}

export interface AnalysisProgress {
  phase: 'idle' | 'fetching' | 'initializing_engine' | 'analyzing' | 'done' | 'cancelled' | 'error';
  message: string;
  currentGameIndex: number;
  totalGames: number;
  currentGameOpponent: string;
  currentMoveIndex: number;
  totalMovesInGame: number;
  completedSteps: number;
  totalSteps: number;
  percent: number;
  cachedCount: number;
}

export interface AnalysisSummary {
  gamesAnalyzed: number;
  cachedGames: number;
  totalBlunders: number;
  totalMistakes: number;
  blundersPerGame: number;
  mistakesPerGame: number;
  averageDropCp: number;
  worstBlunderDropCp: number;
}

export interface PuzzleProgress {
  key: string; // `${gameId}_${ply}`
  gameId: string;
  ply: number;
  box: number; // 1..5
  nextReviewAt: number;
  attempts: number;
  correctCount: number;
  wrongCount: number;
  lastAttemptAt: number;
}

export interface LichessThemeStat {
  theme: string;
  attempts: number;
  correct: number;
  lastAngle?: string;
  updatedAt: number;
}

export interface LichessPuzzleData {
  id: string;
  rating: number;
  themes: string[];
  initialPly: number;
  solution: string[];
  pgn: string;
  startFen: string;
  playerColor: PlayerColor;
  angleUsed: string | null;
  mappedFromTheme: string | null;
}

export interface ChessComRatings {
  rapid?: number;
  blitz?: number;
  bullet?: number;
  daily?: number;
}

export interface ProgressSnapshot {
  id: string;
  date: string; // YYYY-MM-DD
  timestamp: number;
  gamesCount: number;
  mistakesPerGame: number;
  blundersPerGame: number;
  themeCounts: Record<string, number>;
  ratings: ChessComRatings;
}

export type PlanTaskType =
  | 'own_blunders'
  | 'lichess_puzzles'
  | 'review_game'
  | 'study'
  | 'play';

export interface PlanTask {
  id: string;
  type: PlanTaskType;
  description: string;
  minutes: number;
  completed: boolean;
  /** True when this task was carried over incomplete from the previous week. */
  carriedOver?: boolean;
}

export interface PlanDay {
  day: string;
  tasks: PlanTask[];
}

export interface WeeklyReview {
  summary: string;
  wins: string[];
  nextFocus: string;
  createdAt: number;
  comparison: {
    thisWeekBlundersPerGame: number;
    lastWeekBlundersPerGame: number;
    thisWeekMistakesPerGame: number;
    lastWeekMistakesPerGame: number;
    completedTasksPercent: number;
    gamesDelta: number;
  };
}

export interface WeeklyPlan {
  id: string;
  weekStart: string; // YYYY-MM-DD
  createdAt: number;
  focus_themes: string[];
  weekly_goal: string;
  days: PlanDay[];
  weeklyReview?: WeeklyReview;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: number;
  fen?: string;
  engineLines?: MultiPvLine[];
}

export interface CoachSummaryRecord {
  summary: string;
  createdAt: number;
  gamesCount: number;
}

export interface ThoughtPatternsRecord {
  summary: string;
  patterns: string[];
  habitToFix: string;
  noteCount: number;
  createdAt: number;
}

export interface LeakDecayItem {
  theme: string;
  label: string;
  olderCount: number;
  newerCount: number;
  olderPerGame: number;
  newerPerGame: number;
  deltaPerGame: number;
  status: 'improving' | 'worsening' | 'steady';
}

export interface LeakDecaySummary {
  hasEnoughData: boolean;
  olderGamesCount: number;
  newerGamesCount: number;
  items: LeakDecayItem[];
}

export interface ExportedCoachData {
  exportedAt: string;
  version: number;
  games: StoredGameRecord[];
  analyses: GameAnalysisResult[];
  explanations: Array<{ key: string } & MoveExplanation>;
  tags: MoveTagRecord[];
  thoughts: ThoughtNoteRecord[];
  puzzles: PuzzleProgress[];
  lichessStats: LichessThemeStat[];
  snapshots: ProgressSnapshot[];
  plans: WeeklyPlan[];
  chat: ChatMessage[];
  meta: Array<{ key: string; value: unknown }>;
}

export type IssueFilter =
  | 'all'
  | 'blunder'
  | 'mistake'
  | 'missed_win'
  | 'tactical'
  | 'positional';
export type SortOption = 'drop_desc' | 'date_desc' | 'move_asc';

export interface BreakdownDatum {
  key: string;
  label: string;
  count: number;
  blunders?: number;
  mistakes?: number;
}

export interface ProfileAnalytics {
  gamesAnalyzed: number;
  totalMovesAnalyzed: number;
  totalMistakes: number;
  totalBlunders: number;
  mistakesPerGame: number;
  blundersPerGame: number;
  byTheme: BreakdownDatum[];
  byPhase: BreakdownDatum[];
  byColor: BreakdownDatum[];
  byThinkingError: BreakdownDatum[];
  timePressure: {
    pressureMoves: number;
    pressureFlagged: number;
    pressureBlunders: number;
    pressureBlunderRate: number;
    normalMoves: number;
    normalFlagged: number;
    normalBlunders: number;
    normalBlunderRate: number;
  };
  clockDiscipline: {
    impulseMoves: number;
    impulseBlunders: number;
    impulseBlunderRate: number;
    scrambleMoves: number;
    scrambleBlunders: number;
    scrambleBlunderRate: number;
    hasFullMoveCounts: boolean;
  };
  conversion: {
    winningGames: number;
    wins: number;
    draws: number;
    losses: number;
    conversionRate: number;
    hasFullEvalData: boolean;
  };
  missedWinsCount: number;
  tacticalCount: number;
  positionalCount: number;
  tilt: {
    calmGames: number;
    calmBlundersPerGame: number;
    calmWinRate: number;
    afterLossGames: number;
    afterLossBlundersPerGame: number;
    afterLossWinRate: number;
    streakGames: number;
    streakBlundersPerGame: number;
    streakWinRate: number;
    blunderDeltaAfterLoss: number;
  };
  byTimeClass: Array<{
    timeClass: string;
    label: string;
    games: number;
    blundersPerGame: number;
    mistakesPerGame: number;
    winRate: number;
  }>;
  byTimeOfDay: Array<{
    bucket: 'morning' | 'afternoon' | 'evening' | 'night';
    label: string;
    hoursLabel: string;
    games: number;
    wins: number;
    draws: number;
    losses: number;
    winRate: number;
    blunders: number;
    mistakes: number;
    blundersPerGame: number;
    mistakesPerGame: number;
  }>;
  topLeaks: Array<{
    theme: string;
    label: string;
    count: number;
    percent: number;
  }>;
  taggedCount: number;
  untaggedCount: number;
}
