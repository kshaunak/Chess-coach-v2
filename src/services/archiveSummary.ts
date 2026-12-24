/**
 * archiveSummary.ts — Slice C: the shared client type for the full-archive
 * summary (`profile.archive`).
 *
 * ONE canonical shape. Every field is optional/nullable: an old stored
 * profile may carry no `archive` at all, and any field may be absent.
 * Every consumer reads defensively — a missing field renders as "not
 * loaded yet", never as a number invented from the ~150 games on device.
 *
 * The server slice fills this from api/aggregates.ts; this file only
 * describes the shape the client may receive.
 *
 * Slice B added the defensive parser: parseArchiveSummary(profileDoc,
 * aggregatesRow?) reads profile.archive (falling back to the aggregates
 * row's fields where the same data exists) and returns null when no
 * usable archive data exists. It fetches nothing itself.
 */

export interface ArchivePerTimeClassEntry {
  games?: number | null;
  gamesAnalysed?: number | null;
  winRate?: number | null;
  blundersPerGame?: number | null;
  mistakesPerGame?: number | null;
  missedWinsPerGame?: number | null;
  currentRating?: number | null;
}

export interface ArchiveWinRateByColourEntry {
  games?: number | null;
  winRate?: number | null;
}

export interface ArchiveOpening {
  opening?: string | null;
  ecoCode?: string | null;
  /** 'white' | 'black' — the colour the player played this opening as. */
  color?: string | null;
  games?: number | null;
  /** Score % = (wins + 0.5 * draws) / games * 100. */
  scorePct?: number | null;
  /** Average engine eval (pawns, player's perspective) after move 10. Null: not stored. */
  avgEvalAfter10Pawns?: number | null;
  /**
   * Representative game ids for this line (most recent first, analysed
   * first, at most 3). Absent on profiles stored before the recompute
   * that added them — the trainer then falls back to loaded games for
   * the line's moves, and shows "moves not available" if none exist.
   */
  exampleGameIds?: string[] | null;
}

export interface ArchiveTopLeak {
  label?: string | null;
  /** Leak kind when the server knows it (e.g. a thinking-error key); absent for opening-line leaks. */
  kind?: string | null;
  games?: number | null;
  count?: number | null;
  ratePerGame?: number | null;
  /** Game ids carrying this leak — fetched on demand for drill positions. */
  exampleGameIds?: string[] | null;
}

export interface ArchiveTilt {
  afterLossBlundersPerGame?: number | null;
  afterWinBlundersPerGame?: number | null;
  lateNightWinRate?: number | null;
  lateNightGames?: number | null;
  lateNightBlundersPerGame?: number | null;
}

export interface ArchiveConversion {
  winningPositions?: number | null;
  converted?: number | null;
  drawn?: number | null;
  lost?: number | null;
  conversionRate?: number | null;
}

export interface ArchiveBeatPastSelfWindow {
  label?: string | null;
  games?: number | null;
  winRate?: number | null;
  blundersPerGame?: number | null;
}

export interface ArchiveBeatPastSelfByOpening {
  opening?: string | null;
  color?: string | null;
  gamesRecent?: number | null;
  gamesOlder?: number | null;
  recentBlundersPerGame?: number | null;
  olderBlundersPerGame?: number | null;
  recentWinRate?: number | null;
  olderWinRate?: number | null;
}

export interface ArchiveBeatPastSelf {
  recent?: ArchiveBeatPastSelfWindow | null;
  older?: ArchiveBeatPastSelfWindow | null;
  byOpening?: ArchiveBeatPastSelfByOpening[] | null;
}

export interface ArchiveRecent30d {
  games?: number | null;
  winRate?: number | null;
  blundersPerGame?: number | null;
}

export interface ArchiveWeeklyFocus {
  label?: string | null;
  reason?: string | null;
}

export interface ArchiveSummary {
  computedAt?: string | null;
  gamesTotal?: number | null;
  gamesAnalysed?: number | null;
  currentRating?: number | null;
  aimRating?: number | null;
  aimDelta?: number | null;
  horizonWeeks?: number | null;
  confidence?: 'low' | 'medium' | 'high' | string | null;
  aimReasons?: string[] | null;
  ratingTrendPerMonth?: number | null;
  gamesPerWeek?: number | null;
  blundersPerGame?: number | null;
  mistakesPerGame?: number | null;
  missedWinsPerGame?: number | null;
  perTimeClass?: Record<string, ArchivePerTimeClassEntry> | null;
  winRateByColour?: {
    white?: ArchiveWinRateByColourEntry | null;
    black?: ArchiveWinRateByColourEntry | null;
  } | null;
  openings?: ArchiveOpening[] | null;
  topLeaks?: ArchiveTopLeak[] | null;
  tilt?: ArchiveTilt | null;
  conversion?: ArchiveConversion | null;
  timePressure?: { share?: number | null } | null;
  beatPastSelf?: ArchiveBeatPastSelf | null;
  recent30d?: ArchiveRecent30d | null;
  weeklyFocus?: ArchiveWeeklyFocus | null;
}

