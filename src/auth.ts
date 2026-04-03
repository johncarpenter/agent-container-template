import { createMiddleware } from 'hono/factory';
import { timingSafeEqual } from 'node:crypto';
import type { RuntimeConfig } from './types.js';

export function createAuthMiddleware(config: RuntimeConfig) {
  return createMiddleware(async (c, next) => {
    if (config.authMode === 'none') {
      return next();
    }

    if (config.authMode === 'bearer') {
      const authHeader = c.req.header('authorization');
      if (!authHeader?.startsWith('Bearer ')) {
        return c.json({ error: 'Missing or invalid Authorization header' }, 401);
      }

      const token = authHeader.slice(7);
      if (!config.authBearerToken || !safeCompare(token, config.authBearerToken)) {
        return c.json({ error: 'Invalid bearer token' }, 401);
      }

      return next();
    }

    if (config.authMode === 'gcp-iap') {
      // TODO: Validate GCP IAP JWT token (stretch goal)
      const jwt = c.req.header('x-goog-iap-jwt-assertion');
      if (!jwt) {
        return c.json({ error: 'Missing IAP JWT assertion' }, 401);
      }
      // For v1, just check the header exists. Full validation is a stretch goal.
      return next();
    }

    return c.json({ error: 'Unknown auth mode' }, 500);
  });
}

function safeCompare(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf-8');
  const bufB = Buffer.from(b, 'utf-8');
  if (bufA.length !== bufB.length) {
    // Compare against self to prevent timing leak on length difference
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}
