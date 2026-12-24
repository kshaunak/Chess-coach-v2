import type {
  GameAnalysisResult,
  OpeningMoveEval,
  PlayerColor,
  StoredGameHeader,
} from '../types/chess.ts';

export interface OpeningStatRow {
  key: string;
  opening: string;
  ecoCode: string;
  color: PlayerColor;
  games: number;
  wins: number;
  draws: number;
  losses: number;
  /**
   * Score percentage: (wins + 0.5 * draws) / games * 100. Kept under the
   * name `winRate` for existing consumers. A draw-heavy opening is not a
   * weak one — 0W-10D-0L scores 50%, not 0%.
   */
  winRate: number;
  avgEvalAfter10Pawns: number | null;
  flaggedWorst: boolean;
  lowSampleWarning: boolean;
  flagReasons: Array<'bad_eval' | 'bad_win_rate'>;
  sampleGameId: string;
  fallbackOutOfBookMove: {
    moveNumber: number;
    san: string;
    evalDropCp: number;
    fenBefore: string;
  } | null;
}

export interface OpeningTreeNode {
  san: string;
  ply: number;
  moveNumber: number;
  games: number;
  wins: number;
  draws: number;
  losses: number;
  /** Score percentage: (wins + 0.5 * draws) / games * 100 (see OpeningStatRow). */
  winRate: number;
  children: OpeningTreeNode[];
}

/** Score percentage: draws count as half a win, so draw-heavy lines are not flagged as weak. */
function scorePercent(wins: number, draws: number, games: number): number {
  return games > 0 ? Math.round(((wins + 0.5 * draws) / games) * 100) : 0;
}

function findFirst100CpDrop(drops: OpeningMoveEval[] | undefined, playerColor: PlayerColor) {
  if (!drops || drops.length === 0) return null;
  const hit = drops.find(
    (d) =>
      d.color === playerColor &&
      typeof d.evalDropCp === 'number' &&
      d.evalDropCp >= 100 &&
      d.moveNumber <= 12,
  );
  if (!hit || typeof hit.evalDropCp !== 'number') return null;
  return {
    moveNumber: hit.moveNumber,
    san: hit.san,
    evalDropCp: hit.evalDropCp,
    fenBefore: hit.fenBefore,
  };
}

export function computeOpeningStats(
  games: GameAnalysisResult[],
  archivedGames?: StoredGameHeader[],
): OpeningStatRow[] {
  const buckets = new Map<
    string,
    {
      opening: string;
      ecoCode: string;
      color: PlayerColor;
      games: number;
      wins: number;
      draws: number;
      losses: number;
      eval10Sum: number;
      eval10Count: number;
      sampleGameId: string;
      fallbackOutOfBookMove: OpeningStatRow['fallbackOutOfBookMove'];
    }
  >();

  const analyzedIds = new Set<string>();
  for (const game of games) {
    analyzedIds.add(game.gameId);
    const opening = game.opening || 'Standard Game';
    const key = `${game.playerColor}::${opening}`;
    const curr = buckets.get(key) ?? {
      opening,
      ecoCode: game.ecoCode ?? '',
      color: game.playerColor,
      games: 0,
      wins: 0,
      draws: 0,
      losses: 0,
      eval10Sum: 0,
      eval10Count: 0,
      sampleGameId: game.gameId,
      fallbackOutOfBookMove: null,
    };

    curr.games += 1;
    if (game.result === 'win') curr.wins += 1;
    else if (game.result === 'draw') curr.draws += 1;
    else curr.losses += 1;

    if (typeof game.evalAfterMove10Cp === 'number') {
      curr.eval10Sum += game.evalAfterMove10Cp;
      curr.eval10Count += 1;
    }

    if (!curr.fallbackOutOfBookMove) {
      curr.fallbackOutOfBookMove = findFirst100CpDrop(game.openingDrops, game.playerColor);
    }

    buckets.set(key, curr);
  }

  if (archivedGames && archivedGames.length > 0) {
    for (const raw of archivedGames) {
      if (analyzedIds.has(raw.gameId)) continue;
      const opening = raw.opening || 'Standard Game';
      const key = `${raw.playerColor}::${opening}`;
      const curr = buckets.get(key) ?? {
        opening,
        ecoCode: raw.ecoCode ?? '',
        color: raw.playerColor,
        games: 0,
        wins: 0,
        draws: 0,
        losses: 0,
        eval10Sum: 0,
        eval10Count: 0,
        sampleGameId: raw.gameId,
        fallbackOutOfBookMove: null,
      };
      curr.games += 1;
      if (raw.result === 'win') curr.wins += 1;
      else if (raw.result === 'draw') curr.draws += 1;
      else curr.losses += 1;
      if (!curr.ecoCode && raw.ecoCode) curr.ecoCode = raw.ecoCode;
      buckets.set(key, curr);
    }
  }

  const rows: OpeningStatRow[] = Array.from(buckets.entries()).map(([key, v]) => {
    const winRate = scorePercent(v.wins, v.draws, v.games);
    const avgEvalAfter10Pawns =
      v.eval10Count > 0 ? Number((v.eval10Sum / v.eval10Count / 100).toFixed(2)) : null;

    return {
      key,
      opening: v.opening,
      ecoCode: v.ecoCode,
      color: v.color,
      games: v.games,
      wins: v.wins,
      draws: v.draws,
      losses: v.losses,
      winRate,
      avgEvalAfter10Pawns,
      flaggedWorst: false,
      lowSampleWarning: false,
      flagReasons: [],
      sampleGameId: v.sampleGameId,
      fallbackOutOfBookMove: v.fallbackOutOfBookMove,
    };
  });

  // Flag weak openings only with 3+ games to avoid small-sample noise; mark 1–2 game warnings as Low sample.
  for (const row of rows) {
    const reasons: Array<'bad_eval' | 'bad_win_rate'> = [];
    if (row.avgEvalAfter10Pawns !== null && row.avgEvalAfter10Pawns <= -1.0) {
      reasons.push('bad_eval');
    }
    if (row.winRate <= 35) {
      reasons.push('bad_win_rate');
    }
    row.flagReasons = reasons;
    if (row.games >= 3 && reasons.length > 0) {
      row.flaggedWorst = true;
      row.lowSampleWarning = false;
    } else if (row.games < 3 && reasons.length > 0) {
      row.flaggedWorst = false;
      row.lowSampleWarning = true;
    }
  }

  return rows.sort((a, b) => {
    if (a.flaggedWorst !== b.flaggedWorst) return a.flaggedWorst ? -1 : 1;
    if (a.lowSampleWarning !== b.lowSampleWarning) return a.lowSampleWarning ? -1 : 1;
    if (a.games !== b.games) return b.games - a.games;
    return (a.avgEvalAfter10Pawns ?? 0) - (b.avgEvalAfter10Pawns ?? 0);
  });
}