/**
 * "Full archive · updated <time>" line for panels showing archive figures.
 * Returns null when the archive has no usable timestamp, so callers show
 * their not-loaded state instead of a dateless claim.
 */
export function formatArchiveUpdated(computedAt?: string | null): string | null {
  if (!computedAt) return null;
  const date = new Date(computedAt);
  if (Number.isNaN(date.getTime())) return `Full archive · updated ${computedAt}`;
  const formatted = date.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
  return `Full archive · updated ${formatted}`;
}

/** Shown wherever a summary figure needs the full archive and it is not loaded. */
export const ARCHIVE_NOT_LOADED_MESSAGE =
  'Full-archive figures not loaded yet — refresh your coach profile';

/** Human-readable update time for an archive summary, or 'date unknown'. */
export function formatArchiveUpdatedAt(a: ArchiveSummary | null | undefined): string {
  if (!a?.computedAt || typeof a.computedAt !== 'string') return 'date unknown';
  const date = new Date(a.computedAt);
  if (Number.isNaN(date.getTime())) return 'date unknown';
  return date.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Coverage line shown with every archive figure, e.g.
 * "Full archive · 8,318 games · updated 24 Dec 2026, 10:30 am".
 * The game count comes from archive.gamesTotal when present.
 */
export function formatArchiveLine(a: ArchiveSummary | null | undefined): string {
  if (!a) return 'Full archive · figures not loaded yet';
  const games = a.gamesTotal ?? a.gamesAnalysed;
  const count =
    typeof games === 'number' && Number.isFinite(games) ? games.toLocaleString('en-IN') : null;
  return count
    ? `Full archive · ${count} games · updated ${formatArchiveUpdatedAt(a)}`
    : `Full archive · updated ${formatArchiveUpdatedAt(a)}`;
}

// ---------------------------------------------------------------------------
// Defensive parsing (Slice B)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asInt(value: unknown): number | null {
  const n = asNumber(value);
  return n === null ? null : Math.floor(n);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function asStringArray(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const out = value.filter((v): v is string => typeof v === 'string' && v.length > 0);
  return out.length > 0 ? out : null;
}

/**
 * Normalise a win-rate / score percent to 0–100. The server's archive
 * fields are percents, but a 0–1 fraction is accepted too (0.45 → 45);
 * anything else passes through clamped to 0–100. Slice C consumers
 * already display these values with a '%' suffix, so percent is the
 * shared convention.
 */
function asPercent(value: unknown): number | null {
  const n = asNumber(value);
  if (n === null) return null;
  if (n > 0 && n <= 1) return Math.round(n * 1000) / 10;
  return Math.min(100, Math.max(0, n));
}

function asConfidence(value: unknown): ArchiveSummary['confidence'] {
  return value === 'low' || value === 'medium' || value === 'high' ? value : null;
}

function parsePerTimeClass(value: unknown): Record<string, ArchivePerTimeClassEntry> | null {
  if (!isRecord(value)) return null;
  const out: Record<string, ArchivePerTimeClassEntry> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!isRecord(entry)) continue;
    out[key.toLowerCase()] = {
      games: asInt(entry.games),
      gamesAnalysed: asInt(entry.gamesAnalysed ?? entry.games_analysed),
      winRate: asPercent(entry.winRate ?? entry.win_rate),
      blundersPerGame: asNumber(entry.blundersPerGame ?? entry.blunders_per_game),
      mistakesPerGame: asNumber(entry.mistakesPerGame ?? entry.mistakes_per_game),
      missedWinsPerGame: asNumber(entry.missedWinsPerGame ?? entry.missed_wins_per_game),
      currentRating: asInt(entry.currentRating ?? entry.current_rating),
    };
  }
  return Object.keys(out).length > 0 ? out : null;
}

