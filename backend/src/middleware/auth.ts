import type { Context, Next } from 'hono';
import type { Env } from '../index';
import { users, apiKeys } from '../database/schema';
import { eq } from 'drizzle-orm';

interface ApiKeyValidationResult {
  valid: boolean;
  error?: string;
  user?: {
    id: string;
    email: string;
  };
  permissions?: string[];
  tier?: string;
}

interface RateLimitResult {
  exceeded: boolean;
  limit: number;
  resetTime: string;
}

// Extend Hono Context to allow custom keys
type AuthContext = Context<{
  Bindings: Env;
  Variables: {
	user?: { id: string; email: string };
	permissions?: string[];
	tier?: string;
  };
}>;

// Helper function to check permissions
export function hasPermission(userPermissions: string[], required: string): boolean {
  return userPermissions.includes(required) || userPermissions.includes('admin_system');
}

/**
 * Authentication middleware for Hono
 * Validates API keys and checks permissions
 */
export function createAuthMiddleware() {
	return async function authMiddleware(c: AuthContext, next: Next) {
		// Extract API key from headers
		const apiKey = c.req.header('X-API-Key') || 
					  c.req.header('Authorization')?.replace('Bearer ', '');
		
		if (!apiKey) {
			return c.json({
				error: 'Authentication required',
				message: 'Please provide an API key using the X-API-Key header or Authorization Bearer token',
				timestamp: new Date().toISOString()
			}, 401);
		}

		// Validate API key
		const isValid = await validateApiKey(c.env, apiKey);
		
		if (!isValid.valid) {
			return c.json({
				error: 'Invalid API key',
				message: isValid.error || 'API key validation failed',
				timestamp: new Date().toISOString()
			}, 401);
		}

		// Check rate limits
		const rateLimit = await checkRateLimit(
			c.env,
			isValid.user?.id ?? '',
			isValid.tier ?? 'free'
		);
		
		if (rateLimit.exceeded) {
			return c.json({
				error: 'Rate limit exceeded',
				message: `Rate limit of ${rateLimit.limit} requests exceeded. Reset at ${rateLimit.resetTime}`,
				timestamp: new Date().toISOString()
			}, 429);
		}

		// Store user info in context for handlers
		c.set('user', isValid.user);
		c.set('permissions', isValid.permissions);
		c.set('tier', isValid.tier);

		// Track API usage
		await trackApiUsage(
			c.env,
			isValid.apiKeyId ?? '', // pass the real api_key_id, fallback to ''
			c.req.path,
			c.req.method,
			isValid.user?.id ?? ''
		);

		await next();
	};
}

/**
 * Validate API key
 */
// API key validation function
export async function validateApiKey(env: any, apiKey: string): Promise<ApiKeyValidationResult & { apiKeyId?: string }> {
  if (!apiKey) {
	return { valid: false, error: 'API key is required' };
  }

  try {
	// Database lookup for production keys
	if (!env.D1_SAFEHERON_DATABASE) {
	  return { valid: false, error: 'Database not available' };
	}

	// Hash the incoming key before comparing (SHA-256)
	const encoder = new TextEncoder();
	const keyBuffer = await crypto.subtle.digest('SHA-256', encoder.encode(apiKey));
	const keyHash = Array.from(new Uint8Array(keyBuffer)).map(b => b.toString(16).padStart(2, '0')).join('');

	// Find API key by SHA-256 hash
	const keyRecord = await env.D1_SAFEHERON_DATABASE.prepare(`
	  SELECT ak.*, u.id as user_id, u.email, u.status as user_status,
			 ak.permissions
	  FROM api_keys ak
	  JOIN users u ON ak.user_id = u.id
	  WHERE ak.key_hash = ? AND ak.status = 'active' AND u.status = 'active'
	`).bind(keyHash).first();

	if (!keyRecord) {
	  return { valid: false, error: 'API key not found or inactive' };
	}

	// Check expiration
	if (keyRecord.expires_at && new Date(keyRecord.expires_at) < new Date()) {
	  return { valid: false, error: 'API key has expired' };
	}

	// Parse permissions
	let permissions = [];
	try {
	  permissions = JSON.parse(keyRecord.permissions || '[]');
	} catch (e) {
	  console.error('Failed to parse permissions:', e);
	}

	return {
	  valid: true,
	  user: {
		id: keyRecord.user_id,
		email: keyRecord.email
	  },
	  permissions,
	  tier: keyRecord.tier,
	  apiKeyId: keyRecord.id // <-- use the real api_keys.id
	};
  } catch (error) {
	console.error('API key validation error:', error);
	return { valid: false, error: 'Validation failed' };
  }
  // Fallback for all code paths
  return { valid: false, error: 'Unknown error' };
}

