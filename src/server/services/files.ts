import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Transform, type Readable, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import {
  fileKindSchema,
  fileStatusSchema,
  inspectStatusSchema,
  projectTypeHitSchema,
  updateFileSchema,
  type DuplicateGroup,
  type FileKind,
  type FileRecord,
  type FileStatus,
  type InspectStatus,
  type ProjectTypeHit,
  type UpdateFileInput,
  type ZipEntry,
} from '../../shared/schemas.js';
import { badRequest, conflict, isNodeError, notFound, tooLarge } from '../errors.js';
import { moveNoClobber, renameNoClobber } from '../fs/atomic.js';
import {
  pathExists,
  resolveInsideReal,
  sanitizeFilename,
  sanitizeFolderPath,
  splitName,
  withCounter,
} from '../fs/safe-path.js';
import { newId, nowIso, placeholders } from '../util.js';
import { directoryFor, filePathFor, type Vault } from '../vault.js';
import { detectProjectTypes, isScriptExtension } from './project-detect.js';
import { indexFile, removeFromIndex } from './search.js';
import { addFileTags, getFileTags, getFileTagsFor, pruneUnusedTags, setFileTags } from './tags.js';
import { inspectZip, type ZipInspection } from './zip.js';

/* ------------------------------------------------------------------ */
/* Row mapping                                                         */
/* ------------------------------------------------------------------ */

const fileRow = z.object({
  id: z.string(),
  name: z.string(),
  original_name: z.string(),
  extension: z.string(),
  kind: fileKindSchema,
  size: z.number(),
  sha256: z.string(),
  status: fileStatusSchema,
  folder: z.string(),
  notes: z.string(),
  project_types: z.string(),
  inspect_status: inspectStatusSchema,
  inspect_error: z.string().nullable(),
  entry_count: z.number(),
  unsafe_entry_count: z.number(),
  created_at: z.string(),
  updated_at: z.string(),
  duplicate_count: z.number(),
});

type FileRow = z.infer<typeof fileRow>;

const SELECT_FILE = `
  SELECT f.*,
         (SELECT COUNT(*) FROM files d WHERE d.sha256 = f.sha256 AND d.id <> f.id) AS duplicate_count
    FROM files f`;

const projectTypesParser = z.array(projectTypeHitSchema).catch([]);

