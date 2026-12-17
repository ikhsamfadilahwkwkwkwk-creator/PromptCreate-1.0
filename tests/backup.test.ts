import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/server/fs/hash.js';
import { exportVault, importVault } from '../src/server/services/backup.js';
import { getFile, ingestStream, listFiles, moveFile, updateFile } from '../src/server/services/files.js';
import { createPrompt, getPrompt, listPrompts, updatePrompt } from '../src/server/services/prompts.js';
import { createRule, listRules } from '../src/server/services/rules.js';
import { search } from '../src/server/services/search.js';
import { createTestVault, makeZip, type TestVault } from './helpers/vault.js';

let src: TestVault;
let dst: TestVault;
beforeEach(async () => {
  src = await createTestVault();
  dst = await createTestVault();
});
afterEach(async () => {
  await src.cleanup();
  await dst.cleanup();
});

const upload = async (t: TestVault, name: string, data: string | Uint8Array) =>
  (await ingestStream(t.vault, Readable.from([Buffer.from(data)]), { originalName: name, maxBytes: 10_000_000 })).file;

async function populate() {
  const p = createPrompt(src.vault, {
    title: 'Debounce helper',
    promptText: 'Write debounce',
    code: 'const a = 1;',
    language: 'typescript',
    provider: 'Claude',
    tags: ['ts'],
    notes: 'n',
  });
  updatePrompt(src.vault, p.id, { code: 'const a = 2;' });
  updatePrompt(src.vault, p.id, { promptText: 'Write throttle' });
  const zip = await upload(src, 'site.zip', makeZip({ 'index.html': 'x' }));
  await updateFile(src.vault, zip.id, { tags: ['web'], notes: 'my site' });
  await moveFile(src.vault, zip.id, 'Web-Apps');
  const loose = await upload(src, 'tool.py', 'print(1)');
  createRule(src.vault, { name: 'Py', conditions: { extensions: ['py'] }, actions: { addTags: ['python'] } });
  return { p, zip, loose };
}

describe('export', () => {
  it('writes vault.json plus a readable folder tree', async () => {
    const { p } = await populate();
    const out = path.join(src.dir, 'backup');
    const result = await exportVault(src.vault, { dir: out });
    expect(result).toMatchObject({ prompts: 1, files: 2, rules: 1, warnings: [] });

    const manifest = JSON.parse(await fs.readFile(path.join(out, 'vault.json'), 'utf8')) as {
      prompts: { id: string; versions: unknown[] }[];
      files: { relPath: string }[];
    };
    expect(manifest.prompts[0]?.id).toBe(p.id);
    expect(manifest.prompts[0]?.versions).toHaveLength(3);
    expect(manifest.files.map((f) => f.relPath).sort()).toEqual(['inbox/tool.py', 'library/Web-Apps/site.zip']);

    const promptDir = path.join(out, 'prompts', `debounce-helper-${p.id.slice(0, 8)}`);
    expect((await fs.readdir(promptDir)).sort()).toEqual([
      'v1.code.ts', 'v1.prompt.md', 'v2.code.ts', 'v2.prompt.md', 'v3.code.ts', 'v3.prompt.md',
    ]);
    expect(await fs.readFile(path.join(promptDir, 'v1.code.ts'), 'utf8')).toBe('const a = 1;');
    expect(await fs.readFile(path.join(out, 'inbox', 'tool.py'), 'utf8')).toBe('print(1)');
  });

  it('leaves no staging folders behind and refuses a non-empty target', async () => {
    await populate();
    const out = path.join(src.dir, 'backup');
    await exportVault(src.vault, { dir: out });
    expect((await fs.readdir(src.dir)).filter((n) => n.includes('.partial-'))).toEqual([]);
    await expect(exportVault(src.vault, { dir: out })).rejects.toMatchObject({ code: 'export_dir_not_empty' });
  });

  it('accepts an existing EMPTY folder', async () => {
    await populate();
    const out = path.join(src.dir, 'empty');
    await fs.mkdir(out);
    await expect(exportVault(src.vault, { dir: out })).resolves.toMatchObject({ prompts: 1 });
  });

  it('refuses to export into the live vault files', async () => {
    await expect(exportVault(src.vault, { dir: path.join(src.vault.filesDir, 'x') })).rejects.toMatchObject({
      code: 'invalid_export_dir',
    });
    await expect(exportVault(src.vault, { dir: src.vault.dataDir })).rejects.toMatchObject({ code: 'invalid_export_dir' });
  });

  it('exports metadata and warns when a file is missing from disk', async () => {
    const f = await upload(src, 'gone.txt', 'x');
    await fs.rm(path.join(src.vault.inboxDir, 'gone.txt'));
    const result = await exportVault(src.vault, { dir: path.join(src.dir, 'b') });
    expect(result.warnings[0]).toMatch(/missing/);
    expect(f.id).toBeTruthy();
  });

  it('works on a completely empty vault', async () => {
    const result = await exportVault(src.vault, { dir: path.join(src.dir, 'b') });
    expect(result).toMatchObject({ prompts: 0, files: 0, rules: 0 });
    expect(await importVault(dst.vault, path.join(src.dir, 'b'))).toMatchObject({ promptsAdded: 0, filesAdded: 0 });
  });
});

