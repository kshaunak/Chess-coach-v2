/**
 * planFeatures.ts — Plan-tab features (worker 2 batch).
 *
 * A human coach plans training around the student's available time,
 * checks homework, balances the training mix, revises the aim, and
 * gives off-screen board work. These five features do that on the Plan
 * tab, using only data the app already has:
 *
 *   1. Daily time-aware training session (localStorage settings + day
 *      plan, sized to the user's available minutes).
 *   2. Homework that gets checked — the advisor's nextSteps
 *      (RECOMMENDED_OPENINGS) matched against games actually played
 *      in the archive since the assignment was set.
 *   3. Training-mix balance over the last 7 days from the training
 *      log, puzzle attempts and games played. Endgames are NOT
 *      tracked by the app anywhere, so the UI says so instead of
 *      inventing a number.
 *   4. Aim review — rating now vs the earliest snapshot, with a
 *      raise-the-aim / plateaued / on-track verdict.
 *   5. Board homework — one position a day for the physical board,
 *      deterministic per date, preferring the user's own flagged
 *      moves and falling back to a London lesson position.
 *
 * Honesty rules, same as the rest of the app: no number is shown
 * unless it comes from the archive, analyses, puzzleProgress,
 * snapshots, or activity the app itself recorded. Anything that
 * cannot be observed is labelled "not tracked yet".
 *
 * Pure helpers + localStorage persistence only — no network, no
 * database writes, no edits to App.tsx or other workers' files.
 */

import { Chess } from 'chess.js';
import { RECOMMENDED_OPENINGS, dominantTimeClassFromArchive } from './repertoireAdvisor.ts';
import { buildLondonLearnSteps, fenAfterSans, parseSanLine } from './londonLearn.ts';
import {
  computeStreak,
  dateKey,
  type TrainingLog,
} from './weeklyCheckIn.ts';
import type { ArchiveSummary } from './archiveSummary.ts';
import type {
  GameAnalysisResult,
  ProgressSnapshot,
  PuzzleProgress,
  StoredGameHeader,
} from '../types/chess.ts';

// ---------------------------------------------------------------------------
// localStorage helpers (guarded — private mode / quota failures just
// mean the setting does not persist, never a crash)
// ---------------------------------------------------------------------------

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Persistence is a nicety, not a requirement.
  }
}

function dayOfYear(d: Date): number {
  const start = new Date(d.getFullYear(), 0, 0);
  return Math.floor((d.getTime() - start.getTime()) / 86400000);
}

// ---------------------------------------------------------------------------
// 1. Daily time-aware training session
// ---------------------------------------------------------------------------

export type SessionItemKind =
  | 'blunder_drill'
  | 'puzzles'
  | 'learn_step'
  | 'opening_practice'
  | 'rapid_game';

export interface SessionItemDef {
  id: SessionItemKind;
  label: string;
  minutes: number;
  detail: string;
  /** Training-mix area this item works, for the neglected-area boost. */
  mixArea: 'tactics' | 'openings' | 'play' | null;
}

export const SESSION_ITEM_DEFS: Record<SessionItemKind, SessionItemDef> = {
  blunder_drill: {
    id: 'blunder_drill',
    label: 'Drill your own blunders',
    minutes: 5,
    detail: 'Train tab → My blunders. Work through your flagged moves and find the fix, not your old move.',
    mixArea: 'tactics',
  },
  puzzles: {
    id: 'puzzles',
    label: 'Lichess puzzles',
    minutes: 5,
    detail: 'Train tab → Lichess puzzles. Five minutes of tactics keeps the pattern recognition warm.',
    mixArea: 'tactics',
  },
  learn_step: {
    id: 'learn_step',
    label: 'Learn the London — one step',
    minutes: 10,
    detail: 'The Learn flow lives in the Openings tab (Learn the London). Open Train, then switch to Openings and do the next step.',
    mixArea: 'openings',
  },
  opening_practice: {
    id: 'opening_practice',
    label: 'Opening practice vs the bot',
    minutes: 10,
    detail: 'The opening trainer lives in the Openings tab (Practice an opening). Play one of your recommended lines from the tabiya.',
    mixArea: 'openings',
  },
  rapid_game: {
    id: 'rapid_game',
    label: 'Play one rapid game',
    minutes: 15,
    detail: 'Play a real game — ideally in one of your recommended openings, so the homework counts too.',
    mixArea: 'play',
  },
};

