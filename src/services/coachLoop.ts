/**
 * coachLoop.ts — Slice C coach loop.
 *
 * Pure helpers (no Gemini, no network) for the per-game coach debrief,
 * the blind-spot quiz, the worst-opening drill, and the merged weekly plan.
 * Everything here is computed from analysis data the app already has, so a
 * debrief never invents moves or evals and never makes a new Gemini call.
 */
import type {
  EvaluatedMove,
  ExplanationTheme,
  GameAnalysisResult,
  PlanTask,
  PlayerColor,
  PositionEvalEntry,
  WeeklyPlan,
} from '../types/chess.ts';
import { MATE_CLAMP_CP } from './engineWorker.ts';
import { THEME_LABELS } from './coachExplanation.ts';

/** A ply as the debrief needs it (subset of the panel's ParsedPly). */
export interface DebriefPly {
  ply: number;
  moveNumber: number;
  color: PlayerColor;
  san: string;
  fenBefore: string;
  fenAfter: string;
}

/** Eval from one side's perspective, with mates collapsed to +/- clamp. */
export function effectiveCpForSide(
  entry: PositionEvalEntry,
  side: PlayerColor,
): number {
  if (entry.isCheckmate) {
    const whiteWon = entry.scoreWhiteCp > 0;
    const sideWon = side === 'white' ? whiteWon : !whiteWon;
    return sideWon ? MATE_CLAMP_CP : -MATE_CLAMP_CP;
  }
  if (entry.mateWhite !== null && entry.mateWhite !== 0) {
    const whiteWinning = entry.mateWhite > 0;
    const sideWinning = side === 'white' ? whiteWinning : !whiteWinning;
    return sideWinning ? MATE_CLAMP_CP : -MATE_CLAMP_CP;
  }
  const cp = side === 'white' ? entry.scoreWhiteCp : -entry.scoreWhiteCp;
  return Math.max(-MATE_CLAMP_CP, Math.min(MATE_CLAMP_CP, Math.round(cp)));
}

// ---------------------------------------------------------------------------
// Turning points
// ---------------------------------------------------------------------------

export interface TurningPoint {
  ply: number;
  moveNumber: number;
  color: PlayerColor;
  san: string;
  swingCp: number;
  evalBeforePawns: number;
  evalAfterPawns: number;
  /** True when the swing went against the player (their move caused it). */
  wentAgainstPlayer: boolean;
}

/**
 * Largest eval swings in the game from the player's perspective, using the
 * cached full-game eval graph. A swing is the change in the player's eval
 * across one ply. Returns at most `max` points, newest-first by swing size.
 * Empty when the game has no cached evals (caller shows "score the game
 * first" instead of inventing points).
 */
export function computeTurningPoints(
  plies: DebriefPly[],
  evalsByPly: Record<number, PositionEvalEntry>,
  playerColor: PlayerColor,
  max = 3,
): TurningPoint[] {
  const points: TurningPoint[] = [];
  for (const p of plies) {
    const before = evalsByPly[p.ply - 1];
    const after = evalsByPly[p.ply];
    if (!before || !after) continue;
    const beforeCp = effectiveCpForSide(before, playerColor);
    const afterCp = effectiveCpForSide(after, playerColor);
    const swingCp = Math.abs(afterCp - beforeCp);
    if (swingCp < 100) continue;
    points.push({
      ply: p.ply,
      moveNumber: p.moveNumber,
      color: p.color,
      san: p.san,
      swingCp,
      evalBeforePawns: Number((beforeCp / 100).toFixed(2)),
      evalAfterPawns: Number((afterCp / 100).toFixed(2)),
      wentAgainstPlayer: p.color === playerColor && afterCp < beforeCp,
    });
  }
  points.sort((a, b) => b.swingCp - a.swingCp);
  return points.slice(0, max);
}

// ---------------------------------------------------------------------------
// One-sentence game summary (local template — no Gemini call)
// ---------------------------------------------------------------------------

