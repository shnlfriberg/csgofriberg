import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { processSubmissionImage } from '../../src/location/submissionImage';

vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});
afterEach(() => { vi.mocked(spawn).mockClear(); vi.useRealTimers(); });
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
async function picture(format: 'png' | 'jpeg' | 'webp' = 'png', width = 800, height = 600) {
  return sharp({ create: { width, height, channels: 3, background: '#435a76' } }).withMetadata({ orientation: 1 }).toFormat(format).toBuffer();
}
function fakeWorker() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => true),
  });
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  return child;
}

describe('isolated community image decoding', () => {
  it.each(['png', 'jpeg', 'webp'] as const)('decodes %s in the restricted child and emits metadata-free fixed-size WebP', async (format) => {
    const result = await processSubmissionImage(await picture(format));
    expect(result).toMatchObject({ width: 360, height: 360 });
    expect(await sharp(result.full).metadata()).toMatchObject({ width: 360, height: 360, format: 'webp' });
    expect(await sharp(result.thumbnail).metadata()).toMatchObject({ width: 240, height: 240, format: 'webp' });
    expect((await sharp(result.full).metadata()).exif).toBeUndefined();
    const [, args, options] = vi.mocked(spawn).mock.calls.at(-1)!;
    expect(args).toContain('--permission');
    expect(args).not.toContain('--allow-net');
    expect(args).not.toContain('--allow-child-process');
    expect(options?.env).not.toHaveProperty('NODE_OPTIONS');
    expect(options?.env).not.toHaveProperty('JWT_SECRET');
    expect(options?.env).not.toHaveProperty('DB_URL');
  });

  it('rejects disguised unsupported formats before native parsing and bounds pixel count inside the worker', async () => {
    await expect(processSubmissionImage(Buffer.from('<svg width="800" height="600"></svg>'))).rejects.toMatchObject({ code: 'LOCATION_INVALID_ASSET' });
    expect(spawn).not.toHaveBeenCalled();
    await expect(processSubmissionImage(pngHeader)).rejects.toMatchObject({ code: 'LOCATION_INVALID_ASSET' });
    await expect(processSubmissionImage(await picture('png', 359, 400))).rejects.toMatchObject({ code: 'LOCATION_CAPTURE_TOO_SMALL' });
    await expect(processSubmissionImage(await picture('png', 4001, 4000))).rejects.toMatchObject({ code: 'LOCATION_INVALID_ASSET' });
  });

  it.each([
    ['PE executable', Buffer.from('MZ-inert-fixture-no-executable-code')],
    ['ELF executable', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0])],
    ['ZIP archive', Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0, 0])],
    ['HTML document', Buffer.from('<!doctype html><p>inert fixture</p>')],
    ['SVG document', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
  ])('rejects a renamed %s file before starting an image decoder', async (_name, bytes) => {
    await expect(processSubmissionImage(bytes as Buffer)).rejects.toMatchObject({ code: 'LOCATION_INVALID_ASSET' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('does not preserve appended script or executable markers after image re-encoding', async () => {
    const tail = Buffer.from('\n<?php INERT_TEST_ONLY ?>\nMZ-INERT-EXECUTABLE-MARKER\n');
    const result = await processSubmissionImage(Buffer.concat([await picture(), tail]));
    expect(result.full.includes(tail)).toBe(false);
    expect(result.thumbnail.includes(tail)).toBe(false);
    expect(result.full.includes(Buffer.from('INERT_TEST_ONLY'))).toBe(false);
    expect((await sharp(result.full).metadata()).format).toBe('webp');
  });

  it('rejects concurrent work without queueing another input buffer', async () => {
    const input = await picture();
    const first = processSubmissionImage(input);
    await expect(processSubmissionImage(input)).rejects.toMatchObject({ code: 'LOCATION_BUSY' });
    await first;
  });

  it('kills on abort and holds the permit until the child has actually exited', async () => {
    const child = fakeWorker(), controller = new AbortController();
    const pending = processSubmissionImage(pngHeader, { signal: controller.signal });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'INVALID_REQUEST_BODY' });
    controller.abort();
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    await expect(processSubmissionImage(pngHeader)).rejects.toMatchObject({ code: 'LOCATION_BUSY' });
    child.emit('close', null, 'SIGKILL');
    await rejected;
    await expect(processSubmissionImage(await picture())).resolves.toHaveProperty('width', 360);
  });

  it('actually terminates a running OS child after client cancellation', async () => {
    const actualSpawn = vi.mocked(spawn).getMockImplementation()!;
    let child: ReturnType<typeof spawn> | undefined;
    vi.mocked(spawn).mockImplementationOnce(((command: string, args: string[], options: Parameters<typeof spawn>[2]) => {
      const substituted = [...args];
      substituted[substituted.indexOf('-e') + 1] = 'setInterval(() => {}, 1000)';
      child = actualSpawn(command, substituted, options);
      return child;
    }) as typeof spawn);
    const controller = new AbortController();
    const pending = processSubmissionImage(pngHeader, { signal: controller.signal });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'INVALID_REQUEST_BODY' });
    await once(child!, 'spawn');
    expect(child!.pid).toBeGreaterThan(0);
    controller.abort();
    await rejected;
    expect(child!.killed).toBe(true);
    expect(child!.signalCode).toBe('SIGKILL');
  });

  it('terminates timed-out native work instead of only racing its promise', async () => {
    vi.useFakeTimers();
    const child = fakeWorker();
    const pending = processSubmissionImage(pngHeader);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'LOCATION_IMAGE_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(12_000);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    await expect(processSubmissionImage(pngHeader)).rejects.toMatchObject({ code: 'LOCATION_BUSY' });
    child.emit('close', null, 'SIGKILL');
    await rejected;
  });

  it('kills excessive worker output and rejects an invalid output protocol', async () => {
    const child = fakeWorker();
    const pending = processSubmissionImage(pngHeader);
    const rejected = expect(pending).rejects.toMatchObject({ code: 'LOCATION_INVALID_ASSET' });
    child.stdout.emit('data', Buffer.alloc(1024 * 1024 + 1));
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    child.emit('close', null, 'SIGKILL'); await rejected;
    const malformed = fakeWorker();
    const invalid = processSubmissionImage(pngHeader);
    const invalidRejected = expect(invalid).rejects.toMatchObject({ code: 'LOCATION_INVALID_ASSET' });
    malformed.stdout.emit('data', Buffer.alloc(8)); malformed.emit('close', 0);
    await invalidRejected;
  });
});
