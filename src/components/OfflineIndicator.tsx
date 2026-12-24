import { useCallback, useEffect, useRef, useState } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { AlertTriangle, RefreshCw, WifiOff, X } from 'lucide-react';
import { auth } from '../firebase.ts';
import { useOnlineStatus } from '../hooks/useOnlineStatus.ts';
import {
  dismissCloudPullCapWarning,
  getCloudPullCapWarning,
  type CloudPullCapWarning,
} from '../services/cloudSync.ts';
import {
  getOutboxSummary,
  processOutbox,
  type OutboxSummary,
} from '../services/offlineOutbox.ts';

/**
 * Slice E — offline + sync-honesty indicator (rendered globally in App).
 *
 * - Offline: the existing banner, plus how many outbox items are queued.
 * - Online: a visible warning when the last cloud pull hit its 12,500-doc
 *   cap ("showing first 12,500 — some older data not synced"), dismissible
 *   (it reappears if a later pull caps again).
 * - Outbox: pending/failed counts with a manual Retry button. The outbox is
 *   also retried automatically on reconnect and on mount while online.
 * - When online with no warnings and an empty outbox, renders nothing.
 */
export function OfflineIndicator() {
  const isOnline = useOnlineStatus();
  const [uid, setUid] = useState<string | null>(auth.currentUser?.uid ?? null);
  const [capWarning, setCapWarning] = useState<CloudPullCapWarning | null>(null);
  const [outbox, setOutbox] = useState<OutboxSummary | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [retryMessage, setRetryMessage] = useState<string | null>(null);
  const uidRef = useRef<string | null>(uid);
  uidRef.current = uid;

  const refresh = useCallback(async () => {
    try {
      const [warning, summary] = await Promise.all([
        getCloudPullCapWarning(),
        getOutboxSummary(),
      ]);
      setCapWarning(warning);
      setOutbox(summary);
    } catch {
      // IndexedDB unavailable (private mode, etc.): stay quiet rather than
      // breaking the global indicator.
    }
  }, []);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => setUid(user?.uid ?? null));
    return unsub;
  }, []);

  useEffect(() => {
    void refresh();
    const onVisible = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(refresh, 30000);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(timer);
    };
  }, [refresh]);

  // Retry the outbox automatically on reconnect (and once on mount while
  // online). Failures stay queued with their last error — never dropped.
  useEffect(() => {
    if (!isOnline || !uid) return;
    let cancelled = false;
    void processOutbox(uid).then((result) => {
      if (cancelled) return;
      if (result.failed > 0) {
        setRetryMessage(`${result.failed} item${result.failed === 1 ? '' : 's'} still waiting — will retry on the next reconnect.`);
      }
      void refresh();
    });
    return () => {
      cancelled = true;
    };
  }, [isOnline, uid, refresh]);

  const handleRetry = useCallback(async () => {
    const currentUid = uidRef.current;
    if (!currentUid || !navigator.onLine || retrying) return;
    setRetrying(true);
    setRetryMessage(null);
    try {
      const result = await processOutbox(currentUid);
      setRetryMessage(
        result.failed === 0
          ? result.succeeded > 0
            ? `Synced ${result.succeeded} queued item${result.succeeded === 1 ? '' : 's'}.`
            : 'Nothing left to sync.'
          : `${result.succeeded} synced, ${result.failed} still waiting — ${result.failures[0]?.error ?? 'will retry later.'}`,
      );
    } catch (err) {
      setRetryMessage(err instanceof Error ? err.message : 'Retry failed.');
    } finally {
      setRetrying(false);
      await refresh();
    }
  }, [retrying, refresh]);

  const handleDismissCapWarning = useCallback(async () => {
    await dismissCloudPullCapWarning();
    setCapWarning(null);
  }, []);

  const queuedCount = (outbox?.pending ?? 0) + (outbox?.failed ?? 0);

  if (isOnline && !capWarning && queuedCount === 0 && !retryMessage) return null;

  return (
    <div className="fixed bottom-4 left-4 z-50 flex flex-col gap-2 max-w-[calc(100vw-2rem)]">
      {!isOnline && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg bg-[#14171A] border border-[#2A2F36] px-3.5 py-2 text-xs font-medium text-white shadow-lg"
        >
          <WifiOff size={14} className="text-[#F59E0B] shrink-0" />
          <span>
            Offline mode — saved games, Stockfish &amp; puzzles still work
            {queuedCount > 0 &&
              ` · ${queuedCount} change${queuedCount === 1 ? '' : 's'} queued for sync`}
          </span>
        </div>
      )}

      {capWarning && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg bg-[#FFFBEB] border border-[#F59E0B] px-3.5 py-2.5 text-xs text-[#92400E] shadow-lg"
        >
          <AlertTriangle size={14} className="shrink-0 mt-0.5" />
          <span className="leading-relaxed">
            <span className="font-semibold">Showing first 12,500 — some older data not synced.</span>{' '}
            The cloud pull hit its limit for {capWarning.collections.join(', ')} (
            {capWarning.collections
              .map(
                (c) =>
                  `${(capWarning.pulledCounts[c] ?? 0).toLocaleString()} of ${(capWarning.cloudCounts[c] ?? 0).toLocaleString()}`,
              )
              .join('; ')}
            ). Older games stay local-only until the library shrinks below the cap.
          </span>
          <button
            type="button"
            onClick={() => void handleDismissCapWarning()}
            aria-label="Dismiss sync limit warning"
            className="shrink-0 p-0.5 rounded hover:bg-[#FEF3C7] cursor-pointer"
          >
            <X size={13} />
          </button>
        </div>
      )}

      {isOnline && queuedCount > 0 && (
        <div
          role="status"
          className="flex items-center gap-2 rounded-lg bg-white border border-[#E5E5E0] px-3.5 py-2 text-xs font-medium text-[#14171A] shadow-lg"
        >
          <RefreshCw size={13} className={retrying ? 'animate-spin text-[#15803D]' : 'text-[#15803D]'} />
          <span className="tabular-nums">
            {outbox?.pending ?? 0} queued · {outbox?.failed ?? 0} failed
            {outbox?.lastError ? ` — ${outbox.lastError}` : ''}
          </span>
          <button
            type="button"
            disabled={retrying}
            onClick={() => void handleRetry()}
            className="ml-1 h-7 px-2.5 text-xs font-semibold bg-[#14171A] text-white rounded-md hover:bg-[#2A2F36] disabled:opacity-50 cursor-pointer shrink-0"
          >
            {retrying ? 'Retrying…' : 'Retry sync'}
          </button>
        </div>
      )}

      {isOnline && retryMessage && queuedCount === 0 && (
        <div
          role="status"
          className="rounded-lg bg-[#F0FDF4] border border-[#BBF7D0] px-3.5 py-2 text-xs font-medium text-[#14532D] shadow-lg"
        >
          {retryMessage}
        </div>
      )}
    </div>
  );
}
