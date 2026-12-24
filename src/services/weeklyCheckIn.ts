/**
 * weeklyCheckIn.ts — Tranche 1: weekly coach check-in + accountability.
 *
 * Pure helpers (no Gemini, no network) that turn the data the app already
 * has into a weekly review: what the user trained, what improved, what
 * slipped, and what next week should focus on. Plus the small training log
 * that records substantive training events (plan tasks, puzzle attempts,
 * lessons) so the check-in and the streak are grounded in real activity
 * instead of invented.
 *
 * Stats rule: the check-in shows games analysed + blunders per game only
 * (the same display rule as everywhere else). Flagged moves are used
 * internally to count drills and leaks, never shown as breakdown stats.
 */
import { getMeta, setMeta } from './db.ts';
import type { ArchiveSummary } from './archiveSummary.ts';
import type {
  GameAnalysisResult,
  LeakDecaySummary,
  PlanTask,
  ProgressSnapshot,
  PuzzleProgress,
  StoredGameHeader,
  WeeklyPlan,
} from '../types/chess.ts';
import { findUncarriedTasks } from './coachLoop.ts';

// ---------------------------------------------------------------------------
// Dates (local time — a "training day" is a calendar day for the user)
// ---------------------------------------------------------------------------

export function dateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function dateKeyOfMs(ms: number): string {
  return dateKey(new Date(ms));
}

/** Monday 00:00 local of the week containing `now`. */
export function startOfWeekMonday(now: Date): Date {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  const diff = (d.getDay() + 6) % 7; // days since Monday
  d.setDate(d.getDate() - diff);
  return d;
}

export function addDays(d: Date, n: number): Date {
  const out = new Date(d);
  out.setDate(out.getDate() + n);
  return out;
}

// ---------------------------------------------------------------------------
// Training log — one small record per day, in IndexedDB meta
// ---------------------------------------------------------------------------

export type TrainingKind = 'puzzles' | 'drills' | 'games' | 'lessons' | 'review' | 'breaks';

export interface TrainingDayLog {
  date: string; // YYYY-MM-DD
  puzzles: number;
  drills: number;
  games: number;
  lessons: number;
  review: number;
  /** Deliberate breaks taken after losses (Tranche 2 tilt coaching). */
  breaks: number;
  minutes: number;
}

export type TrainingLog = Record<string, TrainingDayLog>;

const TRAINING_LOG_META_KEY = 'training_log_v1';

function emptyDay(date: string): TrainingDayLog {
  return { date, puzzles: 0, drills: 0, games: 0, lessons: 0, review: 0, breaks: 0, minutes: 0 };
}

export async function getTrainingLog(): Promise<TrainingLog> {
  const stored = await getMeta<TrainingLog>(TRAINING_LOG_META_KEY);
  return stored && typeof stored === 'object' ? stored : {};
}

/**
 * Records one substantive training event for today and returns the updated
 * log (so callers can push it to the cloud as a small progress record).
 * Counts only — never invents minutes: pass 0 when the time is unknown.
 * Fire-and-forget safe: a failed write is swallowed, the log just misses
 * that event rather than breaking the action that caused it.
 */
export async function recordTrainingActivity(
  kind: TrainingKind,
  minutes = 0,
): Promise<TrainingLog> {
  try {
    const log = await getTrainingLog();
    const today = dateKey(new Date());
    const day = log[today] ?? emptyDay(today);
    day[kind] += 1;
    day.minutes += Math.max(0, minutes);
    const next = { ...log, [today]: day };
    await setMeta(TRAINING_LOG_META_KEY, next);
    return next;
  } catch {
    return getTrainingLog().catch(() => ({}));
  }
}

/** Total counts in the log (all time, for the "tracked since" line). */
export function sumTrainingLog(log: TrainingLog): TrainingDayLog {
  const total = emptyDay('total');
  for (const day of Object.values(log)) {
    total.puzzles += day.puzzles;
    total.drills += day.drills;
    total.games += day.games;
    total.lessons += day.lessons;
    total.review += day.review;
    total.breaks += day.breaks;
    total.minutes += day.minutes;
  }
  return total;
}

