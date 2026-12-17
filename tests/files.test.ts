import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AppError } from '../src/server/errors.js';
import { sha256Hex } from '../src/server/fs/hash.js';
import {
  deleteFile,
  findDuplicateGroups,
  getFile,
  getZipEntries,
  ingestPath,
  ingestStream,
  listFiles,
  listFolders,
  moveFile,
  reinspectFile,
  updateFile,
} from '../src/server/services/files.js';
import { search } from '../src/server/services/search.js';
import { createTestVault, makeZip, writeTempFile, type TestVault } from './helpers/vault.js';

let t: TestVault;
beforeEach(async () => {
  t = await createTestVault();
});
afterEach(async () => {
  await t.cleanup();
});

const MAX = 50 * 1024 * 1024;
const upload = (name: string, data: string | Uint8Array, maxBytes = MAX) =>
  ingestStream(t.vault, Readable.from([Buffer.from(data)]), { originalName: name, maxBytes });

const exists = (p: string) =>
  fs.access(p).then(
    () => true,
    () => false,
  );

describe('ingest', () => {
  it('stores a zip in the inbox, hashes it, lists it and detects the project type', async () => {
    const bytes = makeZip({ 'site/index.html': '<h1>hi</h1>', 'site/app.js': 'x', 'site/package.json': '{}' });
    const { file, duplicates } = await upload('My Site.zip', bytes);

    expect(duplicates).toEqual([]);
    expect(file).toMatchObject({
      name: 'My Site.zip',
      kind: 'zip',
      extension: 'zip',
      status: 'inbox',
      folder: '',
      size: bytes.length,
      sha256: sha256Hex(bytes),
      inspectStatus: 'ok',
      entryCount: 3,
      duplicateCount: 0,
    });
    expect(file.projectTypes.map((p) => p.type)).toEqual(['Node.js', 'Web']);
    expect(await fs.readFile(path.join(t.vault.inboxDir, 'My Site.zip'))).toEqual(Buffer.from(bytes));
    expect(getZipEntries(t.vault, file.id).map((e) => e.path).sort()).toEqual([
      'site/app.js',
      'site/index.html',
      'site/package.json',
    ]);
    // nothing extracted next to it, temp dir is clean
    expect(await fs.readdir(t.vault.inboxDir)).toEqual(['My Site.zip']);
    expect(await fs.readdir(t.vault.tmpDir)).toEqual([]);
  });

  it('stores loose scripts and detects marker files', async () => {
    const py = (await upload('tool.PY', 'print(1)')).file;
    expect(py).toMatchObject({ kind: 'script', extension: 'py', inspectStatus: 'not_applicable' });
    const pkg = (await upload('package.json', '{}')).file;
    expect(pkg.kind).toBe('other');
    expect(pkg.projectTypes.map((p) => p.type)).toEqual(['Node.js']);
  });

  it('accepts a CORRUPT zip gracefully: stored, flagged, never thrown', async () => {
    const full = makeZip({ 'a.txt': 'x'.repeat(4000) });
    const { file } = await upload('broken.zip', full.subarray(0, 50));
    expect(file).toMatchObject({ kind: 'zip', inspectStatus: 'corrupt', entryCount: 0 });
    expect(file.inspectError).toMatch(/not a valid zip/i);
    expect(getZipEntries(t.vault, file.id)).toEqual([]);
    expect(await exists(path.join(t.vault.inboxDir, 'broken.zip'))).toBe(true);
  });

  it('treats a file with zip magic but another extension as an archive', async () => {
    const { file } = await upload('bundle.dat', makeZip({ 'a.txt': 'a' }));
    expect(file).toMatchObject({ kind: 'zip', inspectStatus: 'ok' });
  });

  it('flags zip-slip entries but keeps the archive', async () => {
    const { file } = await upload('slip.zip', makeZip({ '../../evil.sh': 'x', 'ok.txt': 'y' }));
    expect(file.unsafeEntryCount).toBe(1);
    expect(getZipEntries(t.vault, file.id).find((e) => e.unsafe)?.path).toBe('../../evil.sh');
  });

  it('sanitises hostile file names and never writes outside the inbox', async () => {
    const { file } = await upload('../../../etc/evil.sh', '#!/bin/sh');
    expect(file.name).toBe('evil.sh');
    expect(await fs.readdir(t.vault.inboxDir)).toEqual(['evil.sh']);
    expect(await exists(path.join(t.dir, 'evil.sh'))).toBe(false);
    const dotted = (await upload('..', 'data')).file;
    expect(dotted.name).toBe('file');
  });

  it('rejects empty uploads and leaves no residue', async () => {
    await expect(upload('empty.txt', '')).rejects.toMatchObject({ code: 'empty_file' });
    expect(await fs.readdir(t.vault.inboxDir)).toEqual([]);
    expect(await fs.readdir(t.vault.tmpDir)).toEqual([]);
    expect(listFiles(t.vault)).toEqual([]);
  });

  it('enforces the size limit mid-stream and cleans up the partial file', async () => {
    const chunks = Readable.from([Buffer.alloc(600), Buffer.alloc(600)]);
    await expect(
      ingestStream(t.vault, chunks, { originalName: 'big.bin', maxBytes: 1000 }),
    ).rejects.toMatchObject({ status: 413 });
    expect(await fs.readdir(t.vault.inboxDir)).toEqual([]);
    expect(await fs.readdir(t.vault.tmpDir)).toEqual([]);
    expect(listFiles(t.vault)).toEqual([]);
  });

  it('cleans up when the incoming stream errors', async () => {
    const failing = new Readable({
      read() {
        this.destroy(new Error('connection reset'));
      },
    });
    await expect(ingestStream(t.vault, failing, { originalName: 'x.bin', maxBytes: MAX })).rejects.toThrow('connection reset');
    expect(await fs.readdir(t.vault.tmpDir)).toEqual([]);
    expect(listFiles(t.vault)).toEqual([]);
  });

  it('ingestPath copies a local file and leaves the original untouched', async () => {
    const src = await writeTempFile(t.dir, 'source/notes.md', '# notes');
    const { file } = await ingestPath(t.vault, src);
    expect(file.name).toBe('notes.md');
    expect(await fs.readFile(src, 'utf8')).toBe('# notes');
    expect(await fs.readFile(path.join(t.vault.inboxDir, 'notes.md'), 'utf8')).toBe('# notes');
  });

  it('indexes names and INTERNAL zip file lists for full-text search', async () => {
    const { file } = await upload('proj.zip', makeZip({ 'src/hyperdrive-engine.ts': 'x', 'docs/guide.md': 'y' }));
    expect(search(t.vault, { q: 'hyperdrive' }).map((h) => h.id)).toEqual([file.id]);
    expect(search(t.vault, { q: 'proj', kind: 'file' }).map((h) => h.id)).toEqual([file.id]);
  });
});

