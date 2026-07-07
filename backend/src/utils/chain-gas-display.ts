/**
 * 链 → Gas 币种/展示名/最小单位换算基数——单一数据源。
 *
 * 在 collection-executor.ts（CHAIN_GAS_CURRENCY/CHAIN_GAS_DIVISOR）和
 * trade-payment.ts（GAS_DIVISOR、chainDisplayName、chainCurrency）各存在一份，
 * 三份定义各自维护，已经在 BSC 的 key 拼法上出现分歧（'BSC' vs 'BSC_BNB'）导致过
 * 金额不换算、币种错标的 bug。统一收在这一处，新增链时只改一个地方。
 *
 * collection_tasks.chainId / 对账巡检用外部约定 'BSC'，
 * wallet-sweep 的 SweepRecord/EVM_CHAINS 内部用 'BSC_BNB'——两个 key 都要收。
 */

export const CHAIN_DISPLAY_NAME: Record<string, string> = {
  SOL: 'Solna链', ETH: 'Ethereum链', TRON: 'Tron链', BNB: 'BNB Chain链',
  BSC: 'BNB Chain链', BSC_BNB: 'BNB Chain链',
};

export const CHAIN_GAS_CURRENCY: Record<string, string> = {
  SOL: 'SOL', TRON: 'TRX', ETH: 'ETH', BNB: 'BNB', BSC: 'BNB', BSC_BNB: 'BNB',
};

// 最小单位换算基数：sun/lamports/wei → 可读数量
export const CHAIN_GAS_DIVISOR: Record<string, number> = {
  SOL: 1e9, TRON: 1e6, ETH: 1e18, BSC: 1e18, BSC_BNB: 1e18,
};

/** 把归集 gasFee（链上最小单位字符串，sun/lamports/wei）换算成展示用的（币种, 可读数量）。 */
export function toGasDisplay(chainId: string, gasFeeSmallestUnits: string | null): { currency: string; amount: string | null } {
  const currency = CHAIN_GAS_CURRENCY[chainId] ?? chainId;
  if (gasFeeSmallestUnits == null) return { currency, amount: null };
  const divisor = CHAIN_GAS_DIVISOR[chainId];
  if (!divisor) return { currency, amount: gasFeeSmallestUnits };
  return { currency, amount: (parseFloat(gasFeeSmallestUnits) / divisor).toFixed(8) };
}
