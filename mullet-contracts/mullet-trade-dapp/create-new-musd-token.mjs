/**
 * 用新生成的 MUSD vanity keypair 创建 MUSD Token，
 * 然后将 mint authority 转移给 8UbHfAezAciyHJpJDDHK5WV6ipngyf228HBxPzvhv54y，
 * 最后注册 Metaplex metadata。
 *
 * 用法:
 *   MINT_KEYPAIR=./MUxxxx.json node create-new-musd-token.mjs
 */
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import {
  createV1,
  TokenStandard,
  mplTokenMetadata,
} from "@metaplex-foundation/mpl-token-metadata";
import { keypairIdentity, publicKey, percentAmount, createSignerFromKeypair } from "@metaplex-foundation/umi";
import {
  Connection,
  Keypair,
  PublicKey,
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

const RPC = "https://mainnet.helius-rpc.com/?api-key=3e4462af-f2b9-4a36-9387-a649c63273d3";
const NEW_MINT_AUTHORITY = "8UbHfAezAciyHJpJDDHK5WV6ipngyf228HBxPzvhv54y";
const METADATA_URI = "https://gateway.pinata.cloud/ipfs/QmY89CMHosVst2otqwXgtkddGp9zVkBXk7gR5x9z1cTuSa";
const PAYER_WALLET_PATH = process.env.HOME + "/.config/solana/id.json";
const MINT_KEYPAIR_PATH = process.env.MINT_KEYPAIR;

if (!MINT_KEYPAIR_PATH) {
  console.error("❌ Set MINT_KEYPAIR env var to the path of the MUSD vanity keypair JSON");
  process.exit(1);
}

const payerSecret = new Uint8Array(JSON.parse(fs.readFileSync(PAYER_WALLET_PATH, "utf8")));
const mintSecret = new Uint8Array(JSON.parse(fs.readFileSync(MINT_KEYPAIR_PATH, "utf8")));

const payer = Keypair.fromSecretKey(payerSecret);
const mintKeypair = Keypair.fromSecretKey(mintSecret);

console.log("Payer:", payer.publicKey.toBase58());
console.log("New Mint address:", mintKeypair.publicKey.toBase58());
console.log("New Mint Authority:", NEW_MINT_AUTHORITY);

const connection = new Connection(RPC, "confirmed");

// Step 1: Create Mint account
console.log("\n[1/3] Creating mint account...");
const lamports = await getMinimumBalanceForRentExemptMint(connection);
const { blockhash } = await connection.getLatestBlockhash();

const createMintTx = new Transaction({ recentBlockhash: blockhash, feePayer: payer.publicKey });
createMintTx.add(
  // Create account
  (await import("@solana/web3.js")).SystemProgram.createAccount({
    fromPubkey: payer.publicKey,
    newAccountPubkey: mintKeypair.publicKey,
    space: MINT_SIZE,
    lamports,
    programId: TOKEN_PROGRAM_ID,
  }),
  // Initialize mint with payer as authority (temporary)
  createInitializeMintInstruction(mintKeypair.publicKey, 6, payer.publicKey, null)
);

const sig1 = await sendAndConfirmTransaction(connection, createMintTx, [payer, mintKeypair]);
console.log("✅ Mint created! Signature:", sig1);

// Step 2: Register Metaplex metadata (must be done while payer is still mint authority)
console.log("\n[2/4] Registering token metadata...");
const umi = createUmi(RPC).use(mplTokenMetadata());
const umiKeypair = umi.eddsa.createKeypairFromSecretKey(payerSecret);
umi.use(keypairIdentity(umiKeypair));

// mint keypair must sign the createV1 tx
const umiMintKeypair = umi.eddsa.createKeypairFromSecretKey(mintSecret);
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

// Step 3: Mint 1,000,000,000 MUSD to 8UbH... wallet
const MINT_TARGET = new PublicKey(NEW_MINT_AUTHORITY);
console.log("\n[3/4] Minting 1,000,000,000 MUSD to", NEW_MINT_AUTHORITY, "...");
const targetAta = await getAssociatedTokenAddress(mintKeypair.publicKey, MINT_TARGET);
const { blockhash: bh3 } = await connection.getLatestBlockhash();
const mintTx = new Transaction({ recentBlockhash: bh3, feePayer: payer.publicKey });
mintTx.add(
  createAssociatedTokenAccountInstruction(payer.publicKey, targetAta, MINT_TARGET, mintKeypair.publicKey),
  createMintToInstruction(mintKeypair.publicKey, targetAta, payer.publicKey, 1_000_000_000n * 1_000_000n)
);
const sig3 = await sendAndConfirmTransaction(connection, mintTx, [payer]);
console.log("✅ Minted 1,000,000,000 MUSD! Signature:", sig3);

// Step 4: Transfer mint authority to new authority
console.log("\n[4/4] Transferring mint authority to", NEW_MINT_AUTHORITY, "...");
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

console.log("\n========================================");
console.log("🎉 New MUSD Token created successfully!");
console.log("   Mint address:", mintKeypair.publicKey.toBase58());
console.log("   Mint authority:", NEW_MINT_AUTHORITY);
console.log("   Decimals: 6");
console.log("========================================");
