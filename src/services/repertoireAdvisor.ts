/**
 * Repertoire advisor — slice 6 (Slice C rewire).
 *
 * Pure functions only: no network, no database, no game re-analysis.
 * The caller (a later integration pass in OpeningsTab) supplies already
 * aggregated per-line stats — typically derived from
 * `computeOpeningStats()` in openingsService.ts — and this module turns
 * them into a decision: what Shaunak SHOULD play, not just what he HAS
 * played.
 *
 * Slice C: the per-line stats now come from the full archive
 * (`archive.openings`) via `colourInputsFromArchive`, not from games
 * loaded on the device. The old device-stats adapter
 * (`lineStatFromOpeningRow`) is kept for the server aggregates pass,
 * which still builds repertoire advice from OpeningStatRows.
 *
 * Score convention (must match slice 4's fix in openingsService.ts):
 *   score % = (wins + 0.5 * draws) / games * 100
 * Never use win-rate that ignores draws. Blunder *rate* per line is the
 * only blunder evidence used here; total mistake/blunder counts are never
 * surfaced by this module.
 *
 * Blunder rate is OPTIONAL. openingsService does not currently compute a
 * per-line blunder rate, so callers pass `blunderRatePct: null` (or omit
 * it) until a later pass supplies it. `null` means "unknown" — never 0.
 * A line is never judged on a blunder rate that was not supplied.
 */

import type { ArchiveSummary } from './archiveSummary.ts';

export type PlayerColour = 'white' | 'black';

/** One already-aggregated line, as supplied by the caller. */
export interface OpeningLineStat {
  /** Display name, e.g. "Sicilian Defense" (copied from openingsService). */
  name: string;
  ecoCode?: string;
  /** First moves of the line as played, e.g. "1. e4 c5", when known. */
  firstMoves?: string;
  games: number;
  /** Score % = (wins + 0.5 * draws) / games * 100. See module header. */
  scorePct: number;
  wins?: number;
  draws?: number;
  losses?: number;
  /**
   * % of games in this line with at least one opening blunder (move ≤ 12),
   * 0–100. `null` / omitted = not supplied / unknown. Never assume 0.
   */
  blunderRatePct?: number | null;
  /** Average engine eval (pawns, from the player's perspective) after move 10. */
  avgEvalAfter10Pawns?: number | null;
}

export interface ColourOpeningInput {
  colour: PlayerColour;
  lines: OpeningLineStat[];
  /** Total games for this colour; defaults to the sum of `lines`. */
  totalGames?: number;
}

/**
 * Optional context the caller may already know (e.g. from profileService).
 * Everything is optional: with no context the advisor recommends solid,
 * low-theory lines and says so, rather than inventing a playing style.
 */
export interface AdvisorContext {
  /** Dominant time control, e.g. 'rapid' | 'blitz' | 'bullet'. */
  dominantTimeClass?: string;
  /** Only set when the caller has real evidence (e.g. profile analytics). */
  prefersSharp?: boolean;
}

export type TheoryLoad = 'low' | 'medium' | 'high';
export type LineCharacter = 'solid' | 'sharp' | 'balanced';
export type AdviceConfidence = 'strong' | 'tentative' | 'generic';

export interface Replacement {
  /** The line being dropped, exactly as named in the input stats. */
  fromName: string;
  /** "Play X instead of Y, because …" — the whole sentence, ready to render. */
  sentence: string;
}

export interface RecommendedLine {
  id: string;
  colour: PlayerColour;
  /** Named line, e.g. "Italian Game". */
  name: string;
  /** First moves to learn, e.g. "1. e4 e5 2. Nf3 Nc6 3. Bc4". */
  firstMoves: string;
  /** Main line to learn (first ~10 plies), in SAN. */
  mainLine: string;
  /** Why this line, for this player, from this evidence. */
  why: string;
  theoryLoad: TheoryLoad;
  character: LineCharacter;
  /** 'keep' = already playing it and it works; 'learn' = adopt it. */
  verdict: 'keep' | 'learn';
  /** The line this replaces, if any. Null when it is a keep or a first repertoire. */
  replaces: Replacement | null;
  /** Evidence from the player's own history (or null when there is none). */
  evidence: {
    games: number;
    scorePct: number | null;
    blunderRatePct: number | null;
    avgEvalAfter10Pawns: number | null;
  };
  /** Exactly one practice drill for this line. */
  drill: string;
  /** Exactly one next step for this line. */
  nextStep: string;
  confidence: AdviceConfidence;
}

