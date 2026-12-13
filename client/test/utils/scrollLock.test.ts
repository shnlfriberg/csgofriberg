import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lockBodyScroll } from '../../src/utils/scrollLock';

describe('lockBodyScroll', () => {
  beforeEach(() => {
    document.body.style.overflow = '';
  });

  afterEach(() => {
    document.body.style.overflow = '';
  });

  it('locks overflow on first lock and restores previous value when released', () => {
    document.body.style.overflow = 'auto';

    const unlock = lockBodyScroll();
    expect(document.body.style.overflow).toBe('hidden');

    unlock();
    expect(document.body.style.overflow).toBe('auto');
  });

  it('keeps body locked across nested modals until the final lock is released', () => {
    document.body.style.overflow = 'scroll';

    const unlockOuter = lockBodyScroll();
    expect(document.body.style.overflow).toBe('hidden');

    const unlockInner = lockBodyScroll();
    expect(document.body.style.overflow).toBe('hidden');

    unlockInner();
    expect(document.body.style.overflow).toBe('hidden');

    unlockOuter();
    expect(document.body.style.overflow).toBe('scroll');
  });

  it('treats duplicate unlock calls as a safe no-op without underflowing', () => {
    document.body.style.overflow = 'visible';

    const unlockA = lockBodyScroll();
    const unlockB = lockBodyScroll();

    // Double-releasing A must not decrement B's lock.
    unlockA();
    unlockA();
    expect(document.body.style.overflow).toBe('hidden');

    unlockB();
    expect(document.body.style.overflow).toBe('visible');

    // Extra release after reaching 0 must not corrupt later locks.
    unlockB();
    const unlockC = lockBodyScroll();
    expect(document.body.style.overflow).toBe('hidden');
    unlockC();
    expect(document.body.style.overflow).toBe('visible');
  });
});
