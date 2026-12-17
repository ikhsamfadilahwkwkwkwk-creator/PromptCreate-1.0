import fs from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { FileRecord, Rule } from '../src/shared/schemas.js';
import { AppError } from '../src/server/errors.js';
import { getFile, ingestStream, listFiles, moveFile } from '../src/server/services/files.js';
import {
  applyRules,
  createRule,
  deleteRule,
  getRule,
  listRules,
  planRules,
  reorderRules,
  ruleMatches,
  updateRule,
} from '../src/server/services/rules.js';
import { createTestVault, makeZip, type TestVault } from './helpers/vault.js';

let t: TestVault;
beforeEach(async () => {
  t = await createTestVault();
});
afterEach(async () => {
  await t.cleanup();
});

const upload = async (name: string, data: string | Uint8Array): Promise<FileRecord> =>
  (await ingestStream(t.vault, Readable.from([Buffer.from(data)]), { originalName: name, maxBytes: 10_000_000 })).file;

const webZip = () => makeZip({ 'site/index.html': '<h1>x</h1>', 'site/a.css': 'body{}' });

/** Everything observable about the vault: DB rows + every file on disk. */
async function snapshot(): Promise<string> {
  const rows = (table: string) =>
    t.vault.db.all(z.record(z.string(), z.unknown()), `SELECT * FROM ${table} ORDER BY 1, 2`);
  const walk = async (dir: string): Promise<string[]> => {
    const out: string[] = [];
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(`${full}/`, ...(await walk(full)));
      else out.push(`${full}:${(await fs.stat(full)).size}`);
    }
    return out.sort();
  };
  return JSON.stringify({
    files: rows('files'),
    tags: rows('tags'),
    file_tags: rows('file_tags'),
    rules: rows('rules'),
    disk: await walk(t.vault.filesDir),
  });
}

describe('rule CRUD and validation', () => {
  it('creates, reads, updates and deletes a rule', () => {
    const rule = createRule(t.vault, {
      name: 'Tag Python',
      conditions: { extensions: ['.PY', 'pyw'] },
      actions: { addTags: ['python'] },
    });
    expect(rule).toMatchObject({
      name: 'Tag Python',
      enabled: true,
      position: 0,
      conditions: { extensions: ['py', 'pyw'], nameContains: '', zipContains: [], projectTypes: [] },
      actions: { addTags: ['python'], moveToFolder: '' },
    });
    expect(getRule(t.vault, rule.id)).toEqual(rule);

    const updated = updateRule(t.vault, rule.id, { enabled: false, actions: { addTags: ['py'], moveToFolder: '/Scripts' } });
    expect(updated).toMatchObject({ enabled: false, actions: { addTags: ['py'], moveToFolder: 'Scripts' } });
    expect(updated.conditions.extensions).toEqual(['py', 'pyw']);

    deleteRule(t.vault, rule.id);
    expect(listRules(t.vault)).toEqual([]);
    expect(() => { deleteRule(t.vault, rule.id); }).toThrow(AppError);
    expect(() => getRule(t.vault, rule.id)).toThrow(AppError);
  });

  it('rejects rules with no condition or no action (they would match everything / do nothing)', () => {
    expect(() => createRule(t.vault, { name: 'x', conditions: {}, actions: { addTags: ['a'] } })).toThrow();
    expect(() => createRule(t.vault, { name: 'x', conditions: { extensions: ['py'] }, actions: {} })).toThrow();
    expect(() => createRule(t.vault, { name: '  ', conditions: { extensions: ['py'] }, actions: { addTags: ['a'] } })).toThrow();
    expect(() => createRule(t.vault, { name: 'x', conditions: { extensions: ['p/y'] }, actions: { addTags: ['a'] } })).toThrow();
    expect(listRules(t.vault)).toEqual([]);
  });

  it('rejects traversal in the destination folder at save time', () => {
    for (const bad of ['../x', 'a/../../b', 'C:\\x']) {
      expect(() =>
        createRule(t.vault, { name: 'bad', conditions: { extensions: ['zip'] }, actions: { moveToFolder: bad } }),
      ).toThrow(AppError);
    }
    expect(listRules(t.vault)).toEqual([]);
  });

  it('reorders rules and validates the id list', () => {
    const a = createRule(t.vault, { name: 'A', conditions: { extensions: ['a'] }, actions: { addTags: ['a'] } });
    const b = createRule(t.vault, { name: 'B', conditions: { extensions: ['b'] }, actions: { addTags: ['b'] } });
    expect(listRules(t.vault).map((r) => r.name)).toEqual(['A', 'B']);
    expect(reorderRules(t.vault, [b.id, a.id]).map((r) => r.name)).toEqual(['B', 'A']);
    expect(() => reorderRules(t.vault, [a.id])).toThrow(AppError);
    expect(() => reorderRules(t.vault, [a.id, a.id])).toThrow(AppError);
    expect(() => reorderRules(t.vault, [a.id, 'ghost'])).toThrow(AppError);
  });
});

