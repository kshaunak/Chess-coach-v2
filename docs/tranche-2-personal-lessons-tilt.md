# Tranche 2 — Personal lessons + time & tilt coaching

## Personal lessons (`src/services/personalLessons.ts`, `src/components/PersonalLessonsPanel.tsx`)

- Lessons are built from flagged moves already in the app — no Gemini, no
  re-analysis, no hard-coded generic content. Moves are grouped by the
  thinking error behind them (`thinkingError`, with missed wins and time
  pressure as their own groups). A group becomes a lesson only when it has
  happened at least 3 times in the loaded games; at most 5 lessons, most
  frequent first, with up to 4 examples each (biggest eval drops, one per
  game where possible).
- Each lesson has a concept, a one-line rule to remember, 3–4 positions
  from the user's own games (Learn phase: "You played X, best was Y"), then
  a Test phase where the user must play the best move on the board. Passing
  all test positions completes the lesson. Completion is recorded once per
  lesson fingerprint in the training log (`recordTrainingActivity('lessons')`)
  and in localStorage, so a lesson whose examples change is not already
  marked done.
- Rendered in Train as a new "My lessons" mode, next to the generic Lessons
  mode. With no qualifying leak, the panel explains that more games need
  analysing first.

## Time & tilt (`src/services/tiltCoach.ts`, `src/components/TiltCoachPanel.tsx`)

- Thrown wins: games where the player reached a winning advantage
  (`hadWinningAdvantage`) and lost or drew, with the worst flagged move.
- Time-trouble losses: losses where the player was in a clock scramble or
  under time pressure. **Honest limit: the analysis records carry no
  termination reason, so "lost on time" cannot be determined.** The UI says
  "with very little time left", never "on time".
- Tilt streak: consecutive losses at the head of the game list (losses more
  than 3 hours apart break the session). Live tilt = 2+ losses with the
  latest within 24 hours. The panel then shows a "Take a break" nudge; the
  break is recorded in the training log (`recordTrainingActivity('breaks')`)
  and the nudge can be dismissed per streak.
- Pattern note: one plain-language line, grounded in the numbers — tilt
  first, then after-loss blunder rate vs overall, then thrown wins, then
  time trouble.

## Training log (Tranche 1 extension)

- `weeklyCheckIn.ts` gains a `breaks` count per day (`TrainingKind`
  `'breaks'`, `TrainingDayLog.breaks`, summed in `sumTrainingLog` and in
  `computeWeeklyCheckIn`). `CheckInTrained.breaksTaken` is shown in the
  weekly check-in panel when it is above zero, so lesson completions and
  breaks are both visible to the check-in.

## What this tranche does not do

- No new stats are displayed beyond games analysed + blunders per game.
  Lesson counts and tilt numbers are training content, not breakdown stats.
- No live browser play-test was possible; the builders were exercised with
  a synthetic-data smoke test and the full `tsc` + `vite build` checks.
