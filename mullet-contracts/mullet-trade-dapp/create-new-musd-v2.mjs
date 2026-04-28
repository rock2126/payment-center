/**
 * 创建新的 MUSD Token（v2）
 *
 * 功能：
 *   1. 生成 MU 开头的 vanity keypair 作为新的 Mint 地址
 *   2. 创建 Mint（6位小数）
 *   3. 注册 Metaplex metadata（Mullet USD / MUSD）
 *   4. 铸造 1,000,000,000 MUSD 到 8UbHfAezAciyHJpJDDHK5WV6ipngyf228HBxPzvhv54y
 *   5. 将 mint authority 转移给 8UbHfAezAciyHJpJDDHK5WV6ipngyf228HBxPzvhv54y
 *
 * 用法:
 *   node create-new-musd-v2.mjs
 *
 * 环境变量（可选）:
 *   MINT_KEYPAIR=./MUxxxx.json   — 跳过 vanity 生成，使用已有 keypair
 *   PAYER=~/.config/solana/id.json — 默认 payer 路径
 */

import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import {
  createV1,
  TokenStandard,
  mplTokenMetadata,
} from "@metaplex-foundation/mpl-token-metadata";
import {
  keypairIdentity,
  percentAmount,
  createSignerFromKeypair,
} from "@metaplex-foundation/umi";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  createInitializeMintInstruction,
  createSetAuthorityInstruction,
  createAssociatedTokenAccountInstruction,
  getAssociatedTokenAddress,
  createMintToInstruction,
  AuthorityType,
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  getMinimumBalanceForRentExemptMint,
} from "@solana/spl-token";
import fs from "fs";

// ─── 配置 ────────────────────────────────────────────────────────────────────
const RPC = "https://mainnet.helius-rpc.com/?api-key=3e4462af-f2b9-4a36-9387-a649c63273d3";
const NEW_MINT_AUTHORITY = "8UbHfAezAciyHJpJDDHK5WV6ipngyf228HBxPzvhv54y";
const METADATA_URI = "https://gateway.pinata.cloud/ipfs/QmY89CMHosVst2otqwXgtkddGp9zVkBXk7gR5x9z1cTuSa";
const MINT_AMOUNT = 1_000_000_000n; // 10 亿 MUSD
const DECIMALS = 6;
const VANITY_PREFIX = "MU"; // 新 mint 地址要以 MU 开头

// ─── Payer ───────────────────────────────────────────────────────────────────
const PAYER_PATH = process.env.PAYER || (process.env.HOME + "/.config/solana/id.json");
const payerSecret = new Uint8Array(JSON.parse(fs.readFileSync(PAYER_PATH, "utf8")));
const payer = Keypair.fromSecretKey(payerSecret);
console.log("Payer:", payer.publicKey.toBase58());

// ─── Step 0: Vanity keypair ────────────────────────────────────────────────
let mintKeypair;

if (process.env.MINT_KEYPAIR) {
  console.log(`\n[0/5] Loading existing keypair from ${process.env.MINT_KEYPAIR} ...`);
  const mintSecret = new Uint8Array(JSON.parse(fs.readFileSync(process.env.MINT_KEYPAIR, "utf8")));
  mintKeypair = Keypair.fromSecretKey(mintSecret);
} else {
  console.log(`\n[0/5] Generating ${VANITY_PREFIX}-prefix vanity keypair (this may take a while)...`);
  let attempts = 0;
  while (true) {
    const candidate = Keypair.generate();
    attempts++;
    if (candidate.publicKey.toBase58().startsWith(VANITY_PREFIX)) {
      mintKeypair = candidate;
      const outPath = `./${candidate.publicKey.toBase58()}.json`;
      fs.writeFileSync(outPath, JSON.stringify(Array.from(candidate.secretKey)));
      console.log(`✅ Found after ${attempts.toLocaleString()} attempts: ${candidate.publicKey.toBase58()}`);
      console.log(`   Saved to ${outPath}`);
      break;
    }
    if (attempts % 100_000 === 0) {
      process.stdout.write(`   ... ${attempts.toLocaleString()} attempts\r`);
    }
  }
}

console.log("\nNew Mint address:", mintKeypair.publicKey.toBase58());
console.log("New Mint Authority:", NEW_MINT_AUTHORITY);
console.log("Mint amount:", MINT_AMOUNT.toLocaleString(), "MUSD");