function parseWinRateByColour(value: unknown): ArchiveSummary['winRateByColour'] {
  if (!isRecord(value)) return null;
  const parseSide = (side: unknown) => {
    if (!isRecord(side)) return null;
    return { games: asInt(side.games), winRate: asPercent(side.winRate ?? side.win_rate) };
  };
  const white = parseSide(value.white);
  const black = parseSide(value.black);
  if (!white && !black) return null;
  return { white, black };
}

function parseOpenings(value: unknown): ArchiveOpening[] | null {
  if (!Array.isArray(value)) return null;
  const out: ArchiveOpening[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const opening = asString(item.opening);
    if (!opening) continue;
    out.push({
      opening,
      ecoCode: asString(item.ecoCode ?? item.eco_code),
      color: asString(item.color),
      games: asInt(item.games),
      scorePct: asPercent(item.scorePct ?? item.score_pct ?? item.winRate ?? item.win_rate),
      avgEvalAfter10Pawns: asNumber(item.avgEvalAfter10Pawns ?? item.avg_eval_after_10_pawns),
      exampleGameIds: asStringArray(item.exampleGameIds ?? item.example_game_ids),
    });
  }
  return out.length > 0 ? out : null;
}

function parseTopLeaks(value: unknown): ArchiveTopLeak[] | null {
  if (!Array.isArray(value)) return null;
  const out: ArchiveTopLeak[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const label = asString(item.label);
    if (!label) continue;
    out.push({
      label,
      kind: asString(item.kind),
      games: asInt(item.games),
      count: asInt(item.count),
      ratePerGame: asNumber(item.ratePerGame ?? item.rate_per_game),
      exampleGameIds: asStringArray(item.exampleGameIds ?? item.example_game_ids),
    });
  }
  return out.length > 0 ? out : null;
}

function parseTilt(value: unknown): ArchiveTilt | null {
  if (!isRecord(value)) return null;
  const out: ArchiveTilt = {
    afterLossBlundersPerGame: asNumber(
      value.afterLossBlundersPerGame ?? value.after_loss_blunders_per_game,
    ),
    afterWinBlundersPerGame: asNumber(
      value.afterWinBlundersPerGame ?? value.after_win_blunders_per_game,
    ),
    lateNightWinRate: asPercent(value.lateNightWinRate ?? value.late_night_win_rate),
    lateNightGames: asInt(value.lateNightGames ?? value.late_night_games),
    lateNightBlundersPerGame: asNumber(
      value.lateNightBlundersPerGame ?? value.late_night_blunders_per_game,
    ),
  };
  return Object.values(out).some((v) => v !== null) ? out : null;
}

function parseConversion(value: unknown): ArchiveConversion | null {
  if (!isRecord(value)) return null;
  const out: ArchiveConversion = {
    winningPositions: asInt(value.winningPositions ?? value.winning_positions),
    converted: asInt(value.converted),
    drawn: asInt(value.drawn),
    lost: asInt(value.lost),
    conversionRate: asPercent(value.conversionRate ?? value.conversion_rate),
  };
  return Object.values(out).some((v) => v !== null) ? out : null;
}

function parseWindow(value: unknown): ArchiveBeatPastSelfWindow | null {
  if (!isRecord(value)) return null;
  const out: ArchiveBeatPastSelfWindow = {
    label: asString(value.label),
    games: asInt(value.games),
    winRate: asPercent(value.winRate ?? value.win_rate),
    blundersPerGame: asNumber(value.blundersPerGame ?? value.blunders_per_game),
  };
  return out.label !== null || out.games !== null || out.winRate !== null || out.blundersPerGame !== null
    ? out
    : null;
}

function parseBeatPastSelf(value: unknown): ArchiveBeatPastSelf | null {
  if (!isRecord(value)) return null;
  const byOpening: ArchiveBeatPastSelfByOpening[] = [];
  if (Array.isArray(value.byOpening)) {
    for (const item of value.byOpening) {
      if (!isRecord(item)) continue;
      const opening = asString(item.opening);
      if (!opening) continue;
      byOpening.push({
        opening,
        color: asString(item.color),
        gamesRecent: asInt(item.gamesRecent ?? item.games_recent),
        gamesOlder: asInt(item.gamesOlder ?? item.games_older),
        recentBlundersPerGame: asNumber(item.recentBlundersPerGame ?? item.recent_blunders_per_game),
        olderBlundersPerGame: asNumber(item.olderBlundersPerGame ?? item.older_blunders_per_game),
        recentWinRate: asPercent(item.recentWinRate ?? item.recent_win_rate),
        olderWinRate: asPercent(item.olderWinRate ?? item.older_win_rate),
      });
    }
  }
  const recent = parseWindow(value.recent);
  const older = parseWindow(value.older);
  if (!recent && !older && byOpening.length === 0) return null;
  return { recent, older, byOpening: byOpening.length > 0 ? byOpening : null };
}