// ---------------------------------------------------------------------------
// Streak — consecutive active days, from real activity only
// ---------------------------------------------------------------------------

export interface StreakInfo {
  /** Consecutive active days ending today (or yesterday if today is not active yet). */
  current: number;
  lastActiveDate: string | null;
  /** Whole days since the last active day (0 = active today). */
  daysSinceLastActive: number | null;
  /** True when the user has missed two days in a row after having trained. */
  needsNudge: boolean;
  hasAnyActivity: boolean;
}

/**
 * Active dates come from the union of the training log, game dates and
 * puzzle-attempt dates — never from a bare "app opened" timestamp, so
 * opening the app does not extend a training streak.
 */
export function computeStreak(activeDateKeys: string[], now = new Date()): StreakInfo {
  const set = new Set(activeDateKeys);
  if (set.size === 0) {
    return { current: 0, lastActiveDate: null, daysSinceLastActive: null, needsNudge: false, hasAnyActivity: false };
  }
  const today = dateKey(now);
  // A streak is alive if today or yesterday was active; otherwise it ended.
  let cursor = set.has(today) ? new Date(now) : addDays(now, -1);
  if (!set.has(dateKey(cursor))) {
    cursor = new Date(now);
    // Last active day is the most recent date in the set.
    const sorted = [...set].sort();
    const last = sorted[sorted.length - 1];
    const lastDate = new Date(`${last}T00:00:00`);
    const daysSince = Math.floor((new Date(dateKey(now)).getTime() - lastDate.getTime()) / 86400000);
    return {
      current: 0,
      lastActiveDate: last,
      daysSinceLastActive: daysSince,
      needsNudge: daysSince >= 2,
      hasAnyActivity: true,
    };
  }
  let current = 0;
  while (set.has(dateKey(cursor))) {
    current += 1;
    cursor = addDays(cursor, -1);
  }
  const sorted = [...set].sort();
  const last = sorted[sorted.length - 1];
  return {
    current,
    lastActiveDate: last,
    daysSinceLastActive: set.has(today) ? 0 : 1,
    needsNudge: false,
    hasAnyActivity: true,
  };
}

// ---------------------------------------------------------------------------
// Weekly check-in — computed from actual data
// ---------------------------------------------------------------------------

export interface CheckInTrained {
  gamesPlayed: number;
  gamesAnalysed: number;
  puzzlesAttempted: number;
  puzzlesTouched: number;
  lessonsCompleted: number;
  drillsDone: number;
  planTasksDone: number;
  planTasksTotal: number;
  activeDays: number;
  minutesTracked: number;
  /** Deliberate breaks taken after losses this week (Tranche 2). */
  breaksTaken: number;
  /** True when the training log has any entry (counts before this update are games/puzzles only). */
  logHasEntries: boolean;
}

export interface CheckInImproved {
  ratingDelta: number | null;
  winRateThisWeek: number | null;
  winRateLastWeek: number | null;
  blundersPerGameThisWeek: number | null;
  blundersPerGameLastWeek: number | null;
  leaksImproving: number;
  leaksWorsening: number;
}

export interface CheckInSlipped {
  unfinishedTasks: PlanTask[];
  missedDays: string[];
  missedDayCount: number;
}

export interface WeeklyCheckIn {
  weekStart: string;
  weekLabel: string;
  hasEnoughData: boolean;
  notEnoughDataReason: string | null;
  trained: CheckInTrained;
  improved: CheckInImproved;
  slipped: CheckInSlipped;
  /** Concrete next-week focus, grounded in the week's data. */
  nextFocus: string;
  nextPriorities: string[];
  carriedOver: PlanTask[];
}

