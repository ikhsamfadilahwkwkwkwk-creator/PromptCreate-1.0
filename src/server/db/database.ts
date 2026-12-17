import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { z } from 'zod';

export type SqlParam = string | number | null;

export interface RunResult {
  changes: number;
}

/**
 * Thin, typed wrapper over node:sqlite. Rows are validated with Zod schemas so
 * no value ever reaches the rest of the app as an untyped object.
 */
export class Db {
  private readonly raw: DatabaseSync;
  private readonly cache = new Map<string, StatementSync>();
  private savepointCounter = 0;

  private constructor(raw: DatabaseSync) {
    this.raw = raw;
  }

  static open(location: string): Db {
    const raw = new DatabaseSync(location);
    raw.exec('PRAGMA foreign_keys = ON');
    raw.exec('PRAGMA busy_timeout = 5000');
    if (location !== ':memory:') {
      raw.exec('PRAGMA journal_mode = WAL');
      raw.exec('PRAGMA synchronous = NORMAL');
    }
    return new Db(raw);
  }

  private statement(sql: string): StatementSync {
    let stmt = this.cache.get(sql);
    if (!stmt) {
      stmt = this.raw.prepare(sql);
      this.cache.set(sql, stmt);
    }
    return stmt;
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  run(sql: string, params: SqlParam[] = []): RunResult {
    const result = this.statement(sql).run(...params);
    return { changes: Number(result.changes) };
  }

  all<S extends z.ZodType>(schema: S, sql: string, params: SqlParam[] = []): z.output<S>[] {
    const rows = this.statement(sql).all(...params);
    return rows.map((row) => schema.parse(row));
  }

  get<S extends z.ZodType>(schema: S, sql: string, params: SqlParam[] = []): z.output<S> | undefined {
    const row = this.statement(sql).get(...params);
    return row === undefined ? undefined : schema.parse(row);
  }

  /** Runs `fn` atomically. Nested calls become savepoints. Rolls back on any throw. */
  transaction<T>(fn: () => T): T {
    const name = `sp_${(this.savepointCounter += 1)}`;
    const outermost = !this.raw.isTransaction;
    this.raw.exec(outermost ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${name}`);
    try {
      const result = fn();
      this.raw.exec(outermost ? 'COMMIT' : `RELEASE ${name}`);
      return result;
    } catch (error) {
      if (outermost) this.raw.exec('ROLLBACK');
      else this.raw.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
      throw error;
    }
  }

  close(): void {
    this.cache.clear();
    if (this.raw.isOpen) this.raw.close();
  }
}
