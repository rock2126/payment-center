/**
 * MUSD 合约端到端测试（Mainnet）
 *
 * 覆盖场景：
 *  1. init_musd_config  — 初始化全局配置 PDA（幂等，已存在则跳过）
 *  2. init_musd_account — 初始化用户 MUSD PDA 账户（init_if_needed，幂等）
 *  3. mint_to           — 铸造 1 MUSD，验证余额增加
 *  4. burn_musd         — 销毁 0.5 MUSD，验证余额减少
 *  5. set_paused(true)  — 暂停后 mint 应被拒绝（ContractPaused）
 *  6. set_paused(false) — 恢复后 mint 应正常成功
 *  7. burn 余额不足     — 应返回 InsufficientAmount 错误
 *
 * 运行方式：
 *   anchor test --skip-local-validator
 */
import * as anchor from "@coral-xyz/anchor";
import { BN, Program } from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { getAccount, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { assert } from "chai";
import { readFileSync } from "fs";
import { homedir } from "os";
import { MulletTradeDapp } from "../target/types/mullet_trade_dapp";

// Helius RPC（直连，不走系统代理）
const HELIUS_URL = "https://mainnet.helius-rpc.com/?api-key=3e4462af-f2b9-4a36-9387-a649c63273d3";

// ─── 合约常量 ────────────────────────────────────────────────────
const PROGRAM_ID        = new PublicKey("MULLQnwfpXkBq7vvscZadb7T2M5ToMyEpJMzaBWLq8o");
const MUSD_MINT         = new PublicKey("MUeKRXpC7Yhosij3UPtyEeYDiYTEvjvSfEqarJcUESd");
const MUSD_ACCOUNT_SEED = Buffer.from("musd-tradeAccount");
const MUSD_CONFIG_SEED  = Buffer.from("musd-config");

// 测试用 tradeAccountId（后端系统唯一 ID）
const TRADE_ACCOUNT_ID = "test-musd-001";
// 铸造 / 销毁数量（MUSD 精度 6 位，同 USDC）
const MINT_AMOUNT = new BN(1_000_000); // 1 MUSD
const BURN_AMOUNT = new BN(500_000);   // 0.5 MUSD

// ─────────────────────────────────────────────────────────────────
describe("MUSD 合约 — 端到端测试 (mainnet)", () => {
  // 手动构建 provider，绕过系统代理，直连 Helius
  const connection = new Connection(HELIUS_URL, "confirmed");
  const keypairFile = process.env.ANCHOR_WALLET ?? `${homedir()}/.config/solana/id.json`;
  const keypairBytes = JSON.parse(readFileSync(keypairFile, "utf-8")) as number[];
  const keypair  = Keypair.fromSecretKey(Uint8Array.from(keypairBytes));
  const wallet   = new anchor.Wallet(keypair);
  const provider = new anchor.AnchorProvider(connection, wallet, {
    commitment: "confirmed",
    skipPreflight: false,
  });
  anchor.setProvider(provider);

  const program  = anchor.workspace.MulletTradeDapp as Program<MulletTradeDapp>;

  console.log("\n  钱包地址:", wallet.publicKey.toBase58());
  console.log("  程序 ID :", program.programId.toBase58());

  // 派生 PDA
  const [musdConfigPda] = PublicKey.findProgramAddressSync(
    [MUSD_CONFIG_SEED],
    PROGRAM_ID,
  );
  const [musdTokenAccountPda] = PublicKey.findProgramAddressSync(
    [MUSD_ACCOUNT_SEED, Buffer.from(TRADE_ACCOUNT_ID)],
    PROGRAM_ID,
  );

  console.log("  MusdConfig PDA      :", musdConfigPda.toBase58());
  console.log("  MUSD Token Acct PDA :", musdTokenAccountPda.toBase58());

  // ── 1. init_musd_config ───────────────────────────────────────
  it("1. init_musd_config — 初始化全局配置 PDA", async () => {
    try {
      const tx = await program.methods
        .initMusdConfig()
        .accounts({
          authority: wallet.publicKey,
          musdConfig: musdConfigPda,
          systemProgram: anchor.web3.SystemProgram.programId,
        })
        .rpc();
      console.log("    ✅ initMusdConfig tx:", tx);
    } catch (e: any) {
      // init 约束保证只能初始化一次，已存在则跳过
      if (
        e.message?.includes("already in use") ||
        e.logs?.some((l: string) => l.includes("already in use"))
      ) {
        console.log("    ℹ️  MusdConfig 已存在，跳过初始化");
      } else {
        throw e;
      }
    }

    const config = await program.account.musdConfig.fetch(musdConfigPda);
    assert.equal(config.paused, false, "初始 paused 应为 false");
    assert.ok(
      config.authority.equals(wallet.publicKey),
      `authority 应为当前钱包`,
    );
    console.log("    config.authority:", config.authority.toBase58());
    console.log("    config.paused   :", config.paused);
  });

  // ── 2. init_musd_account ──────────────────────────────────────
  it("2. init_musd_account — 初始化用户 MUSD PDA 账户（幂等）", async () => {
    const tx = await program.methods
      .initMusdAccount(TRADE_ACCOUNT_ID)
      .accounts({
        signer: wallet.publicKey,
        musdMint: MUSD_MINT,
        musdTokenAccount: musdTokenAccountPda,
        tokenProgram: TOKEN_PROGRAM_ID,
        systemProgram: anchor.web3.SystemProgram.programId,
      })
      .rpc();
    console.log("    ✅ initMusdAccount tx:", tx);

    const acct = await getAccount(
      provider.connection,
      musdTokenAccountPda,
      "confirmed",
      TOKEN_PROGRAM_ID,
    );
    console.log("    MUSD 账户地址:", musdTokenAccountPda.toBase58());
    console.log("    当前余额     :", acct.amount.toString());
  });

  // ── 3. mint_to ───────────────────────────────────────────────
  it("3. mint_to — 铸造 1 MUSD，验证余额增加", async () => {
    const before = (await getAccount(
      provider.connection, musdTokenAccountPda, "confirmed", TOKEN_PROGRAM_ID,
    )).amount;

    const tx = await program.methods
      .mintTo(TRADE_ACCOUNT_ID, MINT_AMOUNT)
      .accounts({
        mintAuthority: wallet.publicKey,
        musdMint: MUSD_MINT,
        musdTokenAccount: musdTokenAccountPda,
        tokenProgram: TOKEN_PROGRAM_ID,
        musdConfig: musdConfigPda,
      })
      .rpc();
    console.log("    ✅ mintTo tx:", tx);

    const after = (await getAccount(
      provider.connection, musdTokenAccountPda, "confirmed", TOKEN_PROGRAM_ID,
    )).amount;

    assert.equal(
      (after - before).toString(),
      MINT_AMOUNT.toString(),
      "余额应增加 1_000_000",
    );
    console.log(`    余额变化: ${before} → ${after}  (+${after - before})`);
  });

  // ── 4. burn_musd ─────────────────────────────────────────────
  it("4. burn_musd — 销毁 0.5 MUSD，验证余额减少", async () => {
    const before = (await getAccount(
      provider.connection, musdTokenAccountPda, "confirmed", TOKEN_PROGRAM_ID,
    )).amount;

    const tx = await program.methods
      .burnMusd(TRADE_ACCOUNT_ID, BURN_AMOUNT)
      .accounts({
        signer: wallet.publicKey,
        musdMint: MUSD_MINT,
        musdTokenAccount: musdTokenAccountPda,
        tokenProgram: TOKEN_PROGRAM_ID,
        musdConfig: musdConfigPda,
      })
      .rpc();
    console.log("    ✅ burnMusd tx:", tx);

    const after = (await getAccount(
      provider.connection, musdTokenAccountPda, "confirmed", TOKEN_PROGRAM_ID,
    )).amount;

    assert.equal(
      (before - after).toString(),
      BURN_AMOUNT.toString(),
      "余额应减少 500_000",
    );
    console.log(`    余额变化: ${before} → ${after}  (-${before - after})`);
  });

  // ── 5. set_paused(true) + mint 应被拒 ────────────────────────
  it("5. set_paused(true) — 暂停后 mint 应返回 ContractPaused", async () => {
    const pauseTx = await program.methods
      .setPaused(true)
      .accounts({
        authority: wallet.publicKey,
        musdConfig: musdConfigPda,
      })
      .rpc();
    console.log("    ✅ setPaused(true) tx:", pauseTx);

    const config = await program.account.musdConfig.fetch(musdConfigPda);
    assert.equal(config.paused, true, "paused 应为 true");

    try {
      await program.methods
        .mintTo(TRADE_ACCOUNT_ID, new BN(1))
        .accounts({
          mintAuthority: wallet.publicKey,
          musdMint: MUSD_MINT,
          musdTokenAccount: musdTokenAccountPda,
          tokenProgram: TOKEN_PROGRAM_ID,
          musdConfig: musdConfigPda,
        })
        .rpc();
      assert.fail("暂停状态下 mint 应该失败");
    } catch (e: any) {
      const isContractPaused =
        e?.error?.errorCode?.code === "ContractPaused" ||
        e?.message?.includes("ContractPaused") ||
        e?.logs?.some((l: string) => l.includes("ContractPaused"));
      assert.ok(isContractPaused, `应为 ContractPaused 错误，实际: ${e?.message}`);
      console.log("    ✅ 暂停状态下 mint 正确被拒绝（ContractPaused）");
    }
  });

  // ── 6. set_paused(false) + mint 恢复 ─────────────────────────
  it("6. set_paused(false) — 恢复后 mint 正常成功", async () => {
    const resumeTx = await program.methods
      .setPaused(false)
      .accounts({
        authority: wallet.publicKey,
        musdConfig: musdConfigPda,
      })
      .rpc();
    console.log("    ✅ setPaused(false) tx:", resumeTx);

    const config = await program.account.musdConfig.fetch(musdConfigPda);
    assert.equal(config.paused, false, "paused 应恢复为 false");

    const before = (await getAccount(
      provider.connection, musdTokenAccountPda, "confirmed", TOKEN_PROGRAM_ID,
    )).amount;

    const tx = await program.methods
      .mintTo(TRADE_ACCOUNT_ID, MINT_AMOUNT)
      .accounts({
        mintAuthority: wallet.publicKey,
        musdMint: MUSD_MINT,
        musdTokenAccount: musdTokenAccountPda,
        tokenProgram: TOKEN_PROGRAM_ID,
        musdConfig: musdConfigPda,
      })
      .rpc();

    const after = (await getAccount(
      provider.connection, musdTokenAccountPda, "confirmed", TOKEN_PROGRAM_ID,
    )).amount;

    assert.ok(after > before, "恢复后余额应增加");
    console.log("    ✅ 恢复后 mint 成功, tx:", tx);
    console.log(`    余额变化: ${before} → ${after}`);
  });

  // ── 7. burn 余额不足 ──────────────────────────────────────────
  it("7. burn_musd — 余额不足时返回 InsufficientAmount", async () => {
    const current = (await getAccount(
      provider.connection, musdTokenAccountPda, "confirmed", TOKEN_PROGRAM_ID,
    )).amount;

    // 超出当前余额 1 个最小单位
    const overAmount = new BN(current.toString()).addn(1);

    try {
      await program.methods
        .burnMusd(TRADE_ACCOUNT_ID, overAmount)
        .accounts({
          signer: wallet.publicKey,
          musdMint: MUSD_MINT,
          musdTokenAccount: musdTokenAccountPda,
          tokenProgram: TOKEN_PROGRAM_ID,
          musdConfig: musdConfigPda,
        })
        .rpc();
      assert.fail("余额不足时 burn 应该失败");
    } catch (e: any) {
      const isInsufficient =
        e?.error?.errorCode?.code === "InsufficientAmount" ||
        e?.message?.includes("InsufficientAmount") ||
        e?.logs?.some((l: string) => l.includes("InsufficientAmount"));
      assert.ok(isInsufficient, `应为 InsufficientAmount 错误，实际: ${e?.message}`);
      console.log("    ✅ 余额不足时 burn 正确被拒绝（InsufficientAmount）");
      console.log(`    当前余额: ${current}, 尝试销毁: ${overAmount.toString()}`);
    }
  });
});