export function buildGameSummary(input: {
  game: GameAnalysisResult;
  playerAccuracy?: number;
  turningPoints: TurningPoint[];
  flaggedCount: number;
}): string {
  const { game, playerAccuracy, turningPoints, flaggedCount } = input;
  const resultWord =
    game.result === 'win' ? 'won' : game.result === 'loss' ? 'lost' : 'drew';
  const acc =
    playerAccuracy !== undefined ? ` at ${playerAccuracy.toFixed(0)}% accuracy` : '';
  const biggest = turningPoints[0];
  const swingBit = biggest
    ? biggest.wentAgainstPlayer
      ? `, with the game turning on ${biggest.moveNumber}${biggest.color === 'white' ? '.' : '...'} ${biggest.san} (${(biggest.swingCp / 100).toFixed(1)} pawns)`
      : `, decided around ${biggest.moveNumber}${biggest.color === 'white' ? '.' : '...'} ${biggest.san}`
    : '';
  const flaggedBit =
    flaggedCount > 0
      ? ` — ${flaggedCount} key ${flaggedCount === 1 ? 'moment' : 'moments'} to review below.`
      : ' — a clean game with no major slips flagged.';
  return `You ${resultWord} vs ${game.opponent} (${game.opening})${acc}${swingBit}${flaggedBit}`;
}

// ---------------------------------------------------------------------------
// Habits to fix (grounded in this game's flagged moves + their themes)
// ---------------------------------------------------------------------------

export interface HabitToFix {
  theme: ExplanationTheme;
  label: string;
  count: number;
  exampleSan: string;
  exampleMoveNumber: number;
  fix: string;
}

const THEME_FIX: Record<ExplanationTheme, string> = {
  hanging_piece:
    'Before moving, scan every piece you leave undefended — if it can be taken for free, it will be.',
  missed_tactic:
    'When your opponent has a loose piece or an exposed king, stop and calculate forcing checks and captures first.',
  back_rank:
    'Give your king an escape square (h3/h6 or g3/g6) before the endgame approaches — a mate on the back rank ends games instantly.',
  king_safety:
    'Count the attackers on your king before pushing pawns in front of it; every pawn move opens a door.',
  bad_trade:
    'Ask what the trade leaves behind: trading your active piece for a passive one hands your opponent the position.',
  opening_principle:
    'Develop a new piece and castle before launching pawn pushes — the opening is about getting your army out.',
  endgame_technique:
    'In a winning endgame, convert step by step: improve the king, create a passed pawn, and never allow stalemate.',
  positional:
    'Look for the plan, not just the move: improve your worst piece and claim the key squares first.',
  oversight:
    'Slow down on quiet moves — most oversights happen on moves that "look safe". Run the Checks–Captures–Threats checklist.',
};

/**
 * Top 1–2 concrete habits from this game's flagged moves, grouped by the
 * theme recorded on each move (from explanations/tags). Moves with no theme
 * fall under 'oversight'. Never invents a theme — unthemed moves are only
 * grouped, never relabelled.
 */
export function deriveHabitsToFix(
  flaggedMoves: EvaluatedMove[],
  themeByKey: Record<string, ExplanationTheme | undefined>,
  max = 2,
): HabitToFix[] {
  const groups = new Map<
    ExplanationTheme,
    { count: number; example: EvaluatedMove }
  >();
  for (const m of flaggedMoves) {
    const theme = themeByKey[`${m.gameId}_${m.ply}`] ?? 'oversight';
    const cur = groups.get(theme);
    if (!cur || m.evalDrop > cur.example.evalDrop) {
      groups.set(theme, {
        count: (cur?.count ?? 0) + 1,
        example: cur?.example && m.evalDrop <= cur.example.evalDrop ? cur.example : m,
      });
    } else {
      groups.set(theme, { count: cur.count + 1, example: cur.example });
    }
  }
  return Array.from(groups.entries())
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, max)
    .map(([theme, g]) => ({
      theme,
      label: THEME_LABELS[theme] ?? theme,
      count: g.count,
      exampleSan: g.example.playedMoveSan,
      exampleMoveNumber: g.example.moveNumber,
      fix: THEME_FIX[theme],
    }));
}

// ---------------------------------------------------------------------------
// Blind-spot quiz: 80–150cp inaccuracies (moves that slipped, but were not
// big enough to be flagged as mistakes). Source of truth is the cached
// full-game eval graph — inaccuracies are never stored as flagged moves.
// ---------------------------------------------------------------------------

export interface BlindSpotDrill {
  gameId: string;
  ply: number;
  moveNumber: number;
  color: PlayerColor;
  playedSan: string;
  fenBefore: string;
  bestMoveSan: string;
  bestMoveUci: string;
  evalBeforeCp: number;
  evalAfterCp: number;
  dropCp: number;
}