/**
 * Builds a compact repertoire tree covering the first 6 plies (3 full moves) or up to 6 moves (12 plies)
 * for the requested player color.
 */
export function buildOpeningTree(
  games: GameAnalysisResult[],
  color: PlayerColor,
  maxPlies = 6,
  archivedGames?: StoredGameHeader[],
): OpeningTreeNode[] {
  interface MutableNode {
    san: string;
    ply: number;
    moveNumber: number;
    games: number;
    wins: number;
    draws: number;
    losses: number;
    children: Map<string, MutableNode>;
  }

  const roots = new Map<string, MutableNode>();
  const analyzedIds = new Set<string>();

  const addLine = (sans: string[], result: 'win' | 'loss' | 'draw') => {
    let currentLevel = roots;
    const limit = Math.min(maxPlies, sans.length);
    for (let i = 0; i < limit; i++) {
      const san = sans[i];
      if (!san) break;
      let node = currentLevel.get(san);
      if (!node) {
        node = {
          san,
          ply: i + 1,
          moveNumber: Math.floor(i / 2) + 1,
          games: 0,
          wins: 0,
          draws: 0,
          losses: 0,
          children: new Map(),
        };
        currentLevel.set(san, node);
      }
      node.games += 1;
      if (result === 'win') node.wins += 1;
      else if (result === 'draw') node.draws += 1;
      else node.losses += 1;
      currentLevel = node.children;
    }
  };

  for (const game of games) {
    analyzedIds.add(game.gameId);
    if (game.playerColor !== color) continue;
    const moves = game.openingMoves;
    if (!moves || moves.length === 0) continue;
    addLine(
      moves.slice(0, maxPlies).map((m) => m.san),
      game.result,
    );
  }

  if (archivedGames && archivedGames.length > 0) {
    for (const raw of archivedGames) {
      if (analyzedIds.has(raw.gameId) || raw.playerColor !== color) continue;
      if (!raw.openingSanLine) continue;
      addLine(raw.openingSanLine.split(' ').slice(0, maxPlies), raw.result);
    }
  }

  const finalize = (map: Map<string, MutableNode>): OpeningTreeNode[] => {
    return Array.from(map.values())
      .sort((a, b) => b.games - a.games)
      .slice(0, 6)
      .map((node) => ({
        san: node.san,
        ply: node.ply,
        moveNumber: node.moveNumber,
        games: node.games,
        wins: node.wins,
        draws: node.draws,
        losses: node.losses,
        winRate: scorePercent(node.wins, node.draws, node.games),
        children: finalize(node.children),
      }));
  };

  return finalize(roots);
}
