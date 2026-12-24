# Deployment checklist — ChessCoach on Vercel

> **Status: DO NOT DEPLOY yet.** This checklist is to be executed once, in order,
> after the fixes report is complete and Shaunak gives the final go-ahead.
> Prepared 2026-12-24 by read-only review of the repo (no build was run, no
> deploy was attempted, no code was edited except this file and `vercel.json`).
> Other slices were still editing code while this was written — re-verify the
> items marked **re-check** below on deploy day.

## 0. What was verified by reading (and what was NOT)

Verified by reading (repo state as of 2026-12-24, mid-review — files were
changing under this review; see §7):

- `package.json`: `build` is `vite build`; `dev` is `tsx server.ts`;
  `start` is `node server.ts` (see §7 — broken under plain Node, irrelevant on
  Vercel). No `engines` field — no Node version is pinned in the repo.
  `package-lock.json` exists (npm), and a stale `bun.lock` also exists.
- `vite.config.ts`: Vite + React + Tailwind + `vite-plugin-pwa`. PWA precaches
  the Stockfish WASM (`public/engine/stockfish-19-lite-single.wasm`, 1.8 MB)
  with `maximumFileSizeToCacheInBytes: 5 MB`; `navigateFallbackDenylist`
  already excludes `/api/`. No COOP/COEP headers anywhere (single-threaded
  Stockfish deliberately avoids `SharedArrayBuffer`).
- `server.ts` (Express) vs `api/*.ts` (serverless): **the Vercel path is the
  `api/*.ts` serverless functions, NOT `server.ts`.** Vercel serves `dist/`
  statically and routes `/api/explain` and `/api/coach` to the functions.
  `server.ts` is local-dev only and must not be used as a Vercel start
  command. Its guards (rate limit, origin, auth) are duplicated inside the
  handlers, so direct serverless invocations stay protected.
- `api/explain.ts` and `api/coach.ts`: both `export default async function
  handler(req, res)` with an Express-style `(req, res)` signature — that is
  the Vercel Node serverless shape, so **no `export default` change is
  needed**. Both now call `requireAuth()` (Firebase ID token, 401 without
  one), `checkIpRateLimit` / `checkOrigin`, and `checkDailyCap`.
- `api/auth.ts`: verifies tokens via Google's `tokeninfo` endpoint (5 s
  timeout), checks `aud`/`iss`/`exp`/`sub` against the Firebase project id.
  Project id comes from env `FIREBASE_PROJECT_ID`, falling back to reading
  `firebase-applet-config.json` from disk at runtime.
