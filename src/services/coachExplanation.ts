import { Chess } from 'chess.js';
import { MODEL, TAG_BATCH_SIZE } from '../config.ts';
import { auth } from '../firebase.ts';
import type {
  ChatMessage,
  ChessComRatings,
  EvaluatedMove,
  ExplanationTheme,
  GameAnalysisResult,
  GamePhase,
  MoveExplanation,
  MultiPvLine,
  PlayerColor,
  ProfileAnalytics,
  ProgressSnapshot,
  RecentMoveTurn,
  ThinkingError,
  WeeklyPlan,
} from '../types/chess.ts';
import { cpToPawns, PV_SAN_LIMIT, pvUciToSan } from './engineWorker.ts';
import { geminiQueue } from './geminiQueue.ts';

/**
 * Slice 3 — coach personalisation.
 *
 * The coach used to assume every player was "rated about 1100". The real
 * rating + main time class are now threaded through as PlayerCoachContext:
 * callers pass what they actually know (latest Chess.com stats / snapshot
 * ratings / most-played time class) and the instruction is built from that.
 * 1100 is kept ONLY as the fallback when no rating is known anywhere — no
 * new hard-coded rating is introduced.
 *
 * NOTE: api/coach.ts and api/explain.ts now use the personalised
 * instruction sent in the POST body (validated and re-derived server-side
 * from the validated playerContext — see api/playerContext.ts), so the
 * server no longer hard-codes "~1100".
 */
export const FALLBACK_RATING = 1100;

export interface PlayerCoachContext {
  /** Real Chess.com rating for the player's main time class, when known. */
  rating?: number | null;
  /** Main time class, e.g. 'rapid' | 'blitz' | 'bullet' | 'daily'. */
  timeClass?: string | null;
  /** Chess.com username, when known (never a secret). */
  username?: string | null;
}

export function buildSystemInstruction(ctx?: PlayerCoachContext): string {
  const rating =
    typeof ctx?.rating === 'number' && Number.isFinite(ctx.rating) && ctx.rating > 0
      ? Math.round(ctx.rating)
      : null;
  const timeClass =
    typeof ctx?.timeClass === 'string' && ctx.timeClass.trim()
      ? ctx.timeClass.trim().toLowerCase()
      : null;
  const who = rating !== null
    ? `a player rated about ${rating}${timeClass ? ` (mainly ${timeClass})` : ''}`
    : `a player rated about ${FALLBACK_RATING} (rating unknown — do not assume a level beyond this)`;
  return (
    `You are a chess coach for ${who}. ` +
    'Use ONLY the engine data provided. Do not invent moves, lines or evaluations that are not in the data. ' +
    'Explain in plain language, no jargon without a short definition. ' +
    'Pitch examples and advice to the player\'s actual rating and time control, not to a generic beginner. ' +
    'Be encouraging but honest.'
  );
}

/** Backwards-compatible default: the old hard-coded instruction, used only when no context is known. */
export const SYSTEM_INSTRUCTION = buildSystemInstruction();

/** Human-readable one-liner for a coach context, e.g. "rated ~1234 (rapid)". */
export function formatPlayerCoachContext(ctx?: PlayerCoachContext): string {
  if (!ctx) return `rated about ${FALLBACK_RATING} (rating unknown)`;
  const rating =
    typeof ctx.rating === 'number' && Number.isFinite(ctx.rating) && ctx.rating > 0
      ? `rated about ${Math.round(ctx.rating)}`
      : `rated about ${FALLBACK_RATING} (rating unknown)`;
  return ctx.timeClass ? `${rating} (${ctx.timeClass.toLowerCase()})` : rating;
}

/**
 * Derive the coach context from data the app already has: explicit Chess.com
 * ratings, the latest progress snapshot, and the analysed games. Prefers the
 * requested time class, then the most-played time class, then any rating.
 * Returns an empty context (fallback applies) when nothing is known.
 */
