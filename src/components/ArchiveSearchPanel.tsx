import { useCallback, useEffect, useRef, useState } from 'react';
import { Pin, Search } from 'lucide-react';
import {
  searchArchiveGames,
  type ArchiveSearchHit,
} from '../services/supabaseSync.ts';

/**
 * "Search archive" — search the full Supabase library (all 8,318 games)
 * from the Review tab, not just the ~150 games cached locally.
 *
 * Design notes:
 * - Headers only: the server returns game headers (opponent, date,
 *   result, opening, whether an analysis exists) — never PGNs — so a
 *   search can never download the whole library. A game's PGN + analysis
 *   are fetched one at a time, on tap, via the existing fetch-games proxy
 *   (see App.handleOpenArchiveGame).
 * - Online-only: without internet there is nothing to search; the local
 *   "By game" list below is what works offline.
 * - Debounced (400 ms) so typing an opponent's name does not fire a
 *   request per keystroke. Results paginate 20 at a time.
 */

const PAGE_SIZE = 20;
const SEARCH_DEBOUNCE_MS = 400;

type SortChoice = 'newest' | 'oldest';

interface ArchiveSearchPanelProps {
  isSignedIn: boolean;
  isOnline: boolean;
  /** Total games in the Supabase library (for the subtitle). */
  totalGamesCount: number;
  pinnedIds: ReadonlySet<string>;
  /** gameId currently being opened (fetch/analyse in progress). */
  openingGameId: string | null;
  /**
   * Bump to re-run the current search against Supabase. The panel only
   * searches on mount / filter change and otherwise guards identical
   * queries, so without this the `hasAnalysis` labels go stale the moment
   * an analysis lands (e.g. auto-analysis finishing just after the panel
   * loaded) until the user changes a filter or reloads.
   */
  refreshToken?: number;
  onTogglePin: (hit: ArchiveSearchHit) => void;
  onOpenGame: (gameId: string) => void;
}

function resultLabel(result: ArchiveSearchHit['result']): string {
  return result === 'win' ? 'Won' : result === 'loss' ? 'Lost' : 'Drew';
}

function resultClass(result: ArchiveSearchHit['result']): string {
  return result === 'win'
    ? 'bg-[#DCFCE7] text-[#166534]'
    : result === 'loss'
      ? 'bg-[#FEE2E2] text-[#991B1B]'
      : 'bg-[#F3F4F6] text-[#4B5563]';
}

