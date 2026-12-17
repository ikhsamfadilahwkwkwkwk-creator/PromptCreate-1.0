import { z } from 'zod';
import {
  createPromptSchema,
  updatePromptSchema,
  type CreatePromptInput,
  type PromptDetail,
  type PromptSummary,
  type PromptVersion,
  type UpdatePromptInput,
} from '../../shared/schemas.js';
import { badRequest, notFound } from '../errors.js';
import { newId, nowIso } from '../util.js';
import type { Vault } from '../vault.js';
import { indexPrompt, removeFromIndex } from './search.js';
import { getPromptTags, getPromptTagsFor, normalizeTagNames, pruneUnusedTags, setPromptTags } from './tags.js';

const promptRow = z.object({
  id: z.string(),
  title: z.string(),
  notes: z.string(),
  current_version: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
});

const versionRow = z.object({
  prompt_id: z.string(),
  version: z.number(),
  prompt_text: z.string(),
  code: z.string(),
  language: z.string(),
  provider: z.string(),
  model: z.string(),
  created_at: z.string(),
});

const summaryRow = promptRow.extend({
  provider: z.string(),
  model: z.string(),
  language: z.string(),
  prompt_preview: z.string(),
});

type VersionRow = z.infer<typeof versionRow>;

const toVersion = (row: VersionRow): PromptVersion => ({
  promptId: row.prompt_id,
  version: row.version,
  promptText: row.prompt_text,
  code: row.code,
  language: row.language,
  provider: row.provider,
  model: row.model,
  createdAt: row.created_at,
});

interface VersionFields {
  promptText: string;
  code: string;
  language: string;
  provider: string;
  model: string;
}

const sameVersionFields = (a: VersionFields, b: VersionFields): boolean =>
  a.promptText === b.promptText &&
  a.code === b.code &&
  a.language === b.language &&
  a.provider === b.provider &&
  a.model === b.model;

