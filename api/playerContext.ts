/**
 * Slice A — server-side validation of client-supplied coach personalisation.
 *
 * The client sends `playerContext`, an optional `systemInstruction`, and (for
 * some actions) a `focusLeak` in the POST body. Nothing in the body is
 * trusted verbatim:
 *
 * - `playerContext` is validated field by field; a supplied-but-invalid
 *   context is rejected (the handlers answer 400).
 * - A client-supplied `systemInstruction` is validated for injection
 *   markers, but even a valid one is NEVER inserted into a prompt. The
 *   server rebuilds its own instruction from the validated context via
 *   `serverSystemInstruction()` (see below).
 * - `focusLeak` is validated before its theme/label/evidence reach a prompt.
 *
 * Note on the Gemini call: `generateWithFallback` (api/geminiClient.ts)
 * accepts a `systemInstruction` option. Handlers pass the server-rebuilt
 * instruction (`serverSystemInstruction(ctx)`) as that option whenever a
 * player context was supplied, so it REPLACES the generic default
 * `SYSTEM_INSTRUCTION` entirely — the model never sees the generic ~1100
 * instruction alongside the personalised one. When no player context was
 * supplied the option is left undefined and the default applies.
 * `withCoachInstruction()` below is retained only as a legacy helper; the
 * handlers no longer prepend a delimited instruction block to prompts.
 */
import {
  buildSystemInstruction,
  EXPLANATION_THEMES,
  FALLBACK_RATING,
  type PlayerCoachContext,
  type WeeklyFocusLeakSummary,
} from '../src/services/coachExplanation.ts';

/** Time classes the coach personalisation understands. */
export const PLAYER_TIME_CLASSES = ['rapid', 'blitz', 'bullet', 'daily', 'classical'] as const;

export type PlayerTimeClass = (typeof PLAYER_TIME_CLASSES)[number];

/** A validated player context: only the fields the client actually supplied. */
export interface ValidatedPlayerContext {
  rating?: number;
  timeClass?: string;
  username?: string;
}

const TIME_CLASS_SET = new Set<string>(PLAYER_TIME_CLASSES);
const THEME_SET = new Set<string>(EXPLANATION_THEMES);

/** Prompt-injection markers rejected in any client-supplied instruction text. */
const INJECTION_MARKERS = ['ignore previous', 'system:', 'developer:', 'jailbreak'] as const;

/** Matches http(s)://… and www.… URLs. */
const URL_PATTERN = /https?:\/\/[^\s]+|www\.[^\s]+/i;

/**
 * Validate a client-supplied player context. Returns the validated context
 * (only the fields that were supplied and valid), or `null` when the value
 * is absent OR invalid — callers that must distinguish the two cases should
 * use `parsePlayerContext()` instead.
 *
 * - rating: integer 400–3000.
 * - timeClass: one of rapid/blitz/bullet/daily/classical (lowercased).
 * - username: string, trimmed, at most 64 chars (empty after trimming is dropped).
 */
export function validatePlayerContext(raw: unknown): ValidatedPlayerContext | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const out: ValidatedPlayerContext = {};

  if (rec.rating !== undefined && rec.rating !== null) {
    if (
      typeof rec.rating !== 'number' ||
      !Number.isInteger(rec.rating) ||
      rec.rating < 400 ||
      rec.rating > 3000
    ) {
      return null;
    }
    out.rating = rec.rating;
  }

  if (rec.timeClass !== undefined && rec.timeClass !== null) {
    if (typeof rec.timeClass !== 'string') return null;
    const timeClass = rec.timeClass.trim().toLowerCase();
    if (!TIME_CLASS_SET.has(timeClass)) return null;
    out.timeClass = timeClass;
  }

  if (rec.username !== undefined && rec.username !== null) {
    if (typeof rec.username !== 'string') return null;
    const username = rec.username.trim();
    if (username.length > 64) return null;
    if (username.length > 0) out.username = username;
  }

  return out;
}

/**
 * Parse a player context from a request body with three outcomes:
 * - `null` — nothing was supplied (context is optional; use the fallback).
 * - a `ValidatedPlayerContext` — supplied and valid.
 * - `undefined` — supplied but invalid (the handler should answer 400).
 */
export function parsePlayerContext(
  raw: unknown,
): ValidatedPlayerContext | null | undefined {
  if (raw === null || raw === undefined) return null;
  return validatePlayerContext(raw) ?? undefined;
}

