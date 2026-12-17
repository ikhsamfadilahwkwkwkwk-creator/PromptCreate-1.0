import path from 'node:path';
import { Hono } from 'hono';
import {
  applyRulesSchema,
  createRuleSchema,
  exportRequestSchema,
  importRequestSchema,
  searchQuerySchema,
  updateRuleSchema,
} from '../../shared/schemas.js';
import { z } from 'zod';
import { badRequest } from '../errors.js';
import { parseJson, parseQuery } from '../http.js';
import { exportVault, importVault } from '../services/backup.js';
import {
  applyRules,
  createRule,
  deleteRule,
  listRules,
  planRules,
  reorderRules,
  updateRule,
} from '../services/rules.js';
import { search } from '../services/search.js';
import { resolveInside } from '../fs/safe-path.js';
import type { Vault } from '../vault.js';

export function ruleRoutes(vault: Vault): Hono {
  const app = new Hono();
  app.get('/rules', (c) => c.json(listRules(vault)));
  app.post('/rules', async (c) => c.json(createRule(vault, await parseJson(c, createRuleSchema)), 201));
  app.put('/rules/order', async (c) =>
    c.json(reorderRules(vault, (await parseJson(c, z.object({ ids: z.array(z.string()) }))).ids)),
  );
  app.patch('/rules/:id', async (c) =>
    c.json(updateRule(vault, c.req.param('id'), await parseJson(c, updateRuleSchema))),
  );
  app.delete('/rules/:id', (c) => {
    deleteRule(vault, c.req.param('id'));
    return c.body(null, 204);
  });
  /** Dry run: computes the plan, changes nothing. */
  app.post('/rules/preview', async (c) => {
    const opts = await parseJson(c, applyRulesSchema);
    return c.json(await planRules(vault, opts));
  });
  app.post('/rules/apply', async (c) => {
    const opts = await parseJson(c, applyRulesSchema);
    return c.json(await applyRules(vault, opts));
  });
  return app;
}

export function searchAndBackupRoutes(vault: Vault): Hono {
  const app = new Hono();
  app.get('/search', (c) => c.json(search(vault, parseQuery(c, searchQuerySchema))));

  app.post('/export', async (c) => {
    const { name } = await parseJson(c, exportRequestSchema);
    const folder = name ?? `export-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    // Web exports always land in <data dir>/exports; the CLI can target any folder.
    return c.json(await exportVault(vault, { dir: resolveInside(vault.exportsDir, folder) }));
  });
  app.post('/import', async (c) => {
    const { dir } = await parseJson(c, importRequestSchema);
    if (!path.isAbsolute(dir)) {
      throw badRequest('Provide an absolute folder path', 'invalid_path');
    }
    return c.json(await importVault(vault, dir));
  });
  return app;
}
