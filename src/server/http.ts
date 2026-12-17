import type { Context } from 'hono';
import type { z } from 'zod';
import { badRequest } from './errors.js';

/** Parses and validates a JSON request body; any problem becomes a 400. */
export async function parseJson<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw badRequest('Request body must be valid JSON', 'invalid_json');
  }
  return schema.parse(body);
}

export function parseQuery<S extends z.ZodType>(c: Context, schema: S): z.output<S> {
  return schema.parse(c.req.query());
}
