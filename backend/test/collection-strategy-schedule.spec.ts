import { describe, expect, it } from 'vitest';
import { resolveCollectionRunMode } from '../src/cron/collection-executor';

describe('collection strategy schedule semantics', () => {
  const now = Date.parse('2026-08-21T10:00:00.000Z');

  it('runs the normal threshold scan when its interval is due', () => {
    expect(resolveCollectionRunMode({
      now, intervalMinutes: 30, lastRunAt: now - 30 * 60_000,
      maxStorageAmount: '100000000', lastImmediateScanAt: now - 10_000,
    })).toBe('normal');
  });

  it('runs only the max-storage scan each minute while normal interval is not due', () => {
    expect(resolveCollectionRunMode({
      now, intervalMinutes: 30, lastRunAt: now - 5 * 60_000,
      maxStorageAmount: '100000000', lastImmediateScanAt: now - 60_000,
    })).toBe('immediate');
  });

  it('does not let an immediate scan reset the normal interval', () => {
    expect(resolveCollectionRunMode({
      now, intervalMinutes: 30, lastRunAt: now - 31 * 60_000,
      maxStorageAmount: '100000000', lastImmediateScanAt: now,
    })).toBe('normal');
  });

  it('does not schedule minute scans without a positive max-storage value', () => {
    expect(resolveCollectionRunMode({
      now, intervalMinutes: 30, lastRunAt: now - 5 * 60_000,
      maxStorageAmount: null, lastImmediateScanAt: null,
    })).toBeNull();
  });
});
