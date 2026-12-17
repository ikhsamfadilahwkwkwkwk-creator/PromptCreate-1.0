import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  fileStatusSchema,
  idSchema,
  isoDateSchema,
  ruleActionsSchema,
  ruleConditionsSchema,
  tagListSchema,
  type ExportResult,
  type ImportResult,
} from '../../shared/schemas.js';
import { LATEST_SCHEMA_VERSION } from '../db/migrations.js';
import { badRequest, conflict, errorMessage } from '../errors.js';
import { atomicWriteFile, copyNoClobber, ensureDir } from '../fs/atomic.js';
import { sha256File } from '../fs/hash.js';
import {
  isInside,
  pathExists,
  resolveInside,
  resolveInsideReal,
  sanitizeFilename,
  sanitizeFolderPath,
} from '../fs/safe-path.js';
import type { Vault } from '../vault.js';
import { analyzeFile, absolutePathOf, fileExists, insertFileRecord, listFiles, pickFreeName } from './files.js';
import { getPrompt, getVersion, insertPromptRecord, listPrompts, promptExists } from './prompts.js';
import { createRule, listRules } from './rules.js';
import { rebuildIndex } from './search.js';

const FORMAT = 'promptcrate-export';
const FORMAT_VERSION = 1;
const MAX_MANIFEST_BYTES = 256 * 1024 * 1024;

/* ------------------------------------------------------------------ */
/* Manifest (vault.json) — validated on import, never trusted          */
/* ------------------------------------------------------------------ */

const manifestVersionSchema = z.object({
  version: z.number().int().positive(),
  promptText: z.string(),
  code: z.string(),
  language: z.string(),
  provider: z.string(),
  model: z.string(),
  createdAt: isoDateSchema,
});

const manifestPromptSchema = z.object({
  id: idSchema,
  title: z.string().min(1),
  notes: z.string(),
  tags: tagListSchema,
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
  currentVersion: z.number().int().positive(),
  versions: z.array(manifestVersionSchema).min(1),
  /** Human-readable copy of the prompt inside the export (informational). */
  folder: z.string().optional(),
});

