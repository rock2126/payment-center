use anchor_lang::prelude::*;
use anchor_spl::token_interface::{Mint, TokenAccount, TokenInterface};

use crate::constants::USDC_MINT;
use crate::errors;
use crate::instructions::redeem_audit::OWNER;
use crate::MxlpManage;

// Anchor programs always use 8 bits for the discriminator
pub const ANCHOR_DISCRIMINATOR_SIZE: usize = 8;

// 创建MXLP代币工厂
pub fn create_mxlp(ctx: Context<CreateMxlp>) -> Result<()> {
    msg!("Init MXLP Mint Account: {:?}", ctx.accounts.mxlp_mint.key());
    msg!("Init MXLP Manage Account: {:?}", ctx.accounts.mxlp_manage.key());
    msg!("Init USDC_POOL Account: {:?}", ctx.accounts.usdc_pool.key());
    msg!("Init MXLP_POOL Account: {:?}", ctx.accounts.mxlp_pool.key());
    Ok(())
}
 
#[derive(Accounts)]
pub struct CreateMxlp<'info> {
    #[account(mut)]
    pub signer: Signer<'info>,

    // USDC 代币（地址编译期固定，见 constants::USDC_MINT；
    // 否则抢跑者可以用自己的代币把 [b"usdc-pool"] 这个固定种子的池子永久占死）
    #[account(address = USDC_MINT @ errors::ErrorCode::InvalidUsdcMint)]
    pub usdc_mint: InterfaceAccount<'info, Mint>,

    // USDC 赎回流动性池
    #[account(
        init,
        payer = signer,
        token::mint = usdc_mint,
        token::authority = usdc_pool,
        token::token_program = token_program,
        seeds = [b"usdc-pool"],
        bump
    )]
    pub usdc_pool: InterfaceAccount<'info, TokenAccount>,

    // MXLP 代币
    #[account(
        init,
        payer = signer,
        mint::decimals = 6,
        mint::authority = mxlp_mint.key(),
        mint::freeze_authority = mxlp_mint.key(),
        seeds = [b"mxlp-mint"],
        bump
    )]
    pub mxlp_mint: InterfaceAccount<'info, Mint>,

    // MXLP 代币管理
    #[account(
        init,
        payer = signer,
        space = ANCHOR_DISCRIMINATOR_SIZE + MxlpManage::INIT_SPACE, 
        seeds = [b"mxlp-manage"],
        bump
    )]
    pub mxlp_manage: Account<'info, MxlpManage>,

    // MXLP 赎回流动性池
    #[account(
        init,
        payer = signer,
        token::mint = mxlp_mint,
        token::authority = mxlp_pool,
        token::token_program = token_program,
        seeds = [b"mxlp-pool"],
        bump
    )]
    pub mxlp_pool: InterfaceAccount<'info, TokenAccount>, 

    pub token_program: Interface<'info, TokenInterface>,

    pub system_program: Program<'info, System>,
}

// 限制仅限合约所有者调用（与 redeem_audit_check 同一 OWNER 常量）
pub fn create_mxlp_check(ctx: &Context<CreateMxlp>) -> Result<()> {
    require_keys_eq!(
        ctx.accounts.signer.key(),
        OWNER.parse::<Pubkey>().unwrap(),
        errors::ErrorCode::NotOwner
    );
    Ok(())
}