describe('import (round trip)', () => {
  it('restores prompts with every version, files, tags, rules and search', async () => {
    const { p, zip, loose } = await populate();
    const out = path.join(src.dir, 'backup');
    await exportVault(src.vault, { dir: out });

    const result = await importVault(dst.vault, out);
    expect(result).toEqual({ promptsAdded: 1, promptsSkipped: 0, filesAdded: 2, filesSkipped: 0, rulesAdded: 1, warnings: [] });

    const restored = getPrompt(dst.vault, p.id);
    const original = getPrompt(src.vault, p.id);
    expect(restored).toEqual(original);
    expect(restored.currentVersion).toBe(3);
    expect(restored.tags).toEqual(['ts']);

    expect(getFile(dst.vault, zip.id)).toMatchObject({
      name: 'site.zip', status: 'filed', folder: 'Web-Apps', tags: ['web'], notes: 'my site',
      sha256: zip.sha256, inspectStatus: 'ok', entryCount: 1,
    });
    expect(getFile(dst.vault, loose.id)).toMatchObject({ status: 'inbox', sha256: loose.sha256 });
    expect(await fs.readFile(path.join(dst.vault.libraryDir, 'Web-Apps', 'site.zip'))).toEqual(
      await fs.readFile(path.join(src.vault.libraryDir, 'Web-Apps', 'site.zip')),
    );
    expect(listRules(dst.vault).map((r) => r.name)).toEqual(['Py']);
    expect(search(dst.vault, { q: 'throttle' }).map((h) => h.id)).toEqual([p.id]);
    expect(search(dst.vault, { q: 'index.html' }).map((h) => h.id)).toEqual([zip.id]);
  });

  it('is idempotent: importing twice adds nothing the second time', async () => {
    await populate();
    const out = path.join(src.dir, 'backup');
    await exportVault(src.vault, { dir: out });
    await importVault(dst.vault, out);
    const again = await importVault(dst.vault, out);
    expect(again).toEqual({ promptsAdded: 0, promptsSkipped: 1, filesAdded: 0, filesSkipped: 2, rulesAdded: 0, warnings: [] });
    expect(listPrompts(dst.vault)).toHaveLength(1);
    expect(listFiles(dst.vault)).toHaveLength(2);
    expect(listRules(dst.vault)).toHaveLength(1);
  });

  it('merges without clobbering existing vault content', async () => {
    await populate();
    createPrompt(dst.vault, { title: 'Existing', promptText: 'keep me' });
    await upload(dst, 'site.zip', 'different content, same name');
    const out = path.join(src.dir, 'backup');
    await exportVault(src.vault, { dir: out });
    await importVault(dst.vault, out);
    expect(listPrompts(dst.vault).map((p) => p.title).sort()).toEqual(['Debounce helper', 'Existing']);
    expect(await fs.readFile(path.join(dst.vault.inboxDir, 'site.zip'), 'utf8')).toBe('different content, same name');
    expect(listFiles(dst.vault)).toHaveLength(3);
  });

  it('skips a file whose content no longer matches its checksum', async () => {
    await populate();
    const out = path.join(src.dir, 'backup');
    await exportVault(src.vault, { dir: out });
    await fs.writeFile(path.join(out, 'inbox', 'tool.py'), 'print("tampered")');
    const result = await importVault(dst.vault, out);
    expect(result.filesAdded).toBe(1);
    expect(result.filesSkipped).toBe(1);
    expect(result.warnings.join()).toMatch(/checksum/);
    expect(await fs.readdir(dst.vault.inboxDir)).toEqual([]);
    expect(listFiles(dst.vault)).toHaveLength(1);
  });
});

