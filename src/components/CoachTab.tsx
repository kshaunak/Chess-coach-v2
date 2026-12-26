import { useEffect, useMemo, useState } from 'react';
import { Chess } from 'chess.js';
import { AlertCircle, Loader2, RefreshCw, Send, Trash2 } from 'lucide-react';
import { POSITION_QUESTION_DEPTH, POSITION_QUESTION_MULTIPV } from '../config.ts';
import type { ChatMessage, GameAnalysisResult, MultiPvLine, ThoughtNoteRecord } from '../types/chess.ts';
import type { PlayerCoachContext } from '../services/coachExplanation.ts';
import {
  ARCHIVE_NOT_LOADED_MESSAGE,
  formatArchiveLine,
  type ArchiveSummary,
} from '../services/archiveSummary.ts';
import { WeeklyPrescriptionPanel } from './WeeklyPrescriptionPanel.tsx';
import { TiltCoachPanel } from './TiltCoachPanel.tsx';
import { CoachNotebookCard } from './CoachNotebookCard.tsx';
import { GameOfTheWeekCard } from './GameOfTheWeekCard.tsx';
import { MarkdownText } from '../utils/markdown.tsx';

interface CoachTabProps {
  messages: ChatMessage[];
  pendingFen: string | null;
  isBusy: boolean;
  statusMessage: string;
  error: string | null;
  games: GameAnalysisResult[];
  thoughtNotes: Record<string, ThoughtNoteRecord>;
  /** Slice B: derived coach context from App — threaded into the chat and
      position-question calls so the coach answers for this player's actual
      rating / time class instead of the generic fallback. */
  playerContext?: PlayerCoachContext;
  /**
   * Slice B — full-archive summary (profile.archive, parsed in App via
   * parseArchiveSummary). When present, the coach-summary inputs in this
   * tab (the weekly prescription, and the rating / time class threaded
   * into chat + position questions) come from it: the effective context
   * is the archive's current rating and its most-played time class.
   * When it is null the App-provided playerContext is passed through
   * unchanged and the summary inputs show the not-loaded state. The chat
   * itself and its Gemini calls are untouched.
   */
  archive?: ArchiveSummary | null;
  /** Manual coach-profile refresh (App owns the call + state). */
  profileRefreshing?: boolean;
  profileRefreshError?: string | null;
  profileLastRefreshedAt?: number | null;
  profileLastRating?: number | null;
  profileLastAim?: number | null;
  onRefreshCoachProfile?: () => void;
  onSendChat: (text: string, playerContext?: PlayerCoachContext) => void;
  onAskPosition: (fen: string, question: string, playerContext?: PlayerCoachContext) => void;
  onCancel: () => void;
  onClearChat: () => void;
  onNavigateTab: (tabId: string) => void;
  onConsumePendingFen: () => void;
}

const SUGGESTED_CHIPS = [
  'What should I work on this week?',
  'Which thinking error hurts me most?',
  'How can I stop hanging pieces?',
  'Summarize my recent progress',
];

function extractFenFromText(text: string): string | null {
  const fenRegex =
    /\b([rnbqkpRNBQKP1-8]{1,8}(?:\/[rnbqkpRNBQKP1-8]{1,8}){7}\s+[wb]\s+(?:[KQkq]{1,4}|-)\s+(?:[a-h][36]|-)\s+\d+\s+\d+)\b/;
  const match = text.match(fenRegex);
  return match?.[1] ?? null;
}

function isValidFen(fen: string): boolean {
  try {
    new Chess(fen);
    return true;
  } catch {
    return false;
  }
}

