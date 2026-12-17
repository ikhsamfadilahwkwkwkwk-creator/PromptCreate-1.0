import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';

const envSchema = z.object({
  PROMPTCRATE_DATA_DIR: z.string().trim().min(1).optional(),
  PROMPTCRATE_HOST: z.string().trim().min(1).default('127.0.0.1'),
  PROMPTCRATE_PORT: z.coerce.number().int().min(1).max(65535).default(4321),
  PROMPTCRATE_MAX_UPLOAD_MB: z.coerce.number().int().min(1).max(20_480).default(2048),
});

export interface Config {
  /** Vault location. Lives OUTSIDE the source tree by default (~/.promptcrate). */
  dataDir: string;
  host: string;
  port: number;
  maxUploadBytes: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.parse(env);
  return {
    dataDir: path.resolve(parsed.PROMPTCRATE_DATA_DIR ?? path.join(homedir(), '.promptcrate')),
    host: parsed.PROMPTCRATE_HOST,
    port: parsed.PROMPTCRATE_PORT,
    maxUploadBytes: parsed.PROMPTCRATE_MAX_UPLOAD_MB * 1024 * 1024,
  };
}
