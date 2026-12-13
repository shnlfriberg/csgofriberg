import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { isChunkLoadError, tryRecoverFromChunkError } from '../../src/utils/chunkRecovery';
import RootErrorBoundary from '../../src/components/RootErrorBoundary';

describe('chunkRecovery & RootErrorBoundary', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('detects Vite/browser dynamic import and chunk load errors', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /assets/Foo.js'))).toBe(true);
    expect(isChunkLoadError(new Error('Importing a module script failed.'))).toBe(true);
    expect(isChunkLoadError({ name: 'ChunkLoadError', message: 'Loading chunk 12 failed' })).toBe(true);
    expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
  });

  it('triggers a one-shot guarded reload and prevents reload loops', () => {
    const reload = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, pathname: '/entertainment/grid', reload },
    });
    try {
      expect(tryRecoverFromChunkError()).toBe(true);
      expect(reload).toHaveBeenCalledTimes(1);

      expect(tryRecoverFromChunkError()).toBe(false);
      expect(reload).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it('renders zero-dependency fallback UI when a child throws', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    function Boom(): never {
      throw new Error('render boom');
    }
    try {
      render(
        <RootErrorBoundary>
          <Boom />
        </RootErrorBoundary>
      );
      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Reload/i })).toBeInTheDocument();
    } finally {
      consoleSpy.mockRestore();
    }
  });
});