export function derivePlayerCoachContext(args: {
  ratings?: ChessComRatings | null;
  snapshots?: ProgressSnapshot[];
  games?: GameAnalysisResult[];
  preferredTimeClass?: string | null;
  username?: string | null;
}): PlayerCoachContext {
  const games = args.games ?? [];
  const counts = new Map<string, number>();
  for (const g of games) {
    const tc = (g.timeClass || 'rapid').toLowerCase();
    counts.set(tc, (counts.get(tc) ?? 0) + 1);
  }
  const mostPlayed = counts.size > 0
    ? [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0]
    : null;
  const preferred = args.preferredTimeClass?.toLowerCase() ?? null;

  const pickRating = (ratings: ChessComRatings | undefined, tc: string | null): number | null => {
    if (!ratings || !tc) return null;
    const v = ratings[tc as keyof ChessComRatings];
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
  };

  const candidates: Array<string | null> = [preferred, mostPlayed, 'rapid', 'blitz', 'bullet', 'daily'];
  const seen = new Set<string>();
  for (const tc of candidates) {
    if (!tc || seen.has(tc)) continue;
    seen.add(tc);
    const fromExplicit = pickRating(args.ratings ?? undefined, tc);
    if (fromExplicit !== null) return { rating: fromExplicit, timeClass: tc, username: args.username ?? undefined };
  }

  // Latest snapshot ratings, newest first.
  const ordered = [...(args.snapshots ?? [])]
    .filter((s) => s.timestamp > 0)
    .sort((a, b) => b.timestamp - a.timestamp);
  for (const snap of ordered) {
    for (const tc of candidates) {
      if (!tc || seen.has(tc)) continue;
      const r = pickRating(snap.ratings, tc);
      if (r !== null) return { rating: r, timeClass: tc, username: args.username ?? undefined };
    }
    for (const tc of ['rapid', 'blitz', 'bullet', 'daily'] as const) {
      const r = pickRating(snap.ratings, tc);
      if (r !== null) return { rating: r, timeClass: tc, username: args.username ?? undefined };
    }
  }

  // Last resort: the most recent analysed game's own rating.
  const orderedGames = [...games]
    .filter((g) => typeof g.playerRating === 'number' && g.playerRating > 0)
    .sort((a, b) => b.endTime - a.endTime);
  if (orderedGames.length > 0) {
    return {
      rating: orderedGames[0].playerRating,
      timeClass: orderedGames[0].timeClass?.toLowerCase() ?? mostPlayed,
      username: args.username ?? undefined,
    };
  }

  return { rating: null, timeClass: preferred ?? mostPlayed, username: args.username ?? undefined };
}

/** One focus leak, from the full archive (`archive.weeklyFocus`, else `archive.topLeaks[0]`). */
export interface WeeklyFocusLeakSummary {
  theme: string;
  label: string;
  count: number;
  ratePerGame: number;
  evidence: string;
}

export const EXPLANATION_THEMES: readonly ExplanationTheme[] = [
  'hanging_piece',
  'missed_tactic',
  'back_rank',
  'king_safety',
  'bad_trade',
  'opening_principle',
  'endgame_technique',
  'positional',
  'oversight',
] as const;

export const THEME_LABELS: Record<ExplanationTheme, string> = {
  hanging_piece: 'Hanging piece',
  missed_tactic: 'Missed tactic',
  back_rank: 'Back rank',
  king_safety: 'King safety',
  bad_trade: 'Bad trade',
  opening_principle: 'Opening principle',
  endgame_technique: 'Endgame technique',
  positional: 'Positional',
  oversight: 'Oversight',
};

export const THINKING_ERRORS: readonly ThinkingError[] = [
  'ignored_opponent_threat',
  'assumed_piece_safe',
  'calculated_too_shallow',
  'rushed',
  'misread_pattern',
  'strategic_misjudgment',
  'unknown',
] as const;

