import { useEffect, useRef, type RefObject } from 'react';
import { lockBodyScroll } from '../utils/scrollLock';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not(:disabled)',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      !element.hasAttribute('disabled')
      && element.getAttribute('aria-hidden') !== 'true'
      && element.closest('[aria-hidden="true"]') === null,
  );
}

export interface UseModalA11yOptions {
  /** Whether the modal is currently open/active. Default: true. */
  open?: boolean;
  /** Container element inside which Tab focus is trapped. */
  containerRef: RefObject<HTMLElement | null>;
  /** Optional element to receive initial focus when opened. */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** Optional element to restore focus to on close; defaults to document.activeElement on open. */
  returnFocusRef?: RefObject<HTMLElement | null>;
  /** Callback invoked when Escape is pressed and dismissal is allowed. */
  onClose?: () => void;
  /** Whether Escape dismissal is currently permitted. Default: true when onClose is provided. */
  canDismiss?: boolean;
  /** Temporarily pause keyboard handling (e.g. while a nested modal is open above this one). */
  suspended?: boolean;
  /** Whether to acquire a ref-counted body scroll lock while open. Default: true. */
  lockScroll?: boolean;
}

/**
 * Shared modal accessibility primitive:
 * - Ref-counted body scroll lock
 * - Initial focus move into the dialog
 * - Tab / Shift+Tab focus trap inside `containerRef`
 * - Escape key dismissal (respecting IME composition, `canDismiss`, and `suspended`)
 * - Focus restoration to `returnFocusRef` or the previously focused element on close
 */
export function useModalA11y({
  open = true,
  containerRef,
  initialFocusRef,
  returnFocusRef,
  onClose,
  canDismiss = true,
  suspended = false,
  lockScroll = true,
}: UseModalA11yOptions): void {
  const latestRef = useRef({
    onClose,
    canDismiss,
    suspended,
    returnFocusRef,
  });
  latestRef.current = {
    onClose,
    canDismiss,
    suspended,
    returnFocusRef,
  };

  useEffect(() => {
    if (!open) return;

    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const unlockScroll = lockScroll ? lockBodyScroll() : () => undefined;

    const container = containerRef.current;
    const initialTarget = initialFocusRef?.current;
    if (initialTarget && initialTarget.isConnected) {
      initialTarget.focus();
    } else if (container) {
      const alreadyInside = document.activeElement instanceof Node && container.contains(document.activeElement);
      if (!alreadyInside) {
        const firstFocusable = getFocusableElements(container)[0];
        if (firstFocusable) {
          firstFocusable.focus();
        } else {
          if (!container.hasAttribute('tabindex')) container.setAttribute('tabindex', '-1');
          container.focus();
        }
      }
    }

    const onKeyDown = (event: KeyboardEvent) => {
      const { onClose: close, canDismiss: dismissible, suspended: paused } = latestRef.current;
      if (paused) return;
      if (event.isComposing || event.keyCode === 229) return;

      if (event.key === 'Escape') {
        if (dismissible && close) {
          event.preventDefault();
          close();
        }
        return;
      }

      if (event.key !== 'Tab') return;
      const currentContainer = containerRef.current;
      if (!currentContainer) return;

      const focusable = getFocusableElements(currentContainer);
      if (!focusable.length) {
        event.preventDefault();
        if (!currentContainer.hasAttribute('tabindex')) currentContainer.setAttribute('tabindex', '-1');
        currentContainer.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;

      if (!active || !currentContainer.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    return () => {
      unlockScroll();
      document.removeEventListener('keydown', onKeyDown);
      const returnTarget = latestRef.current.returnFocusRef?.current ?? previousFocus;
      if (returnTarget && returnTarget.isConnected) {
        returnTarget.focus();
      }
    };
  }, [open, lockScroll, containerRef, initialFocusRef]);
}
