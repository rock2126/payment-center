/**
 * 支付限额与费率 —— 单一事实来源（single source of truth）。
 *
 * 对应文档：backend/docs/payment-limits-config.md
 * 入金/出金最低额校验、出金服务费计算均从这里取值，请勿在业务代码里再写魔法数字。
 */

// ── 入金最低额（USD，按链）────────────────────────────────────────────────────
// 低于此值不上账（链上资金已到，但不计入用户余额、不触发归集）。
// 稳定币（USDC/USDT）按 1:1 视作 USD。

export const DEFAULT_MIN_DEPOSIT_USD = 10;

// 键同时覆盖两套链名写法：deposit-address 的 chainId（SOL/ETH/TRON）
// 与 auto-bridge 的链名（ethereum/bsc/base/polygon，经 getMinDepositUsd 大写匹配）。
export const MIN_DEPOSIT_USD: Record<string, number> = {
  SOL: 10,
  ETH: 10,
  ETHEREUM: 10,
  BSC: 10,
  BASE: 10,
  POLYGON: 10,
  TRON: 20,
};

/** 取某条链的入金最低额（USD）。未配置的链回落默认值。 */
export function getMinDepositUsd(chain: string): number {
  return MIN_DEPOSIT_USD[(chain ?? '').toUpperCase()] ?? DEFAULT_MIN_DEPOSIT_USD;
}

// ── 出金最低额（USD，按链）────────────────────────────────────────────────────

export const DEFAULT_MIN_WITHDRAW_USD = 10;

export const MIN_WITHDRAW_USD: Record<string, number> = {
  SOL: 10,
};

/** 取某条链的出金最低额（USD）。未配置的链回落默认值。 */
export function getMinWithdrawUsd(chain: string): number {
  return MIN_WITHDRAW_USD[(chain ?? '').toUpperCase()] ?? DEFAULT_MIN_WITHDRAW_USD;
}

// ── 出金服务费 ────────────────────────────────────────────────────────────────
// 0.01%，从到账额扣除：链上转 amount − fee 给收款人，账面扣用户全额 amount，
// 差额（fee）留在平台出金热钱包。

export const SERVICE_FEE_RATE = 0.0001; // 0.01%
export const SERVICE_FEE_RATE_DISPLAY = '0.01%';

/**
 * 计算服务费（与入参同单位，截断到 6 位小数）。
 * @param amount 出金金额（人类可读单位，如 100.5）
 */
export function calcServiceFee(amount: number): number {
  return Number((amount * SERVICE_FEE_RATE).toFixed(6));
}
