import { useCallback, useEffect, useRef, useState } from 'react';
import { Chess, type Square } from 'chess.js';
import type { PlayerColor } from '../types/chess.ts';
import {
  isPromotionMove,
  PROMOTION_PIECES,
  PROMOTION_PIECE_GLYPHS,
  PROMOTION_PIECE_NAMES,
  type PromotionPiece,
} from '../utils/promotion.ts';

interface PromotionPickerProps {
  /** Color of the pawn that is promoting (drives the piece glyphs). */
  color: PlayerColor;
  onSelect: (piece: PromotionPiece) => void;
  onCancel: () => void;
}

/**
 * Shared promotion picker: queen / rook / bishop / knight, keyboard 1-4,
 * Escape or backdrop click to cancel. It never auto-selects a queen —
 * every promotion move waits for the user's explicit choice.
 */
export function PromotionPicker({ color, onSelect, onCancel }: PromotionPickerProps) {
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onCancel();
        return;
      }
      const idx = ['1', '2', '3', '4'].indexOf(e.key);
      if (idx >= 0) {
        e.preventDefault();
        onSelect(PROMOTION_PIECES[idx]);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onCancel, onSelect]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onClick={onCancel}
      role="presentation"
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="Choose promotion piece"
        className="rounded-xl bg-white p-4 shadow-xl outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <p className="text-sm font-semibold text-[#14171A] text-center">
          Promote to…
        </p>
        <p className="mt-0.5 text-[11px] text-[#6B7280] text-center">
          Press 1–4 or tap a piece
        </p>
        <div className="mt-3 grid grid-cols-4 gap-2">
          {PROMOTION_PIECES.map((piece, i) => (
            <button
              key={piece}
              type="button"
              autoFocus={i === 0}
              onClick={() => onSelect(piece)}
              aria-label={`Promote to ${PROMOTION_PIECE_NAMES[piece]} (key ${i + 1})`}
              className="flex h-16 w-16 flex-col items-center justify-center rounded-lg border border-[#E5E5E0] bg-[#FAF9F7] text-[#14171A] hover:border-[#81B64C] hover:bg-[#F0FDF4] focus:outline-2 focus:outline-[#81B64C] cursor-pointer"
            >
              <span className="text-3xl leading-none" aria-hidden="true">
                {PROMOTION_PIECE_GLYPHS[color][piece]}
              </span>
              <span className="mt-1 text-[10px] font-medium text-[#5C6470]">
                {PROMOTION_PIECE_NAMES[piece]} · {i + 1}
              </span>
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={onCancel}
          className="mt-3 w-full rounded-md py-1.5 text-xs font-medium text-[#5C6470] hover:bg-[#F3F4F6] cursor-pointer"
        >
          Cancel (Esc)
        </button>
      </div>
    </div>
  );
}

export interface PendingPromotion {
  from: string;
  to: string;
  color: PlayerColor;
}

/**
 * Wires the picker into a board's drop handler. Usage:
 *
 *   const executeMove = useCallback((from, to, promotion) => { ...chess.move({ from, to, promotion })... }, [...]);
 *   const { requestPromotion, promotionPicker } = usePromotionPicker(executeMove);
 *   const handleDrop = useCallback((from, to) => {
 *     if (requestPromotion(fen, from, to)) return false; // picker opened; executeMove runs on selection
 *     return executeMove(from, to, 'q'); // not a promotion; the fallback is never used for one
 *   }, [...]);
 *
 * Render `{promotionPicker}` anywhere in the component tree — it is a
 * fixed overlay. The picker is per-board: boards with two user-move paths
 * (e.g. TrainTab's own-move + Lichess boards) need one hook each.
 */
export function usePromotionPicker(
  onChoose: (from: string, to: string, piece: PromotionPiece) => void,
) {
  const [pending, setPending] = useState<PendingPromotion | null>(null);

  const requestPromotion = useCallback((fen: string, from: string, to: string): boolean => {
    if (!isPromotionMove(fen, from, to)) return false;
    let color: PlayerColor = 'white';
    try {
      color = new Chess(fen).get(from as Square)?.color === 'b' ? 'black' : 'white';
    } catch {
      // Fall back to white glyphs; the move itself is still gated on the choice.
    }
    setPending({ from, to, color });
    return true;
  }, []);

  const cancelPromotion = useCallback(() => setPending(null), []);

  const promotionPicker = pending ? (
    <PromotionPicker
      color={pending.color}
      onSelect={(piece) => {
        const { from, to } = pending;
        setPending(null);
        onChoose(from, to, piece);
      }}
      onCancel={cancelPromotion}
    />
  ) : null;

  return { pendingPromotion: pending, requestPromotion, promotionPicker, cancelPromotion };
}
