import fs from 'node:fs/promises';
import path from 'node:path';
import { badRequest } from '../errors.js';

const MAX_NAME_BYTES = 200;
const MAX_FOLDER_DEPTH = 6;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
// Control chars, Windows-illegal chars and bidi-override characters.
// eslint-disable-next-line no-control-regex
const ILLEGAL_CHARS = /[\u0000-\u001f\u007f<>:"|?*\u202a-\u202e\u2066-\u2069]/g;

export interface NameParts {
  stem: string;
  /** Lower-cased extension without the dot ('' when there is none). */
  ext: string;
}

export function splitName(name: string): NameParts {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return { stem: name, ext: '' };
  return { stem: name.slice(0, dot), ext: name.slice(dot + 1).toLowerCase() };
}

function truncateToBytes(text: string, maxBytes: number): string {
  let out = '';
  for (const char of text) {
    if (Buffer.byteLength(out + char) > maxBytes) break;
    out += char;
  }
  return out;
}

/**
 * Turns arbitrary user/archive-supplied text into a safe single path segment.
 * Never returns '', '.', '..', a name containing a separator, or a reserved
 * Windows device name.
 */
export function sanitizeFilename(input: string, fallback = 'file'): string {
  // Only keep the last path component so "a/b/../evil.sh" becomes "evil.sh".
  let name = (input.normalize('NFKC').split(/[\\/]/).pop() ?? '')
    .replace(ILLEGAL_CHARS, '_')
    .replace(/\s+/g, ' ')
    .trim();
  name = name.replace(/^\.+/, '').replace(/[. ]+$/, '').trim();
  if (name === '') return fallback;

  const dot = name.lastIndexOf('.');
  let stem = dot > 0 ? name.slice(0, dot) : name;
  let ext = dot > 0 ? name.slice(dot) : '';
  if (WINDOWS_RESERVED.test(stem)) stem = `_${stem}`;
  if (Buffer.byteLength(ext) > 30) ext = truncateToBytes(ext, 30);
  stem = truncateToBytes(stem, MAX_NAME_BYTES - Buffer.byteLength(ext));
  stem = stem.replace(/[. ]+$/, '');
  return `${stem === '' ? fallback : stem}${ext}`;
}

/**
 * Normalises a user-supplied library folder ("/Web-Apps", "Scripts\\Python").
 * '' means the library root. Throws on traversal attempts instead of silently
 * rewriting them, so a malicious value can never land somewhere unexpected.
 */
export function sanitizeFolderPath(input: string): string {
  if (input.includes('\u0000')) throw badRequest('Folder contains a null byte', 'invalid_folder');
  const normalised = input.normalize('NFKC').replace(/\\/g, '/').trim();
  if (/^[A-Za-z]:/.test(normalised)) {
    throw badRequest('Drive-letter paths are not allowed', 'invalid_folder');
  }
  const rawSegments = normalised.split('/').filter((s) => s.trim() !== '' && s.trim() !== '.');
  if (rawSegments.some((s) => s.trim() === '..')) {
    throw badRequest('Folder may not contain ".."', 'path_traversal');
  }
  if (rawSegments.length > MAX_FOLDER_DEPTH) {
    throw badRequest(`Folder is nested too deeply (max ${MAX_FOLDER_DEPTH})`, 'invalid_folder');
  }
  return rawSegments.map((s) => sanitizeFilename(s, '_')).join('/');
}

export function isInside(root: string, target: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Joins segments under `root`, throwing if the result escapes it. */
export function resolveInside(root: string, ...segments: string[]): string {
  const resolved = path.resolve(root, ...segments);
  if (!isInside(root, resolved)) {
    throw badRequest('Path escapes its allowed directory', 'path_traversal');
  }
  return resolved;
}

/**
 * Like resolveInside, but also follows symlinks on the deepest existing
 * ancestor so a planted symlink cannot redirect a write outside `root`.
 */
export async function resolveInsideReal(root: string, ...segments: string[]): Promise<string> {
  const resolved = resolveInside(root, ...segments);
  const realRoot = await fs.realpath(root);
  let probe = resolved;
  for (;;) {
    try {
      const realProbe = await fs.realpath(probe);
      if (!isInside(realRoot, realProbe)) {
        throw badRequest('Path escapes its allowed directory via a symlink', 'path_traversal');
      }
      return resolved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(probe);
      if (parent === probe) return resolved;
      probe = parent;
    }
  }
}

/** Zip-slip check for an entry path inside an archive. */
export function isUnsafeArchivePath(entryPath: string): boolean {
  const normalised = entryPath.replace(/\\/g, '/');
  if (normalised.startsWith('/') || /^[A-Za-z]:/.test(normalised)) return true;
  if (normalised.includes('\u0000')) return true;
  return normalised.split('/').some((segment) => segment === '..');
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/** "report.pdf" + 2 -> "report (2).pdf" */
export function withCounter(name: string, counter: number): string {
  if (counter <= 0) return name;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return `${name} (${counter})`;
  return `${name.slice(0, dot)} (${counter})${name.slice(dot)}`;
}

/** Predicts the first free file name in `dir` without touching the disk state. */
export async function findFreeName(dir: string, desired: string): Promise<string> {
  for (let counter = 0; counter < 10_000; counter += 1) {
    const candidate = withCounter(desired, counter);
    if (!(await pathExists(path.join(dir, candidate)))) return candidate;
  }
  throw badRequest('Could not find a free file name', 'name_exhausted');
}