- `api/geminiClient.ts`: per-attempt Gemini timeout 30 s, max 2 attempts
  by default per logical call (attempt cap, env `GEMINI_MAX_ATTEMPTS`,
  clamped 1–5), so worst case ≈ 60 s + token verification overhead.
  Fallback chain in `src/config.ts` (`GEMINI_MODEL_CHAIN`, Shaunak's order):
  `gemini-helium` → `gemini-4-hydrogen` → `gemini-flash-latest` →
  `gemini-flash-lite-latest` → `gemini-3.5-flash-lite` — all five IDs
  verified against Google's Gemini API docs on 2026-12-24. Only the first
  2 chain positions are tried per action at the default cap; the full chain
  is used only if the operator deliberately raises the cap (which also
  raises per-click cost — review the daily caps first). The deprecated
  `gemini-2.5-flash` / `gemini-2.5-flash-lite` IDs were removed.
- `api/*.ts` import shared code from `src/` (`../src/config.ts`,
  `../src/services/coachExplanation.ts`, which in turn imports
  `engineWorker.ts` and `geminiQueue.ts` → `db.ts`). Checked: all
  browser-only references (`window`, `Worker`, `localStorage`, IndexedDB)
  in that chain sit **inside functions, never at module scope**, so importing
  the chain in a Node serverless function should not throw at cold start.
  It does bloat the function bundle — a future refactor could split the
  server-only schemas out of `coachExplanation.ts`, but it is not a blocker.
- `src/firebase.ts`: imports `firebase-applet-config.json` directly — the
  Firebase **client** config is bundled into the browser JS at build time.
  That is the normal Firebase web pattern: the `apiKey` in that file is a
  public client key, not a server secret. No `VITE_`-prefixed Firebase vars
  are read anywhere, so **no Firebase env vars are needed for the client**.
- `.env.example`: lists only `GEMINI_API_KEY` and `APP_URL`. `APP_URL` is
  AI-Studio-specific and is **not read by any code** — do not set it on
  Vercel. The example file does not yet document `FIREBASE_PROJECT_ID`,
  `ALLOWED_ORIGINS`, or the rate-limit vars (§2).
- `.gitignore`: ignores `.env*` except `.env.example`, plus `node_modules/`,
  `dist/`, `build/`. No `vercel.json` existed before this change.
- `firestore.rules` exists, but there is **no `firebase.json` / `.firebaserc`**
  in the repo, so Firestore rules are NOT deployed by the Vercel deploy.
  Deploy/verify the rules separately (Firebase console or Firebase CLI)
  before relying on cloud sync.
- `index.html`: plain SPA entry (`/src/main.tsx`), no server-rendered bits.

NOT verified (deliberately — other slices were still editing):

- **No `npm run build` and no `tsc` check were run.** The coordinator must
  run `npm run lint` (`tsc --noEmit`) and `npm run build` after all slices
  finish, before starting §1. Note: `vite build` does **not** type-check, so
  a green Vercel build does not mean the types pass.

## 1. Vercel build settings

Set these in the Vercel project (or accept the auto-detected values — they
match, except where noted). `vercel.json` in the repo already pins the
function settings and the SPA rewrite; the dashboard settings below are the
complement.

| Setting | Value |
|---|---|
| Framework preset | **Vite** |
| Build command | `npm run build` (= `vite build`) |
| Output directory | `dist` |
| Install command | `npm install` (explicit in `vercel.json`; avoids ambiguity because both `package-lock.json` and a stale `bun.lock` exist) |
| Node.js version | **22.x** — set `NODE_VERSION=22` as an env var (see §2), or add `"engines": { "node": "22.x" }` to `package.json` before deploy. The repo pins `@types/node ^22` and uses Node 22 APIs; Vercel's current default is also 22, but do not leave it to chance. |
| Root directory | repo root (default) |
| Serverless function runtime | `nodejs22.x`, `maxDuration: 60` — already set in `vercel.json` for `api/explain.ts` and `api/coach.ts` |

Why `maxDuration: 60`: the Gemini client allows 2 attempts × 30 s = 60 s
worst case, plus up to 5 s token verification. 60 s is the **Hobby-plan
ceiling**; it is tight by design — the browser client aborts at 35 s anyway,
so a call slower than that is already useless to the user. If Gemini
timeouts (504s) become frequent, the fix is the Gemini timeouts (auth/Gemini
slice), not a longer function; raising `maxDuration` above 60 requires the
**Pro plan** (up to 300 s).

`vercel.json` contents (already committed in the repo — do not add a second
copy in the dashboard):

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "framework": "vite",
  "buildCommand": "npm run build",
  "outputDirectory": "dist",
  "installCommand": "npm install",
  "functions": {
    "api/explain.ts": { "runtime": "nodejs22.x", "maxDuration": 60 },
    "api/coach.ts":   { "runtime": "nodejs22.x", "maxDuration": 60 }
  },
  "rewrites": [{ "source": "/(.*)", "destination": "/index.html" }]
}
```

The rewrite is the SPA fallback: deep links serve `index.html`. Vercel
serves matching static files and `api/*` functions **before** applying
rewrites, so `/api/explain`, `/api/coach` and files in `dist/` are not
shadowed by it. No cron, no redirects, no custom headers are needed.

## 2. Environment variables (set in Vercel → Project → Settings → Environment Variables)

Apply to **Production** (and Preview, if preview deploys should work too).
Never put any of these in code, in `vercel.json`, or in a `VITE_`-prefixed
variable — `VITE_*` values are baked into the public browser bundle.

| Variable | Required? | Value / notes |
|---|---|---|
| `GEMINI_API_KEY` | **Yes — deploy fails functionally without it** | The Gemini server key. Server-only: no prefix. Without it both API routes return `500 "GEMINI_API_KEY is not configured"`. Get it from Google AI Studio. Rotate it if it was ever pasted anywhere public. |
| `FIREBASE_PROJECT_ID` | **Strongly recommended** | `reverberant-jet-5skhn` (the `projectId` already in committed `firebase-applet-config.json` — public, not a secret). Without it, `api/auth.ts` reads that JSON from disk inside the serverless bundle at runtime; setting the var removes that dependency. |
| `NODE_VERSION` | Recommended | `22` (see §1). Skip only if `engines.node` is added to `package.json` instead. |
| `ALLOWED_ORIGINS` | No | Comma-separated list, e.g. `https://chesscoach.vercel.app`. **Not needed for the normal deploy**: same-origin requests (app + API on the same Vercel domain) always pass the origin check. Set it only if the API will ever be called cross-origin. |
| `GEMINI_DAILY_CAP` | No | Default `200` logical calls/day, server-wide. Lower it if Gemini spend is a concern. |
| `GEMINI_DAILY_CAP_PER_USER` | No | Default `100`/day per Firebase uid. |
| `GEMINI_IP_RATE_LIMIT_PER_MIN` | No | Default `30` req/min/IP. |
| `GEMINI_API_REQUIRE_AUTH` | **Never set in production** | Default is auth-on. Setting it to `false` makes both Gemini endpoints public. It exists for local dev only. |
| `GEMINI_API_ALLOW_UNVERIFIED_TOKENS` | **Never set in production** | Accepts format-valid JWTs without signature verification. Local dev only. |

Do **not** set: `APP_URL` (unused by any code), any `VITE_*` Firebase vars
(none are read), `PORT` (Vercel assigns it; `server.ts` is not used).

## 3. Firebase console — do before the first deploy

1. **Authorized domains:** Firebase Console → Authentication → Settings →
   Authorized domains → add the Vercel production domain (e.g.
   `chesscoach.vercel.app`) and any preview domains you will sign in from.
   Without this, Google sign-in fails with `auth/unauthorized-domain` even
   though the app loads fine.
2. **Google sign-in provider:** confirm Google is enabled under
   Authentication → Sign-in method (the app uses `signInWithPopup` with a
   Google provider).
3. **Firestore rules:** `firestore.rules` is in the repo but is **not**
   deployed by Vercel (no `firebase.json`). Apply the rules in the Firebase
   console (Firestore → Rules) or with the Firebase CLI, and confirm the
   deployed rules match the repo copy before trusting cloud sync. The rules
   require verified-email writes and per-user `ownerId == uid` isolation.
4. **Firestore database id:** the client uses a named database
   (`ai-studio-chesscoach-f1c9a661-f3f4-49e9-b9a6-f6139b2aaa99` in
   `firebase-applet-config.json`). Confirm that database exists in the
   project; if the project is ever re-created, this id must be updated in
   that file.

## 4. Deploy — steps in order

1. **Pre-flight (coordinator, local):** after all slices finish, run
   `npm run lint` (`tsc --noEmit`) and `npm run build`. Both must pass.
   Confirm `git status` is clean of unintended changes and that the fixes
   report is signed off.
2. **Push to GitHub:** push the reviewed branch to
   `https://github.com/kshaunak/ChessCoach` (default branch). Do not deploy
   from a local folder — Vercel deploys from the repo.
3. **Connect the repo in Vercel:** vercel.com → Add New → Project → Import
   `kshaunak/ChessCoach`. Confirm the framework preset is **Vite** and the
   build/output/install commands match §1 (Vercel auto-detects them; correct
   any mismatch before deploying).
4. **Set environment variables** from §2 (at minimum `GEMINI_API_KEY`,
   `FIREBASE_PROJECT_ID`, `NODE_VERSION`) for **Production**. Save before
   deploying — variables added after a deploy do not apply until the next
   deployment.
5. **Deploy:** click **Deploy**. Watch the build log; the build is
   `npm install` + `vite build` only (no type-check — see §0).
6. **Do the Firebase console steps (§3)** if not done already — sign-in will
   not work until the domain is authorized.
7. **Run the smoke tests (§5)** on the production URL. Do not announce the
   deployment until they pass.

## 5. Verify — smoke tests (production URL)

Run in this order; every step must pass before calling the deploy done.

| # | Test | Expected |
|---|---|---|
| 1 | Load the production URL | App shell renders, no blank page, no console errors about missing chunks. |
| 2 | Hard-refresh / check PWA | Service worker registers; Stockfish WASM loads (open a game review and confirm the engine evaluates — a stale cached `index.html` after deploy is the usual failure; see §6). |
| 3 | Sign in with Google | Popup succeeds, user stays signed in after reload. **If it fails with `auth/unauthorized-domain`, the Vercel domain is missing from Firebase authorized domains (§3.1).** |
| 4 | `POST /api/explain` with **no** `Authorization` header (curl or DevTools) | **401** `Sign-in required…` |
| 5 | `POST /api/coach` with **no** `Authorization` header | **401** `Sign-in required…` |
| 6 | Run one game review (import a Chess.com game, analyze) | Mistakes/blunders appear from local Stockfish; "Explain this" returns a Gemini explanation (200). |
| 7 | One coach chat message (Coach tab) | Gemini reply returns (200). Also try "Tag all mistakes" and "Generate this week's plan" once — they share `/api/coach`. |
| 8 | `POST /api/explain` and `/api/coach` **with** a valid Firebase ID token (copy from DevTools → Application, or via the signed-in app flow) | **200** with a real payload — or `400` for a deliberately malformed body, which still proves auth passed (auth runs before body validation). |
| 9 | Check Vercel → Project → Logs / Functions | No `GEMINI_API_KEY is not configured` (500) and no `FIREBASE_PROJECT_ID is missing` (500) errors; no function timeouts. |

> **Re-check — client auth header (known gap at time of writing):** when
> this doc was written, `src/services/coachExplanation.ts`
> (`postJsonOrThrow`, the single fetch helper for both endpoints) sent only
> `Content-Type: application/json` — **no `Authorization: Bearer <token>`
> header** — and nothing in `src/` called `getIdToken()`. The auth slice
> owns that file and may have fixed it since. **On deploy day, if test 6/7
> fail with 401 for a signed-in user while test 8 passes with a hand-sent
> token, the cause is the missing client header — not Vercel, not Firebase.**
> Do not "fix" it by disabling auth.

## 6. Rollback plan

- **Fast rollback (bad deploy, app broken):** Vercel → Project →
  Deployments → find the last known-good deployment → `⋯` → **Promote to
  Production** (instant; no rebuild). This is the first move for any
  production breakage.
- **Bad env var (e.g. wrong `GEMINI_API_KEY`):** fix the variable in
  Settings → Environment Variables, then **Redeploy** the current
  production deployment (env changes alone do not redeploy).
- **Bad code merged after deploy:** revert the commit on GitHub (or push a
  fix) — Vercel auto-deploys the default branch. Confirm the new deployment
  becomes Production and re-run §5.
- **Full retreat:** promote the last good deployment (§6, first bullet) and
  keep the app on it while the fix is prepared. There is no database
  migration to undo — user data lives in IndexedDB (local) and Firestore
  (unchanged by a Vercel deploy).

## 7. If the build fails — common causes

| Symptom | Likely cause | Fix |
|---|---|---|
| `GEMINI_API_KEY is not configured` (500 at runtime, build itself passes) | Env var missing or set for the wrong environment (Preview vs Production) | Set `GEMINI_API_KEY` for Production (§2) and redeploy. The build does not need the key; the functions do. |
| Build fails with a Node version / syntax error | Wrong Node version | Set `NODE_VERSION=22` (§2) or add `engines.node` to `package.json`; redeploy. |
| `vite build` fails on the Stockfish WASM / PWA precache | WASM asset over the 5 MB precache cap, or a missing `public/engine/*` file | Check `public/engine/stockfish-19-lite-single.wasm` exists (1.8 MB at time of writing — well under the 5 MB cap in `vite.config.ts`). Do not raise the cap silently; find what grew. |
| Build fails importing `api/*.ts` or `src/*` from a function | `.ts`-extension imports (`./auth.ts`, `../src/config.ts`) not resolving in the serverless bundle | This is a first-deploy verify item (§0). If it happens, the fix is in the API files (owned by the auth/Gemini slice) — likely an import-path change — not in `vercel.json`. |
| `FIREBASE_PROJECT_ID is missing` (500 from `/api/*`) | `api/auth.ts` could not read `firebase-applet-config.json` from the function bundle and no env var is set | Set `FIREBASE_PROJECT_ID=reverberant-jet-5skhn` (§2) and redeploy. |
| Sign-in fails: `auth/unauthorized-domain` | Vercel domain not in Firebase authorized domains | §3.1. No redeploy needed — Firebase change takes effect immediately. |
| API returns 401 for a signed-in user in the app, but 200 with a hand-sent token | Client not sending the `Authorization` header | See the re-check note in §5 — auth slice owns `coachExplanation.ts`. Do not disable auth to work around it. |
| API returns 429 immediately / daily cap hit | `GEMINI_DAILY_CAP` (default 200/day) or per-user cap (100/day) reached — note the caps are **in-memory per function instance** and reset on deploy/redeploy, so they are a tripwire, not a billing guarantee | Wait until UTC midnight, raise the caps in §2, or (proper fix, later) move counters to Firestore. |
| API returns 504 / function timeout | Gemini took >30 s per attempt or the two-attempt worst case exceeded `maxDuration: 60` | Check the model name first: `gemini-helium` is unverified (§0). Do not raise `maxDuration` above 60 without the Pro plan. |
| App loads but shows an old version after deploy | PWA service worker serving cached `index.html`/assets | Hard-refresh; in DevTools → Application → Service Workers, unregister and reload. If it recurs, check the `VitePWA` `registerType: 'autoUpdate'` behaviour — do not ship with the service worker disabled as a first resort. |
| Vercel complains about multiple lockfiles / wrong package manager | Both `package-lock.json` and `bun.lock` exist in the repo | `installCommand: npm install` is already pinned in `vercel.json`. If Vercel still objects, remove the stale `bun.lock` (repo uses npm) and redeploy. |
| `npm start` / `node server.ts` errors in logs | Someone configured a custom start command pointing at `server.ts` | Remove it. Vercel does not run `server.ts` — it serves `dist/` + `api/*` functions. `node server.ts` cannot run TypeScript under plain Node. |
| Type errors appear in the editor/CI but the Vercel build was green | `vite build` does not type-check | Expected. Run `npm run lint` (`tsc --noEmit`) locally/CI — see §0. |

## 8. Known limitations accepted for this deploy (not blockers)

- **In-memory rate limits / daily caps** (`api/rateLimit.ts`) do not survive
  restarts and are not shared across serverless instances — on Vercel they
  are a cost tripwire, not enforcement. Platform-level controls (Vercel
  Firewall / rate limiting) are the hard enforcement path if abuse appears.
- **Token verification is via Google's `tokeninfo` endpoint**, not the
  Firebase Admin SDK — it cannot check revocation and costs a Google
  round-trip on every cache miss (5 s timeout, fail-closed to 503). The
  Admin SDK migration is a later hardening step, not a deploy blocker.
- **No Firebase Admin / Firestore-backed caps** yet — see above.
- **Function bundle includes browser code** (`coachExplanation.ts` →
  `engineWorker.ts`/`geminiQueue.ts`/`db.ts`) — safe at import time (§0),
  but bloats the bundle; split server-only schemas out in a later cleanup.
- **No CI type-check gate**: Vercel build ≠ type-check (§0, §7).
