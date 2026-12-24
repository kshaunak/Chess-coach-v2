import type { ChessComMoveClass } from './moveNotation.ts';
import { MOVE_CLASS_META, normaliseAccuracyToPercent } from './moveNotation.ts';

export interface GameReportCardData {
  date: string;
  timeClass: string;
  opening: string;
  result: 'win' | 'loss' | 'draw';
  playerName: string;
  playerRating: number;
  playerIsWhite: boolean;
  opponentName: string;
  opponentRating: number;
  playerAccuracy?: number;
  opponentAccuracy?: number;
  playerGameRating?: number;
  opponentGameRating?: number;
  depth?: number | null;
  phaseSummary: Array<{ label: string; verdict: string; accuracy: number | null }>;
  playerCounts: Partial<Record<ChessComMoveClass, number>>;
  evalPoints: number[]; // White centipawn evals clamped to [-1000, 1000]
}

const CARD_CLASSES: ChessComMoveClass[] = [
  'brilliant',
  'great',
  'best',
  'inaccuracy',
  'mistake',
  'miss',
  'blunder',
];

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let clipped = text;
  while (clipped.length > 1 && ctx.measureText(`${clipped}…`).width > maxWidth) {
    clipped = clipped.slice(0, -1);
  }
  return `${clipped}…`;
}

