import { useMemo } from 'react';
import { BookOpen, Compass, Swords, Target } from 'lucide-react';
import {
  adviseRepertoire,
  colourInputsFromArchive,
  type AdvisorContext,
  type ColourOpeningInput,
  type ColourRepertoireAdvice,
  type RecommendedLine,
} from '../services/repertoireAdvisor.ts';
import { formatArchiveUpdated, type ArchiveSummary } from '../services/archiveSummary.ts';

interface RepertoireAdvisorPanelProps {
  /** Full-archive summary (`profile.archive`); null until it loads. */
  archive?: ArchiveSummary | null;
  /**
   * Deprecated, ignored: inputs used to be built from opening stats over
   * loaded games and are now derived from `archive.openings`. Kept
   * optional so existing call sites keep compiling until the coordinator
   * rewires them.
   */
  white?: ColourOpeningInput;
  /** Deprecated, ignored — see `white`. */
  black?: ColourOpeningInput;
  /** Optional context (e.g. dominant time control from the archive). */
  context?: AdvisorContext;
  /**
   * Optional: open the trainer in "Play vs bot" mode for a recommended
   * line (its main line becomes the line to play out). When absent the
   * cards show no button.
   */
  onPlayVsBot?: (line: RecommendedLine) => void;
}

function formatPct(value: number | null): string {
  return value === null ? '—' : `${value}%`;
}

function formatEval(value: number | null): string {
  if (value === null) return '—';
  return value > 0 ? `+${value.toFixed(2)}` : value.toFixed(2);
}

