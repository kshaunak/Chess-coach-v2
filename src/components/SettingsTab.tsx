import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Cloud,
  Download,
  HardDrive,
  History,
  LogIn,
  LogOut,
  Pause,
  RefreshCw,
  Trash2,
  Upload,
  WifiOff,
} from 'lucide-react';
import { PWAInstallButton } from './PWAInstallButton.tsx';
import { getCounts, type LibraryCounts } from '../services/db.ts';
import { getOutboxSummary } from '../services/offlineOutbox.ts';
import {
  getCloudPullCapWarning,
  type CloudPullCapWarning,
} from '../services/cloudSync.ts';
import {
  resolveBatchPoolSize,
  type BatchWorkerChoice,
} from '../services/enginePool.ts';

export type AnalysisScope = 'last_3_months' | 'last_1_month' | 'last_20' | 'last_50' | 'last_100';

export interface CloudStatusState {
  authReady: boolean;
  userEmail: string | null;
  userDisplayName: string | null;
  syncing: boolean;
  lastSyncAt: number | null;
  error: string | null;
  cloudGamesCount: number;
  cloudAnalysesCount: number;
}

export interface ArchiveSyncState {
  running: boolean;
  currentMonth: string;
  doneMonths: number;
  totalMonths: number;
  addedGames: number;
  completed: boolean;
  cursor: string | null;
  error: string | null;
  autoResumePending?: boolean;
}

interface SettingsTabProps {
  username: string;
  analysisScope: AnalysisScope;
  cachedGamesCount: number;
  archivedGamesCount: number;
  unanalyzedArchivedCount: number;
  supabaseUnanalyzedCount: number | null;
  isSignedIn: boolean;
  isAnalyzing: boolean;
  callsToday: number;
  autoSyncEnabled: boolean;
  autoSyncAnalyze: boolean;
  autoOpenLastGame: boolean;
  lichessUsername: string;
  lastAutoSyncAt: number | null;
  cloud: CloudStatusState;
  archive: ArchiveSyncState;
  onUsernameChange: (value: string) => void;
  onLichessUsernameChange: (value: string) => void;
  onAnalysisScopeChange: (scope: AnalysisScope) => void;
  onAutoSyncEnabledChange: (enabled: boolean) => void;
  onAutoSyncAnalyzeChange: (enabled: boolean) => void;
  onAutoOpenLastGameChange: (enabled: boolean) => void;
  onCheckNewGamesNow: () => Promise<void>;
  onImportLichessGames: () => Promise<number>;
  onSignInGoogle: () => Promise<void>;
  onSignOut: () => Promise<void>;
  onSyncCloudNow: () => Promise<void>;
  /** Refresh the true Supabase game/analysis counts (cheap exact counts —
      no rows fetched). Called when Settings opens so the cloud figures
      show the real library, not the known-ids cache size. */
  onRefreshCloudCounts: () => Promise<void>;
  /** True once a cloud figure is available (exact server counts, or the
      stored full-archive summary). While false the cloud card shows a
      "couldn't be loaded — retry" state instead of the known-ids cache
      size, which is not the cloud total. */
  cloudCountsReady: boolean;
  /** Last `counts` failure, if any (shown only as a retry hint). */
  cloudCountsError?: string | null;
  onStartArchiveSync: () => Promise<void>;
  onPauseArchiveSync: () => void;
  onResetArchiveCursor: () => Promise<void>;
  batchWorkerChoice: BatchWorkerChoice;
  onBatchWorkerChoiceChange: (value: BatchWorkerChoice) => void;
  /** Offline cache window in days (90 / 180 / 365) — see supabaseSync. */
  offlineWindowDays: number;
  onOfflineWindowChange: (days: number) => void;
  /** True while a window widening is downloading the extra months. */
  offlineWindowBusy: boolean;
  /** Games pinned for offline access (exempt from pruning). */
  pinnedGamesCount: number;
  onClearPinnedGames: () => void;
  onAnalyzeArchivedBatch: (batchLimit: number | null) => Promise<void>;
  onAnalyzeSupabaseBatch: (batchLimit: number | null) => Promise<void>;
  onExportData: () => Promise<void>;
  onImportData: (file: File) => Promise<void>;
  onClearAllData: () => Promise<void>;
}

