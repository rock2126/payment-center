import type { Env } from '../index';

const TOKEN_ID = 'SOL_USDC';
const CHAIN_ID = 'SOL';

export interface SafeheronWithdrawalAccountingInput {
  withdrawalId: string;
  userId: string;
  walletId: string;
  sourceChainId: string;
  sourceTokenId: string;
  fromAddress: string;
  toAddress: string;
  amountMicro: string;
  feeMicro?: string;
}

function eventId(type: 'initiated' | 'completed' | 'failed', withdrawalId: string): string {
  return `evt_withdrawal_${type}_${withdrawalId}`;
}

export async function prepareSafeheronWithdrawalAccounting(
  env: Env,
  input: SafeheronWithdrawalAccountingInput,
): Promise<void> {
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1) throw new Error('D1_SAFEHERON_DATABASE is required for withdrawal accounting');

  const amount = BigInt(input.amountMicro);
  if (amount <= 0n) throw new Error('Withdrawal amount must be positive');

  const existingWithdrawal = await d1.prepare(`
    SELECT user_id, chain_id, token_id, to_address, amount, COALESCE(fee, '0') AS fee, status
      FROM withdrawals WHERE withdraw_id = ? LIMIT 1
  `).bind(input.withdrawalId).first<{
    user_id: string;
    chain_id: string;
    token_id: string;
    to_address: string;
    amount: string;
    fee: string;
    status: string;
  }>();
  if (existingWithdrawal) {
    const expectedFee = input.feeMicro ?? '0';
    const mismatch = existingWithdrawal.user_id !== input.userId
      || existingWithdrawal.chain_id !== input.sourceChainId
      || existingWithdrawal.token_id !== input.sourceTokenId
      || existingWithdrawal.to_address !== input.toAddress
      || existingWithdrawal.amount !== input.amountMicro
      || existingWithdrawal.fee !== expectedFee;
    if (mismatch) throw new Error(`Withdrawal requestId conflict: immutable fields changed for ${input.withdrawalId}`);
    if (existingWithdrawal.status === 'completed' || existingWithdrawal.status === 'failed') {
      throw new Error(`Withdrawal requestId is terminal and cannot be reused: ${input.withdrawalId} (${existingWithdrawal.status})`);
    }
  }

  const balance = await d1.prepare(
    `SELECT balance, frozen_balance FROM user_balances WHERE user_id = ? AND token_id = ? LIMIT 1`,
  ).bind(input.userId, TOKEN_ID).first<{ balance: string; frozen_balance: string }>();
  if (!balance) throw new Error(`Balance record not found for user=${input.userId} token=${TOKEN_ID}`);

  const available = BigInt(balance.balance) - BigInt(balance.frozen_balance);
  const existingEvent = await d1.prepare(
    `SELECT 1 AS found FROM ledger_events WHERE event_id = ? LIMIT 1`,
  ).bind(eventId('initiated', input.withdrawalId)).first<{ found: number }>();
  if (!existingEvent && available < amount) {
    throw new Error(`Insufficient available balance: ${available} < ${amount}`);
  }

  const now = Date.now();
  const fee = input.feeMicro ?? '0';
  await d1.batch([
    d1.prepare(`
      INSERT INTO withdrawals (
        withdraw_id, user_id, wallet_id, chain_id, token_id, from_address, to_address,
        amount, fee, status, trade_account_id, route_type, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 'direct', ?, ?)
      ON CONFLICT(withdraw_id) DO NOTHING
    `).bind(
      input.withdrawalId, input.userId, input.walletId, input.sourceChainId,
      input.sourceTokenId, input.fromAddress, input.toAddress, input.amountMicro,
      fee, input.userId, now, now,
    ),
    d1.prepare(`
      UPDATE user_balances
         SET frozen_balance = CAST(CAST(frozen_balance AS INTEGER) + ? AS TEXT), last_updated = ?
       WHERE user_id = ? AND token_id = ?
         AND CAST(balance AS INTEGER) - CAST(frozen_balance AS INTEGER) >= CAST(? AS INTEGER)
         AND NOT EXISTS (SELECT 1 FROM ledger_events WHERE event_id = ?)
    `).bind(input.amountMicro, now, input.userId, TOKEN_ID, input.amountMicro, eventId('initiated', input.withdrawalId)),
    d1.prepare(`
      INSERT INTO ledger_events (
        event_id, user_id, event_type, withdrawal_id, chain, token, amount,
        balance_before, balance_after, metadata, created_at
      )
      SELECT ?, ?, 'withdrawal_initiated', ?, ?, ?, ?, ?, ?, ?, ?
       WHERE changes() > 0
      ON CONFLICT(event_id) DO NOTHING
    `).bind(
      eventId('initiated', input.withdrawalId), input.userId, input.withdrawalId,
      input.sourceChainId, input.sourceTokenId, input.amountMicro,
      balance.balance, balance.balance,
      JSON.stringify({ frozenBefore: balance.frozen_balance, frozenAfter: (BigInt(balance.frozen_balance) + amount).toString() }),
      now,
    ),
  ]);

  const prepared = await d1.prepare(
    `SELECT 1 AS found FROM ledger_events WHERE event_id = ? LIMIT 1`,
  ).bind(eventId('initiated', input.withdrawalId)).first<{ found: number }>();
  if (!prepared) {
    await d1.prepare(
      `DELETE FROM withdrawals WHERE withdraw_id = ? AND status = 'pending' AND transaction_id IS NULL`,
    ).bind(input.withdrawalId).run();
    throw new Error(`Failed to freeze balance for withdrawal=${input.withdrawalId}`);
  }
}

