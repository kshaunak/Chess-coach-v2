/**
 * Prove the position-based London matcher (services/openingLearn.ts).
 *
 * Run: `npx tsx scripts/verify-london-detection.ts`
 * Exit code 0 = every case matches its expected answer; non-zero
 * lists the failures.
 *
 * Background: the Learn flow used to find the student's London games
 * by opening name only, so a game that reached the London by
 * transposition — 1. d4 d5 2. Nf3, which Chess.com calls the Zukertort
 * Variation, then Bf4 — was missed entirely. The matcher looks at
 * the position instead: d4 first, Bf4 by White's 3rd move, no c4
 * before Bf4.
 */

import { isLondonByPosition } from '../src/services/openingLearn.ts';

interface Case {
  label: string;
  sans: string[];
  expected: boolean;
}

const cases: Case[] = [
  // The reported case: Zukertort move order, then Bf4 — a London.
  { label: 'Zukertort transposition', sans: ['d4', 'd5', 'Nf3', 'Nf6', 'Bf4'], expected: true },
  // The direct London.
  { label: 'Direct London 2. Bf4', sans: ['d4', 'd5', 'Bf4'], expected: true },
  // Queen's Gambit — c4, not a London.
  { label: "Queen's Gambit 2. c4", sans: ['d4', 'd5', 'c4'], expected: false },
  // Zukertort that never plays Bf4 — not a London.
  { label: 'Zukertort, no Bf4', sans: ['d4', 'd5', 'Nf3', 'Nf6', 'e3'], expected: false },
  // Bf4 played late (White's 6th move) — not a London.
  {
    label: 'Bf4 late (move 6)',
    sans: ['d4', 'd5', 'Nf3', 'Nf6', 'e3', 'e6', 'c3', 'c5', 'Nbd2', 'Nc6', 'Bf4'],
    expected: false,
  },
  // Bf4 on White's 3rd move via the Indian move order — a London.
  { label: 'Bf4 on move 3 vs Nf6', sans: ['d4', 'Nf6', 'Nf3', 'e6', 'Bf4'], expected: true },
  // c4 first, Bf4 later — a Queen's Gambit with a bishop on f4, not a London.
  { label: 'c4 first, Bf4 later', sans: ['d4', 'd5', 'c4', 'e6', 'Bf4'], expected: false },
  // Not a d4 game at all.
  { label: '1. e4 game', sans: ['e4', 'e5', 'Nf3'], expected: false },
  // Truncated: d4 only, no Bf4 yet.
  { label: 'd4 only', sans: ['d4', 'd5'], expected: false },
  // Illegal input never throws — it is not a London.
  { label: 'Illegal SAN', sans: ['d4', 'd5', 'Qz9'], expected: false },
];

let failures = 0;
for (const c of cases) {
  let got: boolean;
  try {
    got = isLondonByPosition(c.sans);
  } catch (err) {
    console.error(`THREW  ${c.label}: ${(err as Error).message}`);
    failures += 1;
    continue;
  }
  if (got !== c.expected) {
    console.error(`FAIL   ${c.label}: got ${got}, expected ${c.expected} (in "${c.sans.join(' ')}")`);
    failures += 1;
  } else {
    console.log(`OK     ${c.label}: ${got}`);
  }
}

if (failures > 0) {
  console.error(`\n${failures} case(s) failed — fix the matcher before shipping.`);
  process.exit(1);
}
console.log('\nAll London detection cases pass.');