/** Default order a session is filled in when nothing is neglected. */
const DEFAULT_SESSION_ORDER: SessionItemKind[] = [
  'blunder_drill',
  'puzzles',
  'learn_step',
  'opening_practice',
  'rapid_game',
];

const SESSION_SETTINGS_KEY = 'chesscoach_plan_session_settings_v1';
const SESSION_DAY_PLAN_KEY = 'chesscoach_plan_session_day_v1';
const SESSION_DONE_DAYS_KEY = 'chesscoach_plan_session_done_v1';

export interface DailySessionSettings {
  /** Minutes the user has today. Default 20, clamped to 5–120. */
  availableMinutes: number;
}

export function loadSessionSettings(): DailySessionSettings {
  const stored = readJson<DailySessionSettings>(SESSION_SETTINGS_KEY);
  const minutes = stored?.availableMinutes;
  if (typeof minutes === 'number' && Number.isFinite(minutes)) {
    return { availableMinutes: Math.min(120, Math.max(5, Math.round(minutes))) };
  }
  return { availableMinutes: 20 };
}

export function saveSessionSettings(settings: DailySessionSettings): void {
  writeJson(SESSION_SETTINGS_KEY, {
    availableMinutes: Math.min(120, Math.max(5, Math.round(settings.availableMinutes))),
  });
}

export interface DaySessionPlan {
  date: string;
  availableMinutes: number;
  itemIds: SessionItemKind[];
  /** Item ids the user has ticked off today. */
  doneItemIds: string[];
}

/**
 * Assemble a session sized to `availableMinutes`. Items for the
 * neglected mix area go first; the rest fill in the default order.
 * A blunder drill is only offered when there are analysed flagged
 * moves to drill (otherwise the puzzles take its place).
 */
export function buildDailySession(
  availableMinutes: number,
  neglectedArea: 'tactics' | 'openings' | 'play' | null,
  hasBlunders: boolean,
): SessionItemKind[] {
  const budget = Math.max(5, availableMinutes);
  const ordered = [...DEFAULT_SESSION_ORDER].sort((a, b) => {
    const aNeg = neglectedArea !== null && SESSION_ITEM_DEFS[a].mixArea === neglectedArea ? 0 : 1;
    const bNeg = neglectedArea !== null && SESSION_ITEM_DEFS[b].mixArea === neglectedArea ? 0 : 1;
    return aNeg - bNeg;
  });
  const picked: SessionItemKind[] = [];
  let remaining = budget;
  for (const id of ordered) {
    if (id === 'blunder_drill' && !hasBlunders) continue;
    const def = SESSION_ITEM_DEFS[id];
    if (def.minutes <= remaining) {
      picked.push(id);
      remaining -= def.minutes;
    }
  }
  // The budget always fits at least one 5-minute item (min 5), but if
  // the only 5-minute items were skipped (no blunders + puzzles
  // somehow excluded), fall back to puzzles so the day is never empty.
  if (picked.length === 0) picked.push('puzzles');
  return picked;
}

export function loadDaySession(today: string): DaySessionPlan | null {
  const all = readJson<Record<string, DaySessionPlan>>(SESSION_DAY_PLAN_KEY) ?? {};
  const plan = all[today];
  if (!plan || !Array.isArray(plan.itemIds) || plan.itemIds.length === 0) return null;
  return { ...plan, doneItemIds: Array.isArray(plan.doneItemIds) ? plan.doneItemIds : [] };
}