describe('ruleMatches', () => {
  const rule = (conditions: Partial<Rule['conditions']>): Rule => ({
    id: 'r',
    name: 'r',
    enabled: true,
    position: 0,
    conditions: { extensions: [], nameContains: '', zipContains: [], projectTypes: [], ...conditions },
    actions: { addTags: ['x'], moveToFolder: '' },
    createdAt: '',
  });
  const file = (over: Partial<FileRecord>): FileRecord => ({
    id: 'f', name: 'tool.py', originalName: 'tool.py', extension: 'py', kind: 'script', size: 1, sha256: '0'.repeat(64),
    status: 'inbox', folder: '', notes: '', tags: [], projectTypes: [], inspectStatus: 'not_applicable', inspectError: null,
    entryCount: 0, unsafeEntryCount: 0, duplicateCount: 0, createdAt: '', updatedAt: '', ...over,
  });

  it('matches extensions (any of), name fragments and project types', () => {
    expect(ruleMatches(rule({ extensions: ['js', 'py'] }), file({}), [])).toBe(true);
    expect(ruleMatches(rule({ extensions: ['js'] }), file({}), [])).toBe(false);
    expect(ruleMatches(rule({ nameContains: 'TOOL' }), file({}), [])).toBe(true);
    expect(ruleMatches(rule({ nameContains: 'nope' }), file({}), [])).toBe(false);
    const node = file({ projectTypes: [{ type: 'Node.js', marker: 'package.json' }] });
    expect(ruleMatches(rule({ projectTypes: ['node.js'] }), node, [])).toBe(true);
    expect(ruleMatches(rule({ projectTypes: ['Python'] }), node, [])).toBe(false);
  });

  it('requires ALL specified conditions', () => {
    expect(ruleMatches(rule({ extensions: ['py'], nameContains: 'nope' }), file({}), [])).toBe(false);
    expect(ruleMatches(rule({ extensions: ['py'], nameContains: 'tool' }), file({}), [])).toBe(true);
  });

  it('matches zip contents at any depth, case-insensitively, and by sub-path', () => {
    const paths = ['site/index.html', 'site/src/app.ts'];
    expect(ruleMatches(rule({ zipContains: ['INDEX.HTML'] }), file({}), paths)).toBe(true);
    expect(ruleMatches(rule({ zipContains: ['src/app.ts'] }), file({}), paths)).toBe(true);
    expect(ruleMatches(rule({ zipContains: ['dex.html'] }), file({}), paths)).toBe(false);
    expect(ruleMatches(rule({ zipContains: ['missing.txt'] }), file({}), paths)).toBe(false);
    expect(ruleMatches(rule({ zipContains: ['index.html'] }), file({}), [])).toBe(false);
  });
});

