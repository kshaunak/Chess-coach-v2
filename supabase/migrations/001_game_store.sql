-- ============================================================================
-- ChessCoach — Supabase persistent game store (migration 001)
-- ============================================================================
-- Run this file in the Supabase SQL editor
-- (Dashboard -> SQL Editor -> New query -> paste -> Run).
-- PostgREST cannot create tables, so the schema is created here, once,
-- by hand. It is NOT created by the app or by any API route.
--
-- Auth model (read this before adding any policy):
--   * Firebase Auth stays for sign-in. Supabase Auth is NOT used.
--   * Row Level Security therefore CANNOT use auth.uid() — there is no
--     Supabase JWT for a Firebase user, and any policy keyed on it would
--     be meaningless.
--   * The ONLY thing that talks to PostgREST directly is the server:
--     the app's Vercel API proxy (api/supabase.ts), which verifies the
--     caller's Firebase ID token itself and then uses the
--     SUPABASE_SERVICE_ROLE_KEY. The service_role key bypasses RLS.
--   * The browser NEVER gets the service-role key and NEVER calls
--     PostgREST directly.
--   * So: RLS is enabled on every table below, with NO permissive
--     policies for anon / authenticated. With RLS on and no policies,
--     anon and authenticated roles can read/write NOTHING, while
--     service_role (the Vercel proxy) bypasses RLS entirely. That is
--     the intended posture: deny-by-default at the database, with the
--     proxy as the single gatekeeper. Do NOT add an open policy
--     (e.g. "FOR ALL USING (true)") to "make it work" — that would
--     expose every user's games to anyone with the anon key.
--
-- Idempotency: every statement below is safe to re-run (IF NOT EXISTS /
-- ADD COLUMN IF NOT EXISTS / CREATE OR REPLACE). Re-running after a
-- partial failure, or after a later migration added a column, must not
-- error and must not drop data. Never use DROP TABLE / DROP COLUMN here.
-- ============================================================================

-- --------------------------------------------------------------------------
-- Helper: keep updated_at fresh on every UPDATE.
-- --------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

-- --------------------------------------------------------------------------
-- games — one row per Chess.com game, per user.
--   id is the Chess.com game id (UUID from the game URL, falling back to
--   an end-time based id for archive games that lack one). It is only
--   unique per user, hence the composite primary key (user_id, id).
--   user_id is the Firebase uid (TEXT, not a Supabase auth UUID).
--   pgn is the full PGN; rows are small (a game is a few KB) and 8,500+
--   games is trivial for Postgres, so no clamping is applied here —
--   unlike the Firestore summary store.
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.games (
  user_id        TEXT        NOT NULL,
  id             TEXT        NOT NULL,
  played_at      TIMESTAMPTZ,
  opponent       TEXT,
  opponent_rating INT,
  user_rating    INT,
  result         TEXT        CHECK (result IS NULL OR result IN ('win', 'loss', 'draw')),
  time_class     TEXT,
  time_control   TEXT,
  opening        TEXT,
  opening_eco    TEXT,
  pgn            TEXT,
  white_username TEXT,
  black_username TEXT,
  user_color     TEXT        CHECK (user_color IS NULL OR user_color IN ('white', 'black')),
  termination    TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, id)
);

-- Re-runnable column additions (no-op once the table exists as above,
-- but lets a re-run heal a table created by an older partial run).
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS played_at      TIMESTAMPTZ;
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS opponent       TEXT;
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS opponent_rating INT;
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS user_rating    INT;
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS result         TEXT;
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS time_class     TEXT;
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS time_control   TEXT;
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS opening        TEXT;
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS opening_eco    TEXT;
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS pgn            TEXT;
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS white_username TEXT;
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS black_username TEXT;
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS user_color     TEXT;
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS termination    TEXT;
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS created_at     TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE public.games ADD COLUMN IF NOT EXISTS updated_at     TIMESTAMPTZ NOT NULL DEFAULT now();

COMMENT ON TABLE public.games IS
  'One row per Chess.com game per user. PK (user_id, id); user_id is the Firebase uid. Written only by the Vercel API proxy with the service-role key.';