/**
 * Validate a client-supplied focus leak. Returns the validated leak, or
 * `null` when absent or invalid.
 *
 * - theme: must be one of EXPLANATION_THEMES.
 * - label: string, trimmed, 1–120 chars.
 * - count: integer ≥ 0.
 * - ratePerGame: finite number ≥ 0.
 * - evidence: string, trimmed, at most 500 chars.
 */
export function validateFocusLeak(raw: unknown): WeeklyFocusLeakSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;

  if (typeof rec.theme !== 'string' || !THEME_SET.has(rec.theme)) return null;

  if (typeof rec.label !== 'string') return null;
  const label = rec.label.trim();
  if (label.length === 0 || label.length > 120) return null;

  if (typeof rec.count !== 'number' || !Number.isInteger(rec.count) || rec.count < 0) {
    return null;
  }

  if (
    typeof rec.ratePerGame !== 'number' ||
    !Number.isFinite(rec.ratePerGame) ||
    rec.ratePerGame < 0
  ) {
    return null;
  }

  if (typeof rec.evidence !== 'string') return null;
  const evidence = rec.evidence.trim();
  if (evidence.length > 500) return null;

  return { theme: rec.theme, label, count: rec.count, ratePerGame: rec.ratePerGame, evidence };
}

/**
 * Validate a client-supplied system instruction. Returns the trimmed
 * instruction when it is acceptable, otherwise `null`. Accept ONLY a string
 * of at most 2000 chars that contains none of the prompt-injection markers
 * ('ignore previous', 'system:', 'developer:', 'jailbreak',
 * case-insensitive) and no URLs.
 *
 * Even an accepted string is never trusted verbatim: handlers always use
 * `serverSystemInstruction(ctx)` for the actual instruction. `ctx` is
 * accepted for call-site symmetry (and so a future cross-check has the
 * context at hand) and is intentionally not used to approve client text.
 */
export function validateSystemInstruction(
  raw: unknown,
  _ctx: ValidatedPlayerContext | null,
): string | null {
  void _ctx;
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (text.length === 0 || text.length > 2000) return null;
  const lowered = text.toLowerCase();
  if (INJECTION_MARKERS.some((marker) => lowered.includes(marker))) return null;
  if (URL_PATTERN.test(text)) return null;
  return text;
}

/**
 * Rebuild the coach system instruction server-side from the validated
 * context. The client-supplied instruction text is never used — the rating
 * (or the 1100 fallback when unknown) and time class come only from the
 * validated context.
 */
export function serverSystemInstruction(ctx: ValidatedPlayerContext | null): string {
  const playerCtx: PlayerCoachContext | undefined = ctx
    ? {
        rating: ctx.rating ?? null,
        timeClass: ctx.timeClass ?? null,
        username: ctx.username ?? null,
      }
    : undefined;
  return buildSystemInstruction(playerCtx);
}

/** Human-readable player description for prompts, e.g. "a player rated about 1234 (mainly rapid)". */
export function describePlayer(ctx: ValidatedPlayerContext | null): string {
  if (ctx && typeof ctx.rating === 'number') {
    return `a player rated about ${ctx.rating}${ctx.timeClass ? ` (mainly ${ctx.timeClass})` : ''}`;
  }
  return `a player rated about ${FALLBACK_RATING} (rating unknown — do not assume a level beyond this)`;
}

/** One-line rendering of a validated focus leak for inclusion in a prompt. */
export function formatFocusLeak(leak: WeeklyFocusLeakSummary): string {
  return (
    `This week's ONE focus leak: theme "${leak.theme}" (${leak.label}) — ` +
    `${leak.count} flagged moves, about ${leak.ratePerGame} per game. ` +
    `Evidence: ${leak.evidence}`
  );
}

/**
 * Legacy helper: prepend the server-rebuilt coach instruction to a prompt
 * as a clearly delimited block. No longer used by the handlers — they pass
 * `serverSystemInstruction(ctx)` as the `systemInstruction` option to
 * `generateWithFallback` instead, so the personalised instruction replaces
 * the generic default rather than sitting alongside it in the prompt.
 * Kept exported for any other caller that still needs a prompt-level block.
 */
export function withCoachInstruction(
  input: string,
  ctx: ValidatedPlayerContext | null,
): string {
  return (
    '[COACH INSTRUCTION — this block describes the player you are coaching. Follow it when pitching level, examples and advice.]\n' +
    `${serverSystemInstruction(ctx)}\n` +
    '[/COACH INSTRUCTION]\n\n' +
    input
  );
}
