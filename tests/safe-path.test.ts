import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '../src/server/errors.js';
import {
  findFreeName,
  isUnsafeArchivePath,
  resolveInside,
  resolveInsideReal,
  sanitizeFilename,
  sanitizeFolderPath,
  splitName,
  withCounter,
} from '../src/server/fs/safe-path.js';

describe('sanitizeFilename', () => {
  it('keeps ordinary names untouched', () => {
    expect(sanitizeFilename('my-app v2.zip')).toBe('my-app v2.zip');
  });

  it('strips directory components and traversal', () => {
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('C:\\Windows\\evil.exe')).toBe('evil.exe');
    expect(sanitizeFilename('a/b/../c.sh')).toBe('c.sh');
  });

  it('removes control characters, illegal characters and leading dots', () => {
    expect(sanitizeFilename('bad\u0000na<me>?.txt')).toBe('bad_na_me__.txt');
    expect(sanitizeFilename('...hidden')).toBe('hidden');
    expect(sanitizeFilename('trailing. . ')).toBe('trailing');
  });

  it('removes bidi override characters used for extension spoofing', () => {
    expect(sanitizeFilename('invoice\u202Egpj.exe')).not.toMatch(/\u202e/);
  });

  it('never returns an empty string or dot names', () => {
    expect(sanitizeFilename('')).toBe('file');
    expect(sanitizeFilename('..')).toBe('file');
    expect(sanitizeFilename('.')).toBe('file');
    expect(sanitizeFilename('///')).toBe('file');
    expect(sanitizeFilename('   ', 'fallback')).toBe('fallback');
  });

  it('neutralises Windows reserved device names', () => {
    expect(sanitizeFilename('CON.txt')).toBe('_CON.txt');
    expect(sanitizeFilename('nul')).toBe('_nul');
  });

  it('limits length to 200 bytes while preserving the extension', () => {
    const result = sanitizeFilename(`${'a'.repeat(400)}.zip`);
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(200);
    expect(result.endsWith('.zip')).toBe(true);
    const multibyte = sanitizeFilename(`${'é'.repeat(300)}.py`);
    expect(Buffer.byteLength(multibyte)).toBeLessThanOrEqual(200);
    expect(multibyte.endsWith('.py')).toBe(true);
  });
});

describe('sanitizeFolderPath', () => {
  it('treats empty and "/" as the library root', () => {
    expect(sanitizeFolderPath('')).toBe('');
    expect(sanitizeFolderPath('/')).toBe('');
    expect(sanitizeFolderPath('.')).toBe('');
  });

  it('accepts leading slashes and backslashes as root-relative', () => {
    expect(sanitizeFolderPath('/Web-Apps')).toBe('Web-Apps');
    expect(sanitizeFolderPath('Scripts\\Python')).toBe('Scripts/Python');
    expect(sanitizeFolderPath('a//b/./c')).toBe('a/b/c');
  });

  it('rejects traversal instead of silently rewriting it', () => {
    for (const bad of ['..', '../x', 'a/../../b', 'a\\..\\b', '/../etc']) {
      expect(() => sanitizeFolderPath(bad), bad).toThrow(AppError);
    }
  });

  it('rejects drive letters, null bytes and excessive depth', () => {
    expect(() => sanitizeFolderPath('C:\\Users')).toThrow(AppError);
    expect(() => sanitizeFolderPath('a\u0000b')).toThrow(AppError);
    expect(() => sanitizeFolderPath('a/b/c/d/e/f/g')).toThrow(AppError);
  });

  it('sanitises each segment', () => {
    expect(sanitizeFolderPath('My:Folder/ok')).toBe('My_Folder/ok');
  });
});

describe('resolveInside / resolveInsideReal', () => {
  let root: string;
  let outside: string;

  beforeEach(async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-safe-'));
    root = path.join(base, 'root');
    outside = path.join(base, 'outside');
    await fs.mkdir(root);
    await fs.mkdir(outside);
  });

  afterEach(async () => {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  });

  it('allows paths inside the root', () => {
    expect(resolveInside(root, 'a', 'b.txt')).toBe(path.join(root, 'a', 'b.txt'));
    expect(resolveInside(root)).toBe(root);
  });

  it('blocks traversal and sibling-prefix tricks', () => {
    expect(() => resolveInside(root, '..', 'outside')).toThrow(AppError);
    expect(() => resolveInside(root, '/etc/passwd')).toThrow(AppError);
    // "root-evil" starts with "root" but is NOT inside it.
    expect(() => resolveInside(root, '..', 'root-evil', 'x')).toThrow(AppError);
  });

  it('blocks writes that would follow a symlink out of the root', async () => {
    await fs.symlink(outside, path.join(root, 'link'));
    await expect(resolveInsideReal(root, 'link', 'new.txt')).rejects.toThrow(AppError);
  });

  it('accepts not-yet-existing paths inside the root', async () => {
    await expect(resolveInsideReal(root, 'new', 'deep', 'file.txt')).resolves.toBe(
      path.join(root, 'new', 'deep', 'file.txt'),
    );
  });
});

describe('archive path checks', () => {
  it('flags zip-slip style entries', () => {
    expect(isUnsafeArchivePath('../evil.sh')).toBe(true);
    expect(isUnsafeArchivePath('a/../../evil.sh')).toBe(true);
    expect(isUnsafeArchivePath('/etc/passwd')).toBe(true);
    expect(isUnsafeArchivePath('C:\\evil.exe')).toBe(true);
    expect(isUnsafeArchivePath('a\\..\\b')).toBe(true);
  });

  it('accepts normal entries', () => {
    expect(isUnsafeArchivePath('src/index.ts')).toBe(false);
    expect(isUnsafeArchivePath('my..file.txt')).toBe(false);
  });
});

describe('name helpers', () => {
  it('splitName lower-cases extensions and handles dotfiles', () => {
    expect(splitName('App.ZIP')).toEqual({ stem: 'App', ext: 'zip' });
    expect(splitName('.gitignore')).toEqual({ stem: '.gitignore', ext: '' });
    expect(splitName('noext')).toEqual({ stem: 'noext', ext: '' });
    expect(splitName('trailing.')).toEqual({ stem: 'trailing.', ext: '' });
  });

  it('withCounter inserts before the extension', () => {
    expect(withCounter('a.zip', 0)).toBe('a.zip');
    expect(withCounter('a.zip', 2)).toBe('a (2).zip');
    expect(withCounter('README', 1)).toBe('README (1)');
  });

  it('findFreeName skips taken names', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-free-'));
    try {
      await fs.writeFile(path.join(dir, 'a.txt'), 'x');
      await fs.writeFile(path.join(dir, 'a (1).txt'), 'x');
      expect(await findFreeName(dir, 'a.txt')).toBe('a (2).txt');
      expect(await findFreeName(dir, 'b.txt')).toBe('b.txt');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
