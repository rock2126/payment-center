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
 *   ANKR_API_KEY            — Ankr RPC API key
 *   MUSD_AUTHORITY_SECRET_KEY — JSON 数组格式的 Solana 私钥（64 bytes），
 *                               对应 MINT_AUTHORITY = 4AiFD35M6ZmddV9BbG6mKxvABMq8aeqz4usJSsT7c17w
 *                               使用 `wrangler secret put MUSD_AUTHORITY_SECRET_KEY` 配置
 *
 * 合约常量：
 *   Program ID:   MULLw8kQyyGDKjKtagxoKMHiKioNtZRMQbYbpzwqSaH
 *   MUSD Mint:    MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd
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
import { ASSOCIATED_TOKEN_PROGRAM_ID as SPL_ASSOCIATED_TOKEN_PROGRAM_ID } from '@solana/spl-token';
import { PrivyClient } from '@privy-io/node';
import type { AuthorizationContext } from '@privy-io/node';
import type { Env } from '../index';
import { recordMusdTx, recordMusdTask } from './musd-tx-log';
import { parseMicroAmount } from '../utils/amount';

// ─────────────────────────────────────────────────────────────────────────────
// 合约常量
// ─────────────────────────────────────────────────────────────────────────────
const PROGRAM_ID  = new PublicKey('MULLQnwfpXkBq7vvscZadb7T2M5ToMyEpJMzaBWLq8o');
const MUSD_MINT   = new PublicKey('MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd');
const TOKEN_PROG  = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');

const MUSD_ACCOUNT_SEED = Buffer.from('musd-tradeAccount');
const MUSD_CONFIG_SEED  = Buffer.from('musd-config');
const ASSOCIATED_TOKEN_PROGRAM_ID = SPL_ASSOCIATED_TOKEN_PROGRAM_ID; // ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL

// ─────────────────────────────────────────────────────────────────────────────
// 工具函数
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 解析本服务所有 amount 入参 → 微单位 bigint（6 位精度，链上 u64 口径）。
 *
 * ⚠️ 2026-07 单位约定统一（行为变更，见下）：
 * 本文件以前有**两套互不兼容**的约定同时在跑：
 *   - `parseAmountToBigInt`：整数按【人类可读】理解 → `"10"` = 10 MUSD = 10000000 微单位
 *     （用在 mintMusdDirect / transferMusdFromWarmVaultToAddress）；
 *   - 其余函数一律 `BigInt(amount)`：整数按【微单位】理解 → `"10"` = 0.00001 MUSD。
 * 于是同一个 body `{"amount":"10"}` 打 /admin/musd/warm-transfer 比打 /warm-mint、
 * /warm-burn 多动 1,000,000 倍的钱。现在**全服务统一为微单位**（与 /api/musd/mint、
 * /manual-credit、scripts/credit-user.sh、user_balances、链上 u64 口径一致）。
 *
 * SECURITY: 同时把 `BigInt(amount)` 换成正则先卡格式：`"0x2540BE400"` 不再被当十六进制
 * 吃下去（原来会真铸/真转 10,000 MUSD），`"10.5"` / `"1e3"` / `""` / `"NaN"` 一律拒绝
 * （抛 AmountError，路由回 400），不再静默截断小数或抛 500。
 * 需要人类可读小数的入口请在路由层用 parseDecimalAmount(raw, 6) 显式换算后再调本服务。
 */
function parseAmountMicro(amount: bigint | string, field = 'amount'): bigint {
  return parseMicroAmount(amount, { field });
}