export interface ColourRepertoireAdvice {
  colour: PlayerColour;
  /** 'ok' = enough data to judge; 'not-enough-data' = generic advice only. */
  status: 'ok' | 'not-enough-data';
  totalGames: number;
  /** One-line headline, e.g. "Keep the Italian; drop the King's Gambit." */
  headline: string;
  recommendations: RecommendedLine[];
  /** Lines to drop, each with its replacement. Empty when nothing is droppable. */
  drops: Replacement[];
  /** Short note shown when the sample is too small to judge a line. */
  note: string | null;
}

export interface RepertoireAdvice {
  white: ColourRepertoireAdvice;
  black: ColourRepertoireAdvice;
}

/** Per-line minimum before a line is judged (matches openingsService flagging). */
export const MIN_GAMES_PER_LINE = 3;
/** Per-colour minimum before advice is evidence-based rather than generic. */
export const MIN_GAMES_PER_COLOUR = 5;

/** Score % at or below which a line (3+ games) is losing enough to drop. */
const LOSING_SCORE_PCT = 40;
/** Score % at or above which a line (3+ games) is working and worth keeping. */
const KEEP_SCORE_PCT = 50;
/** Avg eval after move 10 at or below which a line is losing out of the opening. */
const BAD_EVAL_AFTER_10 = -1.0;
/** Blunder rate at or above which a line is error-prone (only when supplied). */
const HIGH_BLUNDER_RATE_PCT = 30;

export function scorePctFromResults(wins: number, draws: number, games: number): number {
  if (games <= 0) return 0;
  return Math.round(((wins + 0.5 * draws) / games) * 100);
}

/**
 * Adapter for a row shaped like openingsService's OpeningStatRow.
 * Takes the row as a structural type (not an import) so this module stays
 * independent of slice 4's in-progress edits. The caller passes the
 * score % slice 4 computes — this adapter never recomputes it from
 * win-rate — and `blunderRatePct` when a later pass supplies it.
 */
export function lineStatFromOpeningRow(row: {
  opening: string;
  ecoCode?: string;
  games: number;
  wins: number;
  draws: number;
  losses: number;
  /** Score % (slice 4). If absent, it is derived from wins/draws/games. */
  scorePct?: number;
  /** Win-rate-only fallback is NOT accepted: pass scorePct, not winRate. */
  avgEvalAfter10Pawns?: number | null;
  blunderRatePct?: number | null;
}): OpeningLineStat {
  return {
    name: row.opening,
    ecoCode: row.ecoCode,
    games: row.games,
    scorePct:
      typeof row.scorePct === 'number'
        ? row.scorePct
        : scorePctFromResults(row.wins, row.draws, row.games),
    wins: row.wins,
    draws: row.draws,
    losses: row.losses,
    blunderRatePct: row.blunderRatePct ?? null,
    avgEvalAfter10Pawns: row.avgEvalAfter10Pawns ?? null,
  };
}

interface CatalogueLine {
  id: string;
  colour: PlayerColour;
  name: string;
  firstMoves: string;
  mainLine: string;
  why: string;
  theoryLoad: TheoryLoad;
  character: LineCharacter;
  drill: string;
  nextStep: string;
  /** Lowercase substrings of a current-line name this replaces / continues. */
  matches: string[];
  /** Which side of the board it answers: 'e4' | 'd4' | 'any' (Black only). */
  answers?: 'e4' | 'd4' | 'any';
}

/**
 * Small, deliberately generic catalogue: solid, low-theory systems a human
 * coach would hand to an improving player. Nothing here is a claim about
 * Shaunak's history — the WHY is filled in from his evidence at runtime.
 */
