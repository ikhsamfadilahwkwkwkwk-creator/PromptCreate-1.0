import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppError } from '../src/server/errors.js';
import {
  countPrompts,
  createPrompt,
  deletePrompt,
  getPrompt,
  getVersion,
  listPrompts,
  restoreVersion,
  updatePrompt,
} from '../src/server/services/prompts.js';
import { listTags } from '../src/server/services/tags.js';
import { createTestVault, type TestVault } from './helpers/vault.js';

let t: TestVault;

beforeEach(async () => {
  t = await createTestVault();
});
afterEach(async () => {
  await t.cleanup();
});

const base = {
  title: 'Debounce helper',
  promptText: 'Write a debounce function in TypeScript',
  code: 'export const debounce = () => 1;',
  language: 'typescript',
  provider: 'Claude',
  model: 'claude-sonnet',
  notes: 'worked first try',
  tags: ['ts', 'utils'],
};

describe('prompt CRUD', () => {
  it('creates a prompt with version 1 and normalised tags', () => {
    const created = createPrompt(t.vault, { ...base, tags: ['ts', 'TS', ' utils '] });
    expect(created.currentVersion).toBe(1);
    expect(created.title).toBe('Debounce helper');
    expect(created.tags).toEqual(['ts', 'utils']);
    expect(created.current).toMatchObject({ version: 1, promptText: base.promptText, code: base.code });
    expect(created.versions).toHaveLength(1);
    expect(getPrompt(t.vault, created.id)).toEqual(created);
  });

  it('applies defaults for optional fields', () => {
    const created = createPrompt(t.vault, { title: 'Bare', promptText: 'hi' });
    expect(created).toMatchObject({ notes: '', tags: [], provider: '', model: '', language: '' });
    expect(created.current.code).toBe('');
  });

  it('rejects invalid input with a validation error and stores nothing', () => {
    expect(() => createPrompt(t.vault, { ...base, title: '   ' })).toThrow();
    expect(() => createPrompt(t.vault, { ...base, tags: ['a\u0000b'] })).toThrow();
    expect(() => createPrompt(t.vault, { ...base, tags: ['ok', ''] })).toThrow();
    expect(countPrompts(t.vault)).toBe(0);
  });

  it('throws a 404 AppError for unknown ids', () => {
    expect(() => getPrompt(t.vault, 'nope')).toThrow(AppError);
    expect(() => updatePrompt(t.vault, 'nope', { title: 'x' })).toThrow(AppError);
    expect(() => { deletePrompt(t.vault, 'nope'); }).toThrow(AppError);
    expect(() => getVersion(t.vault, 'nope', 1)).toThrow(AppError);
  });

  it('lists newest-updated first and filters by tag and provider', () => {
    const a = createPrompt(t.vault, { ...base, title: 'A', tags: ['alpha'], provider: 'Claude' });
    const b = createPrompt(t.vault, { ...base, title: 'B', tags: ['beta'], provider: 'ChatGPT' });
    expect(listPrompts(t.vault).map((p) => p.title)).toEqual(['B', 'A']);
    updatePrompt(t.vault, a.id, { notes: 'touched' });
    expect(listPrompts(t.vault).map((p) => p.title)).toEqual(['A', 'B']);
    expect(listPrompts(t.vault, { tag: 'BETA' }).map((p) => p.id)).toEqual([b.id]);
    expect(listPrompts(t.vault, { provider: 'claude' }).map((p) => p.id)).toEqual([a.id]);
    expect(listPrompts(t.vault, { limit: 1 })).toHaveLength(1);
    expect(listPrompts(t.vault, { tag: 'missing' })).toEqual([]);
  });

  it('deletes the prompt, its versions, and now-unused tags', () => {
    const p = createPrompt(t.vault, { ...base, tags: ['only-here', 'shared'] });
    const q = createPrompt(t.vault, { ...base, title: 'Other', tags: ['shared'] });
    updatePrompt(t.vault, p.id, { code: 'v2' });
    deletePrompt(t.vault, p.id);
    expect(() => getPrompt(t.vault, p.id)).toThrow(AppError);
    expect(listTags(t.vault).map((x) => x.name)).toEqual(['shared']);
    expect(getPrompt(t.vault, q.id).tags).toEqual(['shared']);
    const left = t.vault.db.get(z.object({ n: z.number() }), 'SELECT COUNT(*) AS n FROM prompt_versions WHERE prompt_id = ?', [
      p.id,
    ]);
    expect(left?.n).toBe(0);
  });
});

