import { useState } from 'react';
import { AlertCircle, Loader2, Search } from 'lucide-react';
import {
  fetchChessComPlayerStats,
  fetchRecentChessComGames,
} from '../services/chessComApi.ts';
import type { ChessComRawGame } from '../types/chess.ts';

interface OpeningBucket {
  name: string;
  games: number;
  wins: number;
  draws: number;
  losses: number;
  winRate: number;
}

interface ScoutReport {
  username: string;
  totalGames: number;
  ratings: { rapid?: number; blitz?: number; bullet?: number };
  white: { games: number; wins: number; draws: number; losses: number; winRate: number };
  black: { games: number; wins: number; draws: number; losses: number; winRate: number };
  topWhiteOpenings: OpeningBucket[];
  topBlackOpenings: OpeningBucket[];
  weakOpenings: Array<OpeningBucket & { color: 'White' | 'Black' }>;
  /** Openings where the opponent scores worst (3+ games). Results only — NOT engine-checked. */
  blunderProneLines: Array<OpeningBucket & { color: 'White' | 'Black' }>;
  /** Lost games that ended fastest, by full moves played. */
  fastestLosses: Array<{ opening: string; color: 'White' | 'Black'; moves: number; timeClass: string }>;
  timeClassStats: Array<{ timeClass: string; games: number; winRate: number }>;
  /** 30-second brief: what to play against them. Empty when there is nothing solid to say. */
  brief: string[];
  /** Fewer than 10 games in the sample — the brief is a rough sketch, not a read. */
  thinData: boolean;
}

/** Count full moves in a PGN movetext (number of "1." tokens), ignoring header tags. */
function countFullMoves(pgn: string): number {
  const movetext = pgn.replace(/^\[.*\]$/gm, '');
  const matches = movetext.match(/\b\d+\./g);
  return matches ? matches.length : 0;
}

function buildBrief(args: {
  weakWhite: OpeningBucket[];
  weakBlack: OpeningBucket[];
  bestWhite: OpeningBucket | null;
  bestBlack: OpeningBucket | null;
  weakestTimeClass: { timeClass: string; games: number; winRate: number } | null;
  thinData: boolean;
  totalGames: number;
}): string[] {
  const lines: string[] = [];
  if (args.thinData) {
    lines.push(
      `Only ${args.totalGames} games in this sample — treat this as a rough sketch, not a read.`,
    );
  }
  // Their weak lines as Black are lines you can steer toward as White, and vice versa.
  const steerWhite = args.weakBlack[0];
  if (steerWhite) {
    lines.push(
      `As White, steer toward the ${steerWhite.name} — they score ${steerWhite.winRate}% as Black there (${steerWhite.games} games).`,
    );
  }
  const steerBlack = args.weakWhite[0];
  if (steerBlack) {
    lines.push(
      `As Black, steer toward the ${steerBlack.name} — they score ${steerBlack.winRate}% as White there (${steerBlack.games} games).`,
    );
  }
  const avoid = [args.bestWhite, args.bestBlack]
    .filter((b): b is OpeningBucket => b !== null)
    .sort((a, b) => b.winRate - a.winRate)[0];
  if (avoid && avoid.winRate >= 60) {
    lines.push(
      `Avoid letting them into the ${avoid.name} — they score ${avoid.winRate}% there (${avoid.games} games).`,
    );
  }
  if (args.weakestTimeClass && args.weakestTimeClass.winRate <= 45) {
    lines.push(
      `They are weakest at ${args.weakestTimeClass.timeClass} (${args.weakestTimeClass.winRate}% over ${args.weakestTimeClass.games} games) — prefer that time control if you get the choice.`,
    );
  }
  if (lines.length === 0 || (args.thinData && lines.length === 1)) {
    lines.push('No clear weak line in this sample — play your main lines and watch the clock.');
  }
  return lines;
}

