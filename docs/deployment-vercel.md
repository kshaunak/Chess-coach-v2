# Deployment — ChessCoach on Vercel

> **Status: LIVE.** The app is deployed and auto-deploys from GitHub.
> Production URL: https://chesscoach-shaunak18.vercel.app
>
> Rewritten 2026-12-24 to match the current deployed state. Earlier versions
> of this doc said "DO NOT DEPLOY yet" and described a `vercel.json` with a
> `runtime` field — both are now out of date; see §7 for the two build
> failures that were fixed on the way to this state.
>
> Scope note: this doc covers the Vercel deploy only. It does not cover
> Firebase console steps beyond §3, and it does not claim a deployment
> status beyond what is recorded in §0.

## 0. Current deployed state (verified 2026-12-24)

| Item | State |
|---|---|
| Vercel project | `chesscoach` — Project ID `prj_R19L1apbQqKpgrpnOD0dK1gYnmBP` |
| Production URL | https://chesscoach-shaunak18.vercel.app |
| GitHub auto-deploy | **Works.** Project is connected to GitHub repo `kshaunak/Chess-coach-v2`, branch `main`; every push to `main` deploys automatically. No manual deploy step is needed for code changes. |
| `vercel.json` | No `runtime` field — only `maxDuration: 60` per function (§1). Node 22 comes from the `NODE_VERSION=22` env var on the Vercel project, not from `vercel.json`. |
| `package.json` | `esbuild` is `^0.28.0`; `vite` is `^8.3.0` (lockfile in this copy resolves Vite 8.4.5 / esbuild 0.28.2). A `package-lock.json` is committed, so Vercel installs pinned versions. |
| `GEMINI_API_KEY` | Set in **Production only**, added by Shaunak in the Vercel dashboard. Env vars take effect only on a new deployment — changing one requires a redeploy. |
| Firebase sign-in | **Blocked / open item.** The Vercel domain must be in Firebase Authorized Domains for project `reverberant-jet-5skhn`, or Google sign-in fails with `auth/unauthorized-domain`. Shaunak tried adding it on 24 Dec 2026 and reported nothing happens when he adds it — do not treat this as done until a sign-in actually succeeds from the production URL (§5, test 3). |
| Deployment Protection (SSO) | **ON.** The production URL redirects to a Vercel sign-in unless Deployment Protection is turned off in the Vercel project settings. Until it is off, the app cannot be shared with Shaunak's wife and friends — they would hit the Vercel login, not the app. |
| Client auth header | Fixed since the first draft of this doc: `src/services/coachExplanation.ts` now sends `Authorization: Bearer <Firebase ID token>` (with a force-refreshed token on a 401). The old "re-check" warning about a missing client header no longer applies. |

### What was verified from the files in this copy, and what was not

Verified by reading the repo copy at `~/workspace/chesscoach-review`:

- `vercel.json`: `functions` has only `maxDuration: 60` for `api/coach.ts`
  and `api/explain.ts` — no `runtime` field. Build/install/output
  commands and the SPA rewrite are as shown in §1.
- `package.json`: `build` is `vite build`; `dev` is `tsx server.ts`;
  `start` is `node server.ts` (local-dev only, irrelevant on Vercel).
  No `engines` field. `esbuild ^0.28.0`, `vite ^8.3.0`,
  `@types/node ^22.14.0`. `package-lock.json` exists and is committed;
  a stale `bun.lock` also still exists in the repo.
- `api/geminiClient.ts`: per-attempt Gemini timeout 30 s
  (`GEMINI_SERVER_TIMEOUT_MS = 30_000`), max 5 attempts by default
  (`GEMINI_MAX_ATTEMPTS`, clamped 1–5) — the full fallback chain.
  Fallback chain in `src/config.ts`:
  `gemini-helium` → `gemini-4-hydrogen` → `gemini-flash-latest` →
  `gemini-flash-lite-latest` → `gemini-3.5-flash-lite`; all 5 chain
  positions are tried per action at the default cap (deliberate,
  2026-12-24: free-tier quota is per model per day, so the chain is
  exhausted before an action fails).
