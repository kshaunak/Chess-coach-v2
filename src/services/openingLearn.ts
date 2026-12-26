/**
 * Generic opening-learn service — the Learn flow for all four
 * advisor-recommended openings (London, Italian, Caro-Kann, Slav).
 *
 * A human coach teaches an opening ideas-first: the tabiya and what
 * each piece is for, then the opponent's tries one at a time, then
 * guided positions where the student finds the move, then supervised
 * practice, then a review of the student's own games in the opening.
 * This module is the generic shape of that flow; each opening
 * supplies its lesson content as a `LearnContent` object.
 *
 * London's content is adapted from its original module
 * (services/londonLearn.ts), which stays the source of truth for the
 * London lesson — the adapter below reads the same steps, so the
 * London flow is unchanged. The Italian, Caro-Kann and Slav contents
 * live in services/learnContent.ts.
 *
 * Chess rule for everything in here: every encoded line is replayed
 * with chess.js by scripts/verify-learn-content.ts — a line that is
 * not legal does not ship.
 *
 * Content sources, never duplicated:
 * - The advisor's entry (firstMoves, mainLine, why, drill, nextStep)
 *   in repertoireAdvisor.ts is read at runtime and drives the ideas step.
 * - The opening plan card (corePlan, keySquares, pawnBreaks,
 *   trapToAvoid) lives in data/openingPlans.ts and is read by the
 *   panel, not copied here.
 */

import { Chess } from 'chess.js';
import { RECOMMENDED_OPENINGS } from './repertoireAdvisor.ts';
import {
  buildLondonLearnSteps,
  checkLondonIdeas,
  fenAfterSans,
  fensForSans,
  LEARN_MASTERED_RUNS,
  parseSanLine,
} from './londonLearn.ts';
import {
  caroKannLearnContent,
  italianLearnContent,
  qgdSlavLearnContent,
} from './learnContent.ts';

export { fenAfterSans, fensForSans, LEARN_MASTERED_RUNS, parseSanLine };

/** One guided question: a decision point with a position, a taught answer, and why it works. */
export interface LearnQuestion {
  id: string;
  /** Short label, e.g. "Answer 2...c5". */
  title: string;
  /** The coach's prompt, shown above the board. */
  prompt: string;
  /** What the opponent is threatening — the "why you must answer" text. */
  threat: string;
  /** SANs from the starting position to the decision position. */
  positionSans: string[];
  /** The taught answer (SAN). */
  answerSan: string;
  /** Other answers the coach accepts, with a short note each. */
  acceptedSans?: { san: string; note: string }[];
  /** Why the answer works — shown after a correct answer. */
  whyItWorks: string;
  /** Continuation from the decision position, starting with the answer. */
  continuationSans: string[];
}

/** One opponent's try: a mini-lesson plus its question. */
export interface LearnTry {
  id: string;
  title: string;
  subtitle: string;
  /** The mini-lesson: what the opponent is trying, and the idea behind the answer. */
  lesson: string;
  question: LearnQuestion;
}

export type LearnStepKind = 'ideas' | 'try' | 'practice' | 'review';

export interface LearnStep {
  id: string;
  kind: LearnStepKind;
  title: string;
  subtitle: string;
  /** Ideas step: SANs of the full setup, step-through-able on the board. */
  setupSans?: string[];
  /** Ideas step: the key points, in the order the coach teaches them. */
  keyPoints?: string[];
  try?: LearnTry;
}

/** One opening idea, checked mechanically from the student's SANs. */
export interface IdeaCheck {
  id: string;
  label: string;
  done: boolean;
}

/**
 * The full lesson for one opening. `colour` is the student's colour:
 * White openings teach White's moves, Black openings teach Black's.
 * `checkIdeas` receives the student's moves in order (full SANs) and
 * reports which of the opening's ideas actually happened.
 */
