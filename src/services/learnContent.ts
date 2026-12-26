/**
 * Learn-flow lesson content for the Italian Game, the Caro-Kann
 * Defense and the Queen's Gambit Declined / Slav — the three
 * advisor-recommended openings after the London.
 *
 * Same shape as the London lesson (services/londonLearn.ts), which
 * stays the source of truth for the London content — nothing is
 * copied from it, and nothing is imported from it. The advisor's
 * entry (firstMoves, mainLine, why, drill, nextStep) is read at
 * runtime by openingLearn.ts and is not duplicated here.
 *
 * Chess rule for everything in here: every encoded line is replayed
 * with chess.js by scripts/verify-learn-content.ts — a line that is
 * not legal does not ship.
 */

import type { LearnContent } from './openingLearn.ts';

/** One guided question — same shape as the London module's `q` helper. */
function q(
  id: string,
  title: string,
  prompt: string,
  threat: string,
  positionSans: string[],
  answerSan: string,
  whyItWorks: string,
  continuationSans: string[],
  acceptedSans?: { san: string; note: string }[],
) {
  return {
    id,
    title,
    prompt,
    threat,
    positionSans,
    answerSan,
    acceptedSans,
    whyItWorks,
    continuationSans,
  };
}

/** Did `san` appear among the student's first `maxMoves` moves? */
function within(studentSans: string[], san: string, maxMoves: number): boolean {
  return studentSans.slice(0, maxMoves).includes(san);
}

/* ------------------------------------------------------------------ */
/* Italian Game — student is White                                     */
/* ------------------------------------------------------------------ */

