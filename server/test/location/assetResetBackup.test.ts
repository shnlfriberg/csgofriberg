import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withArchivedLocationAssets } from '../../src/location/maintenance/assetResetBackup';

const temporary: string[] = [];
afterEach(async () => { for (const directory of temporary.splice(0)) {
  if (path.dirname(path.resolve(directory)) !== path.resolve(os.tmpdir()) || !path.basename(directory).startsWith('submission-reset-')) throw new Error('Invalid temporary reset path');
  await fs.rm(directory, { recursive: true, force: true });
} });
async function fixture() {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'submission-reset-')); temporary.push(workspace);
  const publicDirectory = path.join(workspace, 'assets'), privateDirectory = path.join(workspace, 'assets.submissions'), backup = path.join(workspace, 'backup');
  await Promise.all([publicDirectory, privateDirectory, backup].map(directory => fs.mkdir(directory)));
  await fs.writeFile(path.join(publicDirectory, 'radar.webp'), 'retained radar');
  await fs.writeFile(path.join(publicDirectory, 'question.webp'), 'original published');
  await fs.writeFile(path.join(privateDirectory, 'pending.webp'), 'original private');
  return { workspace, publicDirectory, privateDirectory, backup };
}
describe('complete local asset reset backups', () => {
  it('archives both directories before reset and restores only requested radar files', async () => {
    const f = await fixture();
    const reset = vi.fn(async () => {
      expect(await fs.readFile(path.join(f.backup, 'submission-assets', 'pending.webp'), 'utf8')).toBe('original private');
      expect(await fs.readdir(f.privateDirectory)).toEqual([]);
    });
    await withArchivedLocationAssets(f.workspace, f.publicDirectory, f.privateDirectory, f.backup, ['radar.webp'], reset);
    expect(reset).toHaveBeenCalledOnce();
    expect(await fs.readdir(f.publicDirectory)).toEqual(['radar.webp']);
    expect(await fs.readFile(path.join(f.backup, 'assets', 'question.webp'), 'utf8')).toBe('original published');
  });
  it('restores both original asset directories if the database transaction fails', async () => {
    const f = await fixture();
    await expect(withArchivedLocationAssets(f.workspace, f.publicDirectory, f.privateDirectory, f.backup, ['radar.webp'], async () => {
      throw new Error('simulated database rollback');
    })).rejects.toThrow('simulated database rollback');
    expect(await fs.readFile(path.join(f.publicDirectory, 'question.webp'), 'utf8')).toBe('original published');
    expect(await fs.readFile(path.join(f.privateDirectory, 'pending.webp'), 'utf8')).toBe('original private');
  });
  it('rejects escaped targets before moving any user assets', async () => {
    const f = await fixture(), reset = vi.fn();
    await expect(withArchivedLocationAssets(f.workspace, f.publicDirectory, f.privateDirectory, path.join(f.workspace, '..', 'outside-backup'), [], reset)).rejects.toThrow('inside the workspace');
    expect(reset).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(f.privateDirectory, 'pending.webp'), 'utf8')).toBe('original private');
    expect(await fs.readFile(path.join(f.publicDirectory, 'question.webp'), 'utf8')).toBe('original published');
  });
});
