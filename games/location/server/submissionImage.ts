import { spawn } from 'node:child_process';
import path from 'node:path';
import { HttpError } from '../../../server/src/middleware/common';

export const SUBMISSION_IMAGE_MAX_BYTES = 16 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const TASK_TIMEOUT_MS = 12_000;
let active = 0;

/** File headers are checked before any native format probing. */
export function submissionImageFormat(input: Buffer): 'png' | 'jpeg' | 'webp' | undefined {
  if (input.length >= 8 && input.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (input.length >= 3 && input[0] === 255 && input[1] === 216 && input[2] === 255) return 'jpeg';
  if (input.length >= 12 && input.toString('ascii', 0, 4) === 'RIFF' && input.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return undefined;
}

// This is plain JavaScript deliberately: the identical worker runs from tsx/Vitest
// source and compiled dist without inheriting loaders, NODE_OPTIONS or .env.
const WORKER_SOURCE = String.raw`
'use strict';
const sharp = require(process.argv[1]);
sharp.cache(false); sharp.concurrency(1);
const chunks = []; let length = 0;
process.stdin.on('data', chunk => {
  length += chunk.length;
  if (length > 16777216) process.exit(2);
  chunks.push(chunk);
});
process.stdin.on('error', () => process.exit(2));
process.stdin.on('end', async () => {
  try {
    const input = Buffer.concat(chunks, length); chunks.length = 0;
    const image = sharp(input, { limitInputPixels: 16000000, animated: false, failOn: 'warning' });
    const metadata = await image.metadata();
    if (!['png', 'jpeg', 'webp'].includes(metadata.format)) process.exit(2);
    const { width, height } = metadata.autoOrient;
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width * height > 16000000) process.exit(2);
    if (width < 360 || height < 360) process.exit(3);
    if ((metadata.pages || 1) > 1) process.exit(2);
    const full = await image.autoOrient().extract({ left: Math.floor((width - 360) / 2), top: Math.floor((height - 360) / 2), width: 360, height: 360 }).webp({ quality: 88 }).toBuffer();
    const thumbnail = await sharp(full).resize(240, 240).webp({ quality: 75 }).toBuffer();
    if (full.length + thumbnail.length + 8 > 1048576) process.exit(2);
    const header = Buffer.alloc(8); header.writeUInt32BE(full.length, 0); header.writeUInt32BE(thumbnail.length, 4);
    process.stdout.write(header); process.stdout.write(full); process.stdout.end(thumbnail);
  } catch { process.exit(2); }
});
`;

function dependencyRoot(filename: string): string {
  const marker = `${path.sep}node_modules${path.sep}`;
  const at = filename.indexOf(marker);
  if (at < 0) throw new HttpError(503, 'LOCATION_IMAGE_UNAVAILABLE');
  return filename.slice(0, at + marker.length - 1);
}

/**
 * Separate from administrator budgets: one untrusted decode per application
 * instance, at most 16 MiB input, no waiting queue. The permit stays held until
 * the child actually exits, including timeout/disconnect termination.
 * Node permissions reduce JS capabilities; native addons still require the
 * deployed non-root/read-only container and its OS memory/CPU limits.
 */
export async function processSubmissionImage(input: Buffer, options: { signal?: AbortSignal } = {}) {
  if (!Buffer.isBuffer(input) || !input.length || input.length > SUBMISSION_IMAGE_MAX_BYTES || !submissionImageFormat(input))
    throw new HttpError(400, 'LOCATION_INVALID_ASSET');
  if (options.signal?.aborted) throw new HttpError(400, 'INVALID_REQUEST_BODY');
  if (active >= 1) throw new HttpError(429, 'LOCATION_BUSY');
  active++;
  try {
    const sharpEntry = require.resolve('sharp');
    const modules = dependencyRoot(sharpEntry);
    const environment: NodeJS.ProcessEnv = {
      NODE_ENV: 'production', UV_THREADPOOL_SIZE: '1', MALLOC_ARENA_MAX: '2',
      ...(process.platform === 'win32' && process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    };
    const child = spawn(process.execPath, [
      '--permission', '--allow-addons', `--allow-fs-read=${modules}`,
      '--max-old-space-size=64', '--no-warnings', '-e', WORKER_SOURCE, sharpEntry,
    ], { cwd: modules, env: environment, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    return await new Promise<{ full: Buffer; thumbnail: Buffer; width: number; height: number }>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let length = 0;
      let failure: HttpError | undefined;
      const terminate = (error: HttpError) => {
        if (failure) return;
        failure = error;
        child.stdin.destroy();
        child.kill('SIGKILL');
      };
      const aborted = () => terminate(new HttpError(400, 'INVALID_REQUEST_BODY'));
      const timer = setTimeout(() => terminate(new HttpError(503, 'LOCATION_IMAGE_TIMEOUT')), TASK_TIMEOUT_MS);
      timer.unref();
      options.signal?.addEventListener('abort', aborted, { once: true });
      if (options.signal?.aborted) aborted();
      child.on('error', () => terminate(new HttpError(503, 'LOCATION_IMAGE_UNAVAILABLE')));
      child.stdin.on('error', () => { /* The close event handles rejected/terminated workers. */ });
      let diagnosticBytes = 0;
      child.stderr.on('data', (chunk: Buffer) => {
        diagnosticBytes += chunk.length;
        if (diagnosticBytes > 8192) terminate(new HttpError(400, 'LOCATION_INVALID_ASSET'));
      }); // Never expose decoder paths or untrusted stderr to logs/responses.
      child.stdout.on('data', (chunk: Buffer) => {
        length += chunk.length;
        if (length > MAX_OUTPUT_BYTES) terminate(new HttpError(400, 'LOCATION_INVALID_ASSET'));
        else if (!failure) chunks.push(chunk);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', aborted);
        if (failure) return reject(failure);
        if (code === 3) return reject(new HttpError(400, 'LOCATION_CAPTURE_TOO_SMALL'));
        if (code !== 0 || length < 8) return reject(new HttpError(400, 'LOCATION_INVALID_ASSET'));
        const output = Buffer.concat(chunks, length);
        const fullLength = output.readUInt32BE(0), thumbLength = output.readUInt32BE(4);
        if (!fullLength || !thumbLength || 8 + fullLength + thumbLength !== length)
          return reject(new HttpError(400, 'LOCATION_INVALID_ASSET'));
        const full = output.subarray(8, 8 + fullLength), thumbnail = output.subarray(8 + fullLength);
        if (submissionImageFormat(full) !== 'webp' || submissionImageFormat(thumbnail) !== 'webp')
          return reject(new HttpError(400, 'LOCATION_INVALID_ASSET'));
        resolve({ full, thumbnail, width: 360, height: 360 });
      });
      if (!failure) child.stdin.end(input);
    });
  } finally { active--; }
}