const CATALOGUE: CatalogueLine[] = [
  {
    id: 'white-italian',
    colour: 'white',
    name: 'Italian Game',
    firstMoves: '1. e4 e5 2. Nf3 Nc6 3. Bc4',
    mainLine: '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. c3 Nf6 5. d4 exd4 6. cxd4 Bb4+ 7. Nc3',
    why: 'Solid, low-theory, and the same ideas repeat in almost every game: develop, castle early, then play d4.',
    theoryLoad: 'low',
    character: 'solid',
    drill: 'Play the first 10 moves of the Italian against the engine from the starting position, then replay one model game move-by-move.',
    nextStep: 'Play 5 rapid games starting 1. e4 e5 2. Nf3 Nc6 3. Bc4 this week.',
    matches: ['italian', 'giuoco piano', 'two knights', 'evans gambit', 'ruy lopez', 'spanish', 'scotch', 'vienna', "king's gambit", 'kings gambit', 'ponziani', 'center game', 'four knights'],
    answers: 'e4',
  },
  {
    id: 'white-london',
    colour: 'white',
    name: 'London System',
    firstMoves: '1. d4 d5 2. Bf4',
    mainLine: '1. d4 d5 2. Bf4 Nf6 3. e3 e6 4. Nf3 c5 5. c3 Nc6 6. Nbd7',
    why: 'The lowest-theory White system: the same setup works against almost anything Black plays, so the clock and the blunders go down.',
    theoryLoad: 'low',
    character: 'solid',
    drill: 'Drill the first 6 plies (1. d4 d5 2. Bf4 Nf6 3. e3 e6) from memory three times, then play 10 moves from the line against the engine.',
    nextStep: 'Play 5 rapid games starting 1. d4 d5 2. Bf4 this week.',
    matches: ['london', "queen's gambit", 'queens gambit', 'slav', 'english', 'reti', 'catalan'],
    answers: 'd4',
  },
  {
    id: 'black-caro-kann',
    colour: 'black',
    name: 'Caro-Kann Defense',
    firstMoves: '1. e4 c6 2. d4 d5',
    mainLine: '1. e4 c6 2. d4 d5 3. Nc3 dxe4 4. Nxe4 Bf5 5. Ng3 Bg6 6. Nf3 Nd7',
    why: 'Solid and low-theory against 1. e4: the bishop gets out, the structure holds, and White has to prove something.',
    theoryLoad: 'low',
    character: 'solid',
    drill: 'Play the first 10 moves of the Caro-Kann against the engine as Black, then replay one model game move-by-move.',
    nextStep: 'Play 5 rapid games answering 1. e4 with 1… c6 2… d5 this week.',
    matches: ['sicilian', 'french', 'caro-kann', 'caro kann', 'scandinavian', 'alekhine', 'pirc', 'modern'],
    answers: 'e4',
  },
  {
    id: 'black-qgd-slav',
    colour: 'black',
    name: "Queen's Gambit Declined / Slav",
    firstMoves: '1. d4 d5 2. c4 c6',
    mainLine: '1. d4 d5 2. c4 c6 3. Nf3 Nf6 4. Nc3 dxc4 5. a4 Bf5 6. e3 e6',
    why: 'Solid and low-theory against 1. d4: take the pawn, develop, and let White overextend if they want the complications.',
    theoryLoad: 'low',
    character: 'solid',
    drill: 'Drill the first 6 plies (1. d4 d5 2. c4 c6 3. Nf3 Nf6) from memory three times, then play 10 moves from the line against the engine.',
    nextStep: 'Play 5 rapid games answering 1. d4 with 1… d5 2… c6 this week.',
    matches: ["king's indian", 'kings indian', 'grünfeld', 'grunfeld', 'nimzo', 'bogo', "queen's indian", 'queens indian', 'dutch', 'benoni'],
    answers: 'd4',
  },
];

/**
 * One advisor-recommended opening, for opening practice vs the bot.
 * The trainer reuses these fields directly — the content lives here,
 * never copied into the component.
 */
export interface RecommendedOpening {
  id: string;
  colour: PlayerColour;
  name: string;
  /** First moves to learn, e.g. "1. e4 e5 2. Nf3 Nc6 3. Bc4". */
  firstMoves: string;
  /** Main line to learn (first ~10 plies), in SAN. */
  mainLine: string;
  /** Why this line, for this player. */
  why: string;
  /** Exactly one practice drill for this line. */
  drill: string;
  theoryLoad: TheoryLoad;
  character: LineCharacter;
  /** Exactly one next step for this line. */
  nextStep: string;
}

