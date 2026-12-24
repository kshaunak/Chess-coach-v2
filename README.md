# Chess Coach

Personal chess coach built with React, Vite, TypeScript, Tailwind CSS, Stockfish 19 Lite single-threaded WASM, `chess.js`, `react-chessboard`, `recharts`, and IndexedDB. Uses the Gemini API strictly through server-side endpoints (`/api/explain` and `/api/coach`) configured via `src/config.ts` (`MODEL = "gemini-helium"`, `THINKING_LEVEL = "low"`).

## Implemented Features

- **Review & Explanations (Phase 1)**
  - Fetches recent games from the Chess.com public API (latest 2 monthly archives) with explicit CORS/network error messages.
  - Analyzes only your moves at depth 12 using single-threaded Stockfish 19 Lite WASM in a Web Worker (mate clamped to ±1000 cp; ignores positions worse than −800 cp).
  - Classifies mistakes (150–299 cp) and blunders (300+ cp), stores eval before/after in pawns from your perspective, first 4 PV moves in SAN, game phase (opening/middlegame/endgame), and clock timing parsed from PGN `%clk` tags.
  - Interactive board with arrows for played vs. best move, before/after toggle, board flip, keyboard navigation, and "Explain this" button cached by `gameId + ply` with strict JSON validation and 1 retry.
- **Thought Capture (Phase 2)**
  - Prompts "What were you thinking when you played this move?" (with Skip/Save) before explaining.
  - When answered, includes your thought in the Gemini call and stores `thinking_error` and one-sentence reasoning feedback.
- **Tagging & Weakness Profile (Phase 3)**
  - "Tag all mistakes" button batches untagged mistakes (8 per call) via Gemini and skips already-tagged moves.
  - Profile tab with Recharts bar charts (theme, phase, color, thinking error), time pressure stats (<10% clock remaining or <3s spent), top 3 leaks computed by the app, and "Generate coach summary" button.
- **Train (Phase 4)**
  - Own blunders as interactive puzzles with Stockfish depth-12 tolerance check (within 50 cp of best) and 5-box spaced repetition (1, 3, 7, 14, 30 days) with "Due today" queue and stored lesson display.
  - Lichess puzzles by weak theme mapped to Lichess angles (`hangingPiece`, rotating `fork`/`pin`/`skewer`/`discoveredAttack`, `backRankMate`, `endgame`, `opening`, `exposedKing`), PGN replay alignment check (±1 ply safety), opponent auto-reply, per-theme success rate tracking, and CORS/network error handling.
- **Progress & Weekly Plan (Phase 5)**
  - Saves progress snapshots (date, games, mistakes/blunders per game, theme counts, and Chess.com ratings from `/pub/player/{username}/stats`) after each analysis run and plots trend lines in Profile.
  - Plan tab with "Generate this week's plan" checklist (persisted completion state, Train tab links), "Weekly review" comparison narrated by Gemini, and a 7-day inactivity reminder banner.
- **Openings (Phase 6)**
  - Per-opening and color stats table (games, W/D/L, average eval after move 10, weak opening flagging).
  - Out-of-book check via `explorer.lichess.ovh` (<100 games = out of book) with automatic fallback to the first move in the first 12 where eval dropped 100+ cp.
  - First 6 plies repertoire tree for White and Black.
- **Coach Chat & Settings (Phase 7)**
  - Coach tab grounded in profile, trend, current plan, and 5 most recent explained mistakes; persists last 10 messages with suggested prompt chips.
  - Position questions (paste a FEN or click "Ask about this position" on the board) run Stockfish depth 14 MultiPV 3 before sending lines/evals to Gemini.
  - Settings tab with username, game count, Export data (JSON), Import data, and Clear data.
- **Global Rules**
  - Single shared Gemini request queue (1 call at a time, ≥2 seconds apart, 429 backoff with clear message, persisted daily call counter).
  - All data persisted locally in IndexedDB (`chess_coach_db`) with automatic one-time migration from Stage 1/2 `localStorage` cache.
  - Vercel-compatible serverless functions in `api/explain.ts` and `api/coach.ts` reading `process.env.GEMINI_API_KEY`.

## Not Implemented

- Multi-device cloud sync or user accounts (all data is local to IndexedDB in your browser; use Export/Import JSON in Settings to move backups).
- Automated background Stockfish evaluation of historical games already cached before Phase 6 without `openingMoves` / `evalAfterMove10Cp` (re-analyze after clearing data if you want full clock/opening fields on older cached games).
- Multi-threaded Stockfish (intentionally excluded to avoid COOP/COEP header requirements).
