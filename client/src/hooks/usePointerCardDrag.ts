import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

type Zone = { element: HTMLElement; index: number };
type Options<T> = {
  previewClass: string;
  sourceClass: string;
  targetClass: string;
  zoneAt: (source: HTMLElement, x: number, y: number) => Zone | null;
  drop: (card: T, index: number, preview: DOMRect) => void;
  selectOnTouch: (card: T) => boolean;
  scrollEdges?: boolean;
  dragFromMouseButtons?: boolean;
};
type Selection<T> = { card: T; source: HTMLElement };
type Gesture<T> = Selection<T> & {
  pointer: number; startX: number; startY: number; x: number; y: number;
  tapOnly: boolean; rect: DOMRect; preview: HTMLElement | null;
};
const threshold = 6;
const controls = 'button, input, select, a';

export function usePointerCardDrag<T>(context: string, enabled: boolean, options: Options<T>) {
  const [selected, setSelected] = useState<Selection<T> | null>(null);
  const gesture = useRef<Gesture<T> | null>(null);
  const target = useRef<HTMLElement | null>(null);
  const frame = useRef(0);
  const suppressClick = useRef(false);
  const latest = useRef({ enabled, options });
  latest.current = { enabled, options };

  const end = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    const active = gesture.current;
    gesture.current = null;
    active?.preview?.remove();
    active?.source.classList.remove(latest.current.options.sourceClass);
    if (active?.source.hasPointerCapture?.(active.pointer)) active.source.releasePointerCapture(active.pointer);
    target.current?.classList.remove(latest.current.options.targetClass);
    target.current = null;
    setSelected(null);
  }, []);
  useEffect(() => { end(); suppressClick.current = false; return end; }, [context, enabled, end]);
  useEffect(() => {
    if ((selected && !selected.source.isConnected) || (gesture.current && !gesture.current.source.isConnected)) end();
  });

  useEffect(() => {
    if (!enabled) return;
    function highlight(active: Gesture<T>) {
      const { zoneAt, targetClass } = latest.current.options;
      const next = zoneAt(active.source, active.x, active.y)?.element ?? null;
      if (target.current === next) return;
      target.current?.classList.remove(targetClass);
      target.current = next;
      next?.classList.add(targetClass);
    }
    function scrollEdge() {
      frame.current = 0;
      const active = gesture.current;
      if (!active?.preview) return;
      const viewport = active.source.closest<HTMLElement>('.page-scroll');
      if (!viewport) return;
      const bounds = viewport.getBoundingClientRect();
      const edge = 64;
      if (active.x < bounds.left || active.x > bounds.right || active.y < bounds.top || active.y > bounds.bottom) return;
      const speed = active.y < bounds.top + edge ? -Math.ceil((bounds.top + edge - active.y) / 4)
        : active.y > bounds.bottom - edge ? Math.ceil((active.y - bounds.bottom + edge) / 4) : 0;
      if (!speed) return;
      const before = viewport.scrollTop;
      viewport.scrollTop += speed;
      if (viewport.scrollTop !== before) {
        highlight(active);
        frame.current = requestAnimationFrame(scrollEdge);
      }
    }
    function move(event: PointerEvent) {
      const active = gesture.current;
      if (!active || event.pointerId !== active.pointer) return;
      if (!latest.current.enabled || !active.source.isConnected) { end(); return; }
      active.x = event.clientX;
      active.y = event.clientY;
      if (!active.preview) {
        if (Math.hypot(active.x - active.startX, active.y - active.startY) < threshold) return;
        if (active.tapOnly) { end(); return; }
        const preview = active.source.cloneNode(true) as HTMLElement;
        for (const attr of Array.from(preview.attributes)) {
          if (attr.name === 'id' || attr.name.startsWith('data-')) preview.removeAttribute(attr.name);
        }
        preview.inert = true;
        preview.setAttribute('aria-hidden', 'true');
        preview.classList.add(latest.current.options.previewClass);
        Object.assign(preview.style, { position: 'fixed', left: '0', top: '0', width: active.rect.width + 'px',
          height: active.rect.height + 'px', margin: '0', zIndex: '10000', pointerEvents: 'none' });
        document.body.appendChild(preview);
        active.preview = preview;
        active.source.classList.add(latest.current.options.sourceClass);
        active.source.setPointerCapture?.(active.pointer);
      }
      event.preventDefault();
      const x = active.rect.left + active.x - active.startX;
      const y = active.rect.top + active.y - active.startY;
      active.preview.style.transform = `translate3d(${x}px, ${y}px, 0)`;
      highlight(active);
      if (latest.current.options.scrollEdges && !frame.current) frame.current = requestAnimationFrame(scrollEdge);
    }
    function up(event: PointerEvent) {
      const active = gesture.current;
      if (!active || active.pointer !== event.pointerId) return;
      const valid = latest.current.enabled && active.source.isConnected;
      if (active.tapOnly) {
        gesture.current = null;
        if (valid && Math.hypot(event.clientX - active.startX, event.clientY - active.startY) < threshold)
          setSelected({ card: active.card, source: active.source });
        return;
      }
      const preview = active.preview?.getBoundingClientRect();
      const zone = preview && valid ? latest.current.options.zoneAt(active.source, event.clientX, event.clientY) : null;
      end();
      if (!preview) return;
      suppressClick.current = true;
      event.preventDefault();
      if (zone) latest.current.options.drop(active.card, zone.index, preview);
    }
    function cancel(event: PointerEvent) {
      const active = gesture.current;
      if (active && event.pointerId === active.pointer &&
          (event.type !== 'lostpointercapture' || event.target === active.source)) end();
    }
    function key(event: KeyboardEvent) { if (event.key === 'Escape') end(); }
    function down(event: PointerEvent) {
      suppressClick.current = false;
      if (event.isPrimary === false || (event.target instanceof Element && event.target.closest(controls))) end();
      else setSelected(old => old && event.target instanceof Node && old.source.contains(event.target) ? old : null);
    }
    function click(event: MouseEvent) {
      if (!suppressClick.current) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    }
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('lostpointercapture', cancel);
    window.addEventListener('blur', end);
    window.addEventListener('keydown', key);
    window.addEventListener('click', click, true);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('lostpointercapture', cancel);
      window.removeEventListener('blur', end);
      window.removeEventListener('keydown', key);
      window.removeEventListener('click', click, true);
    };
  }, [end, enabled]);

  function start(event: ReactPointerEvent<HTMLElement>, card: T) {
    if (!enabled || event.button !== 0 || event.isPrimary === false) return;
    const control = (event.target as Element).closest(controls);
    if (control && !(options.dragFromMouseButtons && event.pointerType === 'mouse' && control.matches('button'))) return;
    const source = event.currentTarget;
    const armed = selected?.source === source;
    end();
    const tapOnly = event.pointerType === 'touch' && options.selectOnTouch(card) && !armed;
    if (armed && event.pointerType === 'touch') setSelected({ card, source });
    gesture.current = { card, source, pointer: event.pointerId, startX: event.clientX, startY: event.clientY,
      x: event.clientX, y: event.clientY, tapOnly, rect: source.getBoundingClientRect(), preview: null };
    if (!tapOnly && !control) source.setPointerCapture?.(event.pointerId);
  }
  return { start, end, touchSelected: selected?.card ?? null };
}
