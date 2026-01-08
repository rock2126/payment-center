#!/usr/bin/env bun

/**
 * Mars Backend - System Integration Test
 * 
 * Tests all critical components after migration from Cloudflare Workers to standalone Bun server
 */

import { Pool } from 'pg';
import Redis from 'ioredis';

const COLORS = {
  reset: '\x1b[0m',
  bright: '\x1b[1m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
};

function log(message: string, color = COLORS.reset) {
  console.log(`${color}${message}${COLORS.reset}`);
}

function logSuccess(message: string) {
  log(`✅ ${message}`, COLORS.green);
}

function logError(message: string) {
  log(`❌ ${message}`, COLORS.red);
}

function logInfo(message: string) {
  log(`ℹ️  ${message}`, COLORS.cyan);
}

function logWarning(message: string) {
  log(`⚠️  ${message}`, COLORS.yellow);
}

interface TestResult {
  name: string;
  passed: boolean;
  error?: string;
  duration: number;
}

const results: TestResult[] = [];

async function runTest(name: string, testFn: () => Promise<void>): Promise<void> {
  const startTime = Date.now();
  log(`\n🧪 Testing: ${name}`, COLORS.bright);
  
  try {
    await testFn();
    const duration = Date.now() - startTime;
    logSuccess(`Passed (${duration}ms)`);
    results.push({ name, passed: true, duration });
  } catch (error) {
    const duration = Date.now() - startTime;
    const errorMessage = error instanceof Error ? error.message : String(error);
    logError(`Failed: ${errorMessage}`);
    results.push({ name, passed: false, error: errorMessage, duration });
  }
}

// ==================== Test 1: Environment Variables ====================
async function testEnvironment() {
  const required = [
    'DATABASE_URL',
    'PRIVY_DATABASE_URL',
    'REDIS_URL',
    'KEY',
  ];

  const missing: string[] = [];
  for (const key of required) {
    if (!process.env[key]) {
      missing.push(key);
    }
  }

  if (missing.length > 0) {
    throw new Error(`Missing required env vars: ${missing.join(', ')}`);
  }

  logInfo(`All ${required.length} required environment variables present`);
}

// ==================== Test 2: PostgreSQL Connection ====================
async function testPostgreSQL() {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 1,
    connectionTimeoutMillis: 5000,
  });

  try {
    const client = await pool.connect();
    const result = await client.query('SELECT current_database(), version()');
    logInfo(`Connected to: ${result.rows[0].current_database}`);
    client.release();
  } finally {
    await pool.end();
  }
}

// ==================== Test 3: Privy PostgreSQL Connection ====================
async function testPrivyPostgreSQL() {
  const pool = new Pool({
    connectionString: process.env.PRIVY_DATABASE_URL,
    max: 1,
    connectionTimeoutMillis: 5000,
  });

  try {
    const client = await pool.connect();
    const result = await client.query('SELECT current_database()');
    logInfo(`Connected to Privy DB: ${result.rows[0].current_database}`);
    client.release();
  } finally {
    await pool.end();
  }
}

// ==================== Test 4: Redis Connection ====================
async function testRedis() {
  const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
    maxRetriesPerRequest: 3,
    connectTimeout: 5000,
  });

  try {
    const pong = await redis.ping();
    if (pong !== 'PONG') {
      throw new Error('Redis ping failed');
    }
    
    // Test set/get
    const testKey = 'test:system-check';
    const testValue = `test-${Date.now()}`;
    await redis.setex(testKey, 10, testValue);
    const retrieved = await redis.get(testKey);
    
    if (retrieved !== testValue) {
      throw new Error('Redis set/get verification failed');
    }
    
    await redis.del(testKey);
    logInfo('Redis read/write verified');
  } finally {
    await redis.quit();
  }
}

