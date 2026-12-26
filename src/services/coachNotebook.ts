import type { GameAnalysisResult } from '../types/chess.ts';
import type { ArchiveSummary } from './archiveSummary.ts';
import {
  BLUNDER_PIECE_LABELS,
  causeOfBlunder,
  computeBlunderDiagnosis,
  pieceOfMove,
} from './blunderDiagnosis.ts';

/**
 * coachNotebook.ts — the coach's notebook: 5–7 observations about the
 * player, each computed from the archive aggregates and the loaded
 * analysed games, each carrying the rule that produced it.
 *
 * Nothing here is hard-coded about the user. Every observation has a
 * minimum-evidence threshold and only appears while the evidence still
 * meets it — when the numbers move, the observation disappears or (for
 * trend observations) flips. Example games come from the loaded games
 * on this device; an observation with no matching loaded game simply
 * shows no example link rather than inventing one.
 *
 * Not computed: recapture blunders. Detecting a recapture needs the
 * opponent's previous move, which neither the archive aggregates nor
 * the loaded analyses store (only the first 24 plies are kept, and the
 * PGN is not on the analysis record).
 */

export interface NotebookExample {
  gameId: string;
  label: string;
  url: string | null;
}

export interface NotebookObservation {
  id: string;
  title: string;
  evidence: string;
  /** The stated rule, so the player can see exactly what earned this note. */
  rule: string;
  examples: NotebookExample[];
}

function formatGameDate(endTimeSec: number): string {
  if (!endTimeSec || !Number.isFinite(endTimeSec)) return 'date unknown';
  return new Date(endTimeSec * 1000).toLocaleDateString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
}

function exampleOf(game: GameAnalysisResult): NotebookExample {
  return {
    gameId: game.gameId,
    label: `vs ${game.opponent} · ${formatGameDate(game.endTime)}`,
    url: game.url ? game.url : null,
  };
}

function firstExamples(
  games: GameAnalysisResult[],
  predicate: (game: GameAnalysisResult) => boolean,
  limit = 2,
): NotebookExample[] {
  const out: NotebookExample[] = [];
  for (const game of games) {
    if (out.length >= limit) break;
    if (predicate(game)) out.push(exampleOf(game));
  }
  return out;
}

function hourOfDay(endTimeSec: number): number | null {
  if (!endTimeSec || !Number.isFinite(endTimeSec)) return null;
  return new Date(endTimeSec * 1000).getHours();
}

