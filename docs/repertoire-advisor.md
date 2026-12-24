# Repertoire advisor — integration notes (slice 6)

Status: **built, not wired in.** `src/services/repertoireAdvisor.ts` and
`src/components/RepertoireAdvisorPanel.tsx` are new files only. Nothing in
`OpeningsTab`, `App.tsx`, `openingsService.ts`, or `profileService.ts` was
changed by this slice. A later pass does the wiring below (estimated: one
small edit in `OpeningsTab.tsx`).

## What was built

- `src/services/repertoireAdvisor.ts` — pure functions, no network / DB /
  re-analysis. Input is already-aggregated per-line stats; output is a
  decision per colour (White / Black): recommended line(s) to learn or
  keep, lines to drop with a replacement phrased
  "Play X instead of Y, because …", one drill and one next step per line.
  Small samples return `not-enough-data` with generic solid
  recommendations and say so — history is never invented.
- `src/components/RepertoireAdvisorPanel.tsx` — renders that output: per
  colour, recommended line, the "Play X instead of Y" sentence, evidence
  (score %, blunder rate, eval after move 10), drill and next step. No
  new table of historical stats; history is evidence, not the display.

## Integration steps (later pass)

### 1. Where to render

`src/components/OpeningsTab.tsx`, inside the `OpeningsTab` component.
Suggested placement: at the top of the `openingsView === 'stats'` branch
(above the "Openings performance" table), or as a fourth view alongside
`'trainer' | 'stats' | 'scout'` — e.g. a "What to play" tab. Do **not**
put it in the trainer view: the trainer quizzes lines already played;
this panel decides which lines to play.

`OpeningsTab` already receives everything needed:

```tsx
// src/App.tsx:3370 (already wired)
<OpeningsTab games={gameResults} archivedGames={archivedGamesList} />
```

### 2. Props the panel needs

```tsx
import { RepertoireAdvisorPanel } from './RepertoireAdvisorPanel.tsx';
import {
  lineStatFromOpeningRow,
  type ColourOpeningInput,
} from '../services/repertoireAdvisor.ts';

// Inside OpeningsTab — `stats` is already computed there (line ~88):
//   const stats = useMemo(() => computeOpeningStats(games, archivedGames), [archivedGames, games]);

const white: ColourOpeningInput = {
  colour: 'white',
  lines: stats
    .filter((s) => s.color === 'white')
    .map((s) => lineStatFromOpeningRow(s)),
};
const black: ColourOpeningInput = {
  colour: 'black',
  lines: stats
    .filter((s) => s.color === 'black')
    .map((s) => lineStatFromOpeningRow(s)),
};

// Render (in the stats branch):
<RepertoireAdvisorPanel white={white} black={black} context={context} />
```

The panel computes the advice itself with `useMemo` (`adviseRepertoire`),
so `OpeningsTab` does not need to call the advisor directly.

### 3. What `context` is (optional)

```ts
context?: { dominantTimeClass?: string; prefersSharp?: boolean }
```

- `dominantTimeClass`: the time class with the most games
  (`profile.byTimeClass` from `profileService.ts` — sort by `games`,
  take the first `timeClass`, e.g. `'rapid'`). Only pass it if
  `OpeningsTab` already has profile analytics to hand; otherwise omit
  it — the advisor defaults to solid, low-theory lines and says so.
- `prefersSharp`: **do not pass this yet.** There is no evidence source
  for it today. Only set it when a caller has real evidence (e.g. profile
  analytics showing sharp lines outperforming). Default (`undefined`) is
  treated as "no evidence — recommend solid".

### 4. What slice 4's score % fix changes

Slice 4 owns `src/services/openingsService.ts` and is changing its
`winRate` (wins/games, draws ignored) to score %
`(wins + 0.5 * draws) / games * 100`.

- **This slice already uses score % everywhere.** `OpeningLineStat.scorePct`
  is defined as score %, `scorePctFromResults()` implements the formula,
  and the panel labels it "Score % = (wins + ½ draws) / games".
- `lineStatFromOpeningRow()` accepts a row with a `scorePct` field and
  uses it verbatim. If slice 4 names the field differently (e.g. adds
  `scorePct` to `OpeningStatRow`, or renames `winRate`), the integration
  pass only has to adjust that one adapter call — the advisor and panel
  do not change.
- **Do not pass `row.winRate` as `scorePct`.** The adapter deliberately
  has no `winRate` parameter; if `scorePct` is absent it derives score %
  from `wins`/`draws`/`games`, never from win-rate.
- The old "≤35% win rate" flag in `OpeningsTab`'s table copy is a
  separate display concern and is untouched by this slice.

### 5. Blunder rate — the one missing input

`openingsService.computeOpeningStats()` currently returns **no per-line
blunder rate** (only wins/draws/losses and eval after move 10). The
advisor therefore treats `blunderRatePct` as optional:

- `OpeningLineStat.blunderRatePct?: number | null` — `null`/omitted =
  unknown, never 0. A line is never judged on a blunder rate that was
  not supplied, and the panel renders "—" for it.
- To supply it, a later pass (slice 4 or a follow-up) needs to compute,
  per opening bucket in `computeOpeningStats()`, the share of games in
  that line with at least one opening blunder (flagged move with
  `classification === 'blunder'` and `moveNumber <= 12`), and add it to
  `OpeningStatRow` as `blunderRatePct: number | null`. Then
  `lineStatFromOpeningRow()` picks it up automatically — no advisor
  change needed.
- Until then, drops are decided on score % and eval after move 10 only,
  which the advisor's thresholds already handle.

### 6. Thresholds (kept consistent with existing code)

| Rule | Threshold | Source |
| --- | --- | --- |
| Line judged at all | ≥ 3 games | `openingsService` flagging |
| Colour advice is evidence-based | ≥ 5 games per colour | new (`MIN_GAMES_PER_COLOUR`) |
| Losing line (drop candidate) | score % ≤ 40, or avg eval @10 ≤ −1.00, or blunder rate ≥ 30% with score % < 50 | new; eval threshold matches `openingsService` |
| Keeper line | score % ≥ 50, eval @10 > −1.00, blunder rate < 30% (when known) | new |

## What this slice deliberately did NOT do

- No edits to `src/services/openingsService.ts`, `src/App.tsx`,
  `src/services/profileService.ts`, or `src/services/coachExplanation.ts`
  (shared / owned by other slices).
- No re-analysis of games (no 8,500-game pass); the advisor consumes
  only already-aggregated stats.
- No push to GitHub, no deploy, no credential handling.
- No total mistake/blunder counts in the advisor output — blunder
  *rate* per line only, as evidence; average blunders per game remains
  the headline stat elsewhere (profileService).