export interface CheckInInput {
  now?: Date;
  /** All archived game headers (preferred for games played). */
  archivedGames: StoredGameHeader[];
  /** Analysed games (fallback + blunder/win-rate math). */
  analyses: GameAnalysisResult[];
  snapshots: ProgressSnapshot[];
  currentPlan: WeeklyPlan | null;
  prevPlan: WeeklyPlan | null;
  trainingLog: TrainingLog;
  puzzleProgress: Record<string, PuzzleProgress>;
  /**
   * Loaded-games leak decay — only a fallback for when no archive is
   * present (Slice D dropped it from PlanTab's props). When the archive
   * is present the leak counts come from archive.beatPastSelf.byOpening
   * instead; when neither is available the leak counts are zero.
   */
  leakDecay?: LeakDecaySummary;
  /**
   * Slice B — full-archive summary. When present, the "what improved"
   * figures come from archive.recent30d vs archive.beatPastSelf.older
   * (and the leak counts from beatPastSelf.byOpening) instead of from
   * the loaded games. "What you trained" still comes from the local
   * training log / plan / puzzle records above — that is a local
   * activity record, not a summary figure.
   */
  archive?: ArchiveSummary | null;
}

/**
 * Slice B — "what improved" from the full archive. Maps the archive's
 * recent-30-days window onto the this-week fields and its older
 * beat-past-self window onto the last-week fields. Archive win rates are
 * percents (0–100); CheckInImproved uses fractions (0–1), so they are
 * divided by 100 here. Rating has no week-over-week delta in the archive
 * (only ratingTrendPerMonth), so ratingDelta is null — callers show the
 * trend from archive.ratingTrendPerMonth instead. Returns null when the
 * archive carries neither window.
 */
export function improvedFromArchive(archive: ArchiveSummary | null | undefined): CheckInImproved | null {
  if (!archive) return null;
  const recent = archive.recent30d ?? null;
  const older = archive.beatPastSelf?.older ?? null;
  if (!recent && !older) return null;
  const toFraction = (pct: number | null | undefined): number | null =>
    typeof pct === 'number' && Number.isFinite(pct) ? pct / 100 : null;
  let leaksImproving = 0;
  let leaksWorsening = 0;
  for (const row of archive.beatPastSelf?.byOpening ?? []) {
    const r = row.recentBlundersPerGame;
    const o = row.olderBlundersPerGame;
    if (typeof r !== 'number' || typeof o !== 'number') continue;
    if (r < o) leaksImproving += 1;
    else if (r > o) leaksWorsening += 1;
  }
  return {
    ratingDelta: null,
    winRateThisWeek: toFraction(recent?.winRate),
    winRateLastWeek: toFraction(older?.winRate),
    blundersPerGameThisWeek: typeof recent?.blundersPerGame === 'number' ? recent.blundersPerGame : null,
    blundersPerGameLastWeek: typeof older?.blundersPerGame === 'number' ? older.blundersPerGame : null,
    leaksImproving,
    leaksWorsening,
  };
}

function blundersPerGame(games: GameAnalysisResult[]): number | null {
  if (games.length === 0) return null;
  const blunders = games.reduce(
    (sum, g) => sum + g.flaggedMoves.filter((m) => m.classification === 'blunder').length,
    0,
  );
  return Number((blunders / games.length).toFixed(2));
}

function winRate(games: Array<{ result: 'win' | 'loss' | 'draw' }>): number | null {
  if (games.length === 0) return null;
  const wins = games.filter((g) => g.result === 'win').length;
  return Number((wins / games.length).toFixed(2));
}

function avgRating(games: GameAnalysisResult[]): number | null {
  if (games.length === 0) return null;
  return Math.round(games.reduce((sum, g) => sum + g.playerRating, 0) / games.length);
}

