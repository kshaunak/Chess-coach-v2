import { useMemo, useState } from 'react';
import { Target, CheckCircle2, BookOpen, Swords, Sparkles, AlertCircle, Trophy, RefreshCw } from 'lucide-react';
import type { GameAnalysisResult, ThoughtNoteRecord } from '../types/chess.ts';
import {
  ARCHIVE_NOT_LOADED_MESSAGE,
  formatArchiveLine,
  type ArchiveSummary,
} from '../services/archiveSummary.ts';

interface WeeklyPrescriptionPanelProps {
  games: GameAnalysisResult[];
  thoughtNotes: Record<string, ThoughtNoteRecord>;
  onNavigateTab: (tabId: string) => void;
  /**
   * Slice B — full-archive summary (profile.archive, parsed in App via
   * parseArchiveSummary). The one focus leak comes from
   * archive.weeklyFocus (else archive.topLeaks[0]) and the worst opening
   * from archive.openings. `games` is kept for App compatibility but is
   * no longer used to compute any prescription: when `archive` is null
   * the panel shows the not-loaded state instead of loaded-games leaks.
   */
  archive?: ArchiveSummary | null;
}

interface PrescriptionItem {
  id: string;
  title: string;
  category: 'Openings' | 'Tactics' | 'Endgames' | 'Psychology';
  priority: 'High' | 'Medium' | 'Routine';
  description: string;
  actionLabel: string;
  targetTab: string;
}