export const italianLearnContent: LearnContent = {
  id: 'italian',
  advisorId: 'white-italian',
  name: 'Italian Game',
  colour: 'white',
  masteryKey: 'italian',
  planName: 'Italian Game',
  tabiyaFirstMoves: '1. e4 e5 2. Nf3 Nc6 3. Bc4',
  ownGamesSearchTerms: ['Italian'],
  // Advisor main line, then the setup completed the same way:
  // Black breaks with ...d5, the centre opens, both sides castle.
  setupSans: [
    'e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6', 'd4', 'exd4',
    'cxd4', 'Bb4+', 'Nc3', 'd5', 'exd5', 'Nxd5', 'O-O', 'Be7', 'Re1', 'O-O',
  ],
  keyPoints: [
    'Bc4 aims at f7 — the weakest square in Black’s camp, defended only by the king.',
    'Develop, castle early, then play d4 — the same plan in almost every game.',
    'c3 holds the d4 pawn, so Black cannot just take it and leave you with nothing.',
    'After d4 exd4 cxd4, your centre pawns control the middle and your pieces come out fast.',
    'If Black pins your knight with ...Bg4, h3 asks the bishop the question — do not let the pin sit.',
    'When Black breaks with ...d5, take it: exd5 opens the game while Black is still developing.',
  ],
  ideasTitle: 'The ideas first',
  ideasSubtitle: 'Why the Italian, and what you are aiming for',
  practiceTitle: 'Play it against the bot',
  practiceSubtitle:
    'A practice game from the Italian tabiya — your coach reviews the opening afterwards',
  reviewTitle: 'Your own Italian games',
  reviewSubtitle: 'What the archive says about how you actually play it',
  tries: [
    {
      id: 'italian-giuoco',
      title: 'The Giuoco Piano — 3...Bc5',
      subtitle: 'c3, then d4 — the main line',
      lesson:
        'The classical reply. Black develops the bishop to its best square, and so do you: play c3, then d4. The pawn on c3 holds d4, so when Black takes on d4 you take back with the c-pawn and your centre stands. Do not rush d4 before c3 — without the support, Black takes and your centre is gone.',
      question: q(
        'q-italian-giuoco',
        'Answer 3...Bc5',
        'Black plays 3...Bc5. What do you play?',
        'No threat yet — Black is developing, and so should you.',
        ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5'],
        'c3',
        'c3 prepares d4 and holds the pawn once it arrives. After ...Nf6 you play d4, and when Black takes you recapture with the c-pawn.',
        ['c3', 'Nf6', 'd4', 'exd4', 'cxd4', 'Bb4+', 'Nc3'],
        [{ san: 'd3', note: 'd3 is quieter — it keeps the centre closed and develops slowly.' }],
      ),
    },
    {
      id: 'italian-two-knights',
      title: 'The Two Knights — 3...Nf6',
      subtitle: 'Play the solid 4. d3, not the sharp 4. Ng5',
      lesson:
        'Black attacks your e4 pawn at once. The sharp reply, 4. Ng5, attacks f7 — but it is a trap-filled line that needs exact play, and Black has ...d5 and ...Na5 ready. The solid reply is 4. d3: defend the pawn, develop, castle, and play c3 and d4 on your own terms. You are learning the opening, not the trap.',
      question: q(
        'q-italian-two-knights',
        'Answer 3...Nf6',
        'Black plays 3...Nf6, attacking your e4 pawn. What do you play?',
        '...Nf6 hits e4 — ignore it and you lose a pawn.',
        ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6'],
        'd3',
        'd3 defends e4 and keeps the centre flexible. After ...Bc5 you play c3, castle, and break with d4 when you are ready.',
        ['d3', 'Bc5', 'c3', 'O-O', 'O-O', 'd6'],
        [{ san: 'Nc3', note: 'Nc3 also defends e4 — it heads for the Four Knights, a different opening.' }],
      ),
    },
    {
      id: 'italian-hungarian',
      title: 'The Hungarian — 3...Be7',
      subtitle: 'Quiet and solid — develop, castle, then d4',
      lesson:
        'Black plays the quiet ...Be7, developing solidly and giving you no target. There is nothing to attack, so do not force anything: play d3, castle, then c3 and d4. Black has chosen a slow game — your plan does not change, it just takes a move longer.',
      question: q(
        'q-italian-hungarian',
        'Answer 3...Be7',
        'Black plays the quiet 3...Be7. What do you play?',
        'No threat — Black is developing solidly behind the pawn chain.',
        ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Be7'],
        'd3',
        'd3 develops quietly and keeps the centre flexible. After ...Nf6 you castle, then play c3 and d4 — the same plan, at a slower pace.',
        ['d3', 'Nf6', 'O-O', 'O-O', 'c3', 'd6', 'Re1'],
        [{ san: 'c3', note: 'c3 first is also fine — it prepares d4 straight away.' }],
      ),
    },
    {
      id: 'italian-d6',
      title: 'Black plays the slow 3...d6',
      subtitle: 'Develop, and break with d4',
      lesson:
        'Black plays ...d6, solid and slow, defending e5 and giving you no target. Do not wait for Black to catch up: play c3, develop with ...Nf6 answered by d4, and take the centre while Black is still getting organised. A slow reply is an invitation to strike in the centre.',
      question: q(
        'q-italian-d6',
        'Answer 3...d6',
        'Black plays the slow 3...d6. What do you play?',
        'No threat — Black is defending e5 and developing slowly.',
        ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'd6'],
        'c3',
        'c3 prepares d4. After ...Nf6 you break in the centre, and when Black takes you recapture with the c-pawn.',
        ['c3', 'Nf6', 'd4', 'exd4', 'cxd4', 'Be7'],
        [{ san: 'd3', note: 'd3 is quieter — it develops slowly instead of striking at once.' }],
      ),
    },
    {
      id: 'italian-d4-break',
      title: 'The d4 break in the Giuoco',
      subtitle: 'c3 is in — now strike in the centre',
      lesson:
        'You have played c3 and Black has developed with ...Nf6. Now is the moment: play d4. The pawn is held by c3, so when Black takes on d4 you take back with the c-pawn and your centre stands. Waiting lets Black play ...d6 and ...a6 and catch up for free — the break is the point of c3.',
      question: q(
        'q-italian-d4-break',
        'Play the d4 break',
        'You have c3 in and Black has played ...Nf6. What do you play?',
        'Black is about to finish developing — strike before they catch up.',
        ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6'],
        'd4',
        'd4, held by c3. After ...exd4 you recapture cxd4, and your centre pawns control the middle while your pieces come out fast.',
        ['d4', 'exd4', 'cxd4', 'Bb4+', 'Nc3', 'd5', 'exd5', 'Nxd5'],
        [{ san: 'd3', note: 'd3 keeps it quiet — playable, but the break is the point of c3.' }],
      ),
    },
    {
      id: 'italian-bb4',
      title: 'Black checks with ...Bb4+',
      subtitle: 'Block with Nc3 — the knight was coming there anyway',
      lesson:
        'After d4 exd4 cxd4, Black checks with ...Bb4+. Do not panic and do not block with the bishop — play Nc3. The knight blocks the check, develops to its best square, and attacks the bishop. The check cost Black a tempo; your knight was coming to c3 anyway.',
      question: q(
        'q-italian-bb4',
        'Answer ...Bb4+',
        'Black checks with ...Bb4+. How do you answer?',
        'You are in check — you must block it, move the king, or take the bishop.',
        ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6', 'd4', 'exd4', 'cxd4', 'Bb4+'],
        'Nc3',
        'Nc3 blocks the check and develops the knight to its best square in the same move. Black’s check has cost a tempo and achieved nothing.',
        ['Nc3', 'd5', 'exd5', 'Nxd5', 'O-O', 'Be7'],
        [{ san: 'Bd2', note: 'Bd2 also blocks the check — but it puts the bishop on a passive square.' }],
      ),
    },
    {
      id: 'italian-bg4',
      title: 'Black pins your knight — ...Bg4',
      subtitle: 'h3 asks the bishop the question',
      lesson:
        'Black pins your knight on f3 with ...Bg4. Do not let the pin sit: play h3 and ask the bishop where it is going. If it takes on f3, you recapture with the queen and your structure stays intact. If it retreats to h5, you have gained space and the pin is weaker. Never play a move that lets the pin decide your plans for you.',
      question: q(
        'q-italian-bg4',
        'Answer ...Bg4',
        'Black pins your knight with ...Bg4. What do you play?',
        'The pin ties your knight to your queen — ignore it and Black takes on f3 on their terms.',
        ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6', 'd3', 'd6', 'O-O', 'Bg4'],
        'h3',
        'h3 asks the bishop the question. After ...Bh5 you play Re1 and develop — the pin is still there, but it is Black’s bishop that has to keep moving.',
        ['h3', 'Bh5', 'Re1', 'a6', 'Nbd2'],
        [{ san: 'Nbd2', note: 'Nbd2 develops, but the pin stays — h3 asks the question first.' }],
      ),
    },
    {
      id: 'italian-d5-break',
      title: 'Black breaks with ...d5',
      subtitle: 'Take it — exd5 opens the game',
      lesson:
        'Black strikes back in the centre with ...d5. Take it: exd5. The centre opens while Black is still developing, and after ...Nxd5 you castle and bring the rook to e1. Do not close the centre with e5 — that hands Black the tempo and the game you wanted.',
      question: q(
        'q-italian-d5-break',
        'Answer ...d5',
        'Black breaks with ...d5. What do you play?',
        '...d5 challenges your centre — the wrong reply hands Black the initiative.',
        ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6', 'd4', 'exd4', 'cxd4', 'Bb4+', 'Nc3', 'd5'],
        'exd5',
        'exd5 opens the centre while Black is still getting organised. After ...Nxd5 you castle, and the rook comes to e1.',
        ['exd5', 'Nxd5', 'O-O', 'Be7', 'Re1'],
        [{ san: 'e5', note: 'e5 closes the centre instead — playable, but it lets Black off the hook.' }],
      ),
    },
  ],
  checkIdeas: (studentSans: string[]) => [
    {
      id: 'nf3',
      label: 'Nf3 by move 2 — the knight develops first',
      done: studentSans[1] === 'Nf3',
    },
    {
      id: 'bc4',
      label: 'Bc4 by move 3 — the bishop aims at f7',
      done: studentSans[2] === 'Bc4',
    },
    { id: 'c3', label: 'c3 played — the d4 pawn is held', done: within(studentSans, 'c3', 8) },
    { id: 'castle', label: 'Castled by move 9', done: within(studentSans, 'O-O', 9) },
    { id: 'd4', label: 'The d4 break played by move 10', done: within(studentSans, 'd4', 10) },
  ],
};

