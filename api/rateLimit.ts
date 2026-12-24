/**
 * Server-side throttling for the Gemini proxy endpoints.
 *
 * Three independent, in-memory guards (all best-effort — see limits below):
 * 1. Per-IP rate limit: 30 requests/min per IP (env
 *    `GEMINI_IP_RATE_LIMIT_PER_MIN`). Answers 429 with `Retry-After`.
 * 2. Origin allowlist: requests carrying an `Origin` header must be
 *    same-origin (Origin host === request Host), listed in
 *    `ALLOWED_ORIGINS` (comma-separated), or — in non-production only —
 *    localhost. Requests without an Origin header (same-origin fetches that
 *    omit it, curl, non-browser clients) are allowed; the auth gate is what
 *    keeps those from being anonymous.
 * 3. Daily caps: a server-wide daily cap (env `GEMINI_DAILY_CAP`, default
 *    200 logical calls/day) and a per-user daily cap (env
 *    `GEMINI_DAILY_CAP_PER_USER`, default 100/day, keyed by the verified
 *    Firebase uid). Counts one logical handler call, including calls that
 *    later fail upstream. Answers 429 with `Retry-After` until UTC midnight.
 *
 * LIMITS — READ BEFORE SHIPPING
 * -------------------------------
 * - All state is in-memory per server process. It resets on restart/deploy
 *   and is not shared across instances. On Vercel-style serverless
 *   deployments each invocation may be a fresh instance, so the per-IP
 *   limit and daily caps are weak there — use the platform's own abuse
 *   controls (Vercel Firewall / rate limiting) for hard enforcement.
 * - A durable, per-user cap that survives restarts and works across
 *   instances needs Firestore (or another store) + firebase-admin; see the
 *   TODO in `checkDailyCap()`. The in-memory counters here are a
 *   cost tripwire, not a billing guarantee.
 * - `X-Forwarded-For` is trusted for the client IP. Behind a proxy/CDN
 *   that strips or forges it, the per-IP bucket can be evaded or shared.
 *   Prefer the platform's edge rate limiting when one is available.
 */
export interface RateLimitRequestLike {
  headers?: Record<string, string | string[] | undefined>;
  ip?: string;
  socket?: { remoteAddress?: string };
  __chesscoachRateLimited?: boolean;
  __chesscoachOriginChecked?: boolean;
}

export interface RateLimitResponseLike {
  status(code: number): RateLimitResponseLike;
  json(payload: unknown): void;
  setHeader?(name: string, value: string): void;
  set?(name: string, value: string): void;
}

const IP_WINDOW_MS = 60_000;

function envInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function ipRateLimitPerMin(): number {
  return envInt('GEMINI_IP_RATE_LIMIT_PER_MIN', 30);
}

function dailyCapTotal(): number {
  return envInt('GEMINI_DAILY_CAP', 200);
}

function dailyCapPerUser(): number {
  return envInt('GEMINI_DAILY_CAP_PER_USER', 100);
}

function setRetryAfter(res: RateLimitResponseLike, seconds: number): void {
  const value = String(Math.max(1, Math.ceil(seconds)));
  if (typeof res.setHeader === 'function') res.setHeader('Retry-After', value);
  else if (typeof res.set === 'function') res.set('Retry-After', value);
}

function firstHeaderValue(
  headers: RateLimitRequestLike['headers'],
  name: string,
): string | undefined {
  const value = headers?.[name];
  if (Array.isArray(value)) return value[0];
  return value;
}

