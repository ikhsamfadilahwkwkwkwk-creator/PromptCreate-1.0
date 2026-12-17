import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SNIPPET_END, SNIPPET_START } from '../src/shared/schemas.js';
import { createPrompt, deletePrompt, updatePrompt } from '../src/server/services/prompts.js';
import { buildMatchQuery, rebuildIndex, search } from '../src/server/services/search.js';
import { createTestVault, type TestVault } from './helpers/vault.js';

let t: TestVault;
beforeEach(async () => {
  t = await createTestVault();
});
afterEach(async () => {
  await t.cleanup();
});

describe('buildMatchQuery', () => {
  it('quotes every token and enables prefix matching', () => {
    expect(buildMatchQuery('hello world')).toBe('"hello"* "world"*');
  });

  it('neutralises FTS5 operators and syntax characters', () => {
    expect(buildMatchQuery('foo AND bar OR NOT "baz" NEAR(x) -y col:z *')).toBe(
      '"foo"* "AND"* "bar"* "OR"* "NOT"* "baz"* "NEAR"* "x"* "y"* "col"* "z"*',
    );
    expect(buildMatchQuery('"unbalanced')).toBe('"unbalanced"*');
  });

  it('returns null when nothing searchable remains', () => {
    expect(buildMatchQuery('')).toBeNull();
    expect(buildMatchQuery('  ***  "" ')).toBeNull();
  });

  it('supports unicode letters', () => {
    expect(buildMatchQuery('café 日本語')).toBe('"café"* "日本語"*');
  });
});

describe('full-text search over prompts', () => {
  it('finds prompts by title, prompt text, code, notes, tags and model', () => {
    const p = createPrompt(t.vault, {
      title: 'Binary search helper',
      promptText: 'Implement bisect in Rust',
      code: 'fn bisect_left() {}',
      notes: 'remember lifetimes',
      tags: ['algorithms'],
      provider: 'Gemini',
      model: 'gemini-pro',
    });
    for (const q of ['binary', 'bisect', 'bisect_left', 'lifetimes', 'algorithms', 'gemini-pro', 'GEMINI']) {
      expect(search(t.vault, { q }).map((h) => h.id), q).toContain(p.id);
    }
    expect(search(t.vault, { q: 'nonexistentword' })).toEqual([]);
  });

  it('supports prefix and multi-word AND queries', () => {
    const a = createPrompt(t.vault, { title: 'Pagination', promptText: 'cursor based pagination for REST' });
    createPrompt(t.vault, { title: 'Other', promptText: 'cursor in a database' });
    expect(search(t.vault, { q: 'pagin' }).map((h) => h.id)).toEqual([a.id]);
    expect(search(t.vault, { q: 'cursor rest' }).map((h) => h.id)).toEqual([a.id]);
  });

  it('returns highlighted snippets using marker characters, never HTML', () => {
    createPrompt(t.vault, { title: 'T', promptText: 'please <script>alert(1)</script> parse the csv file' });
    const [hit] = search(t.vault, { q: 'csv' });
    expect(hit?.snippet).toContain(`${SNIPPET_START}csv${SNIPPET_END}`);
    expect(hit?.snippet).toContain('<script>'); // left raw: the UI renders it as text
  });

  it('ranks title matches above body-only matches', () => {
    const body = createPrompt(t.vault, { title: 'Misc', promptText: 'something about docker compose' });
    const title = createPrompt(t.vault, { title: 'Docker compose', promptText: 'unrelated text' });
    expect(search(t.vault, { q: 'docker' }).map((h) => h.id)).toEqual([title.id, body.id]);
  });

  it('only indexes the CURRENT version and updates on edit', () => {
    const p = createPrompt(t.vault, { title: 'T', promptText: 'oldkeyword here' });
    expect(search(t.vault, { q: 'oldkeyword' })).toHaveLength(1);
    updatePrompt(t.vault, p.id, { promptText: 'newkeyword here' });
    expect(search(t.vault, { q: 'oldkeyword' })).toHaveLength(0);
    expect(search(t.vault, { q: 'newkeyword' })).toHaveLength(1);
  });

  it('reflects tag edits and removes deleted prompts', () => {
    const p = createPrompt(t.vault, { title: 'T', promptText: 'x', tags: ['first'] });
    updatePrompt(t.vault, p.id, { tags: ['second'] });
    expect(search(t.vault, { q: 'first' })).toHaveLength(0);
    expect(search(t.vault, { q: 'second' })).toHaveLength(1);
    deletePrompt(t.vault, p.id);
    expect(search(t.vault, { q: 'second' })).toHaveLength(0);
  });

  it('filters by kind and respects limit', () => {
    for (let i = 0; i < 5; i += 1) createPrompt(t.vault, { title: `Note ${i}`, promptText: 'shared term' });
    expect(search(t.vault, { q: 'shared', limit: 3 })).toHaveLength(3);
    expect(search(t.vault, { q: 'shared', kind: 'file' })).toHaveLength(0);
    expect(search(t.vault, { q: 'shared', kind: 'prompt' })).toHaveLength(5);
  });

  it('never throws on hostile queries', () => {
    createPrompt(t.vault, { title: 'T', promptText: 'x' });
    for (const q of ['"', '*', 'AND', 'NEAR(', '(((', 'a:b', "'; DROP TABLE prompts;--", '\u0000']) {
      expect(() => search(t.vault, { q })).not.toThrow();
    }
  });

  it('rebuildIndex restores a wiped index', () => {
    createPrompt(t.vault, { title: 'Recoverable', promptText: 'x' });
    t.vault.db.run('DELETE FROM search_index');
    expect(search(t.vault, { q: 'recoverable' })).toHaveLength(0);
    expect(rebuildIndex(t.vault)).toEqual({ prompts: 1, files: 0 });
    expect(search(t.vault, { q: 'recoverable' })).toHaveLength(1);
  });
});
