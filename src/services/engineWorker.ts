import { Chess } from 'chess.js';
import type { MultiPvLine, StockfishEval } from '../types/chess.ts';

const WORKER_SCRIPT_URL = '/engine/stockfish-19-lite-single.js';
export const MATE_CLAMP_CP = 1000;
export const PV_SAN_LIMIT = 4;

export function cpToPawns(cp: number): number {
  return Number((cp / 100).toFixed(2));
}

export function pvUciToSan(
  fen: string,
  pvUci: string[] | undefined | null,
  limit = PV_SAN_LIMIT,
): string[] {
  const result: string[] = [];
  // Supabase-loaded flagged moves carry no PV (the server stores only
  // key moments), so callers pass `undefined` here. The old code read
  // `pvUci.length` unguarded and threw inside BoardInspector's render
  // (pvSanMoves useMemo) as soon as the Review tab auto-selected the
  // first flagged move — the whole app crashed on first load with the
  // error boundary. A missing PV is an empty line, not an exception.
  if (!pvUci || pvUci.length === 0) return result;
  try {
    const chess = new Chess(fen);
    const maxMoves = Math.min(limit, pvUci.length);
    for (let i = 0; i < maxMoves; i++) {
      const uci = pvUci[i];
      if (!uci || uci.length < 4) break;
      const move = chess.move({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        promotion: uci.length > 4 ? uci[4] : undefined,
      });
      if (!move) break;
      result.push(move.san);
    }
  } catch {
    return result;
  }
  return result;
}

export function clampScoreCp(cp: number, mate: number | null): number {
  if (mate !== null) {
    if (mate > 0) return MATE_CLAMP_CP;
    if (mate < 0) return -MATE_CLAMP_CP;
    return -MATE_CLAMP_CP;
  }
  return Math.round(cp);
}

/**
 * Returns the UCI string when it names a legal move in the given position,
 * otherwise null. Engine output must never be trusted blindly: a stale or
 * glitched bestmove (wrong position, truncated PV, '0000') applied with
 * chess.move() throws, and a bot turn that throws without moving leaves the
 * game stuck on the engine's turn forever — no state changes, so the bot
 * effect never re-runs. Every consumer must validate through here first.
 */
export function legalMoveUci(fen: string, uci: string | null | undefined): string | null {
  if (!uci || uci.length < 4) return null;
  try {
    const chess = new Chess(fen);
    const legal = chess.moves({ verbose: true });
    return legal.some((m) => `${m.from}${m.to}${m.promotion ?? ''}` === uci)
      ? uci
      : null;
  } catch {
    return null;
  }
}

/** UCI of an arbitrary legal move in the position (deterministic first), or null when none exist. */
export function firstLegalMoveUci(fen: string): string | null {
  try {
    const chess = new Chess(fen);
    const legal = chess.moves({ verbose: true });
    if (legal.length === 0) return null;
    const m = legal[0];
    return `${m.from}${m.to}${m.promotion ?? ''}`;
  } catch {
    return null;
  }
}

interface ParsedInfoLine {
  depth: number;
  scoreCp: number;
  mate: number | null;
  pv: string[];
  isBound: boolean;
  multiPv: number;
}

function parseInfoLine(line: string): ParsedInfoLine | null {
  if (!line.startsWith('info ')) return null;
  const depthMatch = line.match(/\bdepth\s+(\d+)/);
  const scoreMatch = line.match(/\bscore\s+(cp|mate)\s+(-?\d+)/);
  if (!depthMatch || !scoreMatch) return null;

  const depth = parseInt(depthMatch[1], 10);
  const multiPvMatch = line.match(/\bmultipv\s+(\d+)/);
  const multiPv = multiPvMatch ? parseInt(multiPvMatch[1], 10) : 1;
  const scoreType = scoreMatch[1];
  const scoreVal = parseInt(scoreMatch[2], 10);
  const isBound = /\b(lowerbound|upperbound)\b/.test(line);

  const pvIndex = line.indexOf(' pv ');
  const pv =
    pvIndex !== -1
      ? line
          .slice(pvIndex + 4)
          .trim()
          .split(/\s+/)
          .filter(Boolean)
      : [];

  if (scoreType === 'mate') {
    return {
      depth,
      scoreCp: clampScoreCp(0, scoreVal),
      mate: scoreVal,
      pv,
      isBound,
      multiPv,
    };
  }

  return {
    depth,
    scoreCp: scoreVal,
    mate: null,
    pv,
    isBound,
    multiPv,
  };
}

/**
 * Wrapper around the single-threaded Stockfish 19 Lite WASM build running in a Web Worker.
 * Does not require COOP/COEP headers or SharedArrayBuffer.
 */
export class StockfishEngineWorker {
  private worker: Worker | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private messageListeners = new Set<(line: string) => void>();
  private currentAbort: (() => void) | null = null;

