import { usePointerCardDrag } from '../../../client/src/hooks/usePointerCardDrag';

export type DragCard = { id: number; kind: 'hand' | 'board' | 'search' };

export function useCardPointerDrag(context: string, enabled: boolean, drop: (card: DragCard, index: number) => void) {
  return usePointerCardDrag<DragCard>(context, enabled, {
    sourceClass: 'cl-dragging',
    previewClass: 'cl-card-drag-preview',
    targetClass: 'cl-drop-target',
    selectOnTouch: card => card.kind !== 'board',
    zoneAt: (_source, x, y) => {
      const element = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-cl-drop-index]');
      const index = Number(element?.dataset.clDropIndex);
      return element && Number.isInteger(index) && index >= 0 ? { element, index } : null;
    },
    drop: (card, index) => drop(card, index),
  });
}