function parseOpeningFromPgn(game: ChessComRawGame): string {
  const pgn = game.pgn ?? '';
  const urlMatch = pgn.match(/\[ECOUrl\s+"[^"]*\/openings\/([^"]+)"\]/i);
  if (urlMatch?.[1]) {
    return decodeURIComponent(urlMatch[1])
      .replace(/[-_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .slice(0, 4)
      .join(' ');
  }
  const ecoMatch = pgn.match(/\[ECO\s+"([^"]+)"\]/i);
  if (ecoMatch?.[1]) return `ECO ${ecoMatch[1]}`;
  return game.eco ? game.eco.split('/').pop()?.replace(/-/g, ' ') ?? 'Unknown' : 'Unknown opening';
}

function resultForSide(rawResult: string): 'win' | 'draw' | 'loss' {
  if (rawResult === 'win') return 'win';
  if (
    rawResult === 'agreed' ||
    rawResult === 'repetition' ||
    rawResult === 'stalemate' ||
    rawResult === 'insufficient' ||
    rawResult === '50move' ||
    rawResult === 'timevsinsufficient'
  ) {
    return 'draw';
  }
  return 'loss';
}

function buildReport(
  username: string,
  games: ChessComRawGame[],
  ratings: { rapid?: number; blitz?: number; bullet?: number },
): ScoutReport {
  const lower = username.trim().toLowerCase();
  const whiteAcc = { games: 0, wins: 0, draws: 0, losses: 0 };
  const blackAcc = { games: 0, wins: 0, draws: 0, losses: 0 };
  const whiteMap = new Map<string, { games: number; wins: number; draws: number; losses: number }>();
  const blackMap = new Map<string, { games: number; wins: number; draws: number; losses: number }>();
  const timeClassMap = new Map<string, { games: number; wins: number }>();
  const losses: Array<{ opening: string; color: 'White' | 'Black'; moves: number; timeClass: string }> = [];

  for (const g of games) {
    const isWhite = g.white.username.toLowerCase() === lower;
    const outcome = resultForSide(isWhite ? g.white.result : g.black.result);
    const sideAcc = isWhite ? whiteAcc : blackAcc;
    sideAcc.games += 1;
    if (outcome === 'win') sideAcc.wins += 1;
    else if (outcome === 'draw') sideAcc.draws += 1;
    else sideAcc.losses += 1;

    const opName = parseOpeningFromPgn(g);
    const map = isWhite ? whiteMap : blackMap;
    const entry = map.get(opName) ?? { games: 0, wins: 0, draws: 0, losses: 0 };
    entry.games += 1;
    if (outcome === 'win') entry.wins += 1;
    else if (outcome === 'draw') entry.draws += 1;
    else entry.losses += 1;
    map.set(opName, entry);

    const tc = g.time_class ?? 'unknown';
    const tcEntry = timeClassMap.get(tc) ?? { games: 0, wins: 0 };
    tcEntry.games += 1;
    if (outcome === 'win') tcEntry.wins += 1;
    timeClassMap.set(tc, tcEntry);

    if (outcome === 'loss') {
      losses.push({
        opening: opName,
        color: isWhite ? 'White' : 'Black',
        moves: countFullMoves(g.pgn ?? ''),
        timeClass: tc,
      });
    }
  }

  const finalizeMap = (map: Map<string, { games: number; wins: number; draws: number; losses: number }>): OpeningBucket[] =>
    Array.from(map.entries())
      .map(([name, s]) => ({
        name,
        ...s,
        winRate: s.games > 0 ? Math.round((s.wins / s.games) * 100) : 0,
      }))
      .sort((a, b) => b.games - a.games);

  const whiteBuckets = finalizeMap(whiteMap);
  const blackBuckets = finalizeMap(blackMap);

  const weakOpenings = [
    ...whiteBuckets.map((b) => ({ ...b, color: 'White' as const })),
    ...blackBuckets.map((b) => ({ ...b, color: 'Black' as const })),
  ]
    .filter((b) => b.games >= 2 && b.winRate <= 45)
    .sort((a, b) => a.winRate - b.winRate || b.games - a.games)
    .slice(0, 6);

  // Blunder-prone lines: needs a bigger sample than the weak-openings list,
  // and is labelled as results-only in the UI — Chess.com's API gives no
  // engine verdicts, so a bad score here means "loses a lot", not "blunders".
  const blunderProneLines = [
    ...whiteBuckets.map((b) => ({ ...b, color: 'White' as const })),
    ...blackBuckets.map((b) => ({ ...b, color: 'Black' as const })),
  ]
    .filter((b) => b.games >= 3)
    .sort((a, b) => a.winRate - b.winRate || b.games - a.games)
    .slice(0, 4);

  const fastestLosses = losses
    .filter((l) => l.moves > 0)
    .sort((a, b) => a.moves - b.moves)
    .slice(0, 3);

  const timeClassStats = Array.from(timeClassMap.entries())
    .map(([timeClass, s]) => ({
      timeClass,
      games: s.games,
      winRate: s.games > 0 ? Math.round((s.wins / s.games) * 100) : 0,
    }))
    .sort((a, b) => b.games - a.games);

  const weakestTimeClass =
    timeClassStats
      .filter((s) => s.games >= 3)
      .sort((a, b) => a.winRate - b.winRate)[0] ?? null;

  const thinData = games.length < 10;
  const brief = buildBrief({
    weakWhite: whiteBuckets.filter((b) => b.games >= 2 && b.winRate <= 45),
    weakBlack: blackBuckets.filter((b) => b.games >= 2 && b.winRate <= 45),
    bestWhite: whiteBuckets.filter((b) => b.games >= 3)[0] ?? null,
    bestBlack: blackBuckets.filter((b) => b.games >= 3)[0] ?? null,
    weakestTimeClass,
    thinData,
    totalGames: games.length,
  });

  return {
    username: username.trim(),
    totalGames: games.length,
    ratings,
    white: {
      ...whiteAcc,
      winRate: whiteAcc.games > 0 ? Math.round((whiteAcc.wins / whiteAcc.games) * 100) : 0,
    },
    black: {
      ...blackAcc,
      winRate: blackAcc.games > 0 ? Math.round((blackAcc.wins / blackAcc.games) * 100) : 0,
    },
    topWhiteOpenings: whiteBuckets.slice(0, 5),
    topBlackOpenings: blackBuckets.slice(0, 5),
    weakOpenings,
    blunderProneLines,
    fastestLosses,
    timeClassStats,
    brief,
    thinData,
  };
}

interface OpponentScoutPanelProps {
  /** Username of the most recent opponent in the user's own games, if any. */
  lastOpponent?: string | null;
}

export function OpponentScoutPanel({ lastOpponent }: OpponentScoutPanelProps) {
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<ScoutReport | null>(null);

  const runScout = async (name: string) => {
    const clean = name.trim();
    if (!clean) {
      setError('Enter a Chess.com username to scout.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [stats, games] = await Promise.all([
        fetchChessComPlayerStats(clean).catch(() => ({})),
        fetchRecentChessComGames({ username: clean, limit: 60, maxDaysAgo: null }),
      ]);
      setReport(buildReport(clean, games, stats));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not fetch opponent games.');
      setReport(null);
    } finally {
      setLoading(false);
    }
  };

  const handleScout = async (e: React.FormEvent) => {
    e.preventDefault();
    await runScout(query);
  };

  return (
    <div className="space-y-5">
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
        <div>
          <h3 className="text-sm font-semibold text-[#14171A]">Scout any Chess.com opponent</h3>
          <p className="mt-0.5 text-xs text-[#5C6470]">
            Pulls their public ratings and last 60 finished games to reveal favorite and weakest openings.
          </p>
        </div>

        <form onSubmit={(e) => void handleScout(e)} className="flex flex-col sm:flex-row gap-2 max-w-lg">
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Chess.com username (e.g. Hikaru)"
            className="flex-1 h-9 px-3 text-sm font-mono bg-[#FAF9F7] border border-[#D1D5DB] rounded-lg text-[#14171A] focus:bg-white focus:border-[#14171A] focus:outline-none"
          />
          <button
            type="submit"
            disabled={loading}
            className="h-9 px-4 inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {loading ? <Loader2 size={13} className="animate-spin" /> : <Search size={13} />}
            Scout player
          </button>
        </form>

        {lastOpponent && (
          <button
            type="button"
            disabled={loading}
            onClick={() => {
              setQuery(lastOpponent);
              void runScout(lastOpponent);
            }}
            className="text-xs font-medium text-[#14171A] underline underline-offset-2 hover:text-[#2A2F36] disabled:opacity-50 cursor-pointer"
          >
            Scout my last opponent ({lastOpponent})
          </button>
        )}

        {error && (
          <div role="alert" className="text-xs text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] rounded-lg px-3 py-2 flex items-center gap-2">
            <AlertCircle size={13} className="shrink-0" />
            {error}
          </div>
        )}
      </section>

      {report && (
        <div className="space-y-5">
          {/* 30-second brief */}
          <section className="bg-[#14171A] text-white rounded-xl p-5 space-y-2">
            <h3 className="text-sm font-semibold">30-second brief — what to play against {report.username}</h3>
            <ul className="space-y-1.5">
              {report.brief.map((line) => (
                <li key={line} className="text-xs text-white/85 leading-relaxed flex gap-2">
                  <span aria-hidden className="text-[#F5C518]">▸</span>
                  <span>{line}</span>
                </li>
              ))}
            </ul>
            {report.thinData && (
              <p className="text-[11px] text-white/60">
                Based on only {report.totalGames} recent games — a bigger sample would make this sharper.
              </p>
            )}
          </section>

          {/* Overview */}
          <section className="grid grid-cols-2 sm:grid-cols-5 gap-3">
            <div className="bg-white border border-[#E5E5E0] rounded-xl p-4 col-span-2 sm:col-span-1">
              <div className="text-[11px] font-medium text-[#6B7280]">Player</div>
              <div className="mt-1 text-sm font-bold text-[#14171A] truncate">{report.username}</div>
              <div className="text-[11px] text-[#6B7280] tabular-nums">{report.totalGames} games</div>
            </div>
            <div className="bg-white border border-[#E5E5E0] rounded-xl p-4">
              <div className="text-[11px] font-medium text-[#6B7280]">Rapid / Blitz</div>
              <div className="mt-1 font-mono text-sm font-bold text-[#14171A] tabular-nums">
                {report.ratings.rapid ?? '—'} / {report.ratings.blitz ?? '—'}
              </div>
              <div className="text-[11px] text-[#6B7280] font-mono tabular-nums">
                Bullet: {report.ratings.bullet ?? '—'}
              </div>
            </div>
            <div className="bg-white border border-[#E5E5E0] rounded-xl p-4">
              <div className="text-[11px] font-medium text-[#6B7280]">As White</div>
              <div className="mt-1 font-mono text-lg font-bold text-[#14171A] tabular-nums">
                {report.white.winRate}% W
              </div>
              <div className="text-[11px] text-[#6B7280] font-mono tabular-nums">
                {report.white.wins}/{report.white.draws}/{report.white.losses}
              </div>
            </div>
            <div className="bg-white border border-[#E5E5E0] rounded-xl p-4">
              <div className="text-[11px] font-medium text-[#6B7280]">As Black</div>
              <div className="mt-1 font-mono text-lg font-bold text-[#14171A] tabular-nums">
                {report.black.winRate}% W
              </div>
              <div className="text-[11px] text-[#6B7280] font-mono tabular-nums">
                {report.black.wins}/{report.black.draws}/{report.black.losses}
              </div>
            </div>
            <div className="bg-white border border-[#E5E5E0] rounded-xl p-4">
              <div className="text-[11px] font-medium text-[#6B7280]">Weak lines</div>
              <div className="mt-1 font-mono text-lg font-bold text-[#C81E1E] tabular-nums">
                {report.weakOpenings.length}
              </div>
              <div className="text-[11px] text-[#6B7280]">≤45% win (2+ games)</div>
            </div>
          </section>

          {/* Opening tables */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <section className="bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-[#E5E5E0] bg-[#FAF9F7] text-xs font-semibold text-[#14171A]">
                Top openings as White
              </div>
              <ul className="divide-y divide-[#EFEFEA]">
                {report.topWhiteOpenings.map((row) => (
                  <li key={row.name} className="px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-[#14171A] truncate">{row.name}</span>
                    <span className="font-mono text-[11px] text-[#4B5563] tabular-nums shrink-0">
                      {row.games}g · {row.winRate}% W
                    </span>
                  </li>
                ))}
              </ul>
            </section>

            <section className="bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-[#E5E5E0] bg-[#FAF9F7] text-xs font-semibold text-[#14171A]">
                Top openings as Black
              </div>
              <ul className="divide-y divide-[#EFEFEA]">
                {report.topBlackOpenings.map((row) => (
                  <li key={row.name} className="px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-[#14171A] truncate">{row.name}</span>
                    <span className="font-mono text-[11px] text-[#4B5563] tabular-nums shrink-0">
                      {row.games}g · {row.winRate}% W
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          </div>

          {report.weakOpenings.length > 0 && (
            <section className="bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-[#E5E5E0] bg-[#FEF2F2] text-xs font-semibold text-[#991B1B]">
                Target openings (opponent scores poorly here)
              </div>
              <ul className="divide-y divide-[#EFEFEA]">
                {report.weakOpenings.map((row) => (
                  <li key={`${row.color}_${row.name}`} className="px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
                    <span className="text-[#14171A]">
                      <strong className="font-semibold">{row.name}</strong>{' '}
                      <span className="text-[#6B7280]">({row.color})</span>
                    </span>
                    <span className="font-mono text-[11px] font-semibold text-[#C81E1E] tabular-nums shrink-0">
                      {row.winRate}% W ({row.wins}/{row.draws}/{row.losses})
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* Blunder-prone lines + fastest losses + time-class weakness */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            <section className="bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-[#E5E5E0] bg-[#FAF9F7] text-xs font-semibold text-[#14171A]">
                Lines where they collapse
              </div>
              {report.blunderProneLines.length === 0 ? (
                <p className="px-4 py-3 text-xs text-[#6B7280] leading-relaxed">
                  No opening with 3+ games stands out as a collapse line.
                </p>
              ) : (
                <>
                  <ul className="divide-y divide-[#EFEFEA]">
                    {report.blunderProneLines.map((row) => (
                      <li key={`${row.color}_${row.name}`} className="px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
                        <span className="text-[#14171A]">
                          <strong className="font-semibold">{row.name}</strong>{' '}
                          <span className="text-[#6B7280]">({row.color})</span>
                        </span>
                        <span className="font-mono text-[11px] font-semibold text-[#C81E1E] tabular-nums shrink-0">
                          {row.winRate}% W
                        </span>
                      </li>
                    ))}
                  </ul>
                  <p className="px-4 py-2 text-[11px] text-[#6B7280] leading-relaxed border-t border-[#EFEFEA]">
                    Results only — Chess.com&apos;s API gives no engine verdicts, so this means
                    &ldquo;loses a lot here&rdquo;, not &ldquo;blunders here&rdquo;.
                  </p>
                </>
              )}
            </section>

            <section className="bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-[#E5E5E0] bg-[#FAF9F7] text-xs font-semibold text-[#14171A]">
                Fastest losses
              </div>
              {report.fastestLosses.length === 0 ? (
                <p className="px-4 py-3 text-xs text-[#6B7280] leading-relaxed">
                  No lost games with a readable PGN in this sample.
                </p>
              ) : (
                <ul className="divide-y divide-[#EFEFEA]">
                  {report.fastestLosses.map((row, idx) => (
                    <li key={`${row.opening}_${idx}`} className="px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
                      <span className="text-[#14171A]">
                        <strong className="font-semibold">{row.opening}</strong>{' '}
                        <span className="text-[#6B7280]">({row.color} · {row.timeClass})</span>
                      </span>
                      <span className="font-mono text-[11px] text-[#4B5563] tabular-nums shrink-0">
                        lost in {row.moves} moves
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section className="bg-white border border-[#E5E5E0] rounded-xl overflow-hidden">
              <div className="px-4 py-3 border-b border-[#E5E5E0] bg-[#FAF9F7] text-xs font-semibold text-[#14171A]">
                Weakest time control
              </div>
              {report.timeClassStats.length === 0 ? (
                <p className="px-4 py-3 text-xs text-[#6B7280] leading-relaxed">
                  No time-control data in this sample.
                </p>
              ) : (
                <ul className="divide-y divide-[#EFEFEA]">
                  {report.timeClassStats.map((row) => (
                    <li key={row.timeClass} className="px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-[#14171A] capitalize">{row.timeClass}</span>
                      <span className="font-mono text-[11px] text-[#4B5563] tabular-nums shrink-0">
                        {row.games}g · {row.winRate}% W
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      )}
    </div>
  );
}
