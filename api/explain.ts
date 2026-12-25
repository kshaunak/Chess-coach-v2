import {
  generateWithFallback,
  getClient,
  isModelNotFoundError,
  isRateLimitError,
  isTimeoutError,
  thinkingLevelFor,
} from './geminiClient.ts';
import { requireAuth, type AuthRequestLike, type AuthResponseLike } from './auth.ts';
import {
  checkDailyCap,
  checkIpRateLimit,
  checkOrigin,
  type RateLimitRequestLike,
  type RateLimitResponseLike,
} from './rateLimit.ts';
import {
  buildUserPrompt,
  EXPLANATION_JSON_SCHEMA,
  EXPLANATION_WITH_THOUGHT_JSON_SCHEMA,
  validateExplanationJson,
  type ExplainRequestPayload,
} from '../src/services/coachExplanation.ts';
import {
  parsePlayerContext,
  serverSystemInstruction,
  validateSystemInstruction,
} from './playerContext.ts';

interface HttpRequestLike extends AuthRequestLike, RateLimitRequestLike {
  method?: string;
  body?: unknown;
}

interface HttpResponseLike extends AuthResponseLike, RateLimitResponseLike {
  status(code: number): HttpResponseLike;
  json(payload: unknown): void;
}

function parseRequestPayload(rawBody: unknown): ExplainRequestPayload | null {
  if (!rawBody || typeof rawBody !== 'object') return null;
  const b = rawBody as Record<string, unknown>;

  if (b.playerColor !== 'white' && b.playerColor !== 'black') return null;
  if (typeof b.moveNumber !== 'number' || !Number.isFinite(b.moveNumber) || b.moveNumber < 1) {
    return null;
  }
  if (b.gamePhase !== 'opening' && b.gamePhase !== 'middlegame' && b.gamePhase !== 'endgame') {
    return null;
  }
  if (typeof b.fenBefore !== 'string' || !b.fenBefore.trim()) return null;
  if (typeof b.playedMoveSan !== 'string' || !b.playedMoveSan.trim()) return null;
  if (typeof b.bestMoveSan !== 'string' || !b.bestMoveSan.trim()) return null;
  if (typeof b.evalBeforePawns !== 'number' || !Number.isFinite(b.evalBeforePawns)) return null;
  if (typeof b.evalAfterPawns !== 'number' || !Number.isFinite(b.evalAfterPawns)) return null;

  const pvSan = Array.isArray(b.pvSan)
    ? b.pvSan
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 4)
    : [];

  const recentMoves = Array.isArray(b.recentMoves)
    ? b.recentMoves
        .filter((turn): turn is Record<string, unknown> => typeof turn === 'object' && turn !== null)
        .slice(-4)
        .map((turn) => ({
          moveNumber: typeof turn.moveNumber === 'number' ? turn.moveNumber : 1,
          white: typeof turn.white === 'string' ? turn.white : undefined,
          black: typeof turn.black === 'string' ? turn.black : undefined,
        }))
    : [];

  const thoughtNote =
    typeof b.thoughtNote === 'string' && b.thoughtNote.trim().length > 0
      ? b.thoughtNote.trim().slice(0, 1000)
      : undefined;

  return {
    playerColor: b.playerColor,
    moveNumber: Math.floor(b.moveNumber),
    gamePhase: b.gamePhase,
    fenBefore: b.fenBefore.trim(),
    recentMoves,
    playedMoveSan: b.playedMoveSan.trim(),
    bestMoveSan: b.bestMoveSan.trim(),
    pvSan,
    evalBeforePawns: b.evalBeforePawns,
    evalAfterPawns: b.evalAfterPawns,
    thoughtNote,
  };
}

