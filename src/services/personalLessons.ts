/**
 * personalLessons.ts — Tranche 2: lessons built from the user's own games.
 *
 * Pure helpers (no Gemini, no network, no re-analysis). Groups the flagged
 * moves the app already has by the thinking error behind them, and turns
 * each frequent leak into a short interactive lesson: a concept, 3–4
 * positions from the user's own games, then a test on those same positions.
 *
 * A lesson only exists when the leak has actually happened at least 3 times
 * in the loaded games — nothing is invented, and a leak with one or two
 * examples is not worth a lesson.
 */
import type { EvaluatedMove, ThinkingError } from '../types/chess.ts';
import { isMissedWin } from './analysisService.ts';
import { THINKING_ERROR_LABELS } from './coachExplanation.ts';

export interface PersonalLessonExample {
  moveId: string;
  gameId: string;
  gameDate: string;
  opponent: string;
  moveNumber: number;
  fenBefore: string;
  playedMoveSan: string;
  playedMoveUci: string;
  bestMoveSan: string;
  bestMoveUci: string;
  evalDrop: number;
  classification: EvaluatedMove['classification'];
}

export interface PersonalLesson {
  id: string;
  /** Group key, e.g. 'missed_win' or a ThinkingError value. */
  key: string;
  title: string;
  /** How many flagged moves in the loaded games show this leak. */
  count: number;
  /** Plain-language concept: what the error is and the check that prevents it. */
  concept: string;
  /** The one rule to remember, shown after the test. */
  rule: string;
  examples: PersonalLessonExample[];
}

export const MIN_MOVES_PER_LESSON = 3;
export const MAX_LESSONS = 5;
export const MAX_EXAMPLES_PER_LESSON = 4;

const CONCEPTS: Record<string, { title: string; concept: string; rule: string }> = {
  missed_win: {
    title: 'Missed wins',
    concept:
      'You reached a winning position and then let it slip. The pattern is almost always the same: the winning move is a forcing one — a check, a capture, or a threat — and the move played was a quiet one instead. Before you play a quiet move in a position where you are clearly better, stop and ask: is there a check or a capture that ends the game now?',
    rule: 'When you are winning, look for the forcing move first — checks and captures before quiet moves.',
  },
  ignored_opponent_threat: {
    title: 'Ignored opponent threat',
    concept:
      'These moves all allowed something the opponent was already threatening: a capture, a fork, a mate threat. The move you played was fine on its own — it just did not answer the question the position was asking. Before every move, ask: what is my opponent threatening right now, and does my move deal with it?',
    rule: 'Before you move, name the opponent’s threat out loud — then play a move that deals with it.',
  },
  assumed_piece_safe: {
    title: 'Assumed piece safe',
    concept:
      'A piece you thought was safe was not: it was undefended, pinned, or defended by a piece that was itself under attack. The habit to build is a two-second defender check — for the piece you are moving to, and for the piece you are leaving behind. If you cannot name what defends the square, do not play there.',
    rule: 'If you cannot name what defends a square, do not move a piece there.',
  },
  calculated_too_shallow: {
    title: 'Calculated too shallow',
    concept:
      'The right move was one or two moves deeper than the line you calculated. You stopped at the first capture or the first reply and missed what happened next. When a line involves a capture, force yourself to calculate one move further than feels necessary — the tactic is usually on the second move, not the first.',
    rule: 'After a capture, calculate one move further than feels necessary.',
  },
  rushed: {
    title: 'Rushed moves',
    concept:
      'These moves were played in under five seconds with plenty of time still on the clock — and they lost material or the game. Speed was not forced by the clock; it was a habit. The fix is mechanical, not tactical: on every move, spend at least a few seconds on checks, captures and threats, even when the move looks obvious.',
    rule: 'Even when a move looks obvious, take a few seconds for checks, captures and threats.',
  },
  misread_pattern: {
    title: 'Misread pattern',
    concept:
      'The position looked like a familiar pattern — a fork, a pin, a back-rank idea — but one detail was different, and the pattern did not work. The habit is to verify the pattern instead of trusting it: name the squares and the defenders before you commit to the idea.',
    rule: 'A pattern is a guess until you have checked the squares and the defenders.',
  },
  strategic_misjudgment: {
    title: 'Strategic misjudgment',
    concept:
      'These were not one-move blunders; they were the wrong plan — the wrong trade, the wrong pawn structure, the wrong side of the board. The move felt natural but it made the position harder to play. When you are choosing between two reasonable plans, ask which one leaves your pieces active and your king safe, and pick that one.',
    rule: 'When two plans look reasonable, pick the one that keeps your pieces active and your king safe.',
  },
  time_pressure: {
    title: 'Time pressure',
    concept:
      'These moves were played with very little time left on the clock. The errors are not really chess errors — they are clock errors made earlier in the game, when time was spent on moves that did not need it. The fix is to bank time in the opening and the quiet middlegame, so the hard decisions later still have time behind them.',
    rule: 'Bank time early: play the obvious moves quickly so the hard ones still have time.',
  },
  unknown: {
    title: 'Unclassified errors',
    concept:
      'These moves lost material or the game, but the app could not pin down a single thinking error behind them. Work through them slowly: for each one, find the best move and ask what you would have needed to see to find it. The answer is usually one of the other lessons — a threat, a defender, or a deeper calculation.',
    rule: 'For every error, ask what you would have needed to see to find the best move.',
  },
};

