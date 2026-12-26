/**
 * DailySessionCard — feature 1: today's time-aware training session.
 *
 * The user says how many minutes they have (persisted, default 20) and
 * the card assembles a session sized to it from the trainer pieces the
 * app already has: blunder drills, puzzles, a London Learn step,
 * opening practice vs the bot, and a rapid game. The training-mix
 * card's neglected area is worked first. Ticking every item marks the
 * day done and extends the session streak (localStorage, day-keyed —
 * opening the app alone never counts).
 *
 * Navigation goes through onGoToTrain (the only navigation prop Plan
 * owns). The Learn step and opening practice live in the Openings tab,
 * so their text says so — the button opens Train, from where the
 * Openings tab is one tap away.
 */

import { useEffect, useMemo, useState } from 'react';
import { CheckSquare, Clock, Flame, Square } from 'lucide-react';
import {
  SESSION_ITEM_DEFS,
  buildDailySession,
  loadDaySession,
  loadSessionSettings,
  markSessionDayDone,
  saveDaySession,
  saveSessionSettings,
  sessionStreak,
  type DaySessionPlan,
  type NeglectedArea,
  type SessionItemKind,
} from '../services/planFeatures.ts';
import { dateKey } from '../services/weeklyCheckIn.ts';

interface DailySessionCardProps {
  /** Neglected mix area from the training-mix card (null = no data). */
  neglectedArea: NeglectedArea | null;
  /** True when there are analysed flagged moves to drill. */
  hasBlunders: boolean;
  onGoToTrain: () => void;
}

