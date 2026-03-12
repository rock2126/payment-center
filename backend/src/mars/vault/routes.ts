/**
 * Mars Vault Routes (Stub)
 * PYUSD/Kamino vault routes have been removed.
 * MLP vault is now served by /api/vault-mlp (src/routes/vault-mlp.ts)
 */
import { Hono } from 'hono';
import type { Env } from '../../index';

export const marsVaultRoutes = new Hono<{ Bindings: Env }>();
