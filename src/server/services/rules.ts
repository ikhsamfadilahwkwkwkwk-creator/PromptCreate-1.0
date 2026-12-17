import { z } from 'zod';
import {
  applyRulesSchema,
  createRuleSchema,
  updateRuleSchema,
  type CreateRuleInput,
  type FileRecord,
  type Rule,
  type RuleApplyResult,
  type RulePlan,
  type RulePlanItem,
  type UpdateRuleInput,
} from '../../shared/schemas.js';
import { badRequest, errorMessage, notFound } from '../errors.js';
import { pathExists, sanitizeFolderPath } from '../fs/safe-path.js';
import { newId, nowIso } from '../util.js';
import type { Vault } from '../vault.js';
import {
  absolutePathOf,
  addTagsToFile,
  filesByIds,
  getFile,
  listFiles,
  moveFile,
  pickFreeName,
  reservationKey,
} from './files.js';

/* ------------------------------------------------------------------ */
/* Storage                                                             */
/* ------------------------------------------------------------------ */

const ruleRow = z.object({
  id: z.string(),
  name: z.string(),
  enabled: z.number(),
  position: z.number(),
  conditions: z.string(),
  actions: z.string(),
  created_at: z.string(),
});

const storedConditions = z.object({
  extensions: z.array(z.string()).default([]),
  nameContains: z.string().default(''),
  zipContains: z.array(z.string()).default([]),
  projectTypes: z.array(z.string()).default([]),
});
const storedActions = z.object({
  addTags: z.array(z.string()).default([]),
  moveToFolder: z.string().default(''),
});

function toRule(row: z.infer<typeof ruleRow>): Rule {
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled === 1,
    position: row.position,
    conditions: storedConditions.parse(JSON.parse(row.conditions) as unknown),
    actions: storedActions.parse(JSON.parse(row.actions) as unknown),
    createdAt: row.created_at,
  };
}

/** A folder in a rule must be valid at save time, not discovered at apply time. */
function validateFolder(folder: string): string {
  return folder === '' ? '' : sanitizeFolderPath(folder);
}

export function listRules(vault: Vault): Rule[] {
  return vault.db.all(ruleRow, 'SELECT * FROM rules ORDER BY position, rowid').map(toRule);
}

export function getRule(vault: Vault, id: string): Rule {
  const row = vault.db.get(ruleRow, 'SELECT * FROM rules WHERE id = ?', [id]);
  if (!row) throw notFound('Rule');
  return toRule(row);
}

export function createRule(vault: Vault, input: CreateRuleInput): Rule {
  const data = createRuleSchema.parse(input);
  const actions = { ...data.actions, moveToFolder: validateFolder(data.actions.moveToFolder) };
  const id = newId();
  const next =
    (vault.db.get(z.object({ m: z.number().nullable() }), 'SELECT MAX(position) AS m FROM rules')?.m ?? -1) + 1;
  vault.db.run(
    'INSERT INTO rules (id, name, enabled, position, conditions, actions, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, data.name, data.enabled ? 1 : 0, next, JSON.stringify(data.conditions), JSON.stringify(actions), nowIso()],
  );
  return getRule(vault, id);
}

export function updateRule(vault: Vault, id: string, input: UpdateRuleInput): Rule {
  const patch = updateRuleSchema.parse(input);
  const existing = getRule(vault, id);
  const conditions = patch.conditions ?? existing.conditions;
  const actions = patch.actions
    ? { ...patch.actions, moveToFolder: validateFolder(patch.actions.moveToFolder) }
    : existing.actions;
  vault.db.run('UPDATE rules SET name = ?, enabled = ?, conditions = ?, actions = ? WHERE id = ?', [
    patch.name ?? existing.name,
    (patch.enabled ?? existing.enabled) ? 1 : 0,
    JSON.stringify(conditions),
    JSON.stringify(actions),
    id,
  ]);
  return getRule(vault, id);
}

export function deleteRule(vault: Vault, id: string): void {
  if (vault.db.run('DELETE FROM rules WHERE id = ?', [id]).changes === 0) throw notFound('Rule');
}

/** Sets rule priority. `orderedIds` must list every existing rule exactly once. */
export function reorderRules(vault: Vault, orderedIds: readonly string[]): Rule[] {
  const existing = listRules(vault).map((r) => r.id);
  const same =
    orderedIds.length === existing.length &&
    new Set(orderedIds).size === orderedIds.length &&
    orderedIds.every((id) => existing.includes(id));
  if (!same) throw badRequest('Provide every rule id exactly once', 'invalid_order');
  vault.db.transaction(() => {
    orderedIds.forEach((id, position) => {
      vault.db.run('UPDATE rules SET position = ? WHERE id = ?', [position, id]);
    });
  });
  return listRules(vault);
}

/* ------------------------------------------------------------------ */
/* Matching                                                            */
/* ------------------------------------------------------------------ */

const IGNORED_ZIP_DIRS = new Set(['node_modules', '.git', '__macosx']);