export interface LearnContent {
  /** Stable id: 'london' | 'italian' | 'caro-kann' | 'qgd-slav'. */
  id: string;
  /** The advisor entry this lesson teaches ('white-london', …). */
  advisorId: string;
  /** Display name, e.g. "London System". */
  name: string;
  /** The student's colour in this opening. */
  colour: 'white' | 'black';
  /**
   * localStorage key infix for mastery + saved step
   * (`chess_coach_learn_<masteryKey>_v1`). London's is 'london', so
   * its stored progress is preserved exactly.
   */
  masteryKey: string;
  /** Name passed to findOpeningPlan for the plan card. */
  planName: string;
  /** First moves of the tabiya, e.g. "1. d4 d5 2. Bf4". */
  tabiyaFirstMoves: string;
  /** Archive search terms for the student's own games in this opening. */
  ownGamesSearchTerms: string[];
  /** SANs of the full setup, from the starting position (ideas step). */
  setupSans: string[];
  /** The key points, in the order the coach teaches them. */
  keyPoints: string[];
  ideasTitle: string;
  ideasSubtitle: string;
  practiceTitle: string;
  practiceSubtitle: string;
  reviewTitle: string;
  reviewSubtitle: string;
  /** The opponent's tries, in the order the coach teaches them. */
  tries: LearnTry[];
  /** Did the opening's ideas happen in this game? */
  checkIdeas: (studentSans: string[]) => IdeaCheck[];
}

/**
 * The lesson, in the order a coach teaches it: the ideas, then one
 * opponent's try at a time, then supervised practice, then a review
 * of the student's own games. The revisit step is not in this list —
 * the panel inserts it before practice whenever a question is still
 * waiting for a correct answer.
 */
export function buildLearnSteps(content: LearnContent): LearnStep[] {
  return [
    {
      id: 'ideas',
      kind: 'ideas',
      title: content.ideasTitle,
      subtitle: content.ideasSubtitle,
      setupSans: content.setupSans,
      keyPoints: content.keyPoints,
    },
    ...content.tries.map((t): LearnStep => ({
      id: t.id,
      kind: 'try',
      title: t.title,
      subtitle: t.subtitle,
      try: t,
    })),
    {
      id: 'practice',
      kind: 'practice',
      title: content.practiceTitle,
      subtitle: content.practiceSubtitle,
    },
    {
      id: 'review',
      kind: 'review',
      title: content.reviewTitle,
      subtitle: content.reviewSubtitle,
    },
  ];
}

/** The advisor entry this lesson teaches. */
export function recommendedOpeningFor(content: LearnContent) {
  return RECOMMENDED_OPENINGS.find((o) => o.id === content.advisorId) ?? null;
}

/**
 * The London lesson, adapted from its original module: the same
 * steps, the same tries, the same idea checks — read, never copied.
 * `masteryKey: 'london'` keeps its stored progress under the exact
 * keys the London-only flow used.
 */
export const londonLearnContent: LearnContent = (() => {
  const steps = buildLondonLearnSteps();
  const ideas = steps.find((s) => s.kind === 'ideas');
  const practice = steps.find((s) => s.kind === 'practice');
  const review = steps.find((s) => s.kind === 'review');
  return {
    id: 'london',
    advisorId: 'white-london',
    name: 'London System',
    colour: 'white',
    masteryKey: 'london',
    planName: 'London System',
    tabiyaFirstMoves: '1. d4 d5 2. Bf4',
    ownGamesSearchTerms: ['London'],
    setupSans: ideas?.setupSans ?? [],
    keyPoints: ideas?.keyPoints ?? [],
    ideasTitle: ideas?.title ?? 'The ideas first',
    ideasSubtitle: ideas?.subtitle ?? 'Why the London, and what you are aiming for',
    practiceTitle: practice?.title ?? 'Play it against the bot',
    practiceSubtitle:
      practice?.subtitle ??
      'A practice game from the London tabiya — your coach reviews the opening afterwards',
    reviewTitle: review?.title ?? 'Your own London games',
    reviewSubtitle:
      review?.subtitle ?? 'What the archive says about how you actually play it',
    tries: steps
      .filter((s) => s.kind === 'try' && s.try)
      .map((s): LearnTry => ({
        id: s.try!.id,
        title: s.title,
        subtitle: s.subtitle,
        lesson: s.try!.lesson,
        question: s.try!.question,
      })),
    checkIdeas: checkLondonIdeas,
  };
})();

/** The four learnable openings, in the order the Learn tab lists them. */
export const LEARN_CONTENTS: LearnContent[] = [
  londonLearnContent,
  italianLearnContent,
  caroKannLearnContent,
  qgdSlavLearnContent,
];

