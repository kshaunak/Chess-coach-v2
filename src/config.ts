/**
 * Central Gemini model and application configuration for Chess Coach.
 * Change MODEL or FALLBACK_MODELS here to switch models everywhere.
 *
 * GEMINI MODEL FALLBACK CHAIN (Shaunak's order, 2026-12-24) — every ID
 * verified against Google's Gemini API docs on 2026-12-24:
 *   1. Helium           -> `gemini-helium`            (official models page,
 *      ai.google.dev/gemini-api/docs/models; GA 18 Dec 2026)
 *   2. Hydrogen         -> `gemini-4-hydrogen`        (same official page)
 *   3. Flash latest     -> `gemini-flash-latest`      (Google's rolling
 *      alias, "points to the latest Gemini Flash model" — Google Genkit
 *      plugin docs, genkit.dev/docs/js/integrations/google-genai/)
 *   4. Flash lite latest -> `gemini-flash-lite-latest` (same Genkit docs;
 *      rolling alias for the latest Flash-Lite model)
 *   5. 3.5 Flash Lite   -> `gemini-3.5-flash-lite`    (official models page)
 * No name in the chain is unverified. The old fallbacks `gemini-2.5-flash`
 * / `gemini-2.5-flash-lite` were REMOVED: Google deprecated the 2.5 models
 * on 1 Dec 2026 and they return 404 for newly created API keys.
 *
 * COST-CAP CONFLICT, MADE EXPLICIT: the chain has 5 models, but the
 * per-action cost cap (`GEMINI_MAX_ATTEMPTS` in `api/geminiClient.ts`,
 * default 2) still applies — one logical generation costs at most 2 Gemini
 * calls. So by default only positions 1–2 (Helium, then Hydrogen) are ever
 * tried per action; positions 3–5 are the ordered reserve for when the
 * operator deliberately raises the cap (env `GEMINI_MAX_ATTEMPTS`, 1–5).
 * Do NOT raise the cap silently: 5 attempts per click would burn up to
 * 5x the Gemini calls the daily caps were sized for.
 */
export const MODEL = 'gemini-helium';
export const FALLBACK_MODELS = [
  'gemini-4-hydrogen',
  'gemini-flash-latest',
  'gemini-flash-lite-latest',
  'gemini-3.5-flash-lite',
] as const;
/** The full ordered fallback chain: primary first, then every fallback. */
export const GEMINI_MODEL_CHAIN = [MODEL, ...FALLBACK_MODELS] as const;
export const THINKING_LEVEL = 'high' as const;

export type ThinkingLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

/** Minimum delay between consecutive Gemini API requests (shared queue). */
export const GEMINI_MIN_INTERVAL_MS = 2000;

/** Backoff duration after receiving an HTTP 429 rate-limit error. */
export const GEMINI_RATE_LIMIT_BACKOFF_MS = 15000;

/** Number of untagged mistakes sent per batch when tagging. */
export const TAG_BATCH_SIZE = 8;

/** Maximum number of recent chat messages kept and sent as context. */
export const COACH_CHAT_HISTORY_LIMIT = 10;

/** Minimum game count in Lichess Opening Explorer to consider a position "in book". */
export const OUT_OF_BOOK_MIN_GAMES = 100;

/** Engine depth for routine game analysis and puzzle tolerance checks. */
export const DEFAULT_ANALYSIS_DEPTH = 12;

/** Engine depth & lines for Coach position questions ("Ask about this position"). */
export const POSITION_QUESTION_DEPTH = 14;
export const POSITION_QUESTION_MULTIPV = 3;

/** Tolerance (centipawns) within which a puzzle move is still accepted as correct. */
export const PUZZLE_TOLERANCE_CP = 50;

/** Spaced repetition intervals in days for boxes 1–5. */
export const SRS_INTERVAL_DAYS = [1, 3, 7, 14, 30] as const;

/** Days without activity before showing the reminder banner. */
export const INACTIVITY_REMINDER_DAYS = 7;
