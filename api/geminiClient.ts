/**
 * Shared Gemini client helper for the server-side API routes (`api/coach.ts`,
 * `api/explain.ts`).
 *
 * Cost controls live here, in one place:
 * - Thinking level is chosen PER ACTION, not one global value. Cheap,
 *   mechanical work (tagging, weekly review) runs at `low`; a single move
 *   explanation runs at `medium`; only open-ended reasoning (coach chat,
 *   weekly plan, position questions) runs at `high`.
 * - Fallback follows the ordered 5-model chain in `src/config.ts`
 *   (`GEMINI_MODEL_CHAIN`: Helium → Hydrogen → Flash latest → Flash lite
 *   latest → 3.5 Flash Lite), and by default ONE logical generation walks
 *   the WHOLE chain (`GEMINI_MAX_ATTEMPTS`, default 5 = the chain length,
 *   overridable via env `GEMINI_MAX_ATTEMPTS`, clamped 1–5). This is
 *   deliberate, decided 2026-12-24: on Google's free tier the quota is
 *   per model per day (Helium ~20/day, Hydrogen ~20/day, Flash-Lite
 *   models much higher), so stopping after 2 attempts would strand the
 *   remaining models' quota and fail the user while AI capacity is still
 *   available. Walking the chain only costs extra Gemini calls when an
 *   earlier model actually fails (429 / 404 / 5xx / timeout); a healthy
 *   first attempt still costs exactly 1 call. The daily caps in
 *   `api/rateLimit.ts` still count one logical call once, however many
 *   models it tries. To cap cost again, lower the cap with env
 *   `GEMINI_MAX_ATTEMPTS` (1–5) — do not silently reintroduce a
 *   2-attempt default.
 * - A 404 / NOT_FOUND from a model (e.g. a retired model ID) advances to
 *   the next model in the chain instead of failing outright — otherwise a
 *   single bad model ID would defeat the whole fallback chain. A 429 /
 *   RESOURCE_EXHAUSTED likewise advances: quota exhaustion on one model
 *   is exactly what the chain exists for. 5xx and timeouts also advance.
 *   Other 4xx errors (400, auth) still throw immediately — a different
 *   model will not fix them.
 * - Every Gemini call is bounded by a server-side timeout
 *   (`GEMINI_SERVER_TIMEOUT_MS`, 30s), and one logical generation is
 *   bounded by an overall budget (`GEMINI_TOTAL_TIMEOUT_MS`, 45s):
 *   each attempt gets min(30s, remaining budget), so the worst case is
 *   45s of Gemini time — inside the client's 55s abort and the Vercel
 *   function's 60s `maxDuration`. 429/404/5xx responses return fast (no
 *   retry delay in the loop below), so a quota-exhaustion walk of all 5
 *   models is normally a few seconds. The per-attempt timeout is
 *   deliberately NOT shortened to fit 5 attempts into a shorter budget
 *   (7s/attempt would cut off legitimate high-thinking answers); the
 *   total budget is the bound instead — see
 *   `docs/deployment-vercel.md` §8 for the trade-off.
 *
 * Model IDs verified 2026-12-24 against Google's Gemini API docs
 * (ai.google.dev/gemini-api/docs/models for `gemini-helium`,
 * `gemini-4-hydrogen`, `gemini-3.5-flash-lite`; Google's Genkit plugin docs
 * for the rolling aliases `gemini-flash-latest` and
 * `gemini-flash-lite-latest`). The deprecated `gemini-2.5-*` IDs are gone.
 */
import { GoogleGenAI } from '@google/genai';
import { GEMINI_MODEL_CHAIN, type ThinkingLevel } from '../src/config.ts';
import { SYSTEM_INSTRUCTION } from '../src/services/coachExplanation.ts';

/** Server-side timeout per Gemini attempt. */
export const GEMINI_SERVER_TIMEOUT_MS = 30_000;

