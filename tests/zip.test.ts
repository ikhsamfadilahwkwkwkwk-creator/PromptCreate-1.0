import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectProjectTypes } from '../src/server/services/project-detect.js';
import { inspectZip, MAX_LISTED_ENTRIES } from '../src/server/services/zip.js';
import { makeZip, writeTempFile } from './helpers/vault.js';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pc-zip-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('inspectZip', () => {
  it('lists entries without extracting anything', async () => {
    const zip = await writeTempFile(
      dir,
      'app.zip',
      makeZip({ 'app/package.json': '{"name":"x"}', 'app/src/index.ts': 'export {}', 'app/README.md': '# hi' }),
    );
    const before = await fs.readdir(dir);
    const result = await inspectZip(zip);
    expect(result.status).toBe('ok');
    expect(result.error).toBeNull();
    expect(result.entryCount).toBe(3);
    expect(result.entries.map((e) => e.path).sort()).toEqual([
      'app/README.md',
      'app/package.json',
      'app/src/index.ts',
    ]);
    expect(result.entries.find((e) => e.path === 'app/package.json')?.size).toBe(12);
    expect(result.unsafeCount).toBe(0);
    expect(await fs.readdir(dir)).toEqual(before); // nothing was extracted or written
  });

  it('flags (but still lists) zip-slip entries instead of failing', async () => {
    const zip = await writeTempFile(dir, 'evil.zip', makeZip({ '../../evil.sh': 'rm -rf /', 'ok.txt': 'fine' }));
    const result = await inspectZip(zip);
    expect(result.status).toBe('ok');
    expect(result.unsafeCount).toBe(1);
    expect(result.entries.find((e) => e.path === '../../evil.sh')?.unsafe).toBe(true);
    expect(result.entries.find((e) => e.path === 'ok.txt')?.unsafe).toBe(false);
  });

  it('marks directories', async () => {
    const zip = await writeTempFile(dir, 'd.zip', makeZip({ 'folder/': new Uint8Array(0), 'folder/a.txt': 'a' }));
    const result = await inspectZip(zip);
    expect(result.entries.find((e) => e.path === 'folder/')?.isDirectory).toBe(true);
    expect(result.entries.find((e) => e.path === 'folder/a.txt')?.isDirectory).toBe(false);
  });

  it('handles an empty (but valid) archive', async () => {
    const zip = await writeTempFile(dir, 'empty.zip', makeZip({}));
    const result = await inspectZip(zip);
    expect(result).toMatchObject({ status: 'ok', entryCount: 0, entries: [] });
  });

  it('reports a truncated archive as corrupt, without throwing', async () => {
    const full = makeZip({ 'a.txt': 'x'.repeat(5000), 'b.txt': 'y'.repeat(5000) });
    const zip = await writeTempFile(dir, 'cut.zip', full.subarray(0, Math.floor(full.length / 2)));
    const result = await inspectZip(zip);
    expect(result.status).toBe('corrupt');
    expect(result.error).toMatch(/not a valid zip/i);
    expect(result.entries).toEqual([]);
  });

  it('reports non-zip data, garbage and empty files as corrupt', async () => {
    for (const [name, data] of [
      ['text.zip', 'this is not a zip file at all, just text'],
      ['rand.zip', Buffer.from(Array.from({ length: 300 }, (_, i) => (i * 37) % 256))],
      ['zero.zip', ''],
    ] as const) {
      const result = await inspectZip(await writeTempFile(dir, name, data));
      expect(result.status, name).toBe('corrupt');
    }
  });

  it('reports a corrupted central directory as corrupt', async () => {
    const bytes = Buffer.from(makeZip({ 'a.txt': 'hello world' }));
    const cd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    bytes.fill(0xff, cd, cd + 20);
    const result = await inspectZip(await writeTempFile(dir, 'bad-cd.zip', bytes));
    expect(result.status).toBe('corrupt');
  });

  it('reports a missing file as unreadable (not corrupt)', async () => {
    const result = await inspectZip(path.join(dir, 'ghost.zip'));
    expect(result.status).toBe('unreadable');
    expect(result.error).toMatch(/ENOENT/);
  });

  it('caps very large listings but still reports the true entry count', async () => {
    const entries: Record<string, string> = {};
    for (let i = 0; i < MAX_LISTED_ENTRIES + 5; i += 1) entries[`f${i}.txt`] = '';
    const zip = await writeTempFile(dir, 'big.zip', makeZip(entries));
    const result = await inspectZip(zip);
    expect(result.status).toBe('ok');
    expect(result.truncated).toBe(true);
    expect(result.entries).toHaveLength(MAX_LISTED_ENTRIES);
    expect(result.entryCount).toBe(MAX_LISTED_ENTRIES + 5);
  });
});

describe('detectProjectTypes', () => {
  const types = (paths: string[]) => detectProjectTypes(paths).map((h) => h.type);

  it('detects common project markers at the archive root', () => {
    expect(types(['package.json', 'src/a.ts'])).toEqual(['Node.js']);
    expect(types(['requirements.txt'])).toEqual(['Python']);
    expect(types(['index.html', 'style.css'])).toEqual(['Web']);
    expect(types(['Cargo.toml'])).toEqual(['Rust']);
    expect(types(['go.mod'])).toEqual(['Go']);
    expect(types(['MyApp.csproj'])).toEqual(['.NET']);
    expect(types(['Dockerfile'])).toEqual(['Docker']);
  });

  it('looks inside a single wrapper folder (typical zip layout)', () => {
    const hits = detectProjectTypes(['my-app/', 'my-app/package.json', 'my-app/index.html']);
    expect(hits).toEqual([
      { type: 'Node.js', marker: 'my-app/package.json' },
      { type: 'Web', marker: 'my-app/index.html' },
    ]);
  });

  it('ignores deeply nested / vendored markers', () => {
    expect(types(['app/node_modules/left-pad/package.json', 'a/b/c/index.html'])).toEqual([]);
  });

  it('is case-insensitive and reports each type once, preferring the shallowest marker', () => {
    const hits = detectProjectTypes(['sub/requirements.txt', 'PACKAGE.JSON', 'pyproject.toml']);
    expect(hits.map((h) => h.type)).toEqual(['Node.js', 'Python']);
    expect(hits.find((h) => h.type === 'Python')?.marker).toBe('pyproject.toml');
  });

  it('skips macOS metadata, directories and unsafe paths', () => {
    expect(types(['__MACOSX/package.json', '._package.json', '../package.json', '/index.html', 'src/'])).toEqual([]);
  });

  it('returns an empty list for unrecognised content', () => {
    expect(types(['notes.txt', 'image.png'])).toEqual([]);
    expect(types([])).toEqual([]);
  });
});