/**
 * Position-based London detection — a game counts as a London as White
 * when White opens d4, then plays Bf4 by White's 3rd move at the latest,
 * with no c4 played before Bf4.
 *
 * Why this exists: the archive search matches the opening *name*, and
 * Chess.com names a game by its earliest distinctive move order. A
 * game that goes 1. d4 d5 2. Nf3 ... Bf4 is a London by transposition,
 * but Chess.com calls it "Queen's Pawn Opening: Zukertort Variation",
 * so the name search misses it — and the Learn flow told the student
 * he had never played the London at all. The c4 guard keeps Queen's
 * Gambit lines out: a game that plays c4 first and Bf4 later is a
 * Queen's Gambit with a bishop on f4, not a London.
 *
 * Verified by replaying the SANs with chess.js (verbose moves, so
 * check/capture suffixes can't fool the match) — see
 * scripts/verify-london-detection.ts. Illegal or truncated input
 * returns false, never throws.
 */
export function isLondonByPosition(sans: string[]): boolean {
  const chess = new Chess();
  // White's moves are the even plies: 0 (move 1), 2 (move 2), 4 (move 3).
  // Bf4 must land by White's 3rd move, so only the first 5 plies matter.
  const plies = Math.min(sans.length, 5);
  for (let ply = 0; ply < plies; ply++) {
    let moved;
    try {
      moved = chess.move(sans[ply]);
    } catch {
      return false;
    }
    if (!moved) return false;
    if (ply % 2 !== 0) continue; // Black's moves don't decide it.
    if (ply === 0) {
      if (!(moved.piece === 'p' && moved.to === 'd4')) return false;
    } else {
      if (moved.piece === 'p' && moved.to === 'c4') return false;
      if (moved.piece === 'b' && moved.to === 'f4') return true;
    }
  }
  return false;
}

export function getLearnContent(id: string): LearnContent | null {
  return LEARN_CONTENTS.find((c) => c.id === id) ?? null;
}

/** Spaced repetition for Learn questions — the same shape as the trainer's mastery map. */
export interface LearnMasteryEntry {
  attempts: number;
  perfectRuns: number;
  consecutivePerfectRuns: number;
  lastPracticed: number;
}
export type LearnMasteryMap = Record<string, LearnMasteryEntry>;

function masteryStorageKey(masteryKey: string): string {
  return `chess_coach_learn_${masteryKey}_v1`;
}

function stepStorageKey(masteryKey: string): string {
  return `chess_coach_learn_${masteryKey}_step_v1`;
}

export function loadLearnMasteryFor(masteryKey: string): LearnMasteryMap {
  try {
    const raw = window.localStorage.getItem(masteryStorageKey(masteryKey));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as LearnMasteryMap;
    if (!parsed || typeof parsed !== 'object') return {};
    for (const entry of Object.values(parsed)) {
      if (entry && typeof entry.consecutivePerfectRuns !== 'number') {
        entry.consecutivePerfectRuns = entry.perfectRuns > 0 ? 1 : 0;
      }
    }
    return parsed;
  } catch {
    return {};
  }
}

export function saveLearnMasteryFor(masteryKey: string, map: LearnMasteryMap): void {
  try {
    window.localStorage.setItem(masteryStorageKey(masteryKey), JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

export function learnQuestionMastered(map: LearnMasteryMap, qid: string): boolean {
  return (map[qid]?.consecutivePerfectRuns ?? 0) >= LEARN_MASTERED_RUNS;
}

/** The step the student was on, so leaving Learn and coming back resumes it. */
export function loadLearnStepIdFor(masteryKey: string, fallback: string): string {
  try {
    return window.localStorage.getItem(stepStorageKey(masteryKey)) ?? fallback;
  } catch {
    return fallback;
  }
}

export function saveLearnStepIdFor(masteryKey: string, stepId: string): void {
  try {
    window.localStorage.setItem(stepStorageKey(masteryKey), stepId);
  } catch {
    // ignore storage errors
  }
}

/** Mastered-question count for the Learn list (n of total). */
export function countMasteredQuestions(content: LearnContent): {
  mastered: number;
  total: number;
} {
  const mastery = loadLearnMasteryFor(content.masteryKey);
  const total = content.tries.length;
  const mastered = content.tries.filter((t) =>
    learnQuestionMastered(mastery, t.question.id),
  ).length;
  return { mastered, total };
}