export const THINKING_ERROR_LABELS: Record<ThinkingError, string> = {
  ignored_opponent_threat: 'Ignored opponent threat',
  assumed_piece_safe: 'Assumed piece safe',
  calculated_too_shallow: 'Calculated too shallow',
  rushed: 'Rushed',
  misread_pattern: 'Misread pattern',
  strategic_misjudgment: 'Strategic misjudgment',
  unknown: 'Unknown',
};

export const EXPLANATION_JSON_SCHEMA = {
  type: 'object',
  properties: {
    explanation: {
      type: 'string',
      description:
        'Maximum 80 words in plain language explaining what my move allowed and why Stockfish best move was better, using only the provided engine data.',
    },
    lesson: {
      type: 'string',
      description: 'Exactly one short sentence the player can remember.',
    },
    theme: {
      type: 'string',
      enum: [...EXPLANATION_THEMES],
      description: 'Exactly one theme matching the mistake or blunder.',
    },
  },
  required: ['explanation', 'lesson', 'theme'],
  additionalProperties: false,
} as const;

export const EXPLANATION_WITH_THOUGHT_JSON_SCHEMA = {
  type: 'object',
  properties: {
    explanation: {
      type: 'string',
      description:
        'Maximum 80 words in plain language explaining what my move allowed and why Stockfish best move was better, using only the provided engine data.',
    },
    lesson: {
      type: 'string',
      description: 'Exactly one short sentence the player can remember.',
    },
    theme: {
      type: 'string',
      enum: [...EXPLANATION_THEMES],
      description: 'Exactly one theme matching the mistake or blunder.',
    },
    thinking_error: {
      type: 'string',
      enum: [...THINKING_ERRORS],
      description: 'Classify the player reasoning error based on their stated thought.',
    },
    reasoning_feedback: {
      type: 'string',
      description: 'One concise, encouraging sentence of feedback on the player reasoning.',
    },
  },
  required: ['explanation', 'lesson', 'theme', 'thinking_error', 'reasoning_feedback'],
  additionalProperties: false,
} as const;

export const TAG_BATCH_JSON_SCHEMA = {
  type: 'array',
  items: {
    type: 'object',
    properties: {
      id: { type: 'string' },
      theme: {
        type: 'string',
        enum: [...EXPLANATION_THEMES],
      },
    },
    required: ['id', 'theme'],
    additionalProperties: false,
  },
} as const;

export const WEEKLY_PLAN_JSON_SCHEMA = {
  type: 'object',
  properties: {
    focus_themes: {
      type: 'array',
      items: { type: 'string' },
    },
    weekly_goal: {
      type: 'string',
    },
    days: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          day: { type: 'string' },
          tasks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                type: {
                  type: 'string',
                  enum: [
                    'own_blunders',
                    'lichess_puzzles',
                    'review_game',
                    'study',
                    'play',
                  ],
                },
                description: { type: 'string' },
                minutes: { type: 'number' },
              },
              required: ['type', 'description', 'minutes'],
              additionalProperties: false,
            },
          },
        },
        required: ['day', 'tasks'],
        additionalProperties: false,
      },
    },
  },
  required: ['focus_themes', 'weekly_goal', 'days'],
  additionalProperties: false,
} as const;

export const WEEKLY_REVIEW_JSON_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    wins: {
      type: 'array',
      items: { type: 'string' },
    },
    nextFocus: { type: 'string' },
  },
  required: ['summary', 'wins', 'nextFocus'],
  additionalProperties: false,
} as const;

export const THOUGHT_PATTERNS_JSON_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string' },
    patterns: {
      type: 'array',
      items: { type: 'string' },
    },
    habitToFix: { type: 'string' },
  },
  required: ['summary', 'patterns', 'habitToFix'],
  additionalProperties: false,
} as const;

export interface ExplainRequestPayload {
  playerColor: PlayerColor;
  moveNumber: number;
  gamePhase: GamePhase;
  fenBefore: string;
  recentMoves: RecentMoveTurn[];
  playedMoveSan: string;
  bestMoveSan: string;
  pvSan: string[];
  evalBeforePawns: number;
  evalAfterPawns: number;
  thoughtNote?: string;
}