const manifestFileSchema = z.object({
  id: idSchema,
  name: z.string().min(1),
  originalName: z.string(),
  status: fileStatusSchema,
  folder: z.string(),
  notes: z.string(),
  tags: tagListSchema,
  size: z.number().int().nonnegative(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: isoDateSchema,
  /** Location inside the export folder; null when the file was missing at export time. */
  relPath: z.string().nullable(),
});

const manifestRuleSchema = z.object({
  name: z.string().min(1),
  enabled: z.boolean(),
  position: z.number().int(),
  conditions: ruleConditionsSchema,
  actions: ruleActionsSchema,
});

export const manifestSchema = z.object({
  format: z.literal(FORMAT),
  formatVersion: z.number().int().positive(),
  schemaVersion: z.number().int().nonnegative(),
  exportedAt: isoDateSchema,
  prompts: z.array(manifestPromptSchema),
  files: z.array(manifestFileSchema),
  rules: z.array(manifestRuleSchema),
});

type Manifest = z.infer<typeof manifestSchema>;

/* ------------------------------------------------------------------ */
/* Export                                                              */
/* ------------------------------------------------------------------ */

const LANGUAGE_EXTENSIONS: Readonly<Record<string, string>> = {
  typescript: 'ts', javascript: 'js', python: 'py', rust: 'rs', golang: 'go', go: 'go', java: 'java',
  csharp: 'cs', 'c#': 'cs', cpp: 'cpp', 'c++': 'cpp', c: 'c', ruby: 'rb', php: 'php', swift: 'swift',
  kotlin: 'kt', bash: 'sh', shell: 'sh', sh: 'sh', powershell: 'ps1', sql: 'sql', html: 'html', css: 'css',
  json: 'json', yaml: 'yaml', markdown: 'md',
};

function codeExtension(language: string): string {
  const key = language.trim().toLowerCase();
  const mapped = LANGUAGE_EXTENSIONS[key];
  if (mapped) return mapped;
  return /^[a-z0-9]{1,8}$/.test(key) ? key : 'txt';
}

function promptFolderName(title: string, id: string): string {
  const slug = sanitizeFilename(title, 'prompt')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return `${slug === '' ? 'prompt' : slug}-${id.slice(0, 8)}`;
}

export interface ExportOptions {
  /** Target folder. Must not exist, or must be empty. */
  dir: string;
}

/**
 * Writes a self-describing backup:
 *   vault.json                      full metadata (prompts + all versions, files, tags, rules)
 *   prompts/<slug>-<id>/vN.*        readable prompt & code files for every version
 *   library/<folder>/<file>         filed files in their folders
 *   inbox/<file>                    unsorted files
 * Built in a staging folder and renamed into place, so an interrupted export
 * never leaves something that looks like a complete backup.
 */
export async function exportVault(vault: Vault, options: ExportOptions): Promise<ExportResult> {
  const target = path.resolve(options.dir);
  // Never export into the live vault files, or to a folder that contains them.
  if (isInside(vault.filesDir, target) || isInside(target, vault.filesDir)) {
    throw badRequest('Choose an export folder outside the vault files', 'invalid_export_dir');
  }
  if (await pathExists(target)) {
    const stat = await fs.lstat(target);
    if (!stat.isDirectory() || (await fs.readdir(target)).length > 0) {
      throw conflict(`Export folder "${target}" already exists and is not empty`, 'export_dir_not_empty');
    }
  }
  const staging = `${target}.partial-${randomUUID().slice(0, 8)}`;
  const warnings: string[] = [];

  try {
    await ensureDir(staging);

    const prompts: Manifest['prompts'] = [];
    for (const summary of listPrompts(vault, { limit: 1000 })) {
      const prompt = getPrompt(vault, summary.id);
      const folder = promptFolderName(prompt.title, prompt.id);
      const versions: Manifest['prompts'][number]['versions'] = [];
      for (const meta of [...prompt.versions].sort((a, b) => a.version - b.version)) {
        const v = getVersion(vault, prompt.id, meta.version);
        versions.push({
          version: v.version,
          promptText: v.promptText,
          code: v.code,
          language: v.language,
          provider: v.provider,
          model: v.model,
          createdAt: v.createdAt,
        });
        const dir = resolveInside(staging, 'prompts', folder);
        const header = `# ${prompt.title} (v${v.version})\n\n- Provider: ${v.provider || '-'}\n- Model: ${v.model || '-'}\n- Language: ${v.language || '-'}\n- Saved: ${v.createdAt}\n\n---\n\n`;
        await atomicWriteFile(path.join(dir, `v${v.version}.prompt.md`), `${header}${v.promptText}\n`);
        if (v.code !== '') await atomicWriteFile(path.join(dir, `v${v.version}.code.${codeExtension(v.language)}`), v.code);
      }
      prompts.push({
        id: prompt.id,
        title: prompt.title,
        notes: prompt.notes,
        tags: prompt.tags,
        createdAt: prompt.createdAt,
        updatedAt: prompt.updatedAt,
        currentVersion: prompt.currentVersion,
        versions,
        folder: `prompts/${folder}`,
      });
    }

    const files: Manifest['files'] = [];
    for (const file of listFiles(vault)) {
      const source = absolutePathOf(vault, file);
      let relPath: string | null = null;
      if (!(await pathExists(source))) {
        warnings.push(`"${file.name}" is missing from the vault folder; only its metadata was exported`);
      } else {
        const section = file.status === 'inbox' ? 'inbox' : path.join('library', file.folder);
        const destDir = resolveInside(staging, section);
        const finalName = await copyNoClobber(source, destDir, file.name);
        const copied = path.join(destDir, finalName);
        if ((await sha256File(copied)) !== file.sha256) {
          warnings.push(`"${file.name}" changed on disk since it was imported (checksum differs from the recorded one)`);
        }
        relPath = path.relative(staging, copied).split(path.sep).join('/');
      }
      files.push({
        id: file.id,
        name: file.name,
        originalName: file.originalName,
        status: file.status,
        folder: file.folder,
        notes: file.notes,
        tags: file.tags,
        size: file.size,
        sha256: file.sha256,
        createdAt: file.createdAt,
        relPath,
      });
    }

    const rules = listRules(vault).map((r) => ({
      name: r.name,
      enabled: r.enabled,
      position: r.position,
      conditions: r.conditions,
      actions: r.actions,
    }));

    const manifest: Manifest = {
      format: FORMAT,
      formatVersion: FORMAT_VERSION,
      schemaVersion: LATEST_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      prompts,
      files,
      rules,
    };
    await atomicWriteFile(path.join(staging, 'vault.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await atomicWriteFile(
      path.join(staging, 'README.txt'),
      'PromptCrate export.\nvault.json holds all metadata; prompts/ and library/ are human-readable copies.\nRestore with: promptcrate import <this folder>\n',
    );

    await ensureDir(path.dirname(target));
    if (await pathExists(target)) await fs.rmdir(target); // empty directory we verified above
    await fs.rename(staging, target);
    return { dir: target, prompts: prompts.length, files: files.length, rules: rules.length, warnings };
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true });
    throw error;
  }
}

/* ------------------------------------------------------------------ */
/* Import                                                              */
/* ------------------------------------------------------------------ */

