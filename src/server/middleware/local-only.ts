import type { MiddlewareHandler } from 'hono';
import { AppError } from '../errors.js';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * PromptCrate is a local app, but any website you visit can still try to talk
 * to localhost. This blocks both attacks:
 *  - DNS rebinding: the Host header must be a loopback name (or one you configured).
 *  - CSRF: state-changing requests carrying an Origin must come from this very host.
 */
export function localOnly(extraHosts: readonly string[] = []): MiddlewareHandler {
  const allowed = new Set([...LOOPBACK, ...extraHosts.map((h) => h.toLowerCase())]);
  return async (c, next) => {
    const url = new URL(c.req.url);
    if (!allowed.has(url.hostname.toLowerCase())) {
      throw new AppError(403, 'forbidden_host', 'Requests are only accepted for localhost');
    }
    if (MUTATING.has(c.req.method)) {
      const origin = c.req.header('origin');
      if (origin !== undefined && origin !== 'null') {
        let originHost: string;
        try {
          originHost = new URL(origin).host;
        } catch {
          throw new AppError(403, 'forbidden_origin', 'Invalid Origin header');
        }
        if (originHost !== url.host) {
          throw new AppError(403, 'forbidden_origin', 'Cross-origin requests are not allowed');
        }
      } else if (origin === 'null') {
        throw new AppError(403, 'forbidden_origin', 'Cross-origin requests are not allowed');
      }
    }
    await next();
  };
}

export const securityHeaders: MiddlewareHandler = async (c, next) => {
  await next();
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('X-Frame-Options', 'DENY');
  c.header('Referrer-Policy', 'no-referrer');
  c.header(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
  );
};
