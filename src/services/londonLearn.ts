/**
 * Learn the London System — lesson content + pure helpers.
 *
 * A human coach teaches an opening ideas-first: the tabiya and what
 * each piece is for, then the opponent's tries one at a time, then
 * guided positions where the student finds the move, then supervised
 * practice, then a review of the student's own games in the opening.
 * This module is the lesson plan for that flow (London first; the
 * Italian, Caro-Kann and Slav follow the same shape later).
 *
 * Chess rule for everything in here: every encoded line is replayed
 * with chess.js by the verification script — a line that is not
 * legal does not ship. Where the brief's move order could not be
 * played as written, the branch is encoded through the route where
 * it is actually legal (see the ...Bxd3 note below) or left out.
 *
 * Content sources, never duplicated:
 * - The advisor's London entry (firstMoves, mainLine, why, drill) in
 *   repertoireAdvisor.ts is read at runtime and drives the ideas step.
 * - The opening plan card (corePlan, keySquares, pawnBreaks,
 *   trapToAvoid) lives in data/openingPlans.ts and is read by the
 *   panel, not copied here.
 */

import { Chess } from 'chess.js';
import { RECOMMENDED_OPENINGS } from './repertoireAdvisor.ts';

/** The advisor entry this lesson teaches. */
export function londonOpening() {
  return RECOMMENDED_OPENINGS.find((o) => o.id === 'white-london') ?? null;
}

/** Split a SAN line ("1. d4 d5 2. Bf4 ...") into plain SANs. */
export function parseSanLine(line: string): string[] {
  return line
    .split(/\s+/)
    .filter(
      (t) =>
        t.length > 0 &&
        !/^\d+\.+$/.test(t) &&
        t !== '1-0' &&
        t !== '0-1' &&
        t !== '1/2-1/2' &&
        t !== '*',
    );
}

/** FEN after playing `sans` from the starting position; null if any SAN is illegal. */
export function fenAfterSans(sans: string[]): string | null {
  const chess = new Chess();
  for (const san of sans) {
    try {
      const moved = chess.move(san);
      if (!moved) return null;
    } catch {
      return null;
    }
  }
  return chess.fen();
}

/**
 * FEN after each ply, starting with the starting position (index 0).
 * Null when any SAN is illegal — the caller never shows a position
 * it could not reach legally.
 */
export function fensForSans(sans: string[]): string[] | null {
  const chess = new Chess();
  const fens: string[] = [chess.fen()];
  for (const san of sans) {
    try {
      const moved = chess.move(san);
      if (!moved) return null;
    } catch {
      return null;
    }
    fens.push(chess.fen());
  }
  return fens;
}