export default async function handler(
  req: HttpRequestLike,
  res: HttpResponseLike,
): Promise<void> {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed. Use POST.' });
    return;
  }

  // Auth gate: Firebase ID token required (401 when missing/invalid).
  // The client must send `Authorization: Bearer <token>` — see
  // src/services/coachExplanation.ts (owned by another slice).
  const uid = await requireAuth(req, res);
  if (!uid) return;

  // Per-IP throttle + origin check. No-ops when server.ts already applied
  // them; kept here so direct (e.g. Vercel serverless) invocations are
  // still guarded.
  if (!checkIpRateLimit(req, res)) return;
  if (!checkOrigin(req, res)) return;

  // Daily cost tripwire (in-memory; see api/rateLimit.ts for limits).
  if (!checkDailyCap(uid, res)) return;

  const ai = getClient();
  if (!ai) {
    res.status(500).json({
      error:
        'GEMINI_API_KEY is not configured on the server. Add it in Settings > Secrets (or your Vercel environment variables).',
    });
    return;
  }

  const payload = parseRequestPayload(req.body);
  if (!payload) {
    res.status(400).json({ error: 'Invalid explanation request payload.' });
    return;
  }

  // Personalisation (Slice A): playerContext is optional; supplied-but-
  // invalid is a 400. The client-supplied systemInstruction is validated
  // but never trusted verbatim — the server rebuilds its own instruction
  // from the validated context via serverSystemInstruction() and passes it
  // as the `systemInstruction` option to generateWithFallback, which
  // replaces the generic default SYSTEM_INSTRUCTION entirely for that
  // call. When no playerContext was supplied, the option is left
  // undefined and the default applies.
  const body = (req.body ?? {}) as Record<string, unknown>;
  const ctxResult = parsePlayerContext(body.playerContext);
  if (ctxResult === undefined) {
    res.status(400).json({
      error:
        'Invalid playerContext: rating must be an integer between 400 and 3000, timeClass one of rapid/blitz/bullet/daily/classical, username at most 64 characters.',
    });
    return;
  }
  const ctx = ctxResult;
  validateSystemInstruction(body.systemInstruction, ctx);

  // Personalised system instruction: replaces the generic default entirely
  // when a player context was supplied; undefined (→ default) otherwise.
  // The prompt no longer carries a prepended coach-instruction block —
  // the model sees the personalised instruction only as
  // `system_instruction`, never alongside the generic ~1100 one.
  const systemInstruction = ctx ? serverSystemInstruction(ctx) : undefined;

  const hasThought = Boolean(payload.thoughtNote);
  const basePrompt = buildUserPrompt(payload, ctx ?? undefined);
  const fieldsHint = hasThought
    ? '"explanation", "lesson", "theme", "thinking_error", and "reasoning_feedback"'
    : '"explanation", "lesson", and "theme"';

  try {
    // Cost: ONE generation with at most 2 Gemini attempts total by default
    // (chain order Helium -> Hydrogen -> Flash latest -> Flash lite latest
    // -> 3.5 Flash Lite; the attempt cap in api/geminiClient.ts, not the
    // chain length, bounds the cost). The fallback attempt doubles as the
    // JSON-repair retry, so a click costs at most 2 calls by default —
    // previously up to 6 (3 models x a retry). Thinking level is `medium`
    // for explanations, not global `high`.
    const { parsed, modelUsed } = await generateWithFallback(ai, {
      input: basePrompt,
      systemInstruction,
      thinkingLevel: thinkingLevelFor('explain'),
      // 15s per attempt (not the 30s default): a slow model must fail
      // fast so the chain can advance — with the 45s overall budget, a
      // 30s first attempt left only 15s for the next model and the
      // request 504d having tried ~1.5 models (2026-12-25). At 15s,
      // three models get a full attempt inside the budget.
      attemptTimeoutMs: 15_000,
      schema: (hasThought ? EXPLANATION_WITH_THOUGHT_JSON_SCHEMA : EXPLANATION_JSON_SCHEMA) as unknown as Record<
        string,
        unknown
      >,
      validate: (raw) => validateExplanationJson(raw, hasThought),
      repairHint: `IMPORTANT: Your previous response was not valid JSON matching the schema. Return ONLY a single valid JSON object with keys ${fieldsHint} (no markdown fences, no extra text).`,
    });

    if (parsed) {
      res.status(200).json({ ...parsed, model: modelUsed });
      return;
    }

    res.status(502).json({
      error: 'Gemini returned invalid JSON after retrying within the attempt cap. Please try again.',
    });
  } catch (err) {
    if (isRateLimitError(err)) {
      res.status(429).json({ error: 'Rate limit reached, try later.' });
      return;
    }
    if (isModelNotFoundError(err)) {
      res.status(502).json({
        error: 'Gemini model unavailable: every model in the fallback chain returned not-found.',
      });
      return;
    }
    if (isTimeoutError(err)) {
      res.status(504).json({ error: 'Gemini took too long to respond. Please try again.' });
      return;
    }
    const message = err instanceof Error ? err.message : 'Unexpected error calling Gemini.';
    res.status(500).json({ error: `Could not generate explanation: ${message}` });
  }
}