const connection = new Connection(RPC, "confirmed");

// ─── Step 1: Create Mint account ─────────────────────────────────────────────
console.log("\n[1/5] Creating mint account...");
const lamports = await getMinimumBalanceForRentExemptMint(connection);
const { blockhash: bh1 } = await connection.getLatestBlockhash();

const createMintTx = new Transaction({ recentBlockhash: bh1, feePayer: payer.publicKey });
createMintTx.add(
  SystemProgram.createAccount({
    fromPubkey: payer.publicKey,
    newAccountPubkey: mintKeypair.publicKey,
    space: MINT_SIZE,
    lamports,
    programId: TOKEN_PROGRAM_ID,
  }),
  createInitializeMintInstruction(mintKeypair.publicKey, DECIMALS, payer.publicKey, null)
);

const sig1 = await sendAndConfirmTransaction(connection, createMintTx, [payer, mintKeypair]);
console.log("✅ Mint created! Signature:", sig1);

// ─── Step 2: Register Metaplex metadata ──────────────────────────────────────
console.log("\n[2/5] Registering token metadata...");
const umi = createUmi(RPC).use(mplTokenMetadata());
const umiKeypair = umi.eddsa.createKeypairFromSecretKey(payerSecret);
umi.use(keypairIdentity(umiKeypair));

const umiMintKeypair = umi.eddsa.createKeypairFromSecretKey(mintKeypair.secretKey);
const mintSigner = createSignerFromKeypair(umi, umiMintKeypair);

const { signature } = await createV1(umi, {
  mint: mintSigner,
  name: "Mullet USD",
  symbol: "MUSD",
  uri: METADATA_URI,
  sellerFeeBasisPoints: percentAmount(0),
  tokenStandard: TokenStandard.Fungible,
}).sendAndConfirm(umi);

console.log("✅ Metadata registered! Signature:", Buffer.from(signature).toString("base64"));

// ─── Step 3: Create ATA and Mint 1,000,000,000 MUSD ──────────────────────────
const mintTarget = new PublicKey(NEW_MINT_AUTHORITY);
console.log(`\n[3/5] Creating ATA and minting ${MINT_AMOUNT.toLocaleString()} MUSD to ${NEW_MINT_AUTHORITY}...`);
const targetAta = await getAssociatedTokenAddress(mintKeypair.publicKey, mintTarget);
const { blockhash: bh3 } = await connection.getLatestBlockhash();
const mintTx = new Transaction({ recentBlockhash: bh3, feePayer: payer.publicKey });
mintTx.add(
  createAssociatedTokenAccountInstruction(payer.publicKey, targetAta, mintTarget, mintKeypair.publicKey),
  createMintToInstruction(mintKeypair.publicKey, targetAta, payer.publicKey, MINT_AMOUNT * BigInt(10 ** DECIMALS))
);
const sig3 = await sendAndConfirmTransaction(connection, mintTx, [payer]);
console.log(`✅ Minted ${MINT_AMOUNT.toLocaleString()} MUSD! Signature:`, sig3);

// ─── Step 4: Transfer mint authority ─────────────────────────────────────────
console.log(`\n[4/5] Transferring mint authority to ${NEW_MINT_AUTHORITY}...`);
const { blockhash: bh4 } = await connection.getLatestBlockhash();
const transferAuthTx = new Transaction({ recentBlockhash: bh4, feePayer: payer.publicKey });
transferAuthTx.add(
  createSetAuthorityInstruction(
    mintKeypair.publicKey,
    payer.publicKey,
    AuthorityType.MintTokens,
    new PublicKey(NEW_MINT_AUTHORITY)
  )
);
const sig4 = await sendAndConfirmTransaction(connection, transferAuthTx, [payer]);
console.log("✅ Mint authority transferred! Signature:", sig4);

// ─── Done ─────────────────────────────────────────────────────────────────────
console.log("\n========================================");
console.log("🎉 New MUSD Token created successfully!");
console.log("   Mint address:", mintKeypair.publicKey.toBase58());
console.log("   Mint authority:", NEW_MINT_AUTHORITY);
console.log("   Decimals:", DECIMALS);
console.log("   Total supply:", MINT_AMOUNT.toLocaleString(), "MUSD");
console.log("========================================");
console.log("\n⚠️  Remember to update MUSD_MINT in backend code:");
console.log("   Mint address:", mintKeypair.publicKey.toBase58());
