use anchor_lang::prelude::*;
use anchor_spl::{
    associated_token::AssociatedToken,
    token_interface::{self, Mint, MintTo, TokenAccount, TokenInterface, TransferChecked},
};

use crate::constants::{LP_VAULT_OWNER, MINIMUM_FIRST_DEPOSIT, USDC_MINT};
use crate::{errors::ErrorCode, MxlpManage};

// 使用USDC申购MXLP代币
pub fn purchase_mxlp(
    ctx: Context<PurchaseMxlp>,
    usdc_amount: u64,
    min_mxlp_out: u64
) -> Result<()> {
    let decimals_usdc: u8 = ctx.accounts.usdc_mint.decimals;

    // 不接受 0 申购
    require!(usdc_amount > 0, ErrorCode::ZeroAmount);

    let mxlpManage = &ctx.accounts.mxlp_manage;

    // 流通份额
    let mxlpTotal: u64 = mxlpManage
        .total_minted
        .checked_sub(mxlpManage.total_burned)
        .ok_or(ErrorCode::MathOverflow)?;

    // 金库记账资产总额（USDC 最小单位）。
    // 绝不使用 lp_vault / usdc_pool 的实时余额：任何人都能直接 SPL 转账进去操纵份额价格。
    let totalAssets: u64 = mxlpManage.total_assets;

    // 份额清零但记账资产还在时，价格会被重置成 1.0 → 白送钱，直接拒绝（fail-closed）
    require!(
        mxlpTotal != 0 || totalAssets == 0,
        ErrorCode::VaultAssetsWithoutShares
    );

    // 计算MXLP数量：u128 中间量，先乘后除，铸造份额时向下取整（永不偏向用户）
    // mxlp_amount = usdc_amount * mxlpTotal / totalAssets
    let mxlp_amount: u64 = if mxlpTotal == 0 {
        // 空池启动：1:1 铸造，并要求最小首存金额
        require!(
            usdc_amount >= MINIMUM_FIRST_DEPOSIT,
            ErrorCode::FirstDepositTooSmall
        );
        usdc_amount
    } else {
        require!(totalAssets > 0, ErrorCode::VaultSharesWithoutAssets);
        u64::try_from(
            (usdc_amount as u128)
                .checked_mul(mxlpTotal as u128)
                .ok_or(ErrorCode::MathOverflow)?
                / (totalAssets as u128),
        )
        .map_err(|_| ErrorCode::MathOverflow)?
    };

    // 不允许静默铸造 0 份额（否则用户 USDC 照扣、份额为 0）
    require!(mxlp_amount > 0, ErrorCode::ZeroSharesMinted);

    // 滑点保护
    require!(mxlp_amount >= min_mxlp_out, ErrorCode::SlippageExceeded);

    msg!(
        "share ratio: total_assets={} / mxlp_total={} -> mxlp_amount={}",
        totalAssets,
        mxlpTotal,
        mxlp_amount
    );

    // 转移USDC到LP池
    let cpi_accounts_usdc = TransferChecked {
        mint: ctx.accounts.usdc_mint.to_account_info(),
        from: ctx.accounts.purchase_usdc_account.to_account_info(),
        to: ctx.accounts.lp_vault.to_account_info(),
        authority: ctx.accounts.signer.to_account_info(),
    };
    let cpi_program_usdc = ctx.accounts.token_program.to_account_info();
    let cpi_context_usdc = CpiContext::new(cpi_program_usdc, cpi_accounts_usdc);
    token_interface::transfer_checked(cpi_context_usdc, usdc_amount, decimals_usdc)?;
    msg!("转移USDC到LP池: {:?}", usdc_amount);

    // 铸造MXLP代币
    let signer_seeds_mxlp: &[&[&[u8]]] = &[&[b"mxlp-mint", &[ctx.bumps.mxlp_mint]]];
    let cpi_accounts_mxlp = MintTo {
        mint: ctx.accounts.mxlp_mint.to_account_info(),
        to: ctx.accounts.purchase_mxlp_account.to_account_info(),
        authority: ctx.accounts.mxlp_mint.to_account_info(),
    };
    let cpi_program_mxlp = ctx.accounts.token_program.to_account_info();
    let cpi_context_mxlp = CpiContext::new(cpi_program_mxlp, cpi_accounts_mxlp).with_signer(signer_seeds_mxlp);
    token_interface::mint_to(cpi_context_mxlp, mxlp_amount)?;

    // 记账（checked，失败是干净的错误而不是 panic）
    let mxlpManage = &mut ctx.accounts.mxlp_manage;
    mxlpManage.total_minted = mxlpManage
        .total_minted
        .checked_add(mxlp_amount)
        .ok_or(ErrorCode::MathOverflow)?;
    mxlpManage.total_assets = mxlpManage
        .total_assets
        .checked_add(usdc_amount)
        .ok_or(ErrorCode::MathOverflow)?;

    msg!(
        "申购成功! 购买MXLP: {}, 支付USDC: {}, 金库记账资产: {}, 累计铸造MXLP: {}",
        mxlp_amount,
        usdc_amount,
        mxlpManage.total_assets,
        mxlpManage.total_minted
    );
    Ok(())
}

// 申购MXLP代币
#[derive(Accounts)]
pub struct PurchaseMxlp<'info> {

    // USDC 代币（地址编译期固定，见 constants::USDC_MINT）
    #[account(address = USDC_MINT @ ErrorCode::InvalidUsdcMint)]
    pub usdc_mint: InterfaceAccount<'info, Mint>,

    // MXLP 代币
    #[account(mut, seeds = [b"mxlp-mint"], bump)]
    pub mxlp_mint: InterfaceAccount<'info, Mint>,

    // MXLP 代币管理
    #[account(mut, seeds = [b"mxlp-manage"], bump)]
    pub mxlp_manage: Account<'info, MxlpManage>,

    // USDC 赎回流动性池
    #[account(
        mut,
        seeds = [b"usdc-pool"],
        bump,
        token::mint = usdc_mint,
    )]
    pub usdc_pool: InterfaceAccount<'info, TokenAccount>,

    // LP池金库（必须为USDC账户，且所有权归已知LP金库所有者）
    #[account(
        mut,
        token::mint = usdc_mint,
        constraint = lp_vault.owner == lp_vault_owner.key() @ ErrorCode::InvalidLpVault,
    )]
    pub lp_vault: InterfaceAccount<'info, TokenAccount>,

    /// CHECK: LP金库所有者，地址硬编码为已知常量，防止攻击者替换为自己的账户
    #[account(address = LP_VAULT_OWNER @ ErrorCode::InvalidLpVault)]
    pub lp_vault_owner: AccountInfo<'info>,

    // 申购USDC代币账户（必须是签名者自己的USDC账户）
    #[account(
        mut,
        token::mint = usdc_mint,
        token::authority = signer,
    )]
    pub purchase_usdc_account: InterfaceAccount<'info, TokenAccount>,

    // 申购MXLP代币账户
    #[account(
        init_if_needed,
        payer = signer,
        associated_token::mint = mxlp_mint,
        associated_token::authority = signer,
        associated_token::token_program = token_program,
    )]
    pub purchase_mxlp_account: InterfaceAccount<'info, TokenAccount>,

    // 签名账户
    #[account(mut)]
    pub signer: Signer<'info>,

    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}
