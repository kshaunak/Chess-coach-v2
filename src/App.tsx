import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle } from 'lucide-react';
import {
  COACH_CHAT_HISTORY_LIMIT,
  INACTIVITY_REMINDER_DAYS,
  MODEL,
  POSITION_QUESTION_DEPTH,
  POSITION_QUESTION_MULTIPV,
  TAG_BATCH_SIZE,
} from './config.ts';
import { onAuthStateChanged, type User } from 'firebase/auth';
import {
  ChessComApiError,
  extractGameId,
  fetchChessComArchives,
  fetchChessComMonthGames,
  fetchChessComPlayerStats,
  fetchLatestChessComGames,
  fetchRecentChessComGames,
} from './services/chessComApi.ts';
import { fetchRecentLichessGames } from './services/lichessApi.ts';
import { auth, signInWithGoogle, signOutUser } from './firebase.ts';
import {
  isCloudWritesPaused,
  pullAllCloudData,
  pushAnalysisToCloud,
  pushGameToCloud,
  pushLocalSnapshotToCloud,
  pushNewAnalysesBatchToCloud,
  pushNewGamesBatchToCloud,
  pushNoteToCloud,
  pushPlanToCloud,
  pushPuzzleProgressToCloud,
  pushSnapshotToCloud,
  pushTrainingProgressToCloud,
  safeDocId,
  saveCloudSettings,
  type CloudUserSettings,
} from './services/cloudSync.ts';
import {
  processOutbox,
  queueAnalysisForSync,
  queueGameForSync,
  queueNoteForSync,
  queuePlanForSync,
  queuePuzzleProgressForSync,
  queueSettingsForSync,
  queueSnapshotForSync,
  queueTagForSync,
  queueThoughtForSync,
  queueTrainingProgressForSync,
} from './services/offlineOutbox.ts';
// Games and analyses live in Supabase Postgres now; the browser reaches it
// only through the Vercel proxy. Real supabaseSync.ts API (result objects,
// ISO timestamps — see src/services/supabaseSync.ts):
//   deltaSync(sinceIso: string | null): Promise<SupabaseSyncResult<DeltaSyncData>>
//   fetchGames(ids: string[]): Promise<SupabaseSyncResult<FetchedGamesData>>
//   fetchRecentGames(limit?, offset?): Promise<SupabaseSyncResult<FetchedGamesData>>
//     — newest first, pages through older games; the cache fill uses it
//   ensureLocalCache(days?): Promise<SupabaseSyncResult<PruneResult>>
//     — trims the local library to the user's chosen offline window,
//       keeping pinned games; ensureThreeMonthCache() is the 90-day alias
//   fillCacheWindow(days?): Promise<SupabaseSyncResult<{games, analyses}>>
//     — pages fetch-recent until the local cache reaches the window
//   searchArchiveGames(filters, limit?, offset?)
//     — headers-only search of the whole Supabase library
//   pushGame(game) / pushAnalysis(result): Promise<SupabaseSyncResult<...>> (via cloudSync.ts)
// Last-sync cursor lives in IndexedDB meta (db.ts), not in supabaseSync.ts.
import {
  DEFAULT_OFFLINE_WINDOW_DAYS,
  deltaSync,
  ensureLocalCache,
  fetchAggregates,
  fetchCloudCounts,
  fetchGames,
  fillCacheWindow,
  getOfflineWindowDays,
  getPlayerProfile,
  setOfflineWindowDays,
  fetchUnanalyzedGameIds,
  recomputeCoachProfile,
} from './services/supabaseSync.ts';
import type { ArchiveSearchHit } from './services/supabaseSync.ts';
import { ArchiveSearchPanel } from './components/ArchiveSearchPanel.tsx';
import { StockfishEngineWorker } from './services/engineWorker.ts';
import {
  DEFAULT_BATCH_WORKER_CHOICE,
  isBatchWorkerChoice,
  resolveBatchPoolSize,
  StockfishEnginePool,
  type BatchWorkerChoice,
} from './services/enginePool.ts';
import {
  ANALYSIS_DEPTH,
  analyzeParsedGame,
  classifyMoveNature,
  computeAnalysisSummary,
  isMissedWin,
  parseGameForAnalysis,
} from './services/analysisService.ts';
import {
  clearAllData,
  clearChatMessages,
  exportAllData,
  getAllChatMessages,
  getAllLichessThemeStats,
  getAllPlans,
  getAllPuzzleProgress,
  getAllSnapshots,
  getAnalysisIds,
  getAnalysisPage,
  getAnalysisResult,
  getCoachSummary,
  getCounts,
  getExplanationsForGames,
  getGameHeadersPage,
  getGameIds,
  getGameFullEval,
  getGameRecord,
  getLastActivity,
  getLastSupabaseSyncAt,
  getMeta,
  getPinnedGameIds,
  getTagsForGames,
  getThoughtPatterns,
  getThoughtsForGames,
  getTodayKey,
  getUnanalyzedGameHeaders,
  importAllData,
  makeMoveKey,
  saveAnalysisResult,
  saveChatMessage,
  saveCoachSummary,
  saveExplanationRecord,
  saveGameFullEval,
  saveGameRecord,
  saveGameRecordsBatch,
  saveLichessThemeStat,
  savePlan,
  savePuzzleProgress,
  saveSnapshot,
  saveTagRecords,
  saveThoughtNote,
  saveThoughtPatterns,
  setLastSupabaseSyncAt,
  setMeta,
  setPinnedGameIds,
  toGameHeader,
  touchLastActivity,
} from './services/db.ts';
import { geminiQueue, type GeminiQueueState } from './services/geminiQueue.ts';
import { carryOverIncompleteTasks } from './services/coachLoop.ts';
import {
  recordTrainingActivity,
  type TrainingKind,
} from './services/weeklyCheckIn.ts';
import {
  derivePlayerCoachContext,
  determineGamePhase,
  requestCoachChat,
  requestCoachSummary,
  requestMoveExplanation,
  requestPositionAnswer,
  requestTagBatch,
  requestThoughtPatterns,
  requestWeeklyPlan,
  requestWeeklyReview,
  type PlayerCoachContext,
} from './services/coachExplanation.ts';
import {
  computeProfileAnalytics,
  computeWeeklyComparison,
} from './services/profileService.ts';
import {
  ARCHIVE_NOT_LOADED_MESSAGE,
  formatArchiveLine,
  parseArchiveSummary,
  type ArchiveSummary,
} from './services/archiveSummary.ts';
import {
  buildArchiveCoachProfile,
  isStaleCoachSummary,
} from './services/archiveCoachProfile.ts';
import { SummaryMetrics } from './components/SummaryMetrics.tsx';
import { BlunderList } from './components/BlunderList.tsx';
import { BoardInspector } from './components/BoardInspector.tsx';
import { GameReviewPanel } from './components/GameReviewPanel.tsx';
import { PostGameDebriefPanel } from './components/PostGameDebriefPanel.tsx';
import { AnalysisProgressBar } from './components/AnalysisProgressBar.tsx';
// Heavy tabs are lazy-loaded so the first paint (Review) does not pay for
// Profile charts, Train drills, Plan, Openings, Coach or PlayBots up front.
// Review stays eager: it is the landing tab.
const ProfileTab = lazy(() =>
  import('./components/ProfileTab.tsx').then((m) => ({ default: m.ProfileTab })),
);
const TrainTab = lazy(() =>
  import('./components/TrainTab.tsx').then((m) => ({ default: m.TrainTab })),
);
const PlanTab = lazy(() =>
  import('./components/PlanTab.tsx').then((m) => ({ default: m.PlanTab })),
);
const OpeningsTab = lazy(() =>
  import('./components/OpeningsTab.tsx').then((m) => ({ default: m.OpeningsTab })),
);
const CoachTab = lazy(() =>
  import('./components/CoachTab.tsx').then((m) => ({ default: m.CoachTab })),
);
const AnalysisAndLocalBoard = lazy(() =>
  import('./components/AnalysisAndLocalBoard.tsx').then((m) => ({
    default: m.AnalysisAndLocalBoard,
  })),
);
import { WeeklyPrescriptionPanel } from './components/WeeklyPrescriptionPanel.tsx';
import {
  SettingsTab,
  type AnalysisScope,
  type ArchiveSyncState,
  type CloudStatusState,
} from './components/SettingsTab.tsx';
import {
  applyCloudPuzzleRating,
  loadPuzzleRating,
  PUZZLE_ELO_CHANGE_EVENT,
} from './utils/puzzleRating.ts';
import {
  BOARD_THEMES,
  BOARD_THEME_CHANGE_EVENT,
  getBoardThemeId,
  setBoardThemeId,
  type BoardThemeId,
} from './utils/boardTheme.ts';
import {
  getSoundEnabled,
  setSoundEnabled,
  SOUND_CHANGE_EVENT,
} from './utils/soundEffects.ts';
import { useWakeLock } from './utils/wakeLock.ts';
import { enrichCloudFlaggedMove } from './utils/cloudMovePosition.ts';
import { countFullEvalEntries, mergeFullEvalRecords } from './utils/fullEval.ts';
import { PWAInstallButton } from './components/PWAInstallButton.tsx';
import { OfflineIndicator } from './components/OfflineIndicator.tsx';
import type {
  AnalysisProgress,
  AppTab,
  ChatMessage,
  ChessComRatings,
  ChessComRawGame,
  CoachSummaryRecord,
  EvaluatedMove,
  GameAnalysisResult,
  GameFullEvalRecord,
  IssueFilter,
  LichessThemeStat,
  MoveExplanation,
  MoveTagRecord,
  ProgressSnapshot,
  PuzzleProgress,
  SortOption,
  StoredGameHeader,
  StoredGameRecord,
  ThoughtNoteRecord,
  ThoughtPatternsRecord,
  WeeklyPlan,
} from './types/chess.ts';

const DEFAULT_USERNAME = 'YOUR_USERNAME';
const DEFAULT_ANALYSIS_SCOPE: AnalysisScope = 'last_3_months';
/** First page size for the game/analysis library at startup and per Load more. */
const LIBRARY_PAGE_SIZE = 50;

function resolveScopeParams(scope: AnalysisScope): { maxDaysAgo: number | null; limit: number | null; label: string } {
  switch (scope) {
    case 'last_3_months':
      return { maxDaysAgo: 90, limit: null, label: 'last 3 months' };
    case 'last_1_month':
      return { maxDaysAgo: 30, limit: null, label: 'last 1 month' };
    case 'last_20':
      return { maxDaysAgo: null, limit: 20, label: 'last 20 games' };
    case 'last_50':
      return { maxDaysAgo: null, limit: 50, label: 'last 50 games' };
    case 'last_100':
      return { maxDaysAgo: null, limit: 100, label: 'last 100 games' };
  }
}

const TABS: Array<{ id: AppTab; label: string }> = [
  { id: 'review', label: 'Review' },
  { id: 'profile', label: 'Profile' },
  { id: 'train', label: 'Train' },
  { id: 'plan', label: 'Plan' },
  { id: 'openings', label: 'Openings' },
  { id: 'coach', label: 'Coach' },
  { id: 'settings', label: 'Settings' },
];

const IDLE_PROGRESS: AnalysisProgress = {
  phase: 'idle',
  message: '',
  currentGameIndex: 0,
  totalGames: 0,
  currentGameOpponent: '',
  currentMoveIndex: 0,
  totalMovesInGame: 0,
  completedSteps: 0,
  totalSteps: 0,
  percent: 0,
  cachedCount: 0,
};

