import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { NextFunction, Request, Response } from 'express';
import {
  errorHandler,
  getRequestId,
  getValidatedParams,
  getValidatedQuery,
  requestContext,
  validateBody,
  validateParams,
  validateQuery,
} from '../../src/middleware/common';

function responseMock() {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  const setHeader = vi.fn();
  const locals: Record<string, unknown> = {};
  return { response: { status, setHeader, locals } as unknown as Response, status, json, setHeader, locals };
}

describe('request validation middleware', () => {
  it.each([
    ['body', validateBody, { count: '2' }],
    ['query', validateQuery, { count: '2' }],
    ['params', validateParams, { count: '2' }],
  ] as const)('parses and replaces %s data', (_part, middleware, input) => {
    const req = { body: {}, query: {}, params: {}, [_part]: input } as unknown as Request;
    const next = vi.fn() as NextFunction;
    const { response } = responseMock();

    middleware(z.object({ count: z.coerce.number().int().positive() }))(req, response, next);

    expect(req[_part]).toEqual({ count: 2 });
    if (_part === 'query') expect(getValidatedQuery<{ count: number }>(req)).toEqual({ count: 2 });
    if (_part === 'params') expect(getValidatedParams<{ count: number }>(req)).toEqual({ count: 2 });
    expect(next).toHaveBeenCalledOnce();
  });

  it('rejects invalid input before the route handler', () => {
    const req = { body: { id: 0 }, query: {}, params: {} } as unknown as Request;
    const next = vi.fn() as NextFunction;
    const { response, status, json } = responseMock();

    validateBody(z.object({ id: z.number().int().positive() }))(req, response, next);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({ code: 'VALIDATION_FAILED' });
    expect(next).not.toHaveBeenCalled();
  });

  it('catches ZodError in errorHandler and responds 400 VALIDATION_FAILED', () => {
    const req = { method: 'POST', path: '/api/test', originalUrl: '/api/test' } as unknown as Request;
    const { response, status, json } = responseMock();
    const next = vi.fn() as NextFunction;
    let zodErr: unknown;
    try {
      z.object({ id: z.number().int().positive() }).parse({ id: 'bad' });
    } catch (e) {
      zodErr = e;
    }

    errorHandler(zodErr, req, response, next);

    expect(status).toHaveBeenCalledWith(400);
    expect(json).toHaveBeenCalledWith({ code: 'VALIDATION_FAILED' });
  });

  it('propagates valid X-Request-Id or generates one via AsyncLocalStorage', () => {
    const { response, setHeader } = responseMock();
    const req = { get: (name: string) => (name === 'X-Request-Id' ? 'req-trace-123' : undefined) } as unknown as Request;
    let insideId: string | undefined;

    requestContext(req, response, () => {
      insideId = getRequestId();
    });

    expect(req.requestId).toBe('req-trace-123');
    expect(insideId).toBe('req-trace-123');
    expect(setHeader).toHaveBeenCalledWith('X-Request-Id', 'req-trace-123');

    const { response: res2, setHeader: setHeader2 } = responseMock();
    const req2 = { get: () => 'invalid header\r\nvalue' } as unknown as Request;
    let generatedId: string | undefined;
    requestContext(req2, res2, () => {
      generatedId = getRequestId();
    });
    expect(generatedId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(setHeader2).toHaveBeenCalledWith('X-Request-Id', generatedId);
  });
});