export function saveDaySession(plan: DaySessionPlan): void {
  const all = readJson<Record<string, DaySessionPlan>>(SESSION_DAY_PLAN_KEY) ?? {};
  writeJson(SESSION_DAY_PLAN_KEY, { ...all, [plan.date]: plan });
}

/** Days on which the whole session was completed (for the streak). */
export function loadSessionDoneDays(): Record<string, true> {
  return readJson<Record<string, true>>(SESSION_DONE_DAYS_KEY) ?? {};
}

function saveSessionDoneDays(days: Record<string, true>): void {
  writeJson(SESSION_DONE_DAYS_KEY, days);
}

export function markSessionDayDone(date: string, done: boolean): void {
  const days = loadSessionDoneDays();
  if (done) days[date] = true;
  else delete days[date];
  saveSessionDoneDays(days);
}

/** Consecutive days ending today/yesterday on which the full session was done. */
export function sessionStreak(now = new Date()): ReturnType<typeof computeStreak> {
  return computeStreak(Object.keys(loadSessionDoneDays()), now);
}

// ---------------------------------------------------------------------------
// 2. Homework that gets checked
// ---------------------------------------------------------------------------

export interface MatchedHomeworkGame {
  gameId: string;
  opponent: string;
  date: string;
  result: 'win' | 'loss' | 'draw';
  url: string;
  timeClass: string;
}

export interface HomeworkAssignment {
  id: string;
  openingName: string;
  colour: 'white' | 'black';
  firstMoves: string;
  firstMoveSans: string[];
  target: number;
  timeClass: string | null;
  nextStepText: string;
  /** Date the assignment started counting from (first shown). */
  setDate: string;
  /** False when the step cannot be matched to games reliably. */
  tracked: boolean;
  progress: number;
  matchedGames: MatchedHomeworkGame[];
}

const HOMEWORK_SET_KEY = 'chesscoach_plan_homework_set_v1';

interface HomeworkSetRecord {
  setDate: string;
  target: number;
}

/** "Play 5 rapid games ..." → { count: 5, timeClass: 'rapid' }. */
function parseHomeworkTarget(nextStep: string): { count: number; timeClass: string | null } {
  const match = /Play\s+(\d+)\s+(\w+)\s+games/i.exec(nextStep);
  if (!match) return { count: 5, timeClass: null };
  const count = Number.parseInt(match[1], 10);
  return {
    count: Number.isFinite(count) && count > 0 ? count : 5,
    timeClass: match[2] ? match[2].toLowerCase() : null,
  };
}

function loadHomeworkSetDates(): Record<string, HomeworkSetRecord> {
  return readJson<Record<string, HomeworkSetRecord>>(HOMEWORK_SET_KEY) ?? {};
}

/**
 * The advisor's nextSteps become assignments the first time the Plan
 * tab shows them. The set date is when counting starts — games played
 * before it do not count, so the progress is a real "since you were
 * asked" figure, not a back-filled one.
 */
export function ensureHomeworkSetDates(today: string): Record<string, HomeworkSetRecord> {
  const stored = loadHomeworkSetDates();
  let changed = false;
  for (const opening of RECOMMENDED_OPENINGS) {
    if (!stored[opening.id]) {
      stored[opening.id] = {
        setDate: today,
        target: parseHomeworkTarget(opening.nextStep).count,
      };
      changed = true;
    }
  }
  if (changed) writeJson(HOMEWORK_SET_KEY, stored);
  return stored;
}

function sansFromHeader(game: StoredGameHeader): string[] {
  return (game.openingSanLine ?? '').split(' ').filter(Boolean);
}

function sansFromAnalysis(game: GameAnalysisResult): string[] {
  return (game.openingMoves ?? []).map((m) => m.san).filter(Boolean);
}

