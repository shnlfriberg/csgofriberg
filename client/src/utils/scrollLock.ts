let lockCount = 0;
let savedOverflow = '';

/**
 * Reference-counted `document.body.style.overflow = 'hidden'` lock.
 * Saves the initial overflow value when transitioning 0 -> 1 and restores it
 * only when the last active lock releases (1 -> 0). Calling the returned unlock
 * function more than once is a safe no-op.
 */
export function lockBodyScroll(): () => void {
  if (typeof document === 'undefined' || !document.body) {
    return () => undefined;
  }
  if (lockCount === 0) {
    savedOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  lockCount += 1;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (lockCount <= 0) return;
    lockCount -= 1;
    if (lockCount === 0 && typeof document !== 'undefined' && document.body) {
      document.body.style.overflow = savedOverflow;
      savedOverflow = '';
    }
  };
}