function RecommendedLineCard({
  line,
  onPlayVsBot,
}: {
  line: RecommendedLine;
  onPlayVsBot?: (line: RecommendedLine) => void;
}) {
  return (
    <article className="rounded-lg border border-[#E5E5E0] bg-[#FAF9F7] p-4 space-y-2.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h4 className="text-sm font-semibold text-[#14171A]">
            {line.verdict === 'keep' ? 'Keep: ' : 'Learn: '}
            {line.name}
          </h4>
          <p className="mt-0.5 font-mono text-xs text-[#4B5563]">{line.firstMoves}</p>
        </div>
        <span className="text-[11px] font-medium text-[#5C6470] bg-white border border-[#E5E5E0] rounded-full px-2 py-0.5 capitalize">
          {line.character} · {line.theoryLoad} theory
        </span>
      </div>

      <p className="text-xs text-[#1F2937] leading-relaxed">{line.why}</p>

      {line.replaces && (
        <p className="text-xs leading-relaxed text-[#7F1D1D] bg-[#FEF2F2] border border-[#FECACA] rounded-lg px-3 py-2">
          {line.replaces.sentence}
        </p>
      )}

      <p className="font-mono text-[11px] text-[#4B5563] leading-relaxed">
        Main line: {line.mainLine}
      </p>

      <dl className="grid grid-cols-3 gap-2 text-center text-xs">
        <div className="rounded-md bg-white border border-[#EFEFEA] px-2 py-1.5">
          <dt className="text-[11px] text-[#6B7280]">Score %</dt>
          <dd className="font-mono font-semibold text-[#14171A] tabular-nums">
            {formatPct(line.evidence.scorePct)}
          </dd>
        </div>
        <div className="rounded-md bg-white border border-[#EFEFEA] px-2 py-1.5">
          <dt className="text-[11px] text-[#6B7280]">Blunder rate</dt>
          <dd className="font-mono font-semibold text-[#14171A] tabular-nums">
            {formatPct(line.evidence.blunderRatePct)}
          </dd>
        </div>
        <div className="rounded-md bg-white border border-[#EFEFEA] px-2 py-1.5">
          <dt className="text-[11px] text-[#6B7280]">Eval @10</dt>
          <dd className="font-mono font-semibold text-[#14171A] tabular-nums">
            {formatEval(line.evidence.avgEvalAfter10Pawns)}
          </dd>
        </div>
      </dl>
      <p className="text-[11px] text-[#6B7280]">
        {line.evidence.games > 0
          ? `Evidence: ${line.evidence.games} ${line.evidence.games === 1 ? 'game' : 'games'} in the ${line.verdict === 'keep' ? 'line to keep' : 'line being replaced'} (full archive). Score % = (wins + ½ draws) / games.`
          : 'No games in this line yet — this is a generic solid starting point, not a verdict on your play.'}
      </p>

      <div className="space-y-1.5 pt-1 text-xs">
        <p className="flex items-start gap-1.5 text-[#1F2937]">
          <Swords size={13} className="mt-0.5 shrink-0 text-[#5C6470]" />
          <span>
            <span className="font-semibold">Drill: </span>
            {line.drill}
          </span>
        </p>
        <p className="flex items-start gap-1.5 text-[#1F2937]">
          <Target size={13} className="mt-0.5 shrink-0 text-[#5C6470]" />
          <span>
            <span className="font-semibold">Next step: </span>
            {line.nextStep}
          </span>
        </p>
      </div>

      {onPlayVsBot && (
        <button
          type="button"
          onClick={() => onPlayVsBot(line)}
          className="mt-1 h-8 px-3 inline-flex items-center gap-1.5 rounded-lg bg-[#14171A] text-white text-xs font-semibold hover:bg-[#2A2F36] cursor-pointer"
        >
          <Swords size={13} />
          Play vs bot
        </button>
      )}
    </article>
  );
}

function ColourSection({
  advice,
  onPlayVsBot,
}: {
  advice: ColourRepertoireAdvice;
  onPlayVsBot?: (line: RecommendedLine) => void;
}) {
  const label = advice.colour === 'white' ? 'White' : 'Black';
  return (
    <section aria-label={`${label} repertoire advice`} className="space-y-3">
      <div className="flex items-center gap-2">
        <Compass size={15} className="text-[#5C6470]" />
        <h3 className="text-sm font-semibold text-[#14171A]">As {label}</h3>
        {advice.status === 'not-enough-data' && (
          <span className="text-[11px] font-medium text-[#B45309] bg-[#FFFBEB] border border-[#FDE68A] rounded-full px-2 py-0.5">
            Not enough data
          </span>
        )}
      </div>
      <p className="text-xs text-[#374151] leading-relaxed">{advice.headline}</p>
      {advice.recommendations.map((line) => (
        <RecommendedLineCard key={line.id} line={line} onPlayVsBot={onPlayVsBot} />
      ))}
      {advice.note && <p className="text-[11px] text-[#6B7280]">{advice.note}</p>}
    </section>
  );
}

/**
 * Decision-focused repertoire advice: what to play, not a table of what
 * was played. History appears only as evidence (score %, blunder rate,
 * eval after move 10) under each recommendation — and that history now
 * comes from the full archive (`archive.openings`), never from the games
 * loaded on this device.
 */
export function RepertoireAdvisorPanel({
  archive,
  context,
  onPlayVsBot,
}: RepertoireAdvisorPanelProps) {
  const inputs = useMemo(() => colourInputsFromArchive(archive ?? null), [archive]);
  const advice = useMemo(
    () => (inputs ? adviseRepertoire(inputs.white, inputs.black, context) : null),
    [context, inputs],
  );
  const archiveLine = formatArchiveUpdated(archive?.computedAt ?? null);

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-4 sm:p-5 space-y-5">
      <div className="flex items-start gap-2">
        <BookOpen size={16} className="mt-0.5 shrink-0 text-[#5C6470]" />
        <div>
          <h2 className="text-base font-semibold text-[#14171A]">What should you play?</h2>
          <p className="mt-0.5 text-xs text-[#6B7280] leading-relaxed">
            A coach&apos;s verdict from your opening results — one or two lines per colour to
            learn or keep, what to drop, and one drill per line. Score % counts draws as
            half a win; blunder rate is the share of games in the line with an opening
            blunder.
          </p>
          <p className="mt-1 text-[11px] font-mono text-[#6B7280]">
            {archiveLine ?? 'Full-archive repertoire figures not loaded yet'}
          </p>
        </div>
      </div>
      {!advice ? (
        <p className="text-xs text-[#6B7280] leading-relaxed">
          Full-archive repertoire figures not loaded yet — the &ldquo;play this instead of
          that&rdquo; advice is computed over your whole archive and will appear here once
          the archive summary loads.
        </p>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <ColourSection advice={advice.white} onPlayVsBot={onPlayVsBot} />
          <ColourSection advice={advice.black} onPlayVsBot={onPlayVsBot} />
        </div>
      )}
    </section>
  );
}