/** 构建 Solana RPC 连接 */
function getConnection(env: Env): Connection {
  const rpc = `https://rpc.ankr.com/solana/${env.ANKR_API_KEY}`;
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

/** 计算任意 owner 的 MUSD ATA 地址 */
function getMusdAta(owner: PublicKey): PublicKey {
  const [ata] = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROG.toBuffer(), MUSD_MINT.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  return ata;
}

/** 创建 ATA 指令（idempotent，data=[1] 代表幂等变体） */
function buildCreateAtaIdempotentIx(
  payer: PublicKey,
  ata: PublicKey,
  owner: PublicKey,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer,                    isSigner: true,  isWritable: true  },
      { pubkey: ata,                      isSigner: false, isWritable: true  },
      { pubkey: owner,                    isSigner: false, isWritable: false },
      { pubkey: MUSD_MINT,               isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROG,              isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

/** 从 KV 查询用户的 Privy Solana 收款钱包地址和 walletId */
export async function getUserSolanaWallet(
  env: Env,
  tradeAccountId: string,
): Promise<{ address: string; walletId: string } | null> {
  if (!env.KV || !tradeAccountId) return null;
  const walletId = await env.KV!.get(`solana:wallet:trade-account:${tradeAccountId}`);
  if (!walletId) return null;
  const address = await env.KV!.get(`solana:wallet:address:${walletId}`);
  if (!address) return null;
  return { address, walletId };
}

/**
 * 查询用户的 Privy Solana 【MUSD 交易钱包】（持 MUSD：入金发放/出金回收/LD结算/返佣/活动奖励）。
 *
 * 双钱包拆分后，MUSD 与收款分离：新注册用户有独立 MUSD 钱包（KV `solana:wallet:musd:trade-account:`）。
 * 存量用户（拆分前注册、无 MUSD 钱包、MUSD 仍在原收款钱包上）→ 回退到 getUserSolanaWallet，
 * 保证"只新注册生效、存量零迁移、不破坏"。所有 MUSD 收发/铸销都应解析此钱包。
 */
export async function getUserMusdWallet(
  env: Env,
  tradeAccountId: string,
): Promise<{ address: string; walletId: string } | null> {
  if (!env.KV || !tradeAccountId) return null;
  const walletId = await env.KV!.get(`solana:wallet:musd:trade-account:${tradeAccountId}`);
  if (walletId) {
    const address = await env.KV!.get(`solana:wallet:musd:address:${walletId}`);
    if (address) return { address, walletId };
  }
  // 存量用户无独立 MUSD 钱包 → 回退原收款钱包（MUSD 历史就在那）
  return getUserSolanaWallet(env, tradeAccountId);
}

/** 创建 Privy 客户端 */
function getPrivyClient(env: Env): PrivyClient {
  return new PrivyClient({
    appId: env.PRIVY_APP_ID || '',
    appSecret: env.PRIVY_APP_SECRET || '',
  });
}

/** 构建 Privy Session Signer 授权上下文 */
function getPrivyAuthContext(env: Env): AuthorizationContext {
  if (!env.SESSION_SIGNER_PRIVATE_KEY) throw new Error('SESSION_SIGNER_PRIVATE_KEY not configured');
  const privateKey = env.SESSION_SIGNER_PRIVATE_KEY.startsWith('wallet-auth:')
    ? env.SESSION_SIGNER_PRIVATE_KEY.substring('wallet-auth:'.length)
    : env.SESSION_SIGNER_PRIVATE_KEY;
  return { authorization_private_keys: [privateKey] };
}

/** SPL Token MintTo 指令（tag=7，9 bytes） */
function buildSplMintToIx(
  destination: PublicKey,
  authority: PublicKey,
  amount: bigint,
): TransactionInstruction {
  const data = Buffer.allocUnsafe(9);
  data.writeUInt8(7, 0);
  data.writeBigUInt64LE(amount, 1);
  return new TransactionInstruction({
    programId: TOKEN_PROG,
    keys: [
      { pubkey: MUSD_MINT,   isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: authority,   isSigner: true,  isWritable: false },
    ],
    data,
  });
}

/** SPL Token Burn 指令（tag=8，9 bytes） */
function buildSplBurnIx(
  source: PublicKey,
  authority: PublicKey,
  amount: bigint,
): TransactionInstruction {
  const data = Buffer.allocUnsafe(9);
  data.writeUInt8(8, 0);
  data.writeBigUInt64LE(amount, 1);
  return new TransactionInstruction({
    programId: TOKEN_PROG,
    keys: [
      { pubkey: source,    isSigner: false, isWritable: true },
      { pubkey: MUSD_MINT, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true,  isWritable: false },
    ],
    data,
  });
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
  const amountBn = parseAmountMicro(amount);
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
  await recordMusdTx(env, { signature: sig, toAddress: musdTokenAccount.toBase58(), amountMicro: amountBn });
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
  const amountBn = parseAmountMicro(amount);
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
  await recordMusdTx(env, { signature: sig, fromAddress: musdTokenAccount.toBase58(), amountMicro: amountBn });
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
 * 余额在用户 MUSD 钱包（getUserMusdWallet 解析，存量用户回退原收款钱包）的 ATA 上，
 * 不查旧 MUSD 程序的 PDA —— 双钱包拆分后 PDA 恒为空，会误报 0。
 */
export async function getMusdBalance(
  env: Env,
  tradeAccountId: string,
): Promise<{ raw: string; formatted: string; exists: boolean }> {
  const wallet = await getUserMusdWallet(env, tradeAccountId);
  if (!wallet) {
    return { raw: '0', formatted: '0.000000', exists: false };
  }
  const connection = getConnection(env);
  const musdTokenAccount = getMusdAta(new PublicKey(wallet.address));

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
 * 【直连方案】直接通过 SPL Token mintTo 铸造 MUSD 到用户 Privy 钱包的 ATA，不经过合约。
 * 入金完成后调用，余额在 DB 中维护。
 * 若用户尚未创建 ATA，平台自动代付租金新建（幂等）。
 */
export async function mintMusdDirect(
  env: Env,
  amount: bigint | string,
  tradeAccountId: string,
): Promise<string> {
  const amountBn = parseAmountMicro(amount);
  if (amountBn <= 0n) throw new Error('mint amount must be > 0');

  // MUSD 铸入用户【MUSD 交易钱包】（双钱包拆分：与收款钱包分离；存量用户回退原钱包）
  const userWallet = await getUserMusdWallet(env, tradeAccountId);
  if (!userWallet) {
    throw new Error(`No Privy Solana wallet found for tradeAccountId=${tradeAccountId}`);
  }

  const connection = getConnection(env);
  const authority  = getMintAuthority(env);
  const userPk     = new PublicKey(userWallet.address);
  const userAta    = getMusdAta(userPk);

  const tx = new Transaction();

  // 如果用户 ATA 不存在，先创建（平台出租金，idempotent）
  const ataInfo = await connection.getAccountInfo(userAta);
  if (!ataInfo) {
    tx.add(buildCreateAtaIdempotentIx(authority.publicKey, userAta, userPk));
  }

  tx.add(buildSplMintToIx(userAta, authority.publicKey, amountBn));
  const sig = await sendAndWait(connection, tx, [authority]);
  console.log(`[MUSD Direct] mintTo userAta=${userAta.toBase58()} user=${userWallet.address} amount=${amountBn} sig=${sig}`);
  await recordMusdTx(env, { signature: sig, toAddress: userWallet.address, amountMicro: amountBn });
  return sig;
}

/**
 * 铸造 MUSD 到任意 Solana 地址（用于温钱包备付金管理）。
 * 使用 mint authority 直接铸造，不需要 Privy 钱包查询。
 *
 * @param env           - Worker 环境变量
 * @param amount        - 铸币数量（microunits，6 位小数）
 * @param targetAddress - 目标 Solana 地址（base58），如温钱包地址
 */
export async function mintMusdToAddress(
  env: Env,
  amount: bigint | string,
  targetAddress: string,
): Promise<string> {
  const amountBn = parseAmountMicro(amount);
  if (amountBn <= 0n) throw new Error('mint amount must be > 0');

  const connection = getConnection(env);
  const authority  = getMintAuthority(env);
  const targetPk   = new PublicKey(targetAddress);
  const targetAta  = getMusdAta(targetPk);

  const tx = new Transaction();

  // 如果目标 ATA 不存在，先创建（平台付租金，idempotent）
  const ataInfo = await connection.getAccountInfo(targetAta);
  if (!ataInfo) {
    tx.add(buildCreateAtaIdempotentIx(authority.publicKey, targetAta, targetPk));
  }

  tx.add(buildSplMintToIx(targetAta, authority.publicKey, amountBn));
  const sig = await sendAndWait(connection, tx, [authority]);
  console.log(`[MUSD Direct] mintToAddress targetAta=${targetAta.toBase58()} target=${targetAddress} amount=${amountBn} sig=${sig}`);
  await recordMusdTx(env, { signature: sig, toAddress: targetAddress, amountMicro: amountBn });
  return sig;
}

/**
 * 销毁任意 Solana 地址 ATA 中的 MUSD（用于温钱包备付金管理）。
 * 使用 mint authority 签名 burn 指令（burn authority = mint authority, 仅适用于 mintAuthority 控制的 ATA）。
 * 注意：标准 SPL burn 中 authority 必须是 ATA 的 token account owner，因此本函数仅适用于
 * mint authority 同时作为 ATA owner 的场景（如温钱包 ATA 由 mint authority 创建并持有）。
 *
 * @param env           - Worker 环境变量
 * @param amount        - 销毁数量（microunits，6 位小数）
 * @param sourceAddress - 来源 Solana 地址（base58），即 ATA owner，如温钱包地址
 */
export async function burnMusdFromAddress(
  env: Env,
  amount: bigint | string,
  sourceAddress: string,
): Promise<string> {
  const amountBn = parseAmountMicro(amount);
  if (amountBn <= 0n) throw new Error('burn amount must be > 0');

  const connection = getConnection(env);
  const authority  = getMintAuthority(env);
  const sourcePk   = new PublicKey(sourceAddress);
  const sourceAta  = getMusdAta(sourcePk);

  // Burn: authority must be the ATA owner (温钱包 ATA owner = mint authority for admin-controlled vaults)
  const tx = new Transaction();
  tx.add(buildSplBurnIx(sourceAta, authority.publicKey, amountBn));
  const sig = await sendAndWait(connection, tx, [authority]);
  console.log(`[MUSD Direct] burnFromAddress sourceAta=${sourceAta.toBase58()} source=${sourceAddress} amount=${amountBn} sig=${sig}`);
  await recordMusdTx(env, { signature: sig, fromAddress: sourceAddress, amountMicro: amountBn });
  return sig;
}

/**
 * 构建 MUSD burn 指令（可合并进其他交易做原子操作）
 * authority = 用户 Privy 钱包，需在同一笔交易中由 Privy 签名
 */
export function buildMusdBurnIx(
  userPubkey: PublicKey,
  amountMicro: bigint,
): TransactionInstruction {
  const userAta = getMusdAta(userPubkey);
  return buildSplBurnIx(userAta, userPubkey, amountMicro);
}

/**
 * 【直连方案】直接通过 SPL Token burn 销毁用户 Privy 钱包 ATA 中的 MUSD，不经过合约。
 * 出金审批通过后调用，通过 Privy 服务端钱包代签。
 */
export async function burnMusdDirect(
  env: Env,
  amount: bigint | string,
  tradeAccountId: string,
  relatedOrderId?: string | null,
): Promise<string> {
  // amount 必须是 microunits（如 10000000 = 10 USDC）——全服务统一口径，见 parseAmountMicro
  const amountBn = parseAmountMicro(amount);
  if (amountBn <= 0n) throw new Error('burn amount must be > 0');

  // MUSD 从用户【MUSD 交易钱包】销毁（双钱包拆分；存量用户回退原钱包）
  const userWallet = await getUserMusdWallet(env, tradeAccountId);
  if (!userWallet) {
    throw new Error(`No Privy Solana wallet found for tradeAccountId=${tradeAccountId}`);
  }

  if (!env.SOLANA_FAUCET_PRIVATE_KEY) {
    throw new Error('SOLANA_FAUCET_PRIVATE_KEY not configured – required as fee payer for MUSD burn');
  }
  const bs58 = (await import('bs58')).default;
  const faucetKeypair = Keypair.fromSecretKey(bs58.decode(env.SOLANA_FAUCET_PRIVATE_KEY));

  const connection = getConnection(env);
  const userPk     = new PublicKey(userWallet.address);
  const userAta    = getMusdAta(userPk);

  // 构建 burn 交易（用户 ATA 为 source，用户 pubkey 为 authority，faucet 为 fee payer）
  const tx = new Transaction();
  tx.add(buildSplBurnIx(userAta, userPk, amountBn));

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;
  // Faucet pays the fee so Privy only needs to sign as instruction authority.
  // This way we broadcast through the same Ankr connection that provided the
  // blockhash, eliminating the "Blockhash not found" error from Privy's RPC.
  tx.feePayer = faucetKeypair.publicKey;

  // Privy signs as the USDC transfer authority (sign-only, no broadcast)
  const serialized = tx.serialize({ requireAllSignatures: false }).toString('base64');

  const privy   = getPrivyClient(env);
  const authCtx = getPrivyAuthContext(env);
  const signResult = await privy.wallets().solana().signTransaction(
    userWallet.walletId,
    {
      transaction: serialized,
      authorization_context: authCtx,
    },
  );

  // Add faucet signature (fee payer) and broadcast via Ankr
  const signedTx = Transaction.from(Buffer.from(signResult.signed_transaction, 'base64'));
  signedTx.partialSign(faucetKeypair);

  const txHash = await connection.sendRawTransaction(signedTx.serialize(), {
    skipPreflight: false,
    preflightCommitment: 'confirmed',
  });
  console.log(`[MUSD Direct] burn userAta=${userAta.toBase58()} user=${userWallet.address} amount=${amountBn} txHash=${txHash}`);
  await recordMusdTx(env, { signature: txHash, fromAddress: userWallet.address, amountMicro: amountBn });
  // 回收任务（划转/出金源侧销毁；mint 任务统一由 musd_deposit cron 同步，此处不落防双计）
  await recordMusdTask(env, {
    taskId: `burn:${txHash}`, type: 'burn', txHash,
    userId: tradeAccountId, userAddress: userWallet.address, amountMicro: amountBn,
    relatedOrderId: relatedOrderId ?? null,
  });
  return txHash;
}

/**
 * SPL Token Transfer 指令（tag=3）
 * source authority → destination token account
 */
function buildSplTransferIx(
  source: PublicKey,
  destination: PublicKey,
  owner: PublicKey,
  amount: bigint,
): TransactionInstruction {
  const data = Buffer.allocUnsafe(9);
  data.writeUInt8(3, 0);
  data.writeBigUInt64LE(amount, 1);
  return new TransactionInstruction({
    programId: TOKEN_PROG,
    keys: [
      { pubkey: source,      isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: owner,       isSigner: true,  isWritable: false },
    ],
    data,
  });
}

/**
 * 从用户 Privy 钱包的 MUSD ATA 转账到目标地址的 MUSD ATA。
 * 用于 MUSD 回收：用户地址 → 温钱包。
 * 用户 Privy 钱包签名（sign-only），faucet 作为 fee payer。
 *
 * @param env               - Worker 环境变量
 * @param amount            - 转账数量（microunits，如 10000000 = 10 MUSD）
 * @param fromTradeAccountId - 发送方 tradeAccountId（从 KV 查 Privy 钱包）
 * @param toSolanaAddress   - 接收方 Solana 地址（base58）
 * @param relatedOrderId    - 关联业务单号（出金单/结算单，落回收任务供管理后台展示）
 */
export async function transferMusd(
  env: Env,
  amount: bigint | string,
  fromTradeAccountId: string,
  toSolanaAddress: string,
  relatedOrderId?: string | null,
): Promise<string> {
  const amountBn = parseAmountMicro(amount);
  if (amountBn <= 0n) throw new Error('transfer amount must be > 0');

  const userWallet = await getUserMusdWallet(env, fromTradeAccountId);
  if (!userWallet) {
    throw new Error(`No Privy Solana wallet found for tradeAccountId=${fromTradeAccountId}`);
  }

  if (!env.SOLANA_FAUCET_PRIVATE_KEY) {
    throw new Error('SOLANA_FAUCET_PRIVATE_KEY not configured – required as fee payer for MUSD transfer');
  }
  const bs58 = (await import('bs58')).default;
  const faucetKeypair = Keypair.fromSecretKey(bs58.decode(env.SOLANA_FAUCET_PRIVATE_KEY));

  const connection = getConnection(env);
  const userPk     = new PublicKey(userWallet.address);
  const toPk       = new PublicKey(toSolanaAddress);
  const userAta    = getMusdAta(userPk);
  const toAta      = getMusdAta(toPk);

  // Ensure destination ATA exists (create if absent, fee paid by faucet)
  const tx = new Transaction();
  const toAtaInfo = await connection.getAccountInfo(toAta);
  if (!toAtaInfo) {
    tx.add(buildCreateAtaIdempotentIx(faucetKeypair.publicKey, toAta, toPk));
  }
  tx.add(buildSplTransferIx(userAta, toAta, userPk, amountBn));

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;
  tx.feePayer = faucetKeypair.publicKey;

  // Privy signs as transfer authority (sign-only, no broadcast)
  const serialized = tx.serialize({ requireAllSignatures: false }).toString('base64');
  const privy   = getPrivyClient(env);
  const authCtx = getPrivyAuthContext(env);
  const signResult = await privy.wallets().solana().signTransaction(
    userWallet.walletId,
    {
      transaction: serialized,
      authorization_context: authCtx,
    },
  );

  // Add faucet signature and broadcast via Ankr
  const signedTx = Transaction.from(Buffer.from(signResult.signed_transaction, 'base64'));
  signedTx.partialSign(faucetKeypair);

  const txHash = await connection.sendRawTransaction(signedTx.serialize(), {
    skipPreflight: false,
    preflightCommitment: 'confirmed',
  });
  console.log(`[MUSD Transfer] from=${userWallet.address} to=${toSolanaAddress} amount=${amountBn} txHash=${txHash}`);
  await recordMusdTx(env, { signature: txHash, fromAddress: userWallet.address, toAddress: toSolanaAddress, amountMicro: amountBn });
  // transferMusd 仅用于 MUSD 回收（用户 → 管理钱包/温钱包），落回收任务
  await recordMusdTask(env, {
    taskId: `burn:${txHash}`, type: 'burn', txHash,
    userId: fromTradeAccountId, userAddress: userWallet.address, amountMicro: amountBn,
    relatedOrderId: relatedOrderId ?? null,
  });
  return txHash;
}

/** SPL TransferChecked 指令（带 mint）。划转专用：白名单 policy（musd-v4）按
 * TransferChecked.mint==MUSD 放行【任意收款人】，普通 Transfer 仍只能转 4 平台钱包 ATA。 */
function buildSplTransferCheckedIx(
  source: PublicKey,
  destination: PublicKey,
  owner: PublicKey,
  amount: bigint,
): TransactionInstruction {
  const data = Buffer.allocUnsafe(10);
  data.writeUInt8(12, 0);              // TransferChecked
  data.writeBigUInt64LE(amount, 1);
  data.writeUInt8(6, 9);               // MUSD decimals
  return new TransactionInstruction({
    programId: TOKEN_PROG,
    keys: [
      { pubkey: source,      isSigner: false, isWritable: true },
      { pubkey: MUSD_MINT,   isSigner: false, isWritable: false },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: owner,       isSigner: true,  isWritable: false },
    ],
    data,
  });
}

const MEMO_PROGRAM_ID = new PublicKey('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');

/**
 * 划转（changeType=5）：用户 MUSD 钱包 → 对方用户 MUSD 钱包，MUSD 直转（2026-07-19 新语义）。
 * Java 传的 toMusdAddress 即【对方 MUSD 钱包地址】（老板确认）；memo 合并进同笔交易供链上对账。
 * 必须用 TransferChecked——musd-v4 policy 只按 mint==MUSD 放行任意收款人，普通 Transfer 会被白名单拦。
 */
export async function transferMusdUserToUser(
  env: Env,
  amount: bigint | string,
  fromTradeAccountId: string,
  toMusdAddress: string,
  memo?: string | null,
): Promise<string> {
  const amountBn = parseAmountMicro(amount);
  if (amountBn <= 0n) throw new Error('transfer amount must be > 0');

  const userWallet = await getUserMusdWallet(env, fromTradeAccountId);
  if (!userWallet) {
    throw new Error(`No Privy MUSD wallet found for tradeAccountId=${fromTradeAccountId}`);
  }
  if (!env.SOLANA_FAUCET_PRIVATE_KEY) {
    throw new Error('SOLANA_FAUCET_PRIVATE_KEY not configured – required as fee payer for MUSD transfer');
  }
  const bs58 = (await import('bs58')).default;
  const faucetKeypair = Keypair.fromSecretKey(bs58.decode(env.SOLANA_FAUCET_PRIVATE_KEY));

  const connection = getConnection(env);
  const userPk  = new PublicKey(userWallet.address);
  const toPk    = new PublicKey(toMusdAddress);
  const userAta = getMusdAta(userPk);
  const toAta   = getMusdAta(toPk);

  const tx = new Transaction();
  const toAtaInfo = await connection.getAccountInfo(toAta);
  if (!toAtaInfo) {
    tx.add(buildCreateAtaIdempotentIx(faucetKeypair.publicKey, toAta, toPk));
  }
  tx.add(buildSplTransferCheckedIx(userAta, toAta, userPk, amountBn));
  if (memo && memo.trim().length > 0) {
    const memoBytes = Buffer.from(memo, 'utf-8');
    tx.add(new TransactionInstruction({
      keys: [{ pubkey: userPk, isSigner: true, isWritable: false }],
      programId: MEMO_PROGRAM_ID,
      data: memoBytes.length > 566 ? memoBytes.subarray(0, 566) : memoBytes,
    }));
  }

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;
  tx.feePayer = faucetKeypair.publicKey;

  const serialized = tx.serialize({ requireAllSignatures: false }).toString('base64');
  const privy   = getPrivyClient(env);
  const authCtx = getPrivyAuthContext(env);
  const signResult = await privy.wallets().solana().signTransaction(
    userWallet.walletId,
    { transaction: serialized, authorization_context: authCtx },
  );

  const signedTx = Transaction.from(Buffer.from(signResult.signed_transaction, 'base64'));
  signedTx.partialSign(faucetKeypair);
  const txHash = await connection.sendRawTransaction(signedTx.serialize(), {
    skipPreflight: false,
    preflightCommitment: 'confirmed',
  });
  console.log(`[MUSD 划转] from=${userWallet.address} to=${toMusdAddress} amount=${amountBn} txHash=${txHash}`);
  // 流水落库（用户↔用户，musd-tx-log 分类为 other；划转不属出入金口径不落 musd_tasks）
  await recordMusdTx(env, { signature: txHash, fromAddress: userWallet.address, toAddress: toMusdAddress, amountMicro: amountBn });
  return txHash;
}

/**
 * 充值入金后铸造 MUSD 的完整流程（合约方案，保留备用）：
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

// ─────────────────────────────────────────────────────────────────────────────
// 温钱包 SPL Transfer（入金转入 / 出金回流）
// 温钱包持有预铸 MUSD 备付金，每次入金从温钱包 ATA → 用户 ATA（SPL Transfer），
// 出金时用户 ATA → 温钱包 ATA（Privy 签名，不销毁）。
// 温钱包密钥：MUSD_WARM_VAULT_KEY（JSON 字节数组），回落到 MUSD_AUTHORITY_SECRET_KEY。
// 温钱包地址：MUSD_WARM_VAULT_SOLANA_ADDRESS（可选），未设时从密钥派生。
// ─────────────────────────────────────────────────────────────────────────────

function getWarmVaultKeypair(env: Env): Keypair {
  const raw = env.MUSD_WARM_VAULT_KEY || env.MUSD_AUTHORITY_SECRET_KEY;
  // 注意：MUSD_AUTHORITY_SECRET_KEY 对应的地址不是链上实际 mint authority（8UbHfAez...由 Ledger 持有）。
  // 正常情况下应使用 MUSD_WARM_VAULT_KEY（温钱包，用于 SPL Transfer 备付金发放/回收）。
  // MUSD_AUTHORITY_SECRET_KEY 仅作回落配置，生产环境必须单独设置 MUSD_WARM_VAULT_KEY。
  if (!raw) throw new Error('MUSD_WARM_VAULT_KEY (or MUSD_AUTHORITY_SECRET_KEY) is not configured');
  // 支持两种格式：base58 字符串 或 JSON 字节数组
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    const bytes = JSON.parse(trimmed) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(bytes));
  }
  // base58 格式（与 SOLANA_FAUCET_PRIVATE_KEY 一致）
  // bs58 is a CommonJS module; access the decode function directly
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const bs58mod = require('bs58') as { decode: (s: string) => Uint8Array };
  return Keypair.fromSecretKey(bs58mod.decode(trimmed));
}

function getWarmVaultAddress(env: Env): PublicKey {
  if (env.MUSD_WARM_VAULT_SOLANA_ADDRESS) {
    return new PublicKey(env.MUSD_WARM_VAULT_SOLANA_ADDRESS);
  }
  return getWarmVaultKeypair(env).publicKey;
}

/**
 * 运维：从温钱包 MUSD ATA 转 MUSD 到【任意 Solana 地址】（用于给平台钱包充值备付金）。
 * 温钱包密钥签名并付 fee；目标 ATA 不存在则幂等创建（温钱包付 rent）。不铸造新 MUSD（总量不变）。
 *
 * @param amount     MUSD 微单位整数（6 位精度，如 10000000 = 10 MUSD）。
 *                   ⚠️ 2026-07 起不再接受人类可读小数（旧行为把 "10" 当 10 MUSD，
 *                   与 /warm-mint、/warm-burn 差 1e6 倍）；小数一律 400。
 */
export async function transferMusdFromWarmVaultToAddress(
  env: Env,
  amount: bigint | string,
  toAddress: string,
): Promise<string> {
  const amountBn = parseAmountMicro(amount);
  if (amountBn <= 0n) throw new Error('transfer amount must be > 0');

  const connection    = getConnection(env);
  const warmVault     = getWarmVaultKeypair(env);
  const warmVaultAddr = getWarmVaultAddress(env);
  const warmVaultAta  = getMusdAta(warmVaultAddr);
  const destPk        = new PublicKey(toAddress);
  const destAta       = getMusdAta(destPk);

  const tx = new Transaction();
  const ataInfo = await connection.getAccountInfo(destAta);
  if (!ataInfo) {
    tx.add(buildCreateAtaIdempotentIx(warmVault.publicKey, destAta, destPk));
  }
  tx.add(buildSplTransferIx(warmVaultAta, destAta, warmVault.publicKey, amountBn));

  const sig = await sendAndWait(connection, tx, [warmVault]);
  console.log(`[MUSD Vault] transferFromWarmVault→address dest=${toAddress} amount=${amountBn} sig=${sig}`);
  await recordMusdTx(env, { signature: sig, fromAddress: warmVaultAddr.toBase58(), toAddress, amountMicro: amountBn });
  return sig;
}

// ─── USDC 归集 ────────────────────────────────────────────────────────────────

const USDC_MINT = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');

function getUsdcAta(owner: PublicKey): PublicKey {
  const [ata] = PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROG.toBuffer(), USDC_MINT.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  return ata;
}

function buildCreateUsdcAtaIdempotentIx(
  payer: PublicKey,
  ata: PublicKey,
  owner: PublicKey,
): TransactionInstruction {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer,                    isSigner: true,  isWritable: true  },
      { pubkey: ata,                      isSigner: false, isWritable: true  },
      { pubkey: owner,                    isSigner: false, isWritable: false },
      { pubkey: USDC_MINT,               isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROG,              isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

/**
 * 归集：将用户 Privy Solana 钱包的 USDC/USDT 全部转入 LB/LD 平台钱包（LB_LD_SOL_ADDRESS）。
 * 在 MUSD 发放完成后异步调用，不阻断入金主流程。
 * 用户 Privy 钱包签名，SOLANA_FAUCET_PRIVATE_KEY 作为 fee payer。
 *
 * @param amount - USDC 微单位（如 10000000 = 10 USDC）
 */
export async function sweepUsdcToLbLd(
  env: Env,
  amount: bigint | string,
  tradeAccountId: string,
): Promise<string> {
  const lbLdAddress = (env as any).LB_LD_SOL_ADDRESS as string | undefined;
  if (!lbLdAddress) throw new Error('LB_LD_SOL_ADDRESS not configured');
  return sweepUsdcToAddress(env, amount, tradeAccountId, lbLdAddress);
}

/**
 * 归集（通用）：将用户 Privy Solana 钱包的 USDC 转入指定目标地址。
 * 用户 Privy 钱包签名（sign-only，§2.3 用户子地址转出 = Privy），faucet 作为 fee payer。
 *
 * V2.0：入金归集目标应为 Safeheron USDC 冷钱包地址；调用方通过 platform-wallet.ts 解析。
 *
 * @param amount    USDC 微单位（6 位精度）
 * @param destAddress 目标 Solana 地址
 */
export async function sweepUsdcToAddress(
  env: Env,
  amount: bigint | string,
  tradeAccountId: string,
  destAddress: string,
): Promise<string> {
  const amountBn = parseAmountMicro(amount);
  if (amountBn <= 0n) throw new Error('sweep amount must be > 0');
  if (!destAddress) throw new Error('sweep destination address is empty');

  const userWallet = await getUserSolanaWallet(env, tradeAccountId);
  if (!userWallet) {
    throw new Error(`No Privy Solana wallet found for tradeAccountId=${tradeAccountId}`);
  }

  if (!env.SOLANA_FAUCET_PRIVATE_KEY) {
    throw new Error('SOLANA_FAUCET_PRIVATE_KEY not configured – required as fee payer for USDC sweep');
  }
  const bs58 = (await import('bs58')).default;
  const faucetKeypair = Keypair.fromSecretKey(bs58.decode(env.SOLANA_FAUCET_PRIVATE_KEY));

  const connection = getConnection(env);
  const userPk     = new PublicKey(userWallet.address);
  const destPk     = new PublicKey(destAddress);
  const userUsdcAta  = getUsdcAta(userPk);
  const destUsdcAta  = getUsdcAta(destPk);

  const tx = new Transaction();

  // 确保目标 USDC ATA 存在（幂等，faucet 付 rent）
  const destAtaInfo = await connection.getAccountInfo(destUsdcAta);
  if (!destAtaInfo) {
    tx.add(buildCreateUsdcAtaIdempotentIx(faucetKeypair.publicKey, destUsdcAta, destPk));
  }

  tx.add(buildSplTransferIx(userUsdcAta, destUsdcAta, userPk, amountBn));

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;
  tx.feePayer = faucetKeypair.publicKey;

  // Privy 签名（用户作为 transfer authority，sign-only）
  const serialized = tx.serialize({ requireAllSignatures: false }).toString('base64');
  const privy   = getPrivyClient(env);
  const authCtx = getPrivyAuthContext(env);
  const signResult = await privy.wallets().solana().signTransaction(
    userWallet.walletId,
    {
      transaction: serialized,
      authorization_context: authCtx,
    },
  );

  const signedTx = Transaction.from(Buffer.from(signResult.signed_transaction, 'base64'));
  signedTx.partialSign(faucetKeypair);

  const txHash = await connection.sendRawTransaction(signedTx.serialize(), {
    skipPreflight: false,
    preflightCommitment: 'confirmed',
  });
  console.log(`[USDC Sweep] user=${userWallet.address} → dest=${destAddress} amount=${amountBn} txHash=${txHash}`);
  return txHash;
}

/**
 * 归集：将用户 Privy Solana 钱包的任意 SPL 代币（USDC / USDT）转入目标地址。
 * 与 sweepUsdcToAddress 逻辑相同，但 mint 作为参数传入，支持 USDT 等任意 SPL Token。
 */
export async function sweepSplTokenToAddress(
  env: Env,
  mintAddress: string,
  amount: bigint | string,
  tradeAccountId: string,
  destAddress: string,
): Promise<string> {
  const amountBn = parseAmountMicro(amount);
  if (amountBn <= 0n) throw new Error('sweep amount must be > 0');
  if (!destAddress) throw new Error('sweep destination address is empty');

  const userWallet = await getUserSolanaWallet(env, tradeAccountId);
  if (!userWallet) throw new Error(`No Privy Solana wallet found for tradeAccountId=${tradeAccountId}`);

  if (!env.SOLANA_FAUCET_PRIVATE_KEY) {
    throw new Error('SOLANA_FAUCET_PRIVATE_KEY not configured – required as fee payer for SPL sweep');
  }
  const bs58 = (await import('bs58')).default;
  const faucetKeypair = Keypair.fromSecretKey(bs58.decode(env.SOLANA_FAUCET_PRIVATE_KEY));

  const connection = getConnection(env);
  const mintPk     = new PublicKey(mintAddress);
  const userPk     = new PublicKey(userWallet.address);
  const destPk     = new PublicKey(destAddress);

  const [userAta]  = PublicKey.findProgramAddressSync(
    [userPk.toBuffer(), TOKEN_PROG.toBuffer(), mintPk.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );
  const [destAta]  = PublicKey.findProgramAddressSync(
    [destPk.toBuffer(), TOKEN_PROG.toBuffer(), mintPk.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  );

  const tx = new Transaction();

  const destAtaInfo = await connection.getAccountInfo(destAta);
  if (!destAtaInfo) {
    tx.add(new TransactionInstruction({
      programId: ASSOCIATED_TOKEN_PROGRAM_ID,
      keys: [
        { pubkey: faucetKeypair.publicKey, isSigner: true,  isWritable: true  },
        { pubkey: destAta,                 isSigner: false, isWritable: true  },
        { pubkey: destPk,                  isSigner: false, isWritable: false },
        { pubkey: mintPk,                  isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: TOKEN_PROG,              isSigner: false, isWritable: false },
      ],
      data: Buffer.from([1]),
    }));
  }

  tx.add(buildSplTransferIx(userAta, destAta, userPk, amountBn));

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  tx.recentBlockhash = blockhash;
  tx.lastValidBlockHeight = lastValidBlockHeight;
  tx.feePayer = faucetKeypair.publicKey;

  const serialized = tx.serialize({ requireAllSignatures: false }).toString('base64');
  const privy   = getPrivyClient(env);
  const authCtx = getPrivyAuthContext(env);
  const signResult = await privy.wallets().solana().signTransaction(
    userWallet.walletId,
    { transaction: serialized, authorization_context: authCtx },
  );

  const signedTx = Transaction.from(Buffer.from(signResult.signed_transaction, 'base64'));
  signedTx.partialSign(faucetKeypair);

  const txHash = await connection.sendRawTransaction(signedTx.serialize(), {
    skipPreflight: false,
    preflightCommitment: 'confirmed',
  });
  console.log(`[SPL Sweep] mint=${mintAddress.slice(0,12)}… user=${userWallet.address} → dest=${destAddress} amount=${amountBn} txHash=${txHash}`);
  return txHash;
}