describe('SHA-256 duplicate detection', () => {
  it('flags identical content even under different names', async () => {
    const bytes = makeZip({ 'a.txt': 'same' });
    const first = await upload('one.zip', bytes);
    const second = await upload('two.zip', bytes);
    expect(first.duplicates).toEqual([]);
    expect(second.duplicates.map((d) => d.id)).toEqual([first.file.id]);
    expect(second.file.duplicateCount).toBe(1);
    expect(getFile(t.vault, first.file.id).duplicateCount).toBe(1);
  });

  it('does not flag different content', async () => {
    await upload('a.txt', 'aaa');
    const b = await upload('b.txt', 'aab');
    expect(b.duplicates).toEqual([]);
  });

  it('keeps BOTH files when a different file reuses a name (numbered, nothing overwritten)', async () => {
    const a = (await upload('same-name.txt', 'first')).file;
    const b = (await upload('same-name.txt', 'second')).file;
    expect(a.name).toBe('same-name.txt');
    expect(b.name).toBe('same-name (1).txt');
    expect(await fs.readFile(path.join(t.vault.inboxDir, 'same-name.txt'), 'utf8')).toBe('first');
    expect(await fs.readFile(path.join(t.vault.inboxDir, 'same-name (1).txt'), 'utf8')).toBe('second');
  });

  it('groups duplicates by hash, biggest first', async () => {
    await upload('x1.txt', 'x'.repeat(10));
    await upload('x2.txt', 'x'.repeat(10));
    await upload('y1.txt', 'y'.repeat(99));
    await upload('y2.txt', 'y'.repeat(99));
    await upload('y3.txt', 'y'.repeat(99));
    await upload('unique.txt', 'unique');
    const groups = findDuplicateGroups(t.vault);
    expect(groups.map((g) => g.files.length)).toEqual([3, 2]);
    expect(groups[0]?.size).toBe(99);
    expect(groups[0]?.files.map((f) => f.name)).toEqual(['y1.txt', 'y2.txt', 'y3.txt']);
  });
});