export async function markSafeheronWithdrawalSubmitted(
  env: Env,
  withdrawalId: string,
  params: { safeheronTxKey: string; musdReclaimTxHash?: string; chainOutTxHash?: string },
): Promise<void> {
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1) return;
  const now = Date.now();
  await d1.prepare(`
    UPDATE withdrawals
       SET transaction_id = ?, status = 'submitted', musd_reclaim_tx_hash = ?,
           musd_reclaim_status = ?, chain_out_tx_hash = COALESCE(?, chain_out_tx_hash),
           chain_out_status = 'pending', submitted_at = COALESCE(submitted_at, ?), updated_at = ?
     WHERE withdraw_id = ? AND status IN ('pending', 'submitted', 'processing')
  `).bind(
    params.safeheronTxKey,
    params.musdReclaimTxHash ?? null,
    params.musdReclaimTxHash ? 'confirmed' : null,
    params.chainOutTxHash ?? null,
    now,
    now,
    withdrawalId,
  ).run();
}

export async function claimSafeheronMusdReclaim(
  env: Env,
  withdrawalId: string,
): Promise<'claimed' | 'confirmed' | 'in_flight'> {
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1) throw new Error('D1_SAFEHERON_DATABASE is required for MUSD reclaim claim');
  const claimed = await d1.prepare(`
    UPDATE withdrawals SET musd_reclaim_status = 'processing', updated_at = ?
     WHERE withdraw_id = ? AND musd_reclaim_status IS NULL
    RETURNING withdraw_id
  `).bind(Date.now(), withdrawalId).first<{ withdraw_id: string }>();
  if (claimed) return 'claimed';
  const row = await d1.prepare(
    `SELECT musd_reclaim_status FROM withdrawals WHERE withdraw_id = ? LIMIT 1`,
  ).bind(withdrawalId).first<{ musd_reclaim_status: string | null }>();
  if (row?.musd_reclaim_status === 'confirmed') return 'confirmed';
  return 'in_flight';
}

export async function markSafeheronMusdReclaimConfirmed(
  env: Env,
  withdrawalId: string,
  txHash: string,
): Promise<void> {
  const d1 = env.D1_SAFEHERON_DATABASE;
  if (!d1) throw new Error('D1_SAFEHERON_DATABASE is required for MUSD reclaim persistence');
  await d1.prepare(`
    UPDATE withdrawals
       SET musd_reclaim_status = 'confirmed', musd_reclaim_tx_hash = ?, updated_at = ?
     WHERE withdraw_id = ? AND status IN ('pending', 'submitted', 'processing')
  `).bind(txHash, Date.now(), withdrawalId).run();
}