/* ------------------------------------------------------------------ */
/* Caro-Kann Defense — student is Black                                */
/* ------------------------------------------------------------------ */

export const caroKannLearnContent: LearnContent = {
  id: 'caro-kann',
  advisorId: 'black-caro-kann',
  name: 'Caro-Kann Defense',
  colour: 'black',
  masteryKey: 'caro-kann',
  planName: 'Caro-Kann Defense',
  tabiyaFirstMoves: '1. e4 c6 2. d4 d5',
  ownGamesSearchTerms: ['Caro-Kann'],
  // Advisor main line, then the setup completed the same way:
  // the bishops trade on d3, the f8 bishop develops, both sides
  // castle, then the ...c5 break. (Black cannot castle before move
  // 11 here — the f8 bishop has to move first.)
  setupSans: [
    'e4', 'c6', 'd4', 'd5', 'Nc3', 'dxe4', 'Nxe4', 'Bf5', 'Ng3', 'Bg6',
    'Nf3', 'Nd7', 'h3', 'e6', 'Bd3', 'Bxd3', 'Qxd3', 'Ngf6', 'Bd2', 'Be7',
    'O-O', 'O-O', 'Rfe1', 'c5',
  ],
  keyPoints: [
    'c6 then d5: the pawn on c6 supports the centre, so ...d5 comes with a solid base.',
    'In the Classical, take on e4 and get the bishop out with ...Bf5 — it is out before your own pawns can trap it.',
    'After ...Bf5, ...Bg6 keeps the bishop safe on the long diagonal, eyeing the centre.',
    'Castle kingside once the bishop is out — your king is safe behind the solid structure.',
    'The ...c5 break is your counterplay: it hits White’s centre once you are developed.',
    'Against the Advance, the bishop comes out first — ...Bf5 before ...e6, so it never gets shut in.',
  ],
  ideasTitle: 'The ideas first',
  ideasSubtitle: 'Why the Caro-Kann, and what you are aiming for',
  practiceTitle: 'Play it against the bot',
  practiceSubtitle:
    'A practice game from the Caro-Kann tabiya — your coach reviews the opening afterwards',
  reviewTitle: 'Your own Caro-Kann games',
  reviewSubtitle: 'What the archive says about how you actually play it',
  tries: [
    {
      id: 'caro-advance',
      title: 'The Advance — 3. e5',
      subtitle: '...Bf5 first — the bishop gets out',
      lesson:
        'White pushes e5 and gains space, but the pawn on e5 is a target and White’s centre is fixed. Your first job is the bishop: play ...Bf5 before ...e6, while the diagonal is still open. Once ...e6 is played the bishop is shut in behind your own pawns — get it out first, then play ...e6 and ...c5 against the advanced pawn.',
      question: q(
        'q-caro-advance',
        'Answer 3. e5',
        'White advances with 3. e5. What do you play?',
        'White has gained space — but the e5 pawn is a target, and your bishop’s diagonal is still open.',
        ['e4', 'c6', 'd4', 'd5', 'e5'],
        'Bf5',
        'Bf5 gets the bishop out before ...e6 shuts it in. After ...Nf3 you play ...e6, and the ...c5 break comes next.',
        ['Bf5', 'Nf3', 'e6', 'Be2', 'c5'],
        [{ san: 'Nd7', note: 'Nd7 also develops, but the bishop stays in — Bf5 gets it out first.' }],
      ),
    },
    {
      id: 'caro-classical',
      title: 'The Classical — 3. Nc3',
      subtitle: '...dxe4, then ...Bf5',
      lesson:
        'The main line. White develops and defends e4, so take it: ...dxe4. After White recaptures with the knight, play ...Bf5 — the bishop comes out, and the knight on e4 has to move again. Then ...Bg6, ...Nd7, and castle. This is the structure the whole opening is built around.',
      question: q(
        'q-caro-classical',
        'Answer 3. Nc3',
        'White plays 3. Nc3, defending e4. What do you play?',
        'White has defended the pawn — you cannot just take it for free, but you can still take it.',
        ['e4', 'c6', 'd4', 'd5', 'Nc3'],
        'dxe4',
        'dxe4 opens the centre. After ...Nxe4 you play ...Bf5, and the knight has to move again while your bishop comes out.',
        ['dxe4', 'Nxe4', 'Bf5', 'Ng3', 'Bg6'],
        [{ san: 'Nf6', note: 'Nf6 is playable, but dxe4 first is the classical route — the bishop comes out next.' }],
      ),
    },
    {
      id: 'caro-panov',
      title: 'The Panov-Botvinnik — 3. exd5 cxd5 4. c4',
      subtitle: 'Develop with ...Nf6',
      lesson:
        'White trades and pushes c4, attacking your d5 pawn and opening the game. Do not defend the pawn passively: develop with ...Nf6. The pawn on d5 is held by your development — if White takes it, you take back with a piece and your pieces come out fast. An isolated pawn is a small price for the open lines.',
      question: q(
        'q-caro-panov',
        'Answer 4. c4',
        'White plays the Panov with 4. c4, attacking d5. What do you play?',
        '...c4 hits your d5 pawn — defend it by developing, not by shuffling pawns.',
        ['e4', 'c6', 'd4', 'd5', 'exd5', 'cxd5', 'c4'],
        'Nf6',
        'Nf6 develops and defends d5 at the same time. After ...Nc3 you play ...e6, and the bishop comes out to b4.',
        ['Nf6', 'Nc3', 'e6', 'Nf3', 'Bb4'],
        [{ san: 'Nc6', note: 'Nc6 develops too, but Nf6 first keeps the ...e6 break flexible.' }],
      ),
    },
    {
      id: 'caro-exchange',
      title: 'The Exchange — 3. exd5 cxd5',
      subtitle: '...Bf5, ...Nf6, and the ...c5 break',
      lesson:
        'White trades and does not push c4, so the centre is symmetrical and quiet. Your plan is the same as always: get the bishop out with ...Bf5, develop with ...Nf6, castle, and then break with ...c5. In a symmetrical position, the side that breaks first usually gets the better game — and that side is you.',
      question: q(
        'q-caro-exchange',
        'Answer the Exchange',
        'White trades on d5 without pushing c4. What do you play?',
        'The centre is symmetrical and quiet — you need a plan, and the plan starts with the bishop.',
        ['e4', 'c6', 'd4', 'd5', 'exd5', 'cxd5', 'Nf3'],
        'Bf5',
        'Bf5 gets the bishop out while the diagonal is open. After ...Bd3 you trade bishops, develop with ...Nf6, and the ...c5 break comes next.',
        ['Bf5', 'Bd3', 'Bxd3', 'Qxd3', 'Nf6'],
        [{ san: 'Nc6', note: 'Nc6 develops, but Bf5 gets the bishop out before it can be shut in.' }],
      ),
    },
    {
      id: 'caro-fantasy',
      title: 'The Fantasy — 3. f3',
      subtitle: '...dxe4, then the ...e5 break',
      lesson:
        'White plays the Fantasy, supporting e4 with f3 instead of developing. Take the pawn: ...dxe4, and after White recaptures, break with ...e5. White has spent a move on a pawn push that weakens the kingside and delays development — the open centre punishes exactly that.',
      question: q(
        'q-caro-fantasy',
        'Answer 3. f3',
        'White plays the Fantasy with 3. f3. What do you play?',
        'White has spent a move supporting e4 instead of developing — open the centre.',
        ['e4', 'c6', 'd4', 'd5', 'f3'],
        'dxe4',
        'dxe4 opens the centre. After ...fxe4 you break with ...e5, and White’s slow development starts to tell.',
        ['dxe4', 'fxe4', 'e5'],
        [{ san: 'e5', note: 'e5 at once is also possible, but dxe4 first opens the centre on your terms.' }],
      ),
    },
    {
      id: 'caro-nc3',
      title: 'White plays 2. Nc3 first',
      subtitle: 'Play ...d5 anyway',
      lesson:
        'White develops the knight before pushing d4, hoping you will change your mind. Do not: play ...d5 anyway. The Caro-Kann does not depend on White cooperating — after ...d4 you take on e4 and transpose straight into the Classical structure you already know.',
      question: q(
        'q-caro-nc3',
        'Answer 2. Nc3',
        'White plays 2. Nc3 instead of 2. d4. What do you play?',
        'White is hoping you will play something else — the Caro-Kann does not depend on White cooperating.',
        ['e4', 'c6', 'Nc3'],
        'd5',
        'd5 anyway. After ...d4 you take on e4 and transpose into the Classical — the same structure, the same plan.',
        ['d5', 'd4', 'dxe4', 'Nxe4', 'Bf5'],
        [{ san: 'd6', note: 'd6 is solid, but d5 is the point of the Caro-Kann — play it anyway.' }],
      ),
    },
    {
      id: 'caro-nd2',
      title: 'The quiet 3. Nd2',
      subtitle: '...dxe4, then ...Bf5 — the same structure',
      lesson:
        'White plays the quiet 3. Nd2 instead of Nc3. It changes nothing for you: take on e4, and after the recapture play ...Bf5, the same structure as the Classical. The knight on d2 is on a worse square than c3, so if anything the quiet move has helped you.',
      question: q(
        'q-caro-nd2',
        'Answer 3. Nd2',
        'White plays the quiet 3. Nd2. What do you play?',
        'White has developed quietly — the plan does not change.',
        ['e4', 'c6', 'd4', 'd5', 'Nd2'],
        'dxe4',
        'dxe4, then ...Bf5 after the recapture — the same classical structure as against 3. Nc3.',
        ['dxe4', 'Nxe4', 'Bf5', 'Ng3', 'Bg6'],
        [{ san: 'Nf6', note: 'Nf6 develops, but dxe4 first is the same classical structure.' }],
      ),
    },
    {
      id: 'caro-c5-break',
      title: 'The ...c5 break in the Advance',
      subtitle: 'Strike at the centre once the bishop is out',
      lesson:
        'You have played ...Bf5 and ...e6 against the Advance, and White’s e5 pawn is sitting on your half of the board. Now break with ...c5: it attacks d4, the base of White’s centre, and opens lines for your pieces. The break is the point of the whole setup — without it, you are just defending a cramped position.',
      question: q(
        'q-caro-c5-break',
        'Play the ...c5 break',
        'You have ...Bf5 and ...e6 in against the Advance. What do you play?',
        'White’s centre is fixed and your pieces are out — strike before White consolidates.',
        ['e4', 'c6', 'd4', 'd5', 'e5', 'Bf5', 'Nf3', 'e6', 'Be2'],
        'c5',
        'c5 hits d4, the base of White’s centre. After ...O-O you develop with ...Nc6, and the position opens up in your favour.',
        ['c5', 'O-O', 'Nc6', 'c3', 'Nge7'],
        [{ san: 'Nd7', note: 'Nd7 develops, but c5 strikes at the centre now, while White is still getting organised.' }],
      ),
    },
  ],
  checkIdeas: (studentSans: string[]) => [
    {
      id: 'c6',
      label: '...c6 first — the centre is supported',
      done: studentSans[0] === 'c6',
    },
    {
      id: 'd5',
      label: '...d5 by move 2 — the centre is challenged',
      done: studentSans[1] === 'd5',
    },
    { id: 'bf5', label: '...Bf5 out — the bishop is free', done: within(studentSans, 'Bf5', 5) },
    { id: 'castle', label: 'Castled by move 11', done: within(studentSans, 'O-O', 11) },
    { id: 'c5', label: 'The ...c5 break played', done: within(studentSans, 'c5', 12) },
  ],
};