export function WeeklyPrescriptionPanel({
  thoughtNotes,
  onNavigateTab,
  archive = null,
}: WeeklyPrescriptionPanelProps) {
  const [completedTasks, setCompletedTasks] = useState<Record<string, boolean>>({});

  // Slice B: exactly ONE focus leak for the week, from the full archive —
  // the server's single weekly focus first, else the top archive leak
  // (opening-line leaks: the archive carries no per-move theme tags).
  // No example move is shown: the archive carries example game ids only.
  const prescriptions = useMemo(() => {
    const list: PrescriptionItem[] = [];
    // Thought notes are a local record, not a loaded-games summary figure,
    // so the time-trouble card is available even without the archive. It
    // goes last: the one focus leak is always first.
    const notesArray = Object.values(thoughtNotes);
    const rushingNotes = notesArray.filter(
      (n) => n.note.toLowerCase().includes('time') || n.note.toLowerCase().includes('rush') || n.note.toLowerCase().includes('fast'),
    ).length;
    const psychologyCard: PrescriptionItem | null =
      rushingNotes > 0
        ? {
            id: 'psychology-time',
            title: 'Manage time pressure on move 15–25',
            category: 'Psychology',
            priority: 'High',
            description: `Your post-game thought notes indicate time trouble. Allocate at least 30 seconds for complex middlegame decisions.`,
            actionLabel: 'Train time-pressure drills',
            targetTab: 'train',
          }
        : null;

    if (!archive) {
      if (psychologyCard) list.push(psychologyCard);
      return list;
    }

    const focus = archive.weeklyFocus?.label
      ? { label: archive.weeklyFocus.label, reason: archive.weeklyFocus.reason ?? '' }
      : archive.topLeaks?.[0]?.label
        ? {
            label: archive.topLeaks[0].label,
            reason:
              archive.topLeaks[0].count !== null &&
              archive.topLeaks[0].count !== undefined &&
              archive.topLeaks[0].games !== null &&
              archive.topLeaks[0].games !== undefined
                ? `${archive.topLeaks[0].count} flagged moves across ${archive.topLeaks[0].games} games` +
                  (archive.topLeaks[0].ratePerGame !== null && archive.topLeaks[0].ratePerGame !== undefined
                    ? ` — about ${archive.topLeaks[0].ratePerGame} per game.`
                    : '.')
                : '',
          }
        : null;
    if (focus) {
      list.push({
        id: 'focus-leak',
        title: `Fix your one leak: ${focus.label}`,
        category: 'Tactics',
        priority: 'High',
        description: focus.reason
          ? `${focus.reason} Drill it in Train until it feels automatic.`
          : `${focus.label} is your single biggest leak in the full archive. Drill it in Train until it feels automatic.`,
        actionLabel: 'Train Blunders & Puzzles',
        targetTab: 'train',
      });
    }
    // No focus leak yet: no generic tactics card — the panel stays empty
    // until the archive shows a real leak.
    // Worst opening from the full archive: the lowest score percent
    // (wins + 0.5 * draws) among lines with 3+ games. Same definition as
    // the archive's opening stats, not a second loss-rate loop.
    const worstOpening = (archive.openings ?? [])
      .filter((o) => (o.games ?? 0) >= 3 && o.scorePct !== null && o.scorePct !== undefined)
      .sort((a, b) => (a.scorePct as number) - (b.scorePct as number))[0];
    if (worstOpening && (worstOpening.scorePct as number) < 50) {
      list.push({
        id: 'opening-fix',
        title: `Fix your ${worstOpening.opening} opening line`,
        category: 'Openings',
        priority: 'High',
        description: `You score ${Math.round(worstOpening.scorePct as number)}% across ${worstOpening.games} games${worstOpening.color ? ` as ${worstOpening.color}` : ''} in this line. Review move 1-6 theory in the Opening Trainer.`,
        actionLabel: 'Drill opening repertoire',
        targetTab: 'openings',
      });
    }
    // No opening scoring under 50%: no generic opening card.
    // No time-trouble signal in the notes: no generic endgame card.
    if (psychologyCard) list.push(psychologyCard);

    return list;
  }, [archive, thoughtNotes]);

  const toggleTask = (id: string) => {
    setCompletedTasks((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const completedCount = prescriptions.filter((p) => completedTasks[p.id]).length;
  const progressPct =
    prescriptions.length === 0 ? 0 : Math.round((completedCount / prescriptions.length) * 100);

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-[#EFEFEA] pb-4">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-[#14171A]">Weekly Coach Prescription</h3>
            <span className="px-2 py-0.5 text-[10px] font-mono font-bold bg-[#EFF6FF] text-[#1D4ED8] rounded-full">
              Custom AI Plan
            </span>
          </div>
          <p className="mt-0.5 text-xs text-[#6B7280]">
            {archive
              ? `Your tailored 3-point training regimen for this week, built around one focus leak. ${formatArchiveLine(archive)}`
              : ARCHIVE_NOT_LOADED_MESSAGE}
          </p>
        </div>

        <div className="flex items-center gap-3 shrink-0">
          <div className="text-right">
            <div className="text-xs font-mono font-bold text-[#14171A] tabular-nums">
              {completedCount}/{prescriptions.length} Completed
            </div>
            <div className="w-28 h-2 bg-[#F1F1ED] rounded-full overflow-hidden mt-1">
              <div
                className="h-full bg-[#16A34A] transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        </div>
      </div>

      {prescriptions.length === 0 ? (
        <p className="text-xs text-[#6B7280] leading-relaxed">
          {archive
            ? 'No prescription yet — the full archive shows no clear leak to fix this week.'
            : 'No prescription yet — the full-archive figures have not loaded, so the coach cannot pick a real leak to fix.'}
        </p>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {prescriptions.map((item) => {
          const isDone = Boolean(completedTasks[item.id]);
          return (
            <div
              key={item.id}
              className={`rounded-xl border p-4 flex flex-col justify-between transition-colors ${
                isDone
                  ? 'bg-[#F0FDF4] border-[#BBF7D0]'
                  : 'bg-[#FAF9F7] border-[#E5E5E0] hover:border-[#D1D5DB]'
              }`}
            >
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span
                    className={`px-2 py-0.5 text-[10px] font-semibold rounded-md ${
                      item.category === 'Openings'
                        ? 'bg-[#FEF3C7] text-[#92400E]'
                        : item.category === 'Tactics'
                          ? 'bg-[#FEE2E2] text-[#991B1B]'
                        : item.category === 'Psychology'
                          ? 'bg-[#EDE9FE] text-[#5B21B6]'
                          : 'bg-[#E0F2FE] text-[#0369A1]'
                    }`}
                  >
                    {item.category}
                  </span>
                  <span
                    className={`text-[11px] font-mono font-medium ${
                      item.priority === 'High' ? 'text-[#DC2626]' : 'text-[#D97706]'
                    }`}
                  >
                    {item.priority} Priority
                  </span>
                </div>

                <h4 className={`text-xs font-semibold ${isDone ? 'line-through text-[#166534]' : 'text-[#14171A]'}`}>
                  {item.title}
                </h4>

                <p className="text-[11px] text-[#5C6470] leading-relaxed">
                  {item.description}
                </p>
              </div>

              <div className="mt-4 pt-3 border-t border-[#EFEFEA] flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => onNavigateTab(item.targetTab)}
                  className="text-xs font-semibold text-[#14171A] hover:underline cursor-pointer inline-flex items-center gap-1"
                >
                  {item.actionLabel} →
                </button>

                <button
                  type="button"
                  onClick={() => toggleTask(item.id)}
                  title={isDone ? 'Mark incomplete' : 'Mark completed'}
                  className={`h-7 px-2.5 rounded-lg text-xs font-medium inline-flex items-center gap-1 cursor-pointer transition-colors ${
                    isDone
                      ? 'bg-[#15803D] text-white hover:bg-[#166534]'
                      : 'bg-white border border-[#D1D5DB] text-[#374151] hover:bg-[#F3F4F6]'
                  }`}
                >
                  <CheckCircle2 size={13} />
                  {isDone ? 'Done' : 'Complete'}
                </button>
              </div>
            </div>
          );
        })}
        </div>
      )}
    </section>
  );
}
