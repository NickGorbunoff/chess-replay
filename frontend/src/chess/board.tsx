import { useId } from 'react';
import { Chessboard } from 'react-chessboard';
import type { ChessboardOptions } from 'react-chessboard';

type BoardProps = Pick<
  ChessboardOptions,
  | 'squareStyles'
  | 'arrows'
  | 'onSquareClick'
  | 'onPieceDrop'
  | 'onPieceDrag'
  | 'onPieceDragCancel'
  | 'canDragPiece'
> & {
  fen: string;
  orientation: 'white' | 'black';
  decorative?: boolean;
  highlightedSquare?: string;
};

export function Board({
  fen,
  orientation,
  decorative,
  highlightedSquare,
  ...interaction
}: BoardProps) {
  const id = useId();
  return (
    <div
      className={`chess-board${decorative ? ' chess-board--decorative' : ''}`}
      role={decorative ? undefined : 'group'}
      aria-label={decorative ? undefined : `Chessboard, ${orientation} at bottom`}
      aria-hidden={decorative || undefined}
      data-orientation={orientation}
      data-highlighted-square={highlightedSquare}
    >
      <Chessboard
        options={{
          id,
          position: fen,
          boardOrientation: orientation,
          showNotation: !decorative,
          allowDragging: Boolean(interaction.onPieceDrop),
          allowDrawingArrows: false,
          showAnimations: false,
          darkSquareStyle: { backgroundColor: '#789171' },
          lightSquareStyle: { backgroundColor: '#e9e5d4' },
          ...interaction,
        }}
      />
    </div>
  );
}
