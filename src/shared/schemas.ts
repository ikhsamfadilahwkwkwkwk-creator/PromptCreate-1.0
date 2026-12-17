import { z } from 'zod';

/* ------------------------------------------------------------------ */
/* Primitives                                                          */
/* ------------------------------------------------------------------ */

export const idSchema = z.uuid();

export const tagNameSchema = z
  .string()
  .trim()
  .min(1, 'Tag cannot be empty')
  .max(50, 'Tag is too long (max 50 characters)')
  // eslint-disable-next-line no-control-regex
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), 'Tag contains control characters');

export const tagListSchema = z.array(tagNameSchema).max(50);

export const isoDateSchema = z.string().min(1);

/* ------------------------------------------------------------------ */
/* Prompts & versions                                                  */
/* ------------------------------------------------------------------ */

export const MAX_PROMPT_CHARS = 200_000;
export const MAX_CODE_CHARS = 2_000_000;

/** Fields that are versioned: changing any of them creates a new version. */
export const versionFieldsSchema = z.object({
  promptText: z.string().max(MAX_PROMPT_CHARS),
  code: z.string().max(MAX_CODE_CHARS).default(''),
  language: z.string().trim().max(50).default(''),
  provider: z.string().trim().max(100).default(''),
  model: z.string().trim().max(100).default(''),
});

export const createPromptSchema = versionFieldsSchema.extend({
  title: z.string().trim().min(1, 'Title is required').max(200),
  notes: z.string().max(50_000).default(''),
  tags: tagListSchema.default([]),
});

export const updatePromptSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    notes: z.string().max(50_000),
    tags: tagListSchema,
    promptText: z.string().max(MAX_PROMPT_CHARS),
    code: z.string().max(MAX_CODE_CHARS),
    language: z.string().trim().max(50),
    provider: z.string().trim().max(100),
    model: z.string().trim().max(100),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Provide at least one field to update');

export const promptVersionSchema = z.object({
  promptId: idSchema,
  version: z.number().int().positive(),
  promptText: z.string(),
  code: z.string(),
  language: z.string(),
  provider: z.string(),
  model: z.string(),
  createdAt: isoDateSchema,
});

export const promptSummarySchema = z.object({
  id: idSchema,
  title: z.string(),
  notes: z.string(),
  tags: z.array(z.string()),
  currentVersion: z.number().int().positive(),
  provider: z.string(),
  model: z.string(),
  language: z.string(),
  promptPreview: z.string(),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
});

export const promptDetailSchema = promptSummarySchema.extend({
  current: promptVersionSchema,
  versions: z.array(
    promptVersionSchema.pick({ version: true, provider: true, model: true, createdAt: true }),
  ),
});

/* ------------------------------------------------------------------ */
/* Files & zip inspection                                              */
/* ------------------------------------------------------------------ */

export const fileKindSchema = z.enum(['zip', 'script', 'other']);
export const fileStatusSchema = z.enum(['inbox', 'filed']);
export const inspectStatusSchema = z.enum(['ok', 'corrupt', 'unreadable', 'not_applicable']);

export const projectTypeHitSchema = z.object({
  type: z.string(),
  marker: z.string(),
});

export const zipEntrySchema = z.object({
  path: z.string(),
  size: z.number().int().nonnegative(),
  compressedSize: z.number().int().nonnegative(),
  isDirectory: z.boolean(),
  /** True when the entry path would escape its extraction root (zip-slip). */
  unsafe: z.boolean(),
});

export const fileRecordSchema = z.object({
  id: idSchema,
  name: z.string(),
  originalName: z.string(),
  extension: z.string(),
  kind: fileKindSchema,
  size: z.number().int().nonnegative(),
  sha256: z.string().length(64),
  status: fileStatusSchema,
  /** Folder inside the library ('' while the file is still in the inbox). */
  folder: z.string(),
  notes: z.string(),
  tags: z.array(z.string()),
  projectTypes: z.array(projectTypeHitSchema),
  inspectStatus: inspectStatusSchema,
  inspectError: z.string().nullable(),
  entryCount: z.number().int().nonnegative(),
  unsafeEntryCount: z.number().int().nonnegative(),
  /** Number of OTHER vault files with an identical SHA-256. */
  duplicateCount: z.number().int().nonnegative(),
  createdAt: isoDateSchema,
  updatedAt: isoDateSchema,
});

