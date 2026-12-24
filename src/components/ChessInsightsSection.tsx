import { useMemo } from 'react';
import type { GameAnalysisResult } from '../types/chess.ts';

interface ChessInsightsSectionProps {
  games: GameAnalysisResult[];
}

const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

interface BucketStats {
  label: string;
  games: number;
  wins: number;
  draws: number;
  losses: number;
  blunders: number;
  winRate: number;
  blundersPerGame: number;
}

function finalizeBucket(
  label: string,
  acc: { games: number; wins: number; draws: number; losses: number; blunders: number },
): BucketStats {
  return {
    label,
    games: acc.games,
    wins: acc.wins,
    draws: acc.draws,
    losses: acc.losses,
    blunders: acc.blunders,
    winRate: acc.games > 0 ? Math.round((acc.wins / acc.games) * 100) : 0,
    blundersPerGame: acc.games > 0 ? Number((acc.blunders / acc.games).toFixed(2)) : 0,
  };
}

function toDayKey(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function ChessInsightsSection({ games }: ChessInsightsSectionProps) {
  const insights = useMemo(() => {
    if (games.length === 0) return null;

    const empty = () => ({ games: 0, wins: 0, draws: 0, losses: 0, blunders: 0 });
    const white = empty();
    const black = empty();
    const timeOfDay = [
      { label: 'Morning', ...empty() },
      { label: 'Afternoon', ...empty() },
      { label: 'Evening', ...empty() },
      { label: 'Late night', ...empty() },
    ];
    const byDay = DAY_LABELS.map((label) => ({ label, ...empty() }));
    const oppBracket = [
      { label: 'Lower rated', ...empty() },
      { label: 'Similar (±100)', ...empty() },
      { label: 'Higher rated', ...empty() },
    ];

    let totalWins = 0;
    let totalDraws = 0;
    let totalLosses = 0;
    let totalImpulseBlunders = 0;
    let totalScrambleBlunders = 0;
    let totalFlaggedBlunders = 0;
    const activeDayKeys = new Set<string>();

    for (const g of games) {
      const blunders = g.flaggedMoves.filter((m) => m.classification === 'blunder').length;
      if (g.result === 'win') totalWins += 1;
      else if (g.result === 'draw') totalDraws += 1;
      else totalLosses += 1;

      const colorBucket = g.playerColor === 'white' ? white : black;
      colorBucket.games += 1;
      colorBucket.blunders += blunders;
      if (g.result === 'win') colorBucket.wins += 1;
      else if (g.result === 'draw') colorBucket.draws += 1;
      else colorBucket.losses += 1;

      const date = new Date(g.endTime * 1000);
      activeDayKeys.add(toDayKey(g.endTime));
      const hour = date.getHours();
      const todIdx = hour >= 5 && hour < 12 ? 0 : hour >= 12 && hour < 17 ? 1 : hour >= 17 && hour < 22 ? 2 : 3;
      timeOfDay[todIdx].games += 1;
      timeOfDay[todIdx].blunders += blunders;
      if (g.result === 'win') timeOfDay[todIdx].wins += 1;
      else if (g.result === 'draw') timeOfDay[todIdx].draws += 1;
      else timeOfDay[todIdx].losses += 1;

      const dow = date.getDay();
      byDay[dow].games += 1;
      byDay[dow].blunders += blunders;
      if (g.result === 'win') byDay[dow].wins += 1;
      else if (g.result === 'draw') byDay[dow].draws += 1;
      else byDay[dow].losses += 1;

      const ratingDiff = g.opponentRating - g.playerRating;
      const brIdx = ratingDiff < -100 ? 0 : ratingDiff > 100 ? 2 : 1;
      oppBracket[brIdx].games += 1;
      oppBracket[brIdx].blunders += blunders;
      if (g.result === 'win') oppBracket[brIdx].wins += 1;
      else if (g.result === 'draw') oppBracket[brIdx].draws += 1;
      else oppBracket[brIdx].losses += 1;

      for (const m of g.flaggedMoves) {
        if (m.classification !== 'blunder') continue;
        totalFlaggedBlunders += 1;
        if (m.isImpulseMove) totalImpulseBlunders += 1;
        if (m.isClockScramble) totalScrambleBlunders += 1;
      }
    }

    // Active-day streaks
    const sortedDays = Array.from(activeDayKeys).sort();
    let longestStreak = 0;
    let run = 0;
    for (let i = 0; i < sortedDays.length; i++) {
      if (i === 0) {
        run = 1;
      } else {
        const prev = new Date(`${sortedDays[i - 1]}T00:00:00`).getTime();
        const curr = new Date(`${sortedDays[i]}T00:00:00`).getTime();
        const diffDays = Math.round((curr - prev) / 86400000);
        run = diffDays === 1 ? run + 1 : 1;
      }
      if (run > longestStreak) longestStreak = run;
    }

    const whiteStats = finalizeBucket('White', white);
    const blackStats = finalizeBucket('Black', black);
    const todStats = timeOfDay.map((b) => finalizeBucket(b.label, b)).filter((b) => b.games > 0);
    const dowStats = byDay.map((b) => finalizeBucket(b.label, b));
    const oppStats = oppBracket.map((b) => finalizeBucket(b.label, b)).filter((b) => b.games > 0);

    // Deterministic plain-language takeaways grounded strictly in computed stats
    const takeaways: string[] = [];
    if (whiteStats.games >= 3 && blackStats.games >= 3) {
      const diff = whiteStats.winRate - blackStats.winRate;
      if (Math.abs(diff) >= 8) {
        const stronger = diff > 0 ? whiteStats : blackStats;
        const weaker = diff > 0 ? blackStats : whiteStats;
        takeaways.push(
          `Stronger as ${stronger.label}: ${stronger.winRate}% wins vs ${weaker.winRate}% as ${weaker.label}.`,
        );
      }
    }

    const todWithEnough = todStats.filter((b) => b.games >= 3);
    if (todWithEnough.length >= 2) {
      const worstTod = [...todWithEnough].sort((a, b) => b.blundersPerGame - a.blundersPerGame)[0];
      const bestTod = [...todWithEnough].sort((a, b) => a.blundersPerGame - b.blundersPerGame)[0];
      if (worstTod.label !== bestTod.label && worstTod.blundersPerGame - bestTod.blundersPerGame >= 0.4) {
        takeaways.push(
          `Peak focus in ${bestTod.label} (${bestTod.blundersPerGame} blunders/game) vs ${worstTod.label} (${worstTod.blundersPerGame} blunders/game).`,
        );
      }
    }

    if (totalFlaggedBlunders >= 5) {
      const impulsePct = Math.round((totalImpulseBlunders / totalFlaggedBlunders) * 100);
      const scramblePct = Math.round((totalScrambleBlunders / totalFlaggedBlunders) * 100);
      if (impulsePct >= 25) {
        takeaways.push(
          `${impulsePct}% of your blunders were rushed (<5s) while you still had plenty of time on the clock.`,
        );
      } else if (scramblePct >= 25) {
        takeaways.push(
          `${scramblePct}% of your blunders happened in time trouble (<10% clock remaining).`,
        );
      }
    }

    return {
      totalGames: games.length,
      totalWins,
      totalDraws,
      totalLosses,
      overallWinRate: Math.round((totalWins / games.length) * 100),
      activeDays: sortedDays.length,
      longestStreak,
      whiteStats,
      blackStats,
      todStats,
      dowStats,
      oppStats,
      takeaways,
    };
  }, [games]);

  if (!insights || insights.takeaways.length === 0) return null;

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-1">
      <h3 className="text-sm font-semibold text-[#14171A]">What to fix next</h3>
      {insights.takeaways.map((line, idx) => (
        <p key={idx} className="text-xs leading-relaxed text-[#374151]">
          {line}
        </p>
      ))}
    </section>
  );
}
