import { z } from 'zod';
import { SNIPPET_END, SNIPPET_START, type SearchHit, type SearchKind } from '../../shared/schemas.js';
import type { Vault } from '../vault.js';

const MAX_TOKENS = 12;

/**
 * Converts free user text into a SAFE FTS5 MATCH expression. Every token is
 * quoted (so FTS operators like AND/NEAR/"-" in user input are inert) and the
 * last-word prefix is enabled for search-as-you-type. Returns null when there
 * is nothing searchable.
 */
export function buildMatchQuery(input: string): string | null {
  const tokens = input.normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? [];
  if (tokens.length === 0) return null;
  return tokens
    .slice(0, MAX_TOKENS)
    .map((token) => `"${token}"*`)
    .join(' ');
}

export function removeFromIndex(vault: Vault, refId: string): void {
  vault.db.run('DELETE FROM search_index WHERE ref_id = ?', [refId]);
}

function replaceEntry(vault: Vault, kind: SearchKind, refId: string, title: string, body: string, tags: string): void {
  vault.db.transaction(() => {
    removeFromIndex(vault, refId);
    vault.db.run('INSERT INTO search_index (kind, ref_id, title, body, tags) VALUES (?, ?, ?, ?, ?)', [
      kind,
      refId,
      title,
      body,
      tags,
    ]);
  });
}

const promptIndexRow = z.object({
  title: z.string(),
  notes: z.string(),
  prompt_text: z.string(),
  code: z.string(),
  language: z.string(),
  provider: z.string(),
  model: z.string(),
});

/** Re-indexes the CURRENT version of a prompt (old versions stay out of search). */
export function indexPrompt(vault: Vault, promptId: string): void {
  const row = vault.db.get(
    promptIndexRow,
    `SELECT p.title, p.notes, v.prompt_text, v.code, v.language, v.provider, v.model
       FROM prompts p JOIN prompt_versions v ON v.prompt_id = p.id AND v.version = p.current_version
      WHERE p.id = ?`,
    [promptId],
  );
  if (!row) {
    removeFromIndex(vault, promptId);
    return;
  }
  const tags = vault.db
    .all(
      z.object({ name: z.string() }),
      `SELECT t.name FROM prompt_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.prompt_id = ?`,
      [promptId],
    )
    .map((t) => t.name)
    .join(' ');
  const body = [row.prompt_text, row.code, row.notes, row.language, row.provider, row.model].join('\n');
  replaceEntry(vault, 'prompt', promptId, row.title, body, tags);
}

const fileIndexRow = z.object({
  name: z.string(),
  extension: z.string(),
  notes: z.string(),
  project_types: z.string(),
});

/** Indexes name, notes, tags, project types and the zip's INTERNAL file list. */
export function indexFile(vault: Vault, fileId: string): void {
  const row = vault.db.get(
    fileIndexRow,
    'SELECT name, extension, notes, project_types FROM files WHERE id = ?',
    [fileId],
  );
  if (!row) {
    removeFromIndex(vault, fileId);
    return;
  }
  const tags = vault.db
    .all(
      z.object({ name: z.string() }),
      `SELECT t.name FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = ?`,
      [fileId],
    )
    .map((t) => t.name)
    .join(' ');
  const entries = vault.db
    .all(z.object({ path: z.string() }), 'SELECT path FROM zip_entries WHERE file_id = ? ORDER BY idx', [fileId])
    .map((e) => e.path)
    .join('\n');
  const projectTypes = z
    .array(z.object({ type: z.string() }))
    .catch([])
    .parse(JSON.parse(row.project_types) as unknown)
    .map((p) => p.type)
    .join(' ');
  const body = [row.notes, projectTypes, row.extension, entries].join('\n');
  replaceEntry(vault, 'file', fileId, row.name, body, tags);
}

const hitRow = z.object({
  kind: z.enum(['prompt', 'file']),
  ref_id: z.string(),
  title: z.string(),
  snippet: z.string(),
  rank: z.number(),
});

export interface SearchOptions {
  q: string;
  kind?: SearchKind | undefined;
  limit?: number | undefined;
}

export function search(vault: Vault, options: SearchOptions): SearchHit[] {
  const match = buildMatchQuery(options.q);
  if (match === null) return [];
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const kindClause = options.kind ? 'AND kind = ?' : '';
  const params = [SNIPPET_START, SNIPPET_END, match, ...(options.kind ? [options.kind] : []), limit];
  const rows = vault.db.all(
    hitRow,
    `SELECT kind, ref_id, title,
            snippet(search_index, -1, ?, ?, '…', 14) AS snippet,
            bm25(search_index, 0.0, 0.0, 10.0, 1.0, 5.0) AS rank
       FROM search_index
      WHERE search_index MATCH ? ${kindClause}
      ORDER BY rank
      LIMIT ?`,
    params,
  );
  return rows.map((row) => ({
    kind: row.kind,
    id: row.ref_id,
    title: row.title,
    snippet: row.snippet,
    rank: row.rank,
  }));
}

/** Drops and rebuilds the whole index from the source tables (self-healing). */
export function rebuildIndex(vault: Vault): { prompts: number; files: number } {
  const promptIds = vault.db.all(z.object({ id: z.string() }), 'SELECT id FROM prompts').map((r) => r.id);
  const fileIds = vault.db.all(z.object({ id: z.string() }), 'SELECT id FROM files').map((r) => r.id);
  vault.db.transaction(() => {
    vault.db.run('DELETE FROM search_index');
    for (const id of promptIds) indexPrompt(vault, id);
    for (const id of fileIds) indexFile(vault, id);
  });
  return { prompts: promptIds.length, files: fileIds.length };
}
