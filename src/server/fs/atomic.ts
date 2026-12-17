import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AppError, isNodeError } from '../errors.js';
import { pathExists, withCounter } from './safe-path.js';

const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'ENOSYS', 'EMLINK', 'EOPNOTSUPP', 'EACCES']);

async function fsyncFile(filePath: string): Promise<void> {
  const handle = await fs.open(filePath, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

/**
 * Writes via a temp file in the same directory, fsyncs, then renames.
 * Readers see either the old or the new content — never a partial file.
 */
export async function atomicWriteFile(dest: string, data: string | Uint8Array): Promise<void> {
  const dir = path.dirname(dest);
  await ensureDir(dir);
  const tmp = path.join(dir, `.pc-tmp-${randomUUID()}`);
  try {
    const handle = await fs.open(tmp, 'wx', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, dest);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

/** Copies `src` to `dest` through a temp file; `dest` never exists half-written. */
async function stageCopy(src: string, destDir: string): Promise<string> {
  await ensureDir(destDir);
  const tmp = path.join(destDir, `.pc-tmp-${randomUUID()}`);
  try {
    await fs.copyFile(src, tmp, fsConstants.COPYFILE_EXCL);
    await fsyncFile(tmp);
    return tmp;
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

/**
 * Publishes `stagedPath` (which MUST be on the same filesystem as destDir)
 * as destDir/<name> WITHOUT overwriting anything. On a name clash the next
 * free "name (n).ext" is used. `stagedPath` is consumed on success.
 * Returns the final file name.
 */
async function commitStaged(stagedPath: string, destDir: string, desiredName: string): Promise<string> {
  for (let counter = 0; counter < 10_000; counter += 1) {
    const candidate = withCounter(desiredName, counter);
    const dest = path.join(destDir, candidate);
    try {
      // link() fails with EEXIST instead of overwriting: an atomic no-clobber publish.
      await fs.link(stagedPath, dest);
    } catch (error) {
      if (!isNodeError(error)) throw error;
      if (error.code === 'EEXIST') continue;
      if (LINK_UNSUPPORTED.has(error.code ?? '')) {
        // Filesystem without hard links (FAT/exFAT, some network shares).
        if (await pathExists(dest)) continue;
        await fs.rename(stagedPath, dest);
        return candidate;
      }
      throw error;
    }
    try {
      await fs.unlink(stagedPath);
    } catch (error) {
      await fs.rm(dest, { force: true }); // do not leave two copies behind
      throw error;
    }
    return candidate;
  }
  throw new AppError(409, 'name_exhausted', 'Could not find a free file name');
}

/**
 * Moves a file into `destDir` safely: never overwrites, survives cross-device
 * moves, and the source is only removed after the destination is complete.
 */
export async function moveNoClobber(src: string, destDir: string, desiredName: string): Promise<string> {
  await ensureDir(destDir);
  try {
    return await commitStaged(src, destDir, desiredName);
  } catch (error) {
    if (!isNodeError(error) || error.code !== 'EXDEV') throw error;
  }
  // Cross-device: copy fully, publish, then remove the source.
  const staged = await stageCopy(src, destDir);
  let finalName: string;
  try {
    finalName = await commitStaged(staged, destDir, desiredName);
  } catch (error) {
    await fs.rm(staged, { force: true });
    throw error;
  }
  await fs.unlink(src);
  return finalName;
}

/** Copies a file into `destDir` without overwriting. Returns the final name. */
export async function copyNoClobber(src: string, destDir: string, desiredName: string): Promise<string> {
  const staged = await stageCopy(src, destDir);
  try {
    return await commitStaged(staged, destDir, desiredName);
  } catch (error) {
    await fs.rm(staged, { force: true });
    throw error;
  }
}

/** Renames in place without overwriting an existing sibling. Returns the final name. */
export async function renameNoClobber(filePath: string, newName: string): Promise<string> {
  return moveNoClobber(filePath, path.dirname(filePath), newName);
}

/** Removes stale `.pc-tmp-*` files left behind by a crash. */
export async function sweepTempFiles(dir: string, olderThanMs: number): Promise<number> {
  let removed = 0;
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return 0;
    throw error;
  }
  const cutoff = Date.now() - olderThanMs;
  for (const entry of entries) {
    if (!entry.startsWith('.pc-tmp-')) continue;
    const full = path.join(dir, entry);
    const stat = await fs.stat(full).catch(() => null);
    if (stat?.isFile() && stat.mtimeMs <= cutoff) {
      await fs.rm(full, { force: true });
      removed += 1;
    }
  }
  return removed;
}
