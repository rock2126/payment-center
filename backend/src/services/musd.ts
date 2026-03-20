/**
 * MUSD On-Chain Service
 *
 * 封装与 MUSD 合约的所有交互：
 *   - initMusdConfig   — 初始化全局暂停配置 PDA（部署后一次性调用）
 *   - initMusdAccount  — 初始化用户 MUSD PDA 账户（首次铸币前自动调用，幂等）
 *   - mintMusd         — 铸造 MUSD（充值入金完成后调用）
 *   - burnMusd         — 销毁 MUSD（提现审批通过后调用）
 *   - setMusdPaused    — 紧急暂停 / 恢复
 *   - getMusdBalance   — 读取链上 MUSD 余额
 *   - getMusdConfigState — 读取暂停状态
 *
 * 依赖环境变量：
 *   HELIUS_API_KEY          — Helius RPC API key
 *   MUSD_AUTHORITY_SECRET_KEY — JSON 数组格式的 Solana 私钥（64 bytes），
 *                               对应 MINT_AUTHORITY = 4AiFD35M6ZmddV9BbG6mKxvABMq8aeqz4usJSsT7c17w
 *                               使用 `wrangler secret put MUSD_AUTHORITY_SECRET_KEY` 配置
 *
 * 合约常量：
 *   Program ID:   MULLw8kQyyGDKjKtagxoKMHiKioNtZRMQbYbpzwqSaH
 *   MUSD Mint:    MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR
 *   Token Prog:   TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA
 */

import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  SystemProgram,
} from '@solana/web3.js';
import type { Env } from '../index';

// ─────────────────────────────────────────────────────────────────────────────
// 合约常量
// ─────────────────────────────────────────────────────────────────────────────
const PROGRAM_ID  = new PublicKey('MULLQnwfpXkBq7vvscZadb7T2M5ToMyEpJMzaBWLq8o');
const MUSD_MINT   = new PublicKey('MUSDdJr6kFkw2Jyk3uwogzGqmGqEcwv8sVU5oDEg7JR');
const TOKEN_PROG  = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');

const MUSD_ACCOUNT_SEED = Buffer.from('musd-tradeAccount');
const MUSD_CONFIG_SEED  = Buffer.from('musd-config');

// ─────────────────────────────────────────────────────────────────────────────
// 工具函数
// ─────────────────────────────────────────────────────────────────────────────

/** 构建 Solana RPC 连接 */
function getConnection(env: Env): Connection {
  const rpc = env.SOLANA_RPC_URL
    ?? `https://mainnet.helius-rpc.com/?api-key=${env.HELIUS_API_KEY}`;
  return new Connection(rpc, 'confirmed');
}

/** 从环境变量解码 MINT_AUTHORITY Keypair（JSON byte 数组格式） */
function getMintAuthority(env: Env): Keypair {
  const raw = env.MUSD_AUTHORITY_SECRET_KEY;
  if (!raw) throw new Error('MUSD_AUTHORITY_SECRET_KEY is not configured');
  const bytes = JSON.parse(raw) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(bytes));
}

/**
 * 计算 Anchor 指令鉴别器（discriminator）
 * discriminator = SHA-256("global:<instruction_name>")[0..8]
 */
async function buildDiscriminator(ixName: string): Promise<Buffer> {
  const preimage = `global:${ixName}`;
  const hash = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(preimage),
  );
  return Buffer.from(hash).subarray(0, 8);
}

/** Borsh 编码 String（u32 LE 长度 + UTF-8 字节） */
function encodeString(s: string): Buffer {
  const bytes = Buffer.from(s, 'utf-8');
  const len   = Buffer.allocUnsafe(4);
  len.writeUInt32LE(bytes.length, 0);
  return Buffer.concat([len, bytes]);
}

/** Borsh 编码 u64（8 bytes LE） */
function encodeU64(value: bigint): Buffer {
  const buf = Buffer.allocUnsafe(8);
  buf.writeBigUInt64LE(value, 0);
  return buf;
}

/** Borsh 编码 bool（1 byte） */
function encodeBool(value: boolean): Buffer {
  return Buffer.from([value ? 1 : 0]);
}

/** 推导 PDA 地址 */
function derivePda(seeds: Buffer[], programId: PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(seeds, programId);
}

/**
 * 发送并等待交易确认（最多 40 次轮询，约 40s）
 * CF Workers 最大 CPU 时间为 30s，此函数在 Worker 内调用时建议设置较短超时。
 */
async function sendAndWait(
  connection: Connection,
  tx: Transaction,
  signers: Keypair[],
): Promise<string> {
  // 获取 recentBlockhash 并签名
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;
  tx.feePayer = signers[0]!.publicKey;
  tx.sign(...signers);

  const rawTx = tx.serialize();
  const sig   = await connection.sendRawTransaction(rawTx, {
    skipPreflight: false,
    preflightCommitment: 'confirmed',
  });

  // 轮询确认（最多 20 次，每次 2s）
  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 2000));
    const status = await connection.getSignatureStatuses([sig]);
    const s = status.value[0];
    if (s?.err) throw new Error(`Transaction failed: ${JSON.stringify(s.err)}`);
    if (
      s?.confirmationStatus === 'confirmed' ||
      s?.confirmationStatus === 'finalized'
    ) {
      return sig;
    }
  }
  // 超时后仍返回 sig，让调用方判断
  console.warn(`[MUSD] Transaction ${sig} confirmation timeout after 40s`);
  return sig;
}