export async function reconcileSafeheronWithdrawalAccounting(
  env: Env,
  txKey: string,
  status: string,
  txHash?: string | null,
  failureReason?: string,
): Promise<'completed' | 'failed' | 'unchanged' | 'missing'> {
  if (!txKey.startsWith('withdraw:') || !env.D1_SAFEHERON_DATABASE) return 'unchanged';
  const d1 = env.D1_SAFEHERON_DATABASE;
  const withdrawalId = txKey.slice('withdraw:'.length);
  const withdrawal = await d1.prepare(`
    SELECT withdraw_id, user_id, chain_id, token_id, amount, status
      FROM withdrawals WHERE withdraw_id = ? LIMIT 1
  `).bind(withdrawalId).first<{
    withdraw_id: string;
    user_id: string;
    chain_id: string;
    token_id: string;
    amount: string;
    status: string;
  }>();
  if (!withdrawal) return 'missing';
  if (withdrawal.status === 'completed' || withdrawal.status === 'failed') return 'unchanged';

  const normalized = status.toLowerCase();
  const isSuccess = normalized === 'success';
  const isFailure = normalized === 'failed' || normalized === 'rejected';
  if (!isSuccess && !isFailure) {
    await d1.prepare(`
      UPDATE withdrawals SET status = 'processing', chain_out_tx_hash = COALESCE(?, chain_out_tx_hash), updated_at = ?
       WHERE withdraw_id = ? AND status IN ('pending', 'submitted', 'processing')
    `).bind(txHash ?? null, Date.now(), withdrawalId).run();
    return 'unchanged';
  }

  const balance = await d1.prepare(
    `SELECT balance, frozen_balance FROM user_balances WHERE user_id = ? AND token_id = ? LIMIT 1`,
  ).bind(withdrawal.user_id, TOKEN_ID).first<{ balance: string; frozen_balance: string }>();
  if (!balance) throw new Error(`Balance record not found for withdrawal=${withdrawalId}`);

  const amount = BigInt(withdrawal.amount);
  const currentBalance = BigInt(balance.balance);
  const currentFrozen = BigInt(balance.frozen_balance);
  if (currentFrozen < amount) {
    throw new Error(`Frozen balance invariant failed for withdrawal=${withdrawalId}: ${currentFrozen} < ${amount}`);
  }
  if (isSuccess && currentBalance < amount) {
    throw new Error(`Balance invariant failed for withdrawal=${withdrawalId}: ${currentBalance} < ${amount}`);
  }

  const now = Date.now();
  const nextBalance = isSuccess ? currentBalance - amount : currentBalance;
  const nextFrozen = currentFrozen - amount;
  const terminalStatus = isSuccess ? 'completed' : 'failed';
  const type = isSuccess ? 'completed' : 'failed';
  const metadata = isSuccess
    ? { balanceBefore: currentBalance.toString(), balanceAfter: nextBalance.toString() }
    : { failReason: failureReason ?? 'Safeheron withdrawal failed', frozenBefore: currentFrozen.toString(), frozenAfter: nextFrozen.toString() };

  await d1.batch([
    d1.prepare(`
      UPDATE user_balances
         SET balance = CAST(CAST(balance AS INTEGER) - CAST(? AS INTEGER) AS TEXT),
             frozen_balance = CAST(CAST(frozen_balance AS INTEGER) - CAST(? AS INTEGER) AS TEXT),
             last_updated = ?
       WHERE user_id = ? AND token_id = ?
         AND CAST(frozen_balance AS INTEGER) >= CAST(? AS INTEGER)
         AND CAST(balance AS INTEGER) >= CAST(? AS INTEGER)
         AND EXISTS (
           SELECT 1 FROM withdrawals
            WHERE withdraw_id = ? AND status IN ('pending', 'submitted', 'processing')
         )
    `).bind(
      isSuccess ? withdrawal.amount : '0',
      withdrawal.amount,
      now,
      withdrawal.user_id,
      TOKEN_ID,
      withdrawal.amount,
      isSuccess ? withdrawal.amount : '0',
      withdrawalId,
    ),
    d1.prepare(`
      UPDATE withdrawals
         SET status = ?, tx_hash = COALESCE(?, tx_hash), chain_out_tx_hash = COALESCE(?, chain_out_tx_hash),
             chain_out_status = ?, updated_at = ?, completed_at = ?
       WHERE withdraw_id = ? AND status IN ('pending', 'submitted', 'processing')
    `).bind(terminalStatus, txHash ?? null, txHash ?? null, isSuccess ? 'confirmed' : 'failed', now, now, withdrawalId),
    d1.prepare(`
      INSERT INTO ledger_events (
        event_id, user_id, event_type, withdrawal_id, chain, token, amount,
        balance_before, balance_after, tx_hash, metadata, created_at
      )
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM withdrawals WHERE withdraw_id = ? AND status = ?)
         AND NOT EXISTS (SELECT 1 FROM ledger_events WHERE event_id = ?)
      ON CONFLICT(event_id) DO NOTHING
    `).bind(
      eventId(type, withdrawalId), withdrawal.user_id,
      isSuccess ? 'withdrawal_completed' : 'withdrawal_failed', withdrawalId,
      withdrawal.chain_id, withdrawal.token_id, withdrawal.amount,
      currentBalance.toString(), nextBalance.toString(), txHash ?? null,
      JSON.stringify(metadata), now, withdrawalId, terminalStatus, eventId(type, withdrawalId),
    ),
  ]);

  return isSuccess ? 'completed' : 'failed';
}
