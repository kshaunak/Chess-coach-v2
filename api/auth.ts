/**
 * Server-side auth gate for the Gemini proxy endpoints (`/api/explain`,
 * `/api/coach`).
 *
 * WHAT IS VERIFIED (default mode)
 * --------------------------------
 * The client must send `Authorization: Bearer <Firebase ID token>`. The
 * token is verified by asking Google's tokeninfo endpoint to validate it,
 * and this code then checks the claims itself:
 *   - `aud` === the Firebase project id (env `FIREBASE_PROJECT_ID`, or the
 *     `projectId` in `firebase-applet-config.json`)
 *   - `iss` === `https://securetoken.google.com/<projectId>`
 *   - `exp` is in the future, `sub` (the uid) is a non-empty string
 *   - header `alg` is RS256 with a `kid` present
 * Verified tokens are cached (keyed by SHA-256 of the token — the token
 * itself is never stored or logged) until expiry or 5 minutes, whichever
 * is sooner.
 *
 * WHAT IS *NOT* VERIFIED — READ BEFORE SHIPPING
 * ----------------------------------------------
 * - This is NOT the Firebase Admin SDK. Tokeninfo does not check whether
 *   the token was revoked (e.g. after password change / disable user), and
 *   it depends on a Google endpoint on every cache miss. For production,
 *   replace `verifyViaTokenInfo()` with `firebase-admin`
 *   `getAuth().verifyIdToken(token)` (with `checkRevoked: true` where it
 *   matters). That is the supported, offline-capable path and also removes
 *   the per-request Google round-trip.
 * - Format-only checks (3 JWT segments, decodable JSON, unexpired) prove
 *   NOTHING about who signed the token. Anyone can mint a well-formed JWT.
 *   The dev bypasses below must never be enabled in production.
 *
 * DEV BYPASSES (explicit opt-in only, never in production)
 * --------------------------------------------------------
 * - `GEMINI_API_REQUIRE_AUTH=false` — disables the gate entirely.
 * - `GEMINI_API_ALLOW_UNVERIFIED_TOKENS=true` — accepts any format-valid,
 *   unexpired JWT without checking its signature. Useful when the Google
 *   endpoint is unreachable in local dev; the uid is taken from the
 *   unverified `sub` claim and must not be trusted.
 * Both log a loud warning on first use. If either is set in production,
 * the endpoints are effectively public again.
 *
 * Tokens are never logged. Only the uid (from a verified token) is exposed
 * to handlers, for per-user rate limiting.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AuthRequestLike {
  method?: string;
  body?: unknown;
  headers?: Record<string, string | string[] | undefined>;
  /** Set by requireAuth() after a token is accepted (uid, or a dev marker). */
  __chesscoachUid?: string;
  /** Set by requireAuth() so a second call (middleware + handler) is a no-op. */
  __chesscoachAuthDone?: boolean;
}

export interface AuthResponseLike {
  status(code: number): AuthResponseLike;
  json(payload: unknown): void;
}

export class AuthError extends Error {
  readonly status: number;

  constructor(message: string, status = 401) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
  }
}

const TOKENINFO_URL = 'https://oauth2.googleapis.com/tokeninfo';
const VERIFIED_CACHE_TTL_MS = 5 * 60 * 1000;
const VERIFIED_CACHE_MAX_ENTRIES = 1000;
const TOKENINFO_TIMEOUT_MS = 5000;

let devBypassWarned = false;

function warnDevBypass(message: string): void {
  if (devBypassWarned) return;
  devBypassWarned = true;
  console.warn(`[auth] WARNING (dev only): ${message}`);
}

function authRequired(): boolean {
  return process.env.GEMINI_API_REQUIRE_AUTH !== 'false';
}

function allowUnverifiedTokens(): boolean {
  return process.env.GEMINI_API_ALLOW_UNVERIFIED_TOKENS === 'true';
}