export function DailySessionCard({ neglectedArea, hasBlunders, onGoToTrain }: DailySessionCardProps) {
  const today = dateKey(new Date());
  const [minutesInput, setMinutesInput] = useState<number>(() => loadSessionSettings().availableMinutes);
  const [plan, setPlan] = useState<DaySessionPlan | null>(() => loadDaySession(today));
  const [streak, setStreak] = useState(() => sessionStreak());

  // Build today's plan once (first visit of the day); after that the
  // day's items are stable even if the mix changes mid-day.
  useEffect(() => {
    if (plan) return;
    const settings = loadSessionSettings();
    const itemIds = buildDailySession(settings.availableMinutes, neglectedArea, hasBlunders);
    const next: DaySessionPlan = {
      date: today,
      availableMinutes: settings.availableMinutes,
      itemIds,
      doneItemIds: [],
    };
    saveDaySession(next);
    setPlan(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const doneSet = useMemo(() => new Set(plan?.doneItemIds ?? []), [plan]);
  const allDone = !!plan && plan.itemIds.length > 0 && plan.itemIds.every((id) => doneSet.has(id));
  const totalMinutes = (plan?.itemIds ?? []).reduce((sum, id) => sum + SESSION_ITEM_DEFS[id].minutes, 0);

  const toggleItem = (id: SessionItemKind) => {
    if (!plan) return;
    const doneItemIds = doneSet.has(id)
      ? plan.doneItemIds.filter((x) => x !== id)
      : [...plan.doneItemIds, id];
    const next = { ...plan, doneItemIds };
    saveDaySession(next);
    setPlan(next);
    const dayDone = next.itemIds.every((itemId) => doneItemIds.includes(itemId));
    markSessionDayDone(today, dayDone);
    setStreak(sessionStreak());
  };

  const applyMinutes = () => {
    const minutes = Math.min(120, Math.max(5, Math.round(minutesInput) || 20));
    setMinutesInput(minutes);
    saveSessionSettings({ availableMinutes: minutes });
    // A new budget rebuilds today's plan (the user asked for a
    // different-sized session); completed ticks do not carry over to
    // the new item list.
    const itemIds = buildDailySession(minutes, neglectedArea, hasBlunders);
    const next: DaySessionPlan = { date: today, availableMinutes: minutes, itemIds, doneItemIds: [] };
    saveDaySession(next);
    setPlan(next);
    markSessionDayDone(today, false);
    setStreak(sessionStreak());
  };

  const neglectedLabel =
    neglectedArea === 'tactics'
      ? 'tactics & drills'
      : neglectedArea === 'openings'
        ? 'openings'
        : neglectedArea === 'play'
          ? 'playing games'
          : null;

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-sm font-semibold text-[#14171A] flex items-center gap-1.5">
          <Clock size={14} className="text-[#5C6470]" aria-hidden="true" />
          Today&apos;s session
        </h3>
        {streak.current > 0 && (
          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#92400E] bg-[#FFFBEB] border border-[#FDE68A] rounded-full px-2 py-0.5 tabular-nums">
            <Flame size={12} aria-hidden="true" />
            {streak.current}-day session streak
          </span>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs text-[#374151]">
        <label htmlFor="daily-session-minutes" className="text-[#5C6470]">
          Minutes you have today:
        </label>
        <input
          id="daily-session-minutes"
          type="number"
          min={5}
          max={120}
          step={5}
          value={minutesInput}
          onChange={(e) => setMinutesInput(Number(e.target.value))}
          className="w-16 h-8 px-2 text-xs border border-[#D1D5DB] rounded-lg tabular-nums"
        />
        <button
          type="button"
          onClick={applyMinutes}
          className="h-8 px-3 text-xs font-semibold bg-[#14171A] text-white rounded-lg hover:bg-[#2A2F36] cursor-pointer"
        >
          Set session
        </button>
        {plan && (
          <span className="text-[#6B7280] tabular-nums">
            {totalMinutes} min planned · {plan.doneItemIds.length}/{plan.itemIds.length} done
          </span>
        )}
      </div>

      {neglectedLabel && (
        <p className="text-xs text-[#5C6470] leading-relaxed">
          Your least-trained area this week is <span className="font-medium text-[#14171A]">{neglectedLabel}</span> —
          today&apos;s session starts there.
        </p>
      )}

      {!plan ? (
        <p className="text-xs text-[#6B7280]">Building today&apos;s session…</p>
      ) : allDone ? (
        <p className="text-xs text-[#15803D] font-medium bg-[#F0FDF4] border border-[#BBF7D0] rounded-lg px-3 py-2">
          Session complete — nice work. That is a trained day: the streak counts days you finish the whole session, not days you open the app.
        </p>
      ) : (
        <ul className="divide-y divide-[#EFEFEA] border-t border-[#EFEFEA]">
          {plan.itemIds.map((id) => {
            const def = SESSION_ITEM_DEFS[id];
            const done = doneSet.has(id);
            return (
              <li key={id} className="py-2.5 flex items-start gap-2.5">
                <button
                  type="button"
                  onClick={() => toggleItem(id)}
                  aria-label={done ? `Mark ${def.label} incomplete` : `Mark ${def.label} complete`}
                  className="mt-0.5 text-[#374151] hover:text-[#14171A] shrink-0 cursor-pointer"
                >
                  {done ? (
                    <CheckSquare size={16} className="text-[#16A34A]" />
                  ) : (
                    <Square size={16} className="text-[#9CA3AF]" />
                  )}
                </button>
                <div className="min-w-0 flex-1">
                  <div className={`text-xs leading-relaxed ${done ? 'line-through text-[#9CA3AF]' : 'text-[#1F2937]'}`}>
                    {def.label}
                    <span className="text-[#6B7280] tabular-nums"> · {def.minutes} min</span>
                  </div>
                  <p className="mt-0.5 text-[11px] text-[#6B7280] leading-relaxed">{def.detail}</p>
                </div>
                {!done && (
                  <button
                    type="button"
                    onClick={onGoToTrain}
                    className="shrink-0 text-[11px] font-semibold text-[#14171A] underline hover:opacity-80 cursor-pointer whitespace-nowrap"
                  >
                    Open Train
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-[11px] text-[#6B7280] leading-relaxed">
        Tick an item off when you have actually done it. The session is sized to the minutes you set — change the number above and it rebuilds.
      </p>
    </section>
  );
}
