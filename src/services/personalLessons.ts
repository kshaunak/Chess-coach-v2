/**
 * personalLessons.ts — Tranche 2: lessons built from the user's own games
 * (Slice C rewire).
 *
 * Lesson GROUPS now come from the full archive (`archive.topLeaks`):
 * which leaks qualify as lessons, their labels and counts are archive
 * figures — see `buildLessonGroupsFromArchive`. The old grouping of
 * flagged moves from games loaded on the device (`buildPersonalLessons`)
 * is deleted; there is one source of truth for which lessons exist.
 *
 * Drill POSITIONS still need FENs, which the archive does not store, so
 * they are fetched on demand: the leak's `exampleGameIds` are fetched
 * through the existing fetch-games proxy and the drill positions are
 * taken from the fetched games' analyses (`buildLessonExamplesFromFetched`).
 * A fetched analysis carries `fenBefore` on every flagged move, so no
 * replay is needed in the normal case; `fenBeforePlyFromPgn` rebuilds the
 * position by replaying the game's PGN to the flagged ply (the same
 * chess.js pattern TrainTab's blind-spot quiz uses) only when a fetched
 * flagged move has no FEN stored.
 */
import { Chess } from 'chess.js';
import type { EvaluatedMove, GameAnalysisResult, ThinkingError } from '../types/chess.ts';
import { THINKING_ERROR_LABELS } from './coachExplanation.ts';
import type { ArchiveSummary } from './archiveSummary.ts';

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
  /** How many flagged moves in the full archive show this leak. */
  count: number;
  /** Plain-language concept: what the error is and the check that prevents it. */
  concept: string;
  /** The one rule to remember, shown after the test. */
  rule: string;
  examples: PersonalLessonExample[];
}

/**
 * One lesson group from the archive: the shell of a lesson before its
 * drill positions are fetched. `exampleGameIds` is what the panel fetches
 * on demand to build positions.
 */
