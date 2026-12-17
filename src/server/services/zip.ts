import yauzl from 'yauzl';
import type { InspectStatus, ZipEntry } from '../../shared/schemas.js';
import { errorMessage, isNodeError } from '../errors.js';
import { isUnsafeArchivePath } from '../fs/safe-path.js';

/** Upper bound of entries we list/store for one archive (the true count is still reported). */
export const MAX_LISTED_ENTRIES = 50_000;

export interface ZipInspection {
  status: Extract<InspectStatus, 'ok' | 'corrupt' | 'unreadable'>;
  error: string | null;
  entries: ZipEntry[];
  /** Real number of entries according to the archive's central directory. */
  entryCount: number;
  /** True when the listing was cut at MAX_LISTED_ENTRIES. */
  truncated: boolean;
  unsafeCount: number;
}

const OS_LEVEL_ERRORS = new Set(['ENOENT', 'EACCES', 'EPERM', 'EBUSY', 'EISDIR', 'EMFILE', 'ENFILE', 'ETXTBSY', 'EAGAIN']);

const failure = (status: 'corrupt' | 'unreadable', error: string): ZipInspection => ({
  status,
  error,
  entries: [],
  entryCount: 0,
  truncated: false,
  unsafeCount: 0,
});

function classify(error: unknown): ZipInspection {
  if (isNodeError(error) && OS_LEVEL_ERRORS.has(error.code ?? '')) {
    const hint =
      error.code === 'EBUSY' || error.code === 'ETXTBSY'
        ? 'File is locked by another program'
        : error.code === 'EACCES' || error.code === 'EPERM'
          ? 'Permission denied'
          : 'File could not be read';
    return failure('unreadable', `${hint} (${error.code ?? 'unknown'})`);
  }
  return failure('corrupt', `Not a valid zip archive: ${errorMessage(error)}`);
}

function decodeName(raw: unknown): string {
  if (Buffer.isBuffer(raw)) return raw.toString('utf8');
  return typeof raw === 'string' ? raw : '';
}

/**
 * Reads ONLY the zip's central directory. Nothing is extracted, nothing is
 * written, and a corrupt, truncated, locked or non-zip file produces a
 * descriptive result instead of an exception.
 */
export function inspectZip(filePath: string): Promise<ZipInspection> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: ZipInspection): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    try {
      yauzl.open(
        filePath,
        // decodeStrings:false so we can LIST (and flag) zip-slip names that yauzl would otherwise reject.
        { lazyEntries: true, autoClose: true, decodeStrings: false, validateEntrySizes: true },
        (openError, zipfile) => {
          if (openError) {
            finish(classify(openError));
            return;
          }
          const entries: ZipEntry[] = [];
          let unsafeCount = 0;
          let truncated = false;

          zipfile.on('error', (error: unknown) => {
            finish(classify(error));
          });
          zipfile.on('end', () => {
            finish({
              status: 'ok',
              error: null,
              entries,
              entryCount: zipfile.entryCount,
              truncated,
              unsafeCount,
            });
          });
          zipfile.on('entry', (entry: yauzl.Entry) => {
            const rawName: unknown = entry.fileName;
            const entryPath = decodeName(rawName);
            const unsafe = isUnsafeArchivePath(entryPath);
            if (unsafe) unsafeCount += 1;
            if (entries.length < MAX_LISTED_ENTRIES) {
              entries.push({
                path: entryPath,
                size: entry.uncompressedSize,
                compressedSize: entry.compressedSize,
                isDirectory: entryPath.endsWith('/'),
                unsafe,
              });
              zipfile.readEntry();
            } else {
              truncated = true;
              finish({
                status: 'ok',
                error: null,
                entries,
                entryCount: zipfile.entryCount,
                truncated,
                unsafeCount,
              });
              zipfile.close();
            }
          });
          zipfile.readEntry();
        },
      );
    } catch (error) {
      finish(classify(error));
    }
  });
}
