import Decimal from 'decimal.js';

export type GasSpendCategory = 'consumption' | 'funding';

/** funding 不参与消耗占比；缺金额/完整分母时返回 null，避免用不完整数据制造百分比。 */
export function gasSpendSharePercent(
  amountUsd: string | null,
  category: GasSpendCategory,
  consumptionTotalUsd: Decimal | null,
): string | null {
  if (category !== 'consumption' || amountUsd == null || consumptionTotalUsd == null) return null;
  if (consumptionTotalUsd.isZero()) return '0.00';
  try {
    return new Decimal(amountUsd).div(consumptionTotalUsd).mul(100).toFixed(2);
  } catch {
    return null;
  }
}
