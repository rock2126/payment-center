/**
 * Safeheron MPC Sign（Ed25519）服务 — 对自拼 Solana 交易做托管签名
 *
 * 背景（backend/docs/SAFEHERON_MPC_SIGN_SOLANA_MEMO.md）：
 *   Safeheron 托管转账（/v3/transactions/create）在 Solana 上无法附加链上 memo，
 *   changeType=4/6 的结算/返佣/赠金发放需要成交明细上链，因此改为：
 *   自己拼 SPL 转账 + Memo Program 指令 → MPC Sign 拿金库 Ed25519 签名 → 自行广播。
 *
 * 官方文档关键点（docs.safeheron.com/api/en.html 已核实）：
 *   - Ed25519 的 dataList[].data 不定长，可直接传序列化后的完整 message hex
 *   - customerRefId 幂等：重复提交返回 9001 + 原 txKey，可据此恢复原签名请求
 *   - 未开通 MPC Sign policy 时返回 9028（需联系 Safeheron Support 开通）
 */

import type { Env } from '../../index';
import { createSafeheronClient } from './client';

export interface MpcSignRecord {
  txKey: string;
  transactionStatus: 'SUBMITTED' | 'SIGNING' | 'COMPLETED' | 'FAILED' | 'REJECTED' | 'CANCELLED';
  transactionSubStatus?: string;
  customerRefId?: string;
  signAlg?: string;
  dataList?: Array<{ note?: string; data: string; sig?: string }>;
}

/** Safeheron 错误消息里提取业务错误码（client.post 抛 `[Safeheron] API error <code>: ...`） */
export function safeheronErrorCode(err: unknown): number | null {
  const m = /API error (\d+)/.exec(err instanceof Error ? err.message : String(err));
  return m ? Number(m[1]) : null;
}

/** MPC Sign policy 未开通（9028）——调用方可据此回落托管转账路径 */
export function isMpcSignNotEnabled(err: unknown): boolean {
  return safeheronErrorCode(err) === 9028;
}

/**
 * 创建 Ed25519 MPC Sign 请求。
 * customerRefId 幂等：撞 9001 时按 customerRefId 查回已有请求并返回其 txKey，
 * 调用方随后轮询即可拿到（同一份 message 的）原签名 —— 崩溃重试不会产生第二份签名。
 */
export async function createMpcSignEd25519(
  env: Env,
  params: { customerRefId: string; sourceAccountKey: string; dataHex: string; note?: string },
): Promise<{ txKey: string; reused: boolean }> {
  const client = createSafeheronClient(env);
  try {
    const resp = await client.post<{ txKey: string }>('/v1/transactions/mpcsign/create', {
      customerRefId: params.customerRefId,
      sourceAccountKey: params.sourceAccountKey,
      signAlg: 'ed25519',
      dataList: [{ data: params.dataHex, note: (params.note ?? '').slice(0, 180) }],
    });
    return { txKey: resp.txKey, reused: false };
  } catch (err) {
    if (safeheronErrorCode(err) === 9001) {
      const existing = await getMpcSignOne(env, { customerRefId: params.customerRefId });
      if (existing) return { txKey: existing.txKey, reused: true };
    }
    throw err;
  }
}

/** 查询单个 MPC Sign 请求（txKey 或 customerRefId 至少传一个） */
export async function getMpcSignOne(
  env: Env,
  params: { txKey?: string; customerRefId?: string },
): Promise<MpcSignRecord | null> {
  const client = createSafeheronClient(env);
  try {
    return await client.post<MpcSignRecord>('/v1/transactions/mpcsign/one', params);
  } catch (err) {
    console.warn(`[MpcSign] one query failed: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

/**
 * 轮询直至签名完成，返回 { sigHex, dataHex }。
 * dataHex 回传的是 Safeheron 记录里的原始被签数据 —— 9001 复用场景下以它为准
 * 重建交易（保证 message 与签名一致，而不是本次重拼的新 blockhash 版本）。
 * Ed25519 签名为 64 字节 R+S；响应 sig 若带多余尾部（secp 格式的 V 位）截前 128 hex。
 */
export async function pollMpcSignSig(
  env: Env,
  txKey: string,
  opts?: { timeoutMs?: number; intervalMs?: number },
): Promise<{ sigHex: string; dataHex: string }> {
  const timeoutMs = opts?.timeoutMs ?? 60_000;
  const intervalMs = opts?.intervalMs ?? 2_500;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const rec = await getMpcSignOne(env, { txKey });
    if (rec) {
      const st = rec.transactionStatus;
      if (st === 'FAILED' || st === 'REJECTED' || st === 'CANCELLED') {
        throw new Error(`[MpcSign] ${txKey} terminal status=${st} sub=${rec.transactionSubStatus ?? ''}`);
      }
      const item = rec.dataList?.[0];
      if (st === 'COMPLETED' && item?.sig) {
        return { sigHex: item.sig.slice(0, 128), dataHex: item.data };
      }
    }
    if (Date.now() + intervalMs > deadline) {
      throw new Error(`[MpcSign] ${txKey} polling timeout after ${timeoutMs}ms (status=${(await getMpcSignOne(env, { txKey }))?.transactionStatus ?? 'unknown'})`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}
