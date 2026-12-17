import fs from 'node:fs';
import path from 'node:path';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { ZodError } from 'zod';
import { AppError } from './errors.js';
import { localOnly, securityHeaders } from './middleware/local-only.js';
import { fileRoutes } from './routes/files.js';
import { ruleRoutes, searchAndBackupRoutes } from './routes/misc.js';
import { promptRoutes } from './routes/prompts.js';
import type { Vault } from './vault.js';

export interface AppOptions {
  maxUploadBytes: number;
  /** Folder with the built web UI (dist/web). Omit to serve the API only. */
  webDir?: string | undefined;
  /** Extra Host names to accept besides localhost / 127.0.0.1 / [::1]. */
  allowedHosts?: readonly string[] | undefined;
  /** Log unexpected errors (defaults to console.error). */
  logError?: ((error: unknown) => void) | undefined;
}

const json = (status: number, code: string, message: string, details?: unknown): Response =>
  new Response(JSON.stringify({ error: { code, message, ...(details === undefined ? {} : { details }) } }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

export function createApp(vault: Vault, options: AppOptions): Hono {
  const app = new Hono();
  const logError = options.logError ?? ((error: unknown) => { console.error(error); });

  app.use('*', securityHeaders);
  app.use('*', localOnly(options.allowedHosts));

  const api = new Hono();
  api.get('/health', (c) => c.json({ ok: true }));
  api.route('/', promptRoutes(vault));
  api.route('/', fileRoutes(vault, options.maxUploadBytes));
  api.route('/', ruleRoutes(vault));
  api.route('/', searchAndBackupRoutes(vault));
  api.notFound(() => json(404, 'not_found', 'No such API route'));
  app.route('/api', api);

  const webDir = options.webDir;
  if (webDir !== undefined && fs.existsSync(path.join(webDir, 'index.html'))) {
    const rel = path.relative(process.cwd(), webDir) || '.';
    app.use('/*', serveStatic({ root: rel }));
    // Single-page-app fallback for client-side routes.
    // Unknown /api paths must stay JSON 404s, never the HTML shell.
    app.get(
      '*',
      async (c, next) => {
        if (c.req.path === '/api' || c.req.path.startsWith('/api/')) return c.notFound();
        await next();
        return undefined;
      },
      serveStatic({ path: path.join(rel, 'index.html') }),
    );
  }

  app.onError((error) => {
    if (error instanceof AppError) return json(error.status, error.code, error.message, error.details);
    if (error instanceof ZodError) {
      const first = error.issues[0];
      const where = first && first.path.length > 0 ? `${first.path.join('.')}: ` : '';
      return json(400, 'validation_error', `${where}${first?.message ?? 'Invalid input'}`, error.issues);
    }
    logError(error);
    return json(500, 'internal_error', 'Something went wrong. Check the server log for details.');
  });
  app.notFound(() => json(404, 'not_found', 'Not found'));
  return app;
}

