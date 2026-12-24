/**
 * beatPastSelf.ts — Slice C: "Beat your past self", from the full archive.
 *
 * The comparison is NO LONGER computed from games loaded on the device:
 * it is read from `archive.beatPastSelf`, which the server computes over
 * all analysed games (recent window vs an older window, per opening and
 * colour). The local per-game computation that used to live here is
 * deleted — there is one source of truth for this comparison.
 *
 * What the archive carries per window / per opening:
 * - blunders per game (primary: fewer is better)
 * - win rate (higher is better)
 * - games in each window
 * What it does NOT carry, and this module never invents:
 * - W/D/L splits, flagged-moves-per-game, dominant blunder phase, or
 *   per-game accuracy. Those fields do not exist on the archive rows, so
 *   the panel shows only blunders per game and win rate.
 *
 * Window labels come from the archive (`recent.label` / `older.label`),
 * so the panel never hard-codes "last 30 days vs 90–120 days ago".
 */

import type { ArchiveSummary } from './archiveSummary.ts';

/** Max rows shown, so a large repertoire stays a readable panel. */
export const BEAT_PAST_SELF_MAX_OPENINGS = 8;

/** Blunders/game must fall by at least this much to count as improvement. */
const BLUNDER_IMPROVEMENT_THRESHOLD = 0.2;
/** Win rate must rise by at least this many points to count on its own. */
const WIN_RATE_IMPROVEMENT_THRESHOLD = 10;

export type BeatPastSelfVerdict = 'improved' | 'same' | 'worse';

export interface ArchiveBeatPastSelfWindowStats {
  label: string;
  games: number;
  winRate: number;
  blundersPerGame: number;
}

export interface ArchiveBeatPastSelfComparison {
  key: string;
  opening: string;
  playerColor: 'white' | 'black';
  then: ArchiveBeatPastSelfWindowStats;
  now: ArchiveBeatPastSelfWindowStats;
  /** now minus then; negative means fewer blunders per game (good). */
  blundersPerGameDelta: number;
  /** now minus then, in percentage points; positive is good. */
  winRateDelta: number;
  verdict: BeatPastSelfVerdict;
  verdictText: string;
}

export interface ArchiveBeatPastSelfOverall {
  openingsCompared: number;
  improved: number;
  same: number;
  worse: number;
  then: ArchiveBeatPastSelfWindowStats;
  now: ArchiveBeatPastSelfWindowStats;
  blundersPerGameDelta: number;
  winRateDelta: number;
  summaryText: string;
}