/**
 * Overall wall-clock budget for one logical generation (all attempts
 * combined). Each attempt gets min(GEMINI_SERVER_TIMEOUT_MS, remaining
 * budget), so Gemini time is at most 45s — inside the client's 55s abort
 * and the Vercel function's 60s `maxDuration` (see vercel.json). A slow
 * attempt can no longer strand the request past the client's abort: the
 * budget expires first and the caller answers 504. Added 2026-12-24
 * after "Summarize my recent progress" timed out on the client at 35s
 * while the server was still walking the chain (worst case was 150s).
 */
export const GEMINI_TOTAL_TIMEOUT_MS = 45_000;

/**
 * Maximum Gemini attempts per logical generation. Default 5 — the full
 * fallback chain length — so one action exhausts every available model
 * before failing (free-tier quota is per model per day; see the header
 * comment). Override with env `GEMINI_MAX_ATTEMPTS` (clamped to 1–5, the
 * chain length) to lower the cap deliberately: each extra attempt is an
 * extra Gemini call per user action, but only when an earlier model
 * actually fails — a healthy first attempt still costs exactly 1 call.
 */
export function geminiMaxAttempts(): number {
  const raw = Number.parseInt(process.env.GEMINI_MAX_ATTEMPTS ?? '', 10);
  if (!Number.isFinite(raw)) return GEMINI_MODEL_CHAIN.length;
  return Math.min(Math.max(raw, 1), GEMINI_MODEL_CHAIN.length);
}

/** Back-compat constant: the default cap (full chain). Prefer `geminiMaxAttempts()`. */
export const GEMINI_MAX_ATTEMPTS = GEMINI_MODEL_CHAIN.length;

export type { ThinkingLevel };

/**
 * Thinking level per action. Keep cheap/classification work low; reserve
 * `high` for open-ended reasoning where the extra thinking is justified.
 */
export const THINKING_LEVEL_BY_ACTION = {
  tag_batch: 'low',
  weekly_review: 'low',
  // Explanations are short grounded JSON (max 80 words + one-sentence
  // lesson + a theme enum) from supplied engine data — cheap work, not
  // open-ended reasoning. Was 'medium': a medium-thinking attempt could
  // run ~30s, burning most of the 45s generation budget on one model
  // and 504ing before the chain could advance (2026-12-25).
  explain: 'low',
  coach_summary: 'medium',
  thought_patterns: 'medium',
  weekly_plan: 'high',
  coach_chat: 'high',
  position_question: 'high',
} as const satisfies Record<string, ThinkingLevel>;

export type GeminiAction = keyof typeof THINKING_LEVEL_BY_ACTION;

export function thinkingLevelFor(action: GeminiAction): ThinkingLevel {
  return THINKING_LEVEL_BY_ACTION[action];
}

/**
 * Ordered models to try for one logical generation: the fallback chain
 * (`GEMINI_MODEL_CHAIN`, Shaunak's order) truncated to the attempt cap
 * (`geminiMaxAttempts()`, default 5 = the whole chain). Deduplicated. So
 * by default this is all five models; setting env `GEMINI_MAX_ATTEMPTS`
 * lower truncates it from the tail.
 */
export function modelsToTry(): string[] {
  const models = [...GEMINI_MODEL_CHAIN];
  return [...new Set(models)].slice(0, geminiMaxAttempts());
}

export function getClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

export function isRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { status?: number; code?: number; message?: string };
  if (record.status === 429 || record.code === 429) return true;
  const message = typeof record.message === 'string' ? record.message : '';
  return /429|resource_exhausted|rate limit|quota/i.test(message);
}

/** True for upstream 5xx errors, where trying the fallback model may help. */
function isRetryableServerError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { status?: number; code?: number };
  const status = record.status ?? record.code;
  return typeof status === 'number' && status >= 500 && status < 600;
}

/**
 * True when the upstream says the requested model does not exist
 * (404 / NOT_FOUND — e.g. a retired model ID). Advancing to the next model
 * in the chain is the correct response; failing outright would let one bad
 * ID defeat the whole fallback chain. Other 4xx errors (400, auth) still
 * throw immediately — a different model will not fix them.
 */
export function isModelNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const record = err as { status?: number; code?: number; message?: string };
  if (record.status === 404 || record.code === 404) return true;
  const message = typeof record.message === 'string' ? record.message : '';
  return /404|not_found|model .* not (found|available)|no longer available/i.test(message);
}

