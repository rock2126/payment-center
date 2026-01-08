/**
 * Standalone middleware - inject services into Hono context
 */

import { Context, Next } from 'hono';
import { getStandaloneContext } from './context';
import type { Env } from '../index';

/**
 * Inject standalone services into context variables
 */
export async function standaloneMiddleware(c: Context<{ Bindings: Env }>, next: Next) {
  const ctx = getStandaloneContext();
  
  // Inject services into context variables
  c.set('db', ctx.db);
  c.set('privyDb', ctx.privyDb);
  c.set('redis', ctx.redis);
  c.set('kv', ctx.kv);
  c.set('walletService', ctx.walletService);
  c.set('pgPool', ctx.pgPool);
  c.set('privyPool', ctx.privyPool);
  
  await next();
}