-- --------------------------------------------------------------------------
-- analyses — one row per analysed game. 1:1 with games; deleting a game
-- deletes its analysis (ON DELETE CASCADE).
--   evals is a compact per-ply centipawn array from the mover's
--   perspective (SMALLINT[], NULL where unknown) — far cheaper than one
--   row per ply or a JSON blob per move, and enough to redraw the eval
--   curve without re-running Stockfish.
--   key_moments is a JSONB array of {ply, san, eval_before, eval_after,
--   label} — only the interesting plies, not every move.
--   No mistake/blunder breakdown stats are stored beyond the counts
--   the coach already computes (blunders, mistakes, missed_wins); the
--   UI shows only average blunders per game.
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.analyses (
  user_id        TEXT        NOT NULL,
  game_id        TEXT        NOT NULL,
  accuracy       NUMERIC,
  blunders       INT,
  mistakes       INT,
  missed_wins    INT,
  best_move_missed TEXT,
  key_moments    JSONB       NOT NULL DEFAULT '[]'::jsonb,
  evals          SMALLINT[],
  analysed_at    TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, game_id),
  FOREIGN KEY (user_id, game_id) REFERENCES public.games (user_id, id)
    ON DELETE CASCADE
);

ALTER TABLE public.analyses ADD COLUMN IF NOT EXISTS accuracy         NUMERIC;
ALTER TABLE public.analyses ADD COLUMN IF NOT EXISTS blunders         INT;
ALTER TABLE public.analyses ADD COLUMN IF NOT EXISTS mistakes         INT;
ALTER TABLE public.analyses ADD COLUMN IF NOT EXISTS missed_wins      INT;
ALTER TABLE public.analyses ADD COLUMN IF NOT EXISTS best_move_missed TEXT;
ALTER TABLE public.analyses ADD COLUMN IF NOT EXISTS key_moments      JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.analyses ADD COLUMN IF NOT EXISTS evals            SMALLINT[];
ALTER TABLE public.analyses ADD COLUMN IF NOT EXISTS analysed_at      TIMESTAMPTZ;
ALTER TABLE public.analyses ADD COLUMN IF NOT EXISTS created_at       TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE public.analyses ADD COLUMN IF NOT EXISTS updated_at       TIMESTAMPTZ NOT NULL DEFAULT now();

COMMENT ON TABLE public.analyses IS
  'One analysis row per game. PK (user_id, game_id), FK to games ON DELETE CASCADE. evals is a compact per-ply centipawn array from the mover''s perspective.';