function zipPathsFor(vault: Vault, file: FileRecord): string[] {
  if (file.kind !== 'zip' || file.inspectStatus !== 'ok') return [];
  return vault.db
    .all(z.object({ path: z.string() }), 'SELECT path FROM zip_entries WHERE file_id = ? AND is_directory = 0 AND unsafe = 0', [
      file.id,
    ])
    .map((row) => row.path.replace(/\\/g, '/').toLowerCase())
    .filter((p) => !p.split('/').some((segment) => IGNORED_ZIP_DIRS.has(segment)));
}

/**
 * All specified conditions must hold (AND); within one list any entry may match (OR).
 * `zipPaths` must be lower-cased, forward-slash paths.
 */
export function ruleMatches(rule: Rule, file: FileRecord, zipPaths: readonly string[]): boolean {
  const c = rule.conditions;
  if (c.extensions.length > 0 && !c.extensions.includes(file.extension)) return false;
  if (c.nameContains !== '' && !file.name.toLowerCase().includes(c.nameContains.toLowerCase())) return false;
  if (c.projectTypes.length > 0) {
    const wanted = c.projectTypes.map((t) => t.toLowerCase());
    if (!file.projectTypes.some((p) => wanted.includes(p.type.toLowerCase()))) return false;
  }
  if (c.zipContains.length > 0) {
    const wanted = c.zipContains.map((p) => p.replace(/\\/g, '/').toLowerCase());
    const hit = zipPaths.some((entry) => wanted.some((w) => entry === w || entry.endsWith(`/${w}`)));
    if (!hit) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Planning (dry run) and applying                                     */
/* ------------------------------------------------------------------ */

export interface PlanOptions {
  fileIds?: readonly string[] | undefined;
  scope?: 'inbox' | 'all' | undefined;
}

/**
 * Computes what the rules WOULD do. Performs no writes of any kind, so a dry run
 * can never change the vault. `applyRules` executes this exact plan.
 */
export async function planRules(vault: Vault, options: PlanOptions = {}): Promise<RulePlan> {
  const { scope } = applyRulesSchema.parse({ scope: options.scope, fileIds: options.fileIds });
  const rules = listRules(vault).filter((r) => r.enabled);
  const candidates = options.fileIds
    ? filesByIds(vault, options.fileIds).filter((f) => scope === 'all' || f.status === 'inbox')
    : listFiles(vault, scope === 'inbox' ? { status: 'inbox' } : {});
  candidates.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

  const reserved = new Set<string>();
  const items: RulePlanItem[] = [];

  for (const file of candidates) {
    const paths = rules.some((r) => r.conditions.zipContains.length > 0) ? zipPathsFor(vault, file) : [];
    const matched = rules.filter((rule) => ruleMatches(rule, file, paths));
    if (matched.length === 0) continue;

    const have = new Set(file.tags.map((t) => t.toLowerCase()));
    const tagsToAdd: string[] = [];
    for (const rule of matched) {
      for (const tag of rule.actions.addTags) {
        const key = tag.toLowerCase();
        if (!have.has(key)) {
          have.add(key);
          tagsToAdd.push(tag);
        }
      }
    }

    const warnings: string[] = [];
    let move: RulePlanItem['move'] = null;
    const target = matched.find((rule) => rule.actions.moveToFolder !== '')?.actions.moveToFolder;
    if (target !== undefined) {
      const alreadyThere = file.status === 'filed' && file.folder === target;
      if (!alreadyThere) {
        if (!(await pathExists(absolutePathOf(vault, file)))) {
          warnings.push('File is missing from the vault folder, so it cannot be moved');
        } else {
          const toName = await pickFreeName(vault, 'filed', target, file.name, reserved);
          reserved.add(reservationKey(target, toName));
          move = { fromFolder: file.status === 'inbox' ? '(inbox)' : file.folder, toFolder: target, toName };
        }
      }
    }

    if (tagsToAdd.length === 0 && move === null && warnings.length === 0) continue;
    items.push({
      fileId: file.id,
      fileName: file.name,
      matchedRules: matched.map((r) => r.name),
      tagsToAdd,
      move,
      warnings,
    });
  }
  return { dryRun: true, items };
}

/** Executes the plan file-by-file; one failing file never blocks or corrupts the others. */
export async function applyRules(vault: Vault, options: PlanOptions = {}): Promise<RuleApplyResult> {
  const plan = await planRules(vault, options);
  const applied: RulePlanItem[] = [];
  const failed: RuleApplyResult['failed'] = [];

  for (const item of plan.items) {
    try {
      if (item.tagsToAdd.length > 0) addTagsToFile(vault, item.fileId, item.tagsToAdd);
      let result = item;
      if (item.move) {
        const moved = await moveFile(vault, item.fileId, item.move.toFolder);
        result = { ...item, move: { ...item.move, toName: moved.name } };
      }
      // Re-read to confirm the record really is where the plan says it should be.
      getFile(vault, item.fileId);
      applied.push(result);
    } catch (error) {
      failed.push({ fileId: item.fileId, fileName: item.fileName, error: errorMessage(error) });
    }
  }
  return { applied, failed };
}