export const BLIND_SPOT_MIN_CP = 80;
export const BLIND_SPOT_MAX_CP = 150;

/** Player moves whose eval drop sits in the blind-spot band [80, 150) cp. */
export function buildBlindSpotDrills(
  gameId: string,
  plies: DebriefPly[],
  evalsByPly: Record<number, PositionEvalEntry>,
  playerColor: PlayerColor,
  max = 5,
): BlindSpotDrill[] {
  const out: BlindSpotDrill[] = [];
  for (const p of plies) {
    if (p.color !== playerColor) continue;
    const before = evalsByPly[p.ply - 1];
    const after = evalsByPly[p.ply];
    if (!before || !after) continue;
    const beforeCp = effectiveCpForSide(before, playerColor);
    const afterCp = effectiveCpForSide(after, playerColor);
    const dropCp = beforeCp - afterCp;
    if (dropCp < BLIND_SPOT_MIN_CP || dropCp >= BLIND_SPOT_MAX_CP) continue;
    if (!before.bestMoveUci || !before.bestMoveSan) continue;
    out.push({
      gameId,
      ply: p.ply,
      moveNumber: p.moveNumber,
      color: p.color,
      playedSan: p.san,
      fenBefore: p.fenBefore,
      bestMoveSan: before.bestMoveSan,
      bestMoveUci: before.bestMoveUci,
      evalBeforeCp: beforeCp,
      evalAfterCp: afterCp,
      dropCp,
    });
  }
  out.sort((a, b) => b.dropCp - a.dropCp);
  return out.slice(0, max);
}

// ---------------------------------------------------------------------------
// Worst opening (from flagged moves only — no new data needed)
// ---------------------------------------------------------------------------

export interface WorstOpening {
  opening: string;
  color: PlayerColor;
  games: number;
  losses: number;
  lossRate: number;
  worstMove: EvaluatedMove;
}