-- --------------------------------------------------------------------------
-- aggregates — one row per user: the precomputed coach dashboard.
-- Recomputed server-side (or by the sync job) after new games/analyses
-- arrive; version is bumped on every recompute so clients can tell a
-- stale snapshot from a fresh one without comparing every field.
--   openings: per-line stats, e.g. [{eco, name, games, wins, losses,
--     draws, accuracy}] — capped by the writer, not by the schema.
--   top_leaks: at most 3 entries, e.g. [{label, games, impact}].
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.aggregates (
  user_id           TEXT        NOT NULL PRIMARY KEY,
  version           INT         NOT NULL DEFAULT 0,
  rating_current    INT,
  rating_trend      JSONB       NOT NULL DEFAULT '[]'::jsonb,
  aim_rating        INT,
  aim_horizon_weeks INT,
  openings          JSONB       NOT NULL DEFAULT '[]'::jsonb,
  top_leaks         JSONB       NOT NULL DEFAULT '[]'::jsonb,
  time_pressure     JSONB       NOT NULL DEFAULT '{}'::jsonb,
  missed_win_rate   NUMERIC,
  games_analysed    INT         NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.aggregates ADD COLUMN IF NOT EXISTS version           INT         NOT NULL DEFAULT 0;
ALTER TABLE public.aggregates ADD COLUMN IF NOT EXISTS rating_current    INT;
ALTER TABLE public.aggregates ADD COLUMN IF NOT EXISTS rating_trend      JSONB       NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.aggregates ADD COLUMN IF NOT EXISTS aim_rating        INT;
ALTER TABLE public.aggregates ADD COLUMN IF NOT EXISTS aim_horizon_weeks INT;
ALTER TABLE public.aggregates ADD COLUMN IF NOT EXISTS openings          JSONB       NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.aggregates ADD COLUMN IF NOT EXISTS top_leaks         JSONB       NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.aggregates ADD COLUMN IF NOT EXISTS time_pressure     JSONB       NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.aggregates ADD COLUMN IF NOT EXISTS missed_win_rate   NUMERIC;
ALTER TABLE public.aggregates ADD COLUMN IF NOT EXISTS games_analysed    INT         NOT NULL DEFAULT 0;
ALTER TABLE public.aggregates ADD COLUMN IF NOT EXISTS created_at        TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE public.aggregates ADD COLUMN IF NOT EXISTS updated_at        TIMESTAMPTZ NOT NULL DEFAULT now();

COMMENT ON TABLE public.aggregates IS
  'One precomputed dashboard row per user. version is bumped on every recompute; top_leaks holds at most 3 entries.';

-- --------------------------------------------------------------------------
-- player_profiles — one row per user: the compact (few-KB) coach profile
-- document the coach reads instead of scanning all games. Replaced
-- wholesale on each recompute (upsert), never appended to.
-- --------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.player_profiles (
  user_id    TEXT        NOT NULL PRIMARY KEY,
  profile    JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.player_profiles ADD COLUMN IF NOT EXISTS profile    JSONB       NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.player_profiles ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE public.player_profiles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now();

COMMENT ON TABLE public.player_profiles IS
  'One compact coach-profile JSONB document per user (few KB), replaced wholesale on each recompute.';

-- --------------------------------------------------------------------------
-- Indexes — the queries the app actually runs.
-- --------------------------------------------------------------------------
-- Coach history / dashboard lists: newest games first, per user.
CREATE INDEX IF NOT EXISTS games_user_played_at_idx
  ON public.games (user_id, played_at DESC);

-- Filter by time class (bullet / blitz / rapid / daily) per user.
CREATE INDEX IF NOT EXISTS games_user_time_class_idx
  ON public.games (user_id, time_class);

-- Delta sync: "what changed since my last sync watermark".
CREATE INDEX IF NOT EXISTS games_user_updated_at_idx
  ON public.games (user_id, updated_at);

-- NOTE: no separate index is created on analyses (user_id, game_id):
-- the analyses PRIMARY KEY already is exactly that index, so a second
-- one would only cost storage and write time.

-- --------------------------------------------------------------------------
-- updated_at triggers — stamp updated_at = now() on every UPDATE.
-- (created_at is set once by its DEFAULT and never touched.)
-- --------------------------------------------------------------------------
DROP TRIGGER IF EXISTS games_set_updated_at ON public.games;
CREATE TRIGGER games_set_updated_at
  BEFORE UPDATE ON public.games
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS analyses_set_updated_at ON public.analyses;
CREATE TRIGGER analyses_set_updated_at
  BEFORE UPDATE ON public.analyses
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS aggregates_set_updated_at ON public.aggregates;
CREATE TRIGGER aggregates_set_updated_at
  BEFORE UPDATE ON public.aggregates
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

DROP TRIGGER IF EXISTS player_profiles_set_updated_at ON public.player_profiles;
CREATE TRIGGER player_profiles_set_updated_at
  BEFORE UPDATE ON public.player_profiles
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- --------------------------------------------------------------------------
-- Row Level Security — deny-by-default. See the header comment.
-- RLS is ENABLED on every table and NO policies are created for the
-- anon or authenticated roles, so direct PostgREST access as either
-- role can read/write nothing. The service_role key (used only by the
-- Vercel API proxy) bypasses RLS. If a future change ever needs a
-- direct-from-browser path, that path must be designed with Firebase
-- token verification in the proxy — not by adding a permissive policy.
-- --------------------------------------------------------------------------
ALTER TABLE public.games           ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.analyses        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.aggregates      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.player_profiles ENABLE ROW LEVEL SECURITY;

-- Intentionally no CREATE POLICY statements below.
