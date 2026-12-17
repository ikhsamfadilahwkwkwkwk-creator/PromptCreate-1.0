#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { errorMessage } from './errors.js';
import { exportVault, importVault } from './services/backup.js';
import { openVault } from './vault.js';

const USAGE = `PromptCrate: local-first prompt, code and zip organizer

Usage:
  promptcrate [serve] [--port 4321] [--host 127.0.0.1] [--data-dir <dir>]
  promptcrate export <folder> [--data-dir <dir>]
  promptcrate import <folder> [--data-dir <dir>]

Environment: PROMPTCRATE_DATA_DIR, PROMPTCRATE_PORT, PROMPTCRATE_HOST, PROMPTCRATE_MAX_UPLOAD_MB
Default data directory: ~/.promptcrate (kept outside the source code)
`;

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'data-dir': { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      dev: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const env = { ...process.env };
  if (values['data-dir']) env.PROMPTCRATE_DATA_DIR = values['data-dir'];
  if (values.port) env.PROMPTCRATE_PORT = values.port;
  if (values.host) env.PROMPTCRATE_HOST = values.host;
  const config = loadConfig(env);

  const [command = 'serve', target] = positionals;
  if (command === 'export' || command === 'import') {
    if (!target) {
      process.stderr.write(`Missing folder.\n\n${USAGE}`);
      return 2;
    }
    const vault = await openVault(config.dataDir);
    try {
      if (command === 'export') {
        const result = await exportVault(vault, { dir: target });
        process.stdout.write(
          `Exported ${result.prompts} prompts, ${result.files} files, ${result.rules} rules to ${result.dir}\n`,
        );
        for (const warning of result.warnings) process.stdout.write(`  warning: ${warning}\n`);
      } else {
        const result = await importVault(vault, target);
        process.stdout.write(
          `Imported ${result.promptsAdded} prompts (${result.promptsSkipped} skipped), ${result.filesAdded} files (${result.filesSkipped} skipped), ${result.rulesAdded} rules\n`,
        );
        for (const warning of result.warnings) process.stdout.write(`  warning: ${warning}\n`);
      }
      return 0;
    } finally {
      vault.close();
    }
  }
  if (command !== 'serve') {
    process.stderr.write(`Unknown command "${command}".\n\n${USAGE}`);
    return 2;
  }

  const vault = await openVault(config.dataDir);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const app = createApp(vault, {
    maxUploadBytes: config.maxUploadBytes,
    webDir: values.dev ? undefined : path.resolve(here, '../web'),
    allowedHosts: [config.host],
  });
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(config.host);
  if (!loopback) {
    process.stderr.write(
      `WARNING: listening on ${config.host}. PromptCrate has no login; anyone who can reach this port can read your vault.\n`,
    );
  }

  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
    process.stdout.write(`PromptCrate running at http://${config.host}:${info.port}\nVault: ${config.dataDir}\n`);
  });
  server.on('error', (error: NodeJS.ErrnoException) => {
    process.stderr.write(
      error.code === 'EADDRINUSE'
        ? `Port ${config.port} is already in use. Try --port ${config.port + 1}.\n`
        : `Server error: ${error.message}\n`,
    );
    vault.close();
    process.exit(1);
  });

  const shutdown = (): void => {
    server.close(() => {
      vault.close();
      process.exit(0);
    });
    setTimeout(() => {
      vault.close();
      process.exit(0);
    }, 3000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return await new Promise<number>(() => undefined);
}

main().then(
  (code) => {
    if (code !== 0) process.exit(code);
  },
  (error: unknown) => {
    process.stderr.write(`Error: ${errorMessage(error)}\n`);
    process.exit(1);
  },
);