/** The four recommended openings: Italian Game + London System as
    White, Caro-Kann Defense + Queen's Gambit Declined / Slav as Black. */
export const RECOMMENDED_OPENINGS: RecommendedOpening[] = CATALOGUE.map((c) => ({
  id: c.id,
  colour: c.colour,
  name: c.name,
  firstMoves: c.firstMoves,
  mainLine: c.mainLine,
  why: c.why,
  drill: c.drill,
  theoryLoad: c.theoryLoad,
  character: c.character,
  nextStep: c.nextStep,
}));

function formatEval(evalPawns: number | null | undefined): string {
  if (evalPawns === null || evalPawns === undefined) return 'unknown';
  return evalPawns > 0 ? `+${evalPawns.toFixed(2)}` : evalPawns.toFixed(2);
}

function formatBlunderRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined) return 'unknown';
  return `${Math.round(rate)}%`;
}

function isLosing(line: OpeningLineStat): boolean {
  if (line.games < MIN_GAMES_PER_LINE) return false;
  if (line.scorePct <= LOSING_SCORE_PCT) return true;
  if (
    line.avgEvalAfter10Pawns !== null &&
    line.avgEvalAfter10Pawns !== undefined &&
    line.avgEvalAfter10Pawns <= BAD_EVAL_AFTER_10
  ) {
    return true;
  }
  if (
    line.blunderRatePct !== null &&
    line.blunderRatePct !== undefined &&
    line.blunderRatePct >= HIGH_BLUNDER_RATE_PCT &&
    line.scorePct < KEEP_SCORE_PCT
  ) {
    return true;
  }
  return false;
}

function isKeeper(line: OpeningLineStat): boolean {
  if (line.games < MIN_GAMES_PER_LINE) return false;
  if (line.scorePct < KEEP_SCORE_PCT) return false;
  if (
    line.avgEvalAfter10Pawns !== null &&
    line.avgEvalAfter10Pawns !== undefined &&
    line.avgEvalAfter10Pawns <= BAD_EVAL_AFTER_10
  ) {
    return false;
  }
  if (
    line.blunderRatePct !== null &&
    line.blunderRatePct !== undefined &&
    line.blunderRatePct >= HIGH_BLUNDER_RATE_PCT
  ) {
    return false;
  }
  return true;
}

function losingReason(line: OpeningLineStat): string {
  const reasons: string[] = [];
  if (line.scorePct <= LOSING_SCORE_PCT) {
    reasons.push(`only ${line.scorePct}% score over ${line.games} games`);
  }
  if (
    line.avgEvalAfter10Pawns !== null &&
    line.avgEvalAfter10Pawns !== undefined &&
    line.avgEvalAfter10Pawns <= BAD_EVAL_AFTER_10
  ) {
    reasons.push(`on average ${formatEval(line.avgEvalAfter10Pawns)} by move 10`);
  }
  if (
    line.blunderRatePct !== null &&
    line.blunderRatePct !== undefined &&
    line.blunderRatePct >= HIGH_BLUNDER_RATE_PCT
  ) {
    reasons.push(`a ${formatBlunderRate(line.blunderRatePct)} blunder rate`);
  }
  return reasons.length > 0 ? reasons.join(' and ') : 'poor results';
}

function pickReplacement(
  dropped: OpeningLineStat,
  colour: PlayerColour,
  alreadyPicked: Set<string>,
): CatalogueLine | null {
  const nameLower = dropped.name.toLowerCase();
  const candidates = CATALOGUE.filter(
    (c) => c.colour === colour && !alreadyPicked.has(c.id) && c.name.toLowerCase() !== nameLower,
  );
  // Prefer a catalogue line in the same family (same first move / defence),
  // so the switch is small: an e4 player stays an e4 player.
  const sameFamily = candidates.find((c) => c.matches.some((m) => nameLower.includes(m)));
  if (sameFamily) return sameFamily;
  // Otherwise the first solid, low-theory line for this colour.
  return candidates.find((c) => c.theoryLoad === 'low') ?? candidates[0] ?? null;
}