function matchesOpening(
  gameSans: string[],
  firstSans: string[],
  colour: 'white' | 'black',
  playerColor: string,
  gameTimeClass: string,
  wantedTimeClass: string | null,
  gameEndMs: number,
  setStartMs: number,
): boolean {
  if (playerColor !== colour) return false;
  if (wantedTimeClass && gameTimeClass.toLowerCase() !== wantedTimeClass) return false;
  if (gameEndMs < setStartMs) return false;
  if (gameSans.length < firstSans.length) return false;
  for (let i = 0; i < firstSans.length; i += 1) {
    if (gameSans[i] !== firstSans[i]) return false;
  }
  return true;
}

export function computeHomework(
  archivedGames: StoredGameHeader[],
  analyses: GameAnalysisResult[],
  today: string,
): HomeworkAssignment[] {
  const setDates = ensureHomeworkSetDates(today);
  return RECOMMENDED_OPENINGS.map((opening) => {
    const firstSans = parseSanLine(opening.firstMoves);
    const record = setDates[opening.id];
    const { count, timeClass } = parseHomeworkTarget(opening.nextStep);
    const target = record?.target ?? count;
    const setDate = record?.setDate ?? today;
    const setStartMs = new Date(`${setDate}T00:00:00`).getTime();
    const tracked = firstSans.length >= 2;
    const matched = new Map<string, MatchedHomeworkGame>();
    if (tracked) {
      for (const g of archivedGames) {
        if (
          matchesOpening(
            sansFromHeader(g),
            firstSans,
            opening.colour,
            g.playerColor,
            g.timeClass,
            timeClass,
            g.endTime * 1000,
            setStartMs,
          )
        ) {
          matched.set(g.gameId, {
            gameId: g.gameId,
            opponent: g.opponent,
            date: g.date,
            result: g.result,
            url: g.url,
            timeClass: g.timeClass,
          });
        }
      }
      for (const g of analyses) {
        if (matched.has(g.gameId)) continue;
        if (
          matchesOpening(
            sansFromAnalysis(g),
            firstSans,
            opening.colour,
            g.playerColor,
            g.timeClass,
            timeClass,
            g.endTime * 1000,
            setStartMs,
          )
        ) {
          matched.set(g.gameId, {
            gameId: g.gameId,
            opponent: g.opponent,
            date: g.date,
            result: g.result,
            url: g.url,
            timeClass: g.timeClass,
          });
        }
      }
    }
    const matchedGames = [...matched.values()].sort((a, b) => b.date.localeCompare(a.date));
    return {
      id: opening.id,
      openingName: opening.name,
      colour: opening.colour,
      firstMoves: opening.firstMoves,
      firstMoveSans: firstSans,
      target,
      timeClass,
      nextStepText: opening.nextStep,
      setDate,
      tracked,
      progress: matchedGames.length,
      matchedGames,
    };
  });
}

// ---------------------------------------------------------------------------
// 3. Training-mix balance (last 7 days)
// ---------------------------------------------------------------------------

export type MixArea = 'tactics' | 'openings' | 'endgames' | 'play';

/** Mix areas the app can actually observe — endgames is excluded, so
    it can never be named the neglected area. */
export type NeglectedArea = Exclude<MixArea, 'endgames'>;

export interface MixBucket {
  area: MixArea;
  label: string;
  /** null = not tracked by the app (endgames). Never invent a number. */
  count: number | null;
  detail: string;
}

export interface TrainingMix {
  buckets: MixBucket[];
  /** Tracked area with the least activity, or null when there is no data. */
  neglected: NeglectedArea | null;
  hasAnyData: boolean;
  windowLabel: string;
}