export function getClientIp(req: RateLimitRequestLike): string {
  const forwarded = firstHeaderValue(req.headers, 'x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  if (typeof req.ip === 'string' && req.ip) return req.ip;
  return req.socket?.remoteAddress ?? 'unknown';
}

// --- 1. Per-IP rate limit ---------------------------------------------------

interface IpBucket {
  count: number;
  windowStartMs: number;
}

const ipBuckets = new Map<string, IpBucket>();

/**
 * Enforces the per-IP limit. Returns true when the request may proceed,
 * false when a 429 response was already sent. No-op when server.ts already
 * applied it to this request (flag `__chesscoachRateLimited`).
 */
export function checkIpRateLimit(
  req: RateLimitRequestLike,
  res: RateLimitResponseLike,
): boolean {
  if (req.__chesscoachRateLimited) return true;
  req.__chesscoachRateLimited = true;

  const max = ipRateLimitPerMin();
  if (max === 0) return true; // 0 = disabled (dev escape hatch; do not use in prod)
  const ip = getClientIp(req);
  const now = Date.now();
  const bucket = ipBuckets.get(ip);
  if (!bucket || now - bucket.windowStartMs >= IP_WINDOW_MS) {
    ipBuckets.set(ip, { count: 1, windowStartMs: now });
    return true;
  }
  bucket.count += 1;
  if (bucket.count > max) {
    const retryAfterSec = Math.ceil((IP_WINDOW_MS - (now - bucket.windowStartMs)) / 1000);
    setRetryAfter(res, retryAfterSec);
    res.status(429).json({
      error: `Too many requests from this address. Try again in ${retryAfterSec}s.`,
      retryAfterSeconds: retryAfterSec,
    });
    return false;
  }
  return true;
}

// --- 2. Origin allowlist ----------------------------------------------------

function allowedOrigins(): string[] {
  return (process.env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim().toLowerCase())
    .filter(Boolean);
}

function isLocalhost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

/**
 * Enforces the origin allowlist. Returns true when the request may proceed,
 * false when a 403 response was already sent. No-op on a second call for the
 * same request. Same-origin requests (Origin host === Host header) are
 * always allowed, so the production build — served by the same server —
 * works without setting ALLOWED_ORIGINS.
 */
export function checkOrigin(
  req: RateLimitRequestLike,
  res: RateLimitResponseLike,
): boolean {
  if (req.__chesscoachOriginChecked) return true;
  req.__chesscoachOriginChecked = true;

  const origin = firstHeaderValue(req.headers, 'origin');
  if (!origin) return true; // No Origin: same-origin fetch, curl, non-browser.

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    res.status(403).json({ error: 'Invalid Origin header.' });
    return false;
  }
  const originHost = originUrl.host.toLowerCase();
  const requestHost = (firstHeaderValue(req.headers, 'host') ?? '').toLowerCase();

  if (requestHost && originHost === requestHost) return true; // Same-origin.
  if (allowedOrigins().includes(origin.toLowerCase()) || allowedOrigins().includes(originHost)) {
    return true;
  }
  if (process.env.NODE_ENV !== 'production' && isLocalhost(originUrl.hostname.toLowerCase())) {
    return true; // Local dev (vite / other localhost ports).
  }
  res.status(403).json({
    error: `Requests from origin ${origin} are not allowed.`,
  });
  return false;
}

// --- 3. Daily caps ----------------------------------------------------------

interface DailyCounters {
  date: string; // UTC YYYY-MM-DD
  total: number;
  perUser: Map<string, number>;
}

let daily: DailyCounters = { date: utcToday(), total: 0, perUser: new Map() };

function utcToday(): string {
  return new Date().toISOString().slice(0, 10);
}

function secondsUntilUtcMidnight(): number {
  const now = new Date();
  const midnight = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
  );
  return Math.max(1, Math.ceil((midnight - now.getTime()) / 1000));
}

function resetDailyIfNeeded(): void {
  const today = utcToday();
  if (daily.date !== today) {
    daily = { date: today, total: 0, perUser: new Map() };
  }
}

/**
 * Enforces the server-wide and per-user daily caps. Call once per logical
 * Gemini call (i.e. once per handler invocation), AFTER auth so `uid` is
 * known. Returns true and counts the call when allowed, false when a 429
 * response was already sent.
 *
 * TODO (production): move these counters to Firestore (one doc per user per
 * day, incremented in a transaction, plus a server-wide doc) once
 * firebase-admin is available, so caps survive restarts and apply across
 * instances. Until then this is an in-memory tripwire only.
 */
export function checkDailyCap(
  uid: string,
  res: RateLimitResponseLike,
): boolean {
  resetDailyIfNeeded();
  const totalCap = dailyCapTotal();
  const perUserCap = dailyCapPerUser();

  if (totalCap > 0 && daily.total >= totalCap) {
    const retryAfterSec = secondsUntilUtcMidnight();
    setRetryAfter(res, retryAfterSec);
    res.status(429).json({
      error: 'Daily Gemini usage limit reached for this server. Try again tomorrow.',
      retryAfterSeconds: retryAfterSec,
    });
    return false;
  }
  if (perUserCap > 0) {
    const used = daily.perUser.get(uid) ?? 0;
    if (used >= perUserCap) {
      const retryAfterSec = secondsUntilUtcMidnight();
      setRetryAfter(res, retryAfterSec);
      res.status(429).json({
        error: 'Daily Gemini usage limit reached for your account. Try again tomorrow.',
        retryAfterSeconds: retryAfterSec,
      });
      return false;
    }
  }

  daily.total += 1;
  daily.perUser.set(uid, (daily.perUser.get(uid) ?? 0) + 1);
  return true;
}
