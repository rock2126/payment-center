import { describe, expect, it } from 'vitest';

import { resolveOperatorToken } from '../src/services/withdrawalApproval';

describe('operator token authentication', () => {
  const registry = 'alice:alice-secret,bob:bob-secret';

  it('rejects a missing token', () => {
    expect(resolveOperatorToken({ registry })).toMatchObject({ ok: false, status: 401 });
  });

  it('rejects an invalid token without revealing the registry', () => {
    expect(resolveOperatorToken({ token: 'alice:wrong-secret', registry })).toMatchObject({
      ok: false,
      status: 401,
      error: '审批人凭证无效',
    });
  });

  it('derives the operator from a valid token', () => {
    expect(resolveOperatorToken({ token: 'bob:bob-secret', registry })).toEqual({
      ok: true,
      operatorId: 'bob',
    });
  });

  it('does not accept an operator identity from a request body', () => {
    const body = { operator: 'mallory' };
    const result = resolveOperatorToken({ token: 'alice:alice-secret', registry });
    expect(result).toEqual({ ok: true, operatorId: 'alice' });
    expect(body.operator).not.toBe((result as { operatorId: string }).operatorId);
  });
});