// ==================== Test 5: KV Store Table ====================
async function testKVStore() {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 1,
  });

  try {
    const client = await pool.connect();
    
    // Check if kv_store table exists
    const tableCheck = await client.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_schema = 'public' 
        AND table_name = 'kv_store'
      );
    `);
    
    if (!tableCheck.rows[0].exists) {
      throw new Error('kv_store table does not exist');
    }
    
    // Test insert
    const testKey = `test:kv:${Date.now()}`;
    const testValue = JSON.stringify({ test: true, timestamp: Date.now() });
    
    await client.query(
      'INSERT INTO kv_store (key, value, expires_at) VALUES ($1, $2, NOW() + INTERVAL \'1 minute\') ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = NOW()',
      [testKey, testValue]
    );
    
    // Test read
    const result = await client.query('SELECT value FROM kv_store WHERE key = $1', [testKey]);
    if (result.rows.length === 0) {
      throw new Error('KV store read failed');
    }
    
    // Cleanup
    await client.query('DELETE FROM kv_store WHERE key = $1', [testKey]);
    
    logInfo('KV store table read/write verified');
    client.release();
  } finally {
    await pool.end();
  }
}

// ==================== Test 6: Core Tables Existence ====================
async function testCoreTables() {
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: 1,
  });

  try {
    const client = await pool.connect();
    
    const coreTables = [
      'kv_store',
      'mars_vault_deposits',
      'mars_vault_withdrawals',
      'mars_user_positions',
    ];
    
    for (const table of coreTables) {
      const result = await client.query(`
        SELECT EXISTS (
          SELECT FROM information_schema.tables 
          WHERE table_schema = 'public' 
          AND table_name = $1
        );
      `, [table]);
      
      if (!result.rows[0].exists) {
        throw new Error(`Table ${table} does not exist`);
      }
    }
    
    logInfo(`All ${coreTables.length} core tables exist`);
    client.release();
  } finally {
    await pool.end();
  }
}

// ==================== Test 7: Server Startup ====================
async function testServerStartup() {
  logInfo('Checking if server is running...');
  
  try {
    const response = await fetch('http://localhost:3000/health', {
      signal: AbortSignal.timeout(5000),
    });
    
    if (!response.ok) {
      throw new Error(`Health check returned ${response.status}`);
    }
    
    const data = await response.json();
    logInfo(`Server version: ${data.version || 'unknown'}`);
    logInfo(`Runtime: ${data.runtime || 'unknown'}`);
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('Server not responding (timeout)');
    }
    throw new Error('Server not running. Start it with: bun run src/server.ts');
  }
}

// ==================== Main Test Runner ====================
async function main() {
  log('\n' + '='.repeat(60), COLORS.bright);
  log('  Mars Backend - System Integration Test', COLORS.bright);
  log('='.repeat(60) + '\n', COLORS.bright);

  logInfo('Starting system validation...\n');

  // Run tests
  await runTest('Environment Variables', testEnvironment);
  await runTest('PostgreSQL (mars_backend)', testPostgreSQL);
  await runTest('PostgreSQL (mars_privy)', testPrivyPostgreSQL);
  await runTest('Redis Connection', testRedis);
  await runTest('KV Store Table', testKVStore);
  await runTest('Core Database Tables', testCoreTables);
  await runTest('Server Health Check', testServerStartup);

  // Print summary
  log('\n' + '='.repeat(60), COLORS.bright);
  log('  Test Summary', COLORS.bright);
  log('='.repeat(60) + '\n', COLORS.bright);

  const passed = results.filter(r => r.passed).length;
  const failed = results.filter(r => !r.passed).length;
  const totalDuration = results.reduce((sum, r) => sum + r.duration, 0);

  results.forEach(result => {
    if (result.passed) {
      logSuccess(`${result.name} (${result.duration}ms)`);
    } else {
      logError(`${result.name}: ${result.error}`);
    }
  });

  log(`\n📊 Results: ${passed}/${results.length} tests passed`, COLORS.bright);
  log(`⏱️  Total duration: ${totalDuration}ms\n`, COLORS.bright);

  if (failed > 0) {
    logError(`${failed} test(s) failed`);
    process.exit(1);
  } else {
    logSuccess('All tests passed! ✨');
    process.exit(0);
  }
}

main().catch(error => {
  logError(`Fatal error: ${error.message}`);
  process.exit(1);
});
