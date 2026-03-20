use anchor_lang::prelude::*;
use crate::constants::*;
use crate::errors;

// ────────────────────────────────────────────────────────────────
// MusdConfig PDA — 全局配置账户（紧急暂停机制）
//
// PDA seed: ["musd-config"]（全局唯一，不与 trade_account_id 绑定）
// 权限：仅 OWNER 可初始化和修改 paused 状态
//
// 用途：
//   当发现安全漏洞或异常交易时，OWNER 调用 set_paused(true)，
//   立即阻断所有 mint_to 和 burn_musd 操作，防止损失扩大。
//   修复完成后调用 set_paused(false) 恢复正常。
// ────────────────────────────────────────────────────────────────

/// 全局 MUSD 配置 PDA 账户
#[account]
pub struct MusdConfig {
    /// 管理员地址（初始化时设为 OWNER，后续可移交）
    pub authority: Pubkey,
    /// 紧急暂停标志：true = 暂停所有铸币/销毁操作
    pub paused: bool,
    /// PDA bump（存储以节省重新计算开销）
    pub bump: u8,
}

impl MusdConfig {
    /// 账户所需空间（字节）
    pub const SPACE: usize = 8   // Anchor 账户鉴别器
        + 32                     // authority: Pubkey
        + 1                      // paused: bool
        + 1;                     // bump: u8
}

// ────────────────────────────────────────────────────────────────
// 指令：init_musd_config — 初始化全局配置 PDA
//
// 权限：仅 OWNER 可调用，init 约束保证只能调用一次
// ────────────────────────────────────────────────────────────────
pub fn init_musd_config(ctx: Context<InitMusdConfig>) -> Result<()> {
    let config = &mut ctx.accounts.musd_config;
    config.authority = ctx.accounts.authority.key();
    config.paused = false;
    config.bump = ctx.bumps.musd_config;

    msg!(
        "[MusdConfig] Initialized. authority={} paused=false",
        config.authority
    );
    Ok(())
}

#[derive(Accounts)]
pub struct InitMusdConfig<'info> {
    /// 初始化者（必须为 OWNER，负责支付 PDA 租金）
    #[account(
        mut,
        constraint = authority.key() == OWNER.parse::<Pubkey>().unwrap()
            @ errors::ErrorCode::NotOwner
    )]
    pub authority: Signer<'info>,

    /// MusdConfig PDA（全局唯一，由 init 创建，不可重复初始化）
    #[account(
        init,
        payer = authority,
        space = MusdConfig::SPACE,
        seeds = [MUSD_CONFIG_SEED],
        bump,
    )]
    pub musd_config: Account<'info, MusdConfig>,

    pub system_program: Program<'info, System>,
}

/// Access control：仅 OWNER 可初始化配置
pub fn init_musd_config_check(ctx: &Context<InitMusdConfig>) -> Result<()> {
    require_keys_eq!(
        ctx.accounts.authority.key(),
        OWNER.parse::<Pubkey>().unwrap(),
        errors::ErrorCode::NotOwner
    );
    Ok(())
}

// ────────────────────────────────────────────────────────────────
// 指令：set_paused — 设置紧急暂停状态
//
// 权限：仅 MusdConfig.authority（即 OWNER）可调用
// 参数：paused = true 暂停，false 恢复
// ────────────────────────────────────────────────────────────────
pub fn set_paused(ctx: Context<SetPaused>, paused: bool) -> Result<()> {
    ctx.accounts.musd_config.paused = paused;
    msg!("[MusdConfig] set_paused: paused={}", paused);
    Ok(())
}

#[derive(Accounts)]
pub struct SetPaused<'info> {
    /// 管理员（必须为 MusdConfig.authority）
    #[account(
        constraint = authority.key() == musd_config.authority
            @ errors::ErrorCode::NotOwner
    )]
    pub authority: Signer<'info>,

    /// MusdConfig PDA（可变，需更新 paused 字段）
    #[account(
        mut,
        seeds = [MUSD_CONFIG_SEED],
        bump = musd_config.bump,
    )]
    pub musd_config: Account<'info, MusdConfig>,
}

/// Access control：仅 authority 可修改暂停状态
pub fn set_paused_check(ctx: &Context<SetPaused>) -> Result<()> {
    require_keys_eq!(
        ctx.accounts.authority.key(),
        ctx.accounts.musd_config.authority,
        errors::ErrorCode::NotOwner
    );
    Ok(())
}
