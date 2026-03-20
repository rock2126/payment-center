use anchor_lang::prelude::*;
use crate::constants::*;
use crate::errors;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

// ────────────────────────────────────────────────────────────────
// 指令：init_musd_account — 为用户初始化专属 MUSD token 账户
//
// 用途：
//   每个 tradeAccountId 首次铸币前必须调用一次，
//   在链上创建属于该用户的 MUSD PDA token 账户。
//
// ⚠️ 注意：
//   此账户使用 seed ["musd-tradeAccount", trade_account_id]，
//   与 USDC 账户 seed ["token-tradeAccount", trade_account_id] 完全独立。
//   不能混用同一地址存放两种不同 mint 的 token。
//
// 权限：仅 MINT_AUTHORITY 可调用（平台统一初始化）
// ────────────────────────────────────────────────────────────────
pub fn init_musd_account(ctx: Context<InitMusdAccount>, trade_account_id: String) -> Result<()> {
    msg!(
        "[MUSD InitAccount] Created MUSD token account: {:?} for trade_account_id={}",
        ctx.accounts.musd_token_account.key(),
        trade_account_id
    );
    Ok(())
}

#[derive(Accounts)]
#[instruction(trade_account_id: String)]
pub struct InitMusdAccount<'info> {
    /// 平台运营账户（付款方），必须为 MINT_AUTHORITY
    #[account(mut)]
    pub signer: Signer<'info>,

    /// MUSD SPL Token 铸币地址
    /// key 必须等于部署时配置的 MUSD_MINT 常量
    #[account(
        constraint = musd_mint.key() == MUSD_MINT.parse::<Pubkey>().unwrap()
            @ errors::ErrorCode::Unauthorized
    )]
    pub musd_mint: InterfaceAccount<'info, Mint>,

    /// 用户 MUSD 专属 PDA token 账户（首次调用自动创建）
    /// seed: ["musd-tradeAccount", trade_account_id]
    /// authority: 账户自身（PDA 自授权，与 USDC 账户保持一致）
    #[account(
        init_if_needed,
        payer = signer,
        token::mint = musd_mint,
        token::authority = musd_token_account,
        token::token_program = token_program,
        seeds = [MUSD_ACCOUNT_SEED, trade_account_id.as_bytes()],
        bump
    )]
    pub musd_token_account: InterfaceAccount<'info, TokenAccount>,

    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

// Access control：仅 MINT_AUTHORITY 可初始化 MUSD 账户
pub fn init_musd_account_check(ctx: &Context<InitMusdAccount>) -> Result<()> {
    require_keys_eq!(
        ctx.accounts.signer.key(),
        MINT_AUTHORITY.parse::<Pubkey>().unwrap(),
        errors::ErrorCode::NotOwner
    );
    Ok(())
}