export interface ArchiveBeatPastSelfResult {
  hasEnoughData: boolean;
  comparisons: ArchiveBeatPastSelfComparison[];
  overall: ArchiveBeatPastSelfOverall | null;
  /** Human-readable reason when hasEnoughData is false. */
  notEnoughDataReason: string | null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function verdictFor(blundersPerGameDelta: number, winRateDelta: number): BeatPastSelfVerdict {
  const blundersBetter = blundersPerGameDelta <= -BLUNDER_IMPROVEMENT_THRESHOLD;
  const blundersWorse = blundersPerGameDelta >= BLUNDER_IMPROVEMENT_THRESHOLD;
  const blundersNotWorse = blundersPerGameDelta < BLUNDER_IMPROVEMENT_THRESHOLD;
  const blundersNotBetter = blundersPerGameDelta > -BLUNDER_IMPROVEMENT_THRESHOLD;
  const winRateBetter = winRateDelta >= WIN_RATE_IMPROVEMENT_THRESHOLD;
  const winRateWorse = winRateDelta <= -WIN_RATE_IMPROVEMENT_THRESHOLD;

  if ((blundersBetter && !winRateWorse) || (winRateBetter && blundersNotWorse)) {
    return 'improved';
  }
  if ((blundersWorse && !winRateBetter) || (winRateWorse && blundersNotBetter)) {
    return 'worse';
  }
  return 'same';
}

function verdictTextFor(
  verdict: BeatPastSelfVerdict,
  blundersPerGameDelta: number,
  winRateDelta: number,
): string {
  const blunderBit =
    blundersPerGameDelta < 0
      ? `${Math.abs(blundersPerGameDelta).toFixed(2)} fewer blunders per game`
      : blundersPerGameDelta > 0
        ? `${blundersPerGameDelta.toFixed(2)} more blunders per game`
        : 'same blunders per game';
  const winBit =
    winRateDelta > 0
      ? `${winRateDelta} pts higher win rate`
      : winRateDelta < 0
        ? `${Math.abs(winRateDelta)} pts lower win rate`
        : 'same win rate';
  if (verdict === 'improved') return `Improved — ${blunderBit}, ${winBit}.`;
  if (verdict === 'worse') return `Worse — ${blunderBit}, ${winBit}.`;
  return `About the same — ${blunderBit}, ${winBit}.`;
}

/**
 * Build the then-vs-now comparison from the archive summary, or null when
 * the archive (or its beatPastSelf block) has not loaded yet. A present
 * but empty block is "not enough data", not a comparison built on nothing.
 */
export function beatPastSelfFromArchive(
  archive: ArchiveSummary | null | undefined,
): ArchiveBeatPastSelfResult | null {
  if (!archive) return null;
  const block = archive.beatPastSelf;
  if (!block) return null;

  const recentLabel = block.recent?.label ?? 'Recent';
  const olderLabel = block.older?.label ?? 'Older';
  const overallThen: ArchiveBeatPastSelfWindowStats = {
    label: olderLabel,
    games: block.older?.games ?? 0,
    winRate: block.older?.winRate ?? 0,
    blundersPerGame: block.older?.blundersPerGame ?? 0,
  };
  const overallNow: ArchiveBeatPastSelfWindowStats = {
    label: recentLabel,
    games: block.recent?.games ?? 0,
    winRate: block.recent?.winRate ?? 0,
    blundersPerGame: block.recent?.blundersPerGame ?? 0,
  };

  const emptyResult = (reason: string): ArchiveBeatPastSelfResult => ({
    hasEnoughData: false,
    comparisons: [],
    overall: null,
    notEnoughDataReason: reason,
  });

  const rows = (block.byOpening ?? []).filter(
    (r) => (r.gamesRecent ?? 0) > 0 && (r.gamesOlder ?? 0) > 0 && (r.opening ?? '').trim() !== '',
  );
  if (rows.length === 0) {
    if (overallNow.games === 0 && overallThen.games === 0) {
      return emptyResult(
        'The archive has no recent-vs-older comparison yet — play and analyse more games and it will appear here.',
      );
    }
    return emptyResult(
      `No opening has games in both windows (${overallNow.games} in ${recentLabel}, ${overallThen.games} in ${olderLabel}). Play the same openings in both windows to unlock the per-opening comparison.`,
    );
  }

  const comparisons: ArchiveBeatPastSelfComparison[] = rows.map((r) => {
    const opening = (r.opening ?? 'Standard Game').trim() || 'Standard Game';
    const playerColor: 'white' | 'black' = r.color === 'black' ? 'black' : 'white';
    const then: ArchiveBeatPastSelfWindowStats = {
      label: olderLabel,
      games: r.gamesOlder ?? 0,
      winRate: r.olderWinRate ?? 0,
      blundersPerGame: r.olderBlundersPerGame ?? 0,
    };
    const now: ArchiveBeatPastSelfWindowStats = {
      label: recentLabel,
      games: r.gamesRecent ?? 0,
      winRate: r.recentWinRate ?? 0,
      blundersPerGame: r.recentBlundersPerGame ?? 0,
    };
    const blundersPerGameDelta = round2(now.blundersPerGame - then.blundersPerGame);
    const winRateDelta = now.winRate - then.winRate;
    const verdict = verdictFor(blundersPerGameDelta, winRateDelta);
    return {
      key: `${playerColor}::${opening}`,
      opening,
      playerColor,
      then,
      now,
      blundersPerGameDelta,
      winRateDelta,
      verdict,
      verdictText: verdictTextFor(verdict, blundersPerGameDelta, winRateDelta),
    };
  });

  // Best improvement first, then most games — the openings you fixed most stand out.
  comparisons.sort((a, b) => {
    if (a.blundersPerGameDelta !== b.blundersPerGameDelta) {
      return a.blundersPerGameDelta - b.blundersPerGameDelta;
    }
    return b.now.games + b.then.games - (a.now.games + a.then.games);
  });
  const shown = comparisons.slice(0, BEAT_PAST_SELF_MAX_OPENINGS);

  const overallBlunderDelta = round2(overallNow.blundersPerGame - overallThen.blundersPerGame);
  const overallWinDelta = overallNow.winRate - overallThen.winRate;
  const improved = shown.filter((c) => c.verdict === 'improved').length;
  const worse = shown.filter((c) => c.verdict === 'worse').length;
  const same = shown.length - improved - worse;
  const overallVerdict = verdictFor(overallBlunderDelta, overallWinDelta);
  // Describe whichever metric actually moved; the verdict can be driven
  // by win rate alone, so never attribute it to blunders when the blunder
  // delta is zero.
  const driverBits: string[] = [];
  if (overallBlunderDelta < 0) {
    driverBits.push(`${Math.abs(overallBlunderDelta).toFixed(2)} fewer blunders per game`);
  } else if (overallBlunderDelta > 0) {
    driverBits.push(`${overallBlunderDelta.toFixed(2)} more blunders per game`);
  }
  if (overallWinDelta > 0) {
    driverBits.push(`${overallWinDelta} pts higher win rate`);
  } else if (overallWinDelta < 0) {
    driverBits.push(`${Math.abs(overallWinDelta)} pts lower win rate`);
  }
  const driver =
    driverBits.length > 0 ? driverBits.join(' and ') : 'no change in blunders per game or win rate';
  const counts = `(${improved} improved, ${same} about the same, ${worse} worse)`;
  const openingsWord = shown.length === 1 ? 'opening' : 'openings';
  const summaryText =
    overallVerdict === 'improved'
      ? `You're beating your past self: ${driver} than ${olderLabel.toLowerCase()} across ${shown.length} ${openingsWord} ${counts}.`
      : overallVerdict === 'worse'
        ? `Your past self is ahead for now: ${driver} than ${olderLabel.toLowerCase()} across ${shown.length} ${openingsWord} ${counts}.`
        : `Holding steady vs ${olderLabel.toLowerCase()} across ${shown.length} ${openingsWord} ${counts} — ${driver}.`;

  return {
    hasEnoughData: true,
    comparisons: shown,
    overall: {
      openingsCompared: shown.length,
      improved,
      same,
      worse,
      then: overallThen,
      now: overallNow,
      blundersPerGameDelta: overallBlunderDelta,
      winRateDelta: overallWinDelta,
      summaryText,
    },
    notEnoughDataReason: null,
  };
}