/** Project id from env, falling back to the repo's client config file. */
let cachedProjectId: string | undefined;
function getProjectId(): string | undefined {
  if (cachedProjectId !== undefined) return cachedProjectId;
  const fromEnv = process.env.FIREBASE_PROJECT_ID?.trim();
  if (fromEnv) {
    cachedProjectId = fromEnv;
    return cachedProjectId;
  }
  try {
    const dir = dirname(fileURLToPath(import.meta.url));
    const raw = readFileSync(join(dir, '..', 'firebase-applet-config.json'), 'utf8');
    const parsed = JSON.parse(raw) as { projectId?: unknown };
    cachedProjectId =
      typeof parsed.projectId === 'string' && parsed.projectId.trim()
        ? parsed.projectId.trim()
        : undefined;
  } catch {
    cachedProjectId = undefined;
  }
  return cachedProjectId;
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  try {
    const json = Buffer.from(segment, 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface DecodedToken {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
}

/** Format checks only. A token passing these is NOT proven authentic. */
function decodeTokenFormat(token: string): DecodedToken | null {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => p.length === 0)) return null;
  const header = decodeJsonSegment(parts[0]);
  const payload = decodeJsonSegment(parts[1]);
  if (!header || !payload) return null;
  return { header, payload };
}

function checkCommonClaims(
  decoded: DecodedToken,
  projectId: string,
): { uid: string; expiresAtMs: number } | null {
  const { header, payload } = decoded;
  if (header.alg !== 'RS256') return null;
  if (typeof header.kid !== 'string' || !header.kid) return null;
  if (payload.aud !== projectId) return null;
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) return null;
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128) return null;
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
  const expiresAtMs = payload.exp * 1000;
  if (expiresAtMs <= Date.now()) return null;
  // iat/auth_time in the future means a forged or skewed token.
  if (typeof payload.iat === 'number' && payload.iat * 1000 > Date.now() + 60_000) return null;
  return { uid: payload.sub, expiresAtMs };
}

/**
 * Non-sensitive reason why the tokeninfo claims failed checkCommonClaims,
 * for Vercel function logs only. Never includes the token; the `aud` value
 * is a Firebase project id (public, in the committed client config) and
 * the uid is not logged here either — only which check failed.
 */
function describeClaimFailure(
  payload: Record<string, unknown>,
  projectId: string,
): string {
  if (payload.aud !== projectId)
    return `aud mismatch (expected ${projectId}, got ${String(payload.aud ?? 'missing')})`;
  if (payload.iss !== `https://securetoken.google.com/${projectId}`)
    return 'iss mismatch';
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128)
    return 'missing/invalid sub';
  if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp))
    return 'missing/invalid exp';
  if ((payload.exp as number) * 1000 <= Date.now()) return 'token expired (exp in the past)';
  if (typeof payload.iat === 'number' && (payload.iat as number) * 1000 > Date.now() + 60_000)
    return 'iat in the future';
  return 'unknown claim failure';
}

// Cache of verified tokens, keyed by SHA-256(token). Never stores the token.
const verifiedCache = new Map<string, { uid: string; expiresAtMs: number }>();

function cacheKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function cacheGet(token: string): string | null {
  const entry = verifiedCache.get(cacheKey(token));
  if (!entry) return null;
  if (entry.expiresAtMs <= Date.now()) {
    verifiedCache.delete(cacheKey(token));
    return null;
  }
  return entry.uid;
}

function cachePut(token: string, uid: string, expiresAtMs: number): void {
  if (verifiedCache.size >= VERIFIED_CACHE_MAX_ENTRIES) {
    const oldest = verifiedCache.keys().next();
    if (!oldest.done) verifiedCache.delete(oldest.value);
  }
  verifiedCache.set(cacheKey(token), {
    uid,
    expiresAtMs: Math.min(expiresAtMs, Date.now() + VERIFIED_CACHE_TTL_MS),
  });
}

/**
 * Verify a Firebase ID token via Google's tokeninfo endpoint, then check
 * aud/iss/exp/sub locally. Throws AuthError(401) for invalid tokens and
 * AuthError(503) when Google cannot be reached (fail closed).
 */