export class ExplainApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ExplainApiError';
    this.status = status;
  }
}

const THEME_SET = new Set<string>(EXPLANATION_THEMES);
const THINKING_ERROR_SET = new Set<string>(THINKING_ERRORS);

export function determineGamePhase(moveNumber: number, fenBefore: string): GamePhase {
  let totalMaterial = 0;
  let hasWhiteQueen = false;
  let hasBlackQueen = false;

  try {
    const chess = new Chess(fenBefore);
    for (const row of chess.board()) {
      for (const piece of row) {
        if (!piece) continue;
        switch (piece.type) {
          case 'q':
            totalMaterial += 9;
            if (piece.color === 'w') hasWhiteQueen = true;
            else hasBlackQueen = true;
            break;
          case 'r':
            totalMaterial += 5;
            break;
          case 'b':
          case 'n':
            totalMaterial += 3;
            break;
          default:
            break;
        }
      }
    }
  } catch {
    if (moveNumber <= 10) return 'opening';
    if (moveNumber >= 30) return 'endgame';
    return 'middlegame';
  }

  if (moveNumber <= 10 && totalMaterial >= 52) return 'opening';
  if (
    totalMaterial <= 26 ||
    (!hasWhiteQueen && !hasBlackQueen && totalMaterial <= 34) ||
    (moveNumber >= 32 && totalMaterial <= 38)
  ) {
    return 'endgame';
  }
  return 'middlegame';
}

export function formatRecentMoves(recentMoves: RecentMoveTurn[]): string {
  if (!recentMoves || recentMoves.length === 0) {
    return 'None (start of game)';
  }
  return recentMoves
    .map((turn) => {
      if (turn.white && turn.black) {
        return `${turn.moveNumber}. ${turn.white} ${turn.black}`;
      }
      if (turn.white) return `${turn.moveNumber}. ${turn.white}`;
      if (turn.black) return `${turn.moveNumber}... ${turn.black}`;
      return '';
    })
    .filter(Boolean)
    .join('  ');
}

export function buildExplainPayload(
  move: EvaluatedMove,
  thoughtNote?: string,
): ExplainRequestPayload {
  const pvSan =
    Array.isArray(move.pvSan) && move.pvSan.length > 0
      ? move.pvSan.slice(0, PV_SAN_LIMIT)
      : pvUciToSan(move.fenBefore, move.pvUci, PV_SAN_LIMIT);

  const evalBeforePawns =
    typeof move.evalBeforePawns === 'number'
      ? move.evalBeforePawns
      : cpToPawns(move.evalBeforeCp);

  const evalAfterPawns =
    typeof move.evalAfterPawns === 'number'
      ? move.evalAfterPawns
      : cpToPawns(move.evalAfterCp);

  const cleanedThought = thoughtNote?.trim();

  return {
    playerColor: move.playerColor,
    moveNumber: move.moveNumber,
    gamePhase: move.gamePhase ?? determineGamePhase(move.moveNumber, move.fenBefore),
    fenBefore: move.fenBefore,
    recentMoves: Array.isArray(move.recentMoves) ? move.recentMoves : [],
    playedMoveSan: move.playedMoveSan,
    bestMoveSan: move.bestMoveSan,
    pvSan,
    evalBeforePawns,
    evalAfterPawns,
    thoughtNote: cleanedThought && cleanedThought.length > 0 ? cleanedThought : undefined,
  };
}

function formatSignedPawns(pawns: number): string {
  const fixed = pawns.toFixed(2);
  return pawns > 0 ? `+${fixed}` : fixed;
}