export function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && err.message.includes('timed out after');
}

/** Rejects if `promise` does not settle within `ms`. The upstream call may
 * still complete server-side; this only bounds how long we wait for it. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Gemini request timed out after ${ms}ms`)),
      ms,
    );
    // Don't keep the process alive just for the timeout.
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function runSingleAttempt(
  ai: GoogleGenAI,
  model: string,
  input: string,
  thinkingLevel: ThinkingLevel,
  schema?: Record<string, unknown>,
  systemInstruction?: string,
  timeoutMs: number = GEMINI_SERVER_TIMEOUT_MS,
): Promise<string> {
  const interaction = await withTimeout(
    ai.interactions.create({
      model,
      input,
      system_instruction: systemInstruction ?? SYSTEM_INSTRUCTION,
      generation_config: { thinking_level: thinkingLevel },
      ...(schema
        ? {
            response_format: {
              type: 'text',
              mime_type: 'application/json',
              schema,
            },
          }
        : {}),
      store: false,
    }),
    timeoutMs,
  );
  return interaction.output_text ?? '';
}

export interface GenerateOptions {
  /** Prompt to send. */
  input: string;
  /** Per-action thinking level — see THINKING_LEVEL_BY_ACTION. */
  thinkingLevel: ThinkingLevel;
  /** JSON schema for structured output. Omit for free-text answers. */
  schema?: Record<string, unknown>;
  /**
   * Full replacement system instruction for this generation. When
   * supplied (non-empty), it replaces the default `SYSTEM_INSTRUCTION`
   * entirely — the model never sees the generic instruction on any
   * attempt. Omit it (or pass undefined) to keep the default, which is
   * the fallback for callers with no player context.
   */
  systemInstruction?: string;
  /**
   * Optional validator for structured output. Return the parsed value, or
   * `null` when the raw text is not usable. When validation fails on an
   * attempt, the next chain attempt (within the cap) re-sends the prompt
   * with a "return only valid JSON" repair hint instead of spending an
   * extra call beyond the cap.
   */
  validate?: (raw: string) => unknown;
  /** Hint appended to the fallback attempt when the first output failed validation. */
  repairHint?: string;
  /**
   * Per-attempt timeout override (ms). Defaults to
   * `GEMINI_SERVER_TIMEOUT_MS` (30s). A caller whose generation is
   * short should pass a smaller value: with the 45s overall budget, a
   * 30s per-attempt cap lets one slow model strand the chain (30s +
   * 15s left is not enough for a second attempt to finish), while a
   * 15s cap lets three models get a full attempt inside the budget.
   */
  attemptTimeoutMs?: number;
}

export interface GenerateResult {
  /** Raw text from the successful attempt ('' when all attempts were unusable). */
  text: string;
  /** Model that produced `text`. */
  modelUsed: string;
  /** Parsed value when `validate` was given and an attempt passed it, else null. */
  parsed: unknown;
}

/**
 * Generate with at most `geminiMaxAttempts()` Gemini attempts total
 * (default 5: the whole fallback chain) along the ordered chain from
 * `modelsToTry()`. The chain order is Shaunak's: Helium → Hydrogen →
 * Flash latest → Flash lite latest → 3.5 Flash Lite; the cap decides how
 * far down the chain one action may walk. Defaulting to the full chain is
 * deliberate (2026-12-24): free-tier quota is per model per day, so an
 * action should exhaust every model before failing — see the header
 * comment. Lower the cap with env `GEMINI_MAX_ATTEMPTS` (1–5) if cost
 * ever needs capping again.
 *
 * Latency: 429 / 404 / 5xx responses return fast and the loop adds no
 * delay between attempts, so walking the chain on quota exhaustion is
 * normally a few seconds. A slow (non-error) attempt is bounded twice:
 * by the per-attempt timeout (30s) and by the overall generation budget
 * (`GEMINI_TOTAL_TIMEOUT_MS`, 45s) — an attempt gets min(30s, remaining
 * budget), and once the budget is spent the generation throws a timeout
 * error instead of starting another attempt. The 45s total sits inside
 * the client's 55s abort and the Vercel function's 60s `maxDuration`,
 * so the client always gets either an answer or a clean 504.
 *
 * - Attempt 1: first chain model with `input`.
 * - Later attempts (only if needed): next chain model with `input`, plus
 *   `repairHint` when the previous output failed validation or was empty.
 *   The last attempt doubles as the JSON-repair retry, so validation
 *   failures never cost an extra call beyond the cap.
 * - A 429, 5xx, timeout, or 404-model-not-found from an attempt falls
 *   through to the next chain model (a different model may have separate
 *   quota / be healthy / exist). Any other error (e.g. 400, auth) throws
 *   immediately — retrying a different model will not fix it.
 * - `options.systemInstruction`, when supplied, is sent as the
 *   `system_instruction` on every attempt, replacing the default
 *   `SYSTEM_INSTRUCTION` entirely. Without it the default is used.
 * - If the last attempt also fails with a retryable error, that error is
 *   thrown so the caller can map it to a 429/502/504 response.
 */
