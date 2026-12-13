import path from 'path';
import { existsSync } from 'fs';
import fs from 'fs/promises';
import { randomUUID, createHash } from 'crypto';
import { config } from '../../../server/src/config';
import { projectRoot } from '../../../server/src/paths';
import { HttpError } from '../../../server/src/middleware/common';
import { processLocationImage, type AssetPurpose } from './imageProcessing';
import { withKeyLock } from './lock';
import { assertStorageRoom, chargeImageInput, recordDirectoryBytesDelta, storageLimits } from './storageQuota';

export const assetDirectory = config.storage.locationAssetDir;
export function assetPath(url: string): string {
  if (
    /^\/location-radars\/de_[a-z0-9]+_(?:main|upper|lower)\.webp$/.test(url)
  ) {
    const client = path.join(projectRoot, 'client');
    const built = path.join(client, 'dist/location-radars', path.basename(url));
    return existsSync(built)
      ? built
      : path.join(client, 'public/location-radars', path.basename(url));
  }
  if (!/^\/location-assets\/[a-f0-9-]{36}(?:-thumb)?\.webp$/.test(url))
    throw new HttpError(400, 'LOCATION_INVALID_ASSET');
  return path.join(assetDirectory, path.basename(url));
}
export async function verifyAsset(url: string): Promise<string> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(assetPath(url));
  } catch {
    throw new HttpError(400, 'LOCATION_INVALID_ASSET');
  }
  return createHash('sha256').update(bytes).digest('hex');
}
export async function uploadAsset(
  input: Buffer,
  purpose: AssetPurpose = 'question',
  owner?: string
) {
  const id = randomUUID();
  const created: string[] = [];
  try {
    if (owner && Buffer.isBuffer(input) && input.length) await chargeImageInput(owner, input.length);
    const { full, thumbnail, width, height } = await processLocationImage(
      input,
      purpose
    );
    await withKeyLock('location:asset-storage', async () => {
      await assertStorageRoom(assetDirectory, full.length + thumbnail.length, storageLimits.assets);
      const fullPath = path.join(assetDirectory, `${id}.webp`);
      const thumbPath = path.join(assetDirectory, `${id}-thumb.webp`);
      await fs.writeFile(fullPath, full, { flag: 'wx' });
      created.push(fullPath);
      await fs.writeFile(thumbPath, thumbnail, { flag: 'wx' });
      created.push(thumbPath);
      recordDirectoryBytesDelta(assetDirectory, full.length + thumbnail.length);
    });
    return {
      url: `/location-assets/${id}.webp`,
      thumbnailUrl: `/location-assets/${id}-thumb.webp`,
      hash: createHash('sha256').update(full).digest('hex'),
      width,
      height,
    };
  } catch (error) {
    await Promise.allSettled(created.map((filename) => fs.unlink(filename)));
    if (error instanceof HttpError) throw error;
    if (error instanceof Error && error.message === 'REDIS_UNAVAILABLE') throw error;
    if (error instanceof Error && error.message === 'RESOURCE_BUSY') throw new HttpError(429, 'LOCATION_BUSY');
    if (
      error instanceof Error &&
      error.message === 'LOCATION_CAPTURE_TOO_SMALL'
    )
      throw new HttpError(400, error.message);
    throw new HttpError(400, 'LOCATION_INVALID_ASSET');
  }
}