export function buildUserPrompt(payload: ExplainRequestPayload, playerContext?: PlayerCoachContext): string {
  const pvLine = payload.pvSan.length > 0 ? payload.pvSan.join(' ') : payload.bestMoveSan;
  const hasThought = Boolean(payload.thoughtNote);

  const lines = [
    'Analyze this chess mistake using ONLY the engine data below:',
    `- Player: ${formatPlayerCoachContext(playerContext)}`,
    `- My color: ${payload.playerColor}`,
    `- Move number: ${payload.moveNumber}`,
    `- Game phase: ${payload.gamePhase}`,
    `- FEN before my move: ${payload.fenBefore}`,
    `- My last 3 moves with opponent replies: ${formatRecentMoves(payload.recentMoves)}`,
    `- My move (SAN): ${payload.playedMoveSan}`,
    `- Stockfish best move (SAN): ${payload.bestMoveSan}`,
    `- Engine best line (PV, first 4 moves in SAN): ${pvLine}`,
    `- Evaluation before my move (pawns, my perspective): ${formatSignedPawns(payload.evalBeforePawns)}`,
    `- Evaluation after my move (pawns, my perspective): ${formatSignedPawns(payload.evalAfterPawns)}`,
  ];

  if (hasThought) {
    lines.push(`- What I was thinking when I played this move: "${payload.thoughtNote}"`);
  }

  lines.push('', 'Return ONLY valid JSON with:');
  lines.push('- "explanation": max 80 words explaining what my move allowed and why the best move was better');
  lines.push('- "lesson": one sentence I can remember');
  lines.push(`- "theme": exactly one of: ${EXPLANATION_THEMES.join(', ')}`);

  if (hasThought) {
    lines.push(`- "thinking_error": exactly one of: ${THINKING_ERRORS.join(', ')}`);
    lines.push('- "reasoning_feedback": one sentence of feedback on my reasoning');
  }

  return lines.join('\n');
}

export interface ValidatedExplanationJson {
  explanation: string;
  lesson: string;
  theme: ExplanationTheme;
  thinking_error?: ThinkingError;
  reasoning_feedback?: string;
}

export function validateExplanationJson(
  rawText: string,
  requireThoughtFields = false,
): ValidatedExplanationJson | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  const explanation = record.explanation;
  const lesson = record.lesson;
  const theme = record.theme;

  if (typeof explanation !== 'string' || !explanation.trim()) return null;
  if (typeof lesson !== 'string' || !lesson.trim()) return null;
  if (typeof theme !== 'string' || !THEME_SET.has(theme)) return null;

  if (requireThoughtFields) {
    const thinkingError = record.thinking_error;
    const reasoningFeedback = record.reasoning_feedback;
    if (typeof thinkingError !== 'string' || !THINKING_ERROR_SET.has(thinkingError)) {
      return null;
    }
    if (typeof reasoningFeedback !== 'string' || !reasoningFeedback.trim()) {
      return null;
    }
    return {
      explanation: explanation.trim(),
      lesson: lesson.trim(),
      theme: theme as ExplanationTheme,
      thinking_error: thinkingError as ThinkingError,
      reasoning_feedback: reasoningFeedback.trim(),
    };
  }

  return {
    explanation: explanation.trim(),
    lesson: lesson.trim(),
    theme: theme as ExplanationTheme,
  };
}

export function validateTagBatchJson(
  rawText: string,
): Array<{ id: string; theme: ExplanationTheme }> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText.trim());
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const result: Array<{ id: string; theme: ExplanationTheme }> = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') return null;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id.trim()) return null;
    if (typeof rec.theme !== 'string' || !THEME_SET.has(rec.theme)) return null;
    result.push({ id: rec.id, theme: rec.theme as ExplanationTheme });
  }
  return result;
}

/**
 * Client-side abort for coach API calls. 55s: the server bounds one
 * logical Gemini generation to 45s total (GEMINI_TOTAL_TIMEOUT_MS in
 * api/geminiClient.ts), so the client must wait past that plus network /
 * auth overhead — inside the Vercel function's 60s maxDuration. Was 35s,
 * which aborted mid-flight while the server was still walking the
 * fallback chain (2026-12-24: "Summarize my recent progress" timed out).
 */
const REQUEST_TIMEOUT_MS = 55000;

