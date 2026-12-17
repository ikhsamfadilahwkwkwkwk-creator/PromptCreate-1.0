import { z } from 'zod';
import { AppError } from '../errors.js';
import type { Db } from './database.js';

interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Append-only list. NEVER edit a released migration: add a new one so existing
 * vaults upgrade in place without losing data.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'initial schema',
    sql: `
      CREATE TABLE prompts (
        id              TEXT PRIMARY KEY,
        title           TEXT NOT NULL,
        notes           TEXT NOT NULL DEFAULT '',
        current_version INTEGER NOT NULL,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL
      );

      CREATE TABLE prompt_versions (
        prompt_id   TEXT NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
        version     INTEGER NOT NULL,
        prompt_text TEXT NOT NULL,
        code        TEXT NOT NULL,
        language    TEXT NOT NULL,
        provider    TEXT NOT NULL,
        model       TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        PRIMARY KEY (prompt_id, version)
      );

      CREATE TABLE tags (
        id   INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE COLLATE NOCASE
      );

      CREATE TABLE prompt_tags (
        prompt_id TEXT    NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
        tag_id    INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        PRIMARY KEY (prompt_id, tag_id)
      );

      CREATE TABLE files (
        id                 TEXT PRIMARY KEY,
        name               TEXT NOT NULL,
        original_name      TEXT NOT NULL,
        extension          TEXT NOT NULL,
        kind               TEXT NOT NULL CHECK (kind IN ('zip', 'script', 'other')),
        size               INTEGER NOT NULL,
        sha256             TEXT NOT NULL,
        status             TEXT NOT NULL CHECK (status IN ('inbox', 'filed')),
        folder             TEXT NOT NULL DEFAULT '',
        notes              TEXT NOT NULL DEFAULT '',
        project_types      TEXT NOT NULL DEFAULT '[]',
        inspect_status     TEXT NOT NULL CHECK (inspect_status IN ('ok', 'corrupt', 'unreadable', 'not_applicable')),
        inspect_error      TEXT,
        entry_count        INTEGER NOT NULL DEFAULT 0,
        unsafe_entry_count INTEGER NOT NULL DEFAULT 0,
        created_at         TEXT NOT NULL,
        updated_at         TEXT NOT NULL
      );
      CREATE INDEX idx_files_sha256 ON files (sha256);
      -- Two records can never claim the same on-disk location (case-insensitive,
      -- so it is also safe on case-insensitive filesystems).
      CREATE UNIQUE INDEX idx_files_location ON files (status, folder, name COLLATE NOCASE);

      CREATE TABLE file_tags (
        file_id TEXT    NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        tag_id  INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
        PRIMARY KEY (file_id, tag_id)
      );

      CREATE TABLE zip_entries (
        file_id         TEXT    NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        idx             INTEGER NOT NULL,
        path            TEXT    NOT NULL,
        size            INTEGER NOT NULL,
        compressed_size INTEGER NOT NULL,
        is_directory    INTEGER NOT NULL,
        unsafe          INTEGER NOT NULL,
        PRIMARY KEY (file_id, idx)
      );

      CREATE TABLE rules (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        enabled    INTEGER NOT NULL DEFAULT 1,
        position   INTEGER NOT NULL,
        conditions TEXT NOT NULL,
        actions    TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      -- Maintained by application code (see services/search.ts).
      CREATE VIRTUAL TABLE search_index USING fts5(
        kind UNINDEXED,
        ref_id UNINDEXED,
        title,
        body,
        tags,
        tokenize = 'unicode61 remove_diacritics 2'
      );
    `,
  },
];

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

const versionRow = z.object({ user_version: z.number() });

export function migrate(db: Db): void {
  const current = db.get(versionRow, 'PRAGMA user_version')?.user_version ?? 0;
  if (current > LATEST_SCHEMA_VERSION) {
    throw new AppError(
      500,
      'database_too_new',
      `This vault was created by a newer PromptCrate (schema v${current}, this app supports v${LATEST_SCHEMA_VERSION}). Update the app instead of opening it.`,
    );
  }
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.exec(`PRAGMA user_version = ${migration.version}`);
    });
  }
}