function genericPick(colour: PlayerColour, alreadyPicked: Set<string>): CatalogueLine | null {
  // White: the Italian (most common first move); Black: one answer to 1. e4
  // and one to 1. d4 — the caller takes up to two, so the first generic
  // pick is the e4 answer and the second (if asked) is the d4 answer.
  const order =
    colour === 'white'
      ? ['white-italian', 'white-london']
      : ['black-caro-kann', 'black-qgd-slav'];
  for (const id of order) {
    if (!alreadyPicked.has(id)) return CATALOGUE.find((c) => c.id === id) ?? null;
  }
  return null;
}

function toRecommended(
  catalogue: CatalogueLine,
  verdict: 'keep' | 'learn',
  replaces: Replacement | null,
  evidenceLine: OpeningLineStat | null,
  confidence: AdviceConfidence,
  whySuffix: string,
): RecommendedLine {
  return {
    id: catalogue.id,
    colour: catalogue.colour,
    name: catalogue.name,
    firstMoves: catalogue.firstMoves,
    mainLine: catalogue.mainLine,
    why: whySuffix ? `${catalogue.why} ${whySuffix}` : catalogue.why,
    theoryLoad: catalogue.theoryLoad,
    character: catalogue.character,
    verdict,
    replaces,
    evidence: {
      games: evidenceLine?.games ?? 0,
      scorePct: evidenceLine ? evidenceLine.scorePct : null,
      blunderRatePct: evidenceLine?.blunderRatePct ?? null,
      avgEvalAfter10Pawns: evidenceLine?.avgEvalAfter10Pawns ?? null,
    },
    drill: catalogue.drill,
    nextStep: catalogue.nextStep,
    confidence,
  };
}

function timeControlSuffix(context: AdvisorContext | undefined): string {
  const tc = context?.dominantTimeClass?.toLowerCase();
  if (tc === 'blitz' || tc === 'bullet') {
    return 'In blitz/bullet the low theory load matters most — you should not be burning clock remembering lines.';
  }
  if (tc === 'rapid') {
    return 'In rapid you have time to play the ideas, not just memorise them.';
  }
  return '';
}