- `api/auth.ts`: verifies tokens LOCALLY — RS256 signature against
  Google's public JWKS for Firebase, then checks `aud`/`iss`/`exp`/`sub`
  against the Firebase project id from env `FIREBASE_PROJECT_ID`,
  falling back to reading `firebase-applet-config.json` from disk at
  runtime. (Was Google's `tokeninfo` endpoint; it rejected every
  Firebase ID token with HTTP 400, so it was replaced — see §8.)
- `src/firebase.ts`: imports `firebase-applet-config.json` directly — the
  Firebase **client** config is bundled into the browser JS at build time.
  That is the normal Firebase web pattern: the `apiKey` in that file is a
  public client key, not a server secret. No `VITE_`-prefixed Firebase vars
  are read anywhere, so **no Firebase env vars are needed for the client**.
- `vite.config.ts`: Vite + React + Tailwind + `vite-plugin-pwa`. PWA
  precaches the Stockfish WASM (`public/engine/stockfish-19-lite-single.wasm`)
  with `maximumFileSizeToCacheInBytes: 5 MB`; `navigateFallbackDenylist`
  already excludes `/api/`. No COOP/COEP headers anywhere
  (single-threaded Stockfish deliberately avoids `SharedArrayBuffer`).
- `server.ts` (Express) vs `api/*.ts` (serverless): **the Vercel path is
  the `api/*.ts` serverless functions, NOT `server.ts`.** Vercel serves
  `dist/` statically and routes `/api/explain` and `/api/coach` to the
  functions. `server.ts` is local-dev only and must not be used as a
  Vercel start command.
- `.env.example`: lists only `GEMINI_API_KEY` and `APP_URL`, plus a
  commented `GEMINI_MAX_ATTEMPTS`. `APP_URL` is AI-Studio-specific and is
  **not read by any code** — do not set it on Vercel. The example file does
  not yet document `FIREBASE_PROJECT_ID`, `ALLOWED_ORIGINS`, or the
  rate-limit vars (§2).
- `firestore.rules` exists, but there is **no `firebase.json` /
  `.firebaserc`** in the repo, so Firestore rules are NOT deployed by the
  Vercel deploy. Deploy/verify the rules separately (Firebase console or
  Firebase CLI) before relying on cloud sync.
- Binary assets are present in this local copy under `public/` (Stockfish
  `.wasm`/`.js`, PWA icons, two `public/assets/aistudio/` PNGs) and are
  tracked in git here — but they were **not** pushed by the connector;
  the user uploads them to GitHub separately. Confirm they are in the
  deployed repo/branch before treating the engine/PWA smoke tests (§5)
  as green.

NOT verified from files (taken from the verified deployment facts for
this rewrite — Vercel dashboard / Firebase console state is not visible
from the repo):

- That the Vercel project is connected to `kshaunak/Chess-coach-v2`
  (note: this local copy's git remote is `kshaunak/ChessCoach`, not
  `Chess-coach-v2` — the two repos must not be confused when pushing).
- That `NODE_VERSION=22` and `GEMINI_API_KEY` are actually set on the
  Vercel project, and in Production specifically.
- That Deployment Protection is still ON, and whether the Firebase
  authorized-domains step has since succeeded.
- No `npm run build` and no `tsc` check were run for this rewrite.
  `vite build` does **not** type-check, so a green Vercel build does not
  mean the types pass — run `npm run lint` (`tsc --noEmit`) locally
  before pushing a change you care about.

## 1. Vercel settings (already in place — check, don't re-create)

`vercel.json` in the repo pins the function settings and the SPA rewrite;
the dashboard holds the env vars (§2) and the GitHub connection (§0).
Do not add a second copy of the `vercel.json` settings in the dashboard.