export function computeWeeklyCheckIn(input: CheckInInput): WeeklyCheckIn {
  const now = input.now ?? new Date();
  const weekStartDate = startOfWeekMonday(now);
  const weekStart = dateKey(weekStartDate);
  const weekStartMs = weekStartDate.getTime();
  const prevWeekStartMs = weekStartMs - 7 * 86400000;

  const thisWeekGames = input.archivedGames.filter((g) => g.endTime * 1000 >= weekStartMs);
  const lastWeekGames = input.archivedGames.filter(
    (g) => g.endTime * 1000 >= prevWeekStartMs && g.endTime * 1000 < weekStartMs,
  );
  const thisWeekAnalyses = input.analyses.filter((g) => g.endTime * 1000 >= weekStartMs);
  const lastWeekAnalyses = input.analyses.filter(
    (g) => g.endTime * 1000 >= prevWeekStartMs && g.endTime * 1000 < weekStartMs,
  );

  // Training log for this week (Mon..today).
  const weekLogDays: TrainingDayLog[] = [];
  for (let d = new Date(weekStartDate); d.getTime() <= now.getTime(); d = addDays(d, 1)) {
    const entry = input.trainingLog[dateKey(d)];
    if (entry) weekLogDays.push(entry);
  }
  const logTotal = weekLogDays.reduce(
    (acc, day) => ({
      puzzles: acc.puzzles + day.puzzles,
      drills: acc.drills + day.drills,
      lessons: acc.lessons + day.lessons,
      breaks: acc.breaks + day.breaks,
      minutes: acc.minutes + day.minutes,
    }),
    { puzzles: 0, drills: 0, lessons: 0, breaks: 0, minutes: 0 },
  );
  const activeLogDays = new Set(weekLogDays.map((d) => d.date));

  // Puzzle progress touched this week (last attempt in the window).
  const touchedPuzzles = Object.values(input.puzzleProgress).filter(
    (p) => p.lastAttemptAt >= weekStartMs,
  );

  const planTasks = input.currentPlan ? input.currentPlan.days.flatMap((d) => d.tasks) : [];
  const planTasksDone = planTasks.filter((t) => t.completed).length;

  // Active days this week: log days + days with a game played.
  const activeDays = new Set<string>(activeLogDays);
  for (const g of thisWeekGames) activeDays.add(dateKeyOfMs(g.endTime * 1000));
  for (const p of touchedPuzzles) activeDays.add(dateKeyOfMs(p.lastAttemptAt));

  // Missed days: Mon..yesterday with no activity (today is still in progress).
  const missedDays: string[] = [];
  for (let d = new Date(weekStartDate); d.getTime() < new Date(dateKey(now)).getTime(); d = addDays(d, 1)) {
    if (!activeDays.has(dateKey(d))) missedDays.push(dateKey(d));
  }

  // Slice B: when the full-archive summary is available, the "what
  // improved" figures come from it — the loaded-games week-over-week
  // math below is not computed at all (no second source of truth).
  const archiveImproved = improvedFromArchive(input.archive ?? null);
  const thisBpg = archiveImproved ? null : blundersPerGame(thisWeekAnalyses);
  const lastBpg = archiveImproved ? null : blundersPerGame(lastWeekAnalyses);
  const thisRating = archiveImproved ? null : avgRating(thisWeekAnalyses);
  const lastRating = archiveImproved ? null : avgRating(lastWeekAnalyses);
  const ratingDelta =
    thisRating !== null && lastRating !== null ? thisRating - lastRating : null;

  const unfinishedTasks = planTasks.filter((t) => !t.completed);
  const carriedOver = findUncarriedTasks(input.prevPlan, input.currentPlan);

  const leakItems = input.leakDecay?.items ?? [];
  const leaksImproving = archiveImproved
    ? archiveImproved.leaksImproving
    : leakItems.filter((i) => i.status === 'improving').length;
  const leaksWorsening = archiveImproved
    ? archiveImproved.leaksWorsening
    : leakItems.filter((i) => i.status === 'worsening').length;

  const hasEnoughData =
    thisWeekGames.length + lastWeekGames.length >= 2 ||
    planTasks.length > 0 ||
    weekLogDays.length > 0 ||
    touchedPuzzles.length > 0;

  // Next-week focus, grounded in the week's data (first matching rule wins).
  // Slice B: the archive's single weekly focus wins over the local rules —
  // it is the one leak the full library says to fix next.
  let nextFocus: string;
  const nextPriorities: string[] = [];
  const archiveFocus = input.archive?.weeklyFocus;
  if (archiveFocus?.label) {
    nextFocus = archiveFocus.reason
      ? `This week's one focus: ${archiveFocus.label} — ${archiveFocus.reason}`
      : `This week's one focus: ${archiveFocus.label}.`;
    if (unfinishedTasks.length > 0) {
      nextPriorities.push(
        `Finish the ${unfinishedTasks.length} unfinished task${unfinishedTasks.length === 1 ? '' : 's'} from this week too — they carry over into next week's plan.`,
      );
    }
  } else if (unfinishedTasks.length > 0) {
    nextFocus = `Finish the ${unfinishedTasks.length} unfinished task${unfinishedTasks.length === 1 ? '' : 's'} from this week — they carry over into next week's plan.`;
    nextPriorities.push('Carried-over tasks are already in next week’s plan; do them first.');
  } else if (leaksWorsening > 0) {
    const worst = leakItems.find((i) => i.status === 'worsening');
    nextFocus = worst
      ? `Your ${worst.label} leak is getting worse (${worst.olderPerGame.toFixed(2)} → ${worst.newerPerGame.toFixed(2)} errors/game) — make it next week's focus.`
      : 'A leak is getting worse — make it next week’s focus.';
    nextPriorities.push('One short drill on the worsening leak each day beats one long session.');
  } else if (thisBpg !== null && lastBpg !== null && thisBpg > lastBpg) {
    nextFocus = `Blunders per game rose from ${lastBpg.toFixed(2)} to ${thisBpg.toFixed(2)} this week — next week is about slowing down on quiet moves.`;
    nextPriorities.push('Review one flagged game per day and ask what the opponent is threatening before you move.');
  } else if (missedDays.length >= 2) {
    nextFocus = `You missed ${missedDays.length} days this week — next week, aim for short daily sessions instead of long ones.`;
    nextPriorities.push('Even one puzzle a day keeps the streak alive.');
  } else if (leaksImproving > 0) {
    nextFocus = 'Keep doing what worked — a leak is shrinking. Next week, hold the same routine and add one harder drill.';
    nextPriorities.push('Re-test the improving leak to lock it in.');
  } else {
    nextFocus = 'No clear trend yet — next week, complete the plan and analyse at least a few games so the check-in has something to measure.';
    nextPriorities.push('Analyse games in Review first; the check-in measures what you actually played.');
  }
  if (carriedOver.length > 0 && unfinishedTasks.length === 0) {
    nextPriorities.push(`${carriedOver.length} task${carriedOver.length === 1 ? '' : 's'} from last week are still waiting and are not in this plan yet.`);
  }

  const weekLabel = weekStartDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });

  return {
    weekStart,
    weekLabel,
    hasEnoughData,
    notEnoughDataReason: hasEnoughData
      ? null
      : 'No games or training recorded yet this week — analyse a game or do a drill to start your first check-in.',
    trained: {
      gamesPlayed: thisWeekGames.length,
      gamesAnalysed: thisWeekAnalyses.length,
      puzzlesAttempted: logTotal.puzzles,
      puzzlesTouched: touchedPuzzles.length,
      lessonsCompleted: logTotal.lessons,
      drillsDone: logTotal.drills + touchedPuzzles.length,
      planTasksDone,
      planTasksTotal: planTasks.length,
      activeDays: activeDays.size,
      minutesTracked: logTotal.minutes,
      breaksTaken: logTotal.breaks,
      logHasEntries: Object.keys(input.trainingLog).length > 0,
    },
    improved: archiveImproved ?? {
      ratingDelta,
      winRateThisWeek: winRate(thisWeekAnalyses.length > 0 ? thisWeekAnalyses : thisWeekGames),
      winRateLastWeek: winRate(lastWeekAnalyses.length > 0 ? lastWeekAnalyses : lastWeekGames),
      blundersPerGameThisWeek: thisBpg,
      blundersPerGameLastWeek: lastBpg,
      leaksImproving,
      leaksWorsening,
    },
    slipped: {
      unfinishedTasks,
      missedDays,
      missedDayCount: missedDays.length,
    },
    nextFocus,
    nextPriorities,
    carriedOver,
  };
}