describe('planRules (dry run) and applyRules', () => {
  const addRules = () => {
    createRule(t.vault, {
      name: 'Tag Python',
      conditions: { extensions: ['py'] },
      actions: { addTags: ['python', 'script'] },
    });
    createRule(t.vault, {
      name: 'Web apps',
      conditions: { zipContains: ['index.html'] },
      actions: { addTags: ['web'], moveToFolder: '/Web-Apps' },
    });
  };

  it('plans tags for .py files and a move for zips containing index.html', async () => {
    addRules();
    const py = await upload('tool.py', 'print(1)');
    const web = await upload('site.zip', webZip());
    const other = await upload('notes.txt', 'hello');

    const plan = await planRules(t.vault);
    expect(plan.dryRun).toBe(true);
    expect(plan.items.map((i) => i.fileId).sort()).toEqual([py.id, web.id].sort());
    expect(plan.items.find((i) => i.fileId === py.id)).toMatchObject({
      matchedRules: ['Tag Python'],
      tagsToAdd: ['python', 'script'],
      move: null,
    });
    expect(plan.items.find((i) => i.fileId === web.id)).toMatchObject({
      matchedRules: ['Web apps'],
      tagsToAdd: ['web'],
      move: { fromFolder: '(inbox)', toFolder: 'Web-Apps', toName: 'site.zip' },
    });
    expect(plan.items.some((i) => i.fileId === other.id)).toBe(false);
  });

  it('a dry run changes NOTHING: database and disk are identical afterwards', async () => {
    addRules();
    await upload('tool.py', 'print(1)');
    await upload('site.zip', webZip());
    const before = await snapshot();
    const plan = await planRules(t.vault);
    expect(plan.items.length).toBe(2);
    expect(await snapshot()).toBe(before);
  });

  it('apply performs exactly what the preview promised', async () => {
    addRules();
    const py = await upload('tool.py', 'print(1)');
    const web = await upload('site.zip', webZip());
    const other = await upload('notes.txt', 'hello');
    const plan = await planRules(t.vault);

    const result = await applyRules(t.vault);
    expect(result.failed).toEqual([]);
    expect(result.applied.map((i) => ({ id: i.fileId, tags: i.tagsToAdd, move: i.move })).sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      plan.items.map((i) => ({ id: i.fileId, tags: i.tagsToAdd, move: i.move })).sort((a, b) => a.id.localeCompare(b.id)),
    );

    expect(getFile(t.vault, py.id)).toMatchObject({ tags: ['python', 'script'], status: 'inbox' });
    expect(getFile(t.vault, web.id)).toMatchObject({ tags: ['web'], status: 'filed', folder: 'Web-Apps' });
    expect(getFile(t.vault, other.id)).toMatchObject({ tags: [], status: 'inbox' });
    expect(await fs.readdir(path.join(t.vault.libraryDir, 'Web-Apps'))).toEqual(['site.zip']);
    expect((await fs.readdir(t.vault.inboxDir)).sort()).toEqual(['notes.txt', 'tool.py']);
  });

  it('is idempotent: a second run has nothing left to do', async () => {
    addRules();
    await upload('tool.py', 'print(1)');
    await upload('site.zip', webZip());
    await applyRules(t.vault);
    expect((await planRules(t.vault, { scope: 'all' })).items).toEqual([]);
    const result = await applyRules(t.vault, { scope: 'all' });
    expect(result).toEqual({ applied: [], failed: [] });
  });

  it('predicts distinct names when several files would land on the same name', async () => {
    createRule(t.vault, { name: 'Zips', conditions: { extensions: ['zip'] }, actions: { moveToFolder: 'Archive' } });
    await upload('dup.zip', makeZip({ 'a.txt': 'one' }));
    await upload('dup.zip', makeZip({ 'a.txt': 'two' }));
    await upload('dup.zip', makeZip({ 'a.txt': 'three' }));
    const plan = await planRules(t.vault);
    expect(plan.items.map((i) => i.move?.toName).sort()).toEqual(['dup (1).zip', 'dup (2).zip', 'dup.zip']);
    await applyRules(t.vault);
    expect((await fs.readdir(path.join(t.vault.libraryDir, 'Archive'))).sort()).toEqual(['dup (1).zip', 'dup (2).zip', 'dup.zip']);
    expect(await fs.readdir(t.vault.inboxDir)).toEqual([]);
  });

  it('unions tags from every matching rule but uses the FIRST move rule by priority', async () => {
    createRule(t.vault, { name: 'Zip tag', conditions: { extensions: ['zip'] }, actions: { addTags: ['archive'] } });
    const to1 = createRule(t.vault, { name: 'To Web', conditions: { zipContains: ['index.html'] }, actions: { moveToFolder: 'Web' } });
    createRule(t.vault, { name: 'To Zips', conditions: { extensions: ['zip'] }, actions: { addTags: ['archive', 'more'], moveToFolder: 'Zips' } });
    const file = await upload('s.zip', webZip());
    const [item] = (await planRules(t.vault)).items;
    expect(item?.tagsToAdd).toEqual(['archive', 'more']);
    expect(item?.move?.toFolder).toBe('Web');
    reorderRules(t.vault, [...listRules(t.vault).map((r) => r.id).filter((id) => id !== to1.id), to1.id]);
    expect((await planRules(t.vault)).items[0]?.move?.toFolder).toBe('Zips');
    expect(file.id).toBe(item?.fileId);
  });

  it('does not re-add tags a file already has (case-insensitive)', async () => {
    createRule(t.vault, { name: 'r', conditions: { extensions: ['py'] }, actions: { addTags: ['Python', 'new'] } });
    const f = await upload('a.py', 'x');
    await applyRules(t.vault);
    expect(getFile(t.vault, f.id).tags).toEqual(['new', 'Python']);
    createRule(t.vault, { name: 'r2', conditions: { extensions: ['py'] }, actions: { addTags: ['python'] } });
    expect((await planRules(t.vault, { scope: 'all' })).items).toEqual([]);
  });

  it('ignores disabled rules', async () => {
    const rule = createRule(t.vault, { name: 'off', conditions: { extensions: ['py'] }, actions: { addTags: ['x'] } });
    updateRule(t.vault, rule.id, { enabled: false });
    await upload('a.py', 'x');
    expect((await planRules(t.vault)).items).toEqual([]);
  });

  it('respects scope and fileIds', async () => {
    createRule(t.vault, { name: 'py', conditions: { extensions: ['py'] }, actions: { addTags: ['py'] } });
    const filed = await upload('filed.py', 'x');
    await upload('inbox.py', 'x');
    await moveFile(t.vault, filed.id, 'Done');
    expect((await planRules(t.vault)).items.map((i) => i.fileName)).toEqual(['inbox.py']);
    expect((await planRules(t.vault, { scope: 'all' })).items.map((i) => i.fileName).sort()).toEqual(['filed.py', 'inbox.py']);
    expect((await planRules(t.vault, { scope: 'all', fileIds: [filed.id] })).items.map((i) => i.fileName)).toEqual(['filed.py']);
    expect((await planRules(t.vault, { fileIds: [filed.id] })).items).toEqual([]);
  });

  it('warns instead of moving when the file vanished from disk', async () => {
    createRule(t.vault, { name: 'mv', conditions: { extensions: ['txt'] }, actions: { moveToFolder: 'Docs' } });
    await upload('ghost.txt', 'x');
    await fs.rm(path.join(t.vault.inboxDir, 'ghost.txt'));
    const [item] = (await planRules(t.vault)).items;
    expect(item?.move).toBeNull();
    expect(item?.warnings[0]).toMatch(/missing/i);
    const result = await applyRules(t.vault);
    expect(result.failed).toEqual([]);
  });

  it('one failing file never blocks the others and leaves the failed file untouched', async () => {
    createRule(t.vault, { name: 'mv', conditions: { extensions: ['txt'] }, actions: { moveToFolder: 'Docs' } });
    await upload('good1.txt', 'one');
    await upload('bad.txt', 'two');
    await upload('good2.txt', 'three');
    t.vault.db.exec(`CREATE TRIGGER block BEFORE UPDATE ON files WHEN OLD.name = 'bad.txt' BEGIN SELECT RAISE(ABORT, 'boom'); END;`);
    const result = await applyRules(t.vault);
    expect(result.applied.map((i) => i.fileName).sort()).toEqual(['good1.txt', 'good2.txt']);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toMatchObject({ fileName: 'bad.txt' });
    expect(result.failed[0]?.error).toMatch(/boom/);
    expect(await fs.readFile(path.join(t.vault.inboxDir, 'bad.txt'), 'utf8')).toBe('two');
    expect((await fs.readdir(path.join(t.vault.libraryDir, 'Docs'))).sort()).toEqual(['good1.txt', 'good2.txt']);
    expect(listFiles(t.vault, { status: 'inbox' }).map((f) => f.name)).toEqual(['bad.txt']);
  });

  it('does not match archives that are corrupt (no zip listing to trust)', async () => {
    createRule(t.vault, { name: 'web', conditions: { zipContains: ['index.html'] }, actions: { moveToFolder: 'Web' } });
    await upload('broken.zip', webZip().subarray(0, 30));
    expect((await planRules(t.vault)).items).toEqual([]);
  });

  it('ignores vendored node_modules when matching zip contents', async () => {
    createRule(t.vault, { name: 'web', conditions: { zipContains: ['index.html'] }, actions: { moveToFolder: 'Web' } });
    await upload('lib.zip', makeZip({ 'node_modules/pkg/index.html': 'x', 'src/main.ts': 'y' }));
    expect((await planRules(t.vault)).items).toEqual([]);
  });
});