export async function generateWithFallback(
  ai: GoogleGenAI,
  options: GenerateOptions,
): Promise<GenerateResult> {
  const models = modelsToTry();
  const { input, thinkingLevel, schema, validate, repairHint, attemptTimeoutMs } = options;
  // Replacement system instruction when the caller supplied one (the
  // personalised instruction rebuilt server-side from the validated
  // playerContext — see api/playerContext.ts); otherwise the generic
  // default. A blank string is treated as "not supplied".
  const systemInstruction =
    options.systemInstruction && options.systemInstruction.trim().length > 0
      ? options.systemInstruction
      : SYSTEM_INSTRUCTION;
  let lastErr: unknown = null;

  // Overall wall-clock budget for this generation (see
  // GEMINI_TOTAL_TIMEOUT_MS): the clock starts here and each attempt is
  // capped at the remaining budget, so the total can never exceed 45s.
  const startedAt = Date.now();

  for (let attempt = 0; attempt < models.length; attempt++) {
    const remainingMs = GEMINI_TOTAL_TIMEOUT_MS - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      // Message must contain "timed out after" so isTimeoutError matches
      // and the caller maps it to a 504 (see api/coach.ts).
      throw new Error(`Gemini request timed out after ${GEMINI_TOTAL_TIMEOUT_MS}ms`);
    }
    const model = models[attempt];
    const prompt =
      attempt === 0
        ? input
        : repairHint
          ? `${input}\n\n${repairHint}`
          : input;
    try {
      const text = await runSingleAttempt(
        ai,
        model,
        prompt,
        thinkingLevel,
        schema,
        systemInstruction,
        Math.min(attemptTimeoutMs ?? GEMINI_SERVER_TIMEOUT_MS, remainingMs),
      );
      if (validate) {
        const parsed = validate(text);
        if (parsed !== null && parsed !== undefined) {
          return { text, modelUsed: model, parsed };
        }
        // Invalid output: fall through to the next chain model (within cap).
        lastErr = new Error('Gemini returned output that failed validation.');
        continue;
      }
      if (text.trim().length > 0) {
        return { text: text.trim(), modelUsed: model, parsed: null };
      }
      lastErr = new Error('Gemini returned an empty response.');
      // Empty output: fall through to the next chain model (within cap).
    } catch (err) {
      lastErr = err;
      if (
        isRateLimitError(err) ||
        isRetryableServerError(err) ||
        isTimeoutError(err) ||
        isModelNotFoundError(err)
      ) {
        // Try the next chain model; if this was already the last attempt,
        // the loop ends and lastErr is thrown below.
        continue;
      }
      throw err;
    }
  }

  if (
    lastErr &&
    (isRateLimitError(lastErr) ||
      isRetryableServerError(lastErr) ||
      isTimeoutError(lastErr) ||
      isModelNotFoundError(lastErr))
  ) {
    throw lastErr;
  }
  // All attempts produced unusable output (invalid JSON / empty). Return the
  // failure so the caller can answer 502 without spending more calls.
  return { text: '', modelUsed: models[models.length - 1], parsed: null };
}