/**
 * Slice A — auth: every /api/* request carries the signed-in user's Firebase
 * ID token (`Authorization: Bearer <token>`). `auth` is the Firebase Auth
 * instance from ../firebase.ts (`getAuth(app)`); `auth.currentUser` is null
 * when signed out, in which case no header is sent and the server answers
 * 401. On a 401 the token is force-refreshed once (`getIdToken(true)`) and
 * the request retried exactly once; a second 401 throws ExplainApiError
 * (status 401, "Your sign-in expired. Please sign in again.") — the same
 * message geminiQueue.ts surfaces for 401s, so the UI handles it uniformly.
 * 401s are never retried more than once and never loop.
 */
async function fetchWithAuth(
  url: string,
  body: unknown,
  token: string | null,
  signal?: AbortSignal,
): Promise<Response> {
  const timeoutController = new AbortController();
  let timedOut = false;
  const timer = window.setTimeout(() => {
    timedOut = true;
    timeoutController.abort();
  }, REQUEST_TIMEOUT_MS);

  const onCallerAbort = () => timeoutController.abort();
  if (signal) {
    if (signal.aborted) {
      window.clearTimeout(timer);
      throw new DOMException('Request cancelled', 'AbortError');
    }
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }

  try {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    return await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: timeoutController.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new ExplainApiError('Request timed out waiting for the coach. Please try again.', 504);
    }
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    throw new ExplainApiError(
      err instanceof Error ? err.message : 'Network error reaching the coach server.',
      502,
    );
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', onCallerAbort);
  }
}

/** Current user's Firebase ID token, or null when signed out / unobtainable. */
async function currentIdToken(forceRefresh: boolean): Promise<string | null> {
  const user = auth.currentUser;
  if (!user) return null;
  try {
    return await user.getIdToken(forceRefresh);
  } catch {
    return null;
  }
}

async function postJsonOrThrow<T>(url: string, body: unknown, signal?: AbortSignal): Promise<T> {
  let response = await fetchWithAuth(url, body, await currentIdToken(false), signal);

  if (response.status === 401) {
    // The token may have expired between mint and use: force one refresh
    // and retry the request exactly once. No further 401 retries.
    const refreshedToken = await currentIdToken(true);
    if (refreshedToken) {
      response = await fetchWithAuth(url, body, refreshedToken, signal);
    }
    if (response.status === 401) {
      throw new ExplainApiError('Your sign-in expired. Please sign in again.', 401);
    }
  }

  const json = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (response.status === 429) {
    throw new ExplainApiError(json?.error || 'Rate limit reached, try later.', 429);
  }
  if (!response.ok) {
    throw new ExplainApiError(
      json?.error || `Request failed (HTTP ${response.status}).`,
      response.status,
    );
  }
  if (!json) {
    throw new ExplainApiError('Received an empty response from the server.', 502);
  }
  return json;
}

/**
 * Phase 1 & 2: Request move explanation through the shared Gemini queue.
 */
export async function requestMoveExplanation(
  move: EvaluatedMove,
  thoughtNote?: string,
  signal?: AbortSignal,
  playerContext?: PlayerCoachContext,
): Promise<MoveExplanation> {
  return geminiQueue.enqueue(async () => {
    const payload = buildExplainPayload(move, thoughtNote);
    const body = await postJsonOrThrow<ValidatedExplanationJson & { model?: string }>(
      '/api/explain',
      {
        ...payload,
        // Server-side api/explain.ts currently rebuilds its prompt from the
        // payload and SYSTEM_INSTRUCTION; these fields let it personalise
        // once it reads them. The client prompt (buildUserPrompt) already
        // carries the same context.
        playerContext: playerContext ?? null,
        systemInstruction: buildSystemInstruction(playerContext),
      },
      signal,
    );
    const validated = validateExplanationJson(
      JSON.stringify(body),
      Boolean(payload.thoughtNote),
    );
    if (!validated) {
      throw new ExplainApiError(
        'The explanation service returned invalid data. Please try again.',
        502,
      );
    }
    return {
      ...validated,
      model: body.model || MODEL,
      createdAt: Date.now(),
    };
  });
}