// ─────────────────────────────────────────────────────────────────────────────
// 公开 API
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 初始化全局 MusdConfig PDA（仅需调用一次，幂等保护见 Anchor init）
 * 调用方：部署后 admin 手动调用一次
 */
export async function initMusdConfig(env: Env): Promise<string> {
  const connection = getConnection(env);
  const authority  = getMintAuthority(env);
  const [configPda] = derivePda([MUSD_CONFIG_SEED], PROGRAM_ID);

  const discriminator = await buildDiscriminator('init_musd_config');
  const data = discriminator;

  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: authority.publicKey, isSigner: true,  isWritable: true  }, // authority
      { pubkey: configPda,           isSigner: false, isWritable: true  }, // musd_config (init)
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, // system_program
    ],
    data,
  });

  const tx = new Transaction().add(ix);
  const sig = await sendAndWait(connection, tx, [authority]);
  console.log(`[MUSD] initMusdConfig tx: ${sig}`);
  return sig;
}

/**
 * 初始化用户 MUSD PDA token 账户（首次铸币前调用，idempotent）
 * 对应合约指令：init_musd_account
 */
export async function initMusdAccount(env: Env, tradeAccountId: string): Promise<string> {
  const connection = getConnection(env);
  const authority  = getMintAuthority(env);
  const [musdTokenAccount] = derivePda(
    [MUSD_ACCOUNT_SEED, Buffer.from(tradeAccountId, 'utf-8')],
    PROGRAM_ID,
  );

  const discriminator = await buildDiscriminator('init_musd_account');
  const data = Buffer.concat([discriminator, encodeString(tradeAccountId)]);

  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: authority.publicKey,  isSigner: true,  isWritable: true  }, // signer
      { pubkey: MUSD_MINT,            isSigner: false, isWritable: false }, // musd_mint
      { pubkey: musdTokenAccount,     isSigner: false, isWritable: true  }, // musd_token_account
      { pubkey: TOKEN_PROG,           isSigner: false, isWritable: false }, // token_program
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }, // system_program
    ],
    data,
  });

  const tx = new Transaction().add(ix);
  const sig = await sendAndWait(connection, tx, [authority]);
  console.log(`[MUSD] initMusdAccount tradeAccountId=${tradeAccountId} tx=${sig}`);
  return sig;
}

/**
 * 铸造 MUSD 到用户链上 MUSD PDA 账户
 * 对应合约指令：mint_to
 *
 * @param tradeAccountId  平台交易账户 ID（字符串，与链下系统 ID 对应）
 * @param amount          铸币数量（MUSD 最小单位，6 位小数，与 USDC rawAmount 一致）
 */
export async function mintMusd(
  env: Env,
  tradeAccountId: string,
  amount: bigint | string,
): Promise<string> {
  const amountBn = BigInt(amount);
  if (amountBn <= 0n) throw new Error('mint amount must be > 0');

  const connection = getConnection(env);
  const authority  = getMintAuthority(env);

  const [musdTokenAccount] = derivePda(
    [MUSD_ACCOUNT_SEED, Buffer.from(tradeAccountId, 'utf-8')],
    PROGRAM_ID,
  );
  const [configPda] = derivePda([MUSD_CONFIG_SEED], PROGRAM_ID);

  const discriminator = await buildDiscriminator('mint_to');
  const data = Buffer.concat([
    discriminator,
    encodeString(tradeAccountId),
    encodeU64(amountBn),
  ]);

  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: authority.publicKey, isSigner: true,  isWritable: true  }, // mint_authority
      { pubkey: MUSD_MINT,           isSigner: false, isWritable: true  }, // musd_mint
      { pubkey: musdTokenAccount,    isSigner: false, isWritable: true  }, // musd_token_account
      { pubkey: TOKEN_PROG,          isSigner: false, isWritable: false }, // token_program
      { pubkey: configPda,           isSigner: false, isWritable: false }, // musd_config
    ],
    data,
  });

  const tx = new Transaction().add(ix);
  const sig = await sendAndWait(connection, tx, [authority]);
  console.log(`[MUSD] mintMusd tradeAccountId=${tradeAccountId} amount=${amountBn} tx=${sig}`);
  return sig;
}

/**
 * 销毁用户 MUSD（提现审批通过后调用）
 * 对应合约指令：burn_musd
 *
 * @param tradeAccountId  平台交易账户 ID
 * @param amount          销毁数量（MUSD 最小单位）
 */
