import {
  GEMINI_MIN_INTERVAL_MS,
  GEMINI_RATE_LIMIT_BACKOFF_MS,
} from '../config.ts';
import {
  getDailyGeminiCallCount,
  incrementDailyGeminiCallCount,
} from './db.ts';

export class GeminiQueueError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'GeminiQueueError';
    this.status = status;
  }
}

export interface GeminiQueueState {
  inFlight: boolean;
  queuedCount: number;
  callsToday: number;
  backoffUntil: number;
  lastError: string | null;
}

type Listener = (state: GeminiQueueState) => void;

interface QueueTask<T> {
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

/**
 * Single shared Gemini request queue across the entire application.
 * - Executes strictly 1 call at a time
 * - Waits at least 2 seconds between consecutive requests
 * - Backs off on HTTP 429 rate-limit errors
 * - Tracks and persists the daily count of Gemini calls made today
 * - Surfaces HTTP 401 (missing/expired Firebase ID token) as a sign-in
 *   error WITHOUT backoff: retrying an unauthenticated request cannot
 *   succeed, and the user must sign in again. The server now requires
 *   `Authorization: Bearer <Firebase ID token>` on /api/explain and
 *   /api/coach (see api/auth.ts); the token itself is attached by
 *   src/services/coachExplanation.ts (owned by another slice).
 */
class SharedGeminiQueue {
  private queue: Array<QueueTask<unknown>> = [];
  private processing = false;
  private lastCallCompletedAt = 0;
  private backoffUntil = 0;
  private callsToday = 0;
  private lastError: string | null = null;
  private listeners = new Set<Listener>();
  private hydrated = false;

  private notify(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  async hydrate(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;
    try {
      this.callsToday = await getDailyGeminiCallCount();
      this.notify();
    } catch {
      // ignore hydration errors
    }
  }

  async refreshDailyCount(): Promise<void> {
    try {
      this.callsToday = await getDailyGeminiCallCount();
      this.notify();
    } catch {
      // ignore
    }
  }

  getState(): GeminiQueueState {
    return {
      inFlight: this.processing,
      queuedCount: this.queue.length,
      callsToday: this.callsToday,
      backoffUntil: this.backoffUntil,
      lastError: this.lastError,
    };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    void this.hydrate();
    return () => {
      this.listeners.delete(listener);
    };
  }

  enqueue<T>(run: () => Promise<T>): Promise<T> {
    void this.hydrate();
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        run: run as () => Promise<unknown>,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.notify();
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    this.notify();

    try {
      while (this.queue.length > 0) {
        const now = Date.now();
        if (this.backoffUntil > now) {
          const remainingSec = Math.ceil((this.backoffUntil - now) / 1000);
          const task = this.queue.shift()!;
          const msg = `Rate limit reached, try later (wait ~${remainingSec}s).`;
          this.lastError = msg;
          task.reject(new GeminiQueueError(msg, 429));
          this.notify();
          continue;
        }

        const elapsedSinceLast = now - this.lastCallCompletedAt;
        if (this.lastCallCompletedAt > 0 && elapsedSinceLast < GEMINI_MIN_INTERVAL_MS) {
          await sleep(GEMINI_MIN_INTERVAL_MS - elapsedSinceLast);
        }

        const task = this.queue.shift()!;
        this.notify();

        try {
          // Increment daily count right as we dispatch the real request.
          this.callsToday = await incrementDailyGeminiCallCount();
          this.lastError = null;
          this.notify();

          const result = await task.run();
          this.lastCallCompletedAt = Date.now();
          task.resolve(result);
        } catch (err) {
          this.lastCallCompletedAt = Date.now();
          const status =
            err && typeof err === 'object' && 'status' in err
              ? Number((err as { status?: unknown }).status)
              : 0;
          const message = err instanceof Error ? err.message : String(err);
          const is429 =
            status === 429 || /429|rate limit|resource_exhausted/i.test(message);
          const is401 = status === 401;

          if (is401) {
            // Auth failure: no backoff — retrying cannot help. The caller
            // (sign-in flow) must obtain a fresh Firebase ID token.
            this.lastError = 'Your sign-in expired. Please sign in again.';
            task.reject(
              new GeminiQueueError('Your sign-in expired. Please sign in again.', 401),
            );
          } else if (is429) {
            this.backoffUntil = Date.now() + GEMINI_RATE_LIMIT_BACKOFF_MS;
            this.lastError = 'Rate limit reached, try later.';
            task.reject(new GeminiQueueError('Rate limit reached, try later.', 429));
          } else {
            this.lastError = message;
            task.reject(err);
          }
          this.notify();
        }
      }
    } finally {
      this.processing = false;
      this.notify();
    }
  }
}

export const geminiQueue = new SharedGeminiQueue();
