use anchor_lang::prelude::*;

/// USDC 代币 mint —— 编译期按集群切换，绝不允许调用方传入任意 mint。
///
/// 默认（不带 feature）= **devnet** USDC，与 backend/src/routes/vault-mlp.ts 中的
/// `USDC_MINT_ADDR` 保持一致。
/// 上主网必须用 `anchor build -- --features mainnet` / `cargo build-sbf --features mainnet`
/// 编译，否则程序会拒绝主网 USDC，从而在部署阶段就暴露配置错误（fail-closed）。
#[cfg(not(feature = "mainnet"))]
pub const USDC_MINT: Pubkey =
    anchor_lang::solana_program::pubkey!("Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr");

/// 主网 USDC（Circle 官方 mint）
#[cfg(feature = "mainnet")]
pub const USDC_MINT: Pubkey =
    anchor_lang::solana_program::pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");

/// LP金库所有者 —— 已知常量，防止攻击者传入任意账户
pub const LP_VAULT_OWNER: Pubkey =
    anchor_lang::solana_program::pubkey!("9DpsVGhz6kbfbJTjt44nzEAvkmoTeo8ZW9XkSuhc3LLD");

/// 首笔申购最小金额（USDC，6位小数 → 1 USDC）。
/// 空池时份额按 1:1 铸造，设最小值可防止用最小单位启动份额、
/// 再靠取整把后续存款人的份额压成 0 的「首存款人」攻击。
pub const MINIMUM_FIRST_DEPOSIT: u64 = 1_000_000;
