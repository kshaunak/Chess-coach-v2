/**
 * Coach-facing player profile lookup.
 *
 * Returns the stored compact `player_profiles` row when it is fresh
 * (updated within 7 days); otherwise recomputes it from the user's
 * Supabase games + analyses (see api/aggregates.ts) and returns the fresh
 * result. Returns null when the user has no games/analyses yet, so the
 * caller falls back to its existing player-context path.
 *
 * Used by api/coach.ts only — never by the browser directly.
 */
import { sbGet } from './supabaseAdmin.ts';
import { recomputeAggregates, type PlayerProfileData } from './aggregates.ts';

const FRESH_MS = 7 * 24 * 60 * 60 * 1000;

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export async function getPlayerProfile(uid: string): Promise<PlayerProfileData | null> {
  const rows = await sbGet(
    'player_profiles',
    `user_id=eq.${encodeURIComponent(uid)}&select=profile,updated_at&limit=1`,
  );
  if (rows.length > 0) {
    const row = rows[0];
    const updatedAt = typeof row.updated_at === 'string' ? Date.parse(row.updated_at) : NaN;
    if (Number.isFinite(updatedAt) && Date.now() - updatedAt < FRESH_MS) {
      const profile = row.profile;
      if (isRecord(profile) && typeof profile.userId === 'string') {
        return profile as unknown as PlayerProfileData;
      }
    }
  }

  // No stored profile, or stale: recompute. With no games at all the
  // recompute still writes an (empty) profile; treat "no analysed games
  // and no rating" as "nothing useful yet" and return null so the coach
  // falls back to the client-supplied player context.
  try {
    const { aggregates, profile } = await recomputeAggregates(uid);
    if (aggregates.gamesAnalysed === 0 && aggregates.currentRating === null) {
      return null;
    }
    return profile;
  } catch {
    // A stale stored profile is better than nothing; the recompute path
    // already tried above, so only fall through when there is nothing.
    const stored = rows.length > 0 && isRecord(rows[0].profile) ? rows[0].profile : null;
    return stored as unknown as PlayerProfileData | null;
  }
}