function toRecord(row: FileRow, tags: string[]): FileRecord {
  return {
    id: row.id,
    name: row.name,
    originalName: row.original_name,
    extension: row.extension,
    kind: row.kind,
    size: row.size,
    sha256: row.sha256,
    status: row.status,
    folder: row.folder,
    notes: row.notes,
    tags,
    projectTypes: projectTypesParser.parse(JSON.parse(row.project_types) as unknown),
    inspectStatus: row.inspect_status,
    inspectError: row.inspect_error,
    entryCount: row.entry_count,
    unsafeEntryCount: row.unsafe_entry_count,
    duplicateCount: row.duplicate_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getFile(vault: Vault, id: string): FileRecord {
  const row = vault.db.get(fileRow, `${SELECT_FILE} WHERE f.id = ?`, [id]);
  if (!row) throw notFound('File');
  return toRecord(row, getFileTags(vault, id));
}

export interface ListFilesOptions {
  status?: FileStatus | undefined;
  folder?: string | undefined;
  tag?: string | undefined;
  kind?: FileKind | undefined;
}

export function listFiles(vault: Vault, options: ListFilesOptions = {}): FileRecord[] {
  const clauses: string[] = [];
  const params: string[] = [];
  if (options.status) {
    clauses.push('f.status = ?');
    params.push(options.status);
  }
  if (options.folder !== undefined) {
    clauses.push('f.folder = ?');
    params.push(sanitizeFolderPath(options.folder));
  }
  if (options.kind) {
    clauses.push('f.kind = ?');
    params.push(options.kind);
  }
  if (options.tag) {
    clauses.push(
      'EXISTS (SELECT 1 FROM file_tags ft JOIN tags t ON t.id = ft.tag_id WHERE ft.file_id = f.id AND t.name = ?)',
    );
    params.push(options.tag);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = vault.db.all(fileRow, `${SELECT_FILE} ${where} ORDER BY f.created_at DESC, f.rowid DESC`, params);
  const tags = getFileTagsFor(vault, rows.map((r) => r.id));
  return rows.map((row) => toRecord(row, tags.get(row.id) ?? []));
}

export function absolutePathOf(vault: Vault, file: Pick<FileRecord, 'status' | 'folder' | 'name'>): string {
  return filePathFor(vault, file.status, file.folder, file.name);
}

/* ------------------------------------------------------------------ */
/* Naming                                                              */
/* ------------------------------------------------------------------ */

const lowerKey = (folder: string, name: string): string => `${folder}\u0000${name.toLowerCase()}`;

/**
 * First name that is free BOTH in the database and on disk. `reserved` lets a
 * caller planning several moves at once avoid handing out the same name twice.
 */
export async function pickFreeName(
  vault: Vault,
  status: FileStatus,
  folder: string,
  desired: string,
  reserved: ReadonlySet<string> = new Set(),
): Promise<string> {
  const dir = directoryFor(vault, status, folder);
  const dbFolder = status === 'inbox' ? '' : folder;
  // Walk numbered candidates until DB, disk and the caller's reservations are all clear.
  for (let counter = 0; counter < 10_000; counter += 1) {
    const candidate = withCounter(desired, counter);
    if (reserved.has(lowerKey(dbFolder, candidate))) continue;
    const inDb = vault.db.get(
      z.object({ n: z.number() }),
      'SELECT COUNT(*) AS n FROM files WHERE status = ? AND folder = ? AND name = ? COLLATE NOCASE',
      [status, dbFolder, candidate],
    );
    if ((inDb?.n ?? 0) > 0) continue;
    if (await pathExists(path.join(dir, candidate))) continue;
    return candidate;
  }
  throw conflict('Could not find a free file name', 'name_exhausted');
}

export const reservationKey = lowerKey;

/* ------------------------------------------------------------------ */
/* Analysis (kind, zip listing, project types)                         */
/* ------------------------------------------------------------------ */

export interface Analysis {
  extension: string;
  kind: FileKind;
  inspectStatus: InspectStatus;
  inspectError: string | null;
  entries: ZipEntry[];
  entryCount: number;
  unsafeEntryCount: number;
  projectTypes: ProjectTypeHit[];
}

async function readHead(filePath: string, bytes: number): Promise<Buffer> {
  const handle = await fs.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

const isZipMagic = (head: Buffer): boolean =>
  head.length >= 4 &&
  head[0] === 0x50 &&
  head[1] === 0x4b &&
  ((head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06));

/** Works out what a file is without extracting or executing anything. */
export async function analyzeFile(filePath: string, name: string): Promise<Analysis> {
  const { ext } = splitName(name);
  let head: Buffer;
  try {
    head = await readHead(filePath, 4);
  } catch (error) {
    const code = isNodeError(error) ? (error.code ?? 'unknown') : 'unknown';
    return {
      extension: ext,
      kind: ext === 'zip' ? 'zip' : isScriptExtension(ext) ? 'script' : 'other',
      inspectStatus: 'unreadable',
      inspectError: `File could not be read (${code})`,
      entries: [],
      entryCount: 0,
      unsafeEntryCount: 0,
      projectTypes: detectProjectTypes([name]),
    };
  }

  if (ext === 'zip' || isZipMagic(head)) {
    const inspection: ZipInspection = await inspectZip(filePath);
    return {
      extension: ext,
      kind: 'zip',
      inspectStatus: inspection.status,
      inspectError: inspection.error,
      entries: inspection.entries,
      entryCount: inspection.entryCount,
      unsafeEntryCount: inspection.unsafeCount,
      projectTypes: detectProjectTypes(inspection.entries.map((e) => e.path)),
    };
  }
  return {
    extension: ext,
    kind: isScriptExtension(ext) ? 'script' : 'other',
    inspectStatus: 'not_applicable',
    inspectError: null,
    entries: [],
    entryCount: 0,
    unsafeEntryCount: 0,
    projectTypes: detectProjectTypes([name]),
  };
}

function storeAnalysis(vault: Vault, fileId: string, analysis: Analysis): void {
  vault.db.run(
    `UPDATE files SET extension = ?, kind = ?, project_types = ?, inspect_status = ?, inspect_error = ?,
                      entry_count = ?, unsafe_entry_count = ? WHERE id = ?`,
    [
      analysis.extension,
      analysis.kind,
      JSON.stringify(analysis.projectTypes),
      analysis.inspectStatus,
      analysis.inspectError,
      analysis.entryCount,
      analysis.unsafeEntryCount,
      fileId,
    ],
  );
  vault.db.run('DELETE FROM zip_entries WHERE file_id = ?', [fileId]);
  analysis.entries.forEach((entry, idx) => {
    vault.db.run(
      `INSERT INTO zip_entries (file_id, idx, path, size, compressed_size, is_directory, unsafe)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [fileId, idx, entry.path, entry.size, entry.compressedSize, entry.isDirectory ? 1 : 0, entry.unsafe ? 1 : 0],
    );
  });
}

/* ------------------------------------------------------------------ */
/* Insertion                                                           */
/* ------------------------------------------------------------------ */

export interface NewFileData {
  id?: string;
  name: string;
  originalName: string;
  size: number;
  sha256: string;
  status: FileStatus;
  folder: string;
  notes?: string;
  tags?: readonly string[];
  analysis: Analysis;
  createdAt?: string;
}

/** Inserts the row, zip listing, tags and search entry atomically. */
export function insertFileRecord(vault: Vault, data: NewFileData): string {
  const id = data.id ?? newId();
  const now = nowIso();
  vault.db.transaction(() => {
    vault.db.run(
      `INSERT INTO files (id, name, original_name, extension, kind, size, sha256, status, folder, notes,
                          project_types, inspect_status, inspect_error, entry_count, unsafe_entry_count,
                          created_at, updated_at)
       VALUES (?, ?, ?, '', 'other', ?, ?, ?, ?, ?, '[]', 'not_applicable', NULL, 0, 0, ?, ?)`,
      [
        id,
        data.name,
        data.originalName,
        data.size,
        data.sha256,
        data.status,
        data.status === 'inbox' ? '' : data.folder,
        data.notes ?? '',
        data.createdAt ?? now,
        now,
      ],
    );
    storeAnalysis(vault, id, data.analysis);
    if (data.tags && data.tags.length > 0) setFileTags(vault, id, data.tags);
    indexFile(vault, id);
  });
  return id;
}

class Meter extends Transform {
  size = 0;
  private readonly hash = createHash('sha256');
  private readonly maxBytes: number;

  constructor(maxBytes: number) {
    super();
    this.maxBytes = maxBytes;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.size += chunk.length;
    if (this.size > this.maxBytes) {
      callback(tooLarge(`File is larger than the ${Math.floor(this.maxBytes / (1024 * 1024))} MB limit`));
      return;
    }
    this.hash.update(chunk);
    callback(null, chunk);
  }

  digest(): string {
    return this.hash.digest('hex');
  }
}

export interface IngestOptions {
  originalName: string;
  maxBytes: number;
}

export interface IngestResult {
  file: FileRecord;
  /** Other vault files whose SHA-256 is identical to the new one. */
  duplicates: FileRecord[];
}

/**
 * Streams an upload into the vault: hash + size-limit while writing to a temp
 * file, inspect it, then publish atomically into the inbox. A failure at any
 * point leaves no partial file and no orphan database row.
 */
export async function ingestStream(vault: Vault, source: Readable, options: IngestOptions): Promise<IngestResult> {
  const name = sanitizeFilename(options.originalName);
  const tmp = path.join(vault.tmpDir, `.pc-tmp-${randomUUID()}`);
  const meter = new Meter(options.maxBytes);
  try {
    await pipeline(source, meter, createWriteStream(tmp, { flags: 'wx', mode: 0o600 }));
    if (meter.size === 0) throw badRequest('Empty files are not stored', 'empty_file');
    const handle = await fs.open(tmp, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }

    const analysis = await analyzeFile(tmp, name);
    const sha256 = meter.digest();
    const duplicates = vault.db
      .all(z.object({ id: z.string() }), 'SELECT id FROM files WHERE sha256 = ?', [sha256])
      .map((row) => getFile(vault, row.id));

    const desired = await pickFreeName(vault, 'inbox', '', name);
    const finalName = await moveNoClobber(tmp, vault.inboxDir, desired);
    let id: string;
    try {
      id = insertFileRecord(vault, {
        name: finalName,
        originalName: options.originalName.slice(0, 255),
        size: meter.size,
        sha256,
        status: 'inbox',
        folder: '',
        analysis,
      });
    } catch (error) {
      await fs.rm(path.join(vault.inboxDir, finalName), { force: true });
      throw error;
    }
    return { file: getFile(vault, id), duplicates };
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

/** Convenience wrapper: copies a local file into the inbox (the original is untouched). */
export async function ingestPath(
  vault: Vault,
  srcPath: string,
  options: { originalName?: string; maxBytes?: number } = {},
): Promise<IngestResult> {
  return ingestStream(vault, createReadStream(srcPath), {
    originalName: options.originalName ?? path.basename(srcPath),
    maxBytes: options.maxBytes ?? Number.MAX_SAFE_INTEGER,
  });
}

/* ------------------------------------------------------------------ */
/* Peek, re-inspect, duplicates, folders                               */
/* ------------------------------------------------------------------ */

const entryRow = z.object({
  path: z.string(),
  size: z.number(),
  compressed_size: z.number(),
  is_directory: z.number(),
  unsafe: z.number(),
});

/** The stored zip listing ("peek") — no file access, nothing extracted. */
export function getZipEntries(vault: Vault, fileId: string): ZipEntry[] {
  getFile(vault, fileId);
  return vault.db
    .all(entryRow, 'SELECT path, size, compressed_size, is_directory, unsafe FROM zip_entries WHERE file_id = ? ORDER BY idx', [
      fileId,
    ])
    .map((row) => ({
      path: row.path,
      size: row.size,
      compressedSize: row.compressed_size,
      isDirectory: row.is_directory === 1,
      unsafe: row.unsafe === 1,
    }));
}

/** Re-reads the file (e.g. after it was locked earlier) and refreshes the listing and detection. */
export async function reinspectFile(vault: Vault, id: string): Promise<FileRecord> {
  const file = getFile(vault, id);
  const analysis = await analyzeFile(absolutePathOf(vault, file), file.name);
  vault.db.transaction(() => {
    storeAnalysis(vault, id, analysis);
    indexFile(vault, id);
  });
  return getFile(vault, id);
}

export function findDuplicateGroups(vault: Vault): DuplicateGroup[] {
  const hashes = vault.db.all(
    z.object({ sha256: z.string(), size: z.number() }),
    'SELECT sha256, MAX(size) AS size FROM files GROUP BY sha256 HAVING COUNT(*) > 1 ORDER BY size DESC',
  );
  return hashes.map(({ sha256, size }) => ({
    sha256,
    size,
    files: vault.db
      .all(z.object({ id: z.string() }), 'SELECT id FROM files WHERE sha256 = ? ORDER BY created_at, rowid', [sha256])
      .map((row) => getFile(vault, row.id)),
  }));
}

export interface FolderSummary {
  folder: string;
  count: number;
}

export function listFolders(vault: Vault): FolderSummary[] {
  return vault.db.all(
    z.object({ folder: z.string(), count: z.number() }),
    "SELECT folder, COUNT(*) AS count FROM files WHERE status = 'filed' GROUP BY folder ORDER BY folder COLLATE NOCASE",
  );
}

/* ------------------------------------------------------------------ */
/* Rename / tag / notes                                                */
/* ------------------------------------------------------------------ */

async function assertOnDisk(vault: Vault, file: FileRecord): Promise<string> {
  const full = absolutePathOf(vault, file);
  if (!(await pathExists(full))) {
    throw conflict(`"${file.name}" is missing from the vault folder (was it moved or deleted outside PromptCrate?)`, 'file_missing');
  }
  return full;
}

export async function updateFile(vault: Vault, id: string, input: UpdateFileInput): Promise<FileRecord> {
  const patch = updateFileSchema.parse(input);
  const file = getFile(vault, id);

  let newName = file.name;
  if (patch.name !== undefined) {
    newName = sanitizeFilename(patch.name, file.name);
    if (newName.toLowerCase() !== file.name.toLowerCase() || newName !== file.name) {
      const dbFolder = file.status === 'inbox' ? '' : file.folder;
      const taken = vault.db.get(
        z.object({ n: z.number() }),
        'SELECT COUNT(*) AS n FROM files WHERE status = ? AND folder = ? AND name = ? COLLATE NOCASE AND id <> ?',
        [file.status, dbFolder, newName, id],
      );
      const dir = directoryFor(vault, file.status, file.folder);
      const onDisk =
        newName.toLowerCase() !== file.name.toLowerCase() && (await pathExists(path.join(dir, newName)));
      if ((taken?.n ?? 0) > 0 || onDisk) throw conflict(`A file named "${newName}" already exists here`, 'name_taken');
    }
  }

  let renamedOnDisk = false;
  const oldPath = absolutePathOf(vault, file);
  if (newName !== file.name) {
    await assertOnDisk(vault, file);
    newName = await renameNoClobber(oldPath, newName);
    renamedOnDisk = true;
  }

  try {
    vault.db.transaction(() => {
      vault.db.run('UPDATE files SET name = ?, notes = ?, updated_at = ? WHERE id = ?', [
        newName,
        patch.notes ?? file.notes,
        nowIso(),
        id,
      ]);
      if (patch.name !== undefined && newName !== file.name) {
        const { ext } = splitName(newName);
        vault.db.run('UPDATE files SET extension = ? WHERE id = ?', [ext, id]);
      }
      if (patch.tags !== undefined) setFileTags(vault, id, patch.tags);
      indexFile(vault, id);
    });
  } catch (error) {
    if (renamedOnDisk) await renameNoClobber(path.join(path.dirname(oldPath), newName), file.name).catch(() => undefined);
    throw error;
  }
  if (patch.tags !== undefined) pruneUnusedTags(vault);
  return getFile(vault, id);
}

export function addTagsToFile(vault: Vault, id: string, tags: readonly string[]): void {
  getFile(vault, id);
  vault.db.transaction(() => {
    addFileTags(vault, id, tags);
    vault.db.run('UPDATE files SET updated_at = ? WHERE id = ?', [nowIso(), id]);
    indexFile(vault, id);
  });
}

/* ------------------------------------------------------------------ */
/* Move & delete                                                       */
/* ------------------------------------------------------------------ */

/**
 * Moves a file into a library folder. The disk move is atomic and never
 * overwrites; if the database update fails afterwards the file is moved back.
 */
export async function moveFile(vault: Vault, id: string, folderInput: string): Promise<FileRecord> {
  const folder = sanitizeFolderPath(folderInput);
  const file = getFile(vault, id);
  if (file.status === 'filed' && file.folder === folder) return file;

  const src = await assertOnDisk(vault, file);
  const destDir = await resolveInsideReal(vault.libraryDir, folder);
  const desired = await pickFreeName(vault, 'filed', folder, file.name);
  const finalName = await moveNoClobber(src, destDir, desired);

  try {
    vault.db.transaction(() => {
      vault.db.run("UPDATE files SET status = 'filed', folder = ?, name = ?, updated_at = ? WHERE id = ?", [
        folder,
        finalName,
        nowIso(),
        id,
      ]);
      indexFile(vault, id);
    });
  } catch (error) {
    // Put the file back exactly where it was.
    await moveNoClobber(path.join(destDir, finalName), path.dirname(src), path.basename(src)).catch(() => undefined);
    throw error;
  }
  return getFile(vault, id);
}

/** Removes the record and moves the file into <data>/trash (recoverable; never hard-deleted). */
export async function deleteFile(vault: Vault, id: string): Promise<void> {
  const file = getFile(vault, id);
  const src = absolutePathOf(vault, file);
  let trashedAs: string | null = null;
  if (await pathExists(src)) {
    const stamp = nowIso().replace(/[:.]/g, '-');
    trashedAs = await moveNoClobber(src, vault.trashDir, `${stamp}_${id.slice(0, 8)}_${file.name}`);
  }
  try {
    vault.db.transaction(() => {
      vault.db.run('DELETE FROM files WHERE id = ?', [id]);
      removeFromIndex(vault, id);
    });
  } catch (error) {
    if (trashedAs !== null) {
      await moveNoClobber(path.join(vault.trashDir, trashedAs), path.dirname(src), file.name).catch(() => undefined);
    }
    throw error;
  }
  pruneUnusedTags(vault);
}

export function countFiles(vault: Vault): number {
  return vault.db.get(z.object({ n: z.number() }), 'SELECT COUNT(*) AS n FROM files')?.n ?? 0;
}

export function filesByIds(vault: Vault, ids: readonly string[]): FileRecord[] {
  if (ids.length === 0) return [];
  const rows = vault.db.all(fileRow, `${SELECT_FILE} WHERE f.id IN (${placeholders(ids.length)})`, [...ids]);
  const tags = getFileTagsFor(vault, rows.map((r) => r.id));
  return rows.map((row) => toRecord(row, tags.get(row.id) ?? []));
}

export function fileExists(vault: Vault, id: string): boolean {
  return vault.db.get(z.object({ id: z.string() }), 'SELECT id FROM files WHERE id = ?', [id]) !== undefined;
}