describe('version history', () => {
  it('creates v2, v3 whenever prompt text or code changes', () => {
    const p = createPrompt(t.vault, base);
    const v2 = updatePrompt(t.vault, p.id, { promptText: 'Write a throttle function' });
    expect(v2.currentVersion).toBe(2);
    const v3 = updatePrompt(t.vault, p.id, { code: 'export const throttle = () => 2;' });
    expect(v3.currentVersion).toBe(3);
    expect(v3.versions.map((v) => v.version)).toEqual([3, 2, 1]);
    expect(v3.current.promptText).toBe('Write a throttle function');
  });

  it('keeps every old version intact', () => {
    const p = createPrompt(t.vault, base);
    updatePrompt(t.vault, p.id, { code: 'changed', provider: 'Gemini' });
    const v1 = getVersion(t.vault, p.id, 1);
    expect(v1).toMatchObject({ code: base.code, provider: 'Claude', promptText: base.promptText });
    const v2 = getVersion(t.vault, p.id, 2);
    expect(v2).toMatchObject({ code: 'changed', provider: 'Gemini', promptText: base.promptText });
  });

  it('provider/model/language changes are versioned too', () => {
    const p = createPrompt(t.vault, base);
    expect(updatePrompt(t.vault, p.id, { model: 'claude-opus' }).currentVersion).toBe(2);
    expect(updatePrompt(t.vault, p.id, { language: 'js' }).currentVersion).toBe(3);
  });

  it('does NOT create a version for title/notes/tags edits', () => {
    const p = createPrompt(t.vault, base);
    const updated = updatePrompt(t.vault, p.id, { title: 'Renamed', notes: 'n2', tags: ['new'] });
    expect(updated.currentVersion).toBe(1);
    expect(updated).toMatchObject({ title: 'Renamed', notes: 'n2', tags: ['new'] });
    expect(updated.versions).toHaveLength(1);
  });

  it('is a no-op (no new version, no timestamp bump) when nothing changed', () => {
    const p = createPrompt(t.vault, base);
    const same = updatePrompt(t.vault, p.id, { promptText: base.promptText, code: base.code, tags: ['TS', 'utils'] });
    expect(same.currentVersion).toBe(1);
    expect(same.updatedAt).toBe(p.updatedAt);
  });

  it('rejects an empty patch', () => {
    const p = createPrompt(t.vault, base);
    expect(() => updatePrompt(t.vault, p.id, {})).toThrow();
  });

  it('restoring an old version appends a new version and loses nothing', () => {
    const p = createPrompt(t.vault, base);
    updatePrompt(t.vault, p.id, { code: 'second' });
    updatePrompt(t.vault, p.id, { code: 'third' });
    const restored = restoreVersion(t.vault, p.id, 1);
    expect(restored.currentVersion).toBe(4);
    expect(restored.current.code).toBe(base.code);
    expect(getVersion(t.vault, p.id, 3).code).toBe('third');
    expect(restored.versions).toHaveLength(4);
  });

  it('restoring the already-current content does not add a version', () => {
    const p = createPrompt(t.vault, base);
    expect(restoreVersion(t.vault, p.id, 1).currentVersion).toBe(1);
    expect(() => restoreVersion(t.vault, p.id, 9)).toThrow(AppError);
  });

  it('rolls back completely when something fails mid-update', () => {
    const p = createPrompt(t.vault, base);
    // Sabotage: make the version insert collide with an existing row.
    t.vault.db.run(
      `INSERT INTO prompt_versions (prompt_id, version, prompt_text, code, language, provider, model, created_at)
       VALUES (?, 2, 'x', 'x', '', '', '', 'now')`,
      [p.id],
    );
    expect(() => updatePrompt(t.vault, p.id, { code: 'boom', title: 'Should not stick' })).toThrow();
    const after = getPrompt(t.vault, p.id);
    expect(after.title).toBe('Debounce helper');
    expect(after.currentVersion).toBe(1);
  });
});