describe('rename, notes and tags', () => {
  it('renames on disk and in the database, updating the extension', async () => {
    const { file } = await upload('old.txt', 'data');
    const updated = await updateFile(t.vault, file.id, { name: 'new script.py', notes: 'hello', tags: ['a', 'B'] });
    expect(updated).toMatchObject({ name: 'new script.py', extension: 'py', notes: 'hello', tags: ['a', 'B'] });
    expect(await fs.readdir(t.vault.inboxDir)).toEqual(['new script.py']);
    expect(search(t.vault, { q: 'script' })).toHaveLength(1);
  });

  it('sanitises the requested name', async () => {
    const { file } = await upload('a.txt', 'data');
    const updated = await updateFile(t.vault, file.id, { name: '../../x/evil?.sh' });
    expect(updated.name).toBe('evil_.sh');
    expect(await fs.readdir(t.vault.inboxDir)).toEqual(['evil_.sh']);
  });

  it('refuses to rename onto an existing file (409) and changes nothing', async () => {
    const a = (await upload('a.txt', 'A')).file;
    await upload('b.txt', 'B');
    await expect(updateFile(t.vault, a.id, { name: 'B.TXT' })).rejects.toMatchObject({ status: 409, code: 'name_taken' });
    expect(getFile(t.vault, a.id).name).toBe('a.txt');
    expect((await fs.readdir(t.vault.inboxDir)).sort()).toEqual(['a.txt', 'b.txt']);
  });

  it('allows a case-only rename', async () => {
    const { file } = await upload('readme.md', 'x');
    expect((await updateFile(t.vault, file.id, { name: 'README.md' })).name).toBe('README.md');
    expect(await fs.readdir(t.vault.inboxDir)).toEqual(['README.md']);
  });

  it('still lets you edit notes/tags when the file vanished, but refuses to rename it', async () => {
    const { file } = await upload('gone.txt', 'x');
    await fs.rm(path.join(t.vault.inboxDir, 'gone.txt'));
    expect((await updateFile(t.vault, file.id, { notes: 'still editable' })).notes).toBe('still editable');
    await expect(updateFile(t.vault, file.id, { name: 'other.txt' })).rejects.toMatchObject({ code: 'file_missing' });
  });

  it('rejects an empty patch and unknown ids', async () => {
    const { file } = await upload('a.txt', 'x');
    await expect(updateFile(t.vault, file.id, {})).rejects.toThrow();
    await expect(updateFile(t.vault, 'nope', { notes: 'x' })).rejects.toBeInstanceOf(AppError);
  });

  it('rolls the disk rename back when the database update fails', async () => {
    const { file } = await upload('keep.txt', 'x');
    t.vault.db.exec(`CREATE TRIGGER block BEFORE UPDATE ON files BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    await expect(updateFile(t.vault, file.id, { name: 'changed.txt' })).rejects.toThrow('boom');
    expect(await fs.readdir(t.vault.inboxDir)).toEqual(['keep.txt']);
  });
});

describe('moving files', () => {
  it('moves an inbox file into a new library folder', async () => {
    const { file } = await upload('app.zip', makeZip({ 'index.html': 'x' }));
    const moved = await moveFile(t.vault, file.id, '/Web-Apps');
    expect(moved).toMatchObject({ status: 'filed', folder: 'Web-Apps', name: 'app.zip' });
    expect(await exists(path.join(t.vault.libraryDir, 'Web-Apps', 'app.zip'))).toBe(true);
    expect(await exists(path.join(t.vault.inboxDir, 'app.zip'))).toBe(false);
    expect(listFolders(t.vault)).toEqual([{ folder: 'Web-Apps', count: 1 }]);
    expect(listFiles(t.vault, { status: 'filed', folder: 'Web-Apps' })).toHaveLength(1);
    expect(listFiles(t.vault, { status: 'inbox' })).toHaveLength(0);
  });

  it('never overwrites a same-named file already in the destination', async () => {
    const a = (await upload('a.txt', 'FIRST')).file;
    await moveFile(t.vault, a.id, 'Docs');
    const b = (await upload('a.txt', 'SECOND')).file;
    const moved = await moveFile(t.vault, b.id, 'Docs');
    expect(moved.name).toBe('a (1).txt');
    expect(await fs.readFile(path.join(t.vault.libraryDir, 'Docs', 'a.txt'), 'utf8')).toBe('FIRST');
    expect(await fs.readFile(path.join(t.vault.libraryDir, 'Docs', 'a (1).txt'), 'utf8')).toBe('SECOND');
  });

  it('moving to the folder it is already in is a no-op', async () => {
    const { file } = await upload('a.txt', 'x');
    await moveFile(t.vault, file.id, 'Docs');
    const again = await moveFile(t.vault, file.id, '/Docs/');
    expect(again.name).toBe('a.txt');
    expect(await fs.readdir(path.join(t.vault.libraryDir, 'Docs'))).toEqual(['a.txt']);
  });

  it('blocks traversal and leaves the file where it was', async () => {
    const { file } = await upload('a.txt', 'x');
    for (const bad of ['..', '../escape', 'a/../../escape', 'C:\\Windows']) {
      await expect(moveFile(t.vault, file.id, bad), bad).rejects.toBeInstanceOf(AppError);
    }
    expect(getFile(t.vault, file.id).status).toBe('inbox');
    expect(await exists(path.join(t.vault.inboxDir, 'a.txt'))).toBe(true);
  });

  it('refuses a destination folder that is a symlink pointing outside the library', async () => {
    const outside = path.join(t.dir, 'outside');
    await fs.mkdir(outside);
    await fs.symlink(outside, path.join(t.vault.libraryDir, 'sneaky'));
    const { file } = await upload('a.txt', 'x');
    await expect(moveFile(t.vault, file.id, 'sneaky')).rejects.toMatchObject({ code: 'path_traversal' });
    expect(await fs.readdir(outside)).toEqual([]);
    expect(await exists(path.join(t.vault.inboxDir, 'a.txt'))).toBe(true);
  });

  it('reports a missing source file as a 409 and changes nothing', async () => {
    const { file } = await upload('a.txt', 'x');
    await fs.rm(path.join(t.vault.inboxDir, 'a.txt'));
    await expect(moveFile(t.vault, file.id, 'Docs')).rejects.toMatchObject({ status: 409, code: 'file_missing' });
    expect(getFile(t.vault, file.id).status).toBe('inbox');
  });

  it('moves the file BACK when the database update fails (no lost or orphaned files)', async () => {
    const { file } = await upload('a.txt', 'precious');
    t.vault.db.exec(`CREATE TRIGGER block BEFORE UPDATE ON files BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    await expect(moveFile(t.vault, file.id, 'Docs')).rejects.toThrow('boom');
    expect(await fs.readFile(path.join(t.vault.inboxDir, 'a.txt'), 'utf8')).toBe('precious');
    expect(await fs.readdir(path.join(t.vault.libraryDir, 'Docs'))).toEqual([]);
    expect(getFile(t.vault, file.id).status).toBe('inbox');
  });
});

describe('deleting and re-inspecting', () => {
  it('moves deleted files to trash instead of erasing them', async () => {
    const { file } = await upload('old.txt', 'recoverable');
    await deleteFile(t.vault, file.id);
    expect(() => getFile(t.vault, file.id)).toThrow(AppError);
    expect(await fs.readdir(t.vault.inboxDir)).toEqual([]);
    const trashed = await fs.readdir(t.vault.trashDir);
    expect(trashed).toHaveLength(1);
    expect(await fs.readFile(path.join(t.vault.trashDir, trashed[0] ?? ''), 'utf8')).toBe('recoverable');
    expect(search(t.vault, { q: 'old' })).toEqual([]);
  });

  it('deleting a record whose file is already gone still succeeds', async () => {
    const { file } = await upload('x.txt', 'x');
    await fs.rm(path.join(t.vault.inboxDir, 'x.txt'));
    await deleteFile(t.vault, file.id);
    expect(listFiles(t.vault)).toEqual([]);
  });

  it('restores the file if the database delete fails', async () => {
    const { file } = await upload('x.txt', 'x');
    t.vault.db.exec(`CREATE TRIGGER block BEFORE DELETE ON files BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    await expect(deleteFile(t.vault, file.id)).rejects.toThrow('boom');
    expect(await fs.readdir(t.vault.inboxDir)).toEqual(['x.txt']);
    expect(await fs.readdir(t.vault.trashDir)).toEqual([]);
  });

  it('re-inspect refreshes a listing after the archive was repaired', async () => {
    const { file } = await upload('fixme.zip', makeZip({ 'a.txt': 'a' }).subarray(0, 40));
    expect(file.inspectStatus).toBe('corrupt');
    await fs.writeFile(path.join(t.vault.inboxDir, 'fixme.zip'), makeZip({ 'package.json': '{}' }));
    const fixed = await reinspectFile(t.vault, file.id);
    expect(fixed).toMatchObject({ inspectStatus: 'ok', entryCount: 1 });
    expect(fixed.projectTypes.map((p) => p.type)).toEqual(['Node.js']);
  });

  it('re-inspect reports a vanished file as unreadable', async () => {
    const { file } = await upload('v.zip', makeZip({ 'a.txt': 'a' }));
    await fs.rm(path.join(t.vault.inboxDir, 'v.zip'));
    expect((await reinspectFile(t.vault, file.id)).inspectStatus).toBe('unreadable');
  });
});