export const updateFileSchema = z
  .object({
    name: z.string().trim().min(1).max(255),
    notes: z.string().max(50_000),
    tags: tagListSchema,
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Provide at least one field to update');

export const moveFileSchema = z.object({
  folder: z.string().max(500),
});

export const duplicateGroupSchema = z.object({
  sha256: z.string(),
  size: z.number().int().nonnegative(),
  files: z.array(fileRecordSchema),
});

/* ------------------------------------------------------------------ */
/* Auto-tidy rules                                                     */
/* ------------------------------------------------------------------ */

const extensionSchema = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .transform((value) => value.replace(/^\./, '').toLowerCase())
  .refine((value) => /^[a-z0-9]+$/.test(value), 'Extensions may only contain letters and digits');

export const ruleConditionsSchema = z
  .object({
    /** Match when the file extension is ANY of these (e.g. ["py", "pyw"]). */
    extensions: z.array(extensionSchema).max(20).default([]),
    /** Match when the file name contains this text (case-insensitive). */
    nameContains: z.string().trim().max(200).default(''),
    /** Match a zip whose listing contains ANY of these names (e.g. "index.html"). */
    zipContains: z.array(z.string().trim().min(1).max(200)).max(20).default([]),
    /** Match when ANY of these project types was detected (e.g. "Node.js"). */
    projectTypes: z.array(z.string().trim().min(1).max(50)).max(20).default([]),
  })
  .refine(
    (c) =>
      c.extensions.length > 0 ||
      c.nameContains !== '' ||
      c.zipContains.length > 0 ||
      c.projectTypes.length > 0,
    'A rule needs at least one condition',
  );

export const ruleActionsSchema = z
  .object({
    addTags: tagListSchema.default([]),
    /** Library folder to move matching files into, e.g. "Web-Apps". */
    moveToFolder: z.string().trim().max(500).default(''),
  })
  .refine(
    (a) => a.addTags.length > 0 || a.moveToFolder !== '',
    'A rule needs at least one action (add tags or move to a folder)',
  );

export const createRuleSchema = z.object({
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean().default(true),
  conditions: ruleConditionsSchema,
  actions: ruleActionsSchema,
});

export const updateRuleSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    enabled: z.boolean(),
    conditions: ruleConditionsSchema,
    actions: ruleActionsSchema,
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Provide at least one field to update');

export const ruleSchema = z.object({
  id: idSchema,
  name: z.string(),
  enabled: z.boolean(),
  position: z.number().int(),
  conditions: z.object({
    extensions: z.array(z.string()),
    nameContains: z.string(),
    zipContains: z.array(z.string()),
    projectTypes: z.array(z.string()),
  }),
  actions: z.object({
    addTags: z.array(z.string()),
    moveToFolder: z.string(),
  }),
  createdAt: isoDateSchema,
});

export const applyRulesSchema = z.object({
  /** Restrict to these files; omit to consider every file in scope. */
  fileIds: z.array(idSchema).max(10_000).optional(),
  /** "inbox" (default) only tidies unsorted files; "all" also re-checks filed ones. */
  scope: z.enum(['inbox', 'all']).default('inbox'),
});

export const rulePlanItemSchema = z.object({
  fileId: idSchema,
  fileName: z.string(),
  matchedRules: z.array(z.string()),
  tagsToAdd: z.array(z.string()),
  move: z
    .object({
      fromFolder: z.string(),
      toFolder: z.string(),
      /** Final file name after collision handling. */
      toName: z.string(),
    })
    .nullable(),
  warnings: z.array(z.string()),
});

export const rulePlanSchema = z.object({
  dryRun: z.boolean(),
  items: z.array(rulePlanItemSchema),
});

export const ruleApplyResultSchema = z.object({
  applied: z.array(rulePlanItemSchema),
  failed: z.array(z.object({ fileId: idSchema, fileName: z.string(), error: z.string() })),
});

/* ------------------------------------------------------------------ */
/* Search & backup                                                     */
/* ------------------------------------------------------------------ */

export const searchKindSchema = z.enum(['prompt', 'file']);

export const searchQuerySchema = z.object({
  q: z.string().max(500),
  kind: searchKindSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const searchHitSchema = z.object({
  kind: searchKindSchema,
  id: idSchema,
  title: z.string(),
  /** Matches are wrapped in \u0002 … \u0003 markers (never HTML). */
  snippet: z.string(),
  rank: z.number(),
});

export const exportRequestSchema = z.object({
  /** Folder name created inside <data dir>/exports. */
  name: z
    .string()
    .trim()
    .max(100)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._ -]*$/, 'Use letters, digits, dots, dashes, underscores')
    .optional(),
});

export const importRequestSchema = z.object({
  /** Absolute path to a folder produced by a PromptCrate export. */
  dir: z.string().trim().min(1).max(1000),
});

export const exportResultSchema = z.object({
  dir: z.string(),
  prompts: z.number().int(),
  files: z.number().int(),
  rules: z.number().int(),
  warnings: z.array(z.string()),
});

export const importResultSchema = z.object({
  promptsAdded: z.number().int(),
  promptsSkipped: z.number().int(),
  filesAdded: z.number().int(),
  filesSkipped: z.number().int(),
  rulesAdded: z.number().int(),
  warnings: z.array(z.string()),
});

export const apiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});

/* ------------------------------------------------------------------ */
/* Inferred types                                                      */
/* ------------------------------------------------------------------ */

export type CreatePromptInput = z.input<typeof createPromptSchema>;
export type UpdatePromptInput = z.input<typeof updatePromptSchema>;
export type PromptVersion = z.infer<typeof promptVersionSchema>;
export type PromptSummary = z.infer<typeof promptSummarySchema>;
export type PromptDetail = z.infer<typeof promptDetailSchema>;
export type FileKind = z.infer<typeof fileKindSchema>;
export type FileStatus = z.infer<typeof fileStatusSchema>;
export type InspectStatus = z.infer<typeof inspectStatusSchema>;
export type ProjectTypeHit = z.infer<typeof projectTypeHitSchema>;
export type ZipEntry = z.infer<typeof zipEntrySchema>;
export type FileRecord = z.infer<typeof fileRecordSchema>;
export type UpdateFileInput = z.input<typeof updateFileSchema>;
export type DuplicateGroup = z.infer<typeof duplicateGroupSchema>;
export type CreateRuleInput = z.input<typeof createRuleSchema>;
export type UpdateRuleInput = z.input<typeof updateRuleSchema>;
export type Rule = z.infer<typeof ruleSchema>;
export type RulePlanItem = z.infer<typeof rulePlanItemSchema>;
export type RulePlan = z.infer<typeof rulePlanSchema>;
export type RuleApplyResult = z.infer<typeof ruleApplyResultSchema>;
export type SearchKind = z.infer<typeof searchKindSchema>;
export type SearchHit = z.infer<typeof searchHitSchema>;
export type ExportResult = z.infer<typeof exportResultSchema>;
export type ImportResult = z.infer<typeof importResultSchema>;

export const SNIPPET_START = '\u0002';
export const SNIPPET_END = '\u0003';
