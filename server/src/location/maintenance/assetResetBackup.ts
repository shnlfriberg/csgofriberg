import fs from 'node:fs/promises';
import path from 'node:path';

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return Boolean(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * Archive the public and private asset directories as one reset operation.
 * The caller must already have a consistent DB backup and stopped writers.
 * Every rename target is checked before any move; failures restore both originals.
 */
export async function withArchivedLocationAssets(
  workspace: string,
  publicDirectory: string,
  privateDirectory: string,
  backup: string,
  retained: string[],
  resetDatabase: () => Promise<void>,
): Promise<void> {
  const root = await fs.realpath(workspace);
  const directories = [
    { source: path.resolve(publicDirectory), archive: path.resolve(backup, 'assets'), failed: path.resolve(backup, 'failed-restored-assets'), moved: false, exists: false },
    { source: path.resolve(privateDirectory), archive: path.resolve(backup, 'submission-assets'), failed: path.resolve(backup, 'failed-restored-submission-assets'), moved: false, exists: false },
  ];
  for (const item of directories) {
    for (const target of [item.source, item.archive, item.failed]) {
      if (!inside(path.resolve(workspace), target)) throw new Error('LOCAL_RESET_ONLY: asset backup paths must stay inside the workspace.');
      const realParent = await fs.realpath(path.dirname(target));
      if (realParent !== root && !inside(root, realParent)) throw new Error('LOCAL_RESET_ONLY: linked asset parent escapes the workspace.');
    }
    const stats = await fs.lstat(item.source).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    });
    if (stats && (!stats.isDirectory() || stats.isSymbolicLink())) throw new Error('Refusing to move a linked or non-directory asset path.');
    item.exists = Boolean(stats);
    if (await fs.lstat(item.archive).catch(() => null)) throw new Error('Asset backup target already exists.');
  }
  for (const filename of retained) {
    if (path.basename(filename) !== filename || filename === '.' || filename === '..') throw new Error('Invalid retained radar filename.');
    const stat = await fs.lstat(path.join(publicDirectory, filename));
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Invalid retained radar asset.');
  }
  try {
    for (const item of directories) {
      if (item.exists) { await fs.rename(item.source, item.archive); item.moved = true; }
      await fs.mkdir(item.source, { recursive: true });
    }
    for (const filename of retained)
      await fs.copyFile(path.join(directories[0].archive, filename), path.join(publicDirectory, filename));
    await resetDatabase();
  } catch (error) {
    for (const item of [...directories].reverse()) {
      if (!item.moved) continue;
      if (await fs.lstat(item.source).catch(() => null)) await fs.rename(item.source, item.failed);
      await fs.rename(item.archive, item.source);
    }
    throw error;
  }
}
