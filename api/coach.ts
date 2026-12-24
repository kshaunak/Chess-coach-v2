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
  EXPLANATION_THEMES,
  TAG_BATCH_JSON_SCHEMA,
  THOUGHT_PATTERNS_JSON_SCHEMA,
  validateTagBatchJson,
  WEEKLY_PLAN_JSON_SCHEMA,
  WEEKLY_REVIEW_JSON_SCHEMA,
} from '../src/services/coachExplanation.ts';
import {
  describePlayer,
  formatFocusLeak,
  parsePlayerContext,
  serverSystemInstruction,
  validateFocusLeak,
  validateSystemInstruction,
  type ValidatedPlayerContext,
} from './playerContext.ts';
import { getPlayerProfile } from './playerProfile.ts';

interface HttpRequestLike extends AuthRequestLike, RateLimitRequestLike {
  method?: string;
  body?: unknown;
}

interface HttpResponseLike extends AuthResponseLike, RateLimitResponseLike {
  status(code: number): HttpResponseLike;
  json(payload: unknown): void;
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

  const body = (req.body ?? {}) as Record<string, unknown>;
  const action = body.action;

  // Personalisation (Slice A): playerContext is optional for every action —
  // 400 only when supplied and invalid. A client-supplied systemInstruction
  // is validated but never trusted verbatim; the server rebuilds its own
  // instruction from the validated context via serverSystemInstruction()
  // and passes it as the `systemInstruction` option to
  // generateWithFallback, which replaces the generic default
  // SYSTEM_INSTRUCTION entirely for that call. When no playerContext was
  // supplied, the option is left undefined and the default applies.
  //
  // Supabase player profile (server layer): the compact stored profile
  // (rating/aim, repertoire, top leaks — see api/playerProfile.ts) is
  // tried FIRST as the coach context. When it carries a rating/time class
  // it replaces the client-supplied playerContext for the system
  // instruction, and it stands in for a missing client-supplied `profile`
  // in the prompts below. When it is absent (no games synced yet) or
  // carries no rating, the existing client-supplied playerContext path
  // runs exactly as before. A Supabase failure never fails the coach call
  // — getPlayerProfile falls back to the stored row, then null.
  const supabaseProfile = await getPlayerProfile(uid).catch(() => null);
  const ctxResult = parsePlayerContext(body.playerContext);
  if (ctxResult === undefined) {
    res.status(400).json({
      error:
        'Invalid playerContext: rating must be an integer between 400 and 3000, timeClass one of rapid/blitz/bullet/daily/classical, username at most 64 characters.',
    });
    return;
  }
  const clientCtx = ctxResult;
  let ctx: ValidatedPlayerContext | null = clientCtx;
  if (supabaseProfile) {
    const fromProfile: ValidatedPlayerContext = {};
    if (typeof supabaseProfile.rating === 'number') {
      fromProfile.rating = supabaseProfile.rating;
    }
    if (typeof supabaseProfile.timeClass === 'string' && supabaseProfile.timeClass) {
      fromProfile.timeClass = supabaseProfile.timeClass;
    }
    // Prefer the stored profile when it actually knows the player; the
    // client's username (when supplied) still fills the remaining slot.
    if (fromProfile.rating !== undefined || fromProfile.timeClass !== undefined) {
      ctx = { ...fromProfile, ...(clientCtx?.username ? { username: clientCtx.username } : {}) };
    }
  }
  validateSystemInstruction(body.systemInstruction, ctx);
  // Coach data profile for the prompts: client-supplied first, Supabase
  // stored profile as the fallback when the client sent none.
  const coachProfile =
    body.profile && typeof body.profile === 'object' ? body.profile : supabaseProfile;

  // Personalised system instruction for every action below: replaces the
  // generic default entirely when a player context was supplied; undefined
  // (→ default) otherwise. Prompts no longer carry a prepended
  // coach-instruction block — the model sees the personalised instruction
  // only as `system_instruction`, never alongside the generic ~1100 one.
  const systemInstruction = ctx ? serverSystemInstruction(ctx) : undefined;

  // Focus leak (weekly_plan / coach_summary / coach_chat): used when valid.
  // An invalid one is ignored rather than failing the action, so a plan or
  // summary still generates.
  const focusLeak = validateFocusLeak(body.focusLeak);

