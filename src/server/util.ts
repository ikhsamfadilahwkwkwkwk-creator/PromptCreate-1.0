import { randomUUID } from 'node:crypto';

export const nowIso = (): string => new Date().toISOString();
export const newId = (): string => randomUUID();

export function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}