async function readManifest(dir: string): Promise<Manifest> {
  const manifestPath = path.join(dir, 'vault.json');
  let stat;
  try {
    stat = await fs.stat(manifestPath);
  } catch {
    throw badRequest('No vault.json found in that folder. Choose a folder created by a PromptCrate export.', 'not_an_export');
  }
  if (stat.size > MAX_MANIFEST_BYTES) throw badRequest('vault.json is too large', 'invalid_export');
  let json: unknown;
  try {
    json = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  } catch (error) {
    throw badRequest(`vault.json is not valid JSON: ${errorMessage(error)}`, 'invalid_export');
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw badRequest(
      `vault.json is not a valid PromptCrate export (${first ? `${first.path.join('.')}: ${first.message}` : 'unknown problem'})`,
      'invalid_export',
    );
  }
  if (parsed.data.formatVersion > FORMAT_VERSION || parsed.data.schemaVersion > LATEST_SCHEMA_VERSION) {
    throw badRequest(
      'This export was made by a newer PromptCrate. Update the app before importing it.',
      'export_too_new',
    );
  }
  return parsed.data;
}

/**
 * Merges an export into the vault. Idempotent: anything whose id already exists
 * is skipped, so re-running an import never duplicates or overwrites data.
 * Every path from vault.json is re-validated and every file is checksum-verified.
 */
export async function importVault(vault: Vault, dirInput: string): Promise<ImportResult> {
  const dir = path.resolve(dirInput);
  let stat;
  try {
    stat = await fs.stat(dir);
  } catch {
    throw badRequest(`Folder "${dir}" does not exist`, 'not_found');
  }
  if (!stat.isDirectory()) throw badRequest(`"${dir}" is not a folder`, 'not_a_directory');

  const manifest = await readManifest(dir);
  const result: ImportResult = {
    promptsAdded: 0,
    promptsSkipped: 0,
    filesAdded: 0,
    filesSkipped: 0,
    rulesAdded: 0,
    warnings: [],
  };

  for (const prompt of manifest.prompts) {
    if (promptExists(vault, prompt.id)) {
      result.promptsSkipped += 1;
      continue;
    }
    if (prompt.currentVersion !== prompt.versions.length) {
      result.warnings.push(`Skipped prompt "${prompt.title}": its version list is inconsistent`);
      result.promptsSkipped += 1;
      continue;
    }
    try {
      insertPromptRecord(vault, { ...prompt, versions: prompt.versions });
      result.promptsAdded += 1;
    } catch (error) {
      result.warnings.push(`Skipped prompt "${prompt.title}": ${errorMessage(error)}`);
      result.promptsSkipped += 1;
    }
  }

  for (const file of manifest.files) {
    if (fileExists(vault, file.id)) {
      result.filesSkipped += 1;
      continue;
    }
    if (file.relPath === null) {
      result.warnings.push(`Skipped "${file.name}": the export has no copy of this file`);
      result.filesSkipped += 1;
      continue;
    }
    let copiedTo: string | null = null;
    try {
      const source = resolveInside(dir, file.relPath);
      const sourceStat = await fs.lstat(source);
      if (!sourceStat.isFile()) throw badRequest('not a regular file', 'invalid_export');
      if ((await sha256File(source)) !== file.sha256) throw badRequest('checksum mismatch (file corrupted or edited)', 'checksum');

      const name = sanitizeFilename(file.name);
      const folder = file.status === 'inbox' ? '' : sanitizeFolderPath(file.folder);
      const destDir =
        file.status === 'inbox' ? vault.inboxDir : await resolveInsideReal(vault.libraryDir, folder);
      const desired = await pickFreeName(vault, file.status, folder, name);
      const finalName = await copyNoClobber(source, destDir, desired);
      copiedTo = path.join(destDir, finalName);

      const analysis = await analyzeFile(copiedTo, finalName);
      insertFileRecord(vault, {
        id: file.id,
        name: finalName,
        originalName: file.originalName.slice(0, 255),
        size: sourceStat.size,
        sha256: file.sha256,
        status: file.status,
        folder,
        notes: file.notes,
        tags: file.tags,
        analysis,
        createdAt: file.createdAt,
      });
      result.filesAdded += 1;
    } catch (error) {
      if (copiedTo !== null) await fs.rm(copiedTo, { force: true });
      result.warnings.push(`Skipped "${file.name}": ${errorMessage(error)}`);
      result.filesSkipped += 1;
    }
  }

  const existing = new Set(
    listRules(vault).map((r) => JSON.stringify([r.name, r.conditions, r.actions])),
  );
  for (const rule of [...manifest.rules].sort((a, b) => a.position - b.position)) {
    try {
      const created = { name: rule.name, enabled: rule.enabled, conditions: rule.conditions, actions: rule.actions };
      const key = JSON.stringify([
        rule.name,
        ruleConditionsSchema.parse(rule.conditions),
        ruleActionsSchema.parse(rule.actions),
      ]);
      if (existing.has(key)) continue;
      createRule(vault, created);
      existing.add(key);
      result.rulesAdded += 1;
    } catch (error) {
      result.warnings.push(`Skipped rule "${rule.name}": ${errorMessage(error)}`);
    }
  }

  rebuildIndex(vault);
  return result;
}