export function adviseColour(
  input: ColourOpeningInput,
  context?: AdvisorContext,
): ColourRepertoireAdvice {
  const lines = [...(input.lines ?? [])].sort((a, b) => b.games - a.games);
  const totalGames = input.totalGames ?? lines.reduce((sum, l) => sum + l.games, 0);
  const suffix = timeControlSuffix(context);
  const sharp = context?.prefersSharp === true;

  // --- Not enough data: generic solid recommendations, never invented history.
  if (totalGames < MIN_GAMES_PER_COLOUR) {
    const picked = new Set<string>();
    const recommendations: RecommendedLine[] = [];
    const first = genericPick(input.colour, picked);
    if (first) {
      picked.add(first.id);
      recommendations.push(
        toRecommended(
          first,
          'learn',
          null,
          null,
          'generic',
          'This is a generic starting point, not a verdict on your play — there are not enough games yet to judge your lines.',
        ),
      );
    }
    // Black needs an answer to both 1. e4 and 1. d4; White gets a second
    // system only as a backup, so one generic line is enough there.
    if (input.colour === 'black') {
      const second = genericPick('black', picked);
      if (second) {
        picked.add(second.id);
        recommendations.push(
          toRecommended(
            second,
            'learn',
            null,
            null,
            'generic',
            'This is a generic starting point, not a verdict on your play — there are not enough games yet to judge your lines.',
          ),
        );
      }
    }
    return {
      colour: input.colour,
      status: 'not-enough-data',
      totalGames,
      headline:
        totalGames === 0
          ? `No ${input.colour} games analysed yet — start with a solid, low-theory system below.`
          : `Only ${totalGames} ${input.colour} ${totalGames === 1 ? 'game' : 'games'} analysed — too few to judge your lines, so start with a solid, low-theory system below.`,
      recommendations,
      drops: [],
      note:
        totalGames === 0
          ? 'Analyse at least 5 games as this colour before trusting any verdict about your openings.'
          : `Play ${MIN_GAMES_PER_COLOUR - totalGames} more ${input.colour} ${MIN_GAMES_PER_COLOUR - totalGames === 1 ? 'game' : 'games'} and come back — lines need 3+ games before they can be judged.`,
    };
  }

  const keepers = lines.filter(isKeeper);
  const losers = lines.filter(isLosing);
  const picked = new Set<string>();
  const recommendations: RecommendedLine[] = [];
  const drops: Replacement[] = [];

  // 1. Drops first: every losing line gets a concrete replacement.
  for (const loser of losers) {
    const replacement = pickReplacement(loser, input.colour, picked);
    if (!replacement) continue;
    picked.add(replacement.id);
    const sentence =
      `Play ${replacement.name} (${replacement.firstMoves}) instead of ${loser.name}, ` +
      `because ${loser.name} gives you ${losingReason(loser)} — ` +
      `${replacement.name} is ${replacement.character}, ${replacement.theoryLoad}-theory, and fixes the problem without asking you to learn a whole new system.`;
    const drop: Replacement = { fromName: loser.name, sentence };
    drops.push(drop);
    recommendations.push(
      toRecommended(
        replacement,
        'learn',
        drop,
        loser,
        'strong',
        suffix,
      ),
    );
  }

  // 2. Keepers: the best working line is the repertoire's backbone.
  // Only add it when it is not already the replacement just recommended.
  const bestKeeper = keepers.sort(
    (a, b) => b.scorePct - a.scorePct || b.games - a.games,
  )[0];
  // If the best working line is already the recommended replacement for a
  // dropped line, it does double duty: say so on that card instead of
  // showing the same line twice with contradictory verdicts.
  let keeperCoveredByReplacement = false;
  if (bestKeeper) {
    const existing = recommendations.find(
      (r) => r.name.toLowerCase() === bestKeeper.name.toLowerCase(),
    );
    if (existing) {
      keeperCoveredByReplacement = true;
      existing.why += ` Your own numbers back it too: ${bestKeeper.scorePct}% score over ${bestKeeper.games} games, avg ${formatEval(bestKeeper.avgEvalAfter10Pawns)} after move 10.`;
    }
  }
  if (bestKeeper && !keeperCoveredByReplacement) {
    const alreadyCovered = recommendations.some(
      (r) => r.name.toLowerCase() === bestKeeper.name.toLowerCase(),
    );
    if (!alreadyCovered) {
      const catalogueMatch = CATALOGUE.find(
        (c) =>
          c.colour === input.colour &&
          (c.matches.some((m) => bestKeeper.name.toLowerCase().includes(m)) ||
            c.name.toLowerCase() === bestKeeper.name.toLowerCase()),
      );
      const entry = catalogueMatch ?? genericPick(input.colour, picked);
      if (entry && !picked.has(entry.id)) {
        picked.add(entry.id);
        recommendations.push(
          toRecommended(
            entry,
            'keep',
            null,
            bestKeeper,
            'strong',
            `Your own numbers back it: ${bestKeeper.scorePct}% score over ${bestKeeper.games} games, ` +
              `avg ${formatEval(bestKeeper.avgEvalAfter10Pawns)} after move 10` +
              (bestKeeper.blunderRatePct !== null && bestKeeper.blunderRatePct !== undefined
                ? `, ${formatBlunderRate(bestKeeper.blunderRatePct)} blunder rate`
                : '') +
              `. ${suffix}`,
          ),
        );
      }
    }
  }

  // 3. Nothing judged (all lines 1–2 games, or all middling): one solid
  //    starting point, labelled tentative, so the player still leaves with
  //    a decision.
  if (recommendations.length === 0) {
    const first = genericPick(input.colour, picked);
    if (first) {
      picked.add(first.id);
      recommendations.push(
        toRecommended(
          first,
          'learn',
          null,
          lines[0] ?? null,
          'tentative',
          'No line has enough games to judge yet, so this is a solid default to build around — not a verdict on what you have played.' +
            (suffix ? ` ${suffix}` : ''),
        ),
      );
    }
    if (input.colour === 'black') {
      const second = genericPick('black', picked);
      if (second) {
        recommendations.push(
          toRecommended(
            second,
            'learn',
            null,
            null,
            'tentative',
            'No line has enough games to judge yet, so this is a solid default to build around — not a verdict on what you have played.',
          ),
        );
      }
    }
  }

  // 4. Black needs coverage of both 1. e4 and 1. d4. If the advice so far
  //    only covers one side, add the generic answer to the other side.
  if (input.colour === 'black' && recommendations.length === 1 && !sharp) {
    const second = genericPick('black', picked);
    if (second) {
      recommendations.push(
        toRecommended(
          second,
          'learn',
          null,
          null,
          'tentative',
          'You need one answer to 1. e4 and one to 1. d4 — this covers the side your current advice does not.',
        ),
      );
    }
  }

  const headline =
    drops.length > 0 && bestKeeper && !keeperCoveredByReplacement
      ? `Keep ${bestKeeper.name} (${bestKeeper.scorePct}% score); drop ${drops.map((d) => d.fromName).join(', ')}.`
      : drops.length > 0 && bestKeeper && keeperCoveredByReplacement
        ? `Drop ${drops.map((d) => d.fromName).join(', ')} — replace ${drops.length === 1 ? 'it' : 'them'} with ${bestKeeper.name}, already your best-scoring line (${bestKeeper.scorePct}% score).`
        : drops.length > 0
          ? `Drop ${drops.map((d) => d.fromName).join(', ')} — the replacements below fix the leak.`
          : bestKeeper
            ? `Keep ${bestKeeper.name} (${bestKeeper.scorePct}% score) — it is working. Learn the line below as your backbone.`
            : 'No line stands out yet — learn the solid system below first.';

  const smallSampleLines = lines.filter((l) => l.games > 0 && l.games < MIN_GAMES_PER_LINE);
  return {
    colour: input.colour,
    status: 'ok',
    totalGames,
    headline,
    recommendations: recommendations.slice(0, 2),
    drops,
    note:
      smallSampleLines.length > 0
        ? `${smallSampleLines.map((l) => l.name).join(', ')} ${smallSampleLines.length === 1 ? 'has' : 'have'} fewer than ${MIN_GAMES_PER_LINE} games, so ${smallSampleLines.length === 1 ? 'it was' : 'they were'} not judged.`
        : null,
  };
}