function parseWeeklyFocus(value: unknown): ArchiveWeeklyFocus | null {
  if (!isRecord(value)) return null;
  const label = asString(value.label);
  const reason = asString(value.reason);
  if (!label && !reason) return null;
  return { label, reason };
}

/** Parse one `archive` object (camelCase or snake_case keys). Null when it carries nothing usable. */
function parseArchiveObject(raw: unknown): ArchiveSummary | null {
  if (!isRecord(raw)) return null;
  const summary: ArchiveSummary = {
    computedAt: asString(raw.computedAt ?? raw.computed_at),
    gamesTotal: asInt(raw.gamesTotal ?? raw.games_total),
    gamesAnalysed: asInt(raw.gamesAnalysed ?? raw.games_analysed),
    currentRating: asInt(raw.currentRating ?? raw.current_rating),
    aimRating: asInt(raw.aimRating ?? raw.aim_rating),
    aimDelta: asInt(raw.aimDelta ?? raw.aim_delta),
    horizonWeeks: asInt(raw.horizonWeeks ?? raw.horizon_weeks),
    confidence: asConfidence(raw.confidence),
    aimReasons: asStringArray(raw.aimReasons ?? raw.aim_reasons),
    ratingTrendPerMonth: asNumber(raw.ratingTrendPerMonth ?? raw.rating_trend_per_month),
    gamesPerWeek: asNumber(raw.gamesPerWeek ?? raw.games_per_week),
    blundersPerGame: asNumber(raw.blundersPerGame ?? raw.blunders_per_game),
    mistakesPerGame: asNumber(raw.mistakesPerGame ?? raw.mistakes_per_game),
    missedWinsPerGame: asNumber(raw.missedWinsPerGame ?? raw.missed_wins_per_game),
    perTimeClass: parsePerTimeClass(raw.perTimeClass ?? raw.per_time_class),
    winRateByColour: parseWinRateByColour(raw.winRateByColour ?? raw.win_rate_by_colour),
    openings: parseOpenings(raw.openings),
    topLeaks: parseTopLeaks(raw.topLeaks ?? raw.top_leaks),
    tilt: parseTilt(raw.tilt),
    conversion: raw.conversion === null ? null : parseConversion(raw.conversion),
    timePressure: isRecord(raw.timePressure ?? raw.time_pressure)
      ? {
          share: asNumber(
            (raw.timePressure as Record<string, unknown> | undefined)?.share ??
              (raw.time_pressure as Record<string, unknown> | undefined)?.share,
          ),
        }
      : null,
    beatPastSelf: parseBeatPastSelf(raw.beatPastSelf ?? raw.beat_past_self),
    recent30d: (() => {
      const w = parseWindow(raw.recent30d ?? raw.recent_30d);
      return w ? { games: w.games, winRate: w.winRate, blundersPerGame: w.blundersPerGame } : null;
    })(),
    weeklyFocus: parseWeeklyFocus(raw.weeklyFocus ?? raw.weekly_focus),
  };
  return hasUsableData(summary) ? summary : null;
}

function hasUsableData(a: ArchiveSummary): boolean {
  return (
    (a.gamesTotal !== null && a.gamesTotal !== undefined) ||
    (a.gamesAnalysed !== null && a.gamesAnalysed !== undefined) ||
    (a.currentRating !== null && a.currentRating !== undefined) ||
    (a.aimRating !== null && a.aimRating !== undefined) ||
    (a.blundersPerGame !== null && a.blundersPerGame !== undefined) ||
    (a.perTimeClass !== null && a.perTimeClass !== undefined) ||
    (a.openings !== null && a.openings !== undefined) ||
    (a.topLeaks !== null && a.topLeaks !== undefined) ||
    (a.recent30d !== null && a.recent30d !== undefined) ||
    (a.beatPastSelf !== null && a.beatPastSelf !== undefined) ||
    (a.weeklyFocus !== null && a.weeklyFocus !== undefined)
  );
}