describe('import safety', () => {
  const writeManifest = async (dir: string, patch: Record<string, unknown>) => {
    await fs.mkdir(dir, { recursive: true });
    const base = { format: 'promptcrate-export', formatVersion: 1, schemaVersion: 1, exportedAt: 'x', prompts: [], files: [], rules: [] };
    await fs.writeFile(path.join(dir, 'vault.json'), JSON.stringify({ ...base, ...patch }));
  };
  const fileEntry = (over: Record<string, unknown>) => ({
    id: '11111111-1111-4111-8111-111111111111', name: 'evil.txt', originalName: 'evil.txt', status: 'inbox', folder: '',
    notes: '', tags: [], size: 1, sha256: 'a'.repeat(64), createdAt: 'x', relPath: 'inbox/evil.txt', ...over,
  });

  it('rejects folders without a manifest, invalid JSON, wrong format and newer exports', async () => {
    await expect(importVault(dst.vault, path.join(dst.dir, 'nope'))).rejects.toMatchObject({ code: 'not_found' });
    await fs.mkdir(path.join(dst.dir, 'empty'));
    await expect(importVault(dst.vault, path.join(dst.dir, 'empty'))).rejects.toMatchObject({ code: 'not_an_export' });
    await fs.mkdir(path.join(dst.dir, 'bad'));
    await fs.writeFile(path.join(dst.dir, 'bad', 'vault.json'), '{not json');
    await expect(importVault(dst.vault, path.join(dst.dir, 'bad'))).rejects.toMatchObject({ code: 'invalid_export' });
    await writeManifest(path.join(dst.dir, 'wrong'), { format: 'other' });
    await expect(importVault(dst.vault, path.join(dst.dir, 'wrong'))).rejects.toMatchObject({ code: 'invalid_export' });
    await writeManifest(path.join(dst.dir, 'new'), { formatVersion: 99 });
    await expect(importVault(dst.vault, path.join(dst.dir, 'new'))).rejects.toMatchObject({ code: 'export_too_new' });
    expect(listPrompts(dst.vault)).toEqual([]);
  });

  it('blocks path traversal in relPath and never reads outside the export folder', async () => {
    const secret = path.join(dst.dir, 'secret.txt');
    await fs.writeFile(secret, 'top secret');
    const sha = sha256Hex('top secret');
    const dir = path.join(dst.dir, 'evil-export');
    await writeManifest(dir, { files: [fileEntry({ relPath: '../secret.txt', sha256: sha, size: 10 })] });
    const result = await importVault(dst.vault, dir);
    expect(result.filesAdded).toBe(0);
    expect(result.warnings[0]).toMatch(/escapes/);
    expect(listFiles(dst.vault)).toEqual([]);
  });

  it('sanitises hostile names and folders from the manifest', async () => {
    const dir = path.join(dst.dir, 'e2');
    await fs.mkdir(path.join(dir, 'inbox'), { recursive: true });
    await fs.writeFile(path.join(dir, 'inbox', 'a.txt'), 'abc');
    const sha = sha256Hex('abc');
    await writeManifest(dir, {
      files: [
        fileEntry({ name: '../../escape.txt', relPath: 'inbox/a.txt', sha256: sha, size: 3 }),
        fileEntry({ id: '22222222-2222-4222-8222-222222222222', status: 'filed', folder: '../../outside', relPath: 'inbox/a.txt', sha256: sha, size: 3 }),
      ],
    });
    const result = await importVault(dst.vault, dir);
    expect(result.filesAdded).toBe(1);
    expect(result.filesSkipped).toBe(1);
    expect(await fs.readdir(dst.vault.inboxDir)).toEqual(['escape.txt']);
    expect(await fs.readdir(dst.vault.libraryDir)).toEqual([]);
    expect(await fs.readdir(path.dirname(dst.vault.dataDir)).then((n) => n.includes('outside'))).toBe(false);
  });

  it('skips prompts with inconsistent version numbering instead of corrupting data', async () => {
    const dir = path.join(dst.dir, 'e3');
    const v = { version: 2, promptText: 'x', code: '', language: '', provider: '', model: '', createdAt: 'x' };
    await writeManifest(dir, {
      prompts: [{ id: '33333333-3333-4333-8333-333333333333', title: 'Bad', notes: '', tags: [], createdAt: 'x', updatedAt: 'x', currentVersion: 1, versions: [v] }],
    });
    const result = await importVault(dst.vault, dir);
    expect(result.promptsAdded).toBe(0);
    expect(result.warnings[0]).toMatch(/Bad/);
    expect(listPrompts(dst.vault)).toEqual([]);
  });
});