export function computeTrainingMix(input: {
  trainingLog: TrainingLog;
  puzzleProgress: Record<string, PuzzleProgress>;
  archivedGames: StoredGameHeader[];
  now?: Date;
}): TrainingMix {
  const now = input.now ?? new Date();
  const windowStart = new Date(now);
  windowStart.setHours(0, 0, 0, 0);
  windowStart.setDate(windowStart.getDate() - 6);
  const windowStartMs = windowStart.getTime();
  const windowStartKey = dateKey(windowStart);

  let puzzles = 0;
  let drills = 0;
  let lessons = 0;
  for (const [key, day] of Object.entries(input.trainingLog)) {
    if (key < windowStartKey) continue;
    puzzles += day.puzzles ?? 0;
    drills += day.drills ?? 0;
    lessons += day.lessons ?? 0;
  }
  // Puzzle attempts the log may have missed (e.g. recorded before the
  // log existed) still count as tactics work when attempted this week.
  // They are already in the log when recorded through the app, so only
  // count attempts the log has no record of: distinct puzzle keys
  // attempted in the window beyond the log's puzzle count is not
  // knowable per-key, so use the larger of the two as the tactics
  // attempt count rather than adding them (which would double-count).
  const distinctPuzzlesTouched = Object.values(input.puzzleProgress).filter(
    (p) => p.lastAttemptAt >= windowStartMs,
  ).length;
  const tactics = Math.max(puzzles + drills, distinctPuzzlesTouched);

  const gamesPlayed = input.archivedGames.filter((g) => g.endTime * 1000 >= windowStartMs).length;

  const buckets: MixBucket[] = [
    {
      area: 'tactics',
      label: 'Tactics & drills',
      count: tactics,
      detail: 'Puzzle attempts and blunder drills the app recorded.',
    },
    {
      area: 'openings',
      label: 'Openings',
      count: lessons,
      detail: 'London Learn steps and study tasks completed.',
    },
    {
      area: 'endgames',
      label: 'Endgames',
      count: null,
      detail: 'Not tracked yet — the app does not record endgame drill sessions separately, so there is no number to show.',
    },
    {
      area: 'play',
      label: 'Play',
      count: gamesPlayed,
      detail: 'Games played (any time control) in the last 7 days.',
    },
  ];

  const hasAnyData = buckets.some((b) => (b.count ?? 0) > 0);
  let neglected: NeglectedArea | null = null;
  if (hasAnyData) {
    // Lowest tracked count wins; ties break towards tactics, then
    // openings, then play, so the suggestion is stable.
    const tracked = buckets.filter((b) => b.count !== null) as Array<MixBucket & { count: number }>;
    tracked.sort((a, b) => a.count - b.count);
    const lowest = tracked[0].count;
    const tied = tracked.filter((b) => b.count === lowest);
    const order: NeglectedArea[] = ['tactics', 'openings', 'play'];
    tied.sort((a, b) => order.indexOf(a.area as NeglectedArea) - order.indexOf(b.area as NeglectedArea));
    neglected = tied[0].area as NeglectedArea;
  }

  return {
    buckets,
    neglected,
    hasAnyData,
    windowLabel: `Last 7 days (${windowStart.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} – ${now.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })})`,
  };
}

// ---------------------------------------------------------------------------
// 4. Aim review (monthly)
// ---------------------------------------------------------------------------

export type AimVerdict = 'raise-aim' | 'plateau' | 'on-track';

export interface AimReview {
  state: 'ready' | 'not-enough-history';
  currentRating: number | null;
  baselineRating: number | null;
  baselineDate: string | null;
  timeClass: string | null;
  delta: number | null;
  spanDays: number | null;
  trendPerMonth: number | null;
  aimRating: number | null;
  verdict: AimVerdict | null;
  suggestion: string;
}

const RATING_UP_THRESHOLD = 20;
const PLATEAU_SPAN_DAYS = 30;
const PLATEAU_DELTA = 10;