function formatTimeAgo(ts: number | null): string {
  if (!ts) return 'Never';
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return 'Just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return new Date(ts).toLocaleDateString();
}

interface StorageHealthState {
  estimateSupported: boolean;
  usage: number | undefined;
  quota: number | undefined;
  counts: LibraryCounts | null;
  outboxPending: number;
  outboxFailed: number;
  capWarning: CloudPullCapWarning | null;
}

export function SettingsTab({
  username,
  analysisScope,
  cachedGamesCount,
  archivedGamesCount,
  unanalyzedArchivedCount,
  supabaseUnanalyzedCount,
  isSignedIn,
  isAnalyzing,
  callsToday,
  autoSyncEnabled,
  autoSyncAnalyze,
  autoOpenLastGame,
  lichessUsername,
  lastAutoSyncAt,
  cloud,
  archive,
  onUsernameChange,
  onLichessUsernameChange,
  onAnalysisScopeChange,
  onAutoSyncEnabledChange,
  onAutoSyncAnalyzeChange,
  onAutoOpenLastGameChange,
  onCheckNewGamesNow,
  onImportLichessGames,
  onSignInGoogle,
  onSignOut,
  onSyncCloudNow,
  onRefreshCloudCounts,
  cloudCountsReady,
  cloudCountsError,
  onStartArchiveSync,
  onPauseArchiveSync,
  onResetArchiveCursor,
  batchWorkerChoice,
  onBatchWorkerChoiceChange,
  offlineWindowDays,
  onOfflineWindowChange,
  offlineWindowBusy,
  pinnedGamesCount,
  onClearPinnedGames,
  onAnalyzeArchivedBatch,
  onAnalyzeSupabaseBatch,
  onExportData,
  onImportData,
  onClearAllData,
}: SettingsTabProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [checkingNow, setCheckingNow] = useState(false);
  const [importingLichess, setImportingLichess] = useState(false);
  const [lichessStatus, setLichessStatus] = useState<string | null>(null);
  const [archivedBatchChoice, setArchivedBatchChoice] = useState<'100' | '250' | '500' | '1000' | 'all'>('250');
  const [supabaseBatchChoice, setSupabaseBatchChoice] = useState<'100' | '250' | '500' | '1000' | 'all'>('250');

  // Slice E — storage health: IndexedDB usage estimate, store counts, sync
  // status, outbox depth, cap warning. Refreshed on mount and when the tab
  // becomes visible again (counts change as games sync in).
  const [storageHealth, setStorageHealth] = useState<StorageHealthState | null>(null);
  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      let estimateSupported = false;
      let usage: number | undefined;
      let quota: number | undefined;
      try {
        if (typeof navigator !== 'undefined' && navigator.storage?.estimate) {
          estimateSupported = true;
          const est = await navigator.storage.estimate();
          usage = est.usage;
          quota = est.quota;
        }
      } catch {
        // estimate() can throw in private mode — treat as unsupported.
      }
      try {
        const [counts, outbox, capWarning] = await Promise.all([
          getCounts(),
          getOutboxSummary(),
          getCloudPullCapWarning(),
        ]);
        if (!cancelled) {
          setStorageHealth({
            estimateSupported,
            usage,
            quota,
            counts,
            outboxPending: outbox.pending,
            outboxFailed: outbox.failed,
            capWarning,
          });
        }
      } catch {
        // IndexedDB unavailable: leave the panel in its loading state.
      }
    };
    void load();
    const onVisible = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  // True cloud counts: Settings mounts each time the tab opens, so this
  // refreshes the "archived · analyzed in cloud" figures on every open
  // (and the app also refreshes them after each sync). A failure leaves
  // the known-ids numbers on screen — the counts call fails soft.
  useEffect(() => {
    if (isSignedIn) void onRefreshCloudCounts();
  }, [isSignedIn, onRefreshCloudCounts]);

  const storageUsageRatio =
    storageHealth && typeof storageHealth.usage === 'number' &&
    typeof storageHealth.quota === 'number' && storageHealth.quota > 0
      ? storageHealth.usage / storageHealth.quota
      : null;
  const storageNearLimit = storageUsageRatio !== null && storageUsageRatio >= 0.8;
  const storageQuotaUnknown = storageHealth !== null && !storageHealth.estimateSupported;

  const handleImportLichess = async () => {
    setImportingLichess(true);
    setLichessStatus(null);
    try {
      const added = await onImportLichessGames();
      setLichessStatus(
        added > 0
          ? `Imported ${added} new Lichess ${added === 1 ? 'game' : 'games'} into your archive.`
          : 'No new Lichess games found (recent 30 already archived).',
      );
    } catch (err) {
      setLichessStatus(err instanceof Error ? err.message : 'Lichess import failed.');
    } finally {
      setImportingLichess(false);
    }
  };

  const handleExport = async () => {
    setStatusMessage(null);
    try {
      await onExportData();
      setStatusMessage('Exported your Chess Coach backup as JSON.');
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : 'Export failed.');
    }
  };

  const handleImportChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setStatusMessage(null);
    try {
      await onImportData(file);
      setStatusMessage('Backup imported into IndexedDB.');
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : 'Import failed.');
    } finally {
      e.target.value = '';
    }
  };

  const handleClear = async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    await onClearAllData();
    setStatusMessage('All local IndexedDB data cleared.');
  };

  const handleCheckNow = async () => {
    setCheckingNow(true);
    setStatusMessage(null);
    try {
      await onCheckNewGamesNow();
    } finally {
      setCheckingNow(false);
    }
  };

  const archivePct =
    archive.totalMonths > 0
      ? Math.min(100, Math.round((archive.doneMonths / archive.totalMonths) * 100))
      : 0;

  return (
    <div className="max-w-2xl space-y-6">
      {/* Cloud Persistence */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#14171A] flex items-center gap-2">
              <Cloud size={16} className="text-[#15803D]" />
              Cloud archive &amp; sync
            </h2>
            <p className="mt-0.5 text-xs text-[#6B7280] leading-relaxed">
              Sign in with Google to save every game, Stockfish analysis, thought note, puzzle rating, and plan permanently across devices.
            </p>
          </div>
          {cloud.userEmail ? (
            <button
              type="button"
              onClick={() => void onSignOut()}
              className="h-9 inline-flex items-center gap-1.5 px-3 text-xs font-semibold bg-white text-[#374151] border border-[#D1D5DB] rounded-lg hover:bg-[#F6F6F4] cursor-pointer shrink-0"
            >
              <LogOut size={13} />
              Sign out
            </button>
          ) : (
            <button
              type="button"
              disabled={!cloud.authReady}
              onClick={() => void onSignInGoogle()}
              className="h-9 inline-flex items-center gap-1.5 px-3.5 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] disabled:opacity-50 cursor-pointer shrink-0"
            >
              <LogIn size={13} />
              Sign in with Google
            </button>
          )}
        </div>

        {cloud.userEmail && (
          <div className="rounded-lg bg-[#F0FDF4] border border-[#BBF7D0] px-3.5 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs space-y-0.5">
              <div className="font-semibold text-[#14532D]">
                {cloud.userDisplayName || cloud.userEmail}
              </div>
              <div className="text-[#15803D] tabular-nums">
                {cloudCountsReady ? (
                  <>
                    {cloud.cloudGamesCount.toLocaleString()} archived ·{' '}
                    {cloud.cloudAnalysesCount.toLocaleString()} analyzed in cloud · Last sync:{' '}
                    {formatTimeAgo(cloud.lastSyncAt)}
                  </>
                ) : (
                  <>
                    Cloud library size couldn&apos;t be loaded · Last sync:{' '}
                    {formatTimeAgo(cloud.lastSyncAt)}{' '}
                    <button
                      type="button"
                      onClick={() => void onRefreshCloudCounts()}
                      title={cloudCountsError ?? undefined}
                      className="font-semibold underline underline-offset-2 cursor-pointer"
                    >
                      Retry
                    </button>
                  </>
                )}
              </div>
            </div>
            <button
              type="button"
              disabled={cloud.syncing}
              onClick={() => void onSyncCloudNow()}
              className="h-8 inline-flex items-center gap-1.5 px-3 text-xs font-semibold bg-white text-[#14532D] border border-[#86EFAC] rounded-lg hover:bg-[#DCFCE7] disabled:opacity-50 cursor-pointer"
            >
              <RefreshCw size={12} className={cloud.syncing ? 'animate-spin' : ''} />
              {cloud.syncing ? 'Syncing...' : 'Sync now'}
            </button>
          </div>
        )}

        {cloud.error && (
          <p className="text-xs text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] rounded-lg px-3 py-2">
            {cloud.error}
          </p>
        )}
      </section>

      {/* Auto-sync & All-Time History */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#14171A] flex items-center gap-2">
              <History size={16} className="text-[#5C6470]" />
              Automatic Chess.com sync
            </h2>
            <p className="mt-0.5 text-xs text-[#6B7280] leading-relaxed">
              Automatically checks Chess.com when you open or return to this app so you can analyze newly finished games without importing manually.
            </p>
          </div>
          <button
            type="button"
            disabled={checkingNow}
            onClick={() => void handleCheckNow()}
            className="h-8 inline-flex items-center gap-1.5 px-3 text-xs font-semibold bg-white text-[#14171A] border border-[#D1D5DB] rounded-lg hover:bg-[#F6F6F4] disabled:opacity-50 cursor-pointer shrink-0"
          >
            <RefreshCw size={12} className={checkingNow ? 'animate-spin' : ''} />
            Check now
          </button>
        </div>

        <div className="space-y-2.5 text-xs">
          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={autoSyncEnabled}
              onChange={(e) => onAutoSyncEnabledChange(e.target.checked)}
              className="mt-0.5 accent-[#14171A]"
            />
            <span>
              <span className="font-medium text-[#14171A] block">Auto-fetch new finished games</span>
              <span className="text-[#6B7280]">
                Checks the latest monthly archive on open, tab focus, and every 5 minutes while open. Last checked: {formatTimeAgo(lastAutoSyncAt)}.
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={autoSyncAnalyze}
              disabled={!autoSyncEnabled}
              onChange={(e) => onAutoSyncAnalyzeChange(e.target.checked)}
              className="mt-0.5 accent-[#14171A] disabled:opacity-50"
            />
            <span className={autoSyncEnabled ? '' : 'opacity-60'}>
              <span className="font-medium text-[#14171A] block">Auto-run Stockfish on new games</span>
              <span className="text-[#6B7280]">
                When new games arrive, analyze them automatically in the background so Review is ready immediately.
              </span>
            </span>
          </label>

          <label className="flex items-start gap-2.5 cursor-pointer">
            <input
              type="checkbox"
              checked={autoOpenLastGame}
              disabled={!autoSyncEnabled}
              onChange={(e) => onAutoOpenLastGameChange(e.target.checked)}
              className="mt-0.5 accent-[#14171A] disabled:opacity-50"
            />
            <span className={autoSyncEnabled ? '' : 'opacity-60'}>
              <span className="font-medium text-[#14171A] block">Auto-open Game Review when a game finishes</span>
              <span className="text-[#6B7280]">
                Switches straight to the new game&apos;s Review board once Stockfish finishes analyzing it.
              </span>
            </span>
          </label>
        </div>

        <div className="pt-3 border-t border-[#EFEFEA] space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-xs font-semibold text-[#14171A]">
                All-time game history archive
              </div>
              <div className="text-xs text-[#6B7280] tabular-nums">
                {archivedGamesCount} raw games saved locally
                {archive.completed
                  ? ' · Full history archived'
                  : archive.autoResumePending
                    ? ` · Paused after ${archive.cursor ?? 'start'} (will auto-resume when active & online)`
                    : archive.cursor
                      ? ` · Paused after ${archive.cursor}`
                      : ' · Imports every monthly archive you ever played'}
              </div>
            </div>
            <div className="flex items-center gap-2">
              {archive.running ? (
                <button
                  type="button"
                  onClick={onPauseArchiveSync}
                  className="h-8 inline-flex items-center gap-1.5 px-3 text-xs font-semibold bg-[#EFEFEA] text-[#14171A] rounded-lg hover:bg-[#E5E5E0] cursor-pointer"
                >
                  <Pause size={12} />
                  Pause
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void onStartArchiveSync()}
                  className="h-8 inline-flex items-center gap-1.5 px-3 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer"
                >
                  <History size={12} />
                  {archive.completed ? 'Re-scan history' : archive.cursor ? 'Resume history' : 'Sync all history'}
                </button>
              )}
              {archive.cursor && !archive.running && (
                <button
                  type="button"
                  onClick={() => void onResetArchiveCursor()}
                  className="h-8 px-2.5 text-xs font-medium text-[#6B7280] hover:text-[#14171A] cursor-pointer"
                >
                  Reset
                </button>
              )}
            </div>
          </div>

          {/* Parallel batch workers: one Stockfish engine per worker, one
              game per worker, same depth-12 analysis. Applies to both the
              archived and the Supabase batch buttons below. */}
          <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] px-3 py-2.5 space-y-1.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-[#14171A]">Batch analysis workers</span>
              <select
                aria-label="Batch analysis workers"
                value={batchWorkerChoice}
                disabled={isAnalyzing}
                onChange={(e) =>
                  onBatchWorkerChoiceChange(e.target.value as BatchWorkerChoice)
                }
                className="h-7 px-2 rounded-md bg-white border border-[#D1D5DB] text-xs text-[#14171A] disabled:opacity-50"
              >
                <option value="auto">
                  Auto ({resolveBatchPoolSize('auto')} workers)
                </option>
                <option value="1">1 worker</option>
                <option value="2">2 workers</option>
                <option value="4">4 workers</option>
              </select>
            </div>
            <p className="text-[11px] text-[#6B7280]">
              Auto uses {resolveBatchPoolSize('auto')} workers on this device (one core left
              free for the UI, max 6). Lower it to 1–2 if the laptop gets hot or feels
              slow — it only changes how many games run at once, never the analysis itself.
            </p>
          </div>

          {/* Offline access: how much of the library this device keeps
              for flights / no signal. The full library always lives in
              Supabase and is searchable from Review; the window only
              decides what is stored locally. Pinned games (saved from
              Review search results) are exempt from pruning whatever
              their date. Widening downloads the extra months once. */}
          <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] px-3 py-2.5 space-y-2 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-[#14171A]">Offline access</span>
              <select
                aria-label="Offline games window"
                value={String(offlineWindowDays)}
                disabled={offlineWindowBusy}
                onChange={(e) => onOfflineWindowChange(Number(e.target.value))}
                className="h-7 px-2 rounded-md bg-white border border-[#D1D5DB] text-xs text-[#14171A] disabled:opacity-50"
              >
                <option value="90">Last 3 months</option>
                <option value="180">Last 6 months</option>
                <option value="365">Last 12 months</option>
              </select>
            </div>
            <p className="text-[11px] text-[#6B7280]">
              {offlineWindowBusy
                ? 'Downloading the extra months for offline use…'
                : 'Only games in this window are stored on this device. A wider window means more storage and a slower first sync — the archive search in Review still reaches every game while you are online.'}
            </p>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[#374151] tabular-nums">
                <strong>{pinnedGamesCount}</strong>{' '}
                {pinnedGamesCount === 1 ? 'game' : 'games'} pinned for offline access
              </span>
              {pinnedGamesCount > 0 && (
                <button
                  type="button"
                  onClick={() => void onClearPinnedGames()}
                  className="px-2 py-1 text-[11px] font-medium text-[#6B7280] hover:text-[#14171A] cursor-pointer"
                >
                  Clear pins
                </button>
              )}
            </div>
          </div>

          {unanalyzedArchivedCount > 0 && (
            <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] px-3 py-2.5 space-y-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[#374151] tabular-nums">
                  <strong>{unanalyzedArchivedCount.toLocaleString()}</strong> archived{' '}
                  {unanalyzedArchivedCount === 1 ? 'game' : 'games'} not yet analyzed with Stockfish
                </span>
                <div className="flex items-center gap-1.5">
                  <select
                    aria-label="Archived games batch size"
                    value={archivedBatchChoice}
                    disabled={isAnalyzing}
                    onChange={(e) =>
                      setArchivedBatchChoice(
                        e.target.value as '100' | '250' | '500' | '1000' | 'all',
                      )
                    }
                    className="h-7 px-2 rounded-md bg-white border border-[#D1D5DB] text-xs text-[#14171A] disabled:opacity-50"
                  >
                    <option value="100">100 games</option>
                    <option value="250">250 games</option>
                    <option value="500">500 games</option>
                    <option value="1000">1,000 games</option>
                    <option value="all">
                      All ({unanalyzedArchivedCount.toLocaleString()})
                    </option>
                  </select>
                  <button
                    type="button"
                    disabled={isAnalyzing}
                    onClick={() =>
                      void onAnalyzeArchivedBatch(
                        archivedBatchChoice === 'all' ? null : Number(archivedBatchChoice),
                      )
                    }
                    className="h-7 px-3 rounded-md bg-[#14171A] text-xs font-semibold text-white hover:bg-[#2A2F36] disabled:opacity-50 cursor-pointer"
                  >
                    {isAnalyzing
                      ? 'Analyzing...'
                      : archivedBatchChoice === 'all'
                        ? `Analyze all (${unanalyzedArchivedCount.toLocaleString()})`
                        : `Analyze next ${Math.min(Number(archivedBatchChoice), unanalyzedArchivedCount)}`}
                  </button>
                </div>
              </div>
              <p className="text-[11px] text-[#6B7280]">
                Runs offline in your browser and saves every finished game automatically — stop anytime and resume later.
              </p>
            </div>
          )}

          {/* Analyze from Supabase: games live in Supabase, not locally —
              PGNs are fetched in chunks and only their analyses are kept. */}
          {isSignedIn && supabaseUnanalyzedCount === 0 && (
            <p className="text-xs text-[#6B7280]">All Supabase games analyzed.</p>
          )}

          {isSignedIn && supabaseUnanalyzedCount === null && (
            <p className="text-xs text-[#6B7280]">Checking Supabase…</p>
          )}

          {isSignedIn && supabaseUnanalyzedCount !== null && supabaseUnanalyzedCount > 0 && (
            <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] px-3 py-2.5 space-y-2 text-xs">
              <div className="text-xs font-semibold text-[#14171A]">Analyze from Supabase</div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[#374151] tabular-nums">
                  <strong>{supabaseUnanalyzedCount.toLocaleString()}</strong>{' '}
                  {supabaseUnanalyzedCount === 1 ? 'game' : 'games'} in Supabase not yet analyzed with Stockfish
                </span>
                <div className="flex items-center gap-1.5">
                  <select
                    aria-label="Supabase games batch size"
                    value={supabaseBatchChoice}
                    disabled={isAnalyzing}
                    onChange={(e) =>
                      setSupabaseBatchChoice(
                        e.target.value as '100' | '250' | '500' | '1000' | 'all',
                      )
                    }
                    className="h-7 px-2 rounded-md bg-white border border-[#D1D5DB] text-xs text-[#14171A] disabled:opacity-50"
                  >
                    <option value="100">100 games</option>
                    <option value="250">250 games</option>
                    <option value="500">500 games</option>
                    <option value="1000">1,000 games</option>
                    <option value="all">
                      All ({supabaseUnanalyzedCount.toLocaleString()})
                    </option>
                  </select>
                  <button
                    type="button"
                    disabled={isAnalyzing}
                    onClick={() =>
                      void onAnalyzeSupabaseBatch(
                        supabaseBatchChoice === 'all' ? null : Number(supabaseBatchChoice),
                      )
                    }
                    className="h-7 px-3 rounded-md bg-[#14171A] text-xs font-semibold text-white hover:bg-[#2A2F36] disabled:opacity-50 cursor-pointer"
                  >
                    {isAnalyzing
                      ? 'Analyzing...'
                      : supabaseBatchChoice === 'all'
                        ? `Analyze all from Supabase (${supabaseUnanalyzedCount.toLocaleString()})`
                        : `Analyze next ${Math.min(Number(supabaseBatchChoice), supabaseUnanalyzedCount)} from Supabase`}
                  </button>
                </div>
              </div>
              <p className="text-[11px] text-[#6B7280]">
                Runs in your browser and saves every finished game automatically — stop anytime and resume later. Games are fetched from Supabase as needed and only their analyses are kept.
              </p>
            </div>
          )}

          {archive.running && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-[#4B5563] tabular-nums">
                <span>
                  Fetching {archive.currentMonth || 'archives'} ({archive.doneMonths}/{archive.totalMonths})
                </span>
                <span>+{archive.addedGames} games added</span>
              </div>
              <div className="h-1.5 rounded-full bg-[#EFEFEA] overflow-hidden">
                <div
                  className="h-full bg-[#15803D] transition-all duration-300"
                  style={{ width: `${archivePct}%` }}
                />
              </div>
              <p className="text-[11px] text-[#6B7280]">
                Screen stays awake while syncing. If you switch apps on a phone, it auto-resumes when you come back.
              </p>
            </div>
          )}

          {archive.error && (
            <p className="text-xs text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] rounded-lg px-3 py-2">
              {archive.error}
            </p>
          )}
        </div>
      </section>

      {/* Player settings */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
        <div>
          <h2 className="text-base font-semibold text-[#14171A]">Player settings</h2>
          <p className="mt-0.5 text-xs text-[#6B7280]">
            Synced to your cloud account when signed in, and always cached locally in IndexedDB.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <label
              htmlFor="settings-username"
              className="block text-xs font-medium text-[#4B5563] mb-1.5"
            >
              Chess.com username
            </label>
            <input
              id="settings-username"
              type="text"
              value={username}
              onChange={(e) => onUsernameChange(e.target.value)}
              placeholder="YOUR_USERNAME"
              className="w-full h-10 px-3 text-sm font-mono bg-[#F8F8F6] border border-[#E5E5E0] rounded-lg text-[#14171A] focus:bg-white focus:border-[#14171A] focus:outline-none"
            />
          </div>

          <div>
            <label
              htmlFor="settings-analysis-scope"
              className="block text-xs font-medium text-[#4B5563] mb-1.5"
            >
              Games to analyze
            </label>
            <select
              id="settings-analysis-scope"
              value={analysisScope}
              onChange={(e) => onAnalysisScopeChange(e.target.value as AnalysisScope)}
              className="w-full h-10 px-3 text-sm bg-[#F8F8F6] border border-[#E5E5E0] rounded-lg text-[#14171A] focus:bg-white focus:border-[#14171A] focus:outline-none"
            >
              <option value="last_3_months">Last 3 months (all games)</option>
              <option value="last_1_month">Last 1 month (all games)</option>
              <option value="last_20">Last 20 games</option>
              <option value="last_50">Last 50 games</option>
              <option value="last_100">Last 100 games</option>
            </select>
          </div>
        </div>

        <div className="pt-2 border-t border-[#EFEFEA] space-y-2">
          <label
            htmlFor="settings-lichess-username"
            className="block text-xs font-medium text-[#4B5563]"
          >
            Lichess username (optional)
          </label>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              id="settings-lichess-username"
              type="text"
              value={lichessUsername}
              onChange={(e) => onLichessUsernameChange(e.target.value)}
              placeholder="LICHESS_USERNAME"
              className="flex-1 h-9 px-3 text-sm font-mono bg-[#F8F8F6] border border-[#E5E5E0] rounded-lg text-[#14171A] focus:bg-white focus:border-[#14171A] focus:outline-none"
            />
            <button
              type="button"
              disabled={importingLichess || !lichessUsername.trim()}
              onClick={() => void handleImportLichess()}
              className="h-9 inline-flex items-center justify-center gap-1.5 px-3.5 text-xs font-semibold bg-white text-[#14171A] border border-[#D1D5DB] rounded-lg hover:bg-[#F6F6F4] disabled:opacity-45 cursor-pointer shrink-0"
            >
              <RefreshCw size={12} className={importingLichess ? 'animate-spin' : ''} />
              {importingLichess ? 'Importing...' : 'Import Lichess (30)'}
            </button>
          </div>
          {lichessStatus && <p className="text-xs text-[#4B5563]">{lichessStatus}</p>}
        </div>
      </section>

      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
        <div>
          <h2 className="text-base font-semibold text-[#14171A]">Data backup &amp; storage</h2>
          <p className="mt-0.5 text-xs text-[#6B7280]">
            Export or restore all games, analyses, explanations, tags, thought notes, puzzle progress, snapshots, plans, and chat history.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => void handleExport()}
            className="h-9 inline-flex items-center gap-1.5 px-4 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer"
          >
            <Download size={13} />
            Export data (JSON)
          </button>

          <input
            ref={fileInputRef}
            type="file"
            accept="application/json,.json"
            onChange={(e) => void handleImportChange(e)}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="h-9 inline-flex items-center gap-1.5 px-4 text-xs font-semibold bg-white text-[#14171A] border border-[#D1D5DB] rounded-lg hover:bg-[#F6F6F4] cursor-pointer"
          >
            <Upload size={13} />
            Import data
          </button>

          <button
            type="button"
            onClick={() => void handleClear()}
            className={`h-9 inline-flex items-center gap-1.5 px-4 text-xs font-semibold rounded-lg cursor-pointer transition-colors ${
              confirmClear
                ? 'bg-[#DC2626] text-white hover:bg-[#B91C1C]'
                : 'bg-[#FEF2F2] text-[#991B1B] border border-[#FECACA] hover:bg-[#FEE2E2]'
            }`}
          >
            <Trash2 size={13} />
            {confirmClear ? 'Confirm clear local data' : 'Clear local data'}
          </button>
        </div>

        {statusMessage && (
          <p className="text-xs font-medium text-[#374151]">{statusMessage}</p>
        )}
      </section>

      {/* Slice E — storage health */}
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
        <div>
          <h2 className="text-base font-semibold text-[#14171A] flex items-center gap-2">
            <HardDrive size={16} className="text-[#5C6470]" />
            Storage health
          </h2>
          <p className="mt-0.5 text-xs text-[#6B7280] leading-relaxed">
            Local IndexedDB usage, library size, sync status, and queued offline changes.
          </p>
        </div>

        {!storageHealth ? (
          <p className="text-xs text-[#6B7280]">Loading storage info…</p>
        ) : (
          <>
            {storageHealth.capWarning && (
              <p className="text-xs text-[#92400E] bg-[#FFFBEB] border border-[#FDE68A] rounded-lg px-3 py-2 flex items-start gap-2">
                <AlertTriangle size={13} className="shrink-0 mt-0.5" />
                <span>
                  Showing first 12,500 — some older data not synced. The last cloud pull hit its
                  limit for {storageHealth.capWarning.collections.join(', ')}. Older data stays
                  local-only until the library shrinks below the cap.
                </span>
              </p>
            )}

            {storageNearLimit && (
              <p className="text-xs text-[#991B1B] bg-[#FEF2F2] border border-[#FECACA] rounded-lg px-3 py-2 flex items-start gap-2">
                <AlertTriangle size={13} className="shrink-0 mt-0.5" />
                <span>
                  Browser storage is over 80% full. Export a backup (above) before the browser
                  starts evicting data, and consider clearing old analyses.
                </span>
              </p>
            )}

            {storageQuotaUnknown && (
              <p className="text-xs text-[#92400E] bg-[#FFFBEB] border border-[#FDE68A] rounded-lg px-3 py-2">
                This browser did not report a storage quota — common on iOS Safari, where data can
                be evicted under storage pressure without warning. Export a backup regularly.
              </p>
            )}
          </>
        )}
      </section>

      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#14171A] flex items-center gap-2">
              <WifiOff size={15} className="text-[#5C6470]" />
              Offline mode
            </h2>
            <p className="mt-0.5 text-xs text-[#6B7280] leading-relaxed">
              The app and Stockfish WASM engine (1.8 MB) are cached automatically for offline use.
            </p>
          </div>
          <PWAInstallButton />
        </div>
        <p className="text-xs text-[#4B5563] leading-relaxed">
          Works offline: saved games, Stockfish analysis, drills, Profile and Plan. Needs internet:
          fetching new games, cloud sync, new Lichess puzzles, and AI explanations.
        </p>
      </section>
    </div>
  );
}