export async function renderGameReportCardBlob(data: GameReportCardData): Promise<Blob> {
  const W = 1080;
  const H = 1220;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Could not initialize canvas renderer');
  }

  // Background
  ctx.fillStyle = '#1E1D1A';
  ctx.fillRect(0, 0, W, H);

  // Subtle top accent bar
  const resultColor =
    data.result === 'win' ? '#81B64C' : data.result === 'loss' ? '#EE6B6E' : '#C7C4BE';
  ctx.fillStyle = resultColor;
  ctx.fillRect(0, 0, W, 10);

  // Main card surface
  drawRoundedRect(ctx, 48, 50, W - 96, H - 100, 28);
  ctx.fillStyle = '#262522';
  ctx.fill();
  ctx.strokeStyle = '#3A3834';
  ctx.lineWidth = 2;
  ctx.stroke();

  const padX = 96;
  const contentW = W - padX * 2;

  // Header row
  ctx.fillStyle = '#81B64C';
  ctx.font = '700 22px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('GAME REVIEW', padX, 118);

  const metaRight = `${data.timeClass.toUpperCase()}  ·  ${data.date}${data.depth ? `  ·  d${data.depth}` : ''}`;
  ctx.fillStyle = '#A8A49E';
  ctx.font = '600 20px ui-monospace, SFMono-Regular, monospace';
  ctx.textAlign = 'right';
  ctx.fillText(metaRight, W - padX, 118);

  // Opening title
  ctx.fillStyle = '#FFFFFF';
  ctx.font = '700 32px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(truncateText(ctx, data.opening || 'Standard Chess', contentW), padX, 174);

  // Result line
  const resultLabel = data.result === 'win' ? 'Victory' : data.result === 'loss' ? 'Defeat' : 'Draw';
  ctx.fillStyle = resultColor;
  ctx.font = '800 24px system-ui, -apple-system, sans-serif';
  ctx.fillText(resultLabel.toUpperCase(), padX, 214);

  // Divider
  ctx.strokeStyle = '#3A3834';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(padX, 244);
  ctx.lineTo(W - padX, 244);
  ctx.stroke();

  // Players & Accuracy boxes
  const boxGap = 28;
  const boxW = (contentW - boxGap) / 2;
  const boxY = 278;
  const boxH = 224;

  const drawPlayerBox = (
    x: number,
    label: string,
    name: string,
    rating: number,
    isWhite: boolean,
    accuracy?: number,
    gameRating?: number,
    accent?: boolean,
  ) => {
    drawRoundedRect(ctx, x, boxY, boxW, boxH, 20);
    ctx.fillStyle = '#302E2B';
    ctx.fill();
    if (accent) {
      ctx.strokeStyle = resultColor;
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    // Color square indicator
    drawRoundedRect(ctx, x + 28, boxY + 26, 20, 20, 5);
    ctx.fillStyle = isWhite ? '#F3F4F6' : '#111827';
    ctx.fill();
    ctx.strokeStyle = '#6B7280';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    ctx.fillStyle = '#A8A49E';
    ctx.font = '700 18px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(label.toUpperCase(), x + 60, boxY + 43);

    ctx.fillStyle = '#FFFFFF';
    ctx.font = '700 28px system-ui, -apple-system, sans-serif';
    ctx.fillText(truncateText(ctx, `${name} (${rating})`, boxW - 56), x + 28, boxY + 86);

    ctx.fillStyle = accent ? '#FFFFFF' : '#D6D3CD';
    ctx.font = '800 58px ui-monospace, SFMono-Regular, monospace';
    // Accuracy is stored 0-100, but normalise defensively: a 0-1 fraction
    // (0.7) would otherwise render as "0.7" instead of "70.0".
    ctx.fillText(
      accuracy !== undefined ? `${normaliseAccuracyToPercent(accuracy).toFixed(1)}` : '—',
      x + 28,
      boxY + 158,
    );

    ctx.fillStyle = '#A8A49E';
    ctx.font = '600 19px system-ui, -apple-system, sans-serif';
    ctx.fillText('accuracy', x + 190, boxY + 152);

    if (gameRating !== undefined) {
      ctx.fillStyle = accent ? '#81B64C' : '#A8A49E';
      ctx.font = '700 22px ui-monospace, SFMono-Regular, monospace';
      ctx.fillText(`Played like ${gameRating}`, x + 28, boxY + 196);
    }
  };

  drawPlayerBox(
    padX,
    'You',
    data.playerName,
    data.playerRating,
    data.playerIsWhite,
    data.playerAccuracy,
    data.playerGameRating,
    true,
  );
  drawPlayerBox(
    padX + boxW + boxGap,
    'Opponent',
    data.opponentName,
    data.opponentRating,
    !data.playerIsWhite,
    data.opponentAccuracy,
    data.opponentGameRating,
    false,
  );

  // Phase summary row
  let cursorY = 538;
  if (data.phaseSummary.length > 0) {
    const pGap = 20;
    const pW = (contentW - pGap * 2) / 3;
    const pH = 104;
    data.phaseSummary.forEach((phase, i) => {
      const px = padX + i * (pW + pGap);
      drawRoundedRect(ctx, px, cursorY, pW, pH, 16);
      ctx.fillStyle = '#302E2B';
      ctx.fill();

      ctx.fillStyle = '#A8A49E';
      ctx.font = '600 19px system-ui, -apple-system, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(phase.label, px + pW / 2, cursorY + 34);

      const vColor =
        phase.verdict === 'Great'
          ? '#81B64C'
          : phase.verdict === 'Solid'
            ? '#F3F4F6'
            : phase.verdict === 'Rough'
              ? '#EE6B6E'
              : '#8F8C86';
      ctx.fillStyle = vColor;
      ctx.font = '800 28px system-ui, -apple-system, sans-serif';
      ctx.fillText(phase.verdict, px + pW / 2, cursorY + 69);

      if (phase.accuracy !== null) {
        ctx.fillStyle = '#8F8C86';
        ctx.font = '600 18px ui-monospace, SFMono-Regular, monospace';
        ctx.fillText(`${normaliseAccuracyToPercent(phase.accuracy)}%`, px + pW / 2, cursorY + 93);
      }
    });
    cursorY += pH + 34;
  }

  // Eval Curve Card
  const graphH = 186;
  drawRoundedRect(ctx, padX, cursorY, contentW, graphH, 20);
  ctx.fillStyle = '#1E1D1A';
  ctx.fill();
  ctx.strokeStyle = '#3A3834';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.fillStyle = '#A8A49E';
  ctx.font = '600 18px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('EVALUATION GRAPH', padX + 24, cursorY + 32);

  const plotX = padX + 24;
  const plotY = cursorY + 48;
  const plotW = contentW - 48;
  const plotH = graphH - 68;
  const midY = plotY + plotH / 2;

  ctx.strokeStyle = '#4B4945';
  ctx.setLineDash([6, 6]);
  ctx.beginPath();
  ctx.moveTo(plotX, midY);
  ctx.lineTo(plotX + plotW, midY);
  ctx.stroke();
  ctx.setLineDash([]);

  if (data.evalPoints.length >= 2) {
    const pts = data.evalPoints.map((cp, idx) => {
      const clamped = Math.max(-900, Math.min(900, cp));
      const x = plotX + (idx / (data.evalPoints.length - 1)) * plotW;
      const y = midY - (clamped / 900) * (plotH / 2 - 4);
      return { x, y };
    });

    ctx.beginPath();
    ctx.moveTo(pts[0].x, midY);
    for (const p of pts) ctx.lineTo(p.x, p.y);
    ctx.lineTo(pts[pts.length - 1].x, midY);
    ctx.closePath();
    ctx.fillStyle = 'rgba(255,255,255,0.2)';
    ctx.fill();

    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 3;
    ctx.stroke();
  }

  cursorY += graphH + 34;

  // Move counts strip
  ctx.fillStyle = '#A8A49E';
  ctx.font = '700 18px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('YOUR MOVES', padX, cursorY + 18);

  const cellY = cursorY + 36;
  const cellGap = 12;
  const cellW = (contentW - cellGap * (CARD_CLASSES.length - 1)) / CARD_CLASSES.length;
  const cellH = 98;

  CARD_CLASSES.forEach((cls, i) => {
    const cx = padX + i * (cellW + cellGap);
    const meta = MOVE_CLASS_META[cls];
    const count = data.playerCounts[cls] ?? 0;

    drawRoundedRect(ctx, cx, cellY, cellW, cellH, 14);
    ctx.fillStyle = '#302E2B';
    ctx.fill();

    ctx.fillStyle = meta.bgHex;
    ctx.font = '800 22px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(meta.symbol || '•', cx + cellW / 2, cellY + 34);

    ctx.fillStyle = count > 0 ? '#FFFFFF' : '#6B7280';
    ctx.font = '800 28px ui-monospace, SFMono-Regular, monospace';
    ctx.fillText(String(count), cx + cellW / 2, cellY + 68);

    ctx.fillStyle = '#A8A49E';
    ctx.font = '600 13px system-ui, -apple-system, sans-serif';
    ctx.fillText(meta.label, cx + cellW / 2, cellY + 89);
  });

  // Footer
  ctx.strokeStyle = '#3A3834';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(padX, H - 140);
  ctx.lineTo(W - padX, H - 140);
  ctx.stroke();

  ctx.fillStyle = '#FFFFFF';
  ctx.font = '800 24px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('Chess Coach', padX, H - 92);

  ctx.fillStyle = '#8F8C86';
  ctx.font = '500 20px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText('Offline Stockfish Game Review', W - padX, H - 92);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Failed to export PNG image'));
      },
      'image/png',
      1,
    );
  });
}

export async function shareOrDownloadReportCard(
  data: GameReportCardData,
  filenameSlug: string,
): Promise<'shared' | 'downloaded'> {
  const blob = await renderGameReportCardBlob(data);
  const fileName = `chess-coach-review-${filenameSlug}.png`;

  if (typeof navigator !== 'undefined' && typeof navigator.share === 'function' && typeof File !== 'undefined') {
    const file = new File([blob], fileName, { type: 'image/png' });
    const canShareFiles =
      typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] });
    if (canShareFiles) {
      try {
        await navigator.share({
          files: [file],
          title: 'Game Review — Chess Coach',
        });
        return 'shared';
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          return 'shared';
        }
        // fall through to download
      }
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  return 'downloaded';
}