export function computeAimReview(
  snapshots: ProgressSnapshot[],
  archive: ArchiveSummary | null,
  now = new Date(),
): AimReview {
  const timeClass =
    dominantTimeClassFromArchive(archive) ?? 'blitz';
  const ratingOf = (s: ProgressSnapshot): number | null => {
    const value = s.ratings?.[timeClass as keyof ProgressSnapshot['ratings']];
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  };
  const withRating = snapshots
    .map((s) => ({ snapshot: s, rating: ratingOf(s) }))
    .filter((x): x is { snapshot: ProgressSnapshot; rating: number } => x.rating !== null)
    .sort((a, b) => a.snapshot.timestamp - b.snapshot.timestamp);

  const currentRating =
    archive?.currentRating ?? withRating[withRating.length - 1]?.rating ?? null;
  const baseline = withRating[0] ?? null;
  const trendPerMonth =
    typeof archive?.ratingTrendPerMonth === 'number' ? archive.ratingTrendPerMonth : null;
  const aimRating =
    typeof archive?.aimRating === 'number' ? archive.aimRating : null;

  if (!baseline || currentRating === null) {
    return {
      state: 'not-enough-history',
      currentRating,
      baselineRating: null,
      baselineDate: null,
      timeClass,
      delta: null,
      spanDays: null,
      trendPerMonth,
      aimRating,
      verdict: null,
      suggestion:
        'There is no rating history to review yet — snapshots build up as you play and sync, so check back after a few weeks of games.',
    };
  }

  const spanDays = Math.max(
    0,
    Math.floor((now.getTime() - baseline.snapshot.timestamp) / 86400000),
  );
  const delta = currentRating - baseline.rating;
  if (spanDays < 14) {
    return {
      state: 'not-enough-history',
      currentRating,
      baselineRating: baseline.rating,
      baselineDate: baseline.snapshot.date,
      timeClass,
      delta,
      spanDays,
      trendPerMonth,
      aimRating,
      verdict: null,
      suggestion: `Only ${spanDays} day${spanDays === 1 ? '' : 's'} of rating history so far — an aim review needs at least two weeks before it can say anything honest.`,
    };
  }

  let verdict: AimVerdict;
  let suggestion: string;
  if (delta >= RATING_UP_THRESHOLD) {
    verdict = 'raise-aim';
    const nextAim = aimRating !== null ? aimRating + delta : currentRating + 50;
    suggestion =
      `Your ${timeClass} rating is up ${delta} points since ${baseline.snapshot.date} (${baseline.rating} → ${currentRating}). ` +
      `A coach would move the aim: the old target${aimRating !== null ? ` of ${aimRating}` : ''} is nearly caught, so aim for ${nextAim} next and keep the same routine that got you here.`;
  } else if (spanDays >= PLATEAU_SPAN_DAYS && Math.abs(delta) <= PLATEAU_DELTA) {
    verdict = 'plateau';
    suggestion =
      `Your ${timeClass} rating has barely moved in ${spanDays} days (${baseline.rating} → ${currentRating}, ${delta >= 0 ? '+' : ''}${delta}). ` +
      `That is a method problem, not an effort problem: change one thing — work the single focus leak in the weekly plan, or shift time towards the training area you have neglected most — instead of playing more of the same games.`;
  } else {
    verdict = 'on-track';
    suggestion =
      `Your ${timeClass} rating is ${delta >= 0 ? '+' : ''}${delta} over ${spanDays} days (${baseline.rating} → ${currentRating}). ` +
      `Keep the method: finish the weekly plan, drill the focus leak, and let the next review judge it.`;
  }

  return {
    state: 'ready',
    currentRating,
    baselineRating: baseline.rating,
    baselineDate: baseline.snapshot.date,
    timeClass,
    delta,
    spanDays,
    trendPerMonth,
    aimRating,
    verdict,
    suggestion,
  };
}

// ---------------------------------------------------------------------------
// 5. Board homework — one position a day for the physical board
// ---------------------------------------------------------------------------

export interface BoardHomeworkPosition {
  fen: string;
  sideToMove: 'white' | 'black';
  /** e.g. "White to play — find the best move" */
  task: string;
  bestMoveSan: string | null;
  playedMoveSan: string | null;
  sourceLabel: string;
  gameId?: string;
  moveNumber?: number;
}

const BOARD_HOMEWORK_KEY = 'chesscoach_plan_board_homework_v1';
const BOARD_HOMEWORK_DONE_KEY = 'chesscoach_plan_board_homework_done_v1';

function fenIsLegal(fen: string): boolean {
  try {
    new Chess(fen);
    return true;
  } catch {
    return false;
  }
}