interface ErrorBannerState {
  title: string;
  message: string;
  detail?: string;
  isCors?: boolean;
}

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('review');
  const [username, setUsername] = useState(DEFAULT_USERNAME);
  // Live Chess.com ratings (rapid/blitz/bullet/daily) for the current
  // username, fetched from api.chess.com on load / username change. This
  // is the coach's highest-priority rating source: snapshots and analysed
  // games go stale (they once told the coach blitz was 967 when the live
  // rating was 1144). Null until fetched, or when no real username is set.
  const [liveRatings, setLiveRatings] = useState<ChessComRatings | null>(null);
  const [analysisScope, setAnalysisScope] = useState<AnalysisScope>(DEFAULT_ANALYSIS_SCOPE);
  // Parallel batch analysis: 'auto' resolves from hardwareConcurrency
  // (one core left free, max 6 workers); 1/2/4 pin the pool size down for
  // a weak machine or a hot laptop. Local device preference, not cloud.
  const [batchWorkerChoice, setBatchWorkerChoice] =
    useState<BatchWorkerChoice>(DEFAULT_BATCH_WORKER_CHOICE);
  const [gameResults, setGameResults] = useState<GameAnalysisResult[]>([]);
  const [storedGames, setStoredGames] = useState<Record<string, StoredGameHeader>>({});
  const [explanations, setExplanations] = useState<Record<string, MoveExplanation>>({});
  const [tags, setTags] = useState<Record<string, MoveTagRecord>>({});
  const [thoughts, setThoughts] = useState<Record<string, ThoughtNoteRecord>>({});
  const [puzzleProgress, setPuzzleProgress] = useState<Record<string, PuzzleProgress>>({});
  const [lichessStats, setLichessStats] = useState<LichessThemeStat[]>([]);
  const [snapshots, setSnapshots] = useState<ProgressSnapshot[]>([]);
  const [plans, setPlans] = useState<WeeklyPlan[]>([]);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [coachSummary, setCoachSummary] = useState<CoachSummaryRecord | null>(null);
  const [thoughtPatterns, setThoughtPatterns] = useState<ThoughtPatternsRecord | null>(null);
  const [lastActivityAt, setLastActivityAt] = useState<number | null>(null);

  const [queueState, setQueueState] = useState<GeminiQueueState>(() => geminiQueue.getState());
  const [progress, setProgress] = useState<AnalysisProgress>(IDLE_PROGRESS);
  const [error, setError] = useState<ErrorBannerState | null>(null);

  // Review tab state
  const [reviewMode, setReviewMode] = useState<'mistakes' | 'games'>('mistakes');
  const [fullEvalVersion, setFullEvalVersion] = useState(0);
  const [filter, setFilter] = useState<IssueFilter>('all');
  const [sortBy, setSortBy] = useState<SortOption>('drop_desc');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedMoveId, setSelectedMoveId] = useState<string | null>(null);
  const [explainingKey, setExplainingKey] = useState<string | null>(null);
  const [explainErrors, setExplainErrors] = useState<Record<string, string>>({});
  // Tranche 3 — post-game debrief drill handed from Review to Train.
  const [debriefDrillMove, setDebriefDrillMove] = useState<EvaluatedMove | null>(null);

  // Profile tab state
  const [profileTimeClass, setProfileTimeClass] = useState<string>('all');
  const [isTagging, setIsTagging] = useState(false);
  const [taggingProgress, setTaggingProgress] = useState<{
    done: number;
    total: number;
    message: string;
  } | null>(null);
  const [tagError, setTagError] = useState<string | null>(null);
  const [isSummarizing, setIsSummarizing] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [isAnalyzingThoughts, setIsAnalyzingThoughts] = useState(false);
  const [thoughtPatternsError, setThoughtPatternsError] = useState<string | null>(null);

  // Plan tab state
  const [isGeneratingPlan, setIsGeneratingPlan] = useState(false);
  const [isGeneratingReview, setIsGeneratingReview] = useState(false);
  const [planError, setPlanError] = useState<string | null>(null);

  // Coach tab state
  const [pendingFen, setPendingFen] = useState<string | null>(null);
  const [isChatBusy, setIsChatBusy] = useState(false);
  const [chatStatus, setChatStatus] = useState('');
  const [chatError, setChatError] = useState<string | null>(null);

  const [coachUser, setCoachUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(true);
  const [autoSyncAnalyze, setAutoSyncAnalyze] = useState(false);
  const [autoOpenLastGame, setAutoOpenLastGame] = useState(false);
  const [lichessUsername, setLichessUsername] = useState('');
  const [lastAutoSyncAt, setLastAutoSyncAt] = useState<number | null>(null);
  const [pendingAutoGamesCount, setPendingAutoGamesCount] = useState(0);
  const [latestAutoGameId, setLatestAutoGameId] = useState<string | null>(null);
  const [requestedReviewGameId, setRequestedReviewGameId] = useState<string | null>(null);
  const [cloudStatus, setCloudStatus] = useState<CloudStatusState>({
    authReady: false,
    userEmail: null,
    userDisplayName: null,
    syncing: false,
    lastSyncAt: null,
    error: null,
    cloudGamesCount: 0,
    cloudAnalysesCount: 0,
  });
  /** Manual coach-profile refresh (Coach tab button): while it runs, any
      error, when it last succeeded, and the fresh rating/aim to show in
      the "last refreshed" note. The stored profile is what the coach
      reads, so a success here needs no other client state change. */
  const [profileRefreshing, setProfileRefreshing] = useState(false);
  const [profileRefreshError, setProfileRefreshError] = useState<string | null>(null);
  const [profileLastRefreshedAt, setProfileLastRefreshedAt] = useState<number | null>(null);
  const [profileLastRating, setProfileLastRating] = useState<number | null>(null);
  const [profileLastAim, setProfileLastAim] = useState<number | null>(null);
  /**
   * Full-archive summary (`profile.archive`, parsed via
   * parseArchiveSummary) for every summary tab. Loaded once per session
   * after sign-in and refreshed after a cloud sync and after a manual
   * coach-profile recompute. Null until the first load succeeds — tabs
   * show their own not-loaded state meanwhile, never loaded-games
   * numbers.
   */
  const [archiveSummary, setArchiveSummary] = useState<ArchiveSummary | null>(null);
  /**
   * True once an archive load has been attempted (success or not). Tabs
   * need this to tell "still loading" apart from "no archive exists":
   * a null summary with this false means loading, with this true means
   * genuinely absent (brand-new user / failed load).
   */
  const [archiveSummaryLoaded, setArchiveSummaryLoaded] = useState(false);
  /**
   * Exact Supabase counts from the server `counts` action, set ONLY by
   * refreshCloudCounts on success. This is the one place the displayed
   * cloud figures may come from, besides the stored archive summary
   * below. `cloudStatus.cloudGamesCount` is deliberately NOT a display
   * figure: it tracks the known-ids cache (only the ids a sync touched,
   * ~500 after the first-run fill), and showing it as the cloud total
   * is how the app got stuck on "502" — including the push-success
   * callbacks that keep overwriting it with the cache size.
   */
  const [serverCloudCounts, setServerCloudCounts] = useState<{
    games: number;
    analyses: number;
  } | null>(null);
  /** Last `counts` failure, if any — surfaced in Settings with a retry. */
  const [cloudCountsError, setCloudCountsError] = useState<string | null>(null);
  /**
   * Cloud figures shown in Settings and the archive-search card. Order:
   * exact server counts → the stored full-archive summary (Profile
   * already proves it loads: gamesTotal / gamesAnalysed) → null, in
   * which case the UI says the count couldn't be loaded and offers a
   * retry instead of showing a wrong number.
   */
  const displayCloudCounts = useMemo(() => {
    if (serverCloudCounts) {
      return { games: serverCloudCounts.games, analyses: serverCloudCounts.analyses };
    }
    const games = archiveSummary?.gamesTotal ?? archiveSummary?.gamesAnalysed ?? null;
    const analyses = archiveSummary?.gamesAnalysed ?? null;
    if (games !== null && analyses !== null) return { games, analyses };
    return null;
  }, [serverCloudCounts, archiveSummary]);
  /**
   * The `cloud` object Settings receives: sync state from cloudStatus,
   * but the two counts from displayCloudCounts (0 while none is
   * available — Settings hides them behind cloudCountsReady).
   */
  const cloudStatusForDisplay = useMemo(
    () => ({
      ...cloudStatus,
      cloudGamesCount: displayCloudCounts?.games ?? 0,
      cloudAnalysesCount: displayCloudCounts?.analyses ?? 0,
    }),
    [cloudStatus, displayCloudCounts],
  );
  const [archiveSync, setArchiveSync] = useState<ArchiveSyncState>({
    running: false,
    currentMonth: '',
    doneMonths: 0,
    totalMonths: 0,
    addedGames: 0,
    completed: false,
    cursor: null,
    error: null,
    autoResumePending: false,
  });
  const [dbHydrated, setDbHydrated] = useState(false);
  // Non-fatal hydration failures, by store label (e.g. ['analyses', 'tags']).
  // Shown as a warning banner; the app still loads with whatever succeeded.
  const [hydrateWarnings, setHydrateWarnings] = useState<string[]>([]);
  // Library totals from IndexedDB counts — the source of truth for badges.
  // gameResults/storedGames only ever hold the loaded pages (see below).
  const [totalGamesCount, setTotalGamesCount] = useState(0);
  const [totalAnalysesCount, setTotalAnalysesCount] = useState(0);
  // Supabase games with no Stockfish analysis yet; null while unknown.
  const [supabaseUnanalyzedCount, setSupabaseUnanalyzedCount] = useState<number | null>(null);
  // Offline balance: the local cache keeps a rolling window of recent
  // games (default 90 days) for offline use; pinned games are exempt
  // from pruning whatever their date. Device preference, not cloud.
  const [offlineWindowDays, setOfflineWindowDaysState] = useState<number>(
    DEFAULT_OFFLINE_WINDOW_DAYS,
  );
  const [pinnedGameIds, setPinnedGameIdsState] = useState<ReadonlySet<string>>(new Set());
  const [cacheWindowBusy, setCacheWindowBusy] = useState(false);
  // Archive search: gameId currently being fetched/analysed for opening.
  const [archiveOpeningGameId, setArchiveOpeningGameId] = useState<string | null>(null);
  // Bump to force the archive search panel to re-query Supabase so its
  // `hasAnalysis` labels flip once fresh analyses land — after an
  // analysis run finishes, or after the delta sync pulls new analyses
  // down. Without this the panel's identical-query guard keeps showing
  // the labels from when it first loaded.
  const [archiveRefreshToken, setArchiveRefreshToken] = useState(0);
  // Single-game analysis upgrade in flight (Review → "Re-analyse at d14/d18").
  // The ref mirrors the state so the handler can guard against a second
  // upgrade starting before the state update has rendered.
  const [reanalyzingGame, setReanalyzingGame] = useState<{ gameId: string; depth: number } | null>(null);
  const reanalyzingGameRef = useRef<{ gameId: string; depth: number } | null>(null);
  const reanalyzeControllerRef = useRef<AbortController | null>(null);
  const [libraryPagesLoaded, setLibraryPagesLoaded] = useState(0);
  const [isLoadingMoreGames, setIsLoadingMoreGames] = useState(false);

  const engineRef = useRef<StockfishEngineWorker | null>(null);
  const batchPoolRef = useRef<StockfishEnginePool | null>(null);
  const coachEngineRef = useRef<StockfishEngineWorker | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const chatAbortRef = useRef<AbortController | null>(null);
  const archiveAbortRef = useRef<AbortController | null>(null);
  const archiveUserPausedRef = useRef(false);
  // One-shot guard for the stale-summary auto-regeneration below: a
  // stored summary written from a handful of loaded games is
  // regenerated once from the full archive when the archive loads, and
  // never again in this session. A failed attempt is not retried
  // automatically — the Generate button stays available.
  const summaryAutoRegenAttemptedRef = useRef(false);
  const knownCloudGameIdsRef = useRef<Set<string>>(new Set());
  const knownCloudAnalysisIdsRef = useRef<Set<string>>(new Set());
  const autoSyncBusyRef = useRef(false);
  const lastAutoCheckMsRef = useRef(0);
  const suppressCloudEchoRef = useRef(false);

  const isAnalyzing =
    progress.phase === 'fetching' ||
    progress.phase === 'initializing_engine' ||
    progress.phase === 'analyzing';

  useWakeLock(isAnalyzing || archiveSync.running);

  // Hydrate safely: every source is read independently (Promise.allSettled),
  // so one corrupt store can no longer abort the whole startup or leave
  // dbHydrated false forever. Only the FIRST page of games/analyses is loaded
  // into state (LIBRARY_PAGE_SIZE most recent); totals come from cheap
  // IndexedDB counts and older pages load on demand via handleLoadMoreGames.
  // Explanations/tags/thoughts are loaded only for the loaded games.
  const hydrateFromDb = useCallback(async () => {
    const failed: string[] = [];
    const valueOf = <T,>(r: PromiseSettledResult<T>, label: string): T | null => {
      if (r.status === 'fulfilled') return r.value;
      failed.push(label);
      console.warn(`[ChessCoach] Failed to load "${label}" from IndexedDB:`, r.reason);
      return null;
    };

    const results = await Promise.allSettled([
      getMeta<string>('username'),
      getMeta<AnalysisScope>('analysis_scope'),
      getAllLichessThemeStats(),
      getAllSnapshots(),
      getAllPlans(),
      getAllChatMessages(),
      getCoachSummary(),
      getThoughtPatterns(),
      getLastActivity(),
      getMeta<boolean>('auto_sync_enabled'),
      getMeta<boolean>('auto_sync_analyze'),
      getMeta<number>('last_auto_sync_at'),
      getMeta<string>('archive_cursor'),
      getMeta<boolean>('archive_completed'),
      getMeta<boolean>('archive_auto_resume'),
      getMeta<boolean>('auto_open_last_game'),
      getMeta<string>('lichess_username'),
      getAllPuzzleProgress(),
      getGameHeadersPage(LIBRARY_PAGE_SIZE, 0),
      getAnalysisPage(LIBRARY_PAGE_SIZE, 0),
      getCounts(),
      getMeta<string>('batch_worker_choice'),
    ]);
    const [
      storedUser,
      storedScope,
      storedLichess,
      storedSnapshots,
      storedPlans,
      storedChat,
      storedSummary,
      storedThoughtPatterns,
      storedLastActivity,
      storedAutoSyncEnabled,
      storedAutoSyncAnalyze,
      storedLastAutoSyncAt,
      storedArchiveCursor,
      storedArchiveCompleted,
      storedArchiveAutoResume,
      storedAutoOpenLastGame,
      storedLichessUsername,
      storedPuzzles,
      firstGamePage,
      firstAnalysisPage,
      counts,
      storedBatchWorkerChoice,
    ] = [
      valueOf(results[0], 'username'),
      valueOf(results[1], 'analysis_scope'),
      valueOf(results[2], 'lichess_stats'),
      valueOf(results[3], 'snapshots'),
      valueOf(results[4], 'plans'),
      valueOf(results[5], 'chat'),
      valueOf(results[6], 'coach_summary'),
      valueOf(results[7], 'thought_patterns'),
      valueOf(results[8], 'last_activity'),
      valueOf(results[9], 'auto_sync_enabled'),
      valueOf(results[10], 'auto_sync_analyze'),
      valueOf(results[11], 'last_auto_sync_at'),
      valueOf(results[12], 'archive_cursor'),
      valueOf(results[13], 'archive_completed'),
      valueOf(results[14], 'archive_auto_resume'),
      valueOf(results[15], 'auto_open_last_game'),
      valueOf(results[16], 'lichess_username'),
      valueOf(results[17], 'puzzles'),
      valueOf(results[18], 'games'),
      valueOf(results[19], 'analyses'),
      valueOf(results[20], 'counts'),
      valueOf(results[21], 'batch_worker_choice'),
    ];

    if (storedUser) setUsername(storedUser);
    if (isBatchWorkerChoice(storedBatchWorkerChoice)) {
      setBatchWorkerChoice(storedBatchWorkerChoice);
    }
    if (typeof storedAutoSyncEnabled === 'boolean') setAutoSyncEnabled(storedAutoSyncEnabled);
    if (typeof storedAutoSyncAnalyze === 'boolean') setAutoSyncAnalyze(storedAutoSyncAnalyze);
    if (typeof storedAutoOpenLastGame === 'boolean') setAutoOpenLastGame(storedAutoOpenLastGame);
    if (typeof storedLichessUsername === 'string') setLichessUsername(storedLichessUsername);
    if (typeof storedLastAutoSyncAt === 'number') setLastAutoSyncAt(storedLastAutoSyncAt);
    if (storedArchiveCursor || storedArchiveCompleted || storedArchiveAutoResume) {
      const completed = Boolean(storedArchiveCompleted);
      setArchiveSync((prev) => ({
        ...prev,
        cursor: storedArchiveCursor ?? prev.cursor,
        completed,
        autoResumePending: Boolean(storedArchiveAutoResume && !completed),
      }));
    }
    if (
      storedScope === 'last_3_months' ||
      storedScope === 'last_1_month' ||
      storedScope === 'last_20' ||
      storedScope === 'last_50' ||
      storedScope === 'last_100'
    ) {
      setAnalysisScope(storedScope);
    }
    if (storedLichess) setLichessStats(storedLichess);
    if (storedSnapshots) setSnapshots(storedSnapshots);
    if (storedPlans) setPlans(storedPlans);
    if (storedChat) setChatMessages(storedChat);
    setCoachSummary(storedSummary);
    setThoughtPatterns(storedThoughtPatterns);
    setLastActivityAt(storedLastActivity);
    if (storedPuzzles) setPuzzleProgress(storedPuzzles);

    // Library totals (cheap counts) + first page only.
    if (counts) {
      setTotalGamesCount(counts.games);
      setTotalAnalysesCount(counts.analyses);
    }
    const firstGameHeaders = firstGamePage?.items ?? [];
    const firstAnalyses = firstAnalysisPage?.items ?? [];
    const storedGamesMap: Record<string, StoredGameHeader> = {};
    for (const rec of firstGameHeaders) {
      storedGamesMap[rec.gameId] = rec;
    }
    setGameResults(firstAnalyses);
    setStoredGames(storedGamesMap);
    setLibraryPagesLoaded(1);

    // Move-level notes only for the loaded games, via the by-gameId index.
    const loadedGameIds = Array.from(
      new Set([...firstGameHeaders.map((g) => g.gameId), ...firstAnalyses.map((g) => g.gameId)]),
    );
    if (loadedGameIds.length > 0) {
      const moveResults = await Promise.allSettled([
        getExplanationsForGames(loadedGameIds),
        getTagsForGames(loadedGameIds),
        getThoughtsForGames(loadedGameIds),
      ]);
      const loadedExplanations = valueOf(moveResults[0], 'explanations');
      const loadedTags = valueOf(moveResults[1], 'tags');
      const loadedThoughts = valueOf(moveResults[2], 'thoughts');
      setExplanations(loadedExplanations ?? {});
      setTags(loadedTags ?? {});
      setThoughts(loadedThoughts ?? {});
    } else {
      setExplanations({});
      setTags({});
      setThoughts({});
    }

    try {
      await geminiQueue.refreshDailyCount();
    } catch (err) {
      console.warn('[ChessCoach] Failed to refresh Gemini daily count:', err);
    }
    setHydrateWarnings(failed);
    // Always reached, even on partial failure: the app must never sit on an
    // empty-state screen pretending there is no data.
    setDbHydrated(true);
  }, []);

  // Load the next page of games + analyses and merge it into state (deduped
  // by gameId, newest first). Older pages load on demand; nothing here loads
  // the whole library.
  const handleLoadMoreGames = useCallback(async () => {
    if (isLoadingMoreGames || !dbHydrated) return;
    setIsLoadingMoreGames(true);
    try {
      const offset = libraryPagesLoaded * LIBRARY_PAGE_SIZE;
      const [gamePage, analysisPage] = await Promise.all([
        getGameHeadersPage(LIBRARY_PAGE_SIZE, offset),
        getAnalysisPage(LIBRARY_PAGE_SIZE, offset),
      ]);
      if (gamePage.items.length > 0) {
        setStoredGames((prev) => {
          const next = { ...prev };
          for (const rec of gamePage.items) next[rec.gameId] = rec;
          return next;
        });
      }
      if (analysisPage.items.length > 0) {
        setGameResults((prev) => {
          const map = new Map(prev.map((g) => [g.gameId, g]));
          for (const g of analysisPage.items) map.set(g.gameId, g);
          return Array.from(map.values()).sort((a, b) => b.endTime - a.endTime);
        });
      }
      // Totals can shift if a sync added games meanwhile; keep them fresh.
      const counts = await getCounts();
      setTotalGamesCount(counts.games);
      setTotalAnalysesCount(counts.analyses);
      setLibraryPagesLoaded((p) => p + 1);
    } catch (err) {
      console.warn('[ChessCoach] Failed to load more games:', err);
      setHydrateWarnings((prev) =>
        prev.includes('games') ? prev : [...prev, 'games (load more)'],
      );
    } finally {
      setIsLoadingMoreGames(false);
    }
  }, [dbHydrated, isLoadingMoreGames, libraryPagesLoaded]);

  useEffect(() => {
    void hydrateFromDb();
    // Offline balance preferences (device-local, not cloud-synced).
    void getOfflineWindowDays().then(setOfflineWindowDaysState).catch(() => {});
    void getPinnedGameIds()
      .then((ids) => setPinnedGameIdsState(new Set(ids)))
      .catch(() => {});
    const unsub = geminiQueue.subscribe(setQueueState);
    const unsubAuth = onAuthStateChanged(auth, (user) => {
      setCoachUser(user);
      setAuthReady(true);
      setCloudStatus((prev) => ({
        ...prev,
        authReady: true,
        userEmail: user?.email ?? null,
        userDisplayName: user?.displayName ?? null,
        error: null,
      }));
    });
    return () => {
      unsub();
      unsubAuth();
      abortControllerRef.current?.abort();
      chatAbortRef.current?.abort();
      archiveAbortRef.current?.abort();
      engineRef.current?.terminate();
      batchPoolRef.current?.terminateAll();
      coachEngineRef.current?.terminate();
    };
  }, [hydrateFromDb]);

  // Slice E — push-or-queue: every cloud push in this file goes through
  // here so a record is never silently dropped. Offline → enqueue straight
  // away. Online push failure → enqueue for retry. A Firestore push that
  // resolves while Firestore writes are quota-paused resolves WITHOUT
  // writing, so that is treated as a failure too (see isCloudWritesPaused).
  // Supabase game/analysis pushes never touch the Firestore quota pause,
  // so their call sites pass skipQuotaPauseCheck=true — otherwise a
  // Firestore pause would needlessly re-queue a Supabase write that
  // already succeeded. Queued items are flushed by runCloudSync and by
  // OfflineIndicator (on reconnect / mount / manual Retry); every outbox
  // push is an upsert on the same id, so a retry can never duplicate a
  // record.
  // Returns the underlying promise so callers that need to await (e.g.
  // runCloudSync) can; fire-and-forget callers just `void` it.
  const pushOrQueue = useCallback(
    (
      push: () => Promise<unknown>,
      enqueue: () => Promise<unknown>,
      onSuccess?: () => void,
      skipQuotaPauseCheck = false,
    ): Promise<void> => {
      if (!coachUser) return Promise.resolve();
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        return enqueue()
          .then(() => {})
          .catch(() => {});
      }
      return push()
        .then(() => {
          if (!skipQuotaPauseCheck && isCloudWritesPaused()) {
            return enqueue()
              .then(() => {})
              .catch(() => {});
          }
          onSuccess?.();
        })
        .catch(() => {
          return enqueue()
            .then(() => {})
            .catch(() => {});
        });
    },
    [coachUser],
  );

  const persistCloudSettings = useCallback(
    (overrides?: {
      username?: string;
      analysisScope?: AnalysisScope;
      autoSyncEnabled?: boolean;
      autoSyncAnalyze?: boolean;
      archiveCursor?: string;
      archiveCompleted?: boolean;
      lastAutoSyncAt?: number;
    }) => {
      if (!coachUser) return;
      const settings: CloudUserSettings = {
        username: overrides?.username ?? username,
        analysisScope: overrides?.analysisScope ?? analysisScope,
        autoSyncEnabled: overrides?.autoSyncEnabled ?? autoSyncEnabled,
        autoSyncAnalyze: overrides?.autoSyncAnalyze ?? autoSyncAnalyze,
        archiveCursor: overrides?.archiveCursor ?? archiveSync.cursor ?? undefined,
        archiveCompleted: overrides?.archiveCompleted ?? archiveSync.completed,
        lastAutoSyncAt: overrides?.lastAutoSyncAt ?? lastAutoSyncAt ?? undefined,
        boardTheme: getBoardThemeId(),
        soundEnabled: getSoundEnabled(),
      };
      void pushOrQueue(
        () => saveCloudSettings(coachUser.uid, settings),
        () => queueSettingsForSync(settings),
      );
    },
    [
      analysisScope,
      archiveSync.completed,
      archiveSync.cursor,
      autoSyncAnalyze,
      autoSyncEnabled,
      coachUser,
      lastAutoSyncAt,
      pushOrQueue,
      username,
    ],
  );

  const handleUsernameChange = useCallback(
    (value: string) => {
      setUsername(value);
      void setMeta('username', value);
      persistCloudSettings({ username: value });
    },
    [persistCloudSettings],
  );

  const handleAnalysisScopeChange = useCallback(
    (value: AnalysisScope) => {
      setAnalysisScope(value);
      void setMeta('analysis_scope', value);
      persistCloudSettings({ analysisScope: value });
    },
    [persistCloudSettings],
  );

  const handleAutoSyncEnabledChange = useCallback(
    (enabled: boolean) => {
      setAutoSyncEnabled(enabled);
      void setMeta('auto_sync_enabled', enabled);
      persistCloudSettings({ autoSyncEnabled: enabled });
    },
    [persistCloudSettings],
  );

  const handleAutoSyncAnalyzeChange = useCallback(
    (enabled: boolean) => {
      setAutoSyncAnalyze(enabled);
      void setMeta('auto_sync_analyze', enabled);
      persistCloudSettings({ autoSyncAnalyze: enabled });
    },
    [persistCloudSettings],
  );

  const handleAutoOpenLastGameChange = useCallback((enabled: boolean) => {
    setAutoOpenLastGame(enabled);
    void setMeta('auto_open_last_game', enabled);
  }, []);

  const handleLichessUsernameChange = useCallback((value: string) => {
    setLichessUsername(value);
    void setMeta('lichess_username', value);
  }, []);

  const handleBatchWorkerChoiceChange = useCallback((value: BatchWorkerChoice) => {
    setBatchWorkerChoice(value);
    void setMeta('batch_worker_choice', value);
  }, []);

  const saveKnownCloudCache = useCallback(async (uid: string, syncedAt?: number) => {
    await Promise.all([
      setMeta('cloud_synced_uid', uid),
      setMeta('cloud_known_game_ids', Array.from(knownCloudGameIdsRef.current)),
      setMeta('cloud_known_analysis_ids', Array.from(knownCloudAnalysisIdsRef.current)),
      ...(syncedAt ? [setMeta('cloud_last_sync_at', syncedAt)] : []),
    ]);
  }, []);

  const formatCloudError = useCallback((err: unknown): string => {
    const raw = err instanceof Error ? err.message : 'Cloud sync failed.';
    if (/quota/i.test(raw) && /(exceeded|limit)/i.test(raw)) {
      return 'Daily Firestore free-tier quota exceeded (resets midnight Pacific). Local IndexedDB games and offline analysis continue working normally.';
    }
    try {
      const parsed = JSON.parse(raw) as { error?: string };
      if (parsed?.error) return parsed.error;
    } catch {
      // Not JSON
    }
    return raw;
  }, []);

  /**
   * Fetch the true Supabase counts into serverCloudCounts — the only
   * writer of the displayed cloud figures. The known-ids sets (used for
   * push dedup) only ever learn the ids a sync actually touched — 500
   * after the first-run fill — so they undercount the real library and
   * are never shown as the cloud total. The exact counts are cheap (no
   * rows fetched) and are refreshed after every sync and whenever
   * Settings opens. On failure the previous counts stay (or, if none
   * ever loaded, the UI falls back to the stored archive summary and
   * then to an honest "couldn't load — retry" state); the error is
   * recorded for Settings instead of failing silently.
   */
  const refreshCloudCounts = useCallback(async () => {
    if (!coachUser) return;
    const res = await fetchCloudCounts();
    if (!res.ok) {
      console.warn('[ChessCoach] Cloud counts refresh failed, keeping previous counts:', res.error);
      setCloudCountsError(res.error.message);
      return;
    }
    setServerCloudCounts({ games: res.data.games, analyses: res.data.analyses });
    setCloudCountsError(null);
  }, [coachUser]);

  /**
   * Load (or reload) the full-archive summary from the stored player
   * profile + aggregates row. Fails soft: on any error the previous
   * summary stays on screen and the tabs keep showing it (or their
   * not-loaded state if nothing ever loaded).
   */
  const refreshArchiveSummary = useCallback(async () => {
    if (!coachUser) return;
    try {
      const [profileRes, aggRes] = await Promise.all([getPlayerProfile(), fetchAggregates()]);
      if (!profileRes.ok) {
        console.warn('[ChessCoach] Archive summary refresh failed, keeping previous:', profileRes.error);
        return;
      }
      const parsed = parseArchiveSummary(profileRes.data, aggRes.ok ? aggRes.data : undefined);
      if (parsed) setArchiveSummary(parsed);
    } catch (err) {
      console.warn('[ChessCoach] Archive summary refresh failed, keeping previous:', err);
    } finally {
      setArchiveSummaryLoaded(true);
    }
  }, [coachUser]);

  /**
   * Manual coach-profile refresh (Coach tab button). Recomputes the
   * stored aggregates + compact player profile from all cloud games and
   * analyses; the coach reads the stored profile on its next call, so a
   * success here is all it takes for the next reply to use the fresh
   * rating/aim/leaks. Never blocks the app or the Coach: any failure
   * (including the 55s timeout) keeps the old profile and only shows
   * the error with a "try again" hint. The last-success timestamp is
   * persisted in IndexedDB meta so the note survives a reload.
   */
  const handleRefreshCoachProfile = useCallback(async () => {
    if (!coachUser || profileRefreshing) return;
    setProfileRefreshing(true);
    setProfileRefreshError(null);
    try {
      const res = await recomputeCoachProfile();
      if (!res.ok) {
        const hint =
          res.error.code === 'timeout'
            ? 'The refresh took too long — the profile may still update on the server. Try again in a minute.'
            : res.error.message;
        setProfileRefreshError(hint);
        return;
      }
      const now = Date.now();
      setProfileLastRefreshedAt(now);
      const rating =
        typeof res.data.profile.rating === 'number' ? res.data.profile.rating : null;
      const aim =
        typeof res.data.profile.aimRating === 'number' ? res.data.profile.aimRating : null;
      setProfileLastRating(rating);
      setProfileLastAim(aim);
      // The recompute returned the fresh stored profile: refresh the
      // archive summary from it so every tab shows the new figures
      // without waiting for the next sync.
      const freshArchive = parseArchiveSummary(res.data.profile, res.data.aggregates);
      if (freshArchive) setArchiveSummary(freshArchive);
      void setMeta('coach_profile_refreshed_at', now);
      void setMeta('coach_profile_refreshed_rating', rating);
      void setMeta('coach_profile_refreshed_aim', aim);
    } finally {
      setProfileRefreshing(false);
    }
  }, [coachUser, profileRefreshing]);

  // Restore the last successful profile-refresh note after a reload.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [at, rating, aim] = await Promise.all([
          getMeta<number>('coach_profile_refreshed_at'),
          getMeta<number>('coach_profile_refreshed_rating'),
          getMeta<number>('coach_profile_refreshed_aim'),
        ]);
        if (!cancelled) {
          if (typeof at === 'number' && at > 0) setProfileLastRefreshedAt(at);
          if (typeof rating === 'number') setProfileLastRating(rating);
          if (typeof aim === 'number') setProfileLastAim(aim);
        }
      } catch {
        // Meta read failure: the note just stays empty.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const runCloudSync = useCallback(
    async (user: User) => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      setCloudStatus((prev) => ({ ...prev, syncing: true, error: null }));
      // Flush anything queued while offline (or by a failed push) before
      // reconciling: a flushed game/analysis is marked known below, so the
      // bulk upload right after does not re-push it. Game/analysis items
      // flush through the re-routed cloudSync push functions, i.e. to
      // Supabase now; notes/plans/puzzles/snapshots/settings still go to
      // Firestore.
      try {
        const flushed = await processOutbox(user.uid);
        for (const item of flushed.succeededItems) {
          if (item.kind === 'game') knownCloudGameIdsRef.current.add(safeDocId(item.recordKey));
          else if (item.kind === 'analysis') {
            knownCloudAnalysisIdsRef.current.add(safeDocId(item.recordKey));
          }
        }
      } catch {
        // Outbox flush is best-effort; the sync below still runs and the
        // queued items stay queued for the next reconnect / Retry.
      }
      // Local-only records not yet in the cloud, found by paging through
      // headers and fetching only the missing records — never loads the
      // whole 8500+ game library or every analysis into memory.
      const collectUnsyncedLocal = async (): Promise<{
        games: StoredGameRecord[];
        analyses: GameAnalysisResult[];
      }> => {
        const games: StoredGameRecord[] = [];
        const PAGE = 500;
        let offset = 0;
        for (;;) {
          const { items, total } = await getGameHeadersPage(PAGE, offset);
          for (const g of items) {
            if (!knownCloudGameIdsRef.current.has(safeDocId(g.gameId))) {
              const rec = await getGameRecord(g.gameId);
              if (rec) games.push(rec);
            }
          }
          offset += items.length;
          if (items.length === 0 || offset >= total) break;
        }
        const analyses: GameAnalysisResult[] = [];
        const analysisIds = await getAnalysisIds();
        for (const id of analysisIds) {
          if (!knownCloudAnalysisIdsRef.current.has(safeDocId(id))) {
            const res = await getAnalysisResult(id);
            if (res) analyses.push(res);
          }
        }
        return { games, analyses };
      };
      try {
        const [syncedUid, cachedGameIds, cachedAnalysisIds] = await Promise.all([
          getMeta<string>('cloud_synced_uid'),
          getMeta<string[]>('cloud_known_game_ids'),
          getMeta<string[]>('cloud_known_analysis_ids'),
        ]);

        if (
          syncedUid === user.uid &&
          Array.isArray(cachedGameIds) &&
          Array.isArray(cachedAnalysisIds)
        ) {
          knownCloudGameIdsRef.current = new Set(cachedGameIds);
          knownCloudAnalysisIdsRef.current = new Set(cachedAnalysisIds);
        }

        // --- Games & analyses: Supabase delta sync (replaces the old
        // Firestore full pull). Only records changed since the last sync
        // are fetched, by id — never the whole library. Supabase calls
        // fail soft here (warn + carry on with local data and the Firestore
        // small-collections pull below) so a proxy outage never blocks
        // opening the app. ---
        const lastSupabaseSyncAt = await getLastSupabaseSyncAt();
        if (lastSupabaseSyncAt == null) {
          // First run with no last-sync timestamp: fill the local cache
          // out to the user's chosen offline window (default 90 days).
          // Older games already in IndexedDB stay local and are
          // uploaded by pushLocalSnapshotToCloud below if the cloud lacks
          // them; nothing here ever pulls all 8,500 games.
          const windowDays = await getOfflineWindowDays();
          const filled = await fillCacheWindow(windowDays);
          if (filled.ok) {
            // These games came FROM the cloud, so they are already known
            // there — mark them, or the next sync's collectUnsyncedLocal
            // would try to push them all back up again.
            for (const id of filled.data.gameIds) {
              knownCloudGameIdsRef.current.add(safeDocId(id));
            }
            for (const id of filled.data.analysisIds) {
              knownCloudAnalysisIdsRef.current.add(safeDocId(id));
            }
            if (filled.data.analysisIds.length > 0) {
              setArchiveRefreshToken((t) => t + 1);
            }
            await setLastSupabaseSyncAt(new Date().toISOString());
          } else {
            console.warn(
              '[ChessCoach] Supabase first-run cache fill failed, continuing with local data:',
              filled.error,
            );
          }
        } else {
          const delta = await deltaSync(lastSupabaseSyncAt);
          if (delta.ok) {
            if (delta.data.changedGameIds.length > 0) {
              const fetched = await fetchGames(delta.data.changedGameIds);
              if (fetched.ok) {
                for (const g of fetched.data.games) {
                  await saveGameRecord(g);
                  knownCloudGameIdsRef.current.add(safeDocId(g.gameId));
                }
                for (const a of fetched.data.analyses) {
                  await saveAnalysisResult(a);
                  knownCloudAnalysisIdsRef.current.add(safeDocId(a.gameId));
                }
                // New analyses pulled down: refresh the archive search
                // labels so games analysed elsewhere (or by a run that
                // finished before this sync) stop showing "Not analysed".
                if (fetched.data.analyses.length > 0) {
                  setArchiveRefreshToken((t) => t + 1);
                }
              } else {
                console.warn(
                  '[ChessCoach] Supabase delta backfill failed, continuing with local data:',
                  fetched.error,
                );
              }
            }
            // deltaSync already persisted the new cursor; set it again
            // explicitly so a later code path never reads a stale one.
            await setLastSupabaseSyncAt(delta.data.serverNow);
          } else {
            console.warn(
              '[ChessCoach] Supabase delta sync failed, continuing with local data:',
              delta.error,
            );
          }
        }
        await ensureLocalCache();

        // --- Small stuff: Firestore pull (settings, plans, notes,
        // puzzles, snapshots, progress). Games/analyses are NOT pulled
        // here anymore — pullAllCloudData returns them empty. ---
        const pulled = await pullAllCloudData(user.uid);

        suppressCloudEchoRef.current = true;
        try {
          // Merge cloud settings if present
          if (pulled.settings) {
            if (pulled.settings.username && pulled.settings.username.toUpperCase() !== DEFAULT_USERNAME) {
              setUsername(pulled.settings.username);
              await setMeta('username', pulled.settings.username);
            }
            if (pulled.settings.analysisScope) {
              setAnalysisScope(pulled.settings.analysisScope);
              await setMeta('analysis_scope', pulled.settings.analysisScope);
            }
            setAutoSyncEnabled(pulled.settings.autoSyncEnabled);
            setAutoSyncAnalyze(pulled.settings.autoSyncAnalyze);
            if (
              pulled.settings.boardTheme &&
              BOARD_THEMES.some((t) => t.id === pulled.settings?.boardTheme)
            ) {
              setBoardThemeId(pulled.settings.boardTheme as BoardThemeId);
            }
            if (typeof pulled.settings.soundEnabled === 'boolean') {
              setSoundEnabled(pulled.settings.soundEnabled);
            }
            if (pulled.settings.archiveCursor) {
              await setMeta('archive_cursor', pulled.settings.archiveCursor);
              setArchiveSync((prev) => ({
                ...prev,
                cursor: pulled.settings?.archiveCursor ?? prev.cursor,
                completed: Boolean(pulled.settings?.archiveCompleted),
              }));
            }
          }

          // Merge cloud records into IndexedDB (games/analyses already
          // merged above from the Supabase delta).
          for (const [k, exp] of Object.entries(pulled.explanations)) {
            const splitIdx = k.lastIndexOf('_');
            if (splitIdx > 0) {
              await saveExplanationRecord(k.slice(0, splitIdx), Number(k.slice(splitIdx + 1)), exp);
            }
          }
          const tagList = Object.values(pulled.tags);
          if (tagList.length > 0) await saveTagRecords(tagList);
          for (const t of Object.values(pulled.thoughts)) await saveThoughtNote(t);
          for (const p of Object.values(pulled.puzzles)) await savePuzzleProgress(p);
          for (const s of pulled.snapshots) await saveSnapshot(s);
          for (const pl of pulled.plans) await savePlan(pl);
          if (pulled.progress.lichess_stats) {
            for (const stat of Object.values(pulled.progress.lichess_stats)) {
              if (stat && typeof stat === 'object' && 'theme' in stat) {
                await saveLichessThemeStat(stat as LichessThemeStat);
              }
            }
          }

          // Merge training progress maps (puzzle Elo)
          const mergedElo = pulled.progress.puzzle_elo
            ? applyCloudPuzzleRating(pulled.progress.puzzle_elo)
            : loadPuzzleRating();

          // Push any local-only games, analyses & progress up to cloud so nothing is lost
          const [localLichess, { games: localGames, analyses: localAnalyses }] =
            await Promise.all([getAllLichessThemeStats(), collectUnsyncedLocal()]);
          await pushLocalSnapshotToCloud(user.uid, {
            games: localGames,
            analyses: localAnalyses,
            knownGameIds: knownCloudGameIdsRef.current,
            knownAnalysisIds: knownCloudAnalysisIdsRef.current,
            lichessStats: localLichess,
          });
          await Promise.all([
            pushOrQueue(
              () =>
                pushTrainingProgressToCloud(
                  user.uid,
                  'puzzle_elo',
                  mergedElo as unknown as Record<string, unknown>,
                ),
              () =>
                queueTrainingProgressForSync(
                  'puzzle_elo',
                  mergedElo as unknown as Record<string, unknown>,
                ),
            ),
          ]);
        } finally {
          suppressCloudEchoRef.current = false;
        }

        await hydrateFromDb();

        const now = Date.now();
        await saveKnownCloudCache(user.uid, now);
        setCloudStatus((prev) => ({
          ...prev,
          syncing: false,
          lastSyncAt: now,
          error: null,
          cloudGamesCount: knownCloudGameIdsRef.current.size,
          cloudAnalysesCount: knownCloudAnalysisIdsRef.current.size,
        }));
        // Swap the known-ids figures for the true Supabase counts (the
        // known-ids sets are still what push dedup uses — only the
        // displayed numbers change).
        void refreshCloudCounts();
        // The sync may have brought in new games/analyses: refresh the
        // full-archive summary so the tabs show the new figures.
        void refreshArchiveSummary();
      } catch (err) {
        setCloudStatus((prev) => ({
          ...prev,
          syncing: false,
          error: formatCloudError(err),
        }));
      }
    },
    [formatCloudError, hydrateFromDb, pushOrQueue, refreshArchiveSummary, refreshCloudCounts, saveKnownCloudCache],
  );

  // Pull & merge once when user signs in (cached locally after first pull to save Firestore reads)
  useEffect(() => {
    if (!authReady || !coachUser) return;
    void runCloudSync(coachUser);
  }, [authReady, coachUser, runCloudSync]);

  // Load the full-archive summary once per session after sign-in (the
  // sync above refreshes it again when it completes).
  useEffect(() => {
    if (!authReady || !coachUser) return;
    void refreshArchiveSummary();
  }, [authReady, coachUser, refreshArchiveSummary]);

  // Mirror localStorage training progress & UI prefs to Firestore when signed in
  useEffect(() => {
    if (!coachUser) return;
    const onPuzzleElo = (e: Event) => {
      if (suppressCloudEchoRef.current || !coachUser) return;
      const detail = (e as CustomEvent<Record<string, unknown>>).detail;
      if (detail) {
        void pushOrQueue(
          () => pushTrainingProgressToCloud(coachUser.uid, 'puzzle_elo', detail),
          () => queueTrainingProgressForSync('puzzle_elo', detail),
        );
      }
    };
    const onTheme = () => {
      if (suppressCloudEchoRef.current) return;
      persistCloudSettings();
    };
    const onSound = () => {
      if (suppressCloudEchoRef.current) return;
      persistCloudSettings();
    };
    window.addEventListener(PUZZLE_ELO_CHANGE_EVENT, onPuzzleElo);
    window.addEventListener(BOARD_THEME_CHANGE_EVENT, onTheme);
    window.addEventListener(SOUND_CHANGE_EVENT, onSound);
    return () => {
      window.removeEventListener(PUZZLE_ELO_CHANGE_EVENT, onPuzzleElo);
      window.removeEventListener(BOARD_THEME_CHANGE_EVENT, onTheme);
      window.removeEventListener(SOUND_CHANGE_EVENT, onSound);
    };
  }, [coachUser, persistCloudSettings, pushOrQueue]);

  const handleSignInGoogle = useCallback(async () => {
    setCloudStatus((prev) => ({ ...prev, error: null }));
    try {
      await signInWithGoogle();
    } catch (err) {
      setCloudStatus((prev) => ({
        ...prev,
        error: err instanceof Error ? err.message : 'Google sign-in cancelled or failed.',
      }));
    }
  }, []);

  const handleSignOut = useCallback(async () => {
    await signOutUser();
    knownCloudGameIdsRef.current.clear();
    knownCloudAnalysisIdsRef.current.clear();
    await Promise.all([
      setMeta('cloud_synced_uid', ''),
      setMeta('cloud_known_game_ids', []),
      setMeta('cloud_known_analysis_ids', []),
      setMeta('cloud_last_sync_at', 0),
    ]);
    setCloudStatus((prev) => ({
      ...prev,
      userEmail: null,
      userDisplayName: null,
      lastSyncAt: null,
      cloudGamesCount: 0,
      cloudAnalysesCount: 0,
    }));
  }, []);

  const handleSyncCloudNow = useCallback(async () => {
    if (!coachUser) return;
    // Supabase delta sync for games/analyses (see runCloudSync) plus the
    // count-gated Firestore pull of the small collections — no forced
    // full re-read of either store.
    await runCloudSync(coachUser);
  }, [coachUser, runCloudSync]);

  const markActivity = useCallback(() => {
    const now = Date.now();
    setLastActivityAt(now);
    void touchLastActivity();
  }, []);

  // Tranche 1 — record a substantive training event in the local training
  // log and back it up as a small Firestore progress record (kind
  // 'training_log'). The log is what the weekly check-in and the streak
  // are computed from; opening the app alone never records anything.
  const recordAndSyncTraining = useCallback(
    (kind: TrainingKind, minutes = 0) => {
      void recordTrainingActivity(kind, minutes).then((log) => {
        if (!coachUser) return;
        pushOrQueue(
          () => pushTrainingProgressToCloud(coachUser.uid, 'training_log', { days: log }),
          () => queueTrainingProgressForSync('training_log', { days: log }),
        );
      });
    },
    [coachUser, pushOrQueue],
  );

  const showInactivityReminder = useMemo(() => {
    if (!lastActivityAt) return false;
    const elapsedDays = (Date.now() - lastActivityAt) / (24 * 60 * 60 * 1000);
    return elapsedDays >= INACTIVITY_REMINDER_DAYS;
  }, [lastActivityAt]);

  const summary = useMemo(() => computeAnalysisSummary(gameResults), [gameResults]);

  const archivedGamesList = useMemo(() => Object.values(storedGames), [storedGames]);

  const allFlaggedMoves = useMemo<EvaluatedMove[]>(
    () => gameResults.flatMap((game) => game.flaggedMoves),
    [gameResults],
  );

  const profile = useMemo(
    () => computeProfileAnalytics(gameResults, explanations, tags, thoughts),
    [explanations, gameResults, tags, thoughts],
  );

  const displayedProfile = useMemo(
    () =>
      profileTimeClass === 'all'
        ? profile
        : computeProfileAnalytics(gameResults, explanations, tags, thoughts, profileTimeClass),
    [explanations, gameResults, profile, profileTimeClass, tags, thoughts],
  );

  const displayedGames = useMemo(
    () =>
      profileTimeClass === 'all'
        ? gameResults
        : gameResults.filter((g) => g.timeClass === profileTimeClass),
    [gameResults, profileTimeClass],
  );

  // Slice B: one coach context for every Gemini-backed coach call, derived
  // from data App already has — live Chess.com ratings first (fetched on
  // load / username change; see the live-ratings effect below), then the
  // latest snapshot's Chess.com ratings, then the most recent analysed
  // game's rating. No rating is hard-coded here; the 1100 fallback lives
  // only inside buildSystemInstruction when nothing is known anywhere.
  // Uses the already-loaded paged games/snapshots — never loads all games.
  const playerContext = useMemo<PlayerCoachContext>(
    () =>
      derivePlayerCoachContext({
        ratings: liveRatings,
        snapshots,
        games: gameResults,
        preferredTimeClass: profileTimeClass === 'all' ? null : profileTimeClass,
        username:
          username.toUpperCase() === DEFAULT_USERNAME ? null : username,
      }),
    [gameResults, liveRatings, profileTimeClass, snapshots, username],
  );

  const weakThemes = useMemo(
    () => profile.topLeaks.map((l) => l.theme),
    [profile.topLeaks],
  );

  const currentPlan = plans[0] ?? null;

  const nonEmptyThoughtEntries = useMemo(
    () =>
      Object.values(thoughts).filter(
        (t) => !t.skipped && typeof t.note === 'string' && t.note.trim().length > 0,
      ),
    [thoughts],
  );

  const filteredMoves = useMemo<EvaluatedMove[]>(() => {
    const query = searchQuery.trim().toLowerCase();
    const matched = allFlaggedMoves.filter((move) => {
      if (filter === 'blunder' && move.classification !== 'blunder') return false;
      if (filter === 'mistake' && move.classification !== 'mistake') return false;
      if (filter === 'missed_win' && !isMissedWin(move)) return false;
      if (filter === 'tactical' && classifyMoveNature(move) !== 'tactical') return false;
      if (filter === 'positional' && classifyMoveNature(move) !== 'positional') return false;
      if (!query) return true;
      // Cloud-loaded flagged moves carry no bestMoveSan (the server stores
      // only ply/san/evals/label), and opening/gameDate can be missing too —
      // guard every field: an unguarded .toLowerCase() here crashed the app
      // the moment a user typed in the filter box.
      return (
        (move.opponent ?? '').toLowerCase().includes(query) ||
        (move.playedMoveSan ?? '').toLowerCase().includes(query) ||
        (move.bestMoveSan ?? '').toLowerCase().includes(query) ||
        (move.opening ?? '').toLowerCase().includes(query) ||
        (move.gameDate ?? '').toLowerCase().includes(query)
      );
    });

    const sorted = [...matched];
    if (sortBy === 'drop_desc') {
      sorted.sort((a, b) => b.evalDrop - a.evalDrop || b.endTime - a.endTime);
    } else if (sortBy === 'date_desc') {
      sorted.sort((a, b) => b.endTime - a.endTime || a.ply - b.ply);
    } else {
      sorted.sort((a, b) => a.moveNumber - b.moveNumber || b.evalDrop - a.evalDrop);
    }
    return sorted;
  }, [allFlaggedMoves, filter, searchQuery, sortBy]);

  const selectedIndex = useMemo(
    () => (selectedMoveId ? filteredMoves.findIndex((m) => m.id === selectedMoveId) : -1),
    [filteredMoves, selectedMoveId],
  );
  const selectedMove = selectedIndex >= 0 ? filteredMoves[selectedIndex] : null;
  const selectedMoveKey = selectedMove
    ? makeMoveKey(selectedMove.gameId, selectedMove.ply)
    : null;

  useEffect(() => {
    if (filteredMoves.length === 0) {
      if (selectedMoveId !== null) setSelectedMoveId(null);
      return;
    }
    if (selectedIndex === -1) {
      setSelectedMoveId(filteredMoves[0].id);
    }
  }, [filteredMoves, selectedIndex, selectedMoveId]);

  const handlePrevMove = useCallback(() => {
    if (selectedIndex > 0) setSelectedMoveId(filteredMoves[selectedIndex - 1].id);
  }, [filteredMoves, selectedIndex]);

  const handleNextMove = useCallback(() => {
    if (selectedIndex >= 0 && selectedIndex < filteredMoves.length - 1) {
      setSelectedMoveId(filteredMoves[selectedIndex + 1].id);
    }
  }, [filteredMoves, selectedIndex]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (activeTab !== 'review' || reviewMode !== 'mistakes') return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (filteredMoves.length === 0) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        handleNextMove();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        handlePrevMove();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, filteredMoves.length, handleNextMove, handlePrevMove, reviewMode]);

  const handleStop = useCallback(() => {
    abortControllerRef.current?.abort();
    void engineRef.current?.stop();
    // Aborting the shared signal rejects every in-flight batch game;
    // terminating the pool as well guarantees no worker keeps searching.
    batchPoolRef.current?.terminateAll();
  }, []);

  // Main analysis pipeline (fetches games, runs Stockfish depth 12, caches in IndexedDB, saves snapshot)
  // Save a per-ply full-eval record and VERIFY it landed complete.
  // The 2 Jan ArviiiiiRV game was analysed at d14 (flagged moves in
  // Supabase, "Analysed at d14") yet Review showed "Scored 2/55": the
  // stored eval record held only 2 entries. A bare saveGameFullEval in
  // a swallowed try/catch can neither prove the record landed nor fill
  // a hole, so every analysis path saves through here: merge with
  // whatever is already stored (never shrink, never get shallower),
  // re-read, and if the stored record is still short, retry once with
  // the complete in-memory record. A genuine failure surfaces as a
  // visible error instead of dropping silently.
  const saveFullEvalVerified = useCallback(async (record: GameFullEvalRecord, label: string) => {
    const want = record.totalPlies + 1;
    const stored = await getGameFullEval(record.gameId).catch(() => null);
    const merged = mergeFullEvalRecords(stored, record);
    try {
      await saveGameFullEval(merged);
    } catch (err) {
      setError({
        title: 'Per-move evals not saved',
        message: `The analysis for ${label} finished, but its per-move evals could not be saved on this device (${err instanceof Error ? err.message : 'storage error'}). Game Rating and move stats will be missing until the game is scored in Review.`,
      });
      setFullEvalVersion((v) => v + 1);
      return;
    }
    const back = await getGameFullEval(record.gameId).catch(() => null);
    if (countFullEvalEntries(back, record.totalPlies) >= want) {
      setFullEvalVersion((v) => v + 1);
      return;
    }
    // Stored record is short: retry once with the merged (complete) record.
    try {
      await saveGameFullEval(merged);
    } catch {
      // Fall through to the visible error below.
    }
    const back2 = await getGameFullEval(record.gameId).catch(() => null);
    const got = countFullEvalEntries(back2, record.totalPlies);
    if (got < want) {
      setError({
        title: 'Per-move evals incomplete',
        message: `The analysis for ${label} saved only ${got} of ${want} per-move evals. Game Rating and move stats may be missing until the game is scored in Review.`,
      });
    }
    setFullEvalVersion((v) => v + 1);
  }, []);

  const handleAnalyze = useCallback(async (opts?: { openGameIdOnDone?: string }) => {
    if (isAnalyzing) return;
    setActiveTab('review');

    const trimmedUser = username.trim();
    const scopeParams = resolveScopeParams(analysisScope);
    setError(null);

    if (!trimmedUser || trimmedUser.toUpperCase() === DEFAULT_USERNAME) {
      setError({
        title: 'Enter a Chess.com username',
        message: 'Replace "YOUR_USERNAME" with your public Chess.com username to fetch your recent games.',
      });
      return;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setError({
        title: 'You are offline',
        message:
          'Fetching new Chess.com games requires internet. All your saved games, full Stockfish analysis, blunder drills, and endgame drills still work offline.',
      });
      return;
    }

    const controller = new AbortController();
    abortControllerRef.current = controller;

    // Hoisted so the catch path can flush completed games into the UI too.
    let flushUiResults: () => void = () => {};

    setProgress({
      ...IDLE_PROGRESS,
      phase: 'fetching',
      message: `Loading ${scopeParams.label} for ${trimmedUser}...`,
      percent: 2,
    });

    try {
      const rawGames = await fetchRecentChessComGames({
        username: trimmedUser,
        limit: scopeParams.limit,
        maxDaysAgo: scopeParams.maxDaysAgo,
        signal: controller.signal,
        onStatus: (message) => {
          setProgress((prev) => ({ ...prev, phase: 'fetching', message }));
        },
      });

      // Dedup against cached analysis ids (key-only lookup) instead of loading
      // every cached analysis into memory. The visible list is seeded from the
      // loaded page plus newly analyzed games; older cached games appear via
      // Load more.
      const cachedIds = await getAnalysisIds();
      const mergedMap = new Map<string, GameAnalysisResult>(
        gameResults.map((g) => [g.gameId, g]),
      );
      const rawToAnalyze: Array<ChessComRawGame | null> = [];
      let cachedCount = 0;

      for (const raw of rawGames) {
        const gameId = extractGameId(raw);
        if (cachedIds.has(gameId)) {
          cachedCount += 1;
          continue;
        }
        rawToAnalyze.push(raw);
      }

      if (mergedMap.size > 0) {
        setGameResults(Array.from(mergedMap.values()).sort((a, b) => b.endTime - a.endTime));
      }

      if (rawToAnalyze.length === 0) {
        if (cachedCount === 0) {
          setError({
            title: 'No analyzable games found',
            message: `None of the fetched games for "${trimmedUser}" contained valid PGN moves.`,
          });
          setProgress(IDLE_PROGRESS);
          return;
        }

        setProgress({
          ...IDLE_PROGRESS,
          phase: 'done',
          message: `All ${cachedCount} games from ${scopeParams.label} are already analyzed and cached.`,
          totalGames: cachedCount,
          currentGameIndex: cachedCount,
          cachedCount,
          percent: 100,
        });
        markActivity();
        return;
      }

      const largeBatchHint =
        rawToAnalyze.length > 50
          ? ' Newest first — stop anytime; completed games save automatically.'
          : '';

      setProgress({
        ...IDLE_PROGRESS,
        phase: 'initializing_engine',
        message: `Found ${rawToAnalyze.length} new ${
          rawToAnalyze.length === 1 ? 'game' : 'games'
        } (${cachedCount} already cached). Loading Stockfish...${largeBatchHint}`,
        totalGames: rawToAnalyze.length,
        cachedCount,
        percent: 5,
      });

      if (!engineRef.current) {
        engineRef.current = new StockfishEngineWorker();
      }
      await engineRef.current.init();

      const totalGames = rawToAnalyze.length;
      const ENGINE_RECYCLE_INTERVAL = 15;
      let analyzedCount = 0;
      let skippedParseCount = 0;
      let completedMoves = 0;
      let lastProgressEmitMs = 0;

      // Batch UI updates: re-rendering the whole results list after every
      // single game was a mobile jank/crash vector on large batches.
      const UI_FLUSH_INTERVAL = 5;
      const pendingHeaders: Record<string, StoredGameHeader> = {};
      let dirtyUi = false;
      flushUiResults = () => {
        if (!dirtyUi) return;
        dirtyUi = false;
        setStoredGames((prev) => ({ ...prev, ...pendingHeaders }));
        for (const k of Object.keys(pendingHeaders)) delete pendingHeaders[k];
        setGameResults(Array.from(mergedMap.values()).sort((a, b) => b.endTime - a.endTime));
      };

      // Parse, analyze, persist, and release one game at a time so large 3-month runs
      // never keep hundreds of parsed move trees or full PGN copies cloned in RAM.
      for (let gIdx = 0; gIdx < totalGames; gIdx++) {
        if (controller.signal.aborted) {
          throw new DOMException('Analysis aborted', 'AbortError');
        }

        const raw = rawToAnalyze[gIdx];
        rawToAnalyze[gIdx] = null;
        if (!raw) continue;

        const parsedGame = parseGameForAnalysis(raw, trimmedUser);
        if (!parsedGame) {
          skippedParseCount += 1;
          continue;
        }

        // Periodically recycle Stockfish WASM worker to keep heap flat on mobile browsers.
        if (analyzedCount > 0 && analyzedCount % ENGINE_RECYCLE_INTERVAL === 0) {
          engineRef.current?.terminate();
          engineRef.current = new StockfishEngineWorker();
          await engineRef.current.init();
        }

        const engine = engineRef.current;
        if (!engine) {
          throw new Error('Stockfish worker was cleared before finishing analysis.');
        }

        let pendingFullEval: GameFullEvalRecord | null = null;
        const gameBaseMoves = completedMoves;

        let result: GameAnalysisResult;
        try {
          result = await analyzeParsedGame(
            parsedGame,
            engine,
            controller.signal,
            {
              onMoveProgress: (moveIndex, totalMovesInGame, san) => {
                const now = Date.now();
                if (
                  moveIndex !== 1 &&
                  moveIndex !== totalMovesInGame &&
                  now - lastProgressEmitMs < 150
                ) {
                  return;
                }
                lastProgressEmitMs = now;
                const gameFraction = totalMovesInGame > 0 ? (moveIndex - 1) / totalMovesInGame : 0;
                const pct = 5 + ((gIdx + gameFraction) / totalGames) * 95;
                setProgress({
                  phase: 'analyzing',
                  message: `Evaluating move ${moveIndex} of ${totalMovesInGame} (${san}) at depth ${ANALYSIS_DEPTH}`,
                  currentGameIndex: gIdx + 1,
                  totalGames,
                  currentGameOpponent: parsedGame.opponent,
                  currentMoveIndex: moveIndex,
                  totalMovesInGame,
                  completedSteps: gameBaseMoves + moveIndex - 1,
                  totalSteps: gameBaseMoves + totalMovesInGame,
                  percent: Math.min(99, pct),
                  cachedCount,
                });
              },
              onFullEvalReady: (fullEval) => {
                pendingFullEval = fullEval;
              },
            },
          );
        } catch (gameErr) {
          if (gameErr instanceof DOMException && gameErr.name === 'AbortError') {
            throw gameErr;
          }
          // Recover WASM worker if a position stalled/crashed so remaining games continue
          engineRef.current?.terminate();
          engineRef.current = new StockfishEngineWorker();
          await engineRef.current.init();
          skippedParseCount += 1;
          continue;
        }

        const gameRecord: StoredGameRecord = {
          gameId: parsedGame.gameId,
          username: parsedGame.playerUsername.toLowerCase(),
          url: parsedGame.url,
          date: parsedGame.date,
          endTime: parsedGame.endTime,
          timeClass: parsedGame.timeClass,
          playerColor: parsedGame.playerColor,
          playerRating: parsedGame.playerRating,
          opponent: parsedGame.opponent,
          opponentRating: parsedGame.opponentRating,
          result: parsedGame.result,
          opening: parsedGame.opening,
          ecoCode: parsedGame.ecoCode,
          pgn: parsedGame.pgn,
          initialClockSec: parsedGame.initialClockSec,
          incrementSec: parsedGame.incrementSec,
          storedAt: Date.now(),
        };

        completedMoves += parsedGame.playerMoves.length;
        analyzedCount += 1;

        if (abortControllerRef.current !== controller) {
          return;
        }

        await saveGameRecord(gameRecord);
        await saveAnalysisResult(result);
        if (coachUser) {
          pushOrQueue(
            () => pushGameToCloud(coachUser.uid, gameRecord),
            () => queueGameForSync(gameRecord),
            () => {
              knownCloudGameIdsRef.current.add(safeDocId(gameRecord.gameId));
              setCloudStatus((prev) => ({ ...prev, cloudGamesCount: knownCloudGameIdsRef.current.size }));
              void saveKnownCloudCache(coachUser.uid);
            },
            true,
          );
          pushOrQueue(
            () => pushAnalysisToCloud(coachUser.uid, result),
            () => queueAnalysisForSync(result),
            () => {
              knownCloudAnalysisIdsRef.current.add(safeDocId(result.gameId));
              setCloudStatus((prev) => ({ ...prev, cloudAnalysesCount: knownCloudAnalysisIdsRef.current.size }));
              void saveKnownCloudCache(coachUser.uid);
            },
            true,
          );
        }
        if (pendingFullEval) {
          await saveFullEvalVerified(pendingFullEval, `vs ${parsedGame.opponent}`);
        }

        if (controller.signal.aborted || abortControllerRef.current !== controller) {
          throw new DOMException('Analysis aborted', 'AbortError');
        }

        mergedMap.set(result.gameId, result);
        pendingHeaders[gameRecord.gameId] = toGameHeader(gameRecord);
        dirtyUi = true;
        if (analyzedCount % UI_FLUSH_INTERVAL === 0) {
          flushUiResults();
        }

        // Yield briefly so the browser stays responsive to Stop clicks and GC passes.
        await new Promise<void>((resolve) => {
          window.setTimeout(resolve, 0);
        });
      }

      flushUiResults();

      if (analyzedCount === 0 && cachedCount === 0) {
        setError({
          title: 'No analyzable games found',
          message: `None of the fetched games for "${trimmedUser}" contained valid PGN moves.`,
        });
        setProgress(IDLE_PROGRESS);
        return;
      }

      // Phase 5: Save progress snapshot + fetch ratings from Chess.com stats.
      // Totals come from cheap counts; the profile is computed from the loaded
      // page + newly analyzed games, not from a full-library reload.
      const counts = await getCounts();
      setTotalGamesCount(counts.games);
      setTotalAnalysesCount(counts.analyses);
      const allNow = Array.from(mergedMap.values());
      const profileNow = computeProfileAnalytics(allNow, explanations, tags, thoughts);
      let ratings: ProgressSnapshot['ratings'] = {};
      try {
        ratings = await fetchChessComPlayerStats(trimmedUser, controller.signal);
      } catch {
        // Non-fatal if ratings endpoint is blocked
      }
      const themeCounts: Record<string, number> = {};
      for (const item of profileNow.byTheme) {
        themeCounts[item.key] = item.count;
      }
      const snapshot: ProgressSnapshot = {
        id: `snap_${getTodayKey()}_${Date.now()}`,
        date: getTodayKey(),
        timestamp: Date.now(),
        gamesCount: counts.analyses,
        mistakesPerGame: profileNow.mistakesPerGame,
        blundersPerGame: profileNow.blundersPerGame,
        themeCounts,
        ratings,
      };
      await saveSnapshot(snapshot);
      if (coachUser) {
        pushOrQueue(
          () => pushSnapshotToCloud(coachUser.uid, snapshot),
          () => queueSnapshotForSync(snapshot),
        );
      }
      setSnapshots(await getAllSnapshots());
      setPendingAutoGamesCount(0);
      markActivity();

      const skippedSuffix =
        skippedParseCount > 0 ? ` (${skippedParseCount} skipped with invalid PGN)` : '';

      setProgress({
        phase: 'done',
        message: `Analyzed ${analyzedCount} new ${analyzedCount === 1 ? 'game' : 'games'}${
          cachedCount > 0 ? ` and loaded ${cachedCount} from cache` : ''
        }${skippedSuffix}.`,
        currentGameIndex: totalGames,
        totalGames,
        currentGameOpponent: '',
        currentMoveIndex: 0,
        totalMovesInGame: 0,
        completedSteps: completedMoves,
        totalSteps: completedMoves,
        percent: 100,
        cachedCount,
      });

      if (opts?.openGameIdOnDone) {
        setActiveTab('review');
        setReviewMode('games');
        setRequestedReviewGameId(opts.openGameIdOnDone);
      }
    } catch (err) {
      if (abortControllerRef.current !== controller) {
        return;
      }
      // Show games completed before the stop/error; they are saved in IndexedDB.
      flushUiResults();
      if (err instanceof DOMException && err.name === 'AbortError') {
        setProgress((prev) => ({
          ...prev,
          phase: 'cancelled',
          message: 'Analysis stopped. Any completed games were saved to IndexedDB.',
        }));
        return;
      }
      if (err instanceof ChessComApiError) {
        setError({
          title:
            err.kind === 'cors'
              ? 'Chess.com request blocked (CORS or network error)'
              : err.kind === 'not_found'
                ? 'Player not found'
                : err.kind === 'rate_limit'
                  ? 'Rate limited by Chess.com'
                  : 'Could not load games',
          message: err.message,
          detail: err.detail,
          isCors: err.kind === 'cors',
        });
      } else {
        setError({
          title: 'Engine or analysis error',
          message: err instanceof Error ? err.message : 'Unexpected error during analysis.',
        });
      }
      setProgress(IDLE_PROGRESS);
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
      // Fresh analyses may have landed in Supabase (this run, or an
      // auto-run that just finished): refresh the archive search labels
      // so "Not analysed" flips without an app reload. The panel's
      // re-query is cheap (headers only, current page).
      setArchiveRefreshToken((t) => t + 1);
    }
  }, [
    analysisScope,
    coachUser,
    explanations,
    gameResults,
    isAnalyzing,
    markActivity,
    pushOrQueue,
    saveFullEvalVerified,
    tags,
    thoughts,
    username,
  ]);

  // Re-run one game's stored analysis at a deeper depth (d14/d18) and
  // REPLACE the stored analysis: overwrite locally (IndexedDB) and upsert
  // to Supabase. push-analysis upserts on (user_id, game_id), so the
  // existing row is replaced, not duplicated. New games are analysed at
  // d12 automatically; this is the on-demand upgrade for a game worth a
  // deeper look. The analyses row has no depth column, so the depth is
  // recorded in the local record only (GameAnalysisResult.depth).
  // The per-ply full-eval record is saved too, exactly as a batch run
  // saves it; nothing else in the Review full-eval store is touched.
  const handleReanalyzeGame = useCallback(
    async (gameId: string, depth: number) => {
      if (isAnalyzing || reanalyzingGameRef.current) return;
      if (depth !== 14 && depth !== 18) return;
      const trimmedUser = username.trim();
      if (!trimmedUser || trimmedUser.toUpperCase() === DEFAULT_USERNAME) return;

      const header = storedGames[gameId];
      const rec =
        header && 'pgn' in header
          ? (header as StoredGameRecord)
          : await getGameRecord(gameId);
      if (!rec || !rec.pgn) {
        setError({
          title: 'Game not downloaded',
          message: 'Open the game from the archive first so its PGN is on this device, then retry the upgrade.',
        });
        return;
      }

      // Same synthesis as runBatchAnalysis.parseRecord: rebuild the
      // Chess.com raw shape from the stored record for parsing.
      const playerSide = {
        username: rec.username,
        rating: rec.playerRating,
        result: rec.result === 'win' ? 'win' : rec.result === 'draw' ? 'agreed' : 'resigned',
      };
      const oppSide = {
        username: rec.opponent,
        rating: rec.opponentRating,
        result: rec.result === 'win' ? 'resigned' : rec.result === 'draw' ? 'agreed' : 'win',
      };
      const synthRaw: ChessComRawGame = {
        url: rec.url,
        pgn: rec.pgn,
        end_time: rec.endTime,
        time_class: rec.timeClass,
        rules: 'chess',
        eco: rec.ecoCode,
        white: rec.playerColor === 'white' ? playerSide : oppSide,
        black: rec.playerColor === 'black' ? playerSide : oppSide,
      };
      const parsed = parseGameForAnalysis(synthRaw, rec.username);
      if (!parsed) {
        setError({
          title: 'Could not parse this game',
          message: 'The stored PGN could not be parsed, so the upgrade did not run. The previous analysis is unchanged.',
        });
        return;
      }
      parsed.gameId = rec.gameId;

      const controller = new AbortController();
      reanalyzeControllerRef.current = controller;
      reanalyzingGameRef.current = { gameId, depth };
      setReanalyzingGame({ gameId, depth });
      setError(null);
      setProgress({
        ...IDLE_PROGRESS,
        phase: 'initializing_engine',
        message: `Loading Stockfish to re-analyse vs ${rec.opponent} at d${depth}...`,
        percent: 2,
      });

      try {
        if (!engineRef.current) {
          engineRef.current = new StockfishEngineWorker();
        }
        await engineRef.current.init();

        let pendingFullEval: GameFullEvalRecord | null = null;
        let lastProgressEmitMs = 0;
        const result = await analyzeParsedGame(
          parsed,
          engineRef.current,
          controller.signal,
          {
            onMoveProgress: (moveIndex, totalMovesInGame, san) => {
              const now = Date.now();
              if (
                moveIndex !== 1 &&
                moveIndex !== totalMovesInGame &&
                now - lastProgressEmitMs < 150
              ) {
                return;
              }
              lastProgressEmitMs = now;
              setProgress({
                phase: 'analyzing',
                message: `Re-analysing vs ${rec.opponent} at d${depth}: move ${moveIndex} of ${totalMovesInGame} (${san})`,
                currentGameIndex: 1,
                totalGames: 1,
                currentGameOpponent: rec.opponent,
                currentMoveIndex: moveIndex,
                totalMovesInGame,
                completedSteps: moveIndex - 1,
                totalSteps: totalMovesInGame,
                percent: Math.min(
                  99,
                  5 + ((moveIndex - 1) / Math.max(1, totalMovesInGame)) * 95,
                ),
                cachedCount: 0,
              });
            },
            onFullEvalReady: (fullEval) => {
              pendingFullEval = fullEval;
            },
          },
          depth,
        );

        await saveAnalysisResult(result);
        if (pendingFullEval) {
          await saveFullEvalVerified(pendingFullEval, `vs ${rec.opponent}`);
        }
        if (coachUser) {
          pushOrQueue(
            () => pushAnalysisToCloud(coachUser.uid, result),
            () => queueAnalysisForSync(result),
            () => {
              knownCloudAnalysisIdsRef.current.add(safeDocId(result.gameId));
              setCloudStatus((prev) => ({
                ...prev,
                cloudAnalysesCount: knownCloudAnalysisIdsRef.current.size,
              }));
              void saveKnownCloudCache(coachUser.uid);
            },
            true,
          );
        }

        setGameResults((prev) =>
          prev.map((g) => (g.gameId === result.gameId ? result : g)),
        );
        // The archive-search labels come from Supabase: force a re-search
        // so this game flips to the new analysis without a reload.
        setArchiveRefreshToken((t) => t + 1);
        markActivity();
        setProgress({
          ...IDLE_PROGRESS,
          phase: 'done',
          message: `Re-analysed vs ${rec.opponent} at d${depth} — new flags and counts saved on this device and in Supabase.`,
          totalGames: 1,
          currentGameIndex: 1,
          percent: 100,
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          setProgress((prev) => ({
            ...prev,
            phase: 'cancelled',
            message: 'Re-analysis stopped; the previous analysis is unchanged.',
          }));
          return;
        }
        setError({
          title: 'Re-analysis failed',
          message: err instanceof Error ? err.message : 'Unexpected error.',
        });
        setProgress(IDLE_PROGRESS);
      } finally {
        reanalyzingGameRef.current = null;
        setReanalyzingGame(null);
        if (reanalyzeControllerRef.current === controller) {
          reanalyzeControllerRef.current = null;
        }
      }
    },
    [coachUser, isAnalyzing, markActivity, pushOrQueue, saveFullEvalVerified, saveKnownCloudCache, storedGames, username],
  );

  // Totals are the source of truth; the in-memory maps only hold loaded pages.
  const unanalyzedArchivedCount = Math.max(0, totalGamesCount - totalAnalysesCount);

  // Number of this user's Supabase games with no Stockfish analysis yet.
  // Null while unknown (signed out, or not yet fetched). Refreshed when
  // the Settings tab becomes active and after a Supabase batch ends.
  const refreshSupabaseUnanalyzedCount = useCallback(async () => {
    if (!coachUser) {
      setSupabaseUnanalyzedCount(null);
      return;
    }
    const res = await fetchUnanalyzedGameIds(1, 0);
    if (res.ok) setSupabaseUnanalyzedCount(res.data.total);
    // Fail-soft: on failure keep the last known count (or null).
  }, [coachUser]);

  useEffect(() => {
    if (!coachUser || activeTab !== 'settings') return;
    void refreshSupabaseUnanalyzedCount();
  }, [activeTab, coachUser, refreshSupabaseUnanalyzedCount]);

  // Shared Stockfish batch-analysis core for the local archived flow and
  // the Supabase-backed flow. The caller supplies game records one at a
  // time (a null record counts as a skipped game); the core owns engine
  // init, the 15-game recycle, per-move progress, engine-crash recovery,
  // saving, the UI (every 5) and cloud (every 15) flushes, abort handling
  // and the done/cancelled/error progress. There is deliberately only one
  // engine path — both flows read identically apart from the labels.
  //
  // Parallelism: N independent StockfishEngineWorker instances (one per
  // Web Worker) in a StockfishEnginePool, each analysing a different game
  // concurrently. Analysis itself is unchanged — analyzeParsedGame still
  // runs at depth 12 with the same before/after evals and classification.
  // The supply is serialised (one next() at a time) so the archived and
  // Supabase chunked suppliers — neither of which is re-entrant — hand
  // out each game exactly once. Finished games are saved through a single
  // serialised finish chain, so analyzedCount, the UI merge, and the
  // 15-game cloud flush can never double-count or interleave. A crash
  // recycles only the failed slot; stopping aborts the shared signal,
  // which rejects every in-flight game, then terminates the whole pool.
  const runBatchAnalysis = useCallback(
    async (opts: {
      kind: 'archived' | 'supabase';
      totalGames: number;
      controller: AbortController;
      supply: {
        next: () => Promise<{ done: boolean; record: StoredGameRecord | null }>;
      };
    }): Promise<void> => {
      const { kind, totalGames, controller, supply } = opts;
      const gameWord = kind === 'archived' ? 'Archived game' : 'Supabase game';
      const gamesWord = kind === 'archived' ? 'archived' : 'Supabase';
      const batchWord = kind === 'archived' ? 'Archived' : 'Supabase';
      const errorTitle =
        kind === 'archived' ? 'Archived analysis failed' : 'Supabase analysis failed';
      const poolSize = resolveBatchPoolSize(batchWorkerChoice);

      setProgress({
        ...IDLE_PROGRESS,
        phase: 'initializing_engine',
        message: `Loading Stockfish (${poolSize} worker${poolSize === 1 ? '' : 's'}) for ${totalGames.toLocaleString()} ${gamesWord} games...`,
        totalGames,
        percent: 2,
      });

      const ENGINE_RECYCLE_INTERVAL = 15;
      const CLOUD_BATCH_FLUSH = 15;
      const UI_FLUSH_INTERVAL = 5;
      const cloudBuffer: GameAnalysisResult[] = [];
      let mergedMap: Map<string, GameAnalysisResult> | null = null;
      let analyzedCount = 0;
      let skippedCount = 0;
      let finishedMoves = 0;
      let dispatchCounter = 0;
      let lastEmit = 0;
      let dirtyUi = false;
      let fatalError: unknown = null;
      let superseded = false;

      const pool = new StockfishEnginePool(poolSize);
      batchPoolRef.current = pool;

      // Serialised supply: concurrent workers must never call supply.next()
      // at the same time (the Supabase supplier fetches 100-game chunks
      // into a shared queue; the archived supplier advances a shared
      // index). Chaining guarantees each game is handed out exactly once.
      let supplyChain: Promise<void> = Promise.resolve();
      const nextGame = (): Promise<{ done: boolean; record: StoredGameRecord | null }> => {
        const p = supplyChain.then(() => supply.next());
        supplyChain = p.then(
          () => undefined,
          () => undefined,
        );
        return p;
      };

      // Serialised finish: saving a result, merging it into the UI map,
      // counting it, and flushing the cloud buffer must happen one game at
      // a time, in completion order. A failed save is fatal: it is
      // recorded, the batch is aborted, and the error is rethrown after
      // every worker has settled.
      let finishChain: Promise<void> = Promise.resolve();
      const finishGame = (task: () => Promise<void>): Promise<void> => {
        const p = finishChain.then(task);
        finishChain = p.then(
          () => undefined,
          (err) => {
            if (fatalError === null) fatalError = err;
          },
        );
        return p;
      };

      const flushCloudBuffer = () => {
        if (!coachUser || cloudBuffer.length === 0) return;
        const toPush = cloudBuffer.splice(0, cloudBuffer.length);
        // Fire-and-forget so a slow cloud upload never blocks Stockfish analysis.
        // A failed batch is queued per-analysis: the next runCloudSync would
        // re-push them anyway via collectUnsyncedLocal, but the outbox also
        // retries them on reconnect without waiting for a sync.
        pushOrQueue(
          () =>
            pushNewAnalysesBatchToCloud(
              coachUser.uid,
              toPush,
              knownCloudAnalysisIdsRef.current,
            ),
          () => Promise.all(toPush.map((r) => queueAnalysisForSync(r))),
          () => {
            setCloudStatus((prev) => ({
              ...prev,
              cloudAnalysesCount: knownCloudAnalysisIdsRef.current.size,
            }));
            void saveKnownCloudCache(coachUser.uid);
          },
          true,
        );
      };

      const flushUiResults = () => {
        if (!mergedMap || !dirtyUi) return;
        dirtyUi = false;
        setGameResults(Array.from(mergedMap.values()).sort((a, b) => b.endTime - a.endTime));
      };

      // In-flight games, keyed by dispatch index, for aggregate progress.
      const inFlight = new Map<
        number,
        { moveIndex: number; totalMoves: number; san: string; opponent: string }
      >();

      const reportProgress = () => {
        const now = Date.now();
        if (now - lastEmit < 150) return;
        lastEmit = now;
        let fracSum = 0;
        let inFlightMoves = 0;
        let latest: { moveIndex: number; totalMoves: number; san: string; opponent: string } | null =
          null;
        for (const entry of inFlight.values()) {
          fracSum += entry.totalMoves > 0 ? (entry.moveIndex - 1) / entry.totalMoves : 0;
          inFlightMoves += entry.totalMoves;
          latest = entry;
        }
        const doneFrac = (analyzedCount + fracSum) / Math.max(1, totalGames);
        setProgress({
          phase: 'analyzing',
          message:
            latest && latest.moveIndex > 0
              ? `${gameWord} ${analyzedCount + inFlight.size}/${totalGames} in progress (${pool.liveSize()} workers): move ${latest.moveIndex}/${latest.totalMoves} (${latest.san})`
              : `${gameWord} ${analyzedCount + inFlight.size}/${totalGames} in progress (${pool.liveSize()} workers)`,
          currentGameIndex: Math.min(totalGames, analyzedCount + inFlight.size),
          totalGames,
          currentGameOpponent: latest?.opponent ?? '',
          currentMoveIndex: latest?.moveIndex ?? 0,
          totalMovesInGame: latest?.totalMoves ?? 0,
          completedSteps: finishedMoves,
          totalSteps: finishedMoves + inFlightMoves,
          percent: Math.min(99, 2 + doneFrac * 98),
          cachedCount: 0,
        });
      };

      const parseRecord = (rec: StoredGameRecord) => {
        const playerSide = {
          username: rec.username,
          rating: rec.playerRating,
          result: rec.result === 'win' ? 'win' : rec.result === 'draw' ? 'agreed' : 'resigned',
        };
        const oppSide = {
          username: rec.opponent,
          rating: rec.opponentRating,
          result: rec.result === 'win' ? 'resigned' : rec.result === 'draw' ? 'agreed' : 'win',
        };
        const synthRaw: ChessComRawGame = {
          url: rec.url,
          pgn: rec.pgn,
          end_time: rec.endTime,
          time_class: rec.timeClass,
          rules: 'chess',
          eco: rec.ecoCode,
          white: rec.playerColor === 'white' ? playerSide : oppSide,
          black: rec.playerColor === 'black' ? playerSide : oppSide,
        };
        const parsed = parseGameForAnalysis(synthRaw, rec.username);
        if (!parsed) return null;
        parsed.gameId = rec.gameId;
        return parsed;
      };

      // One worker loop per pool slot. Each loop owns its slot for the
      // whole batch, so the 15-game recycle and crash recovery are
      // per-slot and never disturb the other workers.
      const runWorker = async (slot: number): Promise<void> => {
        for (;;) {
          if (controller.signal.aborted || fatalError !== null || superseded) return;
          let next: { done: boolean; record: StoredGameRecord | null };
          try {
            next = await nextGame();
          } catch (supplyErr) {
            if (supplyErr instanceof DOMException && supplyErr.name === 'AbortError') {
              throw supplyErr;
            }
            if (fatalError === null) fatalError = supplyErr;
            controller.abort();
            return;
          }
          if (next.done) return;
          const rec = next.record;
          if (!rec || !rec.pgn) {
            skippedCount += 1;
            continue;
          }
          const parsed = parseRecord(rec);
          if (!parsed) {
            skippedCount += 1;
            continue;
          }
          const dispatchIdx = ++dispatchCounter;

          // Per-worker recycle every 15 games on this slot only.
          if (
            pool.gamesDone(slot) > 0 &&
            pool.gamesDone(slot) % ENGINE_RECYCLE_INTERVAL === 0
          ) {
            try {
              await pool.recycleSlot(slot);
            } catch {
              // Fresh engine would not start: this slot is dead; the
              // batch continues on the remaining workers.
              skippedCount += 1;
              return;
            }
          }
          if (!pool.isAlive(slot)) return;
          const engine = pool.engineFor(slot);

          inFlight.set(dispatchIdx, {
            moveIndex: 0,
            totalMoves: parsed.playerMoves.length,
            san: '',
            opponent: parsed.opponent,
          });
          let pendingFullEval: GameFullEvalRecord | null = null;
          let result: GameAnalysisResult;
          try {
            result = await analyzeParsedGame(parsed, engine, controller.signal, {
              onMoveProgress: (moveIndex, totalMovesInGame, san) => {
                const entry = inFlight.get(dispatchIdx);
                if (entry) {
                  entry.moveIndex = moveIndex;
                  entry.totalMoves = totalMovesInGame;
                  entry.san = san;
                }
                reportProgress();
              },
              onFullEvalReady: (fe) => {
                pendingFullEval = fe;
              },
            });
          } catch (gameErr) {
            inFlight.delete(dispatchIdx);
            if (gameErr instanceof DOMException && gameErr.name === 'AbortError') {
              throw gameErr;
            }
            // Recover the WASM worker if one game stalled/crashed so the
            // batch keeps moving — recycle only the failed slot.
            try {
              await pool.recycleSlot(slot);
            } catch {
              return;
            }
            skippedCount += 1;
            continue;
          }
          inFlight.delete(dispatchIdx);

          try {
            await finishGame(async () => {
              await saveAnalysisResult(result);
              if (pendingFullEval) {
                await saveFullEvalVerified(pendingFullEval, `vs ${parsed.opponent}`);
              }
              if (!mergedMap) return;
              mergedMap.set(result.gameId, result);
              dirtyUi = true;
              analyzedCount += 1;
              finishedMoves += parsed.playerMoves.length;
              if (analyzedCount % UI_FLUSH_INTERVAL === 0) {
                flushUiResults();
              }
              cloudBuffer.push(result);
              if (cloudBuffer.length >= CLOUD_BATCH_FLUSH) {
                flushCloudBuffer();
              }
            });
          } catch (finishErr) {
            if (fatalError === null) fatalError = finishErr;
            controller.abort();
            return;
          }
          pool.noteGameDone(slot);
          if (abortControllerRef.current !== controller) {
            superseded = true;
            return;
          }

          await new Promise<void>((r) => window.setTimeout(r, 0));
        }
      };

      try {
        await pool.init();

        mergedMap = new Map<string, GameAnalysisResult>(
          gameResults.map((g) => [g.gameId, g]),
        );

        const workers = Array.from({ length: pool.liveSize() }, (_, i) => runWorker(i));
        await Promise.allSettled(workers);
        if (fatalError !== null) throw fatalError;
        if (controller.signal.aborted) {
          throw new DOMException('Analysis aborted', 'AbortError');
        }
        if (superseded) return;

        flushUiResults();
        flushCloudBuffer();
        markActivity();
        const counts = await getCounts();
        setTotalGamesCount(counts.games);
        setTotalAnalysesCount(counts.analyses);
        const skippedNote = skippedCount > 0 ? ` (${skippedCount} skipped)` : '';
        setProgress({
          ...IDLE_PROGRESS,
          phase: 'done',
          message: `Analyzed ${analyzedCount.toLocaleString()} ${gamesWord} ${
            analyzedCount === 1 ? 'game' : 'games'
          }${skippedNote}.`,
          totalGames,
          currentGameIndex: totalGames,
          percent: 100,
        });
      } catch (err) {
        flushUiResults();
        flushCloudBuffer();
        if (err instanceof DOMException && err.name === 'AbortError') {
          setProgress((prev) => ({
            ...prev,
            phase: 'cancelled',
            message: `${batchWord} batch stopped after ${analyzedCount.toLocaleString()} games. Completed games are saved.`,
          }));
          return;
        }
        setError({
          title: errorTitle,
          message: err instanceof Error ? err.message : 'Unexpected error.',
        });
        setProgress(IDLE_PROGRESS);
      } finally {
        pool.terminateAll();
        batchPoolRef.current = null;
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      }
    },
    [batchWorkerChoice, coachUser, gameResults, markActivity, pushOrQueue, saveFullEvalVerified],
  );

  // Analyze a configurable batch (100..1000 or all) of unanalyzed archived games from local IndexedDB
  const handleAnalyzeArchivedBatch = useCallback(
    async (batchLimit: number | null) => {
      if (isAnalyzing) return;
      const analyzedIds = await getAnalysisIds();
      // Unanalyzed headers straight from IndexedDB (newest first), so the
      // batch is not limited to the games currently loaded in state.
      const pending = await getUnanalyzedGameHeaders(
        typeof batchLimit === 'number' && batchLimit > 0
          ? batchLimit
          : Number.MAX_SAFE_INTEGER,
        analyzedIds,
      );

      if (pending.length === 0) return;

      setActiveTab('review');
      setError(null);
      const controller = new AbortController();
      abortControllerRef.current = controller;

      let headerIdx = 0;
      const supply = {
        next: async (): Promise<{ done: boolean; record: StoredGameRecord | null }> => {
          if (headerIdx >= pending.length) return { done: true, record: null };
          const header = pending[headerIdx];
          headerIdx += 1;
          const rec = await getGameRecord(header.gameId);
          return { done: false, record: rec };
        },
      };

      await runBatchAnalysis({
        kind: 'archived',
        totalGames: pending.length,
        controller,
        supply,
      });
    },
    [isAnalyzing, runBatchAnalysis],
  );

  // Analyze a configurable batch (100..1000 or all) of unanalyzed games
  // from Supabase. The server lists the unanalysed ids (oldest first),
  // the client fetches the PGNs in chunks of 100, Stockfish analyses them
  // in the browser, and finished analyses are saved locally and pushed to
  // the cloud in batches. Fetched game records are never written to local
  // IndexedDB and the 3-month local cache is untouched, so stopping and
  // re-running resumes from the server's unanalysed list.
  const handleAnalyzeSupabaseBatch = useCallback(
    async (batchLimit: number | null) => {
      if (isAnalyzing) return;
      if (!coachUser) {
        setError({
          title: 'Sign in to analyze from Supabase',
          message: 'Sign in with Google in Settings first — Supabase analysis needs your cloud account.',
        });
        return;
      }

      setActiveTab('review');
      setError(null);
      const controller = new AbortController();
      abortControllerRef.current = controller;

      setProgress({
        ...IDLE_PROGRESS,
        phase: 'fetching',
        message: 'Finding unanalyzed Supabase games...',
        percent: 1,
      });

      try {
        const analyzedIds = await getAnalysisIds();
        const limit =
          typeof batchLimit === 'number' && batchLimit > 0
            ? batchLimit
            : Number.MAX_SAFE_INTEGER;
        const ids: string[] = [];
        let offset = 0;
        for (;;) {
          if (controller.signal.aborted) {
            throw new DOMException('Analysis aborted', 'AbortError');
          }
          const page = await fetchUnanalyzedGameIds(500, offset, controller.signal);
          if (!page.ok) {
            if (page.error.code === 'cancelled') {
              throw new DOMException('Analysis aborted', 'AbortError');
            }
            setError({
              title: 'Could not list unanalyzed Supabase games',
              message: page.error.message,
            });
            setProgress(IDLE_PROGRESS);
            return;
          }
          for (const id of page.data.gameIds) {
            if (analyzedIds.has(id)) continue;
            ids.push(id);
            if (ids.length >= limit) break;
          }
          if (ids.length >= limit || !page.data.hasMore) break;
          const nextOffset = page.data.nextOffset;
          if (nextOffset <= offset) break;
          offset = nextOffset;
        }

        if (ids.length === 0) {
          setProgress(IDLE_PROGRESS);
          return;
        }

        // Chunked PGN supply: fetch at most 100 games at a time, analyse
        // them, then drop the chunk before fetching the next — fetched
        // records are never saved to IndexedDB.
        let idIdx = 0;
        let queue: Array<StoredGameRecord | null> = [];
        const supply = {
          next: async (): Promise<{ done: boolean; record: StoredGameRecord | null }> => {
            while (queue.length === 0) {
              if (idIdx >= ids.length) return { done: true, record: null };
              const chunkIds = ids.slice(idIdx, idIdx + 100);
              idIdx += chunkIds.length;
              const fetched = await fetchGames(chunkIds, controller.signal);
              if (!fetched.ok) {
                if (fetched.error.code === 'cancelled') {
                  throw new DOMException('Analysis aborted', 'AbortError');
                }
                throw new Error(fetched.error.message);
              }
              const byId = new Map(fetched.data.games.map((g) => [g.gameId, g]));
              // Ids the server did not return count as skipped games, so
              // progress stays aligned with the id list.
              queue = chunkIds.map((id) => byId.get(id) ?? null);
            }
            return { done: false, record: queue.shift() ?? null };
          },
        };

        await runBatchAnalysis({
          kind: 'supabase',
          totalGames: ids.length,
          controller,
          supply,
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          setProgress((prev) => ({
            ...prev,
            phase: 'cancelled',
            message: 'Supabase batch stopped before analysis finished. Completed games are saved.',
          }));
          return;
        }
        setError({
          title: 'Supabase analysis failed',
          message: err instanceof Error ? err.message : 'Unexpected error.',
        });
        setProgress(IDLE_PROGRESS);
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
        // The server list is the resume source: re-count so Settings shows
        // what is left whether the batch finished or was stopped.
        void refreshSupabaseUnanalyzedCount();
      }
    },
    [coachUser, isAnalyzing, refreshSupabaseUnanalyzedCount, runBatchAnalysis],
  );

  // Archive search (Review tab): open any game from the full Supabase
  // library, not just the locally cached window. The game + analysis are
  // fetched one at a time via fetchGames and cached locally for the
  // session; a game outside the offline window is pruned on the next sync
  // unless it is pinned. A game with no analysis yet is analysed on the
  // spot with the single engine (same path as handleReviewLastGame).
  const handleOpenArchiveGame = useCallback(
    async (gameId: string) => {
      if (archiveOpeningGameId !== null || isAnalyzing) return;
      if (gameResults.some((g) => g.gameId === gameId)) {
        setActiveTab('review');
        setReviewMode('games');
        setRequestedReviewGameId(gameId);
        return;
      }
      setArchiveOpeningGameId(gameId);
      setActiveTab('review');
      setReviewMode('games');
      setError(null);
      let controller: AbortController | null = null;
      try {
        const fetched = await fetchGames([gameId]);
        if (!fetched.ok) throw new Error(fetched.error.message);
        const rec = fetched.data.games.find((g) => g.gameId === gameId) ?? null;
        if (!rec || !rec.pgn) {
          throw new Error('That game could not be loaded from the archive.');
        }
        const analysis =
          fetched.data.analyses.find((a) => a.gameId === gameId) ?? null;
        await saveGameRecord(rec);
        setStoredGames((prev) => ({ ...prev, [rec.gameId]: toGameHeader(rec) }));
        if (analysis) {
          await saveAnalysisResult(analysis);
          setGameResults((prev) => {
            const map = new Map(prev.map((g) => [g.gameId, g]));
            map.set(analysis.gameId, analysis);
            return Array.from(map.values()).sort((a, b) => b.endTime - a.endTime);
          });
          const counts = await getCounts();
          setTotalGamesCount(counts.games);
          setTotalAnalysesCount(counts.analyses);
          setRequestedReviewGameId(gameId);
          return;
        }

        // No analysis yet: analyse this one game in the browser now.
        controller = new AbortController();
        abortControllerRef.current = controller;
        setProgress({
          ...IDLE_PROGRESS,
          phase: 'initializing_engine',
          message: `Loading Stockfish for game vs ${rec.opponent}...`,
          totalGames: 1,
          percent: 5,
        });
        const playerSide = {
          username: rec.username,
          rating: rec.playerRating,
          result: rec.result === 'win' ? 'win' : rec.result === 'draw' ? 'agreed' : 'resigned',
        };
        const oppSide = {
          username: rec.opponent,
          rating: rec.opponentRating,
          result: rec.result === 'win' ? 'resigned' : rec.result === 'draw' ? 'agreed' : 'win',
        };
        const synthRaw: ChessComRawGame = {
          url: rec.url,
          pgn: rec.pgn,
          end_time: rec.endTime,
          time_class: rec.timeClass,
          rules: 'chess',
          eco: rec.ecoCode,
          white: rec.playerColor === 'white' ? playerSide : oppSide,
          black: rec.playerColor === 'black' ? playerSide : oppSide,
        };
        const parsed = parseGameForAnalysis(synthRaw, rec.username);
        if (!parsed) throw new Error('That game could not be parsed for analysis.');
        parsed.gameId = rec.gameId;
        if (!engineRef.current) {
          engineRef.current = new StockfishEngineWorker();
        }
        await engineRef.current.init();
        let pendingFullEval: GameFullEvalRecord | null = null;
        const result = await analyzeParsedGame(parsed, engineRef.current, controller.signal, {
          onMoveProgress: (moveIndex, totalMovesInGame, san) => {
            const frac = totalMovesInGame > 0 ? (moveIndex - 1) / totalMovesInGame : 0;
            setProgress({
              phase: 'analyzing',
              message: `Analyzing archived game: move ${moveIndex}/${totalMovesInGame} (${san})`,
              currentGameIndex: 1,
              totalGames: 1,
              currentGameOpponent: parsed.opponent,
              currentMoveIndex: moveIndex,
              totalMovesInGame,
              completedSteps: moveIndex - 1,
              totalSteps: totalMovesInGame,
              percent: Math.min(99, 5 + frac * 95),
              cachedCount: 0,
            });
          },
          onFullEvalReady: (fe) => {
            pendingFullEval = fe;
          },
        });
        await saveAnalysisResult(result);
        if (pendingFullEval) {
          await saveFullEvalVerified(pendingFullEval, `vs ${rec.opponent}`);
        }
        if (coachUser) {
          pushOrQueue(
            () => pushAnalysisToCloud(coachUser.uid, result),
            () => queueAnalysisForSync(result),
            () => {
              knownCloudAnalysisIdsRef.current.add(safeDocId(result.gameId));
              setCloudStatus((prev) => ({
                ...prev,
                cloudAnalysesCount: knownCloudAnalysisIdsRef.current.size,
              }));
              void saveKnownCloudCache(coachUser.uid);
            },
            true,
          );
        }
        setGameResults((prev) => {
          const map = new Map(prev.map((g) => [g.gameId, g]));
          map.set(result.gameId, result);
          return Array.from(map.values()).sort((a, b) => b.endTime - a.endTime);
        });
        const counts = await getCounts();
        setTotalGamesCount(counts.games);
        setTotalAnalysesCount(counts.analyses);
        setRequestedReviewGameId(result.gameId);
        markActivity();
        setProgress({
          ...IDLE_PROGRESS,
          phase: 'done',
          message: `Game vs ${rec.opponent} ready in Game Review.`,
          totalGames: 1,
          currentGameIndex: 1,
          percent: 100,
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          setProgress((prev) => ({
            ...prev,
            phase: 'cancelled',
            message: 'Opening the game was cancelled.',
          }));
          return;
        }
        setError({
          title: 'Could not open that game',
          message: err instanceof Error ? err.message : 'Unexpected error.',
        });
        setProgress(IDLE_PROGRESS);
      } finally {
        setArchiveOpeningGameId(null);
        if (controller && abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      }
    },
    [
      archiveOpeningGameId,
      coachUser,
      gameResults,
      isAnalyzing,
      markActivity,
      pushOrQueue,
      saveFullEvalVerified,
      saveKnownCloudCache,
    ],
  );

  // Offline pins: a pinned game stays on the device whatever its date.
  // Pinning a game that is not cached yet fetches + stores it (game and
  // analysis) so the pin actually keeps something offline; the pin itself
  // is recorded even if that fetch fails, and the game loads on open.
  const handleToggleArchivePin = useCallback(
    async (hit: ArchiveSearchHit) => {
      const next = new Set(pinnedGameIds);
      if (next.has(hit.gameId)) {
        next.delete(hit.gameId);
      } else {
        next.add(hit.gameId);
        try {
          const rec = await getGameRecord(hit.gameId);
          if (!rec) {
            const fetched = await fetchGames([hit.gameId]);
            if (fetched.ok) {
              const game = fetched.data.games.find((g) => g.gameId === hit.gameId);
              if (game) {
                await saveGameRecord(game);
                setStoredGames((prev) => ({ ...prev, [game.gameId]: toGameHeader(game) }));
              }
              const analysis = fetched.data.analyses.find((a) => a.gameId === hit.gameId);
              if (analysis) {
                await saveAnalysisResult(analysis);
                setGameResults((prev) => {
                  const map = new Map(prev.map((g) => [g.gameId, g]));
                  map.set(analysis.gameId, analysis);
                  return Array.from(map.values()).sort((a, b) => b.endTime - a.endTime);
                });
              }
              const counts = await getCounts();
              setTotalGamesCount(counts.games);
              setTotalAnalysesCount(counts.analyses);
            }
          }
        } catch {
          // Pin still applies; the game will be fetched when opened.
        }
      }
      setPinnedGameIdsState(next);
      await setPinnedGameIds([...next]);
    },
    [pinnedGameIds],
  );

  const handleClearPinnedGames = useCallback(async () => {
    setPinnedGameIdsState(new Set());
    await setPinnedGameIds([]);
    await ensureLocalCache();
  }, []);

  // Offline window choice (Settings): widening pulls the extra months
  // down first, then the cache is trimmed to the new window; narrowing
  // just trims. Page offsets shift when the library grows, so the loaded
  // page counter resets and "Load more" starts from the top again
  // (merging is deduped by gameId).
  const handleOfflineWindowChange = useCallback(
    async (days: number) => {
      if (days === offlineWindowDays || cacheWindowBusy) return;
      setOfflineWindowDaysState(days);
      await setOfflineWindowDays(days);
      setCacheWindowBusy(true);
      try {
        if (days > offlineWindowDays) {
          await fillCacheWindow(days);
        }
        await ensureLocalCache(days);
        setLibraryPagesLoaded(0);
        const counts = await getCounts();
        setTotalGamesCount(counts.games);
        setTotalAnalysesCount(counts.analyses);
      } finally {
        setCacheWindowBusy(false);
      }
    },
    [cacheWindowBusy, offlineWindowDays],
  );

  // Instant post-game flow: jump straight to the latest newly synced game in Game Review
  const handleReviewLastGame = useCallback(async () => {
    setPendingAutoGamesCount(0);
    const newestHeader = Object.values(storedGames).sort((a, b) => b.endTime - a.endTime)[0];
    const targetId = latestAutoGameId ?? newestHeader?.gameId ?? gameResults[0]?.gameId ?? null;
    if (!targetId) {
      void handleAnalyze();
      return;
    }

    if (gameResults.some((g) => g.gameId === targetId)) {
      setActiveTab('review');
      setReviewMode('games');
      setRequestedReviewGameId(targetId);
      return;
    }

    if (isAnalyzing) {
      setActiveTab('review');
      return;
    }

    const rec = await getGameRecord(targetId);
    if (!rec || !rec.pgn) {
      void handleAnalyze({ openGameIdOnDone: targetId });
      return;
    }

    setActiveTab('review');
    setReviewMode('games');
    setError(null);
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setProgress({
      ...IDLE_PROGRESS,
      phase: 'initializing_engine',
      message: `Loading Stockfish for game vs ${rec.opponent}...`,
      totalGames: 1,
      percent: 5,
    });

    try {
      const playerSide = {
        username: rec.username,
        rating: rec.playerRating,
        result: rec.result === 'win' ? 'win' : rec.result === 'draw' ? 'agreed' : 'resigned',
      };
      const oppSide = {
        username: rec.opponent,
        rating: rec.opponentRating,
        result: rec.result === 'win' ? 'resigned' : rec.result === 'draw' ? 'agreed' : 'win',
      };
      const synthRaw: ChessComRawGame = {
        url: rec.url,
        pgn: rec.pgn,
        end_time: rec.endTime,
        time_class: rec.timeClass,
        rules: 'chess',
        eco: rec.ecoCode,
        white: rec.playerColor === 'white' ? playerSide : oppSide,
        black: rec.playerColor === 'black' ? playerSide : oppSide,
      };
      const parsed = parseGameForAnalysis(synthRaw, rec.username);
      if (!parsed) {
        void handleAnalyze({ openGameIdOnDone: targetId });
        return;
      }
      parsed.gameId = rec.gameId;

      if (!engineRef.current) {
        engineRef.current = new StockfishEngineWorker();
      }
      await engineRef.current.init();

      let pendingFullEval: GameFullEvalRecord | null = null;
      const result = await analyzeParsedGame(parsed, engineRef.current, controller.signal, {
        onMoveProgress: (moveIndex, totalMovesInGame, san) => {
          const frac = totalMovesInGame > 0 ? (moveIndex - 1) / totalMovesInGame : 0;
          setProgress({
            phase: 'analyzing',
            message: `Reviewing last game: move ${moveIndex}/${totalMovesInGame} (${san})`,
            currentGameIndex: 1,
            totalGames: 1,
            currentGameOpponent: parsed.opponent,
            currentMoveIndex: moveIndex,
            totalMovesInGame,
            completedSteps: moveIndex - 1,
            totalSteps: totalMovesInGame,
            percent: Math.min(99, 5 + frac * 95),
            cachedCount: 0,
          });
        },
        onFullEvalReady: (fe) => {
          pendingFullEval = fe;
        },
      });

      await saveAnalysisResult(result);
      if (pendingFullEval) {
        await saveFullEvalVerified(pendingFullEval, `vs ${rec.opponent}`);
      }
      if (coachUser) {
        pushOrQueue(
          () => pushAnalysisToCloud(coachUser.uid, result),
          () => queueAnalysisForSync(result),
          () => {
            knownCloudAnalysisIdsRef.current.add(safeDocId(result.gameId));
            setCloudStatus((prev) => ({
              ...prev,
              cloudAnalysesCount: knownCloudAnalysisIdsRef.current.size,
            }));
            void saveKnownCloudCache(coachUser.uid);
          },
          true,
        );
      }

      const map = new Map<string, GameAnalysisResult>(gameResults.map((g) => [g.gameId, g]));
      map.set(result.gameId, result);
      setGameResults(Array.from(map.values()).sort((a, b) => b.endTime - a.endTime));
      const counts = await getCounts();
      setTotalGamesCount(counts.games);
      setTotalAnalysesCount(counts.analyses);
      setRequestedReviewGameId(result.gameId);
      markActivity();

      setProgress({
        ...IDLE_PROGRESS,
        phase: 'done',
        message: `Last game vs ${rec.opponent} ready in Game Review.`,
        totalGames: 1,
        currentGameIndex: 1,
        percent: 100,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setProgress((prev) => ({
          ...prev,
          phase: 'cancelled',
          message: 'Last-game review cancelled.',
        }));
        return;
      }
      setError({
        title: 'Could not review last game',
        message: err instanceof Error ? err.message : 'Unexpected error.',
      });
      setProgress(IDLE_PROGRESS);
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    }
  }, [
    coachUser,
    gameResults,
    handleAnalyze,
    isAnalyzing,
    latestAutoGameId,
    markActivity,
    pushOrQueue,
    saveFullEvalVerified,
    saveKnownCloudCache,
    storedGames,
  ]);

  // Fast auto-sync check for newly finished Chess.com games (latest archive only)
  const checkForNewGames = useCallback(
    async (opts?: { force?: boolean; triggerAutoAnalyze?: boolean }) => {
      const trimmedUser = username.trim();
      if (!trimmedUser || trimmedUser.toUpperCase() === DEFAULT_USERNAME) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      if (autoSyncBusyRef.current || isAnalyzing) return;
      const now = Date.now();
      if (!opts?.force && now - lastAutoCheckMsRef.current < 90_000) return;

      autoSyncBusyRef.current = true;
      lastAutoCheckMsRef.current = now;
      try {
        const latestRaw = await fetchLatestChessComGames(trimmedUser);
        const existingIds = await getAnalysisIds();
        const newRaw = latestRaw.filter((g) => !existingIds.has(extractGameId(g)));

        // Save newly finished raw games to archive immediately
        const newRecords: StoredGameRecord[] = [];
        for (const raw of newRaw) {
          const parsed = parseGameForAnalysis(raw, trimmedUser);
          if (!parsed) continue;
          const rec: StoredGameRecord = {
            gameId: parsed.gameId,
            username: parsed.playerUsername.toLowerCase(),
            url: parsed.url,
            date: parsed.date,
            endTime: parsed.endTime,
            timeClass: parsed.timeClass,
            playerColor: parsed.playerColor,
            playerRating: parsed.playerRating,
            opponent: parsed.opponent,
            opponentRating: parsed.opponentRating,
            result: parsed.result,
            opening: parsed.opening,
            ecoCode: parsed.ecoCode,
            pgn: parsed.pgn,
            initialClockSec: parsed.initialClockSec,
            incrementSec: parsed.incrementSec,
            storedAt: Date.now(),
          };
          await saveGameRecord(rec);
          newRecords.push(rec);
        }
        if (newRecords.length > 0) {
          setStoredGames((prev) => {
            const next = { ...prev };
            for (const r of newRecords) next[r.gameId] = toGameHeader(r);
            return next;
          });
          const counts = await getCounts();
          setTotalGamesCount(counts.games);
          setTotalAnalysesCount(counts.analyses);
          if (coachUser) {
            pushOrQueue(
              () => pushNewGamesBatchToCloud(coachUser.uid, newRecords, knownCloudGameIdsRef.current),
              () => Promise.all(newRecords.map((r) => queueGameForSync(r))),
              () => {
                setCloudStatus((prev) => ({
                  ...prev,
                  cloudGamesCount: knownCloudGameIdsRef.current.size,
                }));
                void saveKnownCloudCache(coachUser.uid);
              },
              true,
            );
          }
        }

        const checkedAt = Date.now();
        setLastAutoSyncAt(checkedAt);
        void setMeta('last_auto_sync_at', checkedAt);

        if (newRaw.length > 0) {
          const sortedNewest = [...newRaw].sort((a, b) => b.end_time - a.end_time);
          const newestId = extractGameId(sortedNewest[0]);
          setLatestAutoGameId(newestId);
          if (opts?.triggerAutoAnalyze ?? autoSyncAnalyze) {
            setPendingAutoGamesCount(0);
            void handleAnalyze({ openGameIdOnDone: autoOpenLastGame ? newestId : undefined });
          } else {
            setPendingAutoGamesCount(newRaw.length);
          }
        } else {
          setPendingAutoGamesCount(0);
        }
      } catch {
        // Silent background check failure
      } finally {
        autoSyncBusyRef.current = false;
      }
    },
    [autoOpenLastGame, autoSyncAnalyze, coachUser, handleAnalyze, isAnalyzing, pushOrQueue, saveKnownCloudCache, username],
  );

  // Run auto-sync on app open, tab focus, and every 5 minutes when enabled
  useEffect(() => {
    if (!autoSyncEnabled) return;
    if (!username || username.toUpperCase() === DEFAULT_USERNAME) return;
    const initTimer = window.setTimeout(() => {
      void checkForNewGames();
    }, 2500);
    const interval = window.setInterval(() => {
      void checkForNewGames();
    }, 5 * 60 * 1000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void checkForNewGames();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(initTimer);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [autoSyncEnabled, checkForNewGames, username]);

  // Live Chess.com ratings for the coach: fetch on load and whenever the
  // username changes (hydration sets the real username after first paint,
  // which re-runs this effect). Non-blocking — the fetch runs in the
  // background and the app loads without it. Fails silently to the
  // existing fallbacks (latest snapshot, then most recent analysed game)
  // if Chess.com is unreachable or returns no usable rating.
  useEffect(() => {
    if (!username || username.toUpperCase() === DEFAULT_USERNAME) {
      setLiveRatings(null);
      return;
    }
    const controller = new AbortController();
    let cancelled = false;
    void fetchChessComPlayerStats(username.trim(), controller.signal)
      .then((ratings) => {
        if (cancelled) return;
        // Only adopt a response carrying at least one real rating; an
        // empty {} means the endpoint returned nothing usable.
        if (Object.values(ratings).some((v) => typeof v === 'number' && v > 0)) {
          setLiveRatings(ratings);
        }
      })
      .catch(() => {
        // Silent: coach falls back to snapshot / most recent game ratings.
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [username]);

  // Resumable All-Time History Archive importer (3x parallel monthly fetches + mobile auto-resume)
  const handlePauseArchiveSync = useCallback(() => {
    archiveUserPausedRef.current = true;
    void setMeta('archive_auto_resume', false);
    setArchiveSync((prev) => ({ ...prev, autoResumePending: false }));
    archiveAbortRef.current?.abort();
  }, []);

  const handleResetArchiveCursor = useCallback(async () => {
    archiveUserPausedRef.current = true;
    archiveAbortRef.current?.abort();
    await setMeta('archive_auto_resume', false);
    await setMeta('archive_cursor', null);
    await setMeta('archive_completed', false);
    setArchiveSync((prev) => ({
      ...prev,
      running: false,
      cursor: null,
      completed: false,
      error: null,
      addedGames: 0,
      doneMonths: 0,
      totalMonths: 0,
      autoResumePending: false,
    }));
    persistCloudSettings({ archiveCursor: undefined, archiveCompleted: false });
  }, [persistCloudSettings]);

  const handleStartArchiveSync = useCallback(async () => {
    if (archiveAbortRef.current) return;
    const trimmedUser = username.trim();
    if (!trimmedUser || trimmedUser.toUpperCase() === DEFAULT_USERNAME) {
      await setMeta('archive_auto_resume', false);
      setArchiveSync((prev) => ({
        ...prev,
        autoResumePending: false,
        error: 'Enter your Chess.com username first.',
      }));
      return;
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setArchiveSync((prev) => ({
        ...prev,
        autoResumePending: Boolean(archiveSync.autoResumePending),
        error: 'Connect to the internet to archive past games.',
      }));
      return;
    }

    archiveUserPausedRef.current = false;
    await setMeta('archive_auto_resume', true);

    const controller = new AbortController();
    archiveAbortRef.current = controller;
    setArchiveSync((prev) => ({
      ...prev,
      running: true,
      error: null,
      addedGames: 0,
      currentMonth: 'Listing archives...',
      autoResumePending: false,
    }));

    const ARCHIVE_CONCURRENCY = 3;

    try {
      const [archives, metaCursor, metaCompleted, existingIds] = await Promise.all([
        fetchChessComArchives(trimmedUser, controller.signal),
        getMeta<string>('archive_cursor'),
        getMeta<boolean>('archive_completed'),
        getGameIds(),
      ]);
      const isCompletedAlready = Boolean(metaCompleted);
      const startCursor = isCompletedAlready ? null : metaCursor ?? null;
      const toFetch = startCursor
        ? archives.filter((a) => a.monthKey < startCursor)
        : archives;

      if (toFetch.length === 0) {
        await setMeta('archive_auto_resume', false);
        await setMeta('archive_completed', true);
        setArchiveSync((prev) => ({
          ...prev,
          running: false,
          completed: true,
          currentMonth: '',
          autoResumePending: false,
        }));
        persistCloudSettings({ archiveCompleted: true });
        return;
      }

      let addedTotal = 0;

      setArchiveSync((prev) => ({
        ...prev,
        totalMonths: toFetch.length,
        doneMonths: 0,
      }));

      for (let i = 0; i < toFetch.length; i += ARCHIVE_CONCURRENCY) {
        if (controller.signal.aborted) break;
        const chunk = toFetch.slice(i, i + ARCHIVE_CONCURRENCY);
        const label =
          chunk.length > 1
            ? `${chunk[chunk.length - 1].monthKey}..${chunk[0].monthKey}`
            : chunk[0].monthKey;

        setArchiveSync((prev) => ({
          ...prev,
          currentMonth: label,
          doneMonths: i,
        }));

        const chunkGames = await Promise.all(
          chunk.map((entry) => fetchChessComMonthGames(entry.url, controller.signal)),
        );

        const batchRecords: StoredGameRecord[] = [];
        for (const monthRaw of chunkGames) {
          for (const raw of monthRaw) {
            const id = extractGameId(raw);
            if (existingIds.has(id)) continue;
            const parsed = parseGameForAnalysis(raw, trimmedUser);
            if (!parsed) continue;
            const rec: StoredGameRecord = {
              gameId: parsed.gameId,
              username: parsed.playerUsername.toLowerCase(),
              url: parsed.url,
              date: parsed.date,
              endTime: parsed.endTime,
              timeClass: parsed.timeClass,
              playerColor: parsed.playerColor,
              playerRating: parsed.playerRating,
              opponent: parsed.opponent,
              opponentRating: parsed.opponentRating,
              result: parsed.result,
              opening: parsed.opening,
              ecoCode: parsed.ecoCode,
              pgn: parsed.pgn,
              initialClockSec: parsed.initialClockSec,
              incrementSec: parsed.incrementSec,
              storedAt: Date.now(),
            };
            existingIds.add(rec.gameId);
            batchRecords.push(rec);
          }
        }

        if (batchRecords.length > 0) {
          await saveGameRecordsBatch(batchRecords);
          addedTotal += batchRecords.length;
          setStoredGames((prev) => {
            const next = { ...prev };
            for (const r of batchRecords) next[r.gameId] = toGameHeader(r);
            return next;
          });
          if (coachUser) {
            try {
              // Supabase upsert: either it writes or it throws — there is
              // no Firestore-style quota pause that resolves without writing.
              await pushNewGamesBatchToCloud(
                coachUser.uid,
                batchRecords,
                knownCloudGameIdsRef.current,
              );
              setCloudStatus((prev) => ({
                ...prev,
                cloudGamesCount: knownCloudGameIdsRef.current.size,
              }));
              void saveKnownCloudCache(coachUser.uid);
            } catch {
              // Non-fatal if the cloud upload fails; local archive continues.
              // Queue the batch so the games retry on reconnect instead of
              // waiting for the next full sync reconciliation.
              await Promise.all(batchRecords.map((r) => queueGameForSync(r))).catch(() => {});
            }
          }
        }

        const nextCursor = chunk[chunk.length - 1].monthKey;
        await setMeta('archive_cursor', nextCursor);
        persistCloudSettings({ archiveCursor: nextCursor, archiveCompleted: false });
        setArchiveSync((prev) => ({
          ...prev,
          doneMonths: Math.min(toFetch.length, i + chunk.length),
          addedGames: addedTotal,
          cursor: nextCursor,
        }));
      }

      if (!controller.signal.aborted) {
        await setMeta('archive_auto_resume', false);
        await setMeta('archive_completed', true);
        persistCloudSettings({ archiveCompleted: true });
        const counts = await getCounts();
        setTotalGamesCount(counts.games);
        setTotalAnalysesCount(counts.analyses);
        setArchiveSync((prev) => ({
          ...prev,
          running: false,
          completed: true,
          currentMonth: '',
          autoResumePending: false,
        }));
      } else {
        setArchiveSync((prev) => ({
          ...prev,
          running: false,
          currentMonth: '',
          autoResumePending: !archiveUserPausedRef.current,
        }));
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        const userPaused = archiveUserPausedRef.current;
        if (userPaused) {
          await setMeta('archive_auto_resume', false);
        }
        setArchiveSync((prev) => ({
          ...prev,
          running: false,
          currentMonth: '',
          autoResumePending: !userPaused,
        }));
        return;
      }

      const isPermanentAccountErr =
        err instanceof ChessComApiError &&
        (err.kind === 'not_found' || err.kind === 'invalid' || err.kind === 'empty');

      const wasBackgroundOrOffline =
        !isPermanentAccountErr &&
        ((typeof document !== 'undefined' && document.visibilityState === 'hidden') ||
          (typeof navigator !== 'undefined' && !navigator.onLine) ||
          (err instanceof ChessComApiError && (err.kind === 'network' || err.kind === 'cors')));

      if (wasBackgroundOrOffline) {
        // Phone OS likely suspended background networking or connectivity dropped; auto-resume on return
        setArchiveSync((prev) => ({
          ...prev,
          running: false,
          currentMonth: '',
          error: null,
          autoResumePending: true,
        }));
        return;
      }

      await setMeta('archive_auto_resume', false);
      setArchiveSync((prev) => ({
        ...prev,
        running: false,
        currentMonth: '',
        autoResumePending: false,
        error: err instanceof Error ? err.message : 'Archive sync paused due to an error.',
      }));
    } finally {
      if (archiveAbortRef.current === controller) {
        archiveAbortRef.current = null;
      }
    }
  }, [archiveSync.autoResumePending, coachUser, persistCloudSettings, saveKnownCloudCache, username]);

  // Automatically resume interrupted archive sync when switching back to the app or regaining internet
  useEffect(() => {
    if (!dbHydrated || !archiveSync.autoResumePending || archiveSync.running || archiveSync.completed) {
      return;
    }

    let resumeTimer: number | null = null;
    const maybeResume = () => {
      if (archiveUserPausedRef.current || archiveAbortRef.current) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (resumeTimer !== null) window.clearTimeout(resumeTimer);
      resumeTimer = window.setTimeout(() => {
        resumeTimer = null;
        void handleStartArchiveSync();
      }, 350);
    };

    maybeResume();
    document.addEventListener('visibilitychange', maybeResume);
    window.addEventListener('online', maybeResume);
    return () => {
      if (resumeTimer !== null) window.clearTimeout(resumeTimer);
      document.removeEventListener('visibilitychange', maybeResume);
      window.removeEventListener('online', maybeResume);
    };
  }, [
    archiveSync.autoResumePending,
    archiveSync.completed,
    archiveSync.running,
    dbHydrated,
    handleStartArchiveSync,
  ]);

  // Lichess recent 30-game archive import (for multi-platform training & review)
  const handleImportLichessGames = useCallback(async (): Promise<number> => {
    const trimmed = lichessUsername.trim();
    if (!trimmed) {
      throw new Error('Enter your Lichess username first.');
    }
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      throw new Error('Connect to the internet to import Lichess games.');
    }
    const rawGames = await fetchRecentLichessGames(trimmed, 30);
    const existingIds = await getGameIds();
    const newRecords: StoredGameRecord[] = [];
    for (const raw of rawGames) {
      const id = extractGameId(raw);
      if (existingIds.has(id)) continue;
      const parsed = parseGameForAnalysis(raw, trimmed);
      if (!parsed) continue;
      const rec: StoredGameRecord = {
        gameId: parsed.gameId,
        username: parsed.playerUsername.toLowerCase(),
        url: parsed.url,
        date: parsed.date,
        endTime: parsed.endTime,
        timeClass: parsed.timeClass,
        playerColor: parsed.playerColor,
        playerRating: parsed.playerRating,
        opponent: parsed.opponent,
        opponentRating: parsed.opponentRating,
        result: parsed.result,
        opening: parsed.opening,
        ecoCode: parsed.ecoCode,
        pgn: parsed.pgn,
        initialClockSec: parsed.initialClockSec,
        incrementSec: parsed.incrementSec,
        storedAt: Date.now(),
      };
      await saveGameRecord(rec);
      existingIds.add(rec.gameId);
      newRecords.push(rec);
    }
    if (newRecords.length > 0) {
      setStoredGames((prev) => {
        const next = { ...prev };
        for (const r of newRecords) next[r.gameId] = toGameHeader(r);
        return next;
      });
      const counts = await getCounts();
      setTotalGamesCount(counts.games);
      setTotalAnalysesCount(counts.analyses);
      if (coachUser) {
        pushOrQueue(
          () => pushNewGamesBatchToCloud(coachUser.uid, newRecords, knownCloudGameIdsRef.current),
          () => Promise.all(newRecords.map((r) => queueGameForSync(r))),
          () => {
            setCloudStatus((prev) => ({
              ...prev,
              cloudGamesCount: knownCloudGameIdsRef.current.size,
            }));
            void saveKnownCloudCache(coachUser.uid);
          },
          true,
        );
      }
    }
    return newRecords.length;
  }, [coachUser, lichessUsername, pushOrQueue, saveKnownCloudCache]);

  // Phase 2: Save thought note
  const handleSaveThought = useCallback(
    (move: EvaluatedMove, note: string, skipped: boolean) => {
      const key = makeMoveKey(move.gameId, move.ply);
      const record: ThoughtNoteRecord = {
        key,
        gameId: move.gameId,
        ply: move.ply,
        note,
        skipped,
        updatedAt: Date.now(),
      };
      setThoughts((prev) => ({ ...prev, [key]: record }));
      void saveThoughtNote(record);
      if (coachUser) {
        pushOrQueue(
          () =>
            pushNoteToCloud(coachUser.uid, key, move.gameId, move.ply, {
              note,
              skipped,
            }),
          () => queueThoughtForSync(record),
        );
      }
      markActivity();
    },
    [coachUser, markActivity, pushOrQueue],
  );

  // Phase 1 & 2: Explain single move via shared Gemini queue
  const handleExplainMove = useCallback(
    async (move: EvaluatedMove, thoughtText?: string) => {
      const key = makeMoveKey(move.gameId, move.ply);
      if (explanations[key]) return;
      if (explainingKey !== null) {
        // Another explanation is already running: say so on the tapped
        // move instead of swallowing the tap silently — the tip button
        // used to go dead with no error and no Gemini call.
        setExplainErrors((prev) => ({
          ...prev,
          [key]: 'Another explanation is still running — please try again in a moment.',
        }));
        return;
      }

      setExplainingKey(key);
      setExplainErrors((prev) => {
        if (!prev[key]) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });

      try {
        const noteToSend =
          thoughtText !== undefined
            ? thoughtText
            : thoughts[key]?.note || undefined;
        // Cloud-loaded flagged moves carry no FEN and no best move (the
        // server stores only ply/san/evals/label), so the explain payload
        // built from one fails server validation with 400 "Invalid
        // explanation request payload." Rebuild the position from the
        // game PGN and derive the best move on-device first — the same
        // enrich the drills and the Review inspector already use.
        // Locally analysed moves already carry both fields and skip this.
        let moveToExplain = move;
        if (!move.fenBefore || !move.bestMoveSan) {
          if (!engineRef.current) {
            engineRef.current = new StockfishEngineWorker();
          }
          const engine = engineRef.current;
          moveToExplain = await enrichCloudFlaggedMove(move, (fen, depth) =>
            engine.evaluatePosition(fen, depth),
          );
        }
        const result = await requestMoveExplanation(moveToExplain, noteToSend, undefined, playerContext);

        const tagRecord: MoveTagRecord = {
          key,
          gameId: move.gameId,
          ply: move.ply,
          theme: result.theme,
          source: 'explain',
          updatedAt: result.createdAt,
        };
        // Store the result in state FIRST: a failing IndexedDB write must
        // never discard a successful Gemini result. The old order awaited
        // the local save before setExplanations, so a quota/blocked write
        // turned a good tip into an error and the tip was lost.
        setExplanations((prev) => ({ ...prev, [key]: result }));
        setTags((prev) => ({ ...prev, [key]: tagRecord }));
        try {
          await saveExplanationRecord(move.gameId, move.ply, result);
        } catch (saveErr) {
          console.warn(
            '[ChessCoach] Failed to save explanation locally; the tip is still shown this session:',
            saveErr,
          );
        }
        if (coachUser) {
          pushOrQueue(
            () =>
              pushNoteToCloud(coachUser.uid, key, move.gameId, move.ply, {
                theme: result.theme,
                source: 'explain',
                explanation: result,
              }),
            () =>
              queueNoteForSync(key, move.gameId, move.ply, {
                theme: result.theme,
                source: 'explain',
                explanation: result,
              }),
          );
        }
        markActivity();
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Could not explain move.';
        setExplainErrors((prev) => ({ ...prev, [key]: message }));
      } finally {
        setExplainingKey(null);
      }
    },
    [coachUser, explainingKey, explanations, markActivity, playerContext, pushOrQueue, thoughts],
  );

  // Phase 3: Batch tag all untagged mistakes (8 at a time)
  const handleTagAll = useCallback(async () => {
    if (isTagging) return;
    const untagged = allFlaggedMoves.filter((m) => {
      const key = makeMoveKey(m.gameId, m.ply);
      return !tags[key]?.theme && !explanations[key]?.theme;
    });
    if (untagged.length === 0) return;

    setIsTagging(true);
    setTagError(null);
    setTaggingProgress({ done: 0, total: untagged.length, message: 'Tagging mistakes...' });

    let done = 0;
    try {
      for (let i = 0; i < untagged.length; i += TAG_BATCH_SIZE) {
        const batch = untagged.slice(i, i + TAG_BATCH_SIZE);
        setTaggingProgress({
          done,
          total: untagged.length,
          message: `Tagging batch ${Math.floor(i / TAG_BATCH_SIZE) + 1} (${batch.length} moves)...`,
        });

        const payload = batch.map((m) => ({
          id: makeMoveKey(m.gameId, m.ply),
          fen: m.fenBefore,
          playedMoveSan: m.playedMoveSan,
          bestMoveSan: m.bestMoveSan,
          evalDropCp: m.evalDrop,
          phase: m.gamePhase ?? determineGamePhase(m.moveNumber, m.fenBefore),
        }));

        const tagged = await requestTagBatch(payload);
        const newRecords: MoveTagRecord[] = [];
        for (const item of tagged) {
          const match = batch.find((m) => makeMoveKey(m.gameId, m.ply) === item.id);
          if (!match) continue;
          newRecords.push({
            key: item.id,
            gameId: match.gameId,
            ply: match.ply,
            theme: item.theme,
            source: 'batch',
            updatedAt: Date.now(),
          });
        }

        if (newRecords.length > 0) {
          await saveTagRecords(newRecords);
          if (coachUser) {
            for (const rec of newRecords) {
              pushOrQueue(
                () =>
                  pushNoteToCloud(coachUser.uid, rec.key, rec.gameId, rec.ply, {
                    theme: rec.theme,
                    source: rec.source,
                  }),
                () => queueTagForSync(rec),
              );
            }
          }
          setTags((prev) => {
            const next = { ...prev };
            for (const rec of newRecords) next[rec.key] = rec;
            return next;
          });
        }
        done += batch.length;
        setTaggingProgress({
          done,
          total: untagged.length,
          message: `Tagged ${done} of ${untagged.length} mistakes`,
        });
      }
      markActivity();
    } catch (err) {
      setTagError(err instanceof Error ? err.message : 'Batch tagging failed.');
    } finally {
      setIsTagging(false);
    }
  }, [allFlaggedMoves, coachUser, explanations, isTagging, markActivity, pushOrQueue, tags]);

  // Phase 3: Coach summary — generated from the FULL ARCHIVE, not the
  // ~150 games loaded on the device. buildArchiveCoachProfile maps the
  // stored archive summary onto the profile JSON the coach_summary
  // action accepts; when no archive is loaded yet it falls back to the
  // loaded-games profile exactly as before. Conversion is never sent:
  // archive.conversion is null (analyses.evals is always NULL), so the
  // model is never given a conversion figure to quote.
  const handleGenerateSummary = useCallback(async () => {
    if (isSummarizing) return;
    setIsSummarizing(true);
    setSummaryError(null);
    try {
      const archiveProfile = buildArchiveCoachProfile(archiveSummary);
      const text = await requestCoachSummary(archiveProfile ?? profile, undefined, playerContext);
      const gamesCount =
        archiveProfile && archiveSummary
          ? (archiveSummary.gamesAnalysed ?? archiveSummary.gamesTotal ?? profile.gamesAnalyzed)
          : profile.gamesAnalyzed;
      const record: CoachSummaryRecord = {
        summary: text,
        createdAt: Date.now(),
        gamesCount,
      };
      await saveCoachSummary(record);
      setCoachSummary(record);
      markActivity();
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : 'Could not generate summary.');
    } finally {
      setIsSummarizing(false);
    }
  }, [archiveSummary, isSummarizing, markActivity, playerContext, profile]);

  // Generate the coach summary from the full archive as soon as the
  // archive is present — once per session. That covers both the stale
  // 50-game summary (regenerated from the archive) and the first-time
  // case: with no stored summary at all the old effect returned early
  // and the Profile card sat forever on 'Click "Generate coach summary"
  // above'. The dbHydrated gate matters: coachSummary is null until
  // hydration finishes, and firing on that transient null would
  // regenerate over a fresh stored summary. A fresh, non-stale stored
  // summary is left alone.
  useEffect(() => {
    if (!coachUser || !dbHydrated || summaryAutoRegenAttemptedRef.current) return;
    if (!archiveSummary) return;
    if (coachSummary && !isStaleCoachSummary(coachSummary, archiveSummary)) return;
    if (isSummarizing) return;
    summaryAutoRegenAttemptedRef.current = true;
    void handleGenerateSummary();
  }, [archiveSummary, coachSummary, coachUser, dbHydrated, handleGenerateSummary, isSummarizing]);

  const handleAnalyzeThoughts = useCallback(async () => {
    if (isAnalyzingThoughts || nonEmptyThoughtEntries.length < 2) return;
    setIsAnalyzingThoughts(true);
    setThoughtPatternsError(null);
    try {
      const moveMap = new Map(allFlaggedMoves.map((m) => [makeMoveKey(m.gameId, m.ply), m]));
      const payload = nonEmptyThoughtEntries
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, 40)
        .map((t) => {
          const m = moveMap.get(t.key);
          const theme = tags[t.key]?.theme ?? explanations[t.key]?.theme;
          return {
            note: t.note.trim(),
            move: m ? `${m.moveNumber}. ${m.playedMoveSan}` : `ply ${t.ply}`,
            bestMove: m?.bestMoveSan ?? '',
            evalDropPawns: m ? Number((m.evalDrop / 100).toFixed(2)) : 0,
            phase: m ? (m.gamePhase ?? determineGamePhase(m.moveNumber, m.fenBefore)) : 'middlegame',
            theme,
          };
        });
      const result = await requestThoughtPatterns(payload, undefined, playerContext);
      const record: ThoughtPatternsRecord = {
        ...result,
        noteCount: payload.length,
        createdAt: Date.now(),
      };
      await saveThoughtPatterns(record);
      setThoughtPatterns(record);
      markActivity();
    } catch (err) {
      setThoughtPatternsError(
        err instanceof Error ? err.message : 'Could not analyze thought notes.',
      );
    } finally {
      setIsAnalyzingThoughts(false);
    }
  }, [allFlaggedMoves, explanations, isAnalyzingThoughts, markActivity, nonEmptyThoughtEntries, playerContext, tags]);

  // Phase 4: Update puzzle progress & Lichess stats
  const handleUpdatePuzzleProgress = useCallback(
    (progressRec: PuzzleProgress) => {
      setPuzzleProgress((prev) => ({ ...prev, [progressRec.key]: progressRec }));
      void savePuzzleProgress(progressRec);
      if (coachUser) {
        pushOrQueue(
          () => pushPuzzleProgressToCloud(coachUser.uid, progressRec),
          () => queuePuzzleProgressForSync(progressRec),
        );
      }
      // Tranche 1 — a puzzle attempt is a training event for today.
      recordAndSyncTraining('puzzles');
      markActivity();
    },
    [coachUser, markActivity, pushOrQueue, recordAndSyncTraining],
  );

  const handleRecordLichessAttempt = useCallback(
    (theme: string, angle: string | null, correct: boolean) => {
      // Compute the next list from current state FIRST, then set state, then
      // do the IndexedDB / cloud writes outside the updater. Side effects
      // inside a setState updater run twice under StrictMode (double writes)
      // and can run on a discarded render.
      const existing = lichessStats.find((s) => s.theme === theme);
      const updated: LichessThemeStat = {
        theme,
        attempts: (existing?.attempts ?? 0) + 1,
        correct: (existing?.correct ?? 0) + (correct ? 1 : 0),
        lastAngle: angle ?? existing?.lastAngle,
        updatedAt: Date.now(),
      };
      const nextList = [...lichessStats.filter((s) => s.theme !== theme), updated];
      setLichessStats(nextList);
      void saveLichessThemeStat(updated);
      if (coachUser) {
        const map: Record<string, unknown> = {};
        for (const s of nextList) map[safeDocId(s.theme)] = s;
        pushOrQueue(
          () => pushTrainingProgressToCloud(coachUser.uid, 'lichess_stats', map),
          () => queueTrainingProgressForSync('lichess_stats', map),
        );
      }
      // Tranche 1 — a Lichess puzzle attempt is a training event for today.
      recordAndSyncTraining('puzzles');
      markActivity();
    },
    [coachUser, lichessStats, markActivity, pushOrQueue, recordAndSyncTraining],
  );

  // Phase 5: Weekly plan & review
  const handleGeneratePlan = useCallback(async () => {
    if (isGeneratingPlan) return;
    setIsGeneratingPlan(true);
    setPlanError(null);
    try {
      const lastTasks = currentPlan ? currentPlan.days.flatMap((d) => d.tasks) : [];
      const lastCompletionPct =
        lastTasks.length > 0
          ? Math.round((lastTasks.filter((t) => t.completed).length / lastTasks.length) * 100)
          : 0;

      const generated = await requestWeeklyPlan({
        profile,
        trend: snapshots.slice(-8).map((s) => ({
          date: s.date,
          gamesCount: s.gamesCount,
          mistakesPerGame: s.mistakesPerGame,
          blundersPerGame: s.blundersPerGame,
        })),
        lastWeekPlan: currentPlan,
        lastWeekCompletionPct: lastCompletionPct,
      }, undefined, playerContext);

      const newPlan: WeeklyPlan = {
        id: `plan_${Date.now()}`,
        weekStart: getTodayKey(),
        createdAt: Date.now(),
        focus_themes: generated.focus_themes,
        weekly_goal: generated.weekly_goal,
        days: generated.days.map((day, dIdx) => ({
          day: day.day,
          tasks: day.tasks.map((t, tIdx) => ({
            id: `t_${dIdx}_${tIdx}_${Date.now()}`,
            type: t.type,
            description: t.description,
            minutes: t.minutes,
            completed: false,
          })),
        })),
      };

      // Tranche 1 — the revised plan really does carry over unfinished
      // items: incomplete tasks from the previous plan are merged into the
      // new one (emptiest fitting day, 15–45 min band kept) instead of
      // relying on the generator to remember them.
      const { plan: mergedPlan } = carryOverIncompleteTasks(currentPlan, newPlan);

      await savePlan(mergedPlan);
      if (coachUser) {
        pushOrQueue(
          () => pushPlanToCloud(coachUser.uid, mergedPlan),
          () => queuePlanForSync(mergedPlan),
        );
      }
      setPlans((prev) => [mergedPlan, ...prev]);
      markActivity();
    } catch (err) {
      setPlanError(err instanceof Error ? err.message : 'Could not generate weekly plan.');
    } finally {
      setIsGeneratingPlan(false);
    }
  }, [coachUser, currentPlan, isGeneratingPlan, markActivity, playerContext, profile, pushOrQueue, snapshots]);

  const handleTogglePlanTask = useCallback(
    (dayIndex: number, taskId: string) => {
      if (!currentPlan) return;
      const toggledTask = currentPlan.days[dayIndex]?.tasks.find((t) => t.id === taskId);
      const updatedPlan: WeeklyPlan = {
        ...currentPlan,
        days: currentPlan.days.map((d, idx) =>
          idx !== dayIndex
            ? d
            : {
                ...d,
                tasks: d.tasks.map((t) =>
                  t.id === taskId ? { ...t, completed: !t.completed } : t,
                ),
              },
        ),
      };
      setPlans((prev) => [updatedPlan, ...prev.slice(1)]);
      void savePlan(updatedPlan);
      if (coachUser) {
        pushOrQueue(
          () => pushPlanToCloud(coachUser.uid, updatedPlan),
          () => queuePlanForSync(updatedPlan),
        );
      }
      // Tranche 1 — completing a plan task counts as training for today.
      if (toggledTask && !toggledTask.completed) {
        const kind: TrainingKind =
          toggledTask.type === 'own_blunders' || toggledTask.type === 'lichess_puzzles'
            ? 'puzzles'
            : toggledTask.type === 'study'
              ? 'lessons'
              : toggledTask.type === 'review_game'
                ? 'review'
                : 'games';
        recordAndSyncTraining(kind, toggledTask.minutes || 0);
      }
      markActivity();
    },
    [coachUser, currentPlan, markActivity, pushOrQueue, recordAndSyncTraining],
  );

  const handleGenerateReview = useCallback(async () => {
    if (!currentPlan || isGeneratingReview) return;
    setIsGeneratingReview(true);
    setPlanError(null);
    try {
      const allTasks = currentPlan.days.flatMap((d) => d.tasks);
      const completedTasksPercent =
        allTasks.length > 0
          ? Math.round((allTasks.filter((t) => t.completed).length / allTasks.length) * 100)
          : 0;
      const comparison = computeWeeklyComparison(snapshots, profile, completedTasksPercent);
      const review = await requestWeeklyReview({
        ...comparison,
        focusThemes: currentPlan.focus_themes,
      }, undefined, playerContext);

      const updatedPlan: WeeklyPlan = {
        ...currentPlan,
        weeklyReview: {
          ...review,
          createdAt: Date.now(),
          comparison,
        },
      };
      await savePlan(updatedPlan);
      if (coachUser) {
        pushOrQueue(
          () => pushPlanToCloud(coachUser.uid, updatedPlan),
          () => queuePlanForSync(updatedPlan),
        );
      }
      setPlans((prev) => [updatedPlan, ...prev.slice(1)]);
      markActivity();
    } catch (err) {
      setPlanError(err instanceof Error ? err.message : 'Could not generate weekly review.');
    } finally {
      setIsGeneratingReview(false);
    }
  }, [coachUser, currentPlan, isGeneratingReview, markActivity, playerContext, profile, pushOrQueue, snapshots]);

  // Phase 7: Coach chat & position questions
  const handleCancelChat = useCallback(() => {
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    void coachEngineRef.current?.stop();
    setIsChatBusy(false);
    setChatStatus('');
    setChatError('Request cancelled.');
  }, []);

  const handleSendChat = useCallback(
    async (text: string, ctx?: PlayerCoachContext) => {
      if (isChatBusy) return;
      const controller = new AbortController();
      chatAbortRef.current = controller;
      setIsChatBusy(true);
      setChatError(null);
      setChatStatus('Asking coach...');

      const userMsg: ChatMessage = {
        id: `msg_u_${Date.now()}`,
        role: 'user',
        content: text,
        createdAt: Date.now(),
      };
      const updatedHistory = [...chatMessages, userMsg].slice(-COACH_CHAT_HISTORY_LIMIT);
      setChatMessages(updatedHistory);
      await saveChatMessage(userMsg);

      try {
        const recentExplained = allFlaggedMoves
          .map((m) => {
            const key = makeMoveKey(m.gameId, m.ply);
            const exp = explanations[key];
            if (!exp) return null;
            return {
              date: m.gameDate,
              move: `${m.moveNumber}. ${m.playedMoveSan}`,
              bestMove: m.bestMoveSan,
              evalDropPawns: Number((m.evalDrop / 100).toFixed(2)),
              theme: exp.theme,
              lesson: exp.lesson,
            };
          })
          .filter((item): item is NonNullable<typeof item> => item !== null)
          .slice(0, 5);

        const reply = await requestCoachChat(
          {
            message: text,
            history: updatedHistory,
            profile,
            trendSummary: snapshots.slice(-6).map((s) => ({
              date: s.date,
              blundersPerGame: s.blundersPerGame,
              mistakesPerGame: s.mistakesPerGame,
            })),
            currentPlan,
            recentExplainedMistakes: recentExplained,
          },
          controller.signal,
          ctx ?? playerContext,
        );

        const assistantMsg: ChatMessage = {
          id: `msg_a_${Date.now()}`,
          role: 'assistant',
          content: reply,
          createdAt: Date.now(),
        };
        setChatMessages((prev) => [...prev, assistantMsg].slice(-COACH_CHAT_HISTORY_LIMIT));
        await saveChatMessage(assistantMsg);
        markActivity();
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        setChatError(err instanceof Error ? err.message : 'Coach chat failed.');
      } finally {
        if (chatAbortRef.current === controller) {
          chatAbortRef.current = null;
        }
        setIsChatBusy(false);
        setChatStatus('');
      }
    },
    [allFlaggedMoves, chatMessages, currentPlan, explanations, isChatBusy, markActivity, playerContext, profile, snapshots],
  );

  const handleAskPosition = useCallback(
    async (fen: string, question: string, ctx?: PlayerCoachContext) => {
      if (isChatBusy) return;
      const controller = new AbortController();
      chatAbortRef.current = controller;
      setIsChatBusy(true);
      setChatError(null);
      setChatStatus(`Running Stockfish depth ${POSITION_QUESTION_DEPTH} (MultiPV ${POSITION_QUESTION_MULTIPV})...`);

      const userMsg: ChatMessage = {
        id: `msg_u_${Date.now()}`,
        role: 'user',
        content: question,
        fen,
        createdAt: Date.now(),
      };
      setChatMessages((prev) => [...prev, userMsg].slice(-COACH_CHAT_HISTORY_LIMIT));
      await saveChatMessage(userMsg);

      try {
        // Use a dedicated worker so position questions never collide with background game analysis.
        if (!coachEngineRef.current) {
          coachEngineRef.current = new StockfishEngineWorker();
        }
        const engineLines = await coachEngineRef.current.evaluateMultiPv(
          fen,
          POSITION_QUESTION_DEPTH,
          POSITION_QUESTION_MULTIPV,
          controller.signal,
        );

        setChatStatus('Asking coach based on Stockfish lines...');
        const reply = await requestPositionAnswer(
          {
            question,
            fen,
            engineLines,
          },
          controller.signal,
          ctx ?? playerContext,
        );

        const assistantMsg: ChatMessage = {
          id: `msg_a_${Date.now()}`,
          role: 'assistant',
          content: reply,
          fen,
          engineLines,
          createdAt: Date.now(),
        };
        setChatMessages((prev) => [...prev, assistantMsg].slice(-COACH_CHAT_HISTORY_LIMIT));
        await saveChatMessage(assistantMsg);
        markActivity();
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return;
        }
        setChatError(err instanceof Error ? err.message : 'Position analysis failed.');
      } finally {
        if (chatAbortRef.current === controller) {
          chatAbortRef.current = null;
        }
        setIsChatBusy(false);
        setChatStatus('');
      }
    },
    [isChatBusy, markActivity, playerContext],
  );

  const handleClearChat = useCallback(async () => {
    await clearChatMessages();
    setChatMessages([]);
  }, []);

  const handleAskAboutPositionFromBoard = useCallback((fen: string) => {
    setPendingFen(fen);
    setActiveTab('coach');
  }, []);

  // Settings Export / Import / Clear
  const handleExportData = useCallback(async () => {
    const exported = await exportAllData();
    const blob = new Blob([JSON.stringify(exported, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `chess-coach-backup-${getTodayKey()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }, []);

  const handleImportData = useCallback(
    async (file: File) => {
      const text = await file.text();
      const parsed = JSON.parse(text) as unknown;
      await importAllData(parsed);
      await hydrateFromDb();
    },
    [hydrateFromDb],
  );

  const handleClearAllData = useCallback(async () => {
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;

    engineRef.current?.terminate();
    engineRef.current = null;
    coachEngineRef.current?.terminate();
    coachEngineRef.current = null;

    await clearAllData();
    setProgress(IDLE_PROGRESS);
    setError(null);
    setSelectedMoveId(null);
    setPendingFen(null);
    setGameResults([]);
    setStoredGames({});
    setTotalGamesCount(0);
    setTotalAnalysesCount(0);
    setLibraryPagesLoaded(0);
    setHydrateWarnings([]);
    setFullEvalVersion((v) => v + 1);
    setExplanations({});
    setTags({});
    setThoughts({});
    setPuzzleProgress({});
    setLichessStats([]);
    setSnapshots([]);
    setPlans([]);
    setChatMessages([]);
    setCoachSummary(null);
    setThoughtPatterns(null);
    setExplainErrors({});
    setLastActivityAt(null);
    await geminiQueue.refreshDailyCount();
  }, []);

  // Never show the empty state as if there were no data: until hydration
  // finishes (even partially), show a loading screen instead of the app.
  if (!dbHydrated) {
    return (
      <div className="min-h-screen bg-[#F6F6F4] text-[#14171A] flex flex-col items-center justify-center px-4">
        <div
          className="bg-white border border-[#E5E5E0] rounded-xl p-8 max-w-sm w-full text-center space-y-2"
          role="status"
        >
          <p className="text-base font-bold">Chess Coach</p>
          <p className="text-sm font-semibold">Loading your saved games…</p>
          <p className="text-xs text-[#6B7280] leading-relaxed">
            Reading your local library from IndexedDB. If this takes more than a few seconds,
            reload the page.
          </p>
        </div>
      </div>
    );
  }

  const tabFallback = (
    <div className="bg-white border border-[#E5E5E0] rounded-xl p-8 text-center text-sm text-[#6B7280]">
      Loading tab…
    </div>
  );

  return (
    <div className="min-h-screen bg-[#F6F6F4] text-[#14171A] flex flex-col">
      {/* Header */}
      <header className="bg-white border-b border-[#E5E5E0] sticky top-0 z-20">
        <div className="max-w-[1360px] mx-auto px-4 sm:px-6 h-14 sm:h-16 flex items-center justify-between gap-4">
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab('review');
            }}
            className="text-base sm:text-lg font-bold tracking-tight text-[#14171A] whitespace-nowrap shrink-0"
          >
            Chess Coach
          </a>

          <nav
            aria-label="Primary navigation"
            className="hidden lg:flex items-center gap-5 text-sm font-medium text-[#5C6470]"
          >
            {TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`py-1 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  activeTab === tab.id
                    ? 'text-[#14171A] font-semibold border-b-2 border-[#14171A]'
                    : 'hover:text-[#14171A]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </nav>

          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            <span className="hidden sm:inline text-xs text-[#6B7280] font-mono tabular-nums whitespace-nowrap">
              AI today: {queueState.callsToday}
            </span>
            <PWAInstallButton />
            <button
              type="button"
              onClick={isAnalyzing ? handleStop : () => void handleAnalyze()}
              className={`px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                isAnalyzing
                  ? 'bg-[#EFEFEA] text-[#14171A] hover:bg-[#E5E5E0]'
                  : 'bg-[#14171A] text-white hover:bg-[#2A2F36]'
              }`}
            >
              {isAnalyzing ? 'Stop' : 'Analyze games'}
            </button>
          </div>
        </div>

        {/* Mobile scrollable tab bar */}
        <div className="lg:hidden border-t border-[#EFEFEA] overflow-x-auto">
          <div className="flex items-center gap-1 px-3 py-1.5 min-w-max">
            {TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md whitespace-nowrap shrink-0 cursor-pointer ${
                  activeTab === tab.id
                    ? 'bg-[#14171A] text-white'
                    : 'text-[#5C6470] hover:bg-[#F6F6F4]'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>
      </header>

      <main id="top" className="flex-1 max-w-[1360px] w-full mx-auto px-4 sm:px-6 py-5 sm:py-7 space-y-6">
        {/* Global queue backoff notice */}
        {queueState.backoffUntil > Date.now() && (
          <div
            role="alert"
            className="bg-[#FEF2F2] border border-[#FECACA] rounded-xl px-4 py-3 text-xs text-[#991B1B] flex items-center gap-2"
          >
            <AlertCircle size={14} className="shrink-0 text-[#C81E1E]" />
            <span>Rate limit reached, try later. Requests are paused briefly.</span>
          </div>
        )}

        {/* Partial hydration warning: non-fatal, lists which stores failed */}
        {hydrateWarnings.length > 0 && (
          <div
            role="alert"
            className="bg-[#FFFBEB] border border-[#FDE68A] rounded-xl px-4 py-3 text-xs text-[#92400E] flex flex-wrap items-center justify-between gap-3"
          >
            <span>
              Some saved data could not be loaded ({hydrateWarnings.join(', ')}). What did load
              is shown below — nothing was deleted.
            </span>
            <button
              type="button"
              onClick={() => void hydrateFromDb()}
              className="px-3 py-1.5 text-xs font-semibold bg-white text-[#92400E] border border-[#FDE68A] rounded-lg hover:bg-[#FEF3C7] cursor-pointer"
            >
              Retry loading
            </button>
          </div>
        )}

        {/* Newly finished Chess.com games detected automatically */}
        {pendingAutoGamesCount > 0 && !isAnalyzing && (
          <div className="bg-[#F0FDF4] border border-[#BBF7D0] rounded-xl px-4 py-3 text-xs text-[#14532D] flex flex-wrap items-center justify-between gap-3">
            <span>
              <strong>{pendingAutoGamesCount} new {pendingAutoGamesCount === 1 ? 'game' : 'games'}</strong> synced from Chess.com and ready for review.
            </span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setPendingAutoGamesCount(0)}
                className="px-2.5 py-1 text-xs font-medium text-[#15803D] hover:underline cursor-pointer"
              >
                Dismiss
              </button>
              <button
                type="button"
                onClick={() => void handleReviewLastGame()}
                className="px-3 py-1.5 text-xs font-semibold bg-white text-[#14532D] border border-[#86EFAC] rounded-lg hover:bg-[#DCFCE7] cursor-pointer"
              >
                Review last game
              </button>
              <button
                type="button"
                onClick={() => {
                  setPendingAutoGamesCount(0);
                  void handleAnalyze();
                }}
                className="px-3 py-1.5 text-xs font-semibold bg-[#15803D] text-white rounded-lg hover:bg-[#166534] cursor-pointer"
              >
                Analyze now
              </button>
            </div>
          </div>
        )}

        {/* REVIEW TAB */}
        {activeTab === 'review' && (
          <>
            <section className="bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleAnalyze();
                }}
                className="flex flex-col md:flex-row md:items-end gap-4"
              >
                <div className="flex-1 min-w-0">
                  <label
                    htmlFor="chesscom-username"
                    className="block text-xs font-medium text-[#4B5563] mb-1.5"
                  >
                    Chess.com username
                  </label>
                  <input
                    id="chesscom-username"
                    type="text"
                    value={username}
                    onChange={(e) => handleUsernameChange(e.target.value)}
                    disabled={isAnalyzing}
                    placeholder="YOUR_USERNAME"
                    autoComplete="off"
                    spellCheck={false}
                    className="w-full h-10 px-3 text-sm font-mono bg-[#F8F8F6] border border-[#E5E5E0] rounded-lg text-[#14171A] focus:bg-white focus:border-[#14171A] focus:outline-none disabled:opacity-60"
                  />
                </div>

                <div className="w-full md:w-56 shrink-0">
                  <label
                    htmlFor="games-scope"
                    className="block text-xs font-medium text-[#4B5563] mb-1.5"
                  >
                    Games to analyze
                  </label>
                  <select
                    id="games-scope"
                    value={analysisScope}
                    onChange={(e) => handleAnalysisScopeChange(e.target.value as AnalysisScope)}
                    disabled={isAnalyzing}
                    className="w-full h-10 px-3 text-sm bg-[#F8F8F6] border border-[#E5E5E0] rounded-lg text-[#14171A] focus:bg-white focus:border-[#14171A] focus:outline-none disabled:opacity-60"
                  >
                    <option value="last_3_months">Last 3 months (all games)</option>
                    <option value="last_1_month">Last 1 month (all games)</option>
                    <option value="last_20">Last 20 games</option>
                    <option value="last_50">Last 50 games</option>
                    <option value="last_100">Last 100 games</option>
                  </select>
                </div>

                <button
                  type="submit"
                  disabled={isAnalyzing}
                  className="h-10 px-5 text-sm font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
                >
                  {isAnalyzing ? 'Analyzing...' : 'Find blunders'}
                </button>
              </form>
              <p className="mt-3 text-xs text-[#6B7280] leading-relaxed">
                Rolling date window (default: last 3 months) · Stockfish 19 Lite single-threaded WASM at depth {ANALYSIS_DEPTH} (your moves only) · Saved in IndexedDB · Model: {MODEL}
              </p>
            </section>

            {error && (
              <div
                role="alert"
                className="bg-[#FEF2F2] border border-[#FECACA] rounded-xl p-4 flex items-start gap-3"
              >
                <AlertCircle size={18} className="text-[#C81E1E] shrink-0 mt-0.5" />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="text-sm font-semibold text-[#991B1B]">{error.title}</div>
                  <p className="text-xs text-[#7F1D1D] leading-relaxed">{error.message}</p>
                  {error.detail && (
                    <p className="text-xs text-[#991B1B]/80 leading-relaxed">{error.detail}</p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => setError(null)}
                  className="text-xs font-medium text-[#991B1B] hover:underline cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            )}

            <AnalysisProgressBar progress={progress} onStop={handleStop} />

            {/* Tranche 3 — post-game debrief for the most recently analysed
                game: the one that just finished. gameResults is newest-first.
                Shown in both review modes, above the toggle. */}
            {gameResults.length > 0 && (
              <PostGameDebriefPanel
                game={gameResults[0]}
                onDrillMove={(move) => {
                  setDebriefDrillMove(move);
                  setActiveTab('train');
                }}
                onGoToTrain={() => setActiveTab('train')}
              />
            )}

            {/* Archive search: the full Supabase library, not just the
                locally cached window. Above the By game / Mistakes toggle
                so it is the first thing in Review. */}
            <ArchiveSearchPanel
              isSignedIn={coachUser !== null}
              isOnline={typeof navigator === 'undefined' ? true : navigator.onLine}
              totalGamesCount={displayCloudCounts?.games ?? 0}
              pinnedIds={pinnedGameIds}
              openingGameId={archiveOpeningGameId}
              refreshToken={archiveRefreshToken}
              onTogglePin={(hit) => void handleToggleArchivePin(hit)}
              onOpenGame={(gameId) => void handleOpenArchiveGame(gameId)}
            />

            {/* Review view toggle */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div
                role="tablist"
                aria-label="Review mode"
                className="inline-flex items-center p-1 bg-white border border-[#E5E5E0] rounded-lg"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={reviewMode === 'games'}
                  onClick={() => setReviewMode('games')}
                  className={`px-3.5 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                    reviewMode === 'games'
                      ? 'bg-[#14171A] text-white'
                      : 'text-[#5C6470] hover:text-[#14171A]'
                  }`}
                >
                  By game ({gameResults.length}{totalAnalysesCount > gameResults.length ? ` of ${totalAnalysesCount.toLocaleString()}` : ''})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={reviewMode === 'mistakes'}
                  onClick={() => setReviewMode('mistakes')}
                  className={`px-3.5 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                    reviewMode === 'mistakes'
                      ? 'bg-[#14171A] text-white'
                      : 'text-[#5C6470] hover:text-[#14171A]'
                  }`}
                >
                  Mistakes list
                </button>
              </div>
              <p className="text-xs text-[#6B7280]">
                {reviewMode === 'games'
                  ? 'Chess.com-style Game Review with move descriptions, game rating, and key moments'
                  : 'Use ↑ / ↓ keys to step through flagged mistakes'}
              </p>
            </div>

            {/* Paged library: only the most recent games are in memory.
                Always shown (not just when more pages exist) so the
                loaded count is never mistaken for the archive total:
                loaded on this device / analysed on this device / games in
                the full Supabase archive. */}
            {(gameResults.length > 0 || totalAnalysesCount > 0) && (
              <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-[#E5E5E0] rounded-xl px-4 py-3 text-xs text-[#5C6470]">
                <span>
                  Showing the {gameResults.length} most recent of{' '}
                  {totalAnalysesCount.toLocaleString()} analyzed games on this device
                  {(displayCloudCounts?.games ?? totalGamesCount) > 0 &&
                    ` · ${(displayCloudCounts?.games ?? totalGamesCount).toLocaleString()} games in the full archive`}
                  {unanalyzedArchivedCount > 0 &&
                    ` · ${unanalyzedArchivedCount.toLocaleString()} on this device not yet analyzed`}
                  .{' '}
                  {archiveSummary
                    ? formatArchiveLine(archiveSummary)
                    : ARCHIVE_NOT_LOADED_MESSAGE}
                  .
                </span>
                {totalAnalysesCount > gameResults.length && (
                  <button
                    type="button"
                    onClick={() => void handleLoadMoreGames()}
                    disabled={isLoadingMoreGames}
                    className="px-3 py-1.5 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] disabled:opacity-50 cursor-pointer"
                  >
                    {isLoadingMoreGames ? 'Loading…' : `Load ${LIBRARY_PAGE_SIZE} more`}
                  </button>
                )}
              </div>
            )}

            {/* isAnyExplanationLoading is explainingKey !== null only: the
                shared Gemini queue already serializes calls (one at a time,
                2s apart), so a tap while another job runs is safe — it waits
                its turn and shows "Explaining...". Including
                queueState.inFlight made every tip button dead, with zero
                feedback, for the whole duration of any background Gemini job
                (coach-summary auto-generation, tag batches): the tap did
                nothing, no error appeared, and no Gemini call was made. */}
            {reviewMode === 'games' ? (
              <GameReviewPanel
                gameResults={gameResults}
                storedGames={storedGames}
                requestedGameId={requestedReviewGameId}
                onClearRequestedGameId={() => setRequestedReviewGameId(null)}
                fullEvalVersion={fullEvalVersion}
                explanations={explanations}
                explainingKey={explainingKey}
                isAnyExplanationLoading={explainingKey !== null}
                explainErrors={explainErrors}
                onExplainMove={(move) => void handleExplainMove(move)}
                onAskAboutPosition={handleAskAboutPositionFromBoard}
                onReanalyzeGame={(gameId, depth) => void handleReanalyzeGame(gameId, depth)}
                reanalyzingGame={reanalyzingGame}
              />
            ) : (
              <>
                <SummaryMetrics summary={summary} isAnalyzing={isAnalyzing} archive={archiveSummary} archiveLoading={!archiveSummaryLoaded} />

                <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                  <div className="lg:col-span-7 min-w-0">
                    <BlunderList
                      moves={filteredMoves}
                      totalUnfilteredCount={allFlaggedMoves.length}
                      blunderCount={summary.totalBlunders}
                      mistakeCount={summary.totalMistakes}
                      missedWinCount={profile.missedWinsCount}
                      tacticalCount={profile.tacticalCount}
                      positionalCount={profile.positionalCount}
                      selectedMoveId={selectedMove?.id ?? null}
                      filter={filter}
                      sortBy={sortBy}
                      searchQuery={searchQuery}
                      gamesAnalyzed={summary.gamesAnalyzed}
                      isAnalyzing={isAnalyzing}
                      onSelectMove={(move) => setSelectedMoveId(move.id)}
                      onFilterChange={setFilter}
                      onSortChange={setSortBy}
                      onSearchChange={setSearchQuery}
                    />
                  </div>

                  <div className="lg:col-span-5 min-w-0">
                    <BoardInspector
                      move={selectedMove}
                      currentIndex={selectedIndex}
                      totalMoves={filteredMoves.length}
                      explanation={selectedMoveKey ? explanations[selectedMoveKey] ?? null : null}
                      thoughtNote={selectedMoveKey ? thoughts[selectedMoveKey] ?? null : null}
                      isExplainingThisMove={Boolean(selectedMoveKey && explainingKey === selectedMoveKey)}
                      isAnyExplanationLoading={explainingKey !== null}
                      explainError={selectedMoveKey ? explainErrors[selectedMoveKey] ?? null : null}
                      onSaveThought={handleSaveThought}
                      onExplain={(move, thoughtText) => void handleExplainMove(move, thoughtText)}
                      onAskAboutPosition={handleAskAboutPositionFromBoard}
                      onPrev={handlePrevMove}
                      onNext={handleNextMove}
                    />
                  </div>
                </div>
              </>
            )}
          </>
        )}

        {/* ANALYSE A POSITION (free engine board, kept from the old Play tab) */}
        {activeTab === 'review' && (
          <Suspense fallback={tabFallback}>
            <details className="mt-6 bg-white border border-[#E5E5E0] rounded-xl px-4 py-3">
              <summary className="text-sm font-semibold text-[#14171A] cursor-pointer">
                Analyse a position
              </summary>
              <div className="pt-3">
                <AnalysisAndLocalBoard />
              </div>
            </details>
          </Suspense>
        )}

        {/* PROFILE TAB */}
        {activeTab === 'profile' && (
          <Suspense fallback={tabFallback}>
            <ProfileTab
            profile={displayedProfile}
            games={displayedGames}
            archivedGames={archivedGamesList}
            archive={archiveSummary}
            timeClassFilter={profileTimeClass}
            onTimeClassFilterChange={setProfileTimeClass}
            snapshots={snapshots}
            coachSummary={coachSummary}
            thoughtNoteCount={nonEmptyThoughtEntries.length}
            thoughtPatterns={thoughtPatterns}
            isTagging={isTagging}
            taggingProgress={taggingProgress}
            tagError={tagError}
            isSummarizing={isSummarizing}
            summaryError={summaryError}
            isAnalyzingThoughts={isAnalyzingThoughts}
            thoughtPatternsError={thoughtPatternsError}
            onTagAll={() => void handleTagAll()}
            onGenerateSummary={() => void handleGenerateSummary()}
            onAnalyzeThoughts={() => void handleAnalyzeThoughts()}
            />
          </Suspense>
        )}

        {/* TRAIN TAB */}
        {activeTab === 'train' && (
          <Suspense fallback={tabFallback}>
            <TrainTab
            allMoves={allFlaggedMoves}
            explanations={explanations}
            tags={tags}
            puzzleProgress={puzzleProgress}
            lichessStats={lichessStats}
            weakThemes={weakThemes}
            archive={archiveSummary}
            requestedDrillMove={debriefDrillMove}
            onConsumeRequestedDrill={() => setDebriefDrillMove(null)}
            onUpdatePuzzleProgress={handleUpdatePuzzleProgress}
            onRecordLichessAttempt={handleRecordLichessAttempt}
            />
          </Suspense>
        )}

        {/* PLAN TAB */}
        {activeTab === 'plan' && (
          <Suspense fallback={tabFallback}>
            <PlanTab
            currentPlan={currentPlan}
            gamesCount={totalAnalysesCount}
            archive={archiveSummary}
            isGeneratingPlan={isGeneratingPlan}
            isGeneratingReview={isGeneratingReview}
            planError={planError}
            showInactivityReminder={showInactivityReminder}
            games={gameResults}
            archivedGames={archivedGamesList}
            puzzleProgress={puzzleProgress}
            snapshots={snapshots}
            onGeneratePlan={() => void handleGeneratePlan()}
            onGenerateReview={() => void handleGenerateReview()}
            onToggleTask={handleTogglePlanTask}
            onGoToTrain={() => setActiveTab('train')}
            />
          </Suspense>
        )}

        {/* OPENINGS TAB */}
        {activeTab === 'openings' && (
          <Suspense fallback={tabFallback}>
            <OpeningsTab games={gameResults} archivedGames={archivedGamesList} archive={archiveSummary} archiveLoaded={archiveSummaryLoaded} />
          </Suspense>
        )}

        {/* COACH TAB */}
        {activeTab === 'coach' && (
          <Suspense fallback={tabFallback}>
            <CoachTab
            messages={chatMessages}
            pendingFen={pendingFen}
            isBusy={isChatBusy}
            statusMessage={chatStatus}
            error={chatError}
            games={gameResults}
            archive={archiveSummary}
            thoughtNotes={thoughts}
            playerContext={playerContext}
            profileRefreshing={profileRefreshing}
            profileRefreshError={profileRefreshError}
            profileLastRefreshedAt={profileLastRefreshedAt}
            profileLastRating={profileLastRating}
            profileLastAim={profileLastAim}
            onRefreshCoachProfile={() => void handleRefreshCoachProfile()}
            onSendChat={(text, ctx) => void handleSendChat(text, ctx)}
            onAskPosition={(fen, q, ctx) => void handleAskPosition(fen, q, ctx)}
            onCancel={handleCancelChat}
            onClearChat={() => void handleClearChat()}
            onNavigateTab={(tab) => setActiveTab(tab as AppTab)}
            onConsumePendingFen={() => setPendingFen(null)}
            />
          </Suspense>
        )}

        {/* SETTINGS TAB */}
        {activeTab === 'settings' && (
          <SettingsTab
            username={username}
            analysisScope={analysisScope}
            cachedGamesCount={totalAnalysesCount}
            archivedGamesCount={totalGamesCount}
            unanalyzedArchivedCount={unanalyzedArchivedCount}
            supabaseUnanalyzedCount={supabaseUnanalyzedCount}
            isSignedIn={coachUser !== null}
            isAnalyzing={isAnalyzing}
            callsToday={queueState.callsToday}
            autoSyncEnabled={autoSyncEnabled}
            autoSyncAnalyze={autoSyncAnalyze}
            autoOpenLastGame={autoOpenLastGame}
            lichessUsername={lichessUsername}
            lastAutoSyncAt={lastAutoSyncAt}
            cloud={cloudStatusForDisplay}
            cloudCountsReady={displayCloudCounts !== null}
            cloudCountsError={cloudCountsError}
            archive={archiveSync}
            onUsernameChange={handleUsernameChange}
            onLichessUsernameChange={handleLichessUsernameChange}
            onAnalysisScopeChange={handleAnalysisScopeChange}
            onAutoSyncEnabledChange={handleAutoSyncEnabledChange}
            onAutoSyncAnalyzeChange={handleAutoSyncAnalyzeChange}
            onAutoOpenLastGameChange={handleAutoOpenLastGameChange}
            onCheckNewGamesNow={() => checkForNewGames({ force: true })}
            onImportLichessGames={handleImportLichessGames}
            onSignInGoogle={handleSignInGoogle}
            onSignOut={handleSignOut}
            onSyncCloudNow={handleSyncCloudNow}
            onRefreshCloudCounts={refreshCloudCounts}
            onStartArchiveSync={handleStartArchiveSync}
            onPauseArchiveSync={handlePauseArchiveSync}
            onResetArchiveCursor={handleResetArchiveCursor}
            batchWorkerChoice={batchWorkerChoice}
            onBatchWorkerChoiceChange={handleBatchWorkerChoiceChange}
            offlineWindowDays={offlineWindowDays}
            onOfflineWindowChange={(days) => void handleOfflineWindowChange(days)}
            offlineWindowBusy={cacheWindowBusy}
            pinnedGamesCount={pinnedGameIds.size}
            onClearPinnedGames={() => void handleClearPinnedGames()}
            onAnalyzeArchivedBatch={handleAnalyzeArchivedBatch}
            onAnalyzeSupabaseBatch={handleAnalyzeSupabaseBatch}
            onExportData={handleExportData}
            onImportData={handleImportData}
            onClearAllData={handleClearAllData}
          />
        )}
      </main>

      <footer className="border-t border-[#E5E5E0] bg-white mt-8">
        <div className="max-w-[1360px] mx-auto px-4 sm:px-6 py-4 flex flex-wrap items-center justify-between gap-2 text-xs text-[#6B7280]">
          <span>
            Chess Coach · Stockfish 19 Lite WASM ·{' '}
            {coachUser ? 'Synced to cloud + cached locally' : 'Stored locally in IndexedDB'}
          </span>
          <span className="tabular-nums font-mono">
            Mistake 150–299 cp · Blunder 300+ cp · Gemini calls today: {queueState.callsToday}
          </span>
        </div>
      </footer>

      <OfflineIndicator />
    </div>
  );
}
