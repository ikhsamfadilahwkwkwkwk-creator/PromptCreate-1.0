import { z } from 'zod';
import type { Vault } from '../vault.js';
import { placeholders } from '../util.js';

/** Trims, collapses whitespace and removes case-insensitive duplicates (first spelling wins). */
export function normalizeTagNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of names) {
    const name = raw.replace(/\s+/g, ' ').trim();
    if (name === '') continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(name);
  }
  return result;
}

const idRow = z.object({ id: z.number() });
const nameRow = z.object({ name: z.string() });

/** Returns tag ids for the names, creating missing tags. Must run inside a transaction. */
export function ensureTagIds(vault: Vault, names: readonly string[]): number[] {
  const ids: number[] = [];
  for (const name of normalizeTagNames(names)) {
    vault.db.run('INSERT OR IGNORE INTO tags (name) VALUES (?)', [name]);
    const row = vault.db.get(idRow, 'SELECT id FROM tags WHERE name = ?', [name]);
    if (row) ids.push(row.id);
  }
  return ids;
}

type TagTable = 'prompt_tags' | 'file_tags';
type TagOwnerColumn = 'prompt_id' | 'file_id';

const TABLES: Record<TagTable, TagOwnerColumn> = {
  prompt_tags: 'prompt_id',
  file_tags: 'file_id',
};

function replaceTags(vault: Vault, table: TagTable, ownerId: string, names: readonly string[]): void {
  const column = TABLES[table];
  vault.db.transaction(() => {
    vault.db.run(`DELETE FROM ${table} WHERE ${column} = ?`, [ownerId]);
    for (const tagId of ensureTagIds(vault, names)) {
      vault.db.run(`INSERT OR IGNORE INTO ${table} (${column}, tag_id) VALUES (?, ?)`, [ownerId, tagId]);
    }
  });
}

function addTags(vault: Vault, table: TagTable, ownerId: string, names: readonly string[]): void {
  const column = TABLES[table];
  vault.db.transaction(() => {
    for (const tagId of ensureTagIds(vault, names)) {
      vault.db.run(`INSERT OR IGNORE INTO ${table} (${column}, tag_id) VALUES (?, ?)`, [ownerId, tagId]);
    }
  });
}

function readTags(vault: Vault, table: TagTable, ownerId: string): string[] {
  const column = TABLES[table];
  return vault.db
    .all(
      nameRow,
      `SELECT t.name FROM ${table} x JOIN tags t ON t.id = x.tag_id WHERE x.${column} = ? ORDER BY t.name COLLATE NOCASE`,
      [ownerId],
    )
    .map((row) => row.name);
}

/** Tags for many owners in a single query. */
function readTagsFor(vault: Vault, table: TagTable, ownerIds: readonly string[]): Map<string, string[]> {
  const column = TABLES[table];
  const result = new Map<string, string[]>();
  if (ownerIds.length === 0) return result;
  const rows = vault.db.all(
    z.object({ owner: z.string(), name: z.string() }),
    `SELECT x.${column} AS owner, t.name AS name FROM ${table} x JOIN tags t ON t.id = x.tag_id
     WHERE x.${column} IN (${placeholders(ownerIds.length)}) ORDER BY t.name COLLATE NOCASE`,
    [...ownerIds],
  );
  for (const row of rows) {
    const list = result.get(row.owner);
    if (list) list.push(row.name);
    else result.set(row.owner, [row.name]);
  }
  return result;
}

export const setPromptTags = (v: Vault, id: string, names: readonly string[]): void => {
  replaceTags(v, 'prompt_tags', id, names);
};
export const getPromptTags = (v: Vault, id: string): string[] => readTags(v, 'prompt_tags', id);
export const getPromptTagsFor = (v: Vault, ids: readonly string[]): Map<string, string[]> =>
  readTagsFor(v, 'prompt_tags', ids);

export const setFileTags = (v: Vault, id: string, names: readonly string[]): void => {
  replaceTags(v, 'file_tags', id, names);
};
export const addFileTags = (v: Vault, id: string, names: readonly string[]): void => {
  addTags(v, 'file_tags', id, names);
};
export const getFileTags = (v: Vault, id: string): string[] => readTags(v, 'file_tags', id);
export const getFileTagsFor = (v: Vault, ids: readonly string[]): Map<string, string[]> =>
  readTagsFor(v, 'file_tags', ids);

/** Deletes tags that no prompt or file uses any more. */
export function pruneUnusedTags(vault: Vault): void {
  vault.db.run(
    `DELETE FROM tags WHERE id NOT IN (SELECT tag_id FROM prompt_tags)
                        AND id NOT IN (SELECT tag_id FROM file_tags)`,
  );
}

export interface TagUsage {
  name: string;
  promptCount: number;
  fileCount: number;
}

export function listTags(vault: Vault): TagUsage[] {
  return vault.db.all(
    z.object({ name: z.string(), promptCount: z.number(), fileCount: z.number() }),
    `SELECT t.name AS name,
            (SELECT COUNT(*) FROM prompt_tags pt WHERE pt.tag_id = t.id) AS promptCount,
            (SELECT COUNT(*) FROM file_tags ft WHERE ft.tag_id = t.id)   AS fileCount
       FROM tags t ORDER BY t.name COLLATE NOCASE`,
  );
}