async function verifyViaTokenInfo(token: string, projectId: string): Promise<string> {
  const cached = cacheGet(token);
  if (cached) return cached;

  let response: Response;
  try {
    response = await fetch(
      `${TOKENINFO_URL}?id_token=${encodeURIComponent(token)}`,
      { signal: AbortSignal.timeout(TOKENINFO_TIMEOUT_MS) },
    );
  } catch {
    throw new AuthError(
      'Could not verify your sign-in right now. Please try again.',
      503,
    );
  }
  if (!response.ok) {
    // Google says the token is invalid/expired (usually 400). Never surface
    // Google's body: it can echo token details. Log only the status so the
    // next log read can tell a tokeninfo rejection apart from a local
    // claims-check failure below.
    console.warn('[auth] tokeninfo rejected token', { status: response.status });
    throw new AuthError('Invalid or expired sign-in token. Please sign in again.', 401);
  }
  const claims = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!claims) {
    console.warn('[auth] tokeninfo returned no claims JSON');
    throw new AuthError('Invalid or expired sign-in token. Please sign in again.', 401);
  }
  const checked = checkCommonClaims(
    { header: { alg: 'RS256', kid: 'tokeninfo' }, payload: claims },
    projectId,
  );
  if (!checked) {
    console.warn('[auth] token claims failed check', {
      reason: describeClaimFailure(claims, projectId),
      projectId,
    });
    throw new AuthError('Invalid or expired sign-in token. Please sign in again.', 401);
  }
  cachePut(token, checked.uid, checked.expiresAtMs);
  return checked.uid;
}

/**
 * Verify a Firebase ID token and return the user's uid.
 * Throws AuthError on any failure. Never logs the token.
 */
export async function verifyFirebaseIdToken(token: string): Promise<string> {
  const decoded = decodeTokenFormat(token);
  if (!decoded) {
    throw new AuthError('Invalid sign-in token format. Please sign in again.', 401);
  }

  if (allowUnverifiedTokens()) {
    warnDevBypass(
      'GEMINI_API_ALLOW_UNVERIFIED_TOKENS=true: accepting format-valid tokens WITHOUT signature verification. Never enable in production.',
    );
    const { payload } = decoded;
    if (
      typeof payload.exp === 'number' &&
      Number.isFinite(payload.exp) &&
      payload.exp * 1000 <= Date.now()
    ) {
      throw new AuthError('Invalid or expired sign-in token. Please sign in again.', 401);
    }
    if (typeof payload.sub !== 'string' || !payload.sub) {
      throw new AuthError('Invalid sign-in token format. Please sign in again.', 401);
    }
    return payload.sub;
  }

  const projectId = getProjectId();
  if (!projectId) {
    throw new AuthError(
      'Server is not configured to verify sign-ins (FIREBASE_PROJECT_ID is missing).',
      500,
    );
  }
  // Cheap local expiry check before spending a network round-trip.
  if (
    typeof decoded.payload.exp === 'number' &&
    decoded.payload.exp * 1000 <= Date.now()
  ) {
    throw new AuthError('Invalid or expired sign-in token. Please sign in again.', 401);
  }
  return verifyViaTokenInfo(token, projectId);
}

export function getBearerToken(req: AuthRequestLike): string | null {
  const header = req.headers?.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match ? match[1].trim() : null;
}

/**
 * Auth gate for a Gemini endpoint. Call at the top of the handler (and/or
 * as Express middleware in server.ts — the second call is a no-op).
 * Returns the uid on success, or sends the error response and returns null.
 */
export async function requireAuth(
  req: AuthRequestLike,
  res: AuthResponseLike,
): Promise<string | null> {
  if (req.__chesscoachAuthDone && req.__chesscoachUid) {
    return req.__chesscoachUid;
  }
  if (!authRequired()) {
    warnDevBypass(
      'GEMINI_API_REQUIRE_AUTH=false: the Gemini endpoints are unauthenticated. Never enable in production.',
    );
    req.__chesscoachUid = 'auth-disabled';
    req.__chesscoachAuthDone = true;
    return req.__chesscoachUid;
  }
  const token = getBearerToken(req);
  if (!token) {
    res.status(401).json({
      error:
        'Sign-in required. Send your Firebase ID token as Authorization: Bearer <token>.',
    });
    return null;
  }
  try {
    const uid = await verifyFirebaseIdToken(token);
    req.__chesscoachUid = uid;
    req.__chesscoachAuthDone = true;
    return uid;
  } catch (err) {
    if (err instanceof AuthError) {
      res.status(err.status).json({ error: err.message });
      return null;
    }
    res.status(401).json({ error: 'Invalid or expired sign-in token. Please sign in again.' });
    return null;
  }
}