/**
 * Check rate limits — sliding window using Cloudflare KV
 */
export async function checkRateLimit(env: any, userId: string, tier: string): Promise<RateLimitResult> {
  const limits: Record<string, number> = {
	free: 50,
	basic: 1000,
	pro: 10000,
	enterprise: 999999,
  };
  const limit = limits[tier] ?? 50;

  if (!env.stateStore || !userId) {
	// KV unavailable — fail closed: deny all requests to prevent rate-limit bypass
	console.warn('[RateLimit] KV unavailable, denying request (fail-closed)');
	return { exceeded: true, limit, resetTime: new Date(Date.now() + 3600000).toISOString() };
  }

  const windowMs = 3600000; // 1-hour window
  const windowStart = Math.floor(Date.now() / windowMs) * windowMs;
  const kvKey = `ratelimit:${userId}:${windowStart}`;
  const resetTime = new Date(windowStart + windowMs).toISOString();

  try {
	const raw = await env.stateStore!.get(kvKey);
	const current = raw ? parseInt(raw, 10) : 0;

	if (current >= limit) {
	  return { exceeded: true, limit, resetTime };
	}

	// Increment counter, expire at window end
	const ttlSeconds = Math.ceil((windowStart + windowMs - Date.now()) / 1000);
	await env.stateStore!.put(kvKey, String(current + 1), { expirationTtl: ttlSeconds });
	return { exceeded: false, limit, resetTime };
  } catch (e) {
	console.error('[RateLimit] KV error:', e);
	// Fail closed on KV errors
	return { exceeded: true, limit, resetTime };
  }
}

/**
 * Track API usage
 */
import { nanoid } from 'nanoid';

export async function trackApiUsage(env: any, apiKeyId: string, endpoint: string, method: string, userId: string): Promise<void> {
	// In production, this would track usage statistics
	console.log(`API Usage: ${apiKeyId} -> ${endpoint} at ${new Date().toISOString()}`);
	try {
		if (!env.D1_SAFEHERON_DATABASE) return;

		const id = nanoid();
		await env.D1_SAFEHERON_DATABASE.prepare(`
		INSERT INTO api_usage (id, api_key_id, user_id, endpoint, method, status_code, timestamp, date)
		VALUES (?, ?, ?, ?, ?, 200, ?, ?)
		`).bind(
			id,
			apiKeyId, // now the real api_key_id
			userId,
			endpoint,
			method,
			Date.now(),
			new Date().toISOString().split('T')[0]
		).run();
	} catch (error) {
		console.error('Failed to track API usage:', error);
	}
}

/**
 * Permission check middleware
 */
export function requirePermission(permission: string) {
  return async function permissionMiddleware(c: AuthContext, next: Next) {
	const permissions = c.get('permissions') ?? [];
	if (!permissions.includes(permission) && !permissions.includes('admin')) {
	  return c.json({
		error: 'Insufficient permissions',
		message: `This endpoint requires '${permission}' permission`,
		timestamp: new Date().toISOString()
	  }, 403);
	}
	await next();
  };
}