  try {
    if (action === 'tag_batch') {
      const items = Array.isArray(body.items) ? body.items.slice(0, 8) : [];
      if (items.length === 0) {
        res.status(400).json({ error: 'No items supplied for tagging.' });
        return;
      }

      const prompt = [
        'Classify each chess mistake/blunder into exactly one theme.',
        `Allowed themes: ${EXPLANATION_THEMES.join(', ')}.`,
        'Return ONLY a JSON array of objects with { "id": string, "theme": string }.',
        'Data:',
        JSON.stringify(items),
      ].join('\n');

      // Cost: tagging is mechanical classification — `low` thinking, and at
      // most 2 Gemini attempts by default (chain order Helium -> Hydrogen
      // -> ...; the attempt cap in api/geminiClient.ts bounds the cost, not
      // the chain length). The fallback attempt doubles as the JSON-repair
      // retry.
      const { parsed, modelUsed } = await generateWithFallback(ai, {
        input: prompt,
        systemInstruction,
        thinkingLevel: thinkingLevelFor('tag_batch'),
        schema: TAG_BATCH_JSON_SCHEMA as unknown as Record<string, unknown>,
        validate: (raw) => validateTagBatchJson(raw),
        repairHint:
          'IMPORTANT: Previous response was invalid JSON. Return ONLY the JSON array of {id, theme}.',
      });
      if (parsed) {
        res.status(200).json({ tags: parsed, model: modelUsed });
        return;
      }

      res.status(502).json({ error: 'Gemini returned invalid tag JSON after retrying within the attempt cap.' });
      return;
    }

    if (action === 'coach_summary') {
      const profile = coachProfile;
      if (!profile || typeof profile !== 'object') {
        res.status(400).json({ error: 'Profile data is required.' });
        return;
      }
      const promptParts = [
        'Write an encouraging, honest ~150-word coach summary based ONLY on this player weakness profile JSON.',
        'Define any chess term briefly. Suggest the top 2 concrete priorities.',
        'Do NOT state a winning-position conversion rate, a time-pressure share, or any other figure that is not present in this JSON.',
        JSON.stringify(profile),
      ];
      if (focusLeak) {
        promptParts.push(`Centre the summary on this week's focus leak: ${formatFocusLeak(focusLeak)}`);
      }
      const prompt = promptParts.join('\n\n');

      const { text, modelUsed } = await generateWithFallback(ai, {
        input: prompt,
        systemInstruction,
        thinkingLevel: thinkingLevelFor('coach_summary'),
      });
      if (!text) {
        res.status(502).json({ error: 'Received an empty summary from Gemini.' });
        return;
      }
      res.status(200).json({ summary: text, model: modelUsed });
      return;
    }

    if (action === 'weekly_plan') {
      const prompt = [
        `Create a practical 7-day chess study plan for ${describePlayer(ctx)} using ONLY this data.`,
        ...(focusLeak
          ? [`Build the plan around this week's focus leak: ${formatFocusLeak(focusLeak)}`]
          : []),
        'Keep daily sessions realistic (15-45 minutes per day).',
        'Task types must be one of: own_blunders, lichess_puzzles, review_game, study, play.',
        'Return ONLY valid JSON matching the schema.',
        'Data:',
        JSON.stringify({
          profile: coachProfile,
          trend: body.trend,
          lastWeekPlan: body.lastWeekPlan,
          lastWeekCompletionPct: body.lastWeekCompletionPct,
          ...(focusLeak ? { focusLeak } : {}),
        }),
      ].join('\n');

      const validatePlan = (raw: string) => {
        try {
          const parsed = JSON.parse(raw.trim()) as Record<string, unknown>;
          if (
            !parsed ||
            !Array.isArray(parsed.focus_themes) ||
            typeof parsed.weekly_goal !== 'string' ||
            !Array.isArray(parsed.days)
          ) {
            return null;
          }
          return parsed;
        } catch {
          return null;
        }
      };

      const { parsed, modelUsed } = await generateWithFallback(ai, {
        input: prompt,
        systemInstruction,
        thinkingLevel: thinkingLevelFor('weekly_plan'),
        schema: WEEKLY_PLAN_JSON_SCHEMA as unknown as Record<string, unknown>,
        validate: validatePlan,
        repairHint:
          'IMPORTANT: Previous output was invalid JSON. Return ONLY valid JSON matching the schema.',
      });
      if (parsed) {
        res.status(200).json({ plan: parsed, model: modelUsed });
        return;
      }
      res.status(502).json({ error: 'Gemini returned an invalid weekly plan JSON after retrying within the attempt cap.' });
      return;
    }

    if (action === 'weekly_review') {
      const prompt = [
        'Narrate a concise, honest, encouraging weekly progress review comparing this week to last week.',
        'Use ONLY the app-computed comparison numbers provided below. Do not invent numbers or games.',
        'Return ONLY valid JSON with summary (string), wins (array of 1-3 short strings), and nextFocus (string).',
        JSON.stringify(body.comparison),
      ].join('\n');

      const validateReview = (raw: string) => {
        try {
          const parsed = JSON.parse(raw.trim()) as Record<string, unknown>;
          if (
            !parsed ||
            typeof parsed.summary !== 'string' ||
            !Array.isArray(parsed.wins) ||
            typeof parsed.nextFocus !== 'string'
          ) {
            return null;
          }
          return parsed;
        } catch {
          return null;
        }
      };

      // Cost: templated narration from supplied numbers — `low` thinking.
      const { parsed, modelUsed } = await generateWithFallback(ai, {
        input: prompt,
        systemInstruction,
        thinkingLevel: thinkingLevelFor('weekly_review'),
        schema: WEEKLY_REVIEW_JSON_SCHEMA as unknown as Record<string, unknown>,
        validate: validateReview,
        repairHint:
          'IMPORTANT: Return ONLY valid JSON with summary, wins, and nextFocus.',
      });
      if (parsed) {
        res.status(200).json({ review: parsed, model: modelUsed });
        return;
      }
      res.status(502).json({ error: 'Gemini returned an invalid weekly review JSON after retrying within the attempt cap.' });
      return;
    }

    if (action === 'coach_chat') {
      const message = typeof body.message === 'string' ? body.message.trim() : '';
      if (!message) {
        res.status(400).json({ error: 'Chat message cannot be empty.' });
        return;
      }
      const prompt = [
        'Answer the player question using ONLY the coach context provided below.',
        'Keep the answer clear, practical, and friendly (under ~160 words).',
        'If the player asks about a specific board position without Stockfish lines provided, tell them to paste a FEN or click "Ask about this position" so Stockfish can evaluate it first.',
        'Context:',
        JSON.stringify({
          profile: coachProfile,
          trendSummary: body.trendSummary,
          currentPlan: body.currentPlan,
          recentExplainedMistakes: body.recentExplainedMistakes,
          ...(focusLeak ? { focusLeak } : {}),
        }),
        'Recent chat history:',
        JSON.stringify(Array.isArray(body.history) ? body.history.slice(-10) : []),
        `Player question: ${message}`,
      ].join('\n\n');

      const { text, modelUsed } = await generateWithFallback(ai, {
        input: prompt,
        systemInstruction,
        thinkingLevel: thinkingLevelFor('coach_chat'),
      });
      if (!text) {
        res.status(502).json({ error: 'Received an empty reply from Gemini.' });
        return;
      }
      res.status(200).json({ reply: text, model: modelUsed });
      return;
    }

    if (action === 'position_question') {
      const fen = typeof body.fen === 'string' ? body.fen.trim() : '';
      const question = typeof body.question === 'string' ? body.question.trim() : '';
      const engineLines = Array.isArray(body.engineLines) ? body.engineLines : [];
      if (!fen || engineLines.length === 0) {
        res.status(400).json({
          error: 'Position evaluation lines from Stockfish are required before asking Gemini.',
        });
        return;
      }
      const prompt = [
        'Explain this chess position and answer the player question using ONLY the Stockfish MultiPV engine output below.',
        'Do NOT invent moves, evaluations, or variations outside these engine lines.',
        `FEN: ${fen}`,
        `Stockfish top lines (depth 14, MultiPV 3, scores from side-to-move perspective in pawns):`,
        JSON.stringify(engineLines),
        `Player question: ${question || 'What are the best ideas and threats in this position?'}`,
      ].join('\n\n');

      const { text, modelUsed } = await generateWithFallback(ai, {
        input: prompt,
        systemInstruction,
        thinkingLevel: thinkingLevelFor('position_question'),
      });
      if (!text) {
        res.status(502).json({ error: 'Received an empty reply from Gemini.' });
        return;
      }
      res.status(200).json({ reply: text, model: modelUsed });
      return;
    }

    if (action === 'thought_patterns') {
      const notes = Array.isArray(body.notes) ? body.notes.slice(0, 40) : [];
      if (notes.length === 0) {
        res.status(400).json({ error: 'No saved thought notes provided.' });
        return;
      }
      const prompt = [
        'Analyze these saved player thought notes alongside their engine mistake data.',
        `Summarize recurring thinking habits and blind spots honestly and constructively for ${describePlayer(ctx)}.`,
        'Use ONLY the notes and engine data provided. Do not invent moves, lines, or evaluations.',
        'Return ONLY valid JSON with: summary (string, max 90 words), patterns (array of 2-4 concise bullet strings), and habitToFix (one concrete pre-move habit sentence).',
        JSON.stringify(notes),
      ].join('\n\n');

      const validateResult = (raw: string) => {
        try {
          const parsed = JSON.parse(raw.trim()) as Record<string, unknown>;
          if (
            !parsed ||
            typeof parsed.summary !== 'string' ||
            !parsed.summary.trim() ||
            !Array.isArray(parsed.patterns) ||
            typeof parsed.habitToFix !== 'string' ||
            !parsed.habitToFix.trim()
          ) {
            return null;
          }
          return {
            summary: parsed.summary.trim(),
            patterns: parsed.patterns
              .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
              .slice(0, 4),
            habitToFix: parsed.habitToFix.trim(),
          };
        } catch {
          return null;
        }
      };

      const { parsed, modelUsed } = await generateWithFallback(ai, {
        input: prompt,
        systemInstruction,
        thinkingLevel: thinkingLevelFor('thought_patterns'),
        schema: THOUGHT_PATTERNS_JSON_SCHEMA as unknown as Record<string, unknown>,
        validate: validateResult,
        repairHint:
          'IMPORTANT: Return ONLY valid JSON with summary, patterns, and habitToFix.',
      });
      if (parsed) {
        res.status(200).json({ result: parsed, model: modelUsed });
        return;
      }

      res.status(502).json({ error: 'Gemini returned invalid thought-pattern JSON after retrying within the attempt cap.' });
      return;
    }

    res.status(400).json({ error: `Unknown coach action: ${String(action)}` });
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
    const message = err instanceof Error ? err.message : 'Unexpected server error calling Gemini.';
    res.status(500).json({ error: message });
  }
}
