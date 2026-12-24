import { useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  Cell,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { PlayerColor } from '../types/chess.ts';
import type { ChessComMoveClass } from '../utils/moveNotation.ts';

export interface MoveTimeDatum {
  ply: number;
  label: string;
  color: PlayerColor;
  timeSpentSec: number;
  clockRemainingSec?: number;
  classification?: ChessComMoveClass;
}

interface MoveTimeChartProps {
  data: MoveTimeDatum[];
  playerColor: PlayerColor;
  currentPly: number;
  onSelectPly: (ply: number) => void;
}

function formatClockBrief(sec?: number): string {
  if (sec === undefined || !Number.isFinite(sec)) return '';
  const total = Math.max(0, Math.round(sec));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function MoveTimeChart({
  data,
  playerColor,
  currentPly,
  onSelectPly,
}: MoveTimeChartProps) {
  const [scope, setScope] = useState<'you' | 'all'>('you');

  const filtered = useMemo(
    () => (scope === 'you' ? data.filter((d) => d.color === playerColor) : data),
    [data, playerColor, scope],
  );

  const stats = useMemo(() => {
    const mine = data.filter((d) => d.color === playerColor);
    if (mine.length === 0) return null;
    const totalSec = mine.reduce((sum, d) => sum + d.timeSpentSec, 0);
    const avgSec = totalSec / mine.length;
    const maxItem = mine.reduce((best, d) => (d.timeSpentSec > best.timeSpentSec ? d : best), mine[0]);
    const rushedCount = mine.filter((d) => d.timeSpentSec < 5).length;
    return {
      avgSec: avgSec.toFixed(1),
      maxLabel: maxItem.label,
      maxSec: maxItem.timeSpentSec.toFixed(1),
      rushedCount,
    };
  }, [data, playerColor]);

  if (data.length < 2) return null;

  const getBarColor = (item: MoveTimeDatum) => {
    if (item.ply === currentPly) return '#FFFFFF';
    if (item.classification === 'blunder') return '#EE6B6E';
    if (item.classification === 'mistake' || item.classification === 'miss') return '#F59E0B';
    if (item.color === playerColor) return '#81B64C';
    return '#6E6B65';
  };

  return (
    <div className="rounded-xl bg-[#262522] border border-[#3A3834] p-3 space-y-2">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <span className="font-semibold text-white">Time per move</span>
        <div className="inline-flex rounded-md bg-[#302E2B] p-0.5 border border-[#3F3D39]">
          <button
            type="button"
            onClick={() => setScope('you')}
            className={`px-2 py-0.5 rounded text-[10px] font-semibold cursor-pointer transition-colors ${
              scope === 'you' ? 'bg-[#81B64C] text-[#1A1917]' : 'text-[#A8A49E] hover:text-white'
            }`}
          >
            You
          </button>
          <button
            type="button"
            onClick={() => setScope('all')}
            className={`px-2 py-0.5 rounded text-[10px] font-semibold cursor-pointer transition-colors ${
              scope === 'all' ? 'bg-[#81B64C] text-[#1A1917]' : 'text-[#A8A49E] hover:text-white'
            }`}
          >
            Both
          </button>
        </div>
      </div>

      <div className="h-[88px] w-full">
        <ResponsiveContainer width="100%" height="100%">
          <BarChart
            data={filtered}
            margin={{ top: 4, right: 2, left: 2, bottom: 0 }}
            onClick={(state) => {
              const rawIdx = state?.activeTooltipIndex;
              const idx = typeof rawIdx === 'number' ? rawIdx : Number(rawIdx);
              if (Number.isFinite(idx) && filtered[idx]) {
                onSelectPly(filtered[idx].ply);
              }
            }}
          >
            <XAxis dataKey="ply" hide />
            <YAxis hide domain={[0, 'dataMax']} />
            {stats && (
              <ReferenceLine
                y={Number(stats.avgSec)}
                stroke="#57534E"
                strokeDasharray="3 3"
              />
            )}
            <Tooltip
              cursor={{ fill: 'rgba(255,255,255,0.06)' }}
              content={({ active, payload }) => {
                if (!active || !payload?.length) return null;
                const d = payload[0].payload as MoveTimeDatum;
                return (
                  <div className="bg-[#181715] border border-[#45423D] text-white text-[10px] font-mono px-2 py-1 rounded shadow space-y-0.5">
                    <div className="font-bold">{d.label}</div>
                    <div className="text-[#81B64C]">
                      {d.timeSpentSec.toFixed(1)}s spent
                    </div>
                    {d.clockRemainingSec !== undefined && (
                      <div className="text-[#A8A49E]">
                        {formatClockBrief(d.clockRemainingSec)} left
                      </div>
                    )}
                  </div>
                );
              }}
            />
            <Bar dataKey="timeSpentSec" radius={[2, 2, 0, 0]} isAnimationActive={false} className="cursor-pointer">
              {filtered.map((item) => (
                <Cell key={item.ply} fill={getBarColor(item)} />
              ))}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>

      {stats && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-[#A8A49E] tabular-nums">
          <span>Avg {stats.avgSec}s</span>
          <span>
            Longest {stats.maxSec}s ({stats.maxLabel})
          </span>
          <span>{stats.rushedCount} under 5s</span>
        </div>
      )}
    </div>
  );
}