export function ArchiveSearchPanel({
  isSignedIn,
  isOnline,
  totalGamesCount,
  pinnedIds,
  openingGameId,
  refreshToken = 0,
  onTogglePin,
  onOpenGame,
}: ArchiveSearchPanelProps) {
  const [opponent, setOpponent] = useState('');
  const [opening, setOpening] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [timeClass, setTimeClass] = useState('');
  const [result, setResult] = useState('');
  const [sort, setSort] = useState<SortChoice>('newest');
  const [results, setResults] = useState<ArchiveSearchHit[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextOffset, setNextOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasSearched, setHasSearched] = useState(false);
  const requestIdRef = useRef(0);
  // Last refreshToken that triggered a forced re-search (see below).
  const lastRefreshTokenRef = useRef(refreshToken);
  // The filter signature of the last search that completed successfully.
  // The debounced effect re-runs whenever its deps change — including
  // when isOnline flips back after a network blip, which re-creates
  // runSearch — and without this guard it would re-fire an identical
  // search and briefly replace the shown results with a spinner. Results
  // stay put until the query itself changes.
  const lastSearchKeyRef = useRef<string | null>(null);
  // Abort the in-flight search when a newer one starts, so a stale
  // response can never land after the current one (the requestId guard
  // below is the second line of defence).
  const abortRef = useRef<AbortController | null>(null);

  const searchKey = useCallback(() => {
    return JSON.stringify({
      opponent: opponent.trim(),
      opening: opening.trim(),
      from,
      to,
      timeClass,
      result,
      sort,
    });
  }, [opponent, opening, from, to, timeClass, result, sort]);

  const runSearch = useCallback(
    async (offset: number, append: boolean, force = false) => {
      if (!isSignedIn || !isOnline) return;
      // A re-run with unchanged filters (e.g. the effect firing again
      // after an online flap) must not disturb the shown results — unless
      // force is set (refreshToken bump: analyses landed since the last
      // search, so the cached `hasAnalysis` flags may be stale).
      const key = searchKey();
      if (!force && !append && offset === 0 && key === lastSearchKeyRef.current) return;
      const requestId = ++requestIdRef.current;
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      const res = await searchArchiveGames(
        {
          opponent: opponent.trim() || undefined,
          opening: opening.trim() || undefined,
          from: from || undefined,
          to: to || undefined,
          timeClass: timeClass || undefined,
          result: result || undefined,
          sort,
        },
        PAGE_SIZE,
        offset,
        controller.signal,
      );
      // A newer search has superseded this one; drop its results.
      if (requestId !== requestIdRef.current) return;
      setLoading(false);
      setLoadingMore(false);
      if (!res.ok) {
        setError(res.error.message);
        return;
      }
      lastSearchKeyRef.current = key;
      setResults((prev) => (append ? [...prev, ...res.data.games] : res.data.games));
      setHasMore(res.data.hasMore);
      setNextOffset(res.data.nextOffset);
      setHasSearched(true);
    },
    [isSignedIn, isOnline, opponent, opening, from, to, timeClass, result, sort, searchKey],
  );

  // Debounced search: runs on mount (whole library, newest first) and
  // 400 ms after any filter change. A refreshToken bump forces the same
  // query to re-run (fresh `hasAnalysis` flags from Supabase) instead of
  // hitting the identical-query guard above.
  useEffect(() => {
    if (!isSignedIn) {
      setResults([]);
      setHasMore(false);
      setHasSearched(false);
      return;
    }
    if (!isOnline) {
      // Keep the last results on screen while offline: a network flap
      // must not wipe the list (the search re-fires with the same
      // filters when the connection returns, and the identical-query
      // guard in runSearch makes that re-fire a no-op). The offline
      // note below explains search needs internet.
      return;
    }
    const force = refreshToken !== lastRefreshTokenRef.current;
    lastRefreshTokenRef.current = refreshToken;
    const timer = window.setTimeout(() => {
      void runSearch(0, false, force);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [isSignedIn, isOnline, runSearch, refreshToken]);

  const inputClass =
    'h-8 px-2 rounded-md bg-white border border-[#D1D5DB] text-xs text-[#14171A] disabled:opacity-50';
  const selectClass = inputClass;

  return (
    <div className="bg-white border border-[#E5E5E0] rounded-xl px-4 py-3 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-[#14171A]">Search archive</h3>
          <p className="text-[11px] text-[#6B7280]">
            Search all {''}
            <span className="font-medium text-[#374151]">
              {totalGamesCount > 0 ? totalGamesCount.toLocaleString() : 'your'} games
            </span>{' '}
            in Supabase — not just the games cached on this device. Tap a result to open
            it.
          </p>
        </div>
        <span className="inline-flex items-center gap-1 text-[11px] text-[#6B7280]">
          <Search size={12} />
          Headers only — nothing downloads until you open a game
        </span>
      </div>

      {!isSignedIn ? (
        <p className="text-xs text-[#6B7280]">
          Sign in with Google in Settings to search your full archive.
        </p>
      ) : !isOnline ? (
        <p className="text-xs text-[#6B7280]">
          Archive search needs internet. Your cached games in “By game” below still work
          offline.
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={opponent}
              onChange={(e) => setOpponent(e.target.value)}
              placeholder="Opponent name"
              aria-label="Opponent name"
              className={`${inputClass} w-44`}
            />
            <input
              type="text"
              value={opening}
              onChange={(e) => setOpening(e.target.value)}
              placeholder="Opening or ECO (e.g. Sicilian, B20)"
              aria-label="Opening or ECO code"
              className={`${inputClass} w-56`}
            />
            <label className="flex items-center gap-1 text-[11px] text-[#6B7280]">
              From
              <input
                type="date"
                value={from}
                onChange={(e) => setFrom(e.target.value)}
                aria-label="From date"
                className={inputClass}
              />
            </label>
            <label className="flex items-center gap-1 text-[11px] text-[#6B7280]">
              To
              <input
                type="date"
                value={to}
                onChange={(e) => setTo(e.target.value)}
                aria-label="To date"
                className={inputClass}
              />
            </label>
            <select
              value={timeClass}
              onChange={(e) => setTimeClass(e.target.value)}
              aria-label="Time class"
              className={selectClass}
            >
              <option value="">Any time control</option>
              <option value="bullet">Bullet</option>
              <option value="blitz">Blitz</option>
              <option value="rapid">Rapid</option>
              <option value="daily">Daily</option>
            </select>
            <select
              value={result}
              onChange={(e) => setResult(e.target.value)}
              aria-label="Result"
              className={selectClass}
            >
              <option value="">Win, loss or draw</option>
              <option value="win">Wins</option>
              <option value="loss">Losses</option>
              <option value="draw">Draws</option>
            </select>
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as SortChoice)}
              aria-label="Sort order"
              className={selectClass}
            >
              <option value="newest">Newest first</option>
              <option value="oldest">Oldest first</option>
            </select>
          </div>

          {loading && <p className="text-xs text-[#6B7280]">Searching…</p>}
          {error && <p className="text-xs text-[#991B1B]">{error}</p>}
          {!loading && !error && hasSearched && results.length === 0 && (
            <p className="text-xs text-[#6B7280]">
              No games match that search. Try a shorter opponent name, a wider date range,
              or clear a filter.
            </p>
          )}

          {results.length > 0 && (
            <ul className="divide-y divide-[#F0EFEA]">
              {results.map((hit) => {
                const pinned = pinnedIds.has(hit.gameId);
                const openingText = openingLabel(hit);
                // Render boundary: every value a row displays is coerced
                // to a string/number here, so a malformed hit (e.g. a
                // future server change returning an object field) can
                // never crash the whole app with React error #310
                // ("Objects are not valid as a React child"). The parser
                // (asArchiveSearchHit) already coerces, this is the
                // second line of defence at the point of render.
                const dateText =
                  typeof hit.date === 'string' ? hit.date : 'Unknown date';
                const opponentText =
                  typeof hit.opponent === 'string' && hit.opponent
                    ? hit.opponent
                    : 'Unknown';
                const opponentRatingText =
                  typeof hit.opponentRating === 'number' &&
                  Number.isFinite(hit.opponentRating)
                    ? String(hit.opponentRating)
                    : '?';
                const timeClassText =
                  typeof hit.timeClass === 'string' ? hit.timeClass : 'rapid';
                return (
                  <li key={hit.gameId} className="py-2 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenGame(hit.gameId)}
                        disabled={openingGameId !== null}
                        className="flex-1 min-w-0 text-left cursor-pointer disabled:opacity-60"
                      >
                        <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                          <span className="font-medium text-[#14171A] tabular-nums">
                            {dateText}
                          </span>
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${resultClass(hit.result)}`}
                          >
                            {resultLabel(hit.result)}
                          </span>
                          <span className="text-[#374151]">
                            vs {opponentText} ({opponentRatingText})
                          </span>
                          <span className="text-[#6B7280]">{timeClassText}</span>
                          {openingText && <span className="text-[#6B7280]">{openingText}</span>}
                          {hit.hasAnalysis ? (
                            <span className="text-[#166534]">Analysed</span>
                          ) : (
                            <span className="text-[#92400E]">
                              Not analysed — tap to analyse
                            </span>
                          )}
                          {openingGameId === hit.gameId && (
                            <span className="text-[#6B7280]">Opening…</span>
                          )}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onTogglePin(hit)}
                        aria-label={pinned ? 'Remove from offline games' : 'Save this game offline'}
                        title={
                          pinned
                            ? 'Saved offline — this game stays on the device even outside the offline window'
                            : 'Save offline — keep this game (and its analysis) on the device for flights'
                        }
                        className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md border cursor-pointer ${
                          pinned
                            ? 'bg-[#14171A] text-white border-[#14171A]'
                            : 'bg-white text-[#374151] border-[#D1D5DB] hover:bg-[#F3F4F6]'
                        }`}
                      >
                        <Pin size={11} />
                        {pinned ? 'Saved offline' : 'Save offline'}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {hasMore && (
            <button
              type="button"
              onClick={() => void runSearch(nextOffset, true)}
              disabled={loading || loadingMore}
              className="px-3 py-1.5 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] disabled:opacity-50 cursor-pointer"
            >
              {loadingMore ? 'Loading…' : 'Load more results'}
            </button>
          )}
        </>
      )}
    </div>
  );
}

function openingLabel(hit: ArchiveSearchHit): string {
  const opening = typeof hit.opening === 'string' ? hit.opening : '';
  const ecoCode = typeof hit.ecoCode === 'string' ? hit.ecoCode : '';
  if (opening && ecoCode) return `${opening} (${ecoCode})`;
  return opening || ecoCode || '';
}
