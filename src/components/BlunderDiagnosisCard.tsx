import { useMemo } from 'react';
import type { GameAnalysisResult } from '../types/chess.ts';
import { computeBlunderDiagnosis } from '../services/blunderDiagnosis.ts';

interface BlunderDiagnosisCardProps {
  games: GameAnalysisResult[];
}

function Bar({ share }: { share: number }) {
  return (
    <div className="h-2 flex-1 min-w-[80px] bg-[#EFEFEA] rounded-full overflow-hidden">
      <div
        className="h-full bg-[#14171A] origin-left"
        style={{ transform: `scaleX(${Math.min(1, Math.max(0, share))})` }}
      />
    </div>
  );
}

export function BlunderDiagnosisCard({ games }: BlunderDiagnosisCardProps) {
  const diagnosis = useMemo(() => computeBlunderDiagnosis(games), [games]);

  if (games.length === 0) {
    return (
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5">
        <h3 className="text-sm font-semibold text-[#14171A]">Why your blunders happen</h3>
        <p className="mt-1 text-xs text-[#6B7280] leading-relaxed">
          No analysed games on this device yet — the diagnosis appears once games are analysed.
        </p>
      </section>
    );
  }

  if (diagnosis.blunders === 0) {
    return (
      <section className="bg-white border border-[#E5E5E0] rounded-xl p-5">
        <h3 className="text-sm font-semibold text-[#14171A]">Why your blunders happen</h3>
        <p className="mt-1 text-xs text-[#6B7280] leading-relaxed">
          No blunders in the {diagnosis.gamesAnalysed} analysed games on this device — nothing to
          diagnose yet.
        </p>
      </section>
    );
  }

  const topPhase = [...diagnosis.byPhase].sort((a, b) => b.blunders - a.blunders)[0];
  const topPiece = diagnosis.byPiece[0] ?? null;
  const topCause = [...diagnosis.byCause].sort((a, b) => b.blunders - a.blunders)[0];

  return (
    <section className="bg-white border border-[#E5E5E0] rounded-xl p-5 space-y-5">
      <div>
        <h3 className="text-sm font-semibold text-[#14171A]">Why your blunders happen</h3>
        <p className="mt-0.5 text-xs text-[#6B7280] leading-relaxed tabular-nums">
          From {diagnosis.blunders} blunders across {diagnosis.gamesAnalysed} analysed games on
          this device
          {diagnosis.clockCoverage.withoutClock > 0
            ? ` · ${diagnosis.clockCoverage.withoutClock} blunder${diagnosis.clockCoverage.withoutClock === 1 ? '' : 's'} have no clock data, so no cause is assigned to them`
            : ''}
          .
        </p>
        <p className="mt-1.5 text-[13px] leading-relaxed text-[#1F2937]">
          {topPhase.blunders > 0 && (
            <>
              Most blunders land in the {topPhase.label.toLowerCase()} ({topPhase.blunders} of{' '}
              {diagnosis.blunders})
            </>
          )}
          {topPiece && (
            <>
              {topPhase.blunders > 0 ? '; ' : ''}you hang {topPiece.label.toLowerCase()}s most
              often ({topPiece.blunders})
            </>
          )}
          {topCause.blunders > 0 && (
            <>
              {topPhase.blunders > 0 || topPiece ? '; ' : ''}and the leading cause is{' '}
              {topCause.label.toLowerCase()} ({topCause.blunders}).
            </>
          )}
        </p>
      </div>

      <div>
        <h4 className="text-xs font-semibold text-[#14171A]">By game phase</h4>
        <div className="mt-2 space-y-2">
          {diagnosis.byPhase.map((row) => (
            <div key={row.key} className="flex items-center gap-3 text-xs">
              <span className="w-24 shrink-0 text-[#374151]">{row.label}</span>
              <Bar share={row.share} />
              <span className="w-16 shrink-0 text-right font-mono tabular-nums text-[#14171A]">
                {row.blunders} · {Math.round(row.share * 100)}%
              </span>
            </div>
          ))}
        </div>
        {diagnosis.openingBlunders > 0 && (
          <p className="mt-2 text-[11px] text-[#6B7280] leading-relaxed">
            {diagnosis.openingBlunders} blunder{diagnosis.openingBlunders === 1 ? '' : 's'} came
            in the first 10 moves — those are the ones opening prep would fix.
          </p>
        )}
      </div>

      <div>
        <h4 className="text-xs font-semibold text-[#14171A]">By piece moved</h4>
        <div className="mt-2 space-y-2">
          {diagnosis.byPiece.map((row) => (
            <div key={row.key} className="flex items-center gap-3 text-xs">
              <span className="w-24 shrink-0 text-[#374151]">{row.label}s</span>
              <Bar share={row.share} />
              <span className="w-16 shrink-0 text-right font-mono tabular-nums text-[#14171A]">
                {row.blunders} · {Math.round(row.share * 100)}%
              </span>
            </div>
          ))}
        </div>
        {diagnosis.byPiece.some((row) => !row.verified) && (
          <p className="mt-2 text-[11px] text-[#6B7280] leading-relaxed">
            Piece counts for cloud-loaded moves are read from the move notation (no stored
            position to check against), so they are approximate.
          </p>
        )}
      </div>

      <div>
        <h4 className="text-xs font-semibold text-[#14171A]">By cause — only what the data supports</h4>
        <div className="mt-2 space-y-2.5">
          {diagnosis.byCause.map((row) => (
            <div key={row.key}>
              <div className="flex items-center gap-3 text-xs">
                <span className="w-24 shrink-0 text-[#374151]">{row.label}</span>
                <Bar share={row.share} />
                <span className="w-16 shrink-0 text-right font-mono tabular-nums text-[#14171A]">
                  {row.blunders} · {Math.round(row.share * 100)}%
                </span>
              </div>
              <p className="mt-0.5 pl-0 text-[11px] text-[#6B7280] leading-relaxed">
                {row.note}
              </p>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
