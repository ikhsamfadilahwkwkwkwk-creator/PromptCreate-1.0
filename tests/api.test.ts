import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Hono } from 'hono';
import { createApp } from '../src/server/app.js';
import { createTestVault, makeZip, type TestVault } from './helpers/vault.js';

let t: TestVault;
let app: Hono;
const BASE = 'http://localhost:4321';

beforeEach(async () => {
  t = await createTestVault();
  app = createApp(t.vault, { maxUploadBytes: 1024 * 1024, logError: () => undefined });
});
afterEach(async () => {
  await t.cleanup();
});

async function call<T = unknown>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    (init.headers as Record<string, string>)['Content-Type'] = 'application/json';
  }
  const res = await app.request(`${BASE}${url}`, init);
  const text = await res.text();
  return { status: res.status, headers: res.headers, json: (text ? JSON.parse(text) : null) as T, text };
}

const upload = (name: string, data: string | Uint8Array) =>
  app.request(`${BASE}/api/inbox?name=${encodeURIComponent(name)}`, { method: 'POST', body: Buffer.from(data) });

interface Err {
  error: { code: string; message: string };
}

describe('security', () => {
  it('serves health and sets hardening headers', async () => {
    const r = await call('GET', '/api/health');
    expect(r.status).toBe(200);
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(r.headers.get('x-frame-options')).toBe('DENY');
  });

  it('rejects non-loopback Host headers (DNS rebinding)', async () => {
    const res = await app.request('http://evil.example.com:4321/api/prompts');
    expect(res.status).toBe(403);
    expect(((await res.json()) as Err).error.code).toBe('forbidden_host');
  });

  it('rejects cross-origin state-changing requests (CSRF) but allows same-origin and no-Origin', async () => {
    const body = { title: 'x', promptText: 'y' };
    expect((await call('POST', '/api/prompts', body, { Origin: 'http://evil.example.com' })).status).toBe(403);
    expect((await call('POST', '/api/prompts', body, { Origin: 'null' })).status).toBe(403);
    expect((await call('POST', '/api/prompts', body, { Origin: 'http://localhost:4321' })).status).toBe(201);
    expect((await call('POST', '/api/prompts', body)).status).toBe(201);
  });

  it('answers unknown API routes with a JSON 404', async () => {
    const r = await call<Err>('GET', '/api/nope');
    expect(r.status).toBe(404);
    expect(r.json.error.code).toBe('not_found');
  });
});

describe('prompts API', () => {
  it('runs the full create / update / version / restore / delete flow', async () => {
    const created = await call<{ id: string; currentVersion: number }>('POST', '/api/prompts', {
      title: 'API prompt', promptText: 'v1 text', code: 'a', provider: 'Claude', tags: ['x'],
    });
    expect(created.status).toBe(201);
    const id = created.json.id;

    const updated = await call<{ currentVersion: number }>('PATCH', `/api/prompts/${id}`, { code: 'b' });
    expect(updated.json.currentVersion).toBe(2);

    const v1 = await call<{ code: string }>('GET', `/api/prompts/${id}/versions/1`);
    expect(v1.json.code).toBe('a');

    const restored = await call<{ currentVersion: number; current: { code: string } }>('POST', `/api/prompts/${id}/versions/1/restore`);
    expect(restored.json).toMatchObject({ currentVersion: 3, current: { code: 'a' } });

    expect((await call<unknown[]>('GET', '/api/prompts?tag=x')).json).toHaveLength(1);
    expect((await call<{ name: string }[]>('GET', '/api/tags')).json.map((x) => x.name)).toEqual(['x']);
    expect((await call('DELETE', `/api/prompts/${id}`)).status).toBe(204);
    expect((await call<Err>('GET', `/api/prompts/${id}`)).status).toBe(404);
  });

  it('validates input: 400 with a clear message, nothing stored', async () => {
    const bad = await call<Err>('POST', '/api/prompts', { title: '', promptText: 'x' });
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe('validation_error');
    expect(bad.json.error.message).toMatch(/title/);
    expect((await call<unknown[]>('GET', '/api/prompts')).json).toEqual([]);

    const raw = await app.request(`${BASE}/api/prompts`, { method: 'POST', body: '{oops', headers: { 'Content-Type': 'application/json' } });
    expect(raw.status).toBe(400);
    expect(((await raw.json()) as Err).error.code).toBe('invalid_json');

    expect((await call('GET', '/api/prompts?limit=abc')).status).toBe(400);
    expect((await call('GET', '/api/prompts/x/versions/0')).status).toBe(400);
    expect((await call('PATCH', '/api/prompts/x', {})).status).toBe(400);
  });
});

