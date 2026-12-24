import { useMemo, useState } from 'react';
import { Target, CheckCircle2, BookOpen, Swords, Sparkles, AlertCircle, Trophy, RefreshCw } from 'lucide-react';
import type { GameAnalysisResult, ThoughtNoteRecord } from '../types/chess.ts';
import { getWeeklyFocusLeakFromGames } from '../services/profileService.ts';

interface WeeklyPrescriptionPanelProps {
  games: GameAnalysisResult[];
  thoughtNotes: Record<string, ThoughtNoteRecord>;
  onNavigateTab: (tabId: string) => void;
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
  games,
  thoughtNotes,
  onNavigateTab,
}: WeeklyPrescriptionPanelProps) {
  const [completedTasks, setCompletedTasks] = useState<Record<string, boolean>>({});

  // Slice 3: exactly ONE focus leak for the week, computed from the analysed
  // games. The plan is built around it; the other cards are maintenance.
  const focusLeak = useMemo(() => getWeeklyFocusLeakFromGames(games), [games]);

  const prescriptions = useMemo(() => {
    const list: PrescriptionItem[] = [];

    // One focus leak first — replaces the generic tactics card.
    if (focusLeak) {
      list.push({
        id: 'focus-leak',
        title: `Fix your one leak: ${focusLeak.label}`,
        category: 'Tactics',
        priority: 'High',
        description: `${focusLeak.evidence} ${focusLeak.suggestion}`,
        actionLabel: 'Train Blunders & Puzzles',
        targetTab: 'train',
      });
    } else {
      list.push({
        id: 'tactics-workout',
        title: 'Complete 15 Blunder & Lichess Puzzles',
        category: 'Tactics',
        priority: 'Medium',
        description: 'Regular puzzle rush and blunder reviews sharpen calculation speed.',
        actionLabel: 'Train Blunders & Puzzles',
        targetTab: 'train',
      });
    }
    // Analyze weak openings (maintenance — the focus leak above is the priority).
    const openingFailures = new Map<string, { games: number; losses: number }>();
    for (const g of games) {
      if (!g.opening) continue;
      const cur = openingFailures.get(g.opening) ?? { games: 0, losses: 0 };
      cur.games += 1;
      if (g.result === 'loss') cur.losses += 1;
      openingFailures.set(g.opening, cur);
    }

    let worstOpening = '';
    let worstLossRate = 0;
    for (const [op, stat] of openingFailures.entries()) {
      if (stat.games >= 2) {
        const rate = stat.losses / stat.games;
        if (rate > worstLossRate) {
          worstLossRate = rate;
          worstOpening = op;
        }
      }
    }

    if (worstOpening && worstLossRate >= 0.5) {
      list.push({
        id: 'opening-fix',
        title: `Fix your ${worstOpening} opening line`,
        category: 'Openings',
        priority: 'High',
        description: `You are struggling here with a ${Math.round(worstLossRate * 100)}% loss rate across recent games. Review move 1-6 theory in the Opening Trainer.`,
        actionLabel: 'Drill opening repertoire',
        targetTab: 'openings',
      });
    } else {
      list.push({
        id: 'opening-fix-default',
        title: 'Solidify first 6 moves',
        category: 'Openings',
        priority: 'Medium',
        description: 'Maintain a stable opening advantage by drilling your main repertoire lines daily.',
        actionLabel: 'Open Repertoire Trainer',
        targetTab: 'openings',
      });
    }

    // Check thought notes for psychological / time trouble patterns
    const notesArray = Object.values(thoughtNotes);
    const rushingNotes = notesArray.filter(
      (n) => n.note.toLowerCase().includes('time') || n.note.toLowerCase().includes('rush') || n.note.toLowerCase().includes('fast'),
    ).length;

    if (rushingNotes > 0) {
      list.push({
        id: 'psychology-time',
        title: 'Manage time pressure on move 15–25',
        category: 'Psychology',
        priority: 'High',
        description: `Your post-game thought notes indicate time trouble. Allocate at least 30 seconds for complex middlegame decisions.`,
        actionLabel: 'Play Bot Sparring (Rapid/Classical)',
        targetTab: 'bots',
      });
    } else {
      list.push({
        id: 'endgame-drill',
        title: 'Master King & Pawn / Rook Endgames',
        category: 'Endgames',
        priority: 'Medium',
        description: 'Converting equal or slightly better endgames is the hallmark of intermediate-to-advanced players.',
        actionLabel: 'Practice Endgame Drills',
        targetTab: 'train',
      });
    }

    return list;
  }, [focusLeak, games, thoughtNotes]);

  const toggleTask = (id: string) => {
    setCompletedTasks((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const completedCount = prescriptions.filter((p) => completedTasks[p.id]).length;
  const progressPct = Math.round((completedCount / prescriptions.length) * 100);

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
            Your tailored 3-point training regimen for this week, built around one focus leak, from your {games.length} analyzed games and past thought notes.
          </p>
          {focusLeak && (
            <p className="mt-2 text-xs leading-relaxed text-[#1D4ED8] bg-[#EFF6FF] border border-[#DBEAFE] rounded-lg px-3 py-2">
              <span className="font-semibold">One focus this week: {focusLeak.label}.</span>{' '}
              {focusLeak.evidence}
              {focusLeak.example
                ? ` Example: ${focusLeak.example.move} vs ${focusLeak.example.opponent} — best was ${focusLeak.example.bestMove}.`
                : ''}
            </p>
          )}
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
    </section>
  );
}