function conceptFor(key: string): { title: string; concept: string; rule: string } {
  const known = CONCEPTS[key];
  if (known) return known;
  const label = THINKING_ERROR_LABELS[key as ThinkingError] ?? 'Unclassified errors';
  return { title: label, concept: CONCEPTS.unknown.concept, rule: CONCEPTS.unknown.rule };
}

function toExample(m: EvaluatedMove): PersonalLessonExample {
  return {
    moveId: m.id,
    gameId: m.gameId,
    gameDate: m.gameDate,
    opponent: m.opponent,
    moveNumber: m.moveNumber,
    fenBefore: m.fenBefore,
    playedMoveSan: m.playedMoveSan,
    playedMoveUci: m.playedMoveUci,
    bestMoveSan: m.bestMoveSan,
    bestMoveUci: m.bestMoveUci,
    evalDrop: m.evalDrop,
    classification: m.classification,
  };
}

/** Group key for one flagged move. Missed wins and time pressure get their own lessons. */
function groupKey(m: EvaluatedMove): string {
  if (isMissedWin(m)) return 'missed_win';
  if (m.isClockScramble || m.isTimePressure) return 'time_pressure';
  if (m.isImpulseMove) return 'rushed';
  return m.thinkingError ?? 'unknown';
}

/**
 * Builds lessons from flagged moves already in the app. Only groups with
 * at least MIN_MOVES_PER_LESSON moves become lessons, most frequent first,
 * capped at MAX_LESSONS. Examples are the biggest eval drops in the group,
 * one per game where possible.
 */
export function buildPersonalLessons(moves: EvaluatedMove[]): PersonalLesson[] {
  const groups = new Map<string, EvaluatedMove[]>();
  for (const m of moves) {
    const key = groupKey(m);
    const list = groups.get(key) ?? [];
    list.push(m);
    groups.set(key, list);
  }

  const lessons: PersonalLesson[] = [];
  for (const [key, group] of groups) {
    if (group.length < MIN_MOVES_PER_LESSON) continue;
    const sorted = [...group].sort((a, b) => b.evalDrop - a.evalDrop);
    const examples: PersonalLessonExample[] = [];
    const seenGames = new Set<string>();
    for (const m of sorted) {
      if (examples.length >= MAX_EXAMPLES_PER_LESSON) break;
      // Prefer one example per game; allow a second from the same game only
      // when the group has no more distinct games to draw on.
      if (seenGames.has(m.gameId) && examples.length < MAX_EXAMPLES_PER_LESSON - 1) {
        const remainingDistinct = sorted.some(
          (x) => !seenGames.has(x.gameId) && !examples.some((e) => e.moveId === x.id),
        );
        if (remainingDistinct) continue;
      }
      seenGames.add(m.gameId);
      examples.push(toExample(m));
    }
    if (examples.length < MIN_MOVES_PER_LESSON) continue;
    const { title, concept, rule } = conceptFor(key);
    lessons.push({ id: `personal:${key}`, key, title, count: group.length, concept, rule, examples });
  }

  lessons.sort((a, b) => b.count - a.count);
  return lessons.slice(0, MAX_LESSONS);
}

/** Stable completion key: a lesson is "done" only for these exact examples. */
export function lessonFingerprint(lesson: PersonalLesson): string {
  return `${lesson.id}:${lesson.examples.map((e) => e.moveId).join(',')}`;
}