describe('files API', () => {
  it('uploads a zip, peeks inside it, and flags duplicates', async () => {
    const zip = makeZip({ 'app/package.json': '{}', 'app/index.html': 'x' });
    const first = await upload('app.zip', zip);
    expect(first.status).toBe(201);
    const { file, duplicates } = (await first.json()) as { file: { id: string; sha256: string; projectTypes: { type: string }[] }; duplicates: unknown[] };
    expect(duplicates).toEqual([]);
    expect(file.projectTypes.map((p) => p.type)).toEqual(['Node.js', 'Web']);

    const entries = await call<{ path: string }[]>('GET', `/api/files/${file.id}/entries`);
    expect(entries.json.map((e) => e.path).sort()).toEqual(['app/index.html', 'app/package.json']);

    const second = (await (await upload('copy.zip', zip)).json()) as { duplicates: { id: string }[] };
    expect(second.duplicates.map((d) => d.id)).toEqual([file.id]);
    const groups = await call<{ files: unknown[] }[]>('GET', '/api/duplicates');
    expect(groups.json).toHaveLength(1);
    expect(groups.json[0]?.files).toHaveLength(2);
  });

  it('stores a corrupt zip without failing the upload', async () => {
    const res = await upload('broken.zip', makeZip({ 'a.txt': 'x'.repeat(2000) }).subarray(0, 40));
    expect(res.status).toBe(201);
    expect(((await res.json()) as { file: { inspectStatus: string } }).file.inspectStatus).toBe('corrupt');
  });

  it('rejects missing names, empty bodies and oversize uploads, leaving no residue', async () => {
    expect((await app.request(`${BASE}/api/inbox`, { method: 'POST', body: 'x' })).status).toBe(400);
    expect((await upload('empty.txt', '')).status).toBe(400);
    const big = await upload('big.bin', Buffer.alloc(1024 * 1024 + 10));
    expect(big.status).toBeGreaterThanOrEqual(400);
    expect(await fs.readdir(t.vault.inboxDir)).toEqual([]);
    expect(await fs.readdir(t.vault.tmpDir)).toEqual([]);
  });

  it('sanitises hostile upload names', async () => {
    const res = await upload('../../etc/passwd', 'data');
    expect(((await res.json()) as { file: { name: string } }).file.name).toBe('passwd');
    expect(await fs.readdir(t.vault.inboxDir)).toEqual(['passwd']);
  });

  it('renames, tags, moves, downloads and deletes', async () => {
    const { file } = (await (await upload('notes.txt', 'hello')).json()) as { file: { id: string } };
    const id = file.id;

    const renamed = await call<{ name: string; tags: string[] }>('PATCH', `/api/files/${id}`, { name: 'todo.txt', tags: ['personal'] });
    expect(renamed.json).toMatchObject({ name: 'todo.txt', tags: ['personal'] });

    const moved = await call<{ folder: string; status: string }>('POST', `/api/files/${id}/move`, { folder: '/Docs/2026' });
    expect(moved.json).toMatchObject({ folder: 'Docs/2026', status: 'filed' });
    expect((await call<{ folder: string }[]>('GET', '/api/folders')).json).toEqual([{ folder: 'Docs/2026', count: 1 }]);

    const dl = await app.request(`${BASE}/api/files/${id}/download`);
    expect(dl.status).toBe(200);
    expect(await dl.text()).toBe('hello');
    expect(dl.headers.get('content-disposition')).toContain('attachment; filename="todo.txt"');
    expect(dl.headers.get('content-type')).toBe('application/octet-stream');

    expect((await call('DELETE', `/api/files/${id}`)).status).toBe(204);
    expect((await call('GET', `/api/files/${id}`)).status).toBe(404);
    expect((await fs.readdir(t.vault.trashDir)).length).toBe(1);
  });

  it('blocks traversal on move and keeps the file in place', async () => {
    const { file } = (await (await upload('a.txt', 'x')).json()) as { file: { id: string } };
    const r = await call<Err>('POST', `/api/files/${file.id}/move`, { folder: '../../outside' });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe('path_traversal');
    expect(await fs.readdir(t.vault.inboxDir)).toEqual(['a.txt']);
  });

  it('returns 409 for a file that vanished from disk', async () => {
    const { file } = (await (await upload('a.txt', 'x')).json()) as { file: { id: string } };
    await fs.rm(path.join(t.vault.inboxDir, 'a.txt'));
    expect((await call<Err>('GET', `/api/files/${file.id}/download`)).json.error.code).toBe('file_missing');
    expect((await call('POST', `/api/files/${file.id}/move`, { folder: 'X' })).status).toBe(409);
  });

  it('encodes unusual file names safely in Content-Disposition', async () => {
    const { file } = (await (await upload('weird "name"; é.txt', 'x')).json()) as { file: { id: string } };
    const dl = await app.request(`${BASE}/api/files/${file.id}/download`);
    const header = dl.headers.get('content-disposition') ?? '';
    expect(header).not.toMatch(/\n/);
    expect(header).toContain("filename*=UTF-8''");
  });
});