export interface TagBatchItem {
  id: string;
  fen: string;
  playedMoveSan: string;
  bestMoveSan: string;
  evalDropCp: number;
  phase: GamePhase;
}

/**
 * Phase 3: Send untagged mistakes in batches of 8 through the shared Gemini queue.
 */
export async function requestTagBatch(
  items: TagBatchItem[],
  signal?: AbortSignal,
): Promise<Array<{ id: string; theme: ExplanationTheme }>> {
  const safeItems = items.slice(0, TAG_BATCH_SIZE);
  return geminiQueue.enqueue(async () => {
    const data = await postJsonOrThrow<{
      tags: Array<{ id: string; theme: ExplanationTheme }>;
    }>('/api/coach', { action: 'tag_batch', items: safeItems }, signal);
    if (!Array.isArray(data.tags)) {
      throw new ExplainApiError('Invalid tag batch response.', 502);
    }
    return data.tags;
  });
}

/**
 * Phase 3: Generate a ~150-word coach summary from aggregated profile JSON.
 * The profile may be the loaded-games ProfileAnalytics or the
 * full-archive JSON built by buildArchiveCoachProfile (a plain record
 * carrying only figures the archive actually knows — no conversion, no
 * time-pressure share, no theme breakdowns; see archiveCoachProfile.ts).
 */
export async function requestCoachSummary(
  profile: ProfileAnalytics | Record<string, unknown>,
  signal?: AbortSignal,
  playerContext?: PlayerCoachContext,
): Promise<string> {
  return geminiQueue.enqueue(async () => {
    const data = await postJsonOrThrow<{ summary: string }>(
      '/api/coach',
      {
        action: 'coach_summary',
        profile,
        playerContext: playerContext ?? null,
        systemInstruction: buildSystemInstruction(playerContext),
      },
      signal,
    );
    if (typeof data.summary !== 'string' || !data.summary.trim()) {
      throw new ExplainApiError('Invalid coach summary response.', 502);
    }
    return data.summary.trim();
  });
}

export interface WeeklyPlanResponse {
  focus_themes: string[];
  weekly_goal: string;
  days: Array<{
    day: string;
    tasks: Array<{
      type: 'own_blunders' | 'lichess_puzzles' | 'review_game' | 'study' | 'play';
      description: string;
      minutes: number;
    }>;
  }>;
}

/**
 * Phase 5: Generate this week's personalized study plan.
 */
export async function requestWeeklyPlan(
  payload: {
    profile: ProfileAnalytics;
    trend: Array<{
      date: string;
      gamesCount: number;
      mistakesPerGame: number;
      blundersPerGame: number;
    }>;
    lastWeekPlan: WeeklyPlan | null;
    lastWeekCompletionPct: number;
    /** Slice 3: the ONE focus leak the plan must be built around. */
    focusLeak?: WeeklyFocusLeakSummary | null;
  },
  signal?: AbortSignal,
  playerContext?: PlayerCoachContext,
): Promise<WeeklyPlanResponse> {
  return geminiQueue.enqueue(async () => {
    const data = await postJsonOrThrow<{ plan: WeeklyPlanResponse }>(
      '/api/coach',
      {
        action: 'weekly_plan',
        ...payload,
        playerContext: playerContext ?? null,
        systemInstruction: buildSystemInstruction(playerContext),
      },
      signal,
    );
    if (!data.plan || !Array.isArray(data.plan.days)) {
      throw new ExplainApiError('Invalid weekly plan response.', 502);
    }
    return data.plan;
  });
}

/**
 * Phase 5: Generate weekly review narrating app-computed comparisons.
 */