function bestMoveIsLegal(fen: string, san: string): boolean {
  try {
    const chess = new Chess(fen);
    return chess.move(san) !== null;
  } catch {
    return false;
  }
}

function candidatesFromGames(games: GameAnalysisResult[]): BoardHomeworkPosition[] {
  const seen = new Set<string>();
  const blunders: BoardHomeworkPosition[] = [];
  const mistakes: BoardHomeworkPosition[] = [];
  for (const game of games) {
    for (const move of game.flaggedMoves ?? []) {
      if (move.classification !== 'blunder' && move.classification !== 'mistake') continue;
      if (!move.fenBefore || !move.bestMoveSan) continue;
      if (seen.has(move.fenBefore)) continue;
      if (!fenIsLegal(move.fenBefore)) continue;
      if (!bestMoveIsLegal(move.fenBefore, move.bestMoveSan)) continue;
      seen.add(move.fenBefore);
      const side: 'white' | 'black' = move.playerColor === 'black' ? 'black' : 'white';
      const entry: BoardHomeworkPosition = {
        fen: move.fenBefore,
        sideToMove: side,
        task: `${side === 'white' ? 'White' : 'Black'} to play — find the best move`,
        bestMoveSan: move.bestMoveSan,
        playedMoveSan: move.playedMoveSan,
        sourceLabel: `Your ${move.classification} vs ${game.opponent} (move ${move.moveNumber}, ${game.date})`,
        gameId: game.gameId,
        moveNumber: move.moveNumber,
      };
      if (move.classification === 'blunder') blunders.push(entry);
      else mistakes.push(entry);
    }
  }
  // Blunders first — they are the positions with the most to learn from.
  return [...blunders, ...mistakes];
}

function candidatesFromLondonLessons(): BoardHomeworkPosition[] {
  const out: BoardHomeworkPosition[] = [];
  for (const step of buildLondonLearnSteps()) {
    const question = step.try?.question;
    if (!question) continue;
    const fen = fenAfterSans(question.positionSans);
    if (!fen || !fenIsLegal(fen)) continue;
    if (!bestMoveIsLegal(fen, question.answerSan)) continue;
    out.push({
      fen,
      sideToMove: 'white',
      task: 'White to play — find the London answer',
      bestMoveSan: question.answerSan,
      playedMoveSan: null,
      sourceLabel: `London lesson: ${question.title}`,
    });
  }
  return out;
}

/**
 * Deterministic pick for the day: the day-of-year indexes into the
 * pool, so the position is stable within a day. Own flagged moves
 * first; London lesson positions when there are none.
 */
export function pickBoardHomework(date: Date, games: GameAnalysisResult[]): BoardHomeworkPosition | null {
  const pool = candidatesFromGames(games);
  if (pool.length > 0) return pool[dayOfYear(date) % pool.length];
  const lessons = candidatesFromLondonLessons();
  if (lessons.length > 0) return lessons[dayOfYear(date) % lessons.length];
  return null;
}

export function loadBoardHomework(today: string): BoardHomeworkPosition | null {
  const all = readJson<Record<string, BoardHomeworkPosition>>(BOARD_HOMEWORK_KEY) ?? {};
  return all[today] ?? null;
}

export function saveBoardHomework(today: string, position: BoardHomeworkPosition): void {
  const all = readJson<Record<string, BoardHomeworkPosition>>(BOARD_HOMEWORK_KEY) ?? {};
  writeJson(BOARD_HOMEWORK_KEY, { ...all, [today]: position });
}

export function loadBoardHomeworkDone(today: string): boolean {
  const all = readJson<Record<string, boolean>>(BOARD_HOMEWORK_DONE_KEY) ?? {};
  return all[today] === true;
}

export function saveBoardHomeworkDone(today: string, done: boolean): void {
  const all = readJson<Record<string, boolean>>(BOARD_HOMEWORK_DONE_KEY) ?? {};
  writeJson(BOARD_HOMEWORK_DONE_KEY, { ...all, [today]: done });
}
