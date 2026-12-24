/**
 * archiveCoachProfile.ts — build the profile JSON the `coach_summary`
 * action receives, from the FULL ARCHIVE (`profile.archive`) instead of
 * the ~150 games loaded on the device.
 *
 * The server action accepts arbitrary profile JSON and prompts Gemini
 * with "based ONLY on this player weakness profile JSON", so what is
 * sent decides what the summary can claim. This builder only includes
 * figures the archive actually knows:
 *
 * - games/rates overall and per time class, win rates by colour,
 *   top leaks, tilt, openings, weekly focus, beat-past-self, recent 30d.
 * - rating / aim / trend.
 *
 * Deliberately ABSENT (never invented):
 * - `conversion` — `archive.conversion` is null because the stored
 *   analyses carry no per-ply evals (`analyses.evals` is always NULL),
 *   so no winning-position conversion rate exists to quote. The key is
 *   omitted entirely (not sent as null/0) so Gemini cannot restate a
 *   made-up figure, and the server prompt carries a matching guard.
 * - `timePressure` — the archive's share is null (no counters stored).
 * - `byTheme` / `byPhase` / `byThinkingError` — archive leaks are
 *   opening-line only; the archive carries no theme tags.
 * - `totalMovesAnalyzed` / `byTimeOfDay` — not stored in the archive.
 */

import type { ArchiveSummary } from './archiveSummary.ts';