export async function burnMusd(
  env: Env,
  tradeAccountId: string,
  amount: bigint | string,
): Promise<string> {
  const amountBn = BigInt(amount);
  if (amountBn <= 0n) throw new Error('burn amount must be > 0');

  const connection = getConnection(env);
  const authority  = getMintAuthority(env);

  const [musdTokenAccount] = derivePda(
    [MUSD_ACCOUNT_SEED, Buffer.from(tradeAccountId, 'utf-8')],
    PROGRAM_ID,
  );
  const [configPda] = derivePda([MUSD_CONFIG_SEED], PROGRAM_ID);

  const discriminator = await buildDiscriminator('burn_musd');
  const data = Buffer.concat([
    discriminator,
    encodeString(tradeAccountId),
    encodeU64(amountBn),
  ]);

  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: authority.publicKey, isSigner: true,  isWritable: true  }, // signer
      { pubkey: MUSD_MINT,           isSigner: false, isWritable: true  }, // musd_mint
      { pubkey: musdTokenAccount,    isSigner: false, isWritable: true  }, // musd_token_account
      { pubkey: TOKEN_PROG,          isSigner: false, isWritable: false }, // token_program
      { pubkey: configPda,           isSigner: false, isWritable: false }, // musd_config
    ],
    data,
  });

  const tx = new Transaction().add(ix);
  const sig = await sendAndWait(connection, tx, [authority]);
  console.log(`[MUSD] burnMusd tradeAccountId=${tradeAccountId} amount=${amountBn} tx=${sig}`);
  return sig;
}

/**
 * 开启 / 关闭紧急暂停
 * 对应合约指令：set_paused
 */
export async function setMusdPaused(env: Env, paused: boolean): Promise<string> {
  const connection = getConnection(env);
  const authority  = getMintAuthority(env);
  const [configPda] = derivePda([MUSD_CONFIG_SEED], PROGRAM_ID);

  const discriminator = await buildDiscriminator('set_paused');
  const data = Buffer.concat([discriminator, encodeBool(paused)]);

  const ix = new TransactionInstruction({
    programId: PROGRAM_ID,
    keys: [
      { pubkey: authority.publicKey, isSigner: true,  isWritable: false }, // authority
      { pubkey: configPda,           isSigner: false, isWritable: true  }, // musd_config
    ],
    data,
  });

  const tx = new Transaction().add(ix);
  const sig = await sendAndWait(connection, tx, [authority]);
  console.log(`[MUSD] setMusdPaused paused=${paused} tx=${sig}`);
  return sig;
}

/**
 * 查询用户链上 MUSD 余额
 * 返回 raw amount（u64 字符串）和 formatted（6位小数）
 */
export async function getMusdBalance(
  env: Env,
  tradeAccountId: string,
): Promise<{ raw: string; formatted: string; exists: boolean }> {
  const connection = getConnection(env);
  const [musdTokenAccount] = derivePda(
    [MUSD_ACCOUNT_SEED, Buffer.from(tradeAccountId, 'utf-8')],
    PROGRAM_ID,
  );

  const info = await connection.getParsedAccountInfo(musdTokenAccount, 'confirmed');
  if (!info.value) {
    return { raw: '0', formatted: '0.000000', exists: false };
  }

  const parsed = (info.value.data as any)?.parsed?.info?.tokenAmount;
  if (!parsed) {
    return { raw: '0', formatted: '0.000000', exists: true };
  }

  return {
    raw:       parsed.amount as string,
    formatted: parsed.uiAmountString as string,
    exists:    true,
  };
}

/**
 * 查询 MusdConfig PDA 状态（paused / authority）
 */
export async function getMusdConfigState(env: Env): Promise<{
  exists: boolean;
  paused?: boolean;
  authority?: string;
}> {
  const connection = getConnection(env);
  const [configPda] = derivePda([MUSD_CONFIG_SEED], PROGRAM_ID);

  const info = await connection.getAccountInfo(configPda, 'confirmed');
  if (!info) return { exists: false };

  // MusdConfig layout（after 8-byte discriminator）:
  //   authority: 32 bytes (Pubkey)
  //   paused:    1 byte  (bool)
  //   bump:      1 byte  (u8)
  const data = info.data;
  if (data.length < 42) return { exists: true };

  const authority = new PublicKey(data.subarray(8, 40)).toBase58();
  const paused    = data[40] !== 0;

  return { exists: true, paused, authority };
}

/**
 * 充值入金后铸造 MUSD 的完整流程：
 * 1. 确保用户 MUSD PDA 账户已初始化（idempotent）
 * 2. 铸造等额 MUSD
 *
 * 在 deposit-monitor.ts 的 completeDeposit 后调用。
 */
export async function mintMusdAfterDeposit(
  env: Env,
  tradeAccountId: string,
  rawAmount: string,
): Promise<{ initSig?: string; mintSig: string }> {
  // 先检查账户是否存在，不存在则初始化（节省一次链上交易）
  const bal = await getMusdBalance(env, tradeAccountId);
  let initSig: string | undefined;
  if (!bal.exists) {
    initSig = await initMusdAccount(env, tradeAccountId);
  }

  const mintSig = await mintMusd(env, tradeAccountId, rawAmount);
  return { initSig, mintSig };
}