/**
 * Fallback from the same data stored elsewhere on the profile / aggregates
 * row, for profiles written before `archive` existed. The aggregates row
 * (fetchAggregates' `row`) carries games_analysed, rating_current,
 * aim_rating, openings, top_leaks, time_pressure and missed_win_rate; the
 * profile doc itself carries rating / aimRating / topLeaks / gamesAnalysed
 * at the top level. Only fields that exist are filled in.
 */
function parseFallback(profileDoc: unknown, aggregatesRow: unknown): ArchiveSummary | null {
  const profile = isRecord(profileDoc) ? profileDoc : null;
  // fetchAggregates returns { version, updatedAt, row }; callers may pass
  // the whole result or just its `row`.
  const agg = isRecord(aggregatesRow)
    ? isRecord(aggregatesRow.row)
      ? aggregatesRow.row
      : aggregatesRow
    : null;
  if (!profile && !agg) return null;

  const pick = (obj: Record<string, unknown> | null, ...keys: string[]): unknown => {
    if (!obj) return undefined;
    for (const key of keys) {
      if (obj[key] !== undefined && obj[key] !== null) return obj[key];
    }
    return undefined;
  };

  // Aggregates rows store the trend as a nested { perMonth, gamesPerWeek } object.
  const trendRecord = isRecord(pick(agg, 'rating_trend')) ? (pick(agg, 'rating_trend') as Record<string, unknown>) : null;
  const timePressure = pick(agg, 'time_pressure') ?? pick(profile, 'timePressure');
  const timePressureRecord = isRecord(timePressure) ? timePressure : null;

  const summary: ArchiveSummary = {
    computedAt:
      asString(pick(profile, 'updatedAt', 'updated_at')) ??
      asString(pick(agg, 'updatedAt', 'updated_at')),
    gamesAnalysed:
      asInt(pick(agg, 'gamesAnalysed', 'games_analysed')) ??
      asInt(pick(profile, 'gamesAnalysed', 'games_analysed')),
    currentRating:
      asInt(pick(profile, 'rating', 'currentRating', 'current_rating')) ??
      asInt(pick(agg, 'rating_current')),
    aimRating:
      asInt(pick(profile, 'aimRating', 'aim_rating')) ?? asInt(pick(agg, 'aim_rating')),
    aimDelta: asInt(pick(profile, 'aimDelta', 'aim_delta')),
    horizonWeeks:
      asInt(pick(profile, 'horizonWeeks', 'horizon_weeks')) ??
      asInt(pick(agg, 'aim_horizon_weeks')),
    confidence: asConfidence(pick(profile, 'confidence')),
    aimReasons: asStringArray(pick(profile, 'reasons', 'aimReasons', 'aim_reasons')),
    ratingTrendPerMonth:
      asNumber(pick(profile, 'ratingTrendPerMonth', 'rating_trend_per_month')) ??
      asNumber(trendRecord?.perMonth ?? trendRecord?.per_month),
    gamesPerWeek: asNumber(trendRecord?.gamesPerWeek ?? trendRecord?.games_per_week),
    missedWinsPerGame:
      asNumber(pick(agg, 'missed_win_rate')) ??
      asNumber(pick(profile, 'missedWinRate', 'missed_win_rate')),
    openings: parseOpenings(pick(agg, 'openings') ?? pick(profile, 'openings')),
    topLeaks: parseTopLeaks(pick(agg, 'top_leaks', 'topLeaks') ?? pick(profile, 'topLeaks')),
    timePressure: timePressureRecord ? { share: asNumber(timePressureRecord.share) } : null,
  };
  return hasUsableData(summary) ? summary : null;
}

/**
 * Read the full-archive summary out of a fetched player-profile document
 * (from getPlayerProfile), optionally falling back to the aggregates row
 * (from fetchAggregates) where the same data exists. Returns null when no
 * usable archive data exists — callers must show the not-loaded state,
 * never silently fall back to loaded-games numbers.
 */
export function parseArchiveSummary(
  profileDoc: unknown,
  aggregatesRow?: unknown,
): ArchiveSummary | null {
  const profile = isRecord(profileDoc) ? profileDoc : null;
  const direct =
    parseArchiveObject(profile?.archive) ??
    parseArchiveObject(isRecord(profile?.profile) ? profile.profile.archive : undefined) ??
    parseArchiveObject(
      isRecord(aggregatesRow)
        ? aggregatesRow.archive ?? (isRecord(aggregatesRow.row) ? aggregatesRow.row.archive : undefined)
        : undefined,
    );
  if (direct) return direct;
  return parseFallback(profileDoc, aggregatesRow);
}