/** The opening (min 2 games) with the worst loss rate among flagged moves. */
export function worstOpeningFromFlaggedMoves(
  moves: EvaluatedMove[],
): WorstOpening | null {
  const buckets = new Map<
    string,
    {
      opening: string;
      color: PlayerColor;
      gameIds: Map<string, 'win' | 'loss' | 'draw'>;
      worstMove: EvaluatedMove;
      flaggedCount: number;
    }
  >();
  for (const m of moves) {
    const key = `${m.playerColor}::${m.opening || 'Unknown opening'}`;
    const cur = buckets.get(key) ?? {
      opening: m.opening || 'Unknown opening',
      color: m.playerColor,
      gameIds: new Map<string, 'win' | 'loss' | 'draw'>(),
      worstMove: m,
      flaggedCount: 0,
    };
    cur.gameIds.set(m.gameId, m.result);
    cur.flaggedCount += 1;
    if (m.evalDrop > cur.worstMove.evalDrop) cur.worstMove = m;
    buckets.set(key, cur);
  }
  let best: WorstOpening | null = null;
  for (const b of buckets.values()) {
    const games = b.gameIds.size;
    if (games < 2) continue;
    const losses = Array.from(b.gameIds.values()).filter((r) => r === 'loss').length;
    const lossRate = losses / games;
    if (
      !best ||
      lossRate > best.lossRate ||
      (lossRate === best.lossRate && b.flaggedCount > best.worstMove.evalDrop)
    ) {
      best = {
        opening: b.opening,
        color: b.color,
        games,
        losses,
        lossRate,
        worstMove: b.worstMove,
      };
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Merged weekly plan: validation + carry-over (PlanTab owns the plan;
// WeeklyPrescriptionPanel is only the single-focus-leak banner and never
// generates a WeeklyPlan — verified, no second generation path exists).
// ---------------------------------------------------------------------------

export const PLAN_TASK_TYPES: ReadonlyArray<PlanTask['type']> = [
  'own_blunders',
  'lichess_puzzles',
  'review_game',
  'study',
  'play',
] as const;

export const PLAN_DAY_MIN_MINUTES = 15;
export const PLAN_DAY_MAX_MINUTES = 45;

export interface PlanValidationIssue {
  day: string;
  message: string;
}

/**
 * Validates a weekly plan: task types must be one of the five owned types
 * and every day must total 15–45 minutes. Returns human-readable issues
 * (empty = valid). Pure — safe to run on any plan, including Gemini output.
 */
export function validateWeeklyPlan(plan: WeeklyPlan): PlanValidationIssue[] {
  const issues: PlanValidationIssue[] = [];
  for (const day of plan.days) {
    let minutes = 0;
    for (const task of day.tasks) {
      if (!PLAN_TASK_TYPES.includes(task.type)) {
        issues.push({
          day: day.day,
          message: `Unknown task type "${task.type}" — only ${PLAN_TASK_TYPES.join(', ')} are allowed.`,
        });
      }
      if (!(task.minutes > 0)) {
        issues.push({ day: day.day, message: `"${task.description}" has no time set.` });
      }
      minutes += task.minutes || 0;
    }
    if (day.tasks.length === 0) {
      issues.push({ day: day.day, message: 'No tasks scheduled for this day.' });
    } else if (minutes < PLAN_DAY_MIN_MINUTES || minutes > PLAN_DAY_MAX_MINUTES) {
      issues.push({
        day: day.day,
        message: `${minutes} min scheduled — keep each day between ${PLAN_DAY_MIN_MINUTES} and ${PLAN_DAY_MAX_MINUTES} min.`,
      });
    }
  }
  return issues;
}

export interface CarryOverResult {
  plan: WeeklyPlan;
  carried: PlanTask[];
  skipped: PlanTask[];
}

/**
 * Carries incomplete tasks from the previous week into a new plan. A task
 * is carried when it was not completed and no equivalent task (same type +
 * same description, case-insensitive) already exists in the new plan. Each
 * carried task is placed on the day with the fewest scheduled minutes that
 * still keeps the day within the 15–45 min band; if no day fits, it is
 * reported in `skipped` instead of silently overflowing a day. Carried
 * tasks are marked `carriedOver: true` so the UI can badge them.
 */
export function carryOverIncompleteTasks(
  prevPlan: WeeklyPlan | null,
  nextPlan: WeeklyPlan,
): CarryOverResult {
  if (!prevPlan) return { plan: nextPlan, carried: [], skipped: [] };
  const existing = new Set(
    nextPlan.days.flatMap((d) =>
      d.tasks.map((t) => `${t.type}::${t.description.trim().toLowerCase()}`),
    ),
  );
  const incomplete = prevPlan.days
    .flatMap((d) => d.tasks)
    .filter((t) => !t.completed)
    .filter(
      (t) => !existing.has(`${t.type}::${t.description.trim().toLowerCase()}`),
    );

  const days = nextPlan.days.map((d) => ({
    ...d,
    tasks: [...d.tasks],
  }));
  const dayMinutes = days.map((d) =>
    d.tasks.reduce((sum, t) => sum + (t.minutes || 0), 0),
  );
  const carried: PlanTask[] = [];
  const skipped: PlanTask[] = [];

  for (const task of incomplete) {
    // Pick the emptiest day that still fits inside the 45-min cap.
    let bestIdx = -1;
    let bestMinutes = Infinity;
    for (let i = 0; i < days.length; i++) {
      const projected = dayMinutes[i] + (task.minutes || 0);
      if (projected <= PLAN_DAY_MAX_MINUTES && dayMinutes[i] < bestMinutes) {
        bestIdx = i;
        bestMinutes = dayMinutes[i];
      }
    }
    if (bestIdx === -1) {
      skipped.push(task);
      continue;
    }
    const carriedTask: PlanTask = {
      ...task,
      id: `carried_${task.id}`,
      completed: false,
      carriedOver: true,
    };
    days[bestIdx].tasks.push(carriedTask);
    dayMinutes[bestIdx] += task.minutes || 0;
    carried.push(carriedTask);
  }

  return { plan: { ...nextPlan, days }, carried, skipped };
}

/**
 * Incomplete tasks from a previous plan that do NOT appear in the current
 * plan — the display-side view of carry-over, used by PlanTab when the
 * generating side (App) has not merged them yet.
 */
export function findUncarriedTasks(
  prevPlan: WeeklyPlan | null,
  currentPlan: WeeklyPlan | null,
): PlanTask[] {
  if (!prevPlan || !currentPlan) return [];
  const current = new Set(
    currentPlan.days.flatMap((d) =>
      d.tasks.map((t) => `${t.type}::${t.description.trim().toLowerCase()}`),
    ),
  );
  return prevPlan.days
    .flatMap((d) => d.tasks)
    .filter((t) => !t.completed)
    .filter((t) => !current.has(`${t.type}::${t.description.trim().toLowerCase()}`));
}
