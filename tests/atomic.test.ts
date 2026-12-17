import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  atomicWriteFile,
  copyNoClobber,
  moveNoClobber,
  renameNoClobber,
  sweepTempFiles,
} from '../src/server/fs/atomic.js';
import { sha256File, sha256Hex } from '../src/server/fs/hash.js';

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-atomic-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const read = (...segments: string[]) => fs.readFile(path.join(dir, ...segments), 'utf8');
const list = (...segments: string[]) => fs.readdir(path.join(dir, ...segments));

describe('atomicWriteFile', () => {
  it('creates parent directories and writes the content', async () => {
    await atomicWriteFile(path.join(dir, 'a', 'b', 'f.txt'), 'hello');
    expect(await read('a', 'b', 'f.txt')).toBe('hello');
  });

  it('replaces existing content and leaves no temp files behind', async () => {
    await atomicWriteFile(path.join(dir, 'f.txt'), 'one');
    await atomicWriteFile(path.join(dir, 'f.txt'), 'two');
    expect(await read('f.txt')).toBe('two');
    expect(await list()).toEqual(['f.txt']);
  });

  it('cleans up its temp file when the final rename fails', async () => {
    await fs.mkdir(path.join(dir, 'target')); // rename file -> existing directory fails
    await expect(atomicWriteFile(path.join(dir, 'target'), 'x')).rejects.toThrow();
    expect(await list()).toEqual(['target']);
  });
});

describe('moveNoClobber', () => {
  it('moves a file and removes the source', async () => {
    await fs.writeFile(path.join(dir, 'src.txt'), 'data');
    const name = await moveNoClobber(path.join(dir, 'src.txt'), path.join(dir, 'dest'), 'src.txt');
    expect(name).toBe('src.txt');
    expect(await read('dest', 'src.txt')).toBe('data');
    expect(await list()).toEqual(['dest']);
  });

  it('NEVER overwrites an existing file: picks a numbered name instead', async () => {
    await fs.mkdir(path.join(dir, 'dest'));
    await fs.writeFile(path.join(dir, 'dest', 'a.txt'), 'ORIGINAL');
    await fs.writeFile(path.join(dir, 'a.txt'), 'NEW');
    const name = await moveNoClobber(path.join(dir, 'a.txt'), path.join(dir, 'dest'), 'a.txt');
    expect(name).toBe('a (1).txt');
    expect(await read('dest', 'a.txt')).toBe('ORIGINAL');
    expect(await read('dest', 'a (1).txt')).toBe('NEW');
  });

  it('keeps the source intact when the move fails', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'safe');
    await fs.writeFile(path.join(dir, 'not-a-dir'), 'x');
    await expect(
      moveNoClobber(path.join(dir, 'a.txt'), path.join(dir, 'not-a-dir', 'sub'), 'a.txt'),
    ).rejects.toThrow();
    expect(await read('a.txt')).toBe('safe');
  });

  it('fails (and keeps the source) when the source does not exist', async () => {
    await expect(moveNoClobber(path.join(dir, 'ghost'), path.join(dir, 'd'), 'ghost')).rejects.toThrow();
  });
});

describe('copyNoClobber / renameNoClobber', () => {
  it('copies without touching the source and avoids clobbering', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'A');
    await fs.mkdir(path.join(dir, 'out'));
    await fs.writeFile(path.join(dir, 'out', 'a.txt'), 'EXISTING');
    const name = await copyNoClobber(path.join(dir, 'a.txt'), path.join(dir, 'out'), 'a.txt');
    expect(name).toBe('a (1).txt');
    expect(await read('a.txt')).toBe('A');
    expect(await read('out', 'a.txt')).toBe('EXISTING');
    expect(await read('out', 'a (1).txt')).toBe('A');
    expect((await list('out')).filter((n) => n.startsWith('.pc-tmp-'))).toEqual([]);
  });

  it('a copy is independent from the original (no shared hard link)', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'A');
    await copyNoClobber(path.join(dir, 'a.txt'), path.join(dir, 'out'), 'copy.txt');
    await fs.writeFile(path.join(dir, 'out', 'copy.txt'), 'CHANGED');
    expect(await read('a.txt')).toBe('A');
  });

  it('renames in place and refuses to overwrite a sibling', async () => {
    await fs.writeFile(path.join(dir, 'a.txt'), 'A');
    await fs.writeFile(path.join(dir, 'b.txt'), 'B');
    const name = await renameNoClobber(path.join(dir, 'a.txt'), 'b.txt');
    expect(name).toBe('b (1).txt');
    expect(await read('b.txt')).toBe('B');
    expect(await read('b (1).txt')).toBe('A');
  });
});

describe('hashing and temp sweeping', () => {
  it('sha256File matches sha256Hex', async () => {
    await fs.writeFile(path.join(dir, 'h.txt'), 'abc');
    expect(await sha256File(path.join(dir, 'h.txt'))).toBe(sha256Hex('abc'));
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('sweeps only old .pc-tmp files', async () => {
    const old = path.join(dir, '.pc-tmp-old');
    await fs.writeFile(old, 'x');
    await fs.writeFile(path.join(dir, '.pc-tmp-new'), 'x');
    await fs.writeFile(path.join(dir, 'keep.txt'), 'x');
    const past = new Date(Date.now() - 3 * 3600_000);
    await fs.utimes(old, past, past);
    expect(await sweepTempFiles(dir, 3600_000)).toBe(1);
    expect((await list()).sort()).toEqual(['.pc-tmp-new', 'keep.txt']);
    expect(await sweepTempFiles(path.join(dir, 'missing'), 1)).toBe(0);
  });
});
