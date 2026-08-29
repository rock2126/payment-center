import Decimal from 'decimal.js';

export const DEFAULT_PENDING_COLLECTION_ALERT_THRESHOLD_USD = '40000.0000';

export type AssetAdminConfigValue = {
  value: string;
  source: 'environment' | 'default';
};

/**
 * 待归集 USD 告警阈值。
 *
 * 通过 Worker 变量调整，不需要修改业务代码；非法值安全回退到 40000。
 * 返回值固定为 4 位小数字符串，保持资产管理接口的金额契约一致。
 */
export function resolvePendingCollectionAlertThresholdUsd(raw?: string): AssetAdminConfigValue {
  const configured = raw?.trim();
  if (!configured) {
    return { value: DEFAULT_PENDING_COLLECTION_ALERT_THRESHOLD_USD, source: 'default' };
  }

  try {
    const threshold = new Decimal(configured);
    if (!threshold.isFinite() || threshold.isNegative()) {
      return { value: DEFAULT_PENDING_COLLECTION_ALERT_THRESHOLD_USD, source: 'default' };
    }
    return { value: threshold.toFixed(4), source: 'environment' };
  } catch {
    return { value: DEFAULT_PENDING_COLLECTION_ALERT_THRESHOLD_USD, source: 'default' };
  }
}