| Setting | Value |
|---|---|
| Framework preset | **Vite** |
| Build command | `npm run build` (= `vite build`) |
| Output directory | `dist` |
| Install command | `npm install` (explicit in `vercel.json`; avoids ambiguity because both `package-lock.json` and a stale `bun.lock` exist) |
| Node.js version | **22.x** — from the `NODE_VERSION=22` env var on the Vercel project (§2). There is no `engines` field in `package.json` and no Node setting in `vercel.json`. |
| Root directory | repo root (default) |
| Serverless functions | `maxDuration: 60` for `api/explain.ts` and `api/coach.ts`. **No `runtime` field** — see §7 for why it was removed. |

`vercel.json` contents (committed in the repo):

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "buildCommand": "npm run build",
  "framework": "vite",
  "functions": {
    "api/coach.ts": { "maxDuration": 60 },
    "api/explain.ts": { "maxDuration": 60 }
  },
  "installCommand": "npm install",
  "outputDirectory": "dist",
  "rewrites": [{ "destination": "/index.html", "source": "/(.*)" }]
}
```

The rewrite is the SPA fallback: deep links serve `index.html`. Vercel
serves matching static files and `api/*` functions **before** applying
rewrites, so `/api/explain`, `/api/coach` and files in `dist/` are not
shadowed by it. No cron, no redirects, no custom headers are needed.

Why `maxDuration: 60`: one logical Gemini generation is bounded to a
45 s total budget (`GEMINI_TOTAL_TIMEOUT_MS`), plus up to 5 s token
verification — see the timeout-math limitation in §8. 60 s is the
**Hobby-plan ceiling**; the browser client aborts at 55 s anyway, so a
call slower than that is already useless to the user. Raising
`maxDuration` above 60 requires the **Pro plan** (up to 300 s).

## 2. Environment variables (Vercel → Project → Settings → Environment Variables)

Apply to **Production** (and Preview, if preview deploys should work too).
Never put any of these in code, in `vercel.json`, or in a `VITE_`-prefixed
variable — `VITE_*` values are baked into the public browser bundle.
**Env vars take effect only on a new deployment** — after changing one,
redeploy (§6).

| Variable | Required? | Value / notes |
|---|---|---|
| `GEMINI_API_KEY` | **Yes — deploy fails functionally without it** | The Gemini server key, set in **Production only** by Shaunak in the dashboard. Server-only: no prefix. Without it both API routes return `500 "GEMINI_API_KEY is not configured"`. Rotate it if it was ever pasted anywhere public. (GitHub secret scanning flagged a Google API key in `firebase-applet-config.json` in Dec 2026 — that is a separate key/file; see the memory note, do not conflate the two.) |
| `NODE_VERSION` | **Yes** | `22`. This is how Node 22 is selected — not `vercel.json`, not `engines` in `package.json` (neither exists). |
| `FIREBASE_PROJECT_ID` | **Strongly recommended** | `reverberant-jet-5skhn` (the `projectId` already in committed `firebase-applet-config.json` — public, not a secret). Without it, `api/auth.ts` reads that JSON from disk inside the serverless bundle at runtime; setting the var removes that dependency. |
| `ALLOWED_ORIGINS` | No | Comma-separated list, e.g. `https://chesscoach-shaunak18.vercel.app`. **Not needed for the normal deploy**: same-origin requests (app + API on the same Vercel domain) always pass the origin check. Set it only if the API will ever be called cross-origin. |
| `GEMINI_MAX_ATTEMPTS` | No | Default `5` (clamped 1–5) — the full fallback chain is tried per action. Lower it (e.g. `2`) to cap per-click cost; extra attempts are spent only when an earlier model actually fails. |
| `GEMINI_DAILY_CAP` | No | Default `200` logical calls/day, server-wide. Lower it if Gemini spend is a concern. |
| `GEMINI_DAILY_CAP_PER_USER` | No | Default `100`/day per Firebase uid. |
| `GEMINI_IP_RATE_LIMIT_PER_MIN` | No | Default `30` req/min/IP. |
| `GEMINI_API_REQUIRE_AUTH` | **Never set in production** | Default is auth-on. Setting it to `false` makes both Gemini endpoints public. It exists for local dev only. |
| `GEMINI_API_ALLOW_UNVERIFIED_TOKENS` | **Never set in production** | Accepts format-valid JWTs without signature verification. Local dev only. |

Do **not** set: `APP_URL` (unused by any code), any `VITE_*` Firebase vars
(none are read), `PORT` (Vercel assigns it; `server.ts` is not used).

## 3. Firebase console — before the app can be shared

1. **Authorized domains (open blocker):** Firebase Console →
   Authentication → Settings → Authorized domains → add
   `chesscoach-shaunak18.vercel.app` (and any preview domains you will
   sign in from). Without this, Google sign-in fails with
   `auth/unauthorized-domain` even though the app loads fine. Shaunak
   tried adding it on 24 Dec 2026 and reported nothing happens — this
   step is **not done** until test 3 in §5 passes from the production URL.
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
5. **Deployment Protection (Vercel, not Firebase, but it gates sharing):**
   Vercel → Project → Settings → Deployment Protection → turn **off** for
   Production (or add the people who should be able to open it) before
   sharing the URL with Shaunak's wife and friends. While it is on, the
   URL redirects to a Vercel sign-in.

## 4. Deploy — one-step checklist (auto-deploy is already wired up)

There is no manual deploy step for code changes. The checklist is:

1. **Pre-flight (local):** run `npm run lint` (`tsc --noEmit`) and
   `npm run build`. Both must pass. (`vite build` does not type-check.)
2. **Push to GitHub:** push to `kshaunak/Chess-coach-v2`, branch `main`
   — the repo Vercel is connected to. **Do not push to
   `kshaunak/ChessCoach` expecting a deploy**; that is a different repo
   and is what this local copy's git remote points at. Do not deploy from
   a local folder — Vercel deploys from the repo.
3. **Wait for the Vercel deployment** on the push (Vercel → Project →
   Deployments). Watch the build log; the build is `npm install` +
   `vite build` only (no type-check — see §0).
4. **If you changed an env var** (§2), redeploy the current production
   deployment afterwards — env changes alone do not redeploy.
5. **Do the Firebase console steps (§3)** if not done already — sign-in
   will not work until the domain is authorized, and sharing will not
   work until Deployment Protection is off.
6. **Run the smoke tests (§5)** on the production URL. Do not announce
   the deployment (or share the link) until they pass.

## 5. Verify — smoke tests (production URL)

Run in this order; every step must pass before calling a deploy done.

| # | Test | Expected |
|---|---|---|
| 1 | Load https://chesscoach-shaunak18.vercel.app | App shell renders, no blank page, no console errors about missing chunks. If it redirects to a Vercel sign-in page, Deployment Protection is still on (§3.5) — that is a settings issue, not a broken build. |
| 2 | Hard-refresh / check PWA | Service worker registers; Stockfish WASM loads (open a game review and confirm the engine evaluates — a stale cached `index.html` after deploy is the usual failure; see §7). |
| 3 | Sign in with Google | Popup succeeds, user stays signed in after reload. **If it fails with `auth/unauthorized-domain`, the Vercel domain is missing from Firebase authorized domains (§3.1).** |
| 4 | `POST /api/explain` with **no** `Authorization` header (curl or DevTools) | **401** `Sign-in required…` |
| 5 | `POST /api/coach` with **no** `Authorization` header | **401** `Sign-in required…` |
| 6 | Run one game review (import a Chess.com game, analyze) | Mistakes/blunders appear from local Stockfish; "Explain this" returns a Gemini explanation (200). |
| 7 | One coach chat message (Coach tab) | Gemini reply returns (200). Also try "Tag all mistakes" and "Generate this week's plan" once — they share `/api/coach`. |
| 8 | `POST /api/explain` and `/api/coach` **with** a valid Firebase ID token (copy from DevTools → Application, or via the signed-in app flow) | **200** with a real payload — or `400` for a deliberately malformed body, which still proves auth passed (auth runs before body validation). |
| 9 | Check Vercel → Project → Logs / Functions | No `GEMINI_API_KEY is not configured` (500) and no `FIREBASE_PROJECT_ID is missing` (500) errors; no function timeouts. |

## 6. Rollback plan

- **Fast rollback (bad deploy, app broken):** Vercel → Project →
  Deployments → find the last known-good deployment → `⋯` → **Promote to
  Production** (instant; no rebuild). This is the first move for any
  production breakage.
- **Bad env var (e.g. wrong `GEMINI_API_KEY`):** fix the variable in
  Settings → Environment Variables, then **Redeploy** the current
  production deployment (env changes alone do not redeploy).
- **Bad code merged after deploy:** revert the commit on GitHub (in
  `kshaunak/Chess-coach-v2`, branch `main`) or push a fix — Vercel
  auto-deploys the default branch. Confirm the new deployment becomes
  Production and re-run §5.
- **Full retreat:** promote the last good deployment (first bullet) and
  keep the app on it while the fix is prepared. There is no database
  migration to undo — user data lives in IndexedDB (local) and Firestore
  (unchanged by a Vercel deploy).

## 7. If the build fails — causes seen so far, and other common ones

| Symptom | Likely cause | Fix |
|---|---|---|
| Build fails: `Function Runtimes must have a valid version, for example now-php@1.0.0` | **`vercel.json` had `"runtime": "nodejs22.x"`** — that is not a valid runtime value in `vercel.json` functions config. | **Fixed: remove the `runtime` field entirely.** `vercel.json` now sets only `maxDuration: 60` per function; Node 22 comes from the `NODE_VERSION=22` env var (§1–§2). Do not re-add a `runtime` field. |
| `npm install` fails on Vercel with `ERESOLVE` (esbuild / Vite peer range) | `esbuild` was pinned at `^0.25.0`, but Vite 8.x needs `esbuild ^0.27.0 \|\| ^0.28.0`. | **Fixed: bump `esbuild` to `^0.28.0` in `package.json`.** A `package-lock.json` is now committed, so Vercel installs pinned versions. If it recurs, check the lockfile is committed and up to date — do not downgrade esbuild. |
| `GEMINI_API_KEY is not configured` (500 at runtime, build itself passes) | Env var missing or set for the wrong environment (Preview vs Production) | Set `GEMINI_API_KEY` for Production (§2) and redeploy. The build does not need the key; the functions do. |
| Build fails with a Node version / syntax error | Wrong Node version | Check `NODE_VERSION=22` is set on the Vercel project (§2) and redeploy. There is no `engines` field in `package.json` to fall back on. |
| `vite build` fails on the Stockfish WASM / PWA precache | WASM asset over the 5 MB precache cap, or a missing `public/engine/*` file | Check `public/engine/stockfish-19-lite-single.wasm` exists (1.8 MB at time of writing — well under the 5 MB cap in `vite.config.ts`). Do not raise the cap silently; find what grew. If the file is missing from the deployed repo, it is one of the binary assets the user uploads to GitHub separately (§0) — it is not pushed by the connector. |
| Build fails importing `api/*.ts` or `src/*` from a function | `.ts`-extension imports (`./auth.ts`, `../src/config.ts`) not resolving in the serverless bundle | The fix is in the API files, not in `vercel.json` — likely an import-path change. |
| `FIREBASE_PROJECT_ID is missing` (500 from `/api/*`) | `api/auth.ts` could not read `firebase-applet-config.json` from the function bundle and no env var is set | Set `FIREBASE_PROJECT_ID=reverberant-jet-5skhn` (§2) and redeploy. |
| Sign-in fails: `auth/unauthorized-domain` | Vercel domain not in Firebase authorized domains | §3.1. No redeploy needed — Firebase change takes effect immediately. Still open at time of writing (§0). |
| API returns 401 for a signed-in user in the app, but 200 with a hand-sent token | Client not sending the `Authorization` header | No longer the known cause: the client now sends the Bearer token (§0). If it recurs, check `coachExplanation.ts`, not Vercel or Firebase. Do not disable auth to work around it. |
| API returns 429 immediately / daily cap hit | `GEMINI_DAILY_CAP` (default 200/day) or per-user cap (100/day) reached — note the caps are **in-memory per function instance** and reset on deploy/redeploy, so they are a tripwire, not a billing guarantee | Wait until UTC midnight, raise the caps in §2, or (proper fix, later) move counters to Firestore. |
| API returns 504 / function timeout | Gemini generation exceeded the 45 s total budget (`GEMINI_TOTAL_TIMEOUT_MS`) | See the timeout math in §8. Do not raise `maxDuration` above 60 without the Pro plan. |
| App loads but shows an old version after deploy | PWA service worker serving cached `index.html`/assets | Hard-refresh; in DevTools → Application → Service Workers, unregister and reload. If it recurs, check the `VitePWA` `registerType: 'autoUpdate'` behaviour — do not ship with the service worker disabled as a first resort. |
| Vercel complains about multiple lockfiles / wrong package manager | Both `package-lock.json` and `bun.lock` exist in the repo | `installCommand: npm install` is already pinned in `vercel.json`. If Vercel still objects, remove the stale `bun.lock` (repo uses npm) and redeploy. |
| `npm start` / `node server.ts` errors in logs | Someone configured a custom start command pointing at `server.ts` | Remove it. Vercel does not run `server.ts` — it serves `dist/` + `api/*` functions. `node server.ts` cannot run TypeScript under plain Node. |
| Type errors appear in the editor/CI but the Vercel build was green | `vite build` does not type-check | Expected. Run `npm run lint` (`tsc --noEmit`) locally/CI — see §0. |
| Production URL redirects to a Vercel sign-in page | Deployment Protection (SSO) is on | §3.5 — turn it off for Production (or add the intended users) in Vercel project settings. No redeploy needed. |

## 8. Known limitations accepted for this deploy (not blockers)

- **Timeout math is bounded since the 2026-12-24 fix:** one logical
  Gemini generation is capped at a 45 s total budget
  (`GEMINI_TOTAL_TIMEOUT_MS` in `api/geminiClient.ts`), each attempt
  getting min(30 s, remaining budget) — so the worst case is 45 s of
  Gemini time, **plus** up to 5 s token verification (JWKS fetch) ≈
  **50 s**, against `maxDuration: 60` and the browser client's 55 s
  abort. Before the fix the worst case was 5 attempts × 30 s = 150 s,
  which is why "Summarize my recent progress" timed out on the client
  at 35 s while the server was still walking the chain. In practice the
  common failure that walks the chain is quota exhaustion (429), which
  returns fast with no retry delay in the loop, so a 5-model chain walk
  on exhausted models is normally a few seconds. The per-attempt
  timeout was deliberately NOT shortened to fit 5 attempts into a
  shorter budget (7 s/attempt would cut off legitimate high-thinking
  answers); the total budget is the bound instead. Do not treat a 504
  as proof Gemini is down — it means the 45 s budget was exhausted.
  The real fixes for genuinely slower answers are the Pro plan for a
  longer `maxDuration` (and a matching client timeout); neither is a
  deploy blocker.
- **In-memory rate limits / daily caps** (`api/rateLimit.ts`) do not survive
  restarts and are not shared across serverless instances — on Vercel they
  are a cost tripwire, not enforcement. Platform-level controls (Vercel
  Firewall / rate limiting) are the hard enforcement path if abuse appears.
- **Token verification is local JWKS verification**, not the Firebase
  Admin SDK — it cannot check revocation and costs a Google JWKS fetch
  on cache miss (5 s timeout, fail-closed to 503). It replaced Google's
  `tokeninfo` endpoint, which rejected every Firebase ID token with
  HTTP 400. The Admin SDK migration is a later hardening step, not a
  deploy blocker.
- **No Firebase Admin / Firestore-backed caps** yet — see above.
- **Function bundle includes browser code** (`coachExplanation.ts` →
  `engineWorker.ts`/`geminiQueue.ts`/`db.ts`) — safe at import time (§0),
  but bloats the bundle; split server-only schemas out in a later cleanup.
- **No CI type-check gate**: Vercel build ≠ type-check (§0, §7).
- **Binary assets are a manual step:** the Stockfish `.wasm`/`.js`, PWA
  icons, avatar, and the two `public/assets/aistudio/` PNGs (8 files)
  are uploaded to GitHub separately by the user, not pushed by the
  connector. A deploy from a checkout missing them will build but fail
  the engine/PWA smoke tests (§5, test 2).

## 9. Supabase game store (persistent games + analyses)

Full detail: `docs/supabase-game-store.md`. Schema:
`supabase/migrations/001_game_store.sql`. This section is only the
deploy-time steps.

- **Migration is manual — Vercel never runs it.** Before the first deploy
  that ships the Supabase proxy (`api/supabase.ts`), paste
  `supabase/migrations/001_game_store.sql` into the Supabase SQL editor
  (Dashboard → SQL Editor → New query) and run it. It creates `games`,
  `analyses`, `aggregates`, `player_profiles`, the indexes, the
  `updated_at` triggers, and enables RLS on all four tables with **no**
  policies (deny-by-default; only the service-role key bypasses RLS).
  Re-running it is safe (idempotent). A Vercel rollback does **not** undo
  this migration — and it does not need to: the tables are additive and
  hold no data the old Firestore path depends on. Dropping them would
  delete synced games, so there is no automatic rollback; a bad migration
  is fixed with a new migration, not a revert.
- **Env vars (Vercel → Project → Settings → Environment Variables,
  Production):** `SUPABASE_URL` =
  `https://xipelfiinrlbvlohcqfn.supabase.co`,
  `SUPABASE_ANON_KEY` (public anon key), and
  `SUPABASE_SERVICE_ROLE_KEY` (**server only** — never commit it, never
  prefix it `VITE_`/`NEXT_PUBLIC_`; it bypasses RLS). Set all three, then
  redeploy — env changes alone do not redeploy (§2, §4.4). Without the
  service-role key the proxy cannot read or write the game store.
- **Cron (daily Chess.com import):** once daily, early morning IST
  (recommended: ~05:30 UTC / 11:00 IST — exact time is set when the cron
  entry is added to `vercel.json`; there is no cron entry yet, so the
  import does not run until that entry lands). The cron endpoint is
  server-to-server (service-role key, no user token) and only imports
  new archive games — it does not analyse them. Note the Hobby-plan
  limit: Vercel Cron on Hobby allows daily crons; more frequent
  schedules need Pro.
- **Verify after enabling:** after the migration + env vars + redeploy,
  confirm in the Supabase Table Editor that the four tables exist with
  RLS enabled and no policies, then in the app import/sync one game and
  confirm a row appears in `games` for that Firebase uid. If the proxy
  returns 500, check first that `SUPABASE_SERVICE_ROLE_KEY` is set for
  Production (not Preview only) and that the migration was actually run
  — PostgREST cannot create tables, so a missing table is a manual-step
  miss, not a code bug.
