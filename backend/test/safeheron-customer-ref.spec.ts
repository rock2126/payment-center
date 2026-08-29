import { describe, expect, it } from 'vitest';
import { buildSafeheronCustomerRef } from '../src/services/safeheron/transaction.service';

describe('Safeheron customerRefId derivation', () => {
  it('is deterministic, short, and contains no raw business identifier', async () => {
    const businessKey = '5KtPnSgYyJH/raw-order:customer@example.test';
    const first = await buildSafeheronCustomerRef('depcon', businessKey);
    const second = await buildSafeheronCustomerRef('depcon', businessKey);

    expect(first).toBe(second);
    expect(first).toMatch(/^depcon_[0-9a-f]{48}$/);
    expect(first).not.toContain('customer');
  });

  it('separates namespaces and business keys', async () => {
    const refs = await Promise.all([
      buildSafeheronCustomerRef('activity', 'task-1'),
      buildSafeheronCustomerRef('rebate', 'task-1'),
      buildSafeheronCustomerRef('activity', 'task-2'),
    ]);
    expect(new Set(refs).size).toBe(3);
  });
});
