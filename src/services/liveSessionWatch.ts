/**
 * liveSessionWatch.ts — Live session watch.
 *
 * Watches the session the user is playing right now (their recent games
 * as they come in) and gives honest, in-the-moment guidance: are they
 * rushing, are they in time trouble, and should they stop.
 *
 * Built on what already exists instead of duplicating it:
 * - `detectLiveSessionTilt` (tiltCoach.ts) for the live loss streak, with
 *   its 3-hour session-gap rule.
 * - `RUSHED_TIME_SEC` (timeManagementCoach.ts) for what counts as a
 *   rushed move (< 5s with plenty of clock left).
 *
 * Honesty rules, enforced by the shape of the data:
 * - Rushing and time trouble come from the per-game clock aggregates
 *   (`impulseMoves`, `scrambleMoves`, `timePressureMoves`) on analysed
 *   games. Games without those aggregates have no clock data, so they are
 *   counted as "no clock data" and excluded from the averages — never
 *   treated as zero rushing.
 * - The archive stores no per-game-index pattern (nothing about game 3
 *   of a session being worse than game 1), so this module never claims
 *   one. It shows this session's blunders per game as a plain description
 *   of today, labelled as such.
 * - Stop/slow-down advice is general coaching advice and is labelled
 *   that way in the panel — it is not presented as a personal stat.
 * - Session length is shown as the span between the first and last
 *   game's end times, not as total playing time: the data has end times
 *   only, so a true duration cannot be computed.
 */
import type { GameAnalysisResult } from '../types/chess.ts';
import { detectLiveSessionTilt } from './tiltCoach.ts';
import { RUSHED_TIME_SEC } from './timeManagementCoach.ts';

/** Games more than this apart belong to different sessions. */
export const SESSION_GAP_MS = 3 * 60 * 60 * 1000;
/** A session counts as "current" when its last game ended within this. */
const SESSION_RECENT_MS = 24 * 60 * 60 * 1000;
/** Rushing when the session averages at least this many rushed moves per game (clock data only). */
export const RUSHING_AVG_THRESHOLD = 2;
/** Rushing when any single game has at least this many rushed moves. */
export const RUSHING_SINGLE_GAME_THRESHOLD = 5;
/** Stop advice at this many consecutive losses in the session. */
export const STOP_LOSS_STREAK = 3;

export interface SessionGameSummary {
  gameId: string;
  opponent: string;
  date: string;
  timeClass: string;
  result: 'win' | 'loss' | 'draw';
  blunders: number;
  mistakes: number;
  /** Null when the game carries no clock aggregates (no clock data). */
  impulseMoves: number | null;
  scrambleMoves: number;
  timePressureMoves: number;
  hasClockData: boolean;
}

export interface PlaySession {
  /** Oldest first. */
  games: SessionGameSummary[];
  startedAtMs: number;
  endedAtMs: number;
  /** True when this is the latest session and it ended recently. */
  isCurrent: boolean;
}

export type SessionVerdict = 'keep-playing' | 'slow-down' | 'stop';

export interface LiveSessionWatch {
  /** Null when there is no current session (no games in the last 24h). */
  session: PlaySession | null;
  verdict: SessionVerdict;
  /** Reasons for the verdict, each grounded in this session's numbers. */
  reasons: string[];
  wins: number;
  losses: number;
  draws: number;
  consecutiveLosses: number;
  rushing: {
    /** Games in the session that carry clock data. */
    clockGames: number;
    totalImpulseMoves: number;
    /** Null when no game in the session has clock data. */
    avgImpulsePerGame: number | null;
    worstGame: { opponent: string; impulseMoves: number } | null;
    flagged: boolean;
  };
  timeTrouble: {
    totalScrambleMoves: number;
    gamesWithScramble: number;
    totalTimePressureMoves: number;
    flagged: boolean;
  };
  /** Blunders per game in session order — a description of today, not a pattern. */
  blundersPerGame: number[];
  /** True when at least one session game lacks clock data. */
  hasMissingClockData: boolean;
  /** General coaching advice, labelled as such by the panel — not a personal stat. */
  advice: string | null;
}

export function summarizeSessionGame(g: GameAnalysisResult): SessionGameSummary {
  const blunders = g.flaggedMoves.filter((m) => m.classification === 'blunder').length;
  const mistakes = g.flaggedMoves.filter((m) => m.classification === 'mistake').length;
  const hasClockData = typeof g.impulseMoves === 'number';
  return {
    gameId: g.gameId,
    opponent: g.opponent,
    date: g.date,
    timeClass: g.timeClass,
    result: g.result,
    blunders,
    mistakes,
    impulseMoves: hasClockData ? (g.impulseMoves as number) : null,
    scrambleMoves: g.scrambleMoves ?? 0,
    timePressureMoves: g.timePressureMoves ?? 0,
    hasClockData,
  };
}

/**
 * Groups games into sessions: consecutive games (by end time) more than
 * 3 hours apart start a new session. Only the latest session can be
 * current, and only when its last game ended within the last 24 hours.
 */