/* ------------------------------------------------------------------ */
/* Queen's Gambit Declined / Slav — student is Black                   */
/* ------------------------------------------------------------------ */

export const qgdSlavLearnContent: LearnContent = {
  id: 'qgd-slav',
  advisorId: 'black-qgd-slav',
  name: "Queen's Gambit Declined / Slav",
  colour: 'black',
  masteryKey: 'qgd-slav',
  planName: "Queen's Gambit Declined / Slav",
  tabiyaFirstMoves: '1. d4 d5 2. c4 c6',
  ownGamesSearchTerms: ['Slav', "Queen's Gambit Declined"],
  // Advisor main line, then the setup completed the same way:
  // the bishop comes back, both sides castle, the centre opens.
  setupSans: [
    'd4', 'd5', 'c4', 'c6', 'Nf3', 'Nf6', 'Nc3', 'dxc4', 'a4', 'Bf5',
    'e3', 'e6', 'Bxc4', 'Bb4', 'O-O', 'O-O', 'Qe2', 'Nbd7', 'e4', 'Bg6',
    'e5', 'Nd5', 'Nxd5', 'cxd5',
  ],
  keyPoints: [
    'c6 supports d5, so the centre pawn is solid and ...dxc4 is always on.',
    'Take on c4, then develop with ...Bf5 — the bishop comes out before ...e6 shuts it in.',
    'After ...dxc4, ...a4 is White’s way to stop ...b5 — play ...Bf5 and develop anyway.',
    '...e6 and ...Nbd7 complete the setup, and the king castles once the pieces are out.',
    'If you played ...e6 first and the bishop stayed in, the ...c5 break frees your position.',
    'You can hold the pawn with ...b5 or give it back with ...Bg6 and ...e6 — either way, develop.',
  ],
  ideasTitle: 'The ideas first',
  ideasSubtitle: 'Why the Queen’s Gambit Declined / Slav, and what you are aiming for',
  practiceTitle: 'Play it against the bot',
  practiceSubtitle:
    'A practice game from the Queen’s Gambit Declined / Slav tabiya — your coach reviews the opening afterwards',
  reviewTitle: "Your own Queen's Gambit Declined / Slav games",
  reviewSubtitle: 'What the archive says about how you actually play it',
  tries: [
    {
      id: 'slav-exchange',
      title: 'The Exchange Slav — 3. cxd5 cxd5',
      subtitle: '...Bf5, ...e6, ...Nf6 — the same setup',
      lesson:
        'White trades on d5 and the centre becomes symmetrical. Your setup does not change: play ...Bf5 first, while the diagonal is still open, then ...e6 and ...Nf6. The bishop is out, the king will castle, and the ...c5 break is your counterplay when you are ready.',
      question: q(
        'q-slav-exchange',
        'Answer the Exchange Slav',
        'White trades with 3. cxd5. What do you play?',
        'The centre is symmetrical — you need a plan, and the plan starts with the bishop.',
        ['d4', 'd5', 'c4', 'c6', 'cxd5', 'cxd5', 'Nf3'],
        'Bf5',
        'Bf5 gets the bishop out before ...e6 shuts it in. After ...Nc3 you play ...e6, then ...Nf6 and castle.',
        ['Bf5', 'Nc3', 'e6', 'e3', 'Nf6'],
        [{ san: 'Nf6', note: 'Nf6 develops, but Bf5 first gets the bishop out before ...e6 shuts it in.' }],
      ),
    },
    {
      id: 'slav-main-line',
      title: 'The main line — ...dxc4, then ...Bf5',
      subtitle: 'Take the pawn and hold it',
      lesson:
        'The main line: after 4. Nc3 you take the pawn with ...dxc4, and White stops ...b5 with a4. Take it anyway, and develop with ...Bf5 — the bishop comes out, and the pawn on c4 is held by your development. White has spent a move on a4; you have spent yours on a piece.',
      question: q(
        'q-slav-main-line',
        'Answer 5. a4',
        'White plays 5. a4, stopping ...b5. What do you play?',
        'White has spent a move stopping ...b5 — develop, and hold the pawn anyway.',
        ['d4', 'd5', 'c4', 'c6', 'Nf3', 'Nf6', 'Nc3', 'dxc4', 'a4'],
        'Bf5',
        'Bf5 develops and holds the pawn at the same time. After ...e3 you play ...e6, and the bishop comes back to c4.',
        ['Bf5', 'e3', 'e6', 'Bxc4', 'Bb4'],
        [{ san: 'a5', note: 'a5 also holds the pawn, but Bf5 develops a piece while you hold it.' }],
      ),
    },
    {
      id: 'slav-e3-quiet',
      title: 'The quiet 4. e3',
      subtitle: '...Bf5, ...e6, ...Nbd7',
      lesson:
        'White plays the quiet 4. e3 instead of Nc3, developing slowly and keeping the centre closed. Your plan does not change: play ...Bf5, then ...e6 and ...Nbd7, and castle. A quiet reply is not a threat — it is just White letting you develop for free.',
      question: q(
        'q-slav-e3-quiet',
        'Answer 4. e3',
        'White plays the quiet 4. e3. What do you play?',
        'No threat — White is developing slowly, and so should you.',
        ['d4', 'd5', 'c4', 'c6', 'Nf3', 'Nf6', 'e3'],
        'Bf5',
        'Bf5 gets the bishop out before ...e6 shuts it in. After ...Nc3 you play ...e6, and the bishop comes back to g6.',
        ['Bf5', 'Nc3', 'e6', 'Bd3', 'Bg6'],
        [{ san: 'e6', note: 'e6 is solid, but Bf5 first gets the bishop out before it is shut in.' }],
      ),
    },
    {
      id: 'slav-e3-slow',
      title: 'The slow 3. e3',
      subtitle: '...Nf6, then ...Bf5',
      lesson:
        'White plays the slow 3. e3, not even developing a piece. Develop with ...Nf6, then get the bishop out with ...Bf5 before ...e6. White has given you a free move — use it on development, not on a pawn push that achieves nothing yet.',
      question: q(
        'q-slav-e3-slow',
        'Answer 3. e3',
        'White plays the slow 3. e3. What do you play?',
        'White has spent a move on a pawn push instead of a piece — develop.',
        ['d4', 'd5', 'c4', 'c6', 'e3'],
        'Nf6',
        'Nf6 develops. After ...Nf3 you play ...Bf5, and the bishop is out before ...e6.',
        ['Nf6', 'Nf3', 'Bf5', 'Nc3', 'e6'],
        [{ san: 'Bf5', note: 'Bf5 also works — either way, the bishop comes out before ...e6.' }],
      ),
    },
    {
      id: 'slav-g3',
      title: 'The Catalan-style 4. g3',
      subtitle: '...dxc4, ...Bf5, ...e6 — do not fear the fianchetto',
      lesson:
        'White fianchettos with g3, aiming the bishop at your queenside. Do not fear it: take the pawn with ...dxc4, develop with ...Bf5, and play ...e6. The bishop on g2 stares at your centre, but your centre is solid and you are a pawn up — develop, castle, and let White prove the fianchetto is worth the pawn.',
      question: q(
        'q-slav-g3',
        'Answer 4. g3',
        'White fianchettos with 4. g3. What do you play?',
        'The fianchetto aims at your queenside — but the pawn on c4 is hanging.',
        ['d4', 'd5', 'c4', 'c6', 'Nf3', 'Nf6', 'g3'],
        'dxc4',
        'dxc4 takes the pawn. After ...Bg2 you develop with ...Bf5, then ...e6 and castle.',
        ['dxc4', 'Bg2', 'Bf5', 'O-O', 'e6'],
        [{ san: 'Bf5', note: 'Bf5 first is also fine — the pawn on c4 can be taken next move.' }],
      ),
    },
    {
      id: 'slav-qb3',
      title: 'White pressures with 4. Qb3',
      subtitle: '...dxc4, then ...Bf5',
      lesson:
        'White brings the queen to b3, hitting your b7 pawn and your d5 pawn at once. Take the pawn: ...dxc4. The queen on b3 now has to take the pawn back, and you develop with ...Bf5 while she does it. The pressure was real, but taking the pawn answers it — do not defend passively when you can take.',
      question: q(
        'q-slav-qb3',
        'Answer 4. Qb3',
        'White plays 4. Qb3, hitting b7 and d5. What do you play?',
        'The queen hits two pawns at once — take the one that is hanging.',
        ['d4', 'd5', 'c4', 'c6', 'Nf3', 'Nf6', 'Qb3'],
        'dxc4',
        'dxc4 takes the pawn, and the queen has to take it back. After ...Qxc4 you develop with ...Bf5.',
        ['dxc4', 'Qxc4', 'Bf5', 'Nc3', 'e6'],
        [{ san: 'Bf5', note: 'Bf5 develops first and takes the pawn next — also fine.' }],
      ),
    },
    {
      id: 'slav-e6-c5',
      title: 'The QGD proper — ...e6, then ...c5',
      subtitle: 'When the bishop stays in, the ...c5 break frees you',
      lesson:
        'Sometimes you play ...e6 first, before ...Bf5 — the Queen’s Gambit Declined proper — and the bishop stays on c8 for now. That is fine, but then you need the ...c5 break to free your position: it attacks d4, opens the c-file, and gives the bishop a diagonal. A solid setup without a break is just a cramped position waiting to happen.',
      question: q(
        'q-slav-e6-c5',
        'Play the ...c5 break',
        'You have played ...e6 and White has played 5. e3. What do you play?',
        'Your bishop is still in and your position is solid but cramped — you need the break.',
        ['d4', 'd5', 'c4', 'c6', 'Nf3', 'Nf6', 'Nc3', 'e6', 'e3'],
        'c5',
        'c5 hits d4 and frees your position. After ...cxd5 you take back exd5, and the bishop’s diagonal opens.',
        ['c5', 'cxd5', 'exd5', 'Bd3', 'Nc6'],
        [{ san: 'Nbd7', note: 'Nbd7 develops, but c5 is the break that frees the position when the bishop stays in.' }],
      ),
    },
    {
      id: 'slav-e4',
      title: 'White pushes 5. e4 in the a4 line',
      subtitle: '...Bg6 gives the pawn back for development — or ...b5 holds it',
      lesson:
        'In the a4 line, White pushes e4, attacking your bishop on f5. You have a choice: play ...Bg6, giving the pawn back for fast development, or hold it with ...b5. Both are fine — the coach’s choice is ...Bg6, because development matters more than a pawn you will have to defend all game. Know the trade-off, and pick one on purpose.',
      question: q(
        'q-slav-e4',
        'Answer 5. e4',
        'White pushes 5. e4, attacking your bishop. What do you play?',
        'Your bishop is attacked and the pawn on c4 is the price of the position — choose on purpose.',
        ['d4', 'd5', 'c4', 'c6', 'Nf3', 'Nf6', 'Nc3', 'dxc4', 'a4', 'Bf5', 'e4'],
        'Bg6',
        'Bg6 retreats the bishop and gives the pawn back for development. After ...Bxc4 you play ...e6 and bring the bishop to b4.',
        ['Bg6', 'Bxc4', 'e6', 'O-O', 'Bb4'],
        [{ san: 'b5', note: 'b5 holds the pawn — you keep the extra pawn but your development slows.' }],
      ),
    },
  ],
  checkIdeas: (studentSans: string[]) => [
    {
      id: 'd5',
      label: '...d5 first — the centre is challenged',
      done: studentSans[0] === 'd5',
    },
    {
      id: 'c6',
      label: '...c6 by move 2 — the centre is supported',
      done: studentSans[1] === 'c6',
    },
    { id: 'bf5', label: '...Bf5 out — the bishop is free', done: within(studentSans, 'Bf5', 6) },
    { id: 'e6', label: '...e6 played — the setup is complete', done: within(studentSans, 'e6', 8) },
    { id: 'castle', label: 'Castled by move 10', done: within(studentSans, 'O-O', 10) },
    {
      id: 'take-or-break',
      label: '...dxc4 or the ...c5 break played',
      done: within(studentSans, 'dxc4', 10) || within(studentSans, 'c5', 12),
    },
  ],
};