  private emit(line: string): void {
    for (const listener of this.messageListeners) {
      listener(line);
    }
  }

  private send(command: string): void {
    this.worker?.postMessage(command);
  }

  private waitForLine(
    predicate: (line: string) => boolean,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        this.messageListeners.delete(onMessage);
        window.clearTimeout(timer);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new DOMException('Engine search aborted', 'AbortError'));
      };

      const onMessage = (line: string) => {
        if (settled) return;
        if (predicate(line)) {
          settled = true;
          cleanup();
          resolve(line);
        }
      };

      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Stockfish worker timed out while responding.'));
      }, timeoutMs);

      this.messageListeners.add(onMessage);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async init(): Promise<void> {
    if (this.initialized && this.worker) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      this.terminate();

      const worker = new Worker(WORKER_SCRIPT_URL);
      this.worker = worker;

      await new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(() => {
          reject(new Error('Stockfish engine took too long to initialize.'));
        }, 20000);

        const handleError = (event: ErrorEvent) => {
          window.clearTimeout(timeout);
          worker.removeEventListener('error', handleError);
          reject(new Error(event.message || 'Failed to load Stockfish WASM worker.'));
        };

        const handleMessage = (event: MessageEvent) => {
          const data = event.data;
          if (typeof data !== 'string') return;
          const lines = data.split(/\r?\n/);
          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line) continue;
            if (line === 'uciok') {
              worker.postMessage('setoption name Hash value 32');
              worker.postMessage('isready');
            } else if (line === 'readyok' && !this.initialized) {
              this.initialized = true;
              window.clearTimeout(timeout);
              worker.removeEventListener('error', handleError);
              resolve();
            }
            this.emit(line);
          }
        };

        worker.addEventListener('error', handleError);
        worker.addEventListener('message', handleMessage);
        worker.postMessage('uci');
      });
    })();

    try {
      await this.initPromise;
    } catch (err) {
      this.initPromise = null;
      this.terminate();
      throw err;
    }
  }

  async newGame(): Promise<void> {
    if (!this.worker || !this.initialized) return;
    this.send('ucinewgame');
    this.send('isready');
    await this.waitForLine((line) => line === 'readyok', 5000);
  }

  async stop(): Promise<void> {
    this.currentAbort?.();
    if (!this.worker || !this.initialized) return;
    this.send('stop');
    try {
      await this.waitForLine((line) => line === 'readyok' || line.startsWith('bestmove'), 1500);
    } catch {
      // Ignore stop timeout.
    }
  }

  async evaluatePosition(
    fen: string,
    depth: number,
    signal?: AbortSignal,
  ): Promise<StockfishEval> {
    await this.init();
    if (!this.worker) {
      throw new Error('Stockfish worker is not available.');
    }

    if (signal?.aborted) {
      throw new DOMException('Engine search aborted', 'AbortError');
    }

    // Ensure engine is idle before dispatching the next position.
    this.send('isready');
    await this.waitForLine((line) => line === 'readyok', 5000, signal);

    return new Promise<StockfishEval>((resolve, reject) => {
      let settled = false;
      let latestExact: ParsedInfoLine | null = null;
      let latestAny: ParsedInfoLine | null = null;
      // Deepest info line that actually carries a PV. A bound line
      // (upperbound/lowerbound) has a score but no PV — resolving the
      // search timer from one manufactures a result with bestMoveUci
      // null, which the drill enrich reads as "Stockfish could not find
      // the best move" on first open of a cold worker.
      let latestWithPv: ParsedInfoLine | null = null;
      const activeWorker = this.worker;

      const cleanup = () => {
        this.messageListeners.delete(onMessage);
        activeWorker?.removeEventListener('error', onWorkerError);
        window.clearTimeout(timer);
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
        this.currentAbort = null;
      };

      const onWorkerError = (event: ErrorEvent) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(event.message || 'Stockfish WASM worker crashed.'));
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.send('stop');
        reject(new DOMException('Engine search aborted', 'AbortError'));
      };

      this.currentAbort = onAbort;

      const onMessage = (line: string) => {
        if (settled) return;

        if (line.startsWith('info ')) {
          const parsed = parseInfoLine(line);
          if (parsed) {
            if (!latestAny || parsed.depth >= latestAny.depth) {
              latestAny = parsed;
            }
            if (!parsed.isBound && (!latestExact || parsed.depth >= latestExact.depth)) {
              latestExact = parsed;
            }
            if (parsed.pv.length > 0 && (!latestWithPv || parsed.depth >= latestWithPv.depth)) {
              latestWithPv = parsed;
            }
          }
          return;
        }

        if (line.startsWith('bestmove')) {
          settled = true;
          cleanup();
          const parts = line.split(/\s+/);
          const rawBest = parts[1];
          const bestMoveUci =
            rawBest && rawBest !== '(none)' && rawBest !== '0000' ? rawBest : null;
          const chosen = latestExact ?? latestAny;

          const scoreCp = chosen ? chosen.scoreCp : 0;
          const pv = chosen?.pv ?? (bestMoveUci ? [bestMoveUci] : []);
          resolve({
            scoreCp,
            scorePawns: cpToPawns(scoreCp),
            mate: chosen ? chosen.mate : null,
            bestMoveUci,
            pv,
            pvSan: pvUciToSan(fen, pv, PV_SAN_LIMIT),
            depth: chosen?.depth ?? depth,
          });
        }
      };

      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        this.send('stop');
        // Only salvage a partial result when some info line carried a
        // PV: without one there is no best move to report, and resolving
        // with bestMoveUci null would be read downstream as "Stockfish
        // could not find the best move". A timeout with no PV is a
        // failure, not a result — callers retry or report it honestly.
        const chosen = latestWithPv;
        if (chosen) {
          resolve({
            scoreCp: chosen.scoreCp,
            scorePawns: cpToPawns(chosen.scoreCp),
            mate: chosen.mate,
            bestMoveUci: chosen.pv[0] ?? null,
            pv: chosen.pv,
            pvSan: pvUciToSan(fen, chosen.pv, PV_SAN_LIMIT),
            depth: chosen.depth,
          });
        } else {
          reject(new Error(`Engine timed out analyzing position at depth ${depth}.`));
        }
      }, 20000);

      activeWorker?.addEventListener('error', onWorkerError);
      this.messageListeners.add(onMessage);
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.send(`position fen ${fen}`);
      this.send(`go depth ${depth}`);
    });
  }

  /**
   * Evaluates a position with MultiPV (default depth 14, 3 top lines) for Coach position questions.
   * Resets MultiPV back to 1 afterwards so standard analysis remains unaffected.
   */
  async evaluateMultiPv(
    fen: string,
    depth = 14,
    multiPv = 3,
    signal?: AbortSignal,
  ): Promise<MultiPvLine[]> {
    await this.init();
    if (!this.worker) {
      throw new Error('Stockfish worker is not available.');
    }
    if (signal?.aborted) {
      throw new DOMException('Engine search aborted', 'AbortError');
    }

    this.send(`setoption name MultiPV value ${multiPv}`);
    this.send('isready');
    await this.waitForLine((line) => line === 'readyok', 5000, signal);

    try {
      return await new Promise<MultiPvLine[]>((resolve, reject) => {
        let settled = false;
        const linesByRank = new Map<number, ParsedInfoLine>();

        const cleanup = () => {
          this.messageListeners.delete(onMessage);
          window.clearTimeout(timer);
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
          }
          this.currentAbort = null;
        };

        const buildLines = (): MultiPvLine[] => {
          return Array.from(linesByRank.entries())
            .sort((a, b) => a[0] - b[0])
            .slice(0, multiPv)
            .map(([rank, info]) => ({
              rank,
              scoreCp: info.scoreCp,
              scorePawns: cpToPawns(info.scoreCp),
              mate: info.mate,
              pvUci: info.pv.slice(0, 6),
              pvSan: pvUciToSan(fen, info.pv, 6),
            }));
        };

        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanup();
          this.send('stop');
          reject(new DOMException('Engine search aborted', 'AbortError'));
        };

        this.currentAbort = onAbort;

        const onMessage = (line: string) => {
          if (settled) return;
          if (line.startsWith('info ')) {
            const parsed = parseInfoLine(line);
            if (!parsed) return;
            const prev = linesByRank.get(parsed.multiPv);
            if (
              !prev ||
              parsed.depth > prev.depth ||
              (parsed.depth === prev.depth && (!parsed.isBound || prev.isBound))
            ) {
              linesByRank.set(parsed.multiPv, parsed);
            }
            return;
          }
          if (line.startsWith('bestmove')) {
            settled = true;
            cleanup();
            resolve(buildLines());
          }
        };

        const timer = window.setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          this.send('stop');
          const result = buildLines();
          if (result.length > 0) {
            resolve(result);
          } else {
            reject(new Error(`Engine timed out running MultiPV analysis at depth ${depth}.`));
          }
        }, 45000);

        this.messageListeners.add(onMessage);
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
        }

        this.send(`position fen ${fen}`);
        this.send(`go depth ${depth}`);
      });
    } finally {
      if (this.worker && this.initialized) {
        this.send('setoption name MultiPV value 1');
        this.send('isready');
      }
    }
  }

  terminate(): void {
    this.currentAbort?.();
    this.messageListeners.clear();
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore terminate errors.
      }
      this.worker = null;
    }
    this.initialized = false;
    this.initPromise = null;
  }
}