/** Top-level entry point: advice for both colours from aggregated stats. */
export function adviseRepertoire(
  white: ColourOpeningInput,
  black: ColourOpeningInput,
  context?: AdvisorContext,
): RepertoireAdvice {
  return {
    white: adviseColour({ ...white, colour: 'white' }, context),
    black: adviseColour({ ...black, colour: 'black' }, context),
  };
}

/**
 * Slice C: build the advisor inputs from the full archive
 * (`archive.openings`) instead of from games loaded on the device.
 * Returns null when the archive has no opening rows — the panel then shows
 * its not-loaded state instead of advice built from a partial sample.
 *
 * The archive carries no per-line blunder rate and (currently) a null
 * avgEvalAfter10Pawns, so both stay null ("unknown", never 0) and lines
 * are judged on score % and games alone.
 */
export function colourInputsFromArchive(
  archive: ArchiveSummary | null | undefined,
): { white: ColourOpeningInput; black: ColourOpeningInput } | null {
  const rows = archive?.openings ?? [];
  if (rows.length === 0) return null;
  const toInput = (colour: PlayerColour): ColourOpeningInput => {
    const lines: OpeningLineStat[] = rows
      .filter((r) => (r.color ?? '').toLowerCase() === colour)
      .map((r) => ({
        name: (r.opening ?? 'Standard Game').trim() || 'Standard Game',
        ecoCode: r.ecoCode ?? undefined,
        games: r.games ?? 0,
        scorePct: r.scorePct ?? 0,
        blunderRatePct: null,
        avgEvalAfter10Pawns: r.avgEvalAfter10Pawns ?? null,
      }));
    return {
      colour,
      lines,
      totalGames: lines.reduce((sum, l) => sum + l.games, 0),
    };
  };
  return { white: toInput('white'), black: toInput('black') };
}

/**
 * Slice C: dominant time class from the archive's per-time-class game
 * counts, for the advisor's time-control context. Null when the archive
 * carries no per-time-class breakdown.
 */
export function dominantTimeClassFromArchive(
  archive: ArchiveSummary | null | undefined,
): string | null {
  const perTimeClass = archive?.perTimeClass;
  if (!perTimeClass) return null;
  let best: string | null = null;
  let bestGames = -1;
  for (const [tc, entry] of Object.entries(perTimeClass)) {
    const games = entry?.games ?? 0;
    if (games > bestGames) {
      bestGames = games;
      best = tc;
    }
  }
  return best;
}