export function computeCoachNotebook(
  games: GameAnalysisResult[],
  archive: ArchiveSummary | null,
): NotebookObservation[] {
  const observations: NotebookObservation[] = [];
  const diagnosis = computeBlunderDiagnosis(games);
  const blunders = games.flatMap((g) => g.flaggedMoves).filter((m) => m.classification === 'blunder');

  // 1. Time trouble — needs clock data on enough blunders.
  const clockKnown = blunders.filter(
    (m) => typeof m.clockRemainingSec === 'number' || typeof m.timeSpentSec === 'number',
  );
  const timeTrouble = clockKnown.filter((m) => causeOfBlunder(m) === 'timeTrouble');
  if (clockKnown.length >= 5 && timeTrouble.length / clockKnown.length >= 0.3) {
    observations.push({
      id: 'time-trouble',
      title: 'Blunders cluster in time trouble',
      evidence: `${timeTrouble.length} of ${clockKnown.length} blunders with clock data (${Math.round((timeTrouble.length / clockKnown.length) * 100)}%) came with under 10% of the clock left.`,
      rule: 'Shown when ≥30% of blunders with clock data (min 5) are time-trouble blunders.',
      examples: firstExamples(games, (g) =>
        g.flaggedMoves.some(
          (m) => m.classification === 'blunder' && causeOfBlunder(m) === 'timeTrouble',
        ),
      ),
    });
  }

  // 2. Rushing — fast moves with plenty of clock.
  const rushed = clockKnown.filter((m) => causeOfBlunder(m) === 'rushed');
  if (clockKnown.length >= 5 && rushed.length / clockKnown.length >= 0.2) {
    observations.push({
      id: 'rushed',
      title: 'Rushes moves with time on the clock',
      evidence: `${rushed.length} of ${clockKnown.length} blunders with clock data (${Math.round((rushed.length / clockKnown.length) * 100)}%) were played in under 5 seconds with at least 25% of the clock left.`,
      rule: 'Shown when ≥20% of blunders with clock data (min 5) are impulse moves.',
      examples: firstExamples(games, (g) =>
        g.flaggedMoves.some(
          (m) => m.classification === 'blunder' && causeOfBlunder(m) === 'rushed',
        ),
      ),
    });
  }

  // 3. Most-hung piece.
  const topPiece = diagnosis.byPiece[0];
  if (
    topPiece &&
    diagnosis.blunders >= 5 &&
    topPiece.share >= 0.3 &&
    topPiece.key !== 'pawn'
  ) {
    observations.push({
      id: 'hung-piece',
      title: `Hangs ${BLUNDER_PIECE_LABELS[topPiece.key].toLowerCase()}s most often`,
      evidence: `${topPiece.blunders} of ${diagnosis.blunders} blunders (${Math.round(topPiece.share * 100)}%) moved a ${BLUNDER_PIECE_LABELS[topPiece.key].toLowerCase()}.`,
      rule: 'Shown when one non-pawn piece accounts for ≥30% of blunders (min 5 blunders).',
      examples: firstExamples(games, (g) =>
        g.flaggedMoves.some(
          (m) => m.classification === 'blunder' && pieceOfMove(m).piece === topPiece.key,
        ),
      ),
    });
  }

  // 4. Phase concentration.
  const topPhase = [...diagnosis.byPhase].sort((a, b) => b.blunders - a.blunders)[0];
  if (topPhase && diagnosis.blunders >= 10 && topPhase.share >= 0.5) {
    observations.push({
      id: 'phase',
      title: `Most blunders land in the ${topPhase.label.toLowerCase()}`,
      evidence: `${topPhase.blunders} of ${diagnosis.blunders} blunders (${Math.round(topPhase.share * 100)}%) came in the ${topPhase.label.toLowerCase()}.`,
      rule: 'Shown when one phase holds ≥50% of blunders (min 10 blunders).',
      examples: firstExamples(games, (g) =>
        g.flaggedMoves.some(
          (m) => m.classification === 'blunder' && m.gamePhase === topPhase.key,
        ),
      ),
    });
  }

  // 5. Colour gap, from the full archive.
  const white = archive?.winRateByColour?.white;
  const black = archive?.winRateByColour?.black;
  if (
    white?.games !== null && white?.games !== undefined && white.games >= 50 &&
    black?.games !== null && black?.games !== undefined && black.games >= 50 &&
    white.winRate !== null && white.winRate !== undefined &&
    black.winRate !== null && black.winRate !== undefined &&
    Math.abs(white.winRate - black.winRate) >= 10
  ) {
    const better = white.winRate > black.winRate ? 'White' : 'Black';
    const betterRate = Math.round(Math.max(white.winRate, black.winRate));
    const worseRate = Math.round(Math.min(white.winRate, black.winRate));
    observations.push({
      id: 'colour-gap',
      title: `Scores much better as ${better}`,
      evidence: `${betterRate}% wins as ${better.toLowerCase()} vs ${worseRate}% as ${better === 'White' ? 'black' : 'white'} across the full archive.`,
      rule: 'Shown when the win-rate gap between colours is ≥10 points (min 50 games each).',
      examples: firstExamples(
        games,
        (g) => g.playerColor === better.toLowerCase() && g.result === 'win',
      ),
    });
  }

  // 6. Worst time class, from the full archive.
  if (archive?.perTimeClass) {
    const entries = Object.entries(archive.perTimeClass)
      .filter(
        ([, v]) =>
          (v.games ?? 0) >= 50 &&
          v.blundersPerGame !== null && v.blundersPerGame !== undefined,
      )
      .sort((a, b) => (b[1].blundersPerGame ?? 0) - (a[1].blundersPerGame ?? 0));
    const worst = entries[0];
    const best = entries[entries.length - 1];
    if (
      worst && best && entries.length >= 2 &&
      (worst[1].blundersPerGame ?? 0) >= 1.5 * (best[1].blundersPerGame ?? 0) &&
      (worst[1].blundersPerGame ?? 0) > 0
    ) {
      const label = worst[0].charAt(0).toUpperCase() + worst[0].slice(1);
      observations.push({
        id: 'time-class',
        title: `Blunders most in ${label}`,
        evidence: `${worst[1].blundersPerGame?.toFixed(2)} blunders per game in ${label.toLowerCase()} vs ${best[1].blundersPerGame?.toFixed(2)} in your cleanest time class, across the full archive.`,
        rule: 'Shown when one time class (min 50 games) blunders ≥1.5× as often per game as the cleanest.',
        examples: firstExamples(
          games,
          (g) =>
            g.timeClass.toLowerCase() === worst[0].toLowerCase() &&
            g.flaggedMoves.some((m) => m.classification === 'blunder'),
        ),
      });
    }
  }

  // 7. Tilt after a loss, from the full archive.
  const tilt = archive?.tilt;
  if (
    tilt?.afterLossBlundersPerGame !== null && tilt?.afterLossBlundersPerGame !== undefined &&
    tilt?.afterWinBlundersPerGame !== null && tilt?.afterWinBlundersPerGame !== undefined &&
    tilt.afterLossBlundersPerGame - tilt.afterWinBlundersPerGame >= 0.3
  ) {
    observations.push({
      id: 'tilt',
      title: 'Blunders more right after a loss',
      evidence: `${tilt.afterLossBlundersPerGame.toFixed(2)} blunders per game after a loss vs ${tilt.afterWinBlundersPerGame.toFixed(2)} after a win, across the full archive.`,
      rule: 'Shown when blunders per game after a loss exceed after a win by ≥0.30.',
      examples: [],
    });
  }

  // 8. Late-night games, from the full archive.
  if (
    tilt?.lateNightGames !== null && tilt?.lateNightGames !== undefined && tilt.lateNightGames >= 20 &&
    tilt?.lateNightWinRate !== null && tilt?.lateNightWinRate !== undefined && tilt.lateNightWinRate <= 40
  ) {
    observations.push({
      id: 'late-night',
      title: 'Late-night games cost you',
      evidence: `${Math.round(tilt.lateNightWinRate)}% wins in ${tilt.lateNightGames} late-night games across the full archive.`,
      rule: 'Shown when late-night win rate is ≤40% (min 20 late-night games).',
      examples: firstExamples(games, (g) => {
        const h = hourOfDay(g.endTime);
        return h !== null && (h >= 22 || h < 5) && g.result === 'loss';
      }),
    });
  }

  // 9. Worst opening line, from the full archive.
  if (archive?.openings) {
    const worstOpening = [...archive.openings]
      .filter(
        (o) =>
          (o.games ?? 0) >= 10 &&
          o.scorePct !== null && o.scorePct !== undefined,
      )
      .sort((a, b) => (a.scorePct ?? 100) - (b.scorePct ?? 100))[0];
    if (worstOpening && (worstOpening.scorePct ?? 100) <= 35 && worstOpening.opening) {
      observations.push({
        id: 'worst-opening',
        title: `Struggles in the ${worstOpening.opening}`,
        evidence: `${Math.round(worstOpening.scorePct ?? 0)}% score across ${worstOpening.games} games as ${worstOpening.color ?? 'either colour'} in the full archive.`,
        rule: 'Shown when an opening (min 10 games) scores ≤35%.',
        examples: firstExamples(
          games,
          (g) =>
            g.opening === worstOpening.opening &&
            (worstOpening.color ? g.playerColor === worstOpening.color : true),
        ),
      });
    }
  }

  // 10. Recurring top leak, from the full archive.
  const topLeak = archive?.topLeaks?.[0];
  if (topLeak?.label && (topLeak.count ?? 0) >= 10) {
    observations.push({
      id: 'top-leak',
      title: `Recurring leak: ${topLeak.label}`,
      evidence: `${topLeak.count} flagged moves across ${topLeak.games ?? '?'} games in the full archive.`,
      rule: 'Shown when the top archive leak has ≥10 flagged moves.',
      examples: firstExamples(games, (g) =>
        (topLeak.exampleGameIds ?? []).includes(g.gameId),
      ),
    });
  }

  // 11. Recent trend, from the full archive (positive or negative).
  const recent = archive?.recent30d;
  if (
    recent?.games !== null && recent?.games !== undefined && recent.games >= 20 &&
    recent?.blundersPerGame !== null && recent?.blundersPerGame !== undefined &&
    archive?.blundersPerGame !== null && archive?.blundersPerGame !== undefined &&
    archive.blundersPerGame > 0
  ) {
    const ratio = recent.blundersPerGame / archive.blundersPerGame;
    if (ratio <= 0.85) {
      observations.push({
        id: 'trend-down',
        title: 'Blunders trending down over the last 30 days',
        evidence: `${recent.blundersPerGame.toFixed(2)} blunders per game in the last 30 days (${recent.games} games) vs ${archive.blundersPerGame.toFixed(2)} across the full archive.`,
        rule: 'Shown when the last-30-days blunder rate is ≤85% of the full-archive rate (min 20 recent games).',
        examples: [],
      });
    } else if (ratio >= 1.2) {
      observations.push({
        id: 'trend-up',
        title: 'Blunders up over the last 30 days',
        evidence: `${recent.blundersPerGame.toFixed(2)} blunders per game in the last 30 days (${recent.games} games) vs ${archive.blundersPerGame.toFixed(2)} across the full archive.`,
        rule: 'Shown when the last-30-days blunder rate is ≥120% of the full-archive rate (min 20 recent games).',
        examples: [],
      });
    }
  }

  // 12. Conversion — only when the archive actually stores it (it is null
  // when server evals are unavailable, so this simply does not appear).
  const conversion = archive?.conversion;
  if (
    conversion?.winningPositions !== null && conversion?.winningPositions !== undefined &&
    conversion.winningPositions >= 10 &&
    conversion?.conversionRate !== null && conversion?.conversionRate !== undefined &&
    conversion.conversionRate < 70
  ) {
    observations.push({
      id: 'conversion',
      title: 'Lets winning positions slip',
      evidence: `Converted ${Math.round(conversion.conversionRate)}% of ${conversion.winningPositions} winning positions in the full archive.`,
      rule: 'Shown when fewer than 70% of winning positions are converted (min 10).',
      examples: firstExamples(games, (g) => Boolean(g.hadWinningAdvantage) && g.result !== 'win'),
    });
  }

  // 13. Improving in an opening (beat-past-self), from the full archive.
  const improving = archive?.beatPastSelf?.byOpening?.find(
    (o) =>
      o.recentBlundersPerGame !== null && o.recentBlundersPerGame !== undefined &&
      o.olderBlundersPerGame !== null && o.olderBlundersPerGame !== undefined &&
      o.olderBlundersPerGame > 0 &&
      (o.gamesRecent ?? 0) >= 5 &&
      o.recentBlundersPerGame <= 0.7 * o.olderBlundersPerGame,
  );
  if (improving?.opening) {
    observations.push({
      id: 'improving-opening',
      title: `Improving in the ${improving.opening}`,
      evidence: `${improving.recentBlundersPerGame?.toFixed(2)} blunders per game recently vs ${improving.olderBlundersPerGame?.toFixed(2)} before, in the full archive.`,
      rule: 'Shown when recent blunders per game in an opening are ≤70% of the older rate (min 5 recent games).',
      examples: firstExamples(games, (g) => g.opening === improving.opening),
    });
  }

  return observations.slice(0, 7);
}
