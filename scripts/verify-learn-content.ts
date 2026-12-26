/**
 * Verify every encoded Learn-flow line is legal chess.
 *
 * Run: `npx tsx scripts/verify-learn-content.ts`
 * Exit code 0 = every line replays legally with chess.js; non-zero
 * lists the illegal move. A previous London bug shipped an illegal
 * move (6. Nbd7) — this script exists so that class of error never
 * ships again. Run it whenever Learn content changes.
 */

import { Chess } from 'chess.js';
import { LEARN_CONTENTS } from '../src/services/openingLearn.ts';

let failures = 0;

function check(label: string, sans: string[], fromFen?: string): boolean {
  const chess = fromFen ? new Chess(fromFen) : new Chess();
  for (const san of sans) {
    try {
      const moved = chess.move(san);
      if (!moved) {
        console.error(`ILLEGAL  ${label}: ${san} (in "${sans.join(' ')}")`);
        failures += 1;
        return false;
      }
    } catch {
      console.error(`ILLEGAL  ${label}: ${san} (in "${sans.join(' ')}")`);
      failures += 1;
      return false;
    }
  }
  return true;
}

function fenAfter(sans: string[]): string | null {
  const chess = new Chess();
  for (const san of sans) {
    try {
      if (!chess.move(san)) return null;
    } catch {
      return null;
    }
  }
  return chess.fen();
}

for (const content of LEARN_CONTENTS) {
  console.log(`\n${content.name} (${content.id})`);
  check(`${content.id} setup`, content.setupSans);
  check(`${content.id} tabiya`, content.tabiyaFirstMoves.split(/\s+/).filter((t) => !/^\d+\.+$/.test(t)));
  for (const t of content.tries) {
    const q = t.question;
    const decisionOk = check(`${content.id}/${q.id} position`, q.positionSans);
    if (!decisionOk) continue;
    const decisionFen = fenAfter(q.positionSans);
    if (!decisionFen) continue;
    check(`${content.id}/${q.id} answer`, [q.answerSan], decisionFen);
    check(`${content.id}/${q.id} continuation`, q.continuationSans, decisionFen);
    for (const a of q.acceptedSans ?? []) {
      check(`${content.id}/${q.id} accepted ${a.san}`, [a.san], decisionFen);
    }
  }
  console.log(
    `  ${content.tries.length} tries, setup ${content.setupSans.length} plies — ${failures === 0 ? 'OK' : 'FAILURES ABOVE'}`,
  );
}

if (failures > 0) {
  console.error(`\n${failures} illegal move(s) — fix the content before shipping.`);
  process.exit(1);
}
console.log('\nAll Learn content replays legally.');
