# Weekly coach check-in (Tranche 1)

The Plan tab opens with a weekly check-in: what the user trained, what
improved, what slipped, and what next week should focus on — plus a daily
training streak with a nudge after two missed days. It replaces the
human-coach accountability loop, not the stats: display stats stay as games
analysed + blunders per game only.

## How it is computed

All of it is pure computation in `src/services/weeklyCheckIn.ts` — no Gemini
call, no network. The week runs Monday–Sunday (local time).

- **Trained**: games played from archived game headers (`endTime` in the
  week window); games analysed and blunders/game from the loaded analyses;
  drills/puzzles/lessons/minutes from the training log; plan tasks done from
  the current weekly plan.
- **Improved**: average rating, win rate and blunders/game this week vs last
  week (from analysed games), plus leak items improving/worsening from the
  existing leak-decay summary.
- **Slipped**: unfinished plan tasks and Mon–yesterday days with no activity.
- **Next week**: first matching rule wins — unfinished tasks → worsening
  leak → rising blunders/game → 2+ missed days → improving leak → not
  enough data yet.
- **Empty/small samples**: with fewer than 2 games across the two weeks and
  no plan or training activity, the panel says so instead of inventing a
  trend. Blunders/game and win rate show "—" when a week has no analysed
  games.

## Training log and streak

Substantive training events are recorded in IndexedDB meta
(`training_log_v1`, one small record per day) by
`recordTrainingActivity(kind, minutes)`:

- completing a plan task (App `handleTogglePlanTask`, kind by task type)
- a puzzle attempt (App `handleUpdatePuzzleProgress`,
  `handleRecordLichessAttempt`)
- finishing a lesson (`InteractiveLessonsPanel`, once per lesson — replays
  do not count)

The log is also backed up as a small Firestore progress record
(`TrainingProgressKind 'training_log'`, via the existing
`pushTrainingProgressToCloud` / outbox path). It is not merged back on
pull yet — IndexedDB is the source of truth per device; that merge is a
known gap.

The streak is consecutive active days ending today (or yesterday, if today
is not active yet). An active day is a day with a training-log entry, a
game played, or a puzzle attempt — opening the app alone never extends it.
`needsNudge` is true when the last active day was 2+ days ago. The
pre-existing 7-day inactivity banner in PlanTab is untouched.

## Revised plan carry-over

`handleGeneratePlan` now applies `carryOverIncompleteTasks` (from
`coachLoop.ts`) to the generated plan before saving it, so unfinished
tasks really do land in next week's plan (emptiest fitting day, 15–45 min
band kept) instead of relying on the generator to remember them.

## Known gaps

- Blunder / win-rate math covers the loaded analyses only (same page limit
  as the rest of the app), while games played covers the full archive.
- Endgame drills and bot games are not recorded in the training log yet
  (their progress lives in localStorage without dates).
- The training log is pushed to Firestore but not merged back on pull, so
  a second device starts its log from scratch.
- No live browser play-test of the check-in; verified by `tsc` + `vite
  build` only.
