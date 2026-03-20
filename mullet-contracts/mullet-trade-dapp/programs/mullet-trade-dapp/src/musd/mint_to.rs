use anchor_lang::prelude::*;
use crate::constants::*;
use crate::errors;
use anchor_spl::token_interface::{self, Mint, MintTo, TokenAccount, TokenInterface};
use super::MusdConfig;

// ────────────────────────────────────────────────────────────────
// 事件：MUSD 铸币完成
// ────────────────────────────────────────────────────────────────
#[event]
pub struct MintEvent {
    /// 交易账户 ID（字符串，对应链下系统 ID）
    pub trade_account_id: String,
    /// 铸入的目标 MUSD PDA token 账户地址
    pub destination: Pubkey,
    /// 铸币数量（MUSD 最小单位，与 USDC 到账数量一致）
    pub amount: u64,
    /// Unix 时间戳（秒）
    pub timestamp: i64,
}

// ────────────────────────────────────────────────────────────────
// 指令：mint_to — 平台铸造 MUSD 到用户专属 MUSD PDA 账户
//
// 调用时机：
//   USDC 归集完成（≥12 个 Solana 区块确认）并通过风控校验后，
//   平台（MINT_AUTHORITY）调用此接口为用户铸出等额 MUSD。
//
// 权限：仅 MINT_AUTHORITY 可调用（对应链下多签权限地址）
//
// ⚠️ 注意：MUSD 账户 seed 为 "musd-tradeAccount"，
//   与 USDC 账户 seed "token-tradeAccount" 完全独立，不可混用。
// ────────────────────────────────────────────────────────────────
pub fn mint_to(ctx: Context<MintToMusd>, trade_account_id: String, amount: u64) -> Result<()> {
    require!(!ctx.accounts.musd_config.paused, errors::ErrorCode::ContractPaused);
    require!(amount > 0, errors::ErrorCode::InvalidAmount);

    let cpi_accounts = MintTo {
        mint: ctx.accounts.musd_mint.to_account_info(),
        to: ctx.accounts.musd_token_account.to_account_info(),
        authority: ctx.accounts.mint_authority.to_account_info(),
    };
    let cpi_program = ctx.accounts.token_program.to_account_info();
    token_interface::mint_to(CpiContext::new(cpi_program, cpi_accounts), amount)?;

    emit!(MintEvent {
        trade_account_id,
        destination: ctx.accounts.musd_token_account.key(),
        amount,
        timestamp: Clock::get()?.unix_timestamp,
    });

    msg!(
        "[MUSD Mint] destination={} amount={}",
        ctx.accounts.musd_token_account.key(),
        amount
    );
    Ok(())
}

// ────────────────────────────────────────────────────────────────
// 账户约束
// ────────────────────────────────────────────────────────────────
#[derive(Accounts)]
#[instruction(trade_account_id: String)]
pub struct MintToMusd<'info> {
    /// 平台铸币权限地址（多签钱包；链上 MUSD mint 的 mint_authority 必须为此地址）
    #[account(mut)]
    pub mint_authority: Signer<'info>,

    /// MUSD SPL Token 铸币地址
    /// - key 必须等于部署时配置的 MUSD_MINT 常量
    /// - mint_authority 必须是 mint_authority signer
    #[account(
        mut,
        constraint = musd_mint.key() == MUSD_MINT.parse::<Pubkey>().unwrap()
            @ errors::ErrorCode::Unauthorized,
        constraint = musd_mint.mint_authority.contains(&mint_authority.key())
            @ errors::ErrorCode::Unauthorized
    )]
    pub musd_mint: InterfaceAccount<'info, Mint>,

    /// 用户 MUSD 专属 PDA token 账户（由 init_musd_account 创建）
    /// seed: ["musd-tradeAccount", trade_account_id]
    /// ⚠️ 与 USDC 账户 seed ["token-tradeAccount", ...] 完全独立
    #[account(
        mut,
        seeds = [MUSD_ACCOUNT_SEED, trade_account_id.as_bytes()],
        bump
    )]
    pub musd_token_account: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,

    /// 全局配置 PDA（校验合约未被暂停）
    #[account(
        seeds = [MUSD_CONFIG_SEED],
        bump = musd_config.bump,
    )]
    pub musd_config: Account<'info, MusdConfig>,
}

// ────────────────────────────────────────────────────────────────
// Access control：仅 MINT_AUTHORITY 可铸币
// ────────────────────────────────────────────────────────────────
pub fn mint_to_check(ctx: &Context<MintToMusd>) -> Result<()> {
    require_keys_eq!(
        ctx.accounts.mint_authority.key(),
        MINT_AUTHORITY.parse::<Pubkey>().unwrap(),
        errors::ErrorCode::NotOwner
    );
    Ok(())
}
