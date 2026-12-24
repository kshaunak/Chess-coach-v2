import { StockfishEngineWorker } from './engineWorker.ts';

/**
 * Parallel batch-analysis worker pool.
 *
 * One StockfishEngineWorker (one Web Worker, single-threaded
 * stockfish-19-lite-single.wasm) per slot, each analysing a different game
 * concurrently. The lite build does not support multi-threaded search, so
 * the Stockfish `Threads` UCI option is never touched — parallelism comes
 * only from running several single-threaded engines side by side, all at
 * the same ANALYSIS_DEPTH (12) as the sequential path.
 *
 * The pool is deliberately dumb: it owns engine lifetimes (init / recycle /
 * terminate) and nothing else. Game dispatch, per-game analysis
 * (analyzeParsedGame), saving and cloud flushing stay in the shared batch
 * core in App.tsx (runBatchAnalysis), so both batch flows — local archived
 * and Supabase-backed — use the same pool and the same code path.
 */

export type BatchWorkerChoice = 'auto' | '1' | '2' | '4';

export const MAX_BATCH_WORKERS = 6;
export const DEFAULT_BATCH_WORKER_CHOICE: BatchWorkerChoice = 'auto';

export function isBatchWorkerChoice(value: unknown): value is BatchWorkerChoice {
  return value === 'auto' || value === '1' || value === '2' || value === '4';
}

/**
 * Resolves a user choice to a concrete pool size.
 * - Explicit 1 / 2 / 4: exactly that many workers.
 * - Auto: one core left free for the UI, capped at MAX_BATCH_WORKERS.
 *   Falls back to 1 when hardwareConcurrency is unavailable or 1.
 */
export function resolveBatchPoolSize(
  choice: BatchWorkerChoice,
  hardwareConcurrency?: number,
): number {
  if (choice !== 'auto') return Number(choice);
  const cores =
    typeof hardwareConcurrency === 'number'
      ? hardwareConcurrency
      : typeof navigator !== 'undefined'
        ? navigator.hardwareConcurrency
        : undefined;
  if (typeof cores !== 'number' || !Number.isFinite(cores) || cores <= 1) return 1;
  return Math.min(MAX_BATCH_WORKERS, Math.max(1, Math.floor(cores) - 1));
}

interface PoolSlot {
  engine: StockfishEngineWorker;
  gamesDone: number;
  alive: boolean;
}

export class StockfishEnginePool {
  private slots: PoolSlot[] = [];

  constructor(private readonly requestedSize: number) {
    const size = Math.max(1, Math.min(MAX_BATCH_WORKERS, Math.floor(requestedSize) || 1));
    this.slots = Array.from({ length: size }, () => ({
      engine: new StockfishEngineWorker(),
      gamesDone: 0,
      alive: true,
    }));
  }

  /** Configured size (slots created), which may exceed the live count after failures. */
  get size(): number {
    return this.slots.length;
  }

  /** Slots whose engine is currently usable. */
  liveSize(): number {
    return this.slots.filter((s) => s.alive).length;
  }

  isAlive(slot: number): boolean {
    return this.slots[slot]?.alive === true;
  }

  engineFor(slot: number): StockfishEngineWorker {
    const entry = this.slots[slot];
    if (!entry || !entry.alive) throw new Error('Stockfish pool slot is not available.');
    return entry.engine;
  }

  gamesDone(slot: number): number {
    return this.slots[slot]?.gamesDone ?? 0;
  }

  noteGameDone(slot: number): void {
    const entry = this.slots[slot];
    if (entry) entry.gamesDone += 1;
  }

  /**
   * Initialises all slots in parallel. A slot that fails to start is
   * retried once, then marked dead so the batch runs on the remaining
   * workers instead of failing outright. Throws only if no worker starts.
   */
  async init(): Promise<void> {
    const initSlot = async (entry: PoolSlot): Promise<void> => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await entry.engine.init();
          return;
        } catch {
          entry.engine.terminate();
          entry.engine = new StockfishEngineWorker();
        }
      }
      entry.alive = false;
      entry.engine.terminate();
    };
    await Promise.all(this.slots.map(initSlot));
    if (this.liveSize() === 0) {
      throw new Error('Stockfish engine failed to start in any worker.');
    }
  }

  /**
   * Recycles only this slot's worker (terminate + fresh engine + init),
   * e.g. after a crash or on the 15-game recycle interval. Other slots
   * keep analysing. Throws — and marks the slot dead — if the fresh
   * engine cannot start; the caller should drop that slot, not the pool.
   */
  async recycleSlot(slot: number): Promise<void> {
    const entry = this.slots[slot];
    if (!entry) throw new Error('Stockfish pool slot is not available.');
    entry.engine.terminate();
    entry.engine = new StockfishEngineWorker();
    entry.gamesDone = 0;
    try {
      await entry.engine.init();
    } catch (err) {
      entry.alive = false;
      entry.engine.terminate();
      throw err;
    }
  }

  terminateSlot(slot: number): void {
    const entry = this.slots[slot];
    if (!entry) return;
    entry.alive = false;
    entry.engine.terminate();
  }

  terminateAll(): void {
    for (const entry of this.slots) {
      entry.alive = false;
      entry.engine.terminate();
    }
  }
}
