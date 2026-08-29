import { describe, expect, it } from 'vitest';

import {
  DEFAULT_PENDING_COLLECTION_ALERT_THRESHOLD_USD,
  resolvePendingCollectionAlertThresholdUsd,
} from '../src/utils/asset-admin-config';

describe('asset admin runtime configuration', () => {
  it('uses the documented default when the threshold is not configured', () => {
    expect(resolvePendingCollectionAlertThresholdUsd(undefined)).toEqual({
      value: DEFAULT_PENDING_COLLECTION_ALERT_THRESHOLD_USD,
      source: 'default',
    });
  });

  it('normalizes an operationally configured threshold to four decimals', () => {
    expect(resolvePendingCollectionAlertThresholdUsd(' 52000.5 ')).toEqual({
      value: '52000.5000',
      source: 'environment',
    });
  });

  it.each(['not-a-number', '-1', 'Infinity'])('falls back safely for invalid value %s', (value) => {
    expect(resolvePendingCollectionAlertThresholdUsd(value)).toEqual({
      value: DEFAULT_PENDING_COLLECTION_ALERT_THRESHOLD_USD,
      source: 'default',
    });
  });
});