describe('rules, search and backup API', () => {
  it('previews (changes nothing) and then applies rules', async () => {
    await call('POST', '/api/rules', {
      name: 'Web apps', conditions: { zipContains: ['index.html'] }, actions: { addTags: ['web'], moveToFolder: '/Web-Apps' },
    });
    await upload('site.zip', makeZip({ 'index.html': 'x' }));

    const preview = await call<{ dryRun: boolean; items: { move: { toFolder: string } | null }[] }>('POST', '/api/rules/preview', {});
    expect(preview.json.dryRun).toBe(true);
    expect(preview.json.items[0]?.move?.toFolder).toBe('Web-Apps');
    expect(await fs.readdir(t.vault.inboxDir)).toEqual(['site.zip']);

    const applied = await call<{ applied: unknown[]; failed: unknown[] }>('POST', '/api/rules/apply', {});
    expect(applied.json.applied).toHaveLength(1);
    expect(applied.json.failed).toEqual([]);
    expect(await fs.readdir(path.join(t.vault.libraryDir, 'Web-Apps'))).toEqual(['site.zip']);
  });

  it('rejects invalid rules with 400', async () => {
    expect((await call('POST', '/api/rules', { name: 'x', conditions: {}, actions: { addTags: ['a'] } })).status).toBe(400);
    expect((await call('POST', '/api/rules', { name: 'x', conditions: { extensions: ['zip'] }, actions: { moveToFolder: '../x' } })).status).toBe(400);
    expect((await call('PATCH', '/api/rules/missing', { enabled: false })).status).toBe(404);
  });

  it('searches prompts and zip contents; hostile queries never 500', async () => {
    await call('POST', '/api/prompts', { title: 'Quantum sorter', promptText: 'sort things' });
    await upload('proj.zip', makeZip({ 'src/flux-capacitor.ts': 'x' }));
    const byPrompt = await call<{ kind: string; title: string }[]>('GET', '/api/search?q=quantum');
    expect(byPrompt.json.map((h) => h.kind)).toEqual(['prompt']);
    const byZip = await call<{ kind: string; title: string }[]>('GET', '/api/search?q=flux');
    expect(byZip.json).toMatchObject([{ kind: 'file', title: 'proj.zip' }]);
    expect((await call('GET', `/api/search?q=${encodeURIComponent('"* AND NEAR(')}`)).status).toBe(200);
    expect((await call<unknown[]>('GET', '/api/search?q=')).json).toEqual([]);
  });

  it('exports into <data>/exports and imports it into another vault', async () => {
    await call('POST', '/api/prompts', { title: 'Keep me', promptText: 'p', code: 'c' });
    await upload('a.txt', 'file body');
    const exp = await call<{ dir: string; prompts: number; files: number }>('POST', '/api/export', { name: 'my-backup' });
    expect(exp.status).toBe(200);
    expect(exp.json).toMatchObject({ prompts: 1, files: 1 });
    expect(exp.json.dir).toBe(path.join(t.vault.exportsDir, 'my-backup'));

    const other = await createTestVault();
    try {
      const otherApp = createApp(other.vault, { maxUploadBytes: 1024, logError: () => undefined });
      const res = await otherApp.request(`${BASE}/api/import`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ dir: exp.json.dir }),
      });
      expect(await res.json()).toMatchObject({ promptsAdded: 1, filesAdded: 1, warnings: [] });
    } finally {
      await other.cleanup();
    }
  });

  it('refuses unsafe export names and relative import paths', async () => {
    expect((await call('POST', '/api/export', { name: '../escape' })).status).toBe(400);
    expect((await call('POST', '/api/export', { name: '..' })).status).toBe(400);
    expect((await call('POST', '/api/import', { dir: 'relative/path' })).status).toBe(400);
    expect((await call<Err>('POST', '/api/import', { dir: path.join(t.dir, 'nope') })).json.error.code).toBe('not_found');
  });
});

describe('error handling', () => {
  it('hides internals of unexpected errors behind a generic 500', async () => {
    const logged: unknown[] = [];
    const failing = createApp(t.vault, { maxUploadBytes: 1, logError: (e) => logged.push(e) });
    t.vault.db.close();
    const res = await failing.request(`${BASE}/api/prompts`);
    expect(res.status).toBe(500);
    const body = (await res.json()) as Err;
    expect(body.error.code).toBe('internal_error');
    expect(JSON.stringify(body)).not.toMatch(/sqlite|database|stack/i);
    expect(logged).toHaveLength(1);
  });
});

describe('static web UI', () => {
  it('serves the SPA shell and assets, but unknown /api paths stay JSON 404s', async () => {
    const webDir = path.join(t.dir, 'web');
    await fs.mkdir(path.join(webDir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(webDir, 'index.html'), '<!doctype html><title>shell</title>');
    await fs.writeFile(path.join(webDir, 'assets', 'app.js'), 'console.log(1)');
    const withUi = createApp(t.vault, { maxUploadBytes: 1024, webDir, logError: () => undefined });

    const index = await withUi.request(`${BASE}/`);
    expect(index.status).toBe(200);
    expect(await index.text()).toContain('shell');
    expect((await withUi.request(`${BASE}/assets/app.js`)).status).toBe(200);
    expect(await (await withUi.request(`${BASE}/some/client/route`)).text()).toContain('shell');

    const missing = await withUi.request(`${BASE}/api/nope`);
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toContain('application/json');
    expect(((await missing.json()) as Err).error.code).toBe('not_found');
    expect((await withUi.request(`${BASE}/api/health`)).status).toBe(200);
  });
});