function insertVersion(vault: Vault, promptId: string, version: number, fields: VersionFields, at: string): void {
  vault.db.run(
    `INSERT INTO prompt_versions (prompt_id, version, prompt_text, code, language, provider, model, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [promptId, version, fields.promptText, fields.code, fields.language, fields.provider, fields.model, at],
  );
}

function loadVersionRow(vault: Vault, promptId: string, version: number): VersionRow | undefined {
  return vault.db.get(versionRow, 'SELECT * FROM prompt_versions WHERE prompt_id = ? AND version = ?', [
    promptId,
    version,
  ]);
}

export function getVersion(vault: Vault, promptId: string, version: number): PromptVersion {
  const row = loadVersionRow(vault, promptId, version);
  if (!row) throw notFound(`Version ${version} of prompt`);
  return toVersion(row);
}

export function getPrompt(vault: Vault, id: string): PromptDetail {
  const prompt = vault.db.get(promptRow, 'SELECT * FROM prompts WHERE id = ?', [id]);
  if (!prompt) throw notFound('Prompt');
  const current = loadVersionRow(vault, id, prompt.current_version);
  if (!current) throw notFound('Current version of prompt');
  const versions = vault.db
    .all(versionRow, 'SELECT * FROM prompt_versions WHERE prompt_id = ? ORDER BY version DESC', [id])
    .map((row) => ({
      version: row.version,
      provider: row.provider,
      model: row.model,
      createdAt: row.created_at,
    }));
  return {
    id: prompt.id,
    title: prompt.title,
    notes: prompt.notes,
    tags: getPromptTags(vault, id),
    currentVersion: prompt.current_version,
    provider: current.provider,
    model: current.model,
    language: current.language,
    promptPreview: current.prompt_text.slice(0, 200),
    createdAt: prompt.created_at,
    updatedAt: prompt.updated_at,
    current: toVersion(current),
    versions,
  };
}

export function createPrompt(vault: Vault, input: CreatePromptInput): PromptDetail {
  const data = createPromptSchema.parse(input);
  const id = newId();
  const now = nowIso();
  vault.db.transaction(() => {
    vault.db.run(
      'INSERT INTO prompts (id, title, notes, current_version, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      [id, data.title, data.notes, now, now],
    );
    insertVersion(vault, id, 1, data, now);
    setPromptTags(vault, id, data.tags);
    indexPrompt(vault, id);
  });
  return getPrompt(vault, id);
}

export interface PromptRecordData {
  id: string;
  title: string;
  notes: string;
  tags: readonly string[];
  createdAt: string;
  updatedAt: string;
  versions: readonly (VersionFields & { version: number; createdAt: string })[];
}

/** Inserts a complete prompt (all versions, original timestamps). Used by import. */
export function insertPromptRecord(vault: Vault, data: PromptRecordData): void {
  const ordered = [...data.versions].sort((a, b) => a.version - b.version);
  if (ordered.length === 0 || ordered.some((v, i) => v.version !== i + 1)) {
    throw badRequest(`Prompt "${data.title}" has non-contiguous version numbers`, 'invalid_versions');
  }
  vault.db.transaction(() => {
    vault.db.run(
      'INSERT INTO prompts (id, title, notes, current_version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [data.id, data.title, data.notes, ordered.length, data.createdAt, data.updatedAt],
    );
    for (const v of ordered) insertVersion(vault, data.id, v.version, v, v.createdAt);
    setPromptTags(vault, data.id, data.tags);
    indexPrompt(vault, data.id);
  });
}

export function promptExists(vault: Vault, id: string): boolean {
  return vault.db.get(z.object({ id: z.string() }), 'SELECT id FROM prompts WHERE id = ?', [id]) !== undefined;
}

/**
 * Updates a prompt. Changing promptText/code/language/provider/model creates a
 * NEW immutable version (v2, v3, …); title, notes and tags are edited in place.
 * A request that changes nothing does not create a version.
 */
export function updatePrompt(vault: Vault, id: string, input: UpdatePromptInput): PromptDetail {
  const patch = updatePromptSchema.parse(input);
  const existing = getPrompt(vault, id);
  const current = existing.current;
  const next: VersionFields = {
    promptText: patch.promptText ?? current.promptText,
    code: patch.code ?? current.code,
    language: patch.language ?? current.language,
    provider: patch.provider ?? current.provider,
    model: patch.model ?? current.model,
  };
  const versionChanged = !sameVersionFields(next, current);
  const title = patch.title ?? existing.title;
  const notes = patch.notes ?? existing.notes;
  const metaChanged = title !== existing.title || notes !== existing.notes;
  const canonical = (names: readonly string[]): string =>
    JSON.stringify(normalizeTagNames(names).map((n) => n.toLowerCase()).sort());
  const tagsChanged = patch.tags !== undefined && canonical(patch.tags) !== canonical(existing.tags);

  if (!versionChanged && !metaChanged && !tagsChanged) return existing;

  vault.db.transaction(() => {
    const now = nowIso();
    let version = existing.currentVersion;
    if (versionChanged) {
      version += 1;
      insertVersion(vault, id, version, next, now);
    }
    vault.db.run('UPDATE prompts SET title = ?, notes = ?, current_version = ?, updated_at = ? WHERE id = ?', [
      title,
      notes,
      version,
      now,
      id,
    ]);
    if (tagsChanged && patch.tags) setPromptTags(vault, id, patch.tags);
    indexPrompt(vault, id);
  });
  if (tagsChanged) pruneUnusedTags(vault);
  return getPrompt(vault, id);
}

/** Restores an old version by copying it forward as a NEW version; nothing is lost. */
export function restoreVersion(vault: Vault, id: string, version: number): PromptDetail {
  const target = getVersion(vault, id, version);
  return updatePrompt(vault, id, {
    promptText: target.promptText,
    code: target.code,
    language: target.language,
    provider: target.provider,
    model: target.model,
  });
}

export function deletePrompt(vault: Vault, id: string): void {
  vault.db.transaction(() => {
    const result = vault.db.run('DELETE FROM prompts WHERE id = ?', [id]);
    if (result.changes === 0) throw notFound('Prompt');
    removeFromIndex(vault, id);
  });
  pruneUnusedTags(vault);
}

export interface ListPromptsOptions {
  tag?: string | undefined;
  provider?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export function listPrompts(vault: Vault, options: ListPromptsOptions = {}): PromptSummary[] {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (options.tag) {
    clauses.push(
      `EXISTS (SELECT 1 FROM prompt_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.prompt_id = p.id AND t.name = ?)`,
    );
    params.push(options.tag);
  }
  if (options.provider) {
    clauses.push('v.provider = ? COLLATE NOCASE');
    params.push(options.provider);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
  const offset = Math.max(options.offset ?? 0, 0);
  const rows = vault.db.all(
    summaryRow,
    `SELECT p.id, p.title, p.notes, p.current_version, p.created_at, p.updated_at,
            v.provider, v.model, v.language, substr(v.prompt_text, 1, 200) AS prompt_preview
       FROM prompts p JOIN prompt_versions v ON v.prompt_id = p.id AND v.version = p.current_version
       ${where}
      ORDER BY p.updated_at DESC, p.rowid DESC
      LIMIT ? OFFSET ?`,
    [...params, limit, offset],
  );
  const tags = getPromptTagsFor(vault, rows.map((r) => r.id));
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    notes: row.notes,
    tags: tags.get(row.id) ?? [],
    currentVersion: row.current_version,
    provider: row.provider,
    model: row.model,
    language: row.language,
    promptPreview: row.prompt_preview,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

/** Number of prompts (handy for stats and tests). */
export function countPrompts(vault: Vault): number {
  return vault.db.get(z.object({ n: z.number() }), 'SELECT COUNT(*) AS n FROM prompts')?.n ?? 0;
}

