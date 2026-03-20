use anchor_lang::prelude::*;
use crate::constants::*;
use crate::errors;
use anchor_spl::token_interface::{self, Burn, Mint, TokenAccount, TokenInterface};
use super::MusdConfig;

// ────────────────────────────────────────────────────────────────
// 事件：MUSD 销毁完成
// ────────────────────────────────────────────────────────────────
#[event]
pub struct BurnEvent {
    /// 交易账户 ID（字符串，对应链下系统 ID）
    pub trade_account_id: String,
    /// 被销毁的 MUSD PDA token 账户地址
    pub source: Pubkey,
    /// 销毁数量（MUSD 最小单位）
    pub amount: u64,
    /// Unix 时间戳（秒）
    pub timestamp: i64,
}

// ────────────────────────────────────────────────────────────────
// 指令：burn_musd — 平台销毁用户 MUSD
//
// 调用时机：
//   用户提现申请通过风控后，平台先调用此接口销毁用户 MUSD，
//   再从热钱包转出等额 USDC 到用户收款地址。
//
// 权限：仅 MINT_AUTHORITY 可调用
// 签名：musd_token_account PDA（seed = "musd-tradeAccount"）以 with_signer 为 burn 授权
//
// ⚠️ 注意：burn 的 authority 是 musd_token_account PDA 本身，
//   因为 init_musd_account 设置了 token::authority = musd_token_account（PDA 自授权）。
// ────────────────────────────────────────────────────────────────
pub fn burn_musd(ctx: Context<BurnMusd>, trade_account_id: String, amount: u64) -> Result<()> {
    require!(!ctx.accounts.musd_config.paused, errors::ErrorCode::ContractPaused);
    require!(amount > 0, errors::ErrorCode::InvalidAmount);
    require!(
        ctx.accounts.musd_token_account.amount >= amount,
        errors::ErrorCode::InsufficientAmount
    );

    // musd_token_account PDA 是其自身 token 账户的 authority（见 init_musd_account）
    // seed 与 USDC 账户不同："musd-tradeAccount"
    let signer_seeds: &[&[&[u8]]] = &[&[
        MUSD_ACCOUNT_SEED,
        trade_account_id.as_bytes(),
        &[ctx.bumps.musd_token_account],
    ]];

    let cpi_accounts = Burn {
        mint: ctx.accounts.musd_mint.to_account_info(),
        from: ctx.accounts.musd_token_account.to_account_info(),
        authority: ctx.accounts.musd_token_account.to_account_info(),
    };
    let cpi_program = ctx.accounts.token_program.to_account_info();
    token_interface::burn(
        CpiContext::new(cpi_program, cpi_accounts).with_signer(signer_seeds),
        amount,
    )?;

    emit!(BurnEvent {
        trade_account_id,
        source: ctx.accounts.musd_token_account.key(),
        amount,
        timestamp: Clock::get()?.unix_timestamp,
    });

    msg!(
        "[MUSD Burn] source={} amount={}",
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
pub struct BurnMusd<'info> {
    /// 平台操作员（必须为 MINT_AUTHORITY）
    #[account(mut)]
    pub signer: Signer<'info>,

    /// MUSD SPL Token 铸币地址
    /// key 必须等于部署时配置的 MUSD_MINT 常量，防止传入假 mint
    #[account(
        mut,
        constraint = musd_mint.key() == MUSD_MINT.parse::<Pubkey>().unwrap()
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
// Access control：仅 MINT_AUTHORITY 可销毁
// ────────────────────────────────────────────────────────────────
pub fn burn_musd_check(ctx: &Context<BurnMusd>) -> Result<()> {
    require_keys_eq!(
        ctx.accounts.signer.key(),
        MINT_AUTHORITY.parse::<Pubkey>().unwrap(),
        errors::ErrorCode::NotOwner
    );
    Ok(())
}
