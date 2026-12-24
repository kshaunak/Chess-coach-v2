import { useCallback, useEffect, useMemo, useState } from 'react';
import { Chess, type Square, type Move } from 'chess.js';

export interface UseClickToMoveOptions {
  /** Current board position in FEN notation */
  fen: string;
  /** Whether user moves are currently allowed (e.g. game is active and it is player's turn) */
  enabled?: boolean;
  /** Board orientation ('white' | 'black') */
  orientation?: 'white' | 'black';
  /** If only one color is allowed to move (e.g. playing vs bot/engine) */
  turnColor?: 'white' | 'black';
  /** Callback fired when a move is executed via click-to-move or drag-and-drop */
  onMove: (sourceSquare: string, targetSquare: string) => boolean | void | Promise<boolean | void>;
  /** Any existing custom square styles to merge (e.g. last move, check, blunder highlights) */
  customSquareStyles?: Record<string, React.CSSProperties>;
}

export interface UseClickToMoveReturn {
  selectedSquare: string | null;
  setSelectedSquare: (square: string | null) => void;
  clearSelection: () => void;
  onSquareClick: (args: { piece: unknown; square: string }) => void;
  onPieceDrop: (args: { sourceSquare: string; targetSquare: string | null }) => boolean;
  squareStyles: Record<string, React.CSSProperties>;
}

/**
 * Provides Chess.com-style click-to-move:
 * 1. Click your piece -> square highlights in yellow and legal destination squares display dot/ring markers.
 * 2. Click a legal destination square -> piece moves instantly.
 * 3. Click another of your pieces -> selection switches to that piece.
 * 4. Click the same piece or an empty/illegal square -> selection deselects.
 * 5. Drag-and-drop continues to work in parallel.
 */
export function useClickToMove({
  fen,
  enabled = true,
  orientation,
  turnColor,
  onMove,
  customSquareStyles = {},
}: UseClickToMoveOptions): UseClickToMoveReturn {
  const [selectedSquare, setSelectedSquare] = useState<string | null>(null);

  // Clear selection if board position changes or moving becomes disabled
  useEffect(() => {
    setSelectedSquare(null);
  }, [fen, enabled]);

  const clearSelection = useCallback(() => {
    setSelectedSquare(null);
  }, []);

  const onSquareClick = useCallback(
    ({ square }: { piece: unknown; square: string }) => {
      if (!enabled) {
        setSelectedSquare(null);
        return;
      }

      let chess: Chess;
      try {
        chess = new Chess(fen);
      } catch {
        setSelectedSquare(null);
        return;
      }

      const turn = chess.turn(); // 'w' | 'b'
      const allowedColor = turnColor
        ? turnColor === 'white'
          ? 'w'
          : 'b'
        : null;

      // If restricted to a specific player color, ensure it is that player's turn
      if (allowedColor && turn !== allowedColor) {
        setSelectedSquare(null);
        return;
      }

      // 1. If NO piece is currently selected:
      if (!selectedSquare) {
        const pieceOnSquare = chess.get(square as Square);
        if (pieceOnSquare && pieceOnSquare.color === turn && (!allowedColor || pieceOnSquare.color === allowedColor)) {
          setSelectedSquare(square);
        }
        return;
      }

      // 2. If clicking the SAME square: deselect
      if (square === selectedSquare) {
        setSelectedSquare(null);
        return;
      }

      // 3. If clicking another piece of the same color: switch selection
      const pieceOnSquare = chess.get(square as Square);
      if (pieceOnSquare && pieceOnSquare.color === turn && (!allowedColor || pieceOnSquare.color === allowedColor)) {
        setSelectedSquare(square);
        return;
      }

      // 4. Check if target square is a legal destination
      let legalMoves: Move[] = [];
      try {
        legalMoves = chess.moves({ square: selectedSquare as Square, verbose: true });
      } catch {
        legalMoves = [];
      }

      const isLegal = legalMoves.some((m) => m.to === square);
      if (isLegal) {
        const from = selectedSquare;
        setSelectedSquare(null);
        void onMove(from, square);
      } else {
        // Clicked invalid square: cancel selection
        setSelectedSquare(null);
      }
    },
    [enabled, fen, onMove, orientation, selectedSquare, turnColor],
  );

  const onPieceDrop = useCallback(
    ({ sourceSquare, targetSquare }: { sourceSquare: string; targetSquare: string | null }): boolean => {
      setSelectedSquare(null);
      if (!enabled || !targetSquare || sourceSquare === targetSquare) return false;
      const res = onMove(sourceSquare, targetSquare);
      return res !== false;
    },
    [enabled, onMove],
  );

  const squareStyles = useMemo(() => {
    const combined: Record<string, React.CSSProperties> = { ...customSquareStyles };

    if (!selectedSquare || !enabled) {
      return combined;
    }

    let chess: Chess;
    try {
      chess = new Chess(fen);
    } catch {
      return combined;
    }

    // Selected piece highlight: warm yellow overlay like Chess.com
    combined[selectedSquare] = {
      ...(combined[selectedSquare] || {}),
      backgroundColor: 'rgba(255, 255, 0, 0.45)',
    };

    // Calculate all legal moves from selected piece
    let legalMoves: Move[] = [];
    try {
      legalMoves = chess.moves({ square: selectedSquare as Square, verbose: true });
    } catch {
      legalMoves = [];
    }

    const seenTargets = new Set<string>();
    for (const move of legalMoves) {
      if (seenTargets.has(move.to)) continue;
      seenTargets.add(move.to);

      const targetSquare = move.to;
      const targetPiece = chess.get(targetSquare as Square);
      const isCapture = Boolean(targetPiece || move.flags?.includes('e'));

      if (isCapture) {
        // Chess.com style circular capture ring
        combined[targetSquare] = {
          ...(combined[targetSquare] || {}),
          background:
            'radial-gradient(circle, transparent 52%, rgba(0, 0, 0, 0.28) 53%, rgba(0, 0, 0, 0.28) 68%, transparent 69%)',
          cursor: 'pointer',
        };
      } else {
        // Chess.com style circular dot marker
        combined[targetSquare] = {
          ...(combined[targetSquare] || {}),
          background: 'radial-gradient(circle, rgba(0, 0, 0, 0.24) 22%, transparent 23%)',
          cursor: 'pointer',
        };
      }
    }

    return combined;
  }, [customSquareStyles, enabled, fen, selectedSquare]);

  return {
    selectedSquare,
    setSelectedSquare,
    clearSelection,
    onSquareClick,
    onPieceDrop,
    squareStyles,
  };
}
