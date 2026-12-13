import { beforeEach, describe, expect, it, vi } from 'vitest';
import axios from 'axios';

const post = vi.fn();

vi.mock('axios', () => ({
  default: {
    create: vi.fn(() => ({ post })),
  },
}));

class MockWorker {
  static instances: MockWorker[] = [];

  onmessage: ((event: MessageEvent<{ nonce?: string; error?: string }>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly terminate = vi.fn();
  readonly postMessage = vi.fn(() => {
    queueMicrotask(() => {
      if (this.options?.type === 'module') {
        this.onerror?.({ message: 'WebAssembly i64 BigInt is unsupported' } as ErrorEvent);
      } else {
        this.onmessage?.({ data: { nonce: '37031' } } as MessageEvent<{ nonce: string }>);
      }
    });
  });

  constructor(
    readonly url: URL,
    readonly options?: WorkerOptions
  ) {
    MockWorker.instances.push(this);
  }
}

describe('PoW worker fallback', () => {
  beforeEach(() => {
    vi.resetModules();
    post.mockReset();
    MockWorker.instances = [];
    vi.stubGlobal('Worker', MockWorker);
  });

  it('verifies the nonce from the classic JavaScript worker when the WASM worker fails', async () => {
    post
      .mockResolvedValueOnce({
        data: {
          id: 'challenge-id',
          challenge: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          difficulty: 16,
          algorithm: 'csgofriberg-pow-v1',
        },
      })
      .mockResolvedValueOnce({ data: { expiresAt: Date.now() + 30_000, expiresInMs: 30_000 } });

    const { ensurePow } = await import('../../src/api/pow');
    await ensurePow();

    expect(MockWorker.instances).toHaveLength(2);
    expect(MockWorker.instances[0].options).toEqual({ type: 'module' });
    expect(MockWorker.instances[0].terminate).toHaveBeenCalledOnce();
    expect(MockWorker.instances[1].options).toBeUndefined();
    expect(post).toHaveBeenNthCalledWith(2, '/verify', { id: 'challenge-id', nonce: '37031' });
    expect(vi.mocked(axios.create)).toHaveBeenCalledWith({
      baseURL: '/api/pow',
      withCredentials: true,
      timeout: 10_000,
    });
  });

  it('returns a one-time register proof without verifying it into a cookie', async () => {
    post.mockResolvedValueOnce({
      data: {
        id: 'register-challenge-id',
        challenge: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        difficulty: 19,
        algorithm: 'csgofriberg-pow-v1',
      },
    });

    const { createRegisterPow, getPowProgress, subscribePowProgress } = await import('../../src/api/pow');
    const states: boolean[] = [];
    const unsubscribe = subscribePowProgress(() => states.push(getPowProgress().active));
    const proof = await createRegisterPow();
    unsubscribe();

    expect(proof).toEqual({ id: 'register-challenge-id', nonce: '37031' });
    expect(states).toContain(true);
    expect(getPowProgress().active).toBe(false);
    expect(post).toHaveBeenNthCalledWith(1, '/challenge', { profile: 'register' }, expect.any(Object));
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('defers scheduled PoW refresh while the tab is hidden and refreshes when visible again', async () => {
    vi.useFakeTimers();
    const originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => visibility,
    });
    try {
      post
        .mockResolvedValueOnce({ data: { valid: true, expiresInMs: 1_500 } })
        .mockResolvedValueOnce({ data: { valid: true, expiresInMs: 30_000 } });

      const { ensurePow } = await import('../../src/api/pow');
      await ensurePow();
      expect(post).toHaveBeenCalledTimes(1);

      visibility = 'hidden';
      await vi.advanceTimersByTimeAsync(2_000);
      expect(post).toHaveBeenCalledTimes(1);
      expect(MockWorker.instances).toHaveLength(0);

      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(0);
      expect(post).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      if (originalVisibility) {
        Object.defineProperty(document, 'visibilityState', originalVisibility);
      } else {
        delete (document as { visibilityState?: DocumentVisibilityState }).visibilityState;
      }
    }
  });
});
