import { useMemo } from 'react';
import type { GameAnalysisResult } from '../types/chess.ts';
import type { ArchiveSummary } from '../services/archiveSummary.ts';
import { computeCoachNotebook } from '../services/coachNotebook.ts';

interface CoachNotebookCardProps {
  games: GameAnalysisResult[];
  archive?: ArchiveSummary | null;
}

export function CoachNotebookCard({ games, archive = null }: CoachNotebookCardProps) {
  const observations = useMemo(
    () => computeCoachNotebook(games, archive),
    [games, archive],
  );

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-4">
      <div>
        <h3 className="text-sm font-semibold text-[#14171A]">Coach&apos;s notebook</h3>
        <p className="mt-0.5 text-xs text-[#6B7280] leading-relaxed">
          What your coach has noticed about you — recomputed from your full archive and analysed
          games every time this tab opens. An observation only appears while the evidence still
          supports it, and fades when it no longer does.
        </p>
      </div>

      {observations.length === 0 ? (
        <p className="text-xs text-[#6B7280] leading-relaxed">
          {games.length === 0
            ? 'No analysed games on this device yet — the notebook fills in once games are analysed.'
            : 'No observation meets its evidence threshold yet — the notebook fills in as more games are analysed.'}
        </p>
      ) : (
        <ul className="space-y-3">
          {observations.map((obs) => (
            <li key={obs.id} className="border border-[#EFEFEA] rounded-lg p-3.5 space-y-1.5">
              <p className="text-[13px] font-semibold text-[#14171A]">{obs.title}</p>
              <p className="text-xs leading-relaxed text-[#1F2937] tabular-nums">{obs.evidence}</p>
              <p className="text-[11px] leading-relaxed text-[#6B7280]">{obs.rule}</p>
              {obs.examples.length > 0 && (
                <p className="text-[11px] text-[#5C6470]">
                  Examples:{' '}
                  {obs.examples.map((ex, idx) => (
                    <span key={ex.gameId}>
                      {idx > 0 && ' · '}
                      {ex.url ? (
                        <a
                          href={ex.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-[#14171A] font-medium hover:underline"
                        >
                          {ex.label}
                        </a>
                      ) : (
                        <span className="text-[#14171A] font-medium">{ex.label}</span>
                      )}
                    </span>
                  ))}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
