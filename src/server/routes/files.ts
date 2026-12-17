import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { z } from 'zod';
import { fileKindSchema, fileStatusSchema, moveFileSchema, updateFileSchema } from '../../shared/schemas.js';
import { badRequest, conflict } from '../errors.js';
import { pathExists } from '../fs/safe-path.js';
import { parseJson, parseQuery } from '../http.js';
import {
  absolutePathOf,
  deleteFile,
  findDuplicateGroups,
  getFile,
  getZipEntries,
  ingestStream,
  listFiles,
  listFolders,
  moveFile,
  reinspectFile,
  updateFile,
} from '../services/files.js';
import type { Vault } from '../vault.js';

const listQuery = z.object({
  status: fileStatusSchema.optional(),
  folder: z.string().max(500).optional(),
  tag: z.string().max(100).optional(),
  kind: fileKindSchema.optional(),
});

/** RFC 5987 encoding so any file name is a safe Content-Disposition value. */
function attachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\%;]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export function fileRoutes(vault: Vault, maxUploadBytes: number): Hono {
  const app = new Hono();

  /** Raw-body upload: POST /api/inbox?name=app.zip  (body = file bytes). */
  app.post('/inbox', async (c) => {
    const name = c.req.query('name') ?? c.req.header('x-filename');
    if (!name || name.trim() === '') throw badRequest('Provide the file name as ?name=', 'missing_name');
    const body = c.req.raw.body;
    if (body === null) throw badRequest('Request body is empty', 'empty_file');
    const declared = Number(c.req.header('content-length') ?? 0);
    if (declared > maxUploadBytes) {
      throw badRequest(`File is larger than the ${Math.floor(maxUploadBytes / (1024 * 1024))} MB limit`, 'too_large');
    }
    const result = await ingestStream(vault, Readable.fromWeb(body), {
      originalName: name,
      maxBytes: maxUploadBytes,
    });
    return c.json(result, 201);
  });

  app.get('/files', (c) => c.json(listFiles(vault, parseQuery(c, listQuery))));
  app.get('/folders', (c) => c.json(listFolders(vault)));
  app.get('/duplicates', (c) => c.json(findDuplicateGroups(vault)));
  app.get('/files/:id', (c) => c.json(getFile(vault, c.req.param('id'))));
  app.get('/files/:id/entries', (c) => c.json(getZipEntries(vault, c.req.param('id'))));
  app.post('/files/:id/reinspect', async (c) => c.json(await reinspectFile(vault, c.req.param('id'))));
  app.patch('/files/:id', async (c) =>
    c.json(await updateFile(vault, c.req.param('id'), await parseJson(c, updateFileSchema))),
  );
  app.post('/files/:id/move', async (c) =>
    c.json(await moveFile(vault, c.req.param('id'), (await parseJson(c, moveFileSchema)).folder)),
  );
  app.delete('/files/:id', async (c) => {
    await deleteFile(vault, c.req.param('id'));
    return c.body(null, 204);
  });

  app.get('/files/:id/download', async (c) => {
    const file = getFile(vault, c.req.param('id'));
    const full = absolutePathOf(vault, file);
    if (!(await pathExists(full))) throw conflict('File is missing from the vault folder', 'file_missing');
    return new Response(Readable.toWeb(createReadStream(full)) as ReadableStream, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(file.size),
        'Content-Disposition': attachment(file.name),
      },
    });
  });
  return app;
}