export async function requestWeeklyReview(
  comparison: {
    thisWeekBlundersPerGame: number;
    lastWeekBlundersPerGame: number;
    thisWeekMistakesPerGame: number;
    lastWeekMistakesPerGame: number;
    completedTasksPercent: number;
    gamesDelta: number;
    focusThemes: string[];
  },
  signal?: AbortSignal,
  playerContext?: PlayerCoachContext,
): Promise<{ summary: string; wins: string[]; nextFocus: string }> {
  return geminiQueue.enqueue(async () => {
    const data = await postJsonOrThrow<{
      review: { summary: string; wins: string[]; nextFocus: string };
    }>('/api/coach', { action: 'weekly_review', comparison, playerContext: playerContext ?? null, systemInstruction: buildSystemInstruction(playerContext) }, signal);
    if (!data.review || typeof data.review.summary !== 'string') {
      throw new ExplainApiError('Invalid weekly review response.', 502);
    }
    return data.review;
  });
}

/**
 * Phase 7: General coach chat backed by profile, trend, current plan, and recent explained mistakes.
 */
export async function requestCoachChat(
  payload: {
    message: string;
    history: ChatMessage[];
    profile: ProfileAnalytics;
    trendSummary: Array<{ date: string; blundersPerGame: number; mistakesPerGame: number }>;
    currentPlan: WeeklyPlan | null;
    recentExplainedMistakes: Array<{
      date: string;
      move: string;
      bestMove: string;
      evalDropPawns: number;
      theme: string;
      lesson: string;
    }>;
  },
  signal?: AbortSignal,
  playerContext?: PlayerCoachContext,
): Promise<string> {
  return geminiQueue.enqueue(async () => {
    const data = await postJsonOrThrow<{ reply: string }>(
      '/api/coach',
      {
        action: 'coach_chat',
        ...payload,
        playerContext: playerContext ?? null,
        systemInstruction: buildSystemInstruction(playerContext),
        history: payload.history.slice(-10).map((m) => ({
          role: m.role,
          content: m.content,
        })),
      },
      signal,
    );
    if (typeof data.reply !== 'string' || !data.reply.trim()) {
      throw new ExplainApiError('Invalid coach reply.', 502);
    }
    return data.reply.trim();
  });
}

/**
 * Phase 7: Position question strictly grounded in Stockfish MultiPV 3 depth 14 output.
 */
export async function requestPositionAnswer(
  payload: {
    question: string;
    fen: string;
    engineLines: MultiPvLine[];
  },
  signal?: AbortSignal,
  playerContext?: PlayerCoachContext,
): Promise<string> {
  return geminiQueue.enqueue(async () => {
    const data = await postJsonOrThrow<{ reply: string }>(
      '/api/coach',
      { action: 'position_question', ...payload, playerContext: playerContext ?? null, systemInstruction: buildSystemInstruction(playerContext) },
      signal,
    );
    if (typeof data.reply !== 'string' || !data.reply.trim()) {
      throw new ExplainApiError('Invalid position answer.', 502);
    }
    return data.reply.trim();
  });
}

export interface ThoughtNoteSummaryItem {
  note: string;
  move: string;
  bestMove: string;
  evalDropPawns: number;
  phase: string;
  theme?: string;
}

/**
 * Synthesize recurring reasoning habits from saved Thought Capture notes through the shared Gemini queue.
 */
export async function requestThoughtPatterns(
  notes: ThoughtNoteSummaryItem[],
  signal?: AbortSignal,
  playerContext?: PlayerCoachContext,
): Promise<{ summary: string; patterns: string[]; habitToFix: string }> {
  return geminiQueue.enqueue(async () => {
    const data = await postJsonOrThrow<{
      result: { summary: string; patterns: string[]; habitToFix: string };
    }>('/api/coach', { action: 'thought_patterns', notes: notes.slice(0, 40), playerContext: playerContext ?? null, systemInstruction: buildSystemInstruction(playerContext) }, signal);
    if (
      !data.result ||
      typeof data.result.summary !== 'string' ||
      !Array.isArray(data.result.patterns) ||
      typeof data.result.habitToFix !== 'string'
    ) {
      throw new ExplainApiError('Invalid thought patterns response.', 502);
    }
    return data.result;
  });
}
