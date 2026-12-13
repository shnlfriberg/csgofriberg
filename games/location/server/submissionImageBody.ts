import type { Request, RequestHandler } from 'express';
import { HttpError } from '../../../server/src/middleware/common';
import { SUBMISSION_IMAGE_MAX_BYTES } from './submissionImage';

type Lease = { controller: AbortController; release: () => void; processing: boolean };
const requests = new WeakMap<Request, Lease>();
let receivingOrProcessing = 0;
const activeOwners = new Set<string>();

export function submissionImageSignal(req: Request): AbortSignal | undefined {
  return requests.get(req)?.controller.signal;
}

/** Call immediately before awaiting createSubmission, then finish in finally. */
export function retainSubmissionImageBody(req: Request): void {
  const lease = requests.get(req);
  if (lease) lease.processing = true;
}
export function finishSubmissionImageBody(req: Request): void {
  requests.get(req)?.release();
  req.body = undefined;
}

/** Exported factory permits bounded, fast timeout checks without real uploads. */
export function createSubmissionImageBody(options: { totalMs?: number; idleMs?: number } = {}): RequestHandler {
  const totalMs = options.totalMs ?? 45_000;
  const idleMs = options.idleMs ?? 10_000;
  return (req, res, next) => {
    // Authentication/preflight can await I/O before this middleware is entered.
    // A disconnect already emitted then must not reserve a slot with no future
    // close event left to release it.
    if (req.aborted || req.destroyed || res.destroyed) return next(new HttpError(400, 'INVALID_REQUEST_BODY'));
    const rejectBeforeRead = (error: HttpError) => {
      req.pause();
      res.setHeader('Connection', 'close');
      res.once('finish', () => req.destroy());
      next(error);
    };
    if ((req.headers['content-encoding'] || 'identity').toLowerCase() !== 'identity')
      return rejectBeforeRead(new HttpError(415, 'LOCATION_UPLOAD_ENCODING_UNSUPPORTED'));
    if (!req.is(['image/png', 'image/jpeg', 'image/webp'])) return rejectBeforeRead(new HttpError(400, 'LOCATION_INVALID_ASSET'));
    const declared = req.headers['content-length'];
    if (declared !== undefined && (!/^\d+$/.test(declared) || !Number.isSafeInteger(Number(declared))))
      return rejectBeforeRead(new HttpError(400, 'INVALID_REQUEST_BODY'));
    if (declared !== undefined && Number(declared) > SUBMISSION_IMAGE_MAX_BYTES)
      return rejectBeforeRead(new HttpError(413, 'PAYLOAD_TOO_LARGE', { maxBytes: SUBMISSION_IMAGE_MAX_BYTES }));
    const ownerKey = req.user ? `u:${req.user.id}` : null;
    if (receivingOrProcessing >= 2 || (ownerKey && activeOwners.has(ownerKey)))
      return rejectBeforeRead(new HttpError(429, 'LOCATION_BUSY'));
    receivingOrProcessing++;
    if (ownerKey) activeOwners.add(ownerKey);
    const controller = new AbortController();
    let released = false, ended = false, length = 0;
    const chunks: Buffer[] = [];
    const lease: Lease = { controller, processing: false, release: () => {
      if (released) return;
      released = true;
      receivingOrProcessing--;
      if (ownerKey) activeOwners.delete(ownerKey);
      requests.delete(req);
      chunks.length = 0;
      res.removeListener('finish', finished);
      res.removeListener('close', closed);
    } };
    requests.set(req, lease);
    const finished = () => { if (!lease.processing) finishSubmissionImageBody(req); };
    const closed = () => {
      controller.abort();
      if (!ended) { ended = true; cleanup(); }
      if (!lease.processing) finishSubmissionImageBody(req);
    };
    res.once('finish', finished);
    res.once('close', closed);
    let idle: NodeJS.Timeout;
    const resetIdle = () => { clearTimeout(idle); idle = setTimeout(timedOut, idleMs); idle.unref(); };
    const total = setTimeout(timedOut, totalMs); total.unref();
    function cleanup() {
      clearTimeout(total); clearTimeout(idle);
      req.removeListener('data', data); req.removeListener('end', end);
      req.removeListener('aborted', aborted); req.removeListener('error', aborted);
    }
    function fail(error: HttpError) {
      if (ended) return;
      ended = true; cleanup(); controller.abort(); chunks.length = 0;
      req.pause();
      if (!res.headersSent) res.setHeader('Connection', 'close');
      res.once('finish', () => req.destroy());
      lease.release();
      next(error);
    }
    function timedOut() { fail(new HttpError(408, 'LOCATION_UPLOAD_TIMEOUT')); }
    function aborted() { fail(new HttpError(400, 'INVALID_REQUEST_BODY')); }
    function data(chunk: Buffer) {
      length += chunk.length;
      if (length > SUBMISSION_IMAGE_MAX_BYTES)
        return fail(new HttpError(413, 'PAYLOAD_TOO_LARGE', { maxBytes: SUBMISSION_IMAGE_MAX_BYTES }));
      chunks.push(chunk); resetIdle();
    }
    function end() {
      if (ended) return;
      if (!length || (declared !== undefined && Number(declared) !== length))
        return fail(new HttpError(400, 'INVALID_REQUEST_BODY'));
      ended = true; cleanup();
      req.body = Buffer.concat(chunks, length); chunks.length = 0;
      next();
    }
    req.on('data', data); req.once('end', end);
    req.once('aborted', aborted); req.once('error', aborted);
    resetIdle();
  };
}

export const submissionImageBody = createSubmissionImageBody();
