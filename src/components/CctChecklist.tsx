import { CheckSquare, Square } from 'lucide-react';

export interface CctState {
  checks: boolean;
  captures: boolean;
  threats: boolean;
}

interface CctChecklistProps {
  value: CctState;
  onChange: (next: CctState) => void;
}

const ITEMS: Array<{ key: keyof CctState; label: string; hint: string }> = [
  { key: 'checks', label: 'Checks', hint: 'Any checks for me or my opponent?' },
  { key: 'captures', label: 'Captures', hint: 'Any hanging or tactically loose pieces?' },
  { key: 'threats', label: 'Threats', hint: 'What is my opponent threatening right now?' },
];

export function CctChecklist({ value, onChange }: CctChecklistProps) {
  const doneCount = Number(value.checks) + Number(value.captures) + Number(value.threats);

  return (
    <div className="rounded-lg bg-[#FAF9F7] border border-[#E5E5E0] p-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[11px] font-semibold text-[#14171A]">
          Pre-move CCT check
        </span>
        <span className="font-mono text-[11px] text-[#6B7280] tabular-nums">
          {doneCount}/3
        </span>
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
        {ITEMS.map((item) => {
          const checked = value[item.key];
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => onChange({ ...value, [item.key]: !checked })}
              title={item.hint}
              className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md border text-left text-xs transition-colors cursor-pointer ${
                checked
                  ? 'bg-[#F0FDF4] border-[#BBF7D0] text-[#14532D] font-medium'
                  : 'bg-white border-[#E5E5E0] text-[#374151] hover:bg-[#F3F4F6]'
              }`}
            >
              {checked ? (
                <CheckSquare size={13} className="shrink-0 text-[#16A34A]" />
              ) : (
                <Square size={13} className="shrink-0 text-[#9CA3AF]" />
              )}
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
