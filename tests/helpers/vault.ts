import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { openVault, type Vault } from '../../src/server/vault.js';

export interface TestVault {
  vault: Vault;
  dir: string;
  cleanup: () => Promise<void>;
}

export async function createTestVault(): Promise<TestVault> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptcrate-test-'));
  const vault = await openVault(path.join(dir, 'vault'));
  return {
    vault,
    dir,
    cleanup: async () => {
      vault.close();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

/** Builds a real in-memory .zip from { "path/in/zip": "text" } entries. */
export function makeZip(entries: Record<string, string | Uint8Array>): Uint8Array {
  const input: Record<string, Uint8Array> = {};
  for (const [name, content] of Object.entries(entries)) {
    input[name] = typeof content === 'string' ? strToU8(content) : content;
  }
  return zipSync(input);
}

export async function writeTempFile(dir: string, name: string, data: string | Uint8Array): Promise<string> {
  const full = path.join(dir, name);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, data);
  return full;
}