export interface ArchiveLessonGroup {
  id: string;
  key: string;
  title: string;
  /** Flagged moves in the full archive showing this leak. */
  count: number;
  /** Games in the archive carrying this leak. */
  games: number;
  /** Flagged moves per game, for the group subtitle. */
  ratePerGame: number | null;
  concept: string;
  rule: string;
  exampleGameIds: string[];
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

/**
 * Lesson groups from the archive's top leaks, most frequent first,
 * capped at MAX_LESSONS. A leak only becomes a lesson when it has at
 * least MIN_MOVES_PER_LESSON flagged moves in the archive — nothing is
 * invented, and a leak with one or two examples is not worth a lesson.
 * Returns null when the archive (or its topLeaks block) has not loaded
 * yet, so the panel shows its not-loaded state.
 */
export function buildLessonGroupsFromArchive(
  archive: ArchiveSummary | null | undefined,
): ArchiveLessonGroup[] | null {
  const leaks = archive?.topLeaks ?? [];
  if (!archive || leaks.length === 0) return archive ? [] : null;
  const groups: ArchiveLessonGroup[] = [];
  for (const leak of leaks) {
    const count = leak.count ?? 0;
    if (count < MIN_MOVES_PER_LESSON) continue;
    const label = (leak.label ?? '').trim();
    if (!label) continue;
    const kind = (leak.kind ?? '').trim();
    // A known thinking-error kind gets its own concept; an opening-line
    // leak (the server's current shape) gets a generic concept about
    // that line, since the archive carries no theme tags per move.
    const { title, concept, rule } =
      kind && CONCEPTS[kind]
        ? conceptFor(kind)
        : {
            title: label,
            concept:
              `Across your whole archive this line produces ${count} flagged ${count === 1 ? 'move' : 'moves'} ` +
              `in ${leak.games ?? 0} ${leak.games === 1 ? 'game' : 'games'} — the most of any line you play. ` +
              `Work through the positions below: for each one, find the best move and ask what you would have needed to see to find it. ` +
              `The answer is usually the same idea repeating — a threat, a defender, or a deeper calculation.`,
            rule: 'For every error in this line, ask what you would have needed to see to find the best move.',
          };
    groups.push({
      id: `personal:${kind || label}`,
      key: kind || label,
      title,
      count,
      games: leak.games ?? 0,
      ratePerGame: leak.ratePerGame ?? null,
      concept,
      rule,
      exampleGameIds: (leak.exampleGameIds ?? []).filter((id) => typeof id === 'string' && id.length > 0),
    });
  }
  groups.sort((a, b) => b.count - a.count);
  return groups.slice(0, MAX_LESSONS);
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

/**
 * Rebuild the position BEFORE ply `ply` (1-based half-move count) by
 * replaying the game's PGN with chess.js — the same pattern TrainTab's
 * blind-spot quiz uses. Returns null when the PGN cannot be replayed to
 * that ply. Only a fallback: fetched analyses normally carry `fenBefore`
 * on every flagged move, so this is used solely when a fetched move has
 * no FEN stored.
 */
export function fenBeforePlyFromPgn(pgn: string, ply: number): string | null {
  if (!pgn || ply < 1) return null;
  try {
    const loader = new Chess();
    loader.loadPgn(pgn, { strict: false });
    const history = loader.history({ verbose: true });
    if (ply - 1 > history.length) return null;
    const replay = new Chess();
    for (let i = 0; i < ply - 1; i++) {
      const mv = history[i];
      const executed = replay.move({ from: mv.from, to: mv.to, promotion: mv.promotion });
      if (!executed) return null;
    }
    return replay.fen();
  } catch {
    return null;
  }
}

/**
 * Build drill positions for one archive lesson group from games fetched
 * on demand (fetch-games proxy). `analyses` are the fetched games'
 * analyses; `pgnByGameId` lets a missing `fenBefore` be rebuilt by PGN
 * replay instead of dropping the position.
 *
 * Examples are the biggest eval drops in the group, one per game where
 * possible, capped at MAX_EXAMPLES_PER_LESSON. For opening-line leaks
 * the moves are restricted to the leak's opening; for a thinking-error
 * kind the moves are taken as-is (the archive carries no per-move kind,
 * so the fetched flagged moves are the leak's examples).
 */
export function buildLessonExamplesFromFetched(
  group: ArchiveLessonGroup,
  analyses: GameAnalysisResult[],
  pgnByGameId?: Map<string, string> | Record<string, string>,
): PersonalLessonExample[] {
  const wanted = new Set(group.exampleGameIds);
  const candidates: EvaluatedMove[] = [];
  for (const analysis of analyses) {
    if (wanted.size > 0 && !wanted.has(analysis.gameId)) continue;
    for (const move of analysis.flaggedMoves) {
      // Opening-line leak: only moves from games in that opening.
      if (!CONCEPTS[group.key] && (analysis.opening ?? '').trim() !== group.title.trim()) {
        continue;
      }
      candidates.push(move);
    }
  }
  const pgnFor = (gameId: string): string | undefined =>
    pgnByGameId instanceof Map ? pgnByGameId.get(gameId) : pgnByGameId?.[gameId];

  const sorted = [...candidates].sort((a, b) => b.evalDrop - a.evalDrop);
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
    let fenBefore = m.fenBefore;
    if (!fenBefore) {
      const pgn = pgnFor(m.gameId);
      fenBefore = pgn ? (fenBeforePlyFromPgn(pgn, m.ply) ?? '') : '';
    }
    if (!fenBefore) continue;
    seenGames.add(m.gameId);
    examples.push(toExample({ ...m, fenBefore }));
  }
  return examples;
}

/** Stable completion key: a lesson is "done" only for these exact examples. */
export function lessonFingerprint(lesson: PersonalLesson): string {
  return `${lesson.id}:${lesson.examples.map((e) => e.moveId).join(',')}`;
}
