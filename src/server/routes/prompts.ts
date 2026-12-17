import { Hono } from 'hono';
import { z } from 'zod';
import { createPromptSchema, updatePromptSchema } from '../../shared/schemas.js';
import { parseJson, parseQuery } from '../http.js';
import {
  createPrompt,
  deletePrompt,
  getPrompt,
  getVersion,
  listPrompts,
  restoreVersion,
  updatePrompt,
} from '../services/prompts.js';
import { listTags } from '../services/tags.js';
import type { Vault } from '../vault.js';
import { badRequest } from '../errors.js';

const listQuery = z.object({
  tag: z.string().max(100).optional(),
  provider: z.string().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

function versionParam(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw badRequest('Version must be a positive integer', 'invalid_version');
  return n;
}

export function promptRoutes(vault: Vault): Hono {
  const app = new Hono();
  app.get('/prompts', (c) => c.json(listPrompts(vault, parseQuery(c, listQuery))));
  app.post('/prompts', async (c) => c.json(createPrompt(vault, await parseJson(c, createPromptSchema)), 201));
  app.get('/prompts/:id', (c) => c.json(getPrompt(vault, c.req.param('id'))));
  app.patch('/prompts/:id', async (c) =>
    c.json(updatePrompt(vault, c.req.param('id'), await parseJson(c, updatePromptSchema))),
  );
  app.delete('/prompts/:id', (c) => {
    deletePrompt(vault, c.req.param('id'));
    return c.body(null, 204);
  });
  app.get('/prompts/:id/versions/:version', (c) =>
    c.json(getVersion(vault, c.req.param('id'), versionParam(c.req.param('version')))),
  );
  app.post('/prompts/:id/versions/:version/restore', (c) =>
    c.json(restoreVersion(vault, c.req.param('id'), versionParam(c.req.param('version')))),
  );
  app.get('/tags', (c) => c.json(listTags(vault)));
  return app;
}