/** A finite number, or undefined when the value is missing / not a number. */
function num(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Include a key only when its value is defined. */
function setIf<T>(out: Record<string, unknown>, key: string, value: T | undefined): void {
  if (value !== undefined) out[key] = value;
}

const TIME_CLASS_LABELS: Record<string, string> = {
  rapid: 'Rapid',
  blitz: 'Blitz',
  bullet: 'Bullet',
  daily: 'Daily',
  classical: 'Classical',
};

function timeClassLabel(timeClass: string): string {
  const key = timeClass.toLowerCase();
  return TIME_CLASS_LABELS[key] ?? (key ? key[0].toUpperCase() + key.slice(1) : 'Other');
}

/**
 * Build the coach-summary profile JSON from a parsed full-archive
 * summary. Returns null when the archive carries no usable game count,
 * so the caller falls back to the loaded-games profile.
 */
export function buildArchiveCoachProfile(
  archive: ArchiveSummary | null | undefined,
): Record<string, unknown> | null {
  if (!archive) return null;
  const gamesAnalysed = num(archive.gamesAnalysed) ?? num(archive.gamesTotal);
  if (!gamesAnalysed || gamesAnalysed <= 0) return null;

  const profile: Record<string, unknown> = {
    scope: {
      source: 'full archive',
      gamesAnalyzed: gamesAnalysed,
      ...(archive.computedAt ? { computedAt: archive.computedAt } : {}),
    },
    gamesAnalyzed: gamesAnalysed,
  };

  const rating: Record<string, unknown> = {};
  setIf(rating, 'current', num(archive.currentRating));
  setIf(rating, 'aim', num(archive.aimRating));
  setIf(rating, 'aimDelta', num(archive.aimDelta));
  setIf(rating, 'trendPerMonth', num(archive.ratingTrendPerMonth));
  setIf(rating, 'confidence', archive.confidence ?? undefined);
  if (archive.aimReasons?.length) rating.aimReasons = archive.aimReasons;
  if (Object.keys(rating).length > 0) profile.rating = rating;

  const blundersPerGame = num(archive.blundersPerGame);
  const mistakesPerGame = num(archive.mistakesPerGame);
  const missedWinsPerGame = num(archive.missedWinsPerGame);
  setIf(profile, 'blundersPerGame', blundersPerGame);
  setIf(profile, 'mistakesPerGame', mistakesPerGame);
  setIf(profile, 'missedWinsPerGame', missedWinsPerGame);
  // Totals are derived honestly from the per-game rates, not counted.
  if (blundersPerGame !== undefined) profile.totalBlunders = Math.round(blundersPerGame * gamesAnalysed);
  if (mistakesPerGame !== undefined) profile.totalMistakes = Math.round(mistakesPerGame * gamesAnalysed);
  if (missedWinsPerGame !== undefined) profile.totalMissedWins = Math.round(missedWinsPerGame * gamesAnalysed);

  if (archive.perTimeClass) {
    const byTimeClass = Object.entries(archive.perTimeClass)
      .map(([timeClass, entry]) => {
        if (!entry) return null;
        const games = num(entry.games) ?? num(entry.gamesAnalysed);
        const row: Record<string, unknown> = { timeClass, label: timeClassLabel(timeClass) };
        setIf(row, 'games', games);
        setIf(row, 'winRate', num(entry.winRate));
        setIf(row, 'blundersPerGame', num(entry.blundersPerGame));
        setIf(row, 'mistakesPerGame', num(entry.mistakesPerGame));
        setIf(row, 'missedWinsPerGame', num(entry.missedWinsPerGame));
        setIf(row, 'currentRating', num(entry.currentRating));
        return row;
      })
      .filter((row): row is Record<string, unknown> => row !== null);
    if (byTimeClass.length > 0) profile.byTimeClass = byTimeClass;
  }

  if (archive.winRateByColour) {
    const byColour: Record<string, unknown> = {};
    for (const colour of ['white', 'black'] as const) {
      const entry = archive.winRateByColour[colour];
      if (!entry) continue;
      const row: Record<string, unknown> = {};
      setIf(row, 'games', num(entry.games));
      setIf(row, 'winRate', num(entry.winRate));
      if (Object.keys(row).length > 0) byColour[colour] = row;
    }
    if (Object.keys(byColour).length > 0) profile.winRateByColour = byColour;
  }

  if (archive.topLeaks?.length) {
    profile.topLeaks = archive.topLeaks
      .filter((leak) => leak?.label)
      .slice(0, 5)
      .map((leak) => {
        const row: Record<string, unknown> = { label: leak.label };
        setIf(row, 'games', num(leak.games));
        setIf(row, 'count', num(leak.count));
        setIf(row, 'ratePerGame', num(leak.ratePerGame));
        return row;
      });
  }

  if (archive.tilt) {
    const tilt: Record<string, unknown> = {};
    setIf(tilt, 'afterLossBlundersPerGame', num(archive.tilt.afterLossBlundersPerGame));
    setIf(tilt, 'afterWinBlundersPerGame', num(archive.tilt.afterWinBlundersPerGame));
    setIf(tilt, 'lateNightWinRate', num(archive.tilt.lateNightWinRate));
    setIf(tilt, 'lateNightGames', num(archive.tilt.lateNightGames));
    setIf(tilt, 'lateNightBlundersPerGame', num(archive.tilt.lateNightBlundersPerGame));
    if (Object.keys(tilt).length > 0) profile.tilt = tilt;
  }

  if (archive.openings?.length) {
    profile.openings = [...archive.openings]
      .filter((op) => op?.opening && num(op.games) !== undefined)
      .sort((a, b) => (num(b.games) ?? 0) - (num(a.games) ?? 0))
      .slice(0, 8)
      .map((op) => {
        const row: Record<string, unknown> = { opening: op.opening };
        setIf(row, 'ecoCode', op.ecoCode ?? undefined);
        setIf(row, 'color', op.color ?? undefined);
        setIf(row, 'games', num(op.games));
        setIf(row, 'scorePct', num(op.scorePct));
        return row;
      });
  }

  if (archive.weeklyFocus?.label) {
    const focus: Record<string, unknown> = { label: archive.weeklyFocus.label };
    setIf(focus, 'reason', archive.weeklyFocus.reason ?? undefined);
    profile.weeklyFocus = focus;
  }

  if (archive.beatPastSelf) {
    const beat: Record<string, unknown> = {};
    for (const window of ['recent', 'older'] as const) {
      const entry = archive.beatPastSelf[window];
      if (!entry) continue;
      const row: Record<string, unknown> = {};
      setIf(row, 'label', entry.label ?? undefined);
      setIf(row, 'games', num(entry.games));
      setIf(row, 'winRate', num(entry.winRate));
      setIf(row, 'blundersPerGame', num(entry.blundersPerGame));
      if (Object.keys(row).length > 0) beat[window] = row;
    }
    if (Object.keys(beat).length > 0) profile.beatPastSelf = beat;
  }

  if (archive.recent30d) {
    const recent: Record<string, unknown> = {};
    setIf(recent, 'games', num(archive.recent30d.games));
    setIf(recent, 'winRate', num(archive.recent30d.winRate));
    setIf(recent, 'blundersPerGame', num(archive.recent30d.blundersPerGame));
    if (Object.keys(recent).length > 0) profile.recent30d = recent;
  }

  return profile;
}

/**
 * True when a stored coach summary was written from far fewer games
 * than the archive now holds (less than half the archive total) — e.g.
 * the 50-game summary on a phone whose archive holds 8,318 games.
 * "Far below" is deliberately a wide bar: a summary from 4,500 of
 * 8,318 games is a partial sample too, but not the stale-card case this
 * exists to retire; the Generate button stays available for that.
 */
export function isStaleCoachSummary(
  record: { gamesCount?: number | null } | null | undefined,
  archive: ArchiveSummary | null | undefined,
): boolean {
  if (!record || !archive) return false;
  const total = num(archive.gamesAnalysed) ?? num(archive.gamesTotal);
  if (!total || total <= 0) return false;
  const count = num(record.gamesCount) ?? 0;
  return count < total * 0.5;
}
