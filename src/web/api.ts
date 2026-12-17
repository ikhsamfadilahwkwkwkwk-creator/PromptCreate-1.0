import { z } from 'zod';
import {
  duplicateGroupSchema,
  exportResultSchema,
  fileRecordSchema,
  importResultSchema,
  promptDetailSchema,
  promptSummarySchema,
  promptVersionSchema,
  ruleApplyResultSchema,
  rulePlanSchema,
  ruleSchema,
  searchHitSchema,
  zipEntrySchema,
  type CreatePromptInput,
  type CreateRuleInput,
  type UpdateFileInput,
  type UpdatePromptInput,
  type UpdateRuleInput,
} from '../shared/schemas';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

const errorBody = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

async function send(method: string, url: string, body?: BodyInit | null, headers?: HeadersInit): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, { method, body: body ?? null, headers: headers ?? {} });
  } catch {
    throw new ApiError(0, 'network', 'Cannot reach the PromptCrate server. Is it still running?');
  }
  if (!response.ok) {
    const parsed = errorBody.safeParse(await response.json().catch(() => null));
    throw parsed.success
      ? new ApiError(response.status, parsed.data.error.code, parsed.data.error.message)
      : new ApiError(response.status, 'http_error', `Request failed (${response.status})`);
  }
  return response;
}

async function request<S extends z.ZodType>(method: string, url: string, schema: S, body?: unknown): Promise<z.output<S>> {
  const hasBody = body !== undefined;
  const response = await send(method, url, hasBody ? JSON.stringify(body) : null, hasBody ? { 'Content-Type': 'application/json' } : {});
  return schema.parse(await response.json());
}

async function requestVoid(method: string, url: string): Promise<void> {
  await send(method, url);
}

const enc = encodeURIComponent;
const uploadResult = z.object({ file: fileRecordSchema, duplicates: z.array(fileRecordSchema) });
export type UploadResult = z.infer<typeof uploadResult>;

export const api = {
  prompts: {
    list: () => request('GET', '/api/prompts', z.array(promptSummarySchema)),
    get: (id: string) => request('GET', `/api/prompts/${enc(id)}`, promptDetailSchema),
    create: (input: CreatePromptInput) => request('POST', '/api/prompts', promptDetailSchema, input),
    update: (id: string, input: UpdatePromptInput) => request('PATCH', `/api/prompts/${enc(id)}`, promptDetailSchema, input),
    remove: (id: string) => requestVoid('DELETE', `/api/prompts/${enc(id)}`),
    version: (id: string, version: number) => request('GET', `/api/prompts/${enc(id)}/versions/${version}`, promptVersionSchema),
    restore: (id: string, version: number) => request('POST', `/api/prompts/${enc(id)}/versions/${version}/restore`, promptDetailSchema),
  },
  files: {
    list: (query: Record<string, string> = {}) =>
      request('GET', `/api/files?${new URLSearchParams(query).toString()}`, z.array(fileRecordSchema)),
    upload: async (file: File): Promise<UploadResult> => {
      const response = await send('POST', `/api/inbox?name=${enc(file.name)}`, file);
      return uploadResult.parse(await response.json());
    },
    entries: (id: string) => request('GET', `/api/files/${enc(id)}/entries`, z.array(zipEntrySchema)),
    reinspect: (id: string) => request('POST', `/api/files/${enc(id)}/reinspect`, fileRecordSchema),
    update: (id: string, input: UpdateFileInput) => request('PATCH', `/api/files/${enc(id)}`, fileRecordSchema, input),
    move: (id: string, folder: string) => request('POST', `/api/files/${enc(id)}/move`, fileRecordSchema, { folder }),
    remove: (id: string) => requestVoid('DELETE', `/api/files/${enc(id)}`),
    downloadUrl: (id: string) => `/api/files/${enc(id)}/download`,
    folders: () => request('GET', '/api/folders', z.array(z.object({ folder: z.string(), count: z.number() }))),
    duplicates: () => request('GET', '/api/duplicates', z.array(duplicateGroupSchema)),
  },
  rules: {
    list: () => request('GET', '/api/rules', z.array(ruleSchema)),
    create: (input: CreateRuleInput) => request('POST', '/api/rules', ruleSchema, input),
    update: (id: string, input: UpdateRuleInput) => request('PATCH', `/api/rules/${enc(id)}`, ruleSchema, input),
    remove: (id: string) => requestVoid('DELETE', `/api/rules/${enc(id)}`),
    reorder: (ids: string[]) => request('PUT', '/api/rules/order', z.array(ruleSchema), { ids }),
    preview: (scope: 'inbox' | 'all') => request('POST', '/api/rules/preview', rulePlanSchema, { scope }),
    apply: (scope: 'inbox' | 'all') => request('POST', '/api/rules/apply', ruleApplyResultSchema, { scope }),
  },
  search: (q: string) => request('GET', `/api/search?q=${enc(q)}`, z.array(searchHitSchema)),
  backup: {
    export: (name?: string) => request('POST', '/api/export', exportResultSchema, name ? { name } : {}),
    import: (dir: string) => request('POST', '/api/import', importResultSchema, { dir }),
  },
};

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
