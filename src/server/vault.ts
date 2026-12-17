import path from 'node:path';
import { Db } from './db/database.js';
import { migrate } from './db/migrations.js';
import { ensureDir, sweepTempFiles } from './fs/atomic.js';
import { resolveInside, sanitizeFolderPath } from './fs/safe-path.js';
import type { FileStatus } from '../shared/schemas.js';

/** Everything the services need: the database and the vault directories. */
export interface Vault {
  readonly dataDir: string;
  readonly filesDir: string;
  readonly inboxDir: string;
  readonly libraryDir: string;
  readonly tmpDir: string;
  readonly trashDir: string;
  readonly exportsDir: string;
  readonly db: Db;
  close(): void;
}

export async function openVault(dataDir: string): Promise<Vault> {
  const root = path.resolve(dataDir);
  const filesDir = path.join(root, 'files');
  const inboxDir = path.join(filesDir, 'inbox');
  const libraryDir = path.join(filesDir, 'library');
  const tmpDir = path.join(root, 'tmp');
  const trashDir = path.join(root, 'trash');
  const exportsDir = path.join(root, 'exports');
  for (const dir of [inboxDir, libraryDir, tmpDir, trashDir, exportsDir]) await ensureDir(dir);

  const db = Db.open(path.join(root, 'vault.db'));
  try {
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  // Crash leftovers only; anything younger than an hour might be an upload in flight.
  await sweepTempFiles(tmpDir, 60 * 60 * 1000);

  return {
    dataDir: root,
    filesDir,
    inboxDir,
    libraryDir,
    tmpDir,
    trashDir,
    exportsDir,
    db,
    close: () => {
      db.close();
    },
  };
}

/** Directory that holds files with this status/folder. */
export function directoryFor(vault: Vault, status: FileStatus, folder: string): string {
  if (status === 'inbox') return vault.inboxDir;
  return resolveInside(vault.libraryDir, sanitizeFolderPath(folder));
}

export function filePathFor(vault: Vault, status: FileStatus, folder: string, name: string): string {
  return path.join(directoryFor(vault, status, folder), name);
}
