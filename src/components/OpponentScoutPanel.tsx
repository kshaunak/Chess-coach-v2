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
  };
}

export function OpponentScoutPanel() {
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<ScoutReport | null>(null);

  const handleScout = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = query.trim();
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

        {error && (
          <div role="alert" className="text-xs text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] rounded-lg px-3 py-2 flex items-center gap-2">
            <AlertCircle size={13} className="shrink-0" />
            {error}
          </div>
        )}
      </section>

      {report && (
        <div className="space-y-5">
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
        </div>
      )}
    </div>
  );
}