export function CoachTab({
  messages,
  pendingFen,
  isBusy,
  statusMessage,
  error,
  games,
  thoughtNotes,
  playerContext,
  archive = null,
  profileRefreshing = false,
  profileRefreshError = null,
  profileLastRefreshedAt = null,
  profileLastRating = null,
  profileLastAim = null,
  onRefreshCoachProfile,
  onSendChat,
  onAskPosition,
  onCancel,
  onClearChat,
  onNavigateTab,
  onConsumePendingFen,
}: CoachTabProps) {
  const [input, setInput] = useState('');
  const [fenInput, setFenInput] = useState('');

  // Slice B: coach context from the full archive when it is present —
  // the archive's current rating, and the rating of its most-played time
  // class when that class carries one. Falls back to the App-provided
  // context (derived from loaded games / snapshots) only while the
  // archive is not loaded.
  const effectivePlayerContext: PlayerCoachContext | undefined = useMemo(() => {
    if (!archive) return playerContext;
    const perTimeClass = archive.perTimeClass ?? {};
    const dominant = Object.entries(perTimeClass).sort(
      (a, b) => (b[1].games ?? 0) - (a[1].games ?? 0),
    )[0];
    const timeClass = dominant?.[0] ?? null;
    const rating =
      (dominant?.[1].currentRating ?? null) ?? archive.currentRating ?? null;
    return {
      rating: typeof rating === 'number' ? rating : null,
      timeClass,
      username: playerContext?.username ?? undefined,
    };
  }, [archive, playerContext]);

  useEffect(() => {
    if (pendingFen) {
      setFenInput(pendingFen);
      onConsumePendingFen();
    }
  }, [onConsumePendingFen, pendingFen]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = input.trim();
    if (!trimmed || isBusy) return;

    const explicitFen = fenInput.trim();
    if (explicitFen && isValidFen(explicitFen)) {
      onAskPosition(explicitFen, trimmed, effectivePlayerContext);
      setInput('');
      return;
    }

    const detectedFen = extractFenFromText(trimmed);
    if (detectedFen && isValidFen(detectedFen)) {
      onAskPosition(detectedFen, trimmed, effectivePlayerContext);
      setInput('');
      return;
    }

    onSendChat(trimmed, effectivePlayerContext);
    setInput('');
  };

  return (
    <div className="space-y-6">
      <WeeklyPrescriptionPanel
        games={games}
        thoughtNotes={thoughtNotes}
        onNavigateTab={onNavigateTab}
        archive={archive}
      />

      {/* Slice B: what the coach's summary inputs are grounded in. */}
      <p className="text-[11px] text-[#6B7280]">
        {archive
          ? `${formatArchiveLine(archive)} — the coach answers from your full-archive profile${effectivePlayerContext?.rating ? ` (rated about ${Math.round(effectivePlayerContext.rating)}${effectivePlayerContext.timeClass ? `, mainly ${effectivePlayerContext.timeClass}` : ''})` : ''}.`
          : ARCHIVE_NOT_LOADED_MESSAGE}
      </p>

      {/* Tranche 2: time & tilt coaching, grounded in the full archive. */}
      <TiltCoachPanel games={games} archive={archive} />

      {/* Game of the week: the single most instructive recent loss, with a
          deep review of its key flagged moves. */}
      <GameOfTheWeekCard
        games={games}
        onAskPosition={(fen, question) =>
          onAskPosition(fen, question, effectivePlayerContext)
        }
      />

      {/* Coach's notebook: observations recomputed from the archive and
          loaded games, each with its stated rule and example games. */}
      <CoachNotebookCard games={games} archive={archive} />

      {/* Coach-profile refresh: the stored profile the coach answers from
          is treated as fresh for 7 days, so after a big batch of new
          analyses it can lag (e.g. an old blitz rating) until the nightly
          recompute. This rebuilds it on demand from all cloud games. A
          failure keeps the old profile — only the error below shows. */}
      {onRefreshCoachProfile && (
        <div className="bg-white border border-[#E5E5E0] rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-medium text-[#14171A]">Coach profile</p>
            <p className="mt-0.5 text-xs text-[#6B7280] leading-relaxed">
              {profileLastRefreshedAt
                ? `Last refreshed ${new Date(profileLastRefreshedAt).toLocaleString()}${profileLastRating !== null ? ` · rating ${profileLastRating}` : ''}${profileLastAim !== null ? ` · aim ${profileLastAim}` : ''}`
                : 'Rebuilds the rating, aim and top leaks the coach answers from, using all your analysed cloud games.'}
            </p>
            {profileRefreshError && (
              <p role="alert" className="mt-1.5 text-xs text-[#991B1B]">
                {profileRefreshError}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onRefreshCoachProfile}
            disabled={profileRefreshing}
            className="h-9 inline-flex items-center gap-1.5 px-3.5 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] disabled:opacity-50 cursor-pointer shrink-0"
          >
            {profileRefreshing ? (
              <Loader2 size={13} className="animate-spin" />
            ) : (
              <RefreshCw size={13} />
            )}
            {profileRefreshing ? 'Refreshing…' : 'Refresh coach profile'}
          </button>
        </div>
      )}

      <div className="bg-white border border-[#E5E5E0] rounded-xl overflow-hidden flex flex-col min-h-[560px]">
      {/* Header */}
      <div className="p-4 sm:p-5 border-b border-[#E5E5E0] flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-[#14171A]">Personal coach chat</h2>
          <p className="mt-0.5 text-xs text-[#6B7280]">
            Grounded in your profile, trend, current plan, and 5 most recent explained mistakes. Keeps last 10 messages.
          </p>
        </div>

        <button
          type="button"
          onClick={onClearChat}
          disabled={isBusy || messages.length === 0}
          className="h-8 px-3 inline-flex items-center gap-1.5 text-xs font-medium text-[#5C6470] bg-[#F8F8F6] border border-[#E5E5E0] rounded-lg hover:bg-[#EFEFEA] disabled:opacity-40 cursor-pointer"
        >
          <Trash2 size={12} />
          Clear history
        </button>
      </div>

      {/* Optional FEN box for position questions */}
      <div className="px-4 sm:px-5 py-3 border-b border-[#EFEFEA] bg-[#FAF9F7] flex flex-col sm:flex-row gap-2 items-stretch sm:items-center">
        <label htmlFor="coach-fen-input" className="text-[11px] font-medium text-[#5C6470] shrink-0">
          Position FEN (optional):
        </label>
        <input
          id="coach-fen-input"
          type="text"
          value={fenInput}
          onChange={(e) => setFenInput(e.target.value)}
          placeholder="Paste a FEN to run Stockfish depth 14 (MultiPV 3) before asking..."
          className="flex-1 h-8 px-2.5 text-xs font-mono bg-white border border-[#E5E5E0] rounded-md text-[#14171A] focus:border-[#14171A] focus:outline-none"
        />
        {fenInput && (
          <button
            type="button"
            onClick={() => setFenInput('')}
            className="text-xs text-[#5C6470] hover:text-[#14171A] cursor-pointer whitespace-nowrap"
          >
            Clear
          </button>
        )}
      </div>

      {/* Messages */}
      <div className="flex-1 p-4 sm:p-5 space-y-4 overflow-y-auto max-h-[460px]">
        {messages.length === 0 ? (
          <div className="py-10 text-center space-y-4">
            <p className="text-sm font-medium text-[#14171A]">Ask your coach anything</p>
            <div className="flex flex-wrap justify-center gap-2">
              {SUGGESTED_CHIPS.map((chip) => (
                <button
                  key={chip}
                  type="button"
                  onClick={() => onSendChat(chip, effectivePlayerContext)}
                  disabled={isBusy}
                  className="px-3 py-1.5 text-xs font-medium bg-[#F6F6F4] hover:bg-[#EAEAE5] text-[#14171A] border border-[#E5E5E0] rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                >
                  {chip}
                </button>
              ))}
            </div>
          </div>
        ) : (
          messages.map((msg) => (
            <div
              key={msg.id}
              className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
            >
              <div
                className={`max-w-[85%] rounded-xl px-4 py-3 text-[13px] leading-relaxed space-y-2 ${
                  msg.role === 'user'
                    ? 'bg-[#14171A] text-white'
                    : 'bg-[#F6F6F4] text-[#14171A] border border-[#E5E5E0]'
                }`}
              >
                {msg.fen && (
                  <div className="text-[11px] font-mono opacity-80 break-all">
                    FEN: {msg.fen}
                  </div>
                )}
                {msg.role === 'assistant' ? (
                  <MarkdownText text={msg.content} />
                ) : (
                  <div className="whitespace-pre-line">{msg.content}</div>
                )}
                {msg.engineLines && msg.engineLines.length > 0 && (
                  <div className="pt-2 border-t border-current/15 space-y-1 text-[11px] font-mono">
                    <div className="font-sans font-semibold opacity-80">
                      Stockfish depth {POSITION_QUESTION_DEPTH} (MultiPV {POSITION_QUESTION_MULTIPV}):
                    </div>
                    {msg.engineLines.map((line: MultiPvLine) => (
                      <div key={line.rank}>
                        #{line.rank} ({line.scorePawns > 0 ? `+${line.scorePawns.toFixed(2)}` : line.scorePawns.toFixed(2)}):{' '}
                        {line.pvSan.join(' ')}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ))
        )}

        {isBusy && (
          <div className="flex items-center justify-between gap-3 text-xs text-[#5C6470] bg-[#FAF9F7] border border-[#E5E5E0] rounded-lg px-3 py-2">
            <div className="flex items-center gap-2 min-w-0">
              <Loader2 size={14} className="animate-spin shrink-0" />
              <span className="truncate">{statusMessage || 'Thinking...'}</span>
            </div>
            <button
              type="button"
              onClick={onCancel}
              className="px-2.5 py-1 text-[11px] font-medium text-[#14171A] bg-white border border-[#D1D5DB] rounded-md hover:bg-[#F3F4F6] cursor-pointer shrink-0"
            >
              Cancel
            </button>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="bg-[#FEF2F2] border border-[#FECACA] rounded-lg p-3 flex items-start gap-2 text-xs text-[#991B1B]"
          >
            <AlertCircle size={14} className="shrink-0 mt-0.5 text-[#C81E1E]" />
            <span>{error}</span>
          </div>
        )}
      </div>

      {/* Composer */}
      <form onSubmit={handleSubmit} className="p-4 border-t border-[#E5E5E0] bg-white space-y-2.5">
        {messages.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {SUGGESTED_CHIPS.map((chip) => (
              <button
                key={chip}
                type="button"
                onClick={() => onSendChat(chip, effectivePlayerContext)}
                disabled={isBusy}
                className="px-2.5 py-1 text-[11px] font-medium bg-[#F6F6F4] hover:bg-[#EAEAE5] text-[#374151] border border-[#E5E5E0] rounded-md cursor-pointer disabled:opacity-50"
              >
                {chip}
              </button>
            ))}
          </div>
        )}
        <div className="flex gap-2">
          <input
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={isBusy}
            placeholder={
              fenInput
                ? 'Ask a question about this FEN position...'
                : 'Ask your coach (or paste a FEN to evaluate with Stockfish)...'
            }
            className="flex-1 h-10 px-3 text-sm bg-[#F8F8F6] border border-[#E5E5E0] rounded-lg text-[#14171A] focus:bg-white focus:border-[#14171A] focus:outline-none"
          />
          <button
            type="submit"
            disabled={isBusy || !input.trim()}
            className="h-10 px-4 inline-flex items-center gap-1.5 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] disabled:opacity-45 cursor-pointer whitespace-nowrap"
          >
            <Send size={13} />
            Send
          </button>
        </div>
      </form>
      </div>
    </div>
  );
}
