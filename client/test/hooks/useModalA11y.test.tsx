import { useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useModalA11y } from '../../src/hooks/useModalA11y';

function ModalHarness({
  onClose,
  canDismiss = true,
  suspended = false,
}: {
  onClose?: () => void;
  canDismiss?: boolean;
  suspended?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const firstRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const handleClose = () => {
    onClose?.();
    setOpen(false);
  };

  useModalA11y({
    open,
    containerRef: dialogRef,
    initialFocusRef: firstRef,
    returnFocusRef: triggerRef,
    onClose: handleClose,
    canDismiss,
    suspended,
  });

  return (
    <div>
      <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>
        Open modal
      </button>
      {open && (
        <div ref={dialogRef} role="dialog" aria-modal="true">
          <button ref={firstRef} type="button">
            First
          </button>
          <button type="button">Middle</button>
          <button type="button" onClick={handleClose}>
            Last
          </button>
        </div>
      )}
    </div>
  );
}

describe('useModalA11y', () => {
  it('moves initial focus, traps Tab / Shift+Tab, locks body scroll, handles Escape, and restores focus', () => {
    const onClose = vi.fn();
    render(<ModalHarness onClose={onClose} />);

    const trigger = screen.getByRole('button', { name: 'Open modal' });
    trigger.focus();
    fireEvent.click(trigger);

    const first = screen.getByRole('button', { name: 'First' });
    const last = screen.getByRole('button', { name: 'Last' });

    expect(first).toHaveFocus();
    expect(document.body.style.overflow).toBe('hidden');

    // Shift+Tab from first wraps to last
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();

    // Tab from last wraps to first
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(first).toHaveFocus();

    // IME composing Escape is ignored
    fireEvent.keyDown(document, { key: 'Escape', isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // Regular Escape closes and restores focus & body scroll
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(document.body.style.overflow).toBe('');
    expect(trigger).toHaveFocus();
  });

  it('respects canDismiss=false and suspended=true', () => {
    const onClose = vi.fn();
    const { rerender } = render(<ModalHarness onClose={onClose} canDismiss={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Open modal' }));

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    rerender(<ModalHarness onClose={onClose} canDismiss suspended />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    rerender(<ModalHarness onClose={onClose} canDismiss suspended={false} />);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