export function groupPlaySessions(
  games: GameAnalysisResult[],
  now = Date.now(),
): PlaySession[] {
  const sorted = [...games]
    .filter((g) => typeof g.endTime === 'number' && g.endTime > 0)
    .sort((a, b) => a.endTime - b.endTime);
  const sessions: PlaySession[] = [];
  for (const g of sorted) {
    const endMs = g.endTime * 1000;
    const current = sessions[sessions.length - 1];
    if (current && endMs - current.endedAtMs <= SESSION_GAP_MS) {
      current.games.push(summarizeSessionGame(g));
      current.endedAtMs = endMs;
    } else {
      sessions.push({
        games: [summarizeSessionGame(g)],
        startedAtMs: endMs,
        endedAtMs: endMs,
        isCurrent: false,
      });
    }
  }
  const latest = sessions[sessions.length - 1];
  if (latest && now - latest.endedAtMs <= SESSION_RECENT_MS) {
    latest.isCurrent = true;
  }
  return sessions;
}

export function buildLiveSessionWatch(
  games: GameAnalysisResult[],
  now = Date.now(),
): LiveSessionWatch {
  const sessions = groupPlaySessions(games, now);
  const session = sessions.find((s) => s.isCurrent) ?? null;
  const live = detectLiveSessionTilt(games, now);

  if (!session) {
    return {
      session: null,
      verdict: 'keep-playing',
      reasons: [],
      wins: 0,
      losses: 0,
      draws: 0,
      consecutiveLosses: live.consecutiveLosses,
      rushing: {
        clockGames: 0,
        totalImpulseMoves: 0,
        avgImpulsePerGame: null,
        worstGame: null,
        flagged: false,
      },
      timeTrouble: {
        totalScrambleMoves: 0,
        gamesWithScramble: 0,
        totalTimePressureMoves: 0,
        flagged: false,
      },
      blundersPerGame: [],
      hasMissingClockData: false,
      advice: null,
    };
  }

  const wins = session.games.filter((g) => g.result === 'win').length;
  const losses = session.games.filter((g) => g.result === 'loss').length;
  const draws = session.games.filter((g) => g.result === 'draw').length;

  const clockGames = session.games.filter((g) => g.hasClockData);
  const totalImpulseMoves = clockGames.reduce((sum, g) => sum + (g.impulseMoves ?? 0), 0);
  const avgImpulsePerGame =
    clockGames.length > 0 ? totalImpulseMoves / clockGames.length : null;
  let worstGame: { opponent: string; impulseMoves: number } | null = null;
  for (const g of clockGames) {
    const n = g.impulseMoves ?? 0;
    if (n > 0 && (worstGame === null || n > worstGame.impulseMoves)) {
      worstGame = { opponent: g.opponent, impulseMoves: n };
    }
  }
  const rushingFlagged =
    (avgImpulsePerGame !== null && avgImpulsePerGame >= RUSHING_AVG_THRESHOLD) ||
    (worstGame !== null && worstGame.impulseMoves >= RUSHING_SINGLE_GAME_THRESHOLD);

  const totalScrambleMoves = session.games.reduce((sum, g) => sum + g.scrambleMoves, 0);
  const gamesWithScramble = session.games.filter((g) => g.scrambleMoves >= 1).length;
  const totalTimePressureMoves = session.games.reduce(
    (sum, g) => sum + g.timePressureMoves,
    0,
  );
  const timeTroubleFlagged = gamesWithScramble >= 1;

  const blundersPerGame = session.games.map((g) => g.blunders);
  const hasMissingClockData = session.games.some((g) => !g.hasClockData);

  const reasons: string[] = [];
  let verdict: SessionVerdict = 'keep-playing';
  let advice: string | null = null;

  if (live.consecutiveLosses >= STOP_LOSS_STREAK) {
    verdict = 'stop';
    reasons.push(`${live.consecutiveLosses} losses in a row in this session.`);
  } else if (live.consecutiveLosses === 2) {
    verdict = 'slow-down';
    reasons.push('2 losses in a row in this session.');
  }
  if (rushingFlagged) {
    verdict = verdict === 'stop' ? 'stop' : 'slow-down';
    if (avgImpulsePerGame !== null && avgImpulsePerGame >= RUSHING_AVG_THRESHOLD) {
      reasons.push(
        `Rushing: ${avgImpulsePerGame.toFixed(1)} moves under ${RUSHED_TIME_SEC}s per game on average (with plenty of clock left).`,
      );
    }
    if (worstGame !== null && worstGame.impulseMoves >= RUSHING_SINGLE_GAME_THRESHOLD) {
      reasons.push(
        `One game vs ${worstGame.opponent} had ${worstGame.impulseMoves} rushed moves.`,
      );
    }
  }
  if (timeTroubleFlagged) {
    verdict = verdict === 'stop' ? 'stop' : 'slow-down';
    reasons.push(
      `${gamesWithScramble} ${gamesWithScramble === 1 ? 'game' : 'games'} ended with very little time left on the clock.`,
    );
  }
  if (verdict === 'stop') {
    advice =
      'General advice, not a personal stat: after three straight losses most players keep playing and play worse. Stop for today — the games will still be there tomorrow.';
  } else if (verdict === 'slow-down') {
    advice =
      'General advice, not a personal stat: slow down on the obvious moves and bank time early — the fix for time trouble happens in the opening, not in the scramble.';
  }

  return {
    session,
    verdict,
    reasons,
    wins,
    losses,
    draws,
    consecutiveLosses: live.consecutiveLosses,
    rushing: {
      clockGames: clockGames.length,
      totalImpulseMoves,
      avgImpulsePerGame,
      worstGame,
      flagged: rushingFlagged,
    },
    timeTrouble: {
      totalScrambleMoves,
      gamesWithScramble,
      totalTimePressureMoves,
      flagged: timeTroubleFlagged,
    },
    blundersPerGame,
    hasMissingClockData,
    advice,
  };
}
