import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import explainHandler from './api/explain.ts';
import coachHandler from './api/coach.ts';
import { requireAuth } from './api/auth.ts';
import { checkIpRateLimit, checkOrigin } from './api/rateLimit.ts';

/**
 * Chess Coach server.
 *
 * The Gemini proxy endpoints (`POST /api/explain`, `POST /api/coach`) are
 * guarded, in order, by:
 *  1. Per-IP rate limit — 30 req/min/IP (env `GEMINI_IP_RATE_LIMIT_PER_MIN`),
 *     429 with `Retry-After`.
 *  2. Origin allowlist — same-origin requests always pass; cross-origin
 *     requests must be listed in `ALLOWED_ORIGINS` (comma-separated), or
 *     be localhost in non-production. See `api/rateLimit.ts`.
 *  3. Auth — `Authorization: Bearer <Firebase ID token>` (env
 *     `GEMINI_API_REQUIRE_AUTH`, default true). Verified via Google's
 *     tokeninfo endpoint; see `api/auth.ts` for what is/isn't verified and
 *     for the dev-only bypasses (`GEMINI_API_ALLOW_UNVERIFIED_TOKENS`,
 *     `GEMINI_API_REQUIRE_AUTH=false` — never in production).
 *  4. Daily caps — server-wide (env `GEMINI_DAILY_CAP`, default 200/day)
 *     and per-user (env `GEMINI_DAILY_CAP_PER_USER`, default 100/day),
 *     enforced inside the handlers (`api/rateLimit.ts`).
 *
 * Required env: `GEMINI_API_KEY`. Optional: `FIREBASE_PROJECT_ID` (defaults
 * to the projectId in `firebase-applet-config.json`), `PORT`.
 */
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '512kb' }));

  // Guards shared by both Gemini endpoints. Each guard is idempotent: the
  // handlers re-run the same checks (no-ops here) so direct serverless
  // invocations of api/*.ts stay protected too.
  const geminiGuards: express.RequestHandler[] = [
    (req, res, next) => {
      if (!checkIpRateLimit(req, res)) return;
      next();
    },
    (req, res, next) => {
      if (!checkOrigin(req, res)) return;
      next();
    },
    async (req, res, next) => {
      const uid = await requireAuth(req, res);
      if (!uid) return;
      next();
    },
  ];

  app.post('/api/explain', ...geminiGuards, async (req, res) => {
    await explainHandler(req, res);
  });

  app.post('/api/coach', ...geminiGuards, async (req, res) => {
    await coachHandler(req, res);
  });

  if (isProduction) {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Chess Coach server running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