/** One guided question: a decision point with a position, a taught answer, and why it works. */
export interface LondonLearnQuestion {
  id: string;
  /** Short label, e.g. "Answer 2...c5". */
  title: string;
  /** The coach's prompt, shown above the board. */
  prompt: string;
  /** What Black is threatening — the "why you must answer" text. */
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
export interface LondonLearnTry {
  id: string;
  title: string;
  /** The mini-lesson: what Black is trying, and the idea behind the answer. */
  lesson: string;
  question: LondonLearnQuestion;
}

export type LondonLearnStepKind = 'ideas' | 'try' | 'practice' | 'review';

export interface LondonLearnStep {
  id: string;
  kind: LondonLearnStepKind;
  title: string;
  subtitle: string;
  /** Ideas step: SANs of the full setup, step-through-able on the board. */
  setupSans?: string[];
  /** Ideas step: the key points, in the order the coach teaches them. */
  keyPoints?: string[];
  try?: LondonLearnTry;
}

function q(
  id: string,
  title: string,
  prompt: string,
  threat: string,
  positionSans: string[],
  answerSan: string,
  whyItWorks: string,
  continuationSans: string[],
  acceptedSans?: { san: string; note: string }[],
): LondonLearnQuestion {
  return {
    id,
    title,
    prompt,
    threat,
    positionSans,
    answerSan,
    acceptedSans,
    whyItWorks,
    continuationSans,
  };
}

/**
 * The lesson, in the order a coach teaches it: the ideas, then one
 * opponent's try at a time, then supervised practice, then a review
 * of the student's own games. The revisit step is not in this list —
 * the panel inserts it before practice whenever a question is still
 * waiting for a correct answer.
 */
export function buildLondonLearnSteps(): LondonLearnStep[] {
  const opening = londonOpening();
  // The ideas step replays the advisor's main line, then completes
  // the setup the same way: Black's ...Bd6 first (the main line ends
  // after White's 6th move), then Bd3, castle both sides.
  const setupSans = [
    ...(opening ? parseSanLine(opening.mainLine) : ['d4', 'd5', 'Bf4', 'Nf6', 'e3', 'e6', 'Nf3', 'c5', 'c3', 'Nc6', 'Nbd2']),
    'Bd6',
    'Bd3',
    'O-O',
    'O-O',
  ];
  return [
    {
      id: 'ideas',
      kind: 'ideas',
      title: 'The ideas first',
      subtitle: 'Why the London, and what you are aiming for',
      setupSans,
      keyPoints: [
        'The same solid position every game — your clock and your blunders go down, because the setup never changes.',
        'Bf4 comes out before e3, so the bishop is never trapped behind your own pawns.',
        'c3 holds the d4 pawn — against ...c5 and against ...Qb6.',
        'Nbd2, not Nc3: the knight goes to d2 so the c-file stays open for the c-pawn.',
        'After the setup, the plans are Qc2, the e4 break, Ne5 (your f4 bishop defends e5), and h3–g4 when you are attacking on the kingside.',
      ],
    },
    {
      id: 'try-e6',
      kind: 'try',
      title: 'Black plays 2...e6',
      subtitle: 'The solid reply — the setup does not change',
      try: {
        id: 'try-e6',
        title: 'Black plays 2...e6',
        lesson:
          'The solid reply. Nothing to fear and nothing to change: the setup is exactly the same — e3, Nf3, c3, Nbd2, Bd3, castle. Black has given you no target and no threat, so you just build your position.',
        question: q(
          'q-e6',
          'Answer 2...e6',
          'Black plays 2...e6. What do you play?',
          'No threat — Black is developing solidly behind the pawn chain.',
          ['d4', 'd5', 'Bf4', 'e6'],
          'e3',
          'e3 opens the diagonal for your dark-squared bishop and prepares Nf3. The setup continues exactly as before — that is the whole point of a system.',
          ['e3', 'Nf6', 'Nf3', 'c5', 'c3'],
        ),
      },
    },
    {
      id: 'try-c5',
      kind: 'try',
      title: 'Black challenges the centre — 2...c5',
      subtitle: 'Hold d4, and take back with the e-pawn',
      try: {
        id: 'try-c5',
        title: 'Black challenges the centre — 2...c5',
        lesson:
          'Black hits your centre at once. Do not panic, and do not grab anything: play e3, develop with Nf3, and hold d4 with c3. If Black takes on d4, take back with the e-pawn — your queen stays home and your development continues. The tempting Qxd4 is a trap: Black plays ...Nc6 and your queen has to run.',
        question: q(
          'q-c5-recapture',
          'Recapture on d4',
          'Black has taken on d4. How do you recapture?',
          'The centre is open and Black is ready to develop with tempo — the wrong recapture hands them a free move.',
          ['d4', 'd5', 'Bf4', 'c5', 'e3', 'Nc6', 'Nf3', 'cxd4'],
          'exd4',
          'exd4 keeps your queen home, your centre solid and your development on schedule. After Qxd4, Black plays ...Nc6, attacks your queen, and gains a tempo for nothing.',
          ['exd4', 'Nf6', 'c3'],
        ),
      },
    },
    {
      id: 'try-bf5',
      kind: 'try',
      title: 'Black mirrors you — 2...Bf5',
      subtitle: 'The mirror changes nothing for you',
      try: {
        id: 'try-bf5',
        title: 'Black mirrors you — 2...Bf5',
        lesson:
          'Black copies your bishop. It changes nothing for you: e3, Nf3, c3, Nbd2, the same setup. Black’s bishop is out — but so is yours, and yours supports Ne5 later.',
        question: q(
          'q-bf5',
          'Answer 2...Bf5',
          'Black mirrors your bishop with 2...Bf5. What do you play?',
          'No immediate threat — Black is copying your development.',
          ['d4', 'd5', 'Bf4', 'Bf5'],
          'e3',
          'e3, then Nf3 and the usual setup. The mirror is not a threat, it is just development.',
          ['e3', 'e6', 'Nf3', 'Nf6'],
        ),
      },
    },
    {
      id: 'try-bxd3',
      kind: 'try',
      title: 'Black trades bishops — ...Bxd3',
      subtitle: 'Recapture with the queen, eyeing h7',
      try: {
        id: 'try-bxd3',
        title: 'Black trades bishops — ...Bxd3',
        lesson:
          'From the ...Bf5 line, Black can trade on d3: the bishop comes f5–e4–d3. Recapture with the queen — she lands on d3 eyeing h7 down the diagonal, and your pawn structure stays untouched. It is an even trade; do not let it scare you into a passive recapture.',
        question: q(
          'q-bxd3',
          'Recapture on d3',
          'Black has traded bishops on d3. How do you recapture?',
          'Your d3 bishop is gone — the recapture decides your structure and your queen’s future.',
          ['d4', 'd5', 'Bf4', 'Bf5', 'e3', 'e6', 'Nf3', 'Nf6', 'Bd3', 'Bxd3'],
          'Qxd3',
          'Qxd3: the queen recaptures, your pawns stay intact, and the queen eyes h7. That is the whole point of the trade for you.',
          ['Qxd3', 'c5', 'c3', 'Nc6'],
        ),
      },
    },
    {
      id: 'try-g6',
      kind: 'try',
      title: 'Black fianchettos — 2...g6',
      subtitle: 'Same setup — and now the e4 break is the key idea',
      try: {
        id: 'try-g6',
        title: 'Black fianchettos — 2...g6',
        lesson:
          'Black goes for the fianchetto. The setup does not change — e3, Nf3, c3 — but now the e4 break is the key idea: Black’s bishop on g7 stares at your centre, so strike at it. Play h3 first to stop ...Bg4, then c3 and e4.',
        question: q(
          'q-g6',
          'Answer 2...g6',
          'Black fianchettos with 2...g6. What do you play?',
          'Black’s bishop is heading to g7 to pressure your centre — you need the setup, then the e4 break.',
          ['d4', 'd5', 'Bf4', 'g6'],
          'e3',
          'e3 first — the setup never changes. After ...Bg7 and ...Nf6 you play h3, c3, and break with e4.',
          ['e3', 'Bg7', 'Nf3', 'Nf6', 'h3', 'O-O', 'c3'],
        ),
      },
    },
    {
      id: 'try-nf6',
      kind: 'try',
      title: 'Black skips ...d5 — 1...Nf6',
      subtitle: 'The London works against anything',
      try: {
        id: 'try-nf6',
        title: 'Black skips ...d5 — 1...Nf6',
        lesson:
          'Black does not play 1...d5 at all. Play 2. Bf4 anyway: the London works against anything Black does. If ...e6 and ...d5 follow, you transpose straight into the main setup; if ...g6, it is the fianchetto setup you already know.',
        question: q(
          'q-nf6',
          'Answer 1...Nf6',
          'Black opens 1...Nf6 instead of 1...d5. What do you play?',
          'Black is keeping their options open — but the London does not depend on ...d5.',
          ['d4', 'Nf6'],
          'Bf4',
          'Bf4 anyway. The system is yours, not Black’s: whatever Black plays next, the same setup follows.',
          ['Bf4', 'e6', 'e3', 'd5', 'Nf3'],
        ),
      },
    },
    {
      id: 'try-qb6',
      kind: 'try',
      title: 'Black attacks b2 — ...Qb6',
      subtitle: 'Step the queen aside — never weaken with b3',
      try: {
        id: 'try-qb6',
        title: 'Black attacks b2 — ...Qb6',
        lesson:
          'Black’s queen comes to b6, hitting your b2 pawn. Do not weaken your queenside with b3 — step the queen to b3 or c2. Qb3 defends b2 and attacks Black’s queen at the same time; Qc2 defends quietly. Either way the pawn is safe and your development continues.',
        question: q(
          'q-qb6',
          'Answer ...Qb6',
          'Black plays ...Qb6, attacking your b2 pawn. What do you play?',
          '...Qb6 hits b2 — ignore it and ...Qxb2 wins a pawn and attacks your rook on a1.',
          ['d4', 'd5', 'Bf4', 'Nf6', 'e3', 'e6', 'Nf3', 'c5', 'c3', 'Qb6'],
          'Qb3',
          'Qb3 defends b2 and attacks Black’s queen in one move. Black must move the queen or trade — either way you keep developing.',
          ['Qb3', 'Nc6', 'Nbd2'],
          [{ san: 'Qc2', note: 'Qc2 also defends b2 — quieter, but just as safe.' }],
        ),
      },
    },
    {
      id: 'try-bxf3',
      kind: 'try',
      title: 'Black pins and takes — ...Bg4, ...Bxf3',
      subtitle: 'Recapture with the queen, not the pawn',
      try: {
        id: 'try-bxf3',
        title: 'Black pins and takes — ...Bg4, ...Bxf3',
        lesson:
          'Black pins your knight with ...Bg4. Play h3 to ask the bishop the question — and if Black takes on f3, recapture with the queen, not the pawn. Qxf3 keeps your structure and brings the queen to an active square; gxf3 doubles your pawns and opens your king.',
        question: q(
          'q-bxf3',
          'Recapture on f3',
          'Black has taken on f3. How do you recapture?',
          'Your knight is gone — the recapture decides whether your kingside stays solid.',
          ['d4', 'd5', 'Bf4', 'Nf6', 'e3', 'Bg4', 'Nf3', 'Bxf3'],
          'Qxf3',
          'Qxf3: the queen recaptures, your pawns stay intact, and the queen eyes f7. gxf3 would double your pawns and open your king for nothing.',
          ['Qxf3', 'e6', 'Bd3'],
        ),
      },
    },
    {
      id: 'try-e5',
      kind: 'try',
      title: 'Black breaks in the centre — ...e5',
      subtitle: 'Take it, and develop with tempo',
      try: {
        id: 'try-e5',
        title: 'Black breaks in the centre — ...e5',
        lesson:
          'Black breaks with ...e5. Take it: dxe5, and develop with tempo against the pawn. Do not let the break scare you into a passive move — the centre opens in your favour, and Black’s break has spent a tempo.',
        question: q(
          'q-e5',
          'Answer ...e5',
          'Black breaks with ...e5. What do you play?',
          '...e5 challenges your d4 pawn and opens the centre — the wrong reply hands Black the initiative.',
          ['d4', 'd5', 'Bf4', 'Nf6', 'e3', 'e6', 'Nf3', 'c5', 'c3', 'Nc6', 'Nbd2', 'Bd6', 'Bd3', 'O-O', 'O-O', 'e5'],
          'dxe5',
          'dxe5 opens the centre while Black is still getting organised. After ...Nxe5 you trade knights and develop — the break cost Black a tempo.',
          ['dxe5', 'Nxe5', 'Nxe5', 'Bxe5'],
        ),
      },
    },
    {
      id: 'practice',
      kind: 'practice',
      title: 'Play it against the bot',
      subtitle: 'A practice game from the London tabiya — your coach reviews the opening afterwards',
    },
    {
      id: 'review',
      kind: 'review',
      title: 'Your own London games',
      subtitle: 'What the archive says about how you actually play it',
    },
  ];
}

/** One London idea, checked mechanically from White's SANs. */
export interface IdeaCheck {
  id: string;
  label: string;
  done: boolean;
}

/**
 * The setup checklist for a game played as White: did the London
 * ideas actually happen? `whiteSans` is White's moves in order
 * (full SANs). Labels are descriptive, never engine claims.
 */
export function checkLondonIdeas(whiteSans: string[]): IdeaCheck[] {
  const within = (san: string, maxWhiteMoves: number) =>
    whiteSans.slice(0, maxWhiteMoves).includes(san);
  return [
    {
      id: 'bf4',
      label: 'Bishop out early — Bf4 by move 2',
      done: whiteSans[1] === 'Bf4',
    },
    { id: 'e3', label: 'e3 played — the bishop stays out', done: within('e3', 4) },
    { id: 'c3', label: 'c3 holds the d4 pawn', done: within('c3', 6) },
    {
      id: 'nbd2',
      label: 'Nbd2 — the c-file stays open',
      done: within('Nbd2', 7),
    },
    { id: 'castle', label: 'Castled by move 10', done: within('O-O', 10) },
    {
      id: 'break',
      label: 'A plan played — e4 break or Ne5 by move 12',
      done: within('e4', 12) || within('Ne5', 12),
    },
  ];
}

/** Spaced repetition for Learn questions — the same shape as the trainer's mastery map. */
export interface LearnMasteryEntry {
  attempts: number;
  perfectRuns: number;
  consecutivePerfectRuns: number;
  lastPracticed: number;
}
export type LearnMasteryMap = Record<string, LearnMasteryEntry>;

/** A question is mastered after this many consecutive correct first-try answers. */
export const LEARN_MASTERED_RUNS = 2;

const LEARN_MASTERY_KEY = 'chess_coach_learn_london_v1';
const LEARN_STEP_KEY = 'chess_coach_learn_london_step_v1';

export function loadLearnMastery(): LearnMasteryMap {
  try {
    const raw = window.localStorage.getItem(LEARN_MASTERY_KEY);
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

export function saveLearnMastery(map: LearnMasteryMap): void {
  try {
    window.localStorage.setItem(LEARN_MASTERY_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

export function learnQuestionMastered(map: LearnMasteryMap, qid: string): boolean {
  return (map[qid]?.consecutivePerfectRuns ?? 0) >= LEARN_MASTERED_RUNS;
}

/** The step the student was on, so leaving Learn and coming back resumes it. */
export function loadLearnStepId(fallback: string): string {
  try {
    return window.localStorage.getItem(LEARN_STEP_KEY) ?? fallback;
  } catch {
    return fallback;
  }
}

export function saveLearnStepId(stepId: string): void {
  try {
    window.localStorage.setItem(LEARN_STEP_KEY, stepId);
  } catch {
    // ignore storage errors
  }
